import axios from 'axios';
import { envOptional } from './env';
import { postBlocks, postInfoNote } from './slack';
import {
  CloseActivityRow,
  CloseEmailRow,
  CloseLeadRow,
  CloseNoteRow,
  CloseOpportunityRow,
  closeErrorText,
  closeLeadUrl,
  customFieldIds,
  listActiveOpportunityLeadIds,
  listLeadActivitiesSince,
  listLeadEmailsSince,
  listLeadNotesSince,
  listLeadOpportunities,
  listLeads,
} from './closeCrm';
import { LEADS_QUERY, UsageQuery, fetchUsage, salesOpsBase, teachersOf, toHealthLead } from './usageHealth';
import { HealthLead, SchoolUsage, addDays, aggregateSchools, chooseSchoolLeads, isDate, isFeedStale, normNces, pacificDate, parseExcludedIds, schoolYearStart } from './usageHealthRules';
import {
  ACTIVITY_DAYS,
  CallModel,
  CheckinContext,
  DraftOutcome,
  LeadRole,
  NOTES_MONTHS,
  PromptInput,
  TEMPLATE_NO_CONTEXT,
  codeContextLines,
  draftCheckin,
  notDraftedLine,
  schoolStoppedLine,
  templateOutcome,
} from './checkinDraftRules';
import { callCheckinModel } from './checkinModel';
import {
  MIN_PAIRS,
  MIN_SESSIONS,
  NudgeAction,
  NudgeKind,
  NudgeMode,
  NudgeTeacher,
  PREVIEW_VERSION,
  RECENT_CONTACT_DAYS,
  SCHOOL_CARDS_PER_WEEK,
  cardBlocks,
  cardData,
  contactedSince,
  heldOutLogged,
  isHeldOut,
  lastBefore,
  longestLapsedFirst,
  noRunReason,
  parseMode,
  parseTeacher,
  previewOutcomeNote,
  repliedSince,
  schoolCardBlocks,
  schoolCardsThisWeek,
  summaryLine,
  verdict,
} from './lapseNudgeRules';

// Check-in emails to teachers who built the habit and then stopped (Soren, 2026-11-26). Tuesday
// to Thursday mornings this job asks the Sales Ops app who has lapsed, applies the rules in
// src/lapseNudgeRules.ts, and posts one card per teacher in the health channel with the email it
// suggests. A person clicks Approve, Edit, Skip or Never (src/lapseNudgeActions.ts). The job
// itself never sends anything, and its only writes are rows in the Sales Ops nudge log, which is
// also its only memory.
//
// Close is read (never written) to decide who is left alone: a school with no lead or no active
// deal, and a teacher someone has emailed, or who has emailed us, in the last 14 days.
//
// Before drafting (Soren, 2026-11-29): when no teacher at a school with two or more PeerTeach
// teachers has run a session since the lapse cut-off (the health feed), the whole school went
// quiet: one informational card for the school, no teacher emails. Otherwise the school's Close
// opportunities, notes, emails and meetings go to the model with the teacher's facts, and it says
// whether the pilot ended, Close explains the stop, or a check-in fits, and writes the check-in
// (src/checkinDraftRules.ts). Close notes are sent to Anthropic for this.
//
// LAPSE_NUDGE_MODE: unset or 'preview' posts cards with no Approve button; 'draft' makes Approve
// save a draft in the sender's Close mailbox; 'live' makes Approve send.

// Time budget: stop looking teachers up in Close after this. Whoever is left is picked up by the
// next run.
// A teacher's draft can take two model calls (up to 20s each), so new teachers are only started
// in the first minute of the 120s function limit.
const RUN_BUDGET_MS = 60_000;
// A school counts as "the whole school went quiet" only with this many teachers this year: with
// one, a school stop and a teacher stop are the same thing, and the model decides.
export const SCHOOL_STOPPED_MIN_TEACHERS = 2;
export const SCHOOL_STOPPED_NOTE = 'school_stopped';
// Teachers whose Close context and draft are worked on at the same time. Cards are still posted
// and logged one by one, longest lapsed first.
export const DRAFT_CONCURRENCY = 4;

export const nudgeMode = (): NudgeMode => parseMode(envOptional('LAPSE_NUDGE_MODE'));
export const senderEmail = () => (envOptional('NUDGE_SENDER_EMAIL') || 'katie@peerteach.org').trim().toLowerCase();
export const senderName = () => (envOptional('NUDGE_SENDER_NAME') || 'Katie').trim();
export const senderLabel = () => `${senderName()} (${senderEmail()})`;

// One row of the nudge log: something that happened to one teacher's check-in.
export interface NudgeRecord {
  teacher_id: string;
  nces_school_id: string;
  kind: NudgeKind;
  action: NudgeAction;
  lapse_started_on: string;
  slack_ts?: string;
  actor?: string;
  note?: string;
  subject?: string; // drafted and sent rows: the email text, so drafts can be compared with what went out
  body?: string;
  edited?: boolean; // sent rows: someone edited the draft first
}

interface CandidateQuery { since: string; last_before: string }

// Everything that touches the network, so scripts/checkLapseNudges.ts can run the job on fakes.
export interface LapseNudgeDeps {
  fetchCandidates(q: CandidateQuery): Promise<any>;
  recordNudge(row: NudgeRecord): Promise<void>;
  leadFieldIds(): Promise<Map<string, string>>; // lower-cased field name -> id
  listLeads(query: string, customFieldIdList: string[]): Promise<CloseLeadRow[]>;
  activeDealLeadIds(): Promise<Set<string>>;
  leadEmailsSince(leadId: string, sinceIso: string): Promise<CloseEmailRow[]>;
  fetchHealth(q: UsageQuery): Promise<any>; // the usage health feed (who at a school ran sessions lately)
  leadOpportunities(leadIds: string[]): Promise<CloseOpportunityRow[]>; // every status
  leadNotesSince(leadId: string, sinceIso: string): Promise<CloseNoteRow[]>;
  leadActivitiesSince(leadId: string, sinceIso: string): Promise<CloseActivityRow[]>; // emails with text, meetings
  callModel: CallModel; // one Anthropic call: prompt in, raw text out
  postCard(blocks: any[], text: string): Promise<string | undefined>; // the health channel; returns the card's ts
  postNote(text: string): Promise<void>; // warnings and errors: the main channel
  postReport(text: string): Promise<void>; // the run's summary: the health channel
}

function usageSecret(): string {
  const secret = envOptional('PEERTEACH_USAGE_SECRET');
  if (!secret) throw new Error('PEERTEACH_USAGE_SECRET is not set');
  return secret;
}

async function fetchCandidates(q: CandidateQuery): Promise<any> {
  const res = await axios.get(`${salesOpsBase()}/api/public/peerteach/nudge-candidates`, {
    headers: { 'x-peerteach-usage-secret': usageSecret() },
    params: { ...q, min_sessions: MIN_SESSIONS, min_pairs: MIN_PAIRS },
    timeout: 30000,
  });
  return res.data;
}

export async function recordNudge(row: NudgeRecord): Promise<void> {
  const res = await axios.post(`${salesOpsBase()}/api/public/peerteach/nudges`, row, { headers: { 'x-peerteach-usage-secret': usageSecret() }, timeout: 15000 });
  if (res.data && typeof res.data === 'object' && res.data.ok === false) throw new Error(`nudge log refused the row: ${JSON.stringify(res.data).slice(0, 200)}`);
}

const healthChannel = () => envOptional('USAGE_HEALTH_SLACK_CHANNEL') || undefined;
const realDeps: LapseNudgeDeps = { fetchCandidates, recordNudge, leadFieldIds: () => customFieldIds('lead'), listLeads,
  activeDealLeadIds: listActiveOpportunityLeadIds, leadEmailsSince: listLeadEmailsSince,
  fetchHealth: fetchUsage, leadOpportunities: listLeadOpportunities, leadNotesSince: listLeadNotesSince, leadActivitiesSince: listLeadActivitiesSince, callModel: callCheckinModel,
  postCard: (blocks, text) => postBlocks(blocks, text, healthChannel()),
  postNote: (text) => postInfoNote(text),
  postReport: (text) => postInfoNote(text, healthChannel()),
};

export interface LapseNudgeResult {
  ok: boolean;
  mode: NudgeMode;
  dryRun: boolean;
  today: string;
  notToday?: string; // why the job did nothing (weekday, holiday, summer)
  lastBefore?: string;
  latestUsageDate?: string;
  stale?: boolean;
  error?: string;
  teachers: number; // in the feed
  cards: number; // posted (or, in a dry run, that would be)
  first: number;
  second: number;
  heldOut: number; // newly recorded for the comparison group
  waitingContact: number; // someone was in touch in the last 14 days
  waitingSchoolLimit: number; // the school already has 2 cards this week
  deferred: number; // out of time
  schoolCards: number; // "whole school went quiet" cards posted
  schoolStopped: number; // teachers not drafted because their whole school went quiet
  notDrafted: number; // teachers the model found a reason not to email (pilot ended, known reason)
  templateDrafts: number; // cards carrying the template because the AI draft failed or couldn't be made
  leftAlone: Record<string, number>; // reason -> teachers
}


function holdoutUntil(): string | null {
  const v = (envOptional('NUDGE_HOLDOUT_UNTIL') ?? '').trim();
  if (!v) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || !isDate(v)) throw new Error(`NUDGE_HOLDOUT_UNTIL is not a YYYY-MM-DD date: ${v}`);
  return v;
}

// Never throws: a failure is logged, posted to the main channel and returned as { ok: false }.
// A dry run reads the feed and Close and logs what it would do; it posts and records nothing.
// `clock` and `concurrency` exist for scripts/checkLapseNudges.ts (a virtual clock for the time
// budget, and the pool size).
export async function runLapseNudges(opts: { dryRun?: boolean; now?: Date; clock?: () => number; concurrency?: number } = {}, deps: LapseNudgeDeps = realDeps): Promise<LapseNudgeResult> {
  const clock = opts.clock ?? Date.now;
  const concurrency = Math.max(1, opts.concurrency ?? DRAFT_CONCURRENCY);
  const dryRun = !!opts.dryRun;
  const now = opts.now ?? new Date();
  const today = pacificDate(now);
  const mode = nudgeMode();
  const result: LapseNudgeResult = { ok: true, mode, dryRun, today, teachers: 0, cards: 0, first: 0, second: 0, heldOut: 0, waitingContact: 0, waitingSchoolLimit: 0, deferred: 0, schoolCards: 0, schoolStopped: 0, notDrafted: 0, templateDrafts: 0, leftAlone: {} };
  const post = async (text: string, how: (text: string) => Promise<void>) => {
    if (dryRun) return;
    try { await how(text); } catch (err) { console.warn('[lapseNudges] Slack post failed:', closeErrorText(err)); }
  };
  const leaveAlone = (t: NudgeTeacher, reason: string) => {
    result.leftAlone[reason] = (result.leftAlone[reason] ?? 0) + 1;
    console.log(`[lapseNudges] teacher ${t.teacherId}: left alone (${reason})`);
  };
  const finish = () => { console.log(`[lapseNudges] ${JSON.stringify(result)}`); return result; };
  try {
    const t0 = clock();
    // A dry run may be asked for on any weekday; holidays and summer still stop it.
    const notToday = noRunReason(today, { anyWeekday: dryRun, runOn: envOptional('LAPSE_NUDGE_RUN_ON') });
    if (notToday) { result.notToday = notToday; return finish(); }
    const until = holdoutUntil();
    const cutoff = lastBefore(today);
    result.lastBefore = cutoff;

    const body = await deps.fetchCandidates({ since: schoolYearStart(today), last_before: cutoff });
    const raw = teachersOf(body);
    result.latestUsageDate = String(body.latest_usage_date ?? '');
    if (isFeedStale(body.latest_usage_date, today)) {
      result.stale = true;
      console.warn(`[lapseNudges] stale feed: latest_usage_date=${result.latestUsageDate || '(none)'}, today=${today}; no cards`);
      await post(`:warning: *Teacher check-ins: the usage feed looks stale, so no cards were made.* Its newest usage is ${result.latestUsageDate || 'missing'} and today is ${today} (more than 4 days old counts as broken, not counting holiday weeks).`, deps.postNote);
      return finish();
    }
    const teachers = raw.map(parseTeacher).filter((t): t is NudgeTeacher => !!t);
    result.teachers = teachers.length;

    // The rules that need nothing from Close come first, so a quiet day makes no Close calls.
    const ctx = { today, mode, excludedTeacherIds: parseExcludedIds(envOptional('HEALTH_EXCLUDED_TEACHER_IDS')) };
    const due: Array<{ t: NudgeTeacher; kind: NudgeKind; firstSentAt?: string }> = [];
    for (const t of [...teachers].sort(longestLapsedFirst)) {
      const v = verdict(t, ctx);
      if ('skip' in v) leaveAlone(t, v.skip); else due.push({ t, ...v });
    }
    if (!due.length) return finish();

    // Close: every lead with an NCES ID (matched as the health job matches them) and the leads
    // with an active deal, each in one paginated listing.
    const ids = await deps.leadFieldIds();
    const wanted = ['School NCES', 'District NCES'].map((f) => ids.get(f.toLowerCase())).filter((id): id is string => !!id);
    if (wanted.length < 2) throw new Error('Close has no "School NCES" / "District NCES" lead field');
    const leads = (await deps.listLeads(LEADS_QUERY, wanted)).map((row) => toHealthLead(row, ids));
    if (!leads.some((l) => l.schoolNces)) throw new Error(`Close returned ${leads.length} leads and none has a School NCES`);
    const { byKey } = chooseSchoolLeads(leads);
    const districtLeads = new Map<string, HealthLead[]>();
    for (const l of leads) {
      const key = normNces(l.districtNces);
      if (key && !normNces(l.schoolNces)) districtLeads.set(key, [...(districtLeads.get(key) ?? []), l]);
    }
    const active = await deps.activeDealLeadIds();

    const schoolCards = schoolCardsThisWeek(teachers, today, mode);
    const recentIso = `${addDays(today, -RECENT_CONTACT_DAYS)}T00:00:00Z`;
    const record = async (t: NudgeTeacher, kind: NudgeKind, action: NudgeAction, extra: Partial<NudgeRecord> = {}) => {
      try {
        await deps.recordNudge({ teacher_id: t.teacherId, nces_school_id: t.ncesSchoolId, kind, action, lapse_started_on: t.lastSessionDate, ...extra });
      } catch (err) {
        // Without the log the job has no memory: stop rather than post cards it will post again.
        throw new Error(`the nudge log could not be written, so the run stopped ("${action}" for teacher ${t.teacherId} is not recorded): ${closeErrorText(err)}`);
      }
    };

    // The rules that need only the leads.
    interface Eligible { t: NudgeTeacher; kind: NudgeKind; firstSentAt?: string; lead: HealthLead; district: HealthLead[] }
    const eligible: Eligible[] = [];
    for (const { t, kind, firstSentAt } of due) {
      const lead = byKey.get(t.schoolKey);
      if (!lead) { leaveAlone(t, 'school has no Close lead'); continue; }
      const district = districtLeads.get(normNces(lead.districtNces) || t.districtKey) ?? [];
      if (![lead, ...district].some((l) => active.has(l.id))) { leaveAlone(t, 'no active deal'); continue; }
      if (isHeldOut(t.teacherId, today, until)) {
        if (heldOutLogged(t)) { leaveAlone(t, 'held out (already recorded)'); continue; }
        if (!dryRun) await record(t, kind, 'held_out', { actor: 'job' });
        result.heldOut++;
        console.log(`[lapseNudges] teacher ${t.teacherId}: held out for the comparison group`);
        continue;
      }
      eligible.push({ t, kind, firstSentAt, lead, district });
    }

    // Who at each school ran a session since the lapse cut-off (one read of the health feed).
    const schools: Map<string, SchoolUsage> = eligible.length
      ? aggregateSchools(teachersOf(await deps.fetchHealth({ since: schoolYearStart(today), from: addDays(cutoff, 1), to: today })), ctx.excludedTeacherIds)
      : new Map();

    // Close context, read once per lead in a run.
    const yearIso = `${addDays(today, -365 * NOTES_MONTHS / 12)}T00:00:00Z`;
    const recentActivityIso = `${addDays(today, -ACTIVITY_DAYS)}T00:00:00Z`;
    interface LeadContext { opportunities: CloseOpportunityRow[]; notes: CloseNoteRow[]; activities: CloseActivityRow[]; emails: CloseEmailRow[] | null }
    const leadCache = new Map<string, Promise<LeadContext>>();
    const leadContext = (leadId: string) => {
      let hit = leadCache.get(leadId);
      if (!hit) {
        hit = (async () => ({
          opportunities: await deps.leadOpportunities([leadId]),
          notes: await deps.leadNotesSince(leadId, yearIso),
          activities: await deps.leadActivitiesSince(leadId, recentActivityIso),
          // Only for "was this teacher ever emailed": a lead too busy to list is "could not tell".
          emails: await deps.leadEmailsSince(leadId, yearIso).catch((err) => { console.warn(`[lapseNudges] 12-month emails on ${leadId} not read:`, closeErrorText(err)); return null; }),
        }))();
        hit.catch(() => leadCache.delete(leadId));
        leadCache.set(leadId, hit);
      }
      return hit;
    };
    const schoolContext = async (t: NudgeTeacher, lead: HealthLead, district: HealthLead[]): Promise<CheckinContext> => {
      const out: CheckinContext = { opportunities: [], notes: [], activities: [], teacherEmailed: false, othersActive: null, colleagues: [] };
      for (const l of [lead, ...district.slice(0, 2)]) {
        const role: LeadRole = l === lead ? 'school' : 'district';
        const c = await leadContext(l.id);
        out.opportunities.push(...c.opportunities.map((o) => ({ lead: role, statusLabel: o.statusLabel, statusType: o.statusType, note: o.note, dateUpdated: o.dateUpdated })));
        out.notes.push(...c.notes.map((n) => ({ lead: role, date: n.date, text: n.text })));
        out.activities.push(...c.activities.map((a) => ({ lead: role, kind: a.kind, date: a.date, subject: a.subject, direction: a.direction, from: a.from, to: a.to, text: a.text })));
        if (c.emails === null) { if (out.teacherEmailed === false) out.teacherEmailed = null; }
        else if (t.email && contactedSince(c.emails, t.email, yearIso)) out.teacherEmailed = true;
      }
      const s = schools.get(t.schoolKey);
      out.othersActive = s ? s.activeTeachers : null; // this teacher has no session in that window
      out.colleagues = [...new Set(teachers.filter((x) => x.schoolKey === t.schoolKey && x.teacherId !== t.teacherId).map((x) => [x.firstName, x.lastName].filter(Boolean).join(' ')).filter(Boolean))];
      return out;
    };
    const notDrafted: string[] = [];

    // A whole school that went quiet: one card for the school, no teacher emails this lapse.
    const stopped = new Set<string>();
    for (const key of [...new Set(eligible.map((e) => e.t.schoolKey))]) {
      const s = schools.get(key);
      if (!s || s.teachersEver < SCHOOL_STOPPED_MIN_TEACHERS || s.sessionsWindow > 0) continue;
      stopped.add(key);
      const list = eligible.filter((e) => e.t.schoolKey === key);
      const { lead, district } = list[0];
      const school = cardData(list[0].t, list[0].kind, lead.id, today).school;
      const names = list.map((e) => cardData(e.t, e.kind, lead.id, today).name);
      // One card per school per lapse: none yet if no teacher there was skipped for this since
      // the school's last session.
      // In preview the card is shown but nothing is decided, so a preview's card only counts in
      // preview, and a real one only outside it.
      const preview = mode === 'preview';
      const schoolRow = (n: { action: string; note: string }) => (preview ? n.action === 'previewed' && n.note.startsWith(previewOutcomeNote(SCHOOL_STOPPED_NOTE, '')) : n.action === 'skipped' && n.note.startsWith(SCHOOL_STOPPED_NOTE));
      const carded = teachers.some((x) => x.schoolKey === key && x.nudges.some((n) => schoolRow(n) && n.day >= s.lastSessionDate));
      let ts: string | undefined;
      if (!carded) {
        if (dryRun) console.log(`[lapseNudges] would post a whole-school card for ${school} (${names.join(', ')})`);
        else {
          let contextLines: string[];
          try { contextLines = codeContextLines(await schoolContext(list[0].t, lead, district)); } catch (err) { contextLines = [`Close could not be read for this school: ${closeErrorText(err).slice(0, 150)}`]; }
          ts = await deps.postCard(schoolCardBlocks({ school, leadId: lead.id, leadUrl: closeLeadUrl(lead.id), teachers: names, lastSession: s.lastSessionDate, contextLines }), `Whole school went quiet: ${school}`);
          if (!ts) throw new Error(`Slack did not accept the whole-school card for ${school}, so the run stopped`);
        }
        result.schoolCards++;
      }
      for (const e of list) {
        if (!dryRun) await record(e.t, e.kind, preview ? 'previewed' : 'skipped', { actor: 'job', note: preview ? previewOutcomeNote(SCHOOL_STOPPED_NOTE, 'whole school went quiet') : SCHOOL_STOPPED_NOTE, ...(ts ? { slack_ts: ts } : {}) });
        leaveAlone(e.t, 'whole school went quiet');
        result.schoolStopped++;
      }
      notDrafted.push(schoolStoppedLine(school, names, !carded));
    }

    // Drafting, a few teachers at a time. A window is filled in order (longest lapsed first) with
    // the cheap per-teacher checks, its drafts are made at the same time, then its cards are
    // posted and logged in that same order before the next window starts.
    type Work =
      | { kind: 'replied'; t: NudgeTeacher }
      | { kind: 'draft'; t: NudgeTeacher; nudgeKind: NudgeKind; data: ReturnType<typeof cardData>; input: PromptInput; lead: HealthLead; district: HealthLead[] };
    const queue = eligible.filter((e) => !stopped.has(e.t.schoolKey));
    const draft = async (w: Extract<Work, { kind: 'draft' }>): Promise<DraftOutcome> => {
      try {
        w.input.context = await schoolContext(w.t, w.lead, w.district);
        return await draftCheckin(w.input, deps.callModel);
      } catch (err) {
        const msg = closeErrorText(err);
        console.error(`[lapseNudges] Close context for teacher ${w.t.teacherId} not read:`, msg);
        return { ...templateOutcome(w.input, TEMPLATE_NO_CONTEXT), contextLines: [`Close could not be read: ${msg.slice(0, 150)}`] };
      }
    };
    let next = 0;
    while (next < queue.length) {
      const window: Work[] = [];
      const reserved = new Map<string, number>(); // cards this window may post, per school
      let drafts = 0;
      while (next < queue.length && drafts < concurrency) {
        const { t, kind, firstSentAt, lead, district } = queue[next];
        const committed = schoolCards.get(t.schoolKey) ?? 0;
        if (committed >= SCHOOL_CARDS_PER_WEEK) { next++; result.waitingSchoolLimit++; continue; }
        // The limit may only be reached by a draft in this window that is not posted yet (it may
        // turn out not to need a card): decide this teacher in the next window.
        if (committed + (reserved.get(t.schoolKey) ?? 0) >= SCHOOL_CARDS_PER_WEEK) break;
        if (clock() - t0 > RUN_BUDGET_MS) { result.deferred += queue.length - next; next = queue.length; break; }
        next++;

        // Only now the per-teacher Close calls: emails on the school lead and its district lead(s).
        const sinceIso = firstSentAt && Date.parse(firstSentAt) < Date.parse(recentIso) ? firstSentAt : recentIso;
        const emails: CloseEmailRow[] = [];
        for (const l of [lead, ...district.slice(0, 2)]) emails.push(...(await deps.leadEmailsSince(l.id, sinceIso)));
        if (kind === 'second' && firstSentAt && repliedSince(emails, t.email, firstSentAt)) { window.push({ kind: 'replied', t }); continue; }
        if (contactedSince(emails, t.email, recentIso)) { result.waitingContact++; console.log(`[lapseNudges] teacher ${t.teacherId}: waiting (in touch in the last ${RECENT_CONTACT_DAYS} days)`); continue; }

        const data = cardData(t, kind, lead.id, today);
        if (dryRun) {
          // No Close context and no model call in a dry run: it only works out who is due.
          console.log(`[lapseNudges] would draft a ${kind} check-in for teacher ${t.teacherId} at ${data.school} (last session ${t.lastSessionDate}, lead ${lead.id})`);
          schoolCards.set(t.schoolKey, committed + 1);
          result.cards++;
          result[kind]++;
          continue;
        }
        reserved.set(t.schoolKey, (reserved.get(t.schoolKey) ?? 0) + 1);
        drafts++;
        window.push({ kind: 'draft', t, nudgeKind: kind, data, lead, district, input: { kind, teacher: t, today, senderName: senderName(), firstSentAt, context: { opportunities: [], notes: [], activities: [], teacherEmailed: null, othersActive: null, colleagues: [] } } });
      }
      const outcomes = await Promise.all(window.map((w) => (w.kind === 'draft' ? draft(w) : Promise.resolve(null))));

      for (let k = 0; k < window.length; k++) {
        const w = window[k];
        const t = w.t;
        if (w.kind === 'replied') {
          // Recorded, so the same lookup isn't repeated on every run for the rest of the lapse.
          if (!dryRun) await record(t, 'second', 'skipped', { actor: 'job', note: 'teacher replied' });
          leaveAlone(t, 'replied to the first check-in');
          continue;
        }
        const outcome = outcomes[k]!;
        const { nudgeKind: kind, data, lead } = w;
        if (outcome.errors) console.warn(`[lapseNudges] teacher ${t.teacherId}: template draft (${outcome.errors.join('; ').slice(0, 500)})`);
        if (outcome.situation !== 'check_in') {
          // In preview nothing is decided: shown in the summary, decided again in draft or live.
          if (mode === 'preview') await record(t, kind, 'previewed', { actor: 'job', note: previewOutcomeNote(outcome.situation, outcome.reason) });
          else await record(t, kind, 'skipped', { actor: 'job', note: `${outcome.situation}: ${outcome.reason}`.slice(0, 300) });
          leaveAlone(t, outcome.situation === 'pilot_ended' ? 'pilot ended' : 'known reason');
          result.notDrafted++;
          notDrafted.push(notDraftedLine(data.name, data.school, outcome.situation, outcome.reason));
          continue;
        }
        if (outcome.source === 'template') result.templateDrafts++;
        const ts = await deps.postCard(cardBlocks(data, outcome.email!, { mode, sender: senderLabel(), leadUrl: closeLeadUrl(lead.id), contextLines: outcome.contextLines, draftNote: outcome.draftNote }), `Check-in for ${data.name} at ${data.school}`);
        if (!ts) throw new Error(`Slack did not accept the card for teacher ${t.teacherId}, so the run stopped`);
        await record(t, kind, mode === 'preview' ? 'previewed' : 'drafted', { slack_ts: ts, actor: 'job', ...(mode === 'preview' ? { note: PREVIEW_VERSION } : { subject: outcome.email!.subject, body: outcome.email!.body }) });
        schoolCards.set(t.schoolKey, (schoolCards.get(t.schoolKey) ?? 0) + 1);
        result.cards++;
        result[kind]++;
      }
    }

    const summary = summaryLine({ mode, senderName: senderName(), cards: result.cards, heldOut: result.heldOut, waiting: result.waitingContact + result.waitingSchoolLimit + result.deferred, notDrafted });
    if (summary) await post(summary, deps.postReport);
    return finish();
  } catch (err) {
    const msg = closeErrorText(err);
    console.error('[lapseNudges] failed:', msg);
    await post(`:warning: *Teacher check-in job failed* (${mode}): \`${msg.slice(0, 500)}\``, deps.postNote);
    result.ok = false;
    result.error = msg;
    return finish();
  }
}
