import axios from 'axios';
import { envOptional } from './env';
import { postBlocks, postInfoNote } from './slack';
import {
  CloseActivityRow,
  CloseCallSummaryRow,
  CloseContactRow,
  CloseEmailRow,
  CloseLeadRow,
  CloseNoteRow,
  CloseOpportunityRow,
  CloseTaskRow,
  closeErrorText,
  closeLeadUrl,
  customFieldIds,
  listActiveOpportunityLeadIds,
  listLeadActivitiesSince,
  listLeadCallSummariesSince,
  listLeadContacts,
  listLeadEmailsSince,
  listLeadNotesSince,
  listLeadOpenTasks,
  listLeadOpportunities,
  listLeads,
} from './closeCrm';
import { LEADS_QUERY, UsageQuery, fetchUsage, salesOpsBase, teachersOf, toHealthLead } from './usageHealth';
import { HealthLead, SchoolUsage, addDays, aggregateSchools, chooseSchoolLeads, isDate, isFeedStale, normNces, pacificDate, parseExcludedIds, schoolYearStart } from './usageHealthRules';
import {
  ACTIVITY_DAYS,
  CALL_DAYS,
  CallModel,
  CheckinContext,
  DraftOutcome,
  LeadRole,
  NOTES_MONTHS,
  PromptInput,
  TEMPLATE_NO_CONTEXT,
  alreadyOnIt,
  closeFirstName,
  codeContextLines,
  contactFor,
  draftCheckin,
  notClassroomTeacher,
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
  SCHOOL_POSTS_PER_WEEK,
  TEACHERS_PER_SCHOOL_POST,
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
  schoolPostBlocks,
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
// After Katie's review of the first 29 cards (2026-12-10):
// - A teacher who ran any session since the cut-off, even one with fewer than two pairs, is not
//   carded; Approve checks again before sending, and the nightly health job turns cards whose
//   teacher started again into "back in action" (src/checkinCardRefresh.ts).
// - Close context includes Fathom call summaries, open tasks, upcoming meetings and longer deal
//   notes; the card's Close lines are written by code. An open task or a recent or upcoming call on
//   the school's own lead (or one naming the teacher) means no card. Close contact titles that are
//   not classroom teachers (coach, TOSA, principal...) mean no card, and the name Close uses is
//   the one in the email.
// - One post per school with each teacher's card in its thread, once a week per school.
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
  leadActivitiesSince(leadId: string, sinceIso: string): Promise<CloseActivityRow[]>; // emails with text, meetings (upcoming ones too)
  leadCallSummariesSince(leadId: string, sinceIso: string): Promise<CloseCallSummaryRow[]>; // Fathom call summaries
  leadOpenTasks(leadId: string): Promise<CloseTaskRow[]>;
  leadContacts(leadId: string): Promise<CloseContactRow[]>;
  callModel: CallModel; // one Anthropic call: prompt in, raw text out
  postCard(blocks: any[], text: string, threadTs?: string): Promise<string | undefined>; // the health channel (in a thread when given); returns the card's ts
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
  fetchHealth: fetchUsage, leadOpportunities: listLeadOpportunities, leadNotesSince: listLeadNotesSince, leadActivitiesSince: listLeadActivitiesSince,
  leadCallSummariesSince: listLeadCallSummariesSince, leadOpenTasks: listLeadOpenTasks, leadContacts: listLeadContacts, callModel: callCheckinModel,
  postCard: (blocks, text, threadTs) => postBlocks(blocks, text, healthChannel(), threadTs),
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
  waitingSchoolLimit: number; // the school already had its cards this week (or more than 8 are due)
  smallSessions: number; // ran a session (any size) since the cut-off, so not really stopped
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
  const result: LapseNudgeResult = { ok: true, mode, dryRun, today, teachers: 0, cards: 0, first: 0, second: 0, heldOut: 0, waitingContact: 0, waitingSchoolLimit: 0, smallSessions: 0, deferred: 0, schoolCards: 0, schoolStopped: 0, notDrafted: 0, templateDrafts: 0, leftAlone: {} };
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

    // Who ran any session at all since the lapse cut-off, however small (one read of the health
    // feed with min_pairs 0). Katie, 2026-12-10: teachers who ran sessions with fewer than two pairs
    // were carded as stopped, and so was a school where one teacher had started again.
    const recent = eligible.length
      ? teachersOf(await deps.fetchHealth({ since: schoolYearStart(today), from: addDays(cutoff, 1), to: today, minPairs: 0 }))
      : [];
    const schools: Map<string, SchoolUsage> = aggregateSchools(recent, ctx.excludedTeacherIds);
    const ranSince = new Set<string>();
    for (const r of recent as any[]) if (r && Number(r.sessions_window) > 0) ranSince.add(`${String(r.teacher_id)}|${normNces(r.nces_school_id)}`);
    const stillQuiet: Eligible[] = [];
    for (const e of eligible) {
      if (ranSince.has(`${e.t.teacherId}|${e.t.schoolKey}`)) { leaveAlone(e.t, 'ran a session since the cut-off (fewer than 2 pairs)'); result.smallSessions++; continue; }
      stillQuiet.push(e);
    }

    // Close context, read once per lead in a run.
    const yearIso = `${addDays(today, -365 * NOTES_MONTHS / 12)}T00:00:00Z`;
    const recentActivityIso = `${addDays(today, -ACTIVITY_DAYS)}T00:00:00Z`;
    const callsIso = `${addDays(today, -CALL_DAYS)}T00:00:00Z`;
    interface LeadContext { opportunities: CloseOpportunityRow[]; notes: CloseNoteRow[]; activities: CloseActivityRow[]; calls: CloseCallSummaryRow[]; tasks: CloseTaskRow[]; contacts: CloseContactRow[]; emails: CloseEmailRow[] | null }
    const leadCache = new Map<string, Promise<LeadContext>>();
    const soft = async <T,>(what: string, leadId: string, p: Promise<T[]>): Promise<T[]> => p.catch((err) => { console.warn(`[lapseNudges] ${what} on ${leadId} not read:`, closeErrorText(err)); return []; });
    const leadContext = (leadId: string) => {
      let hit = leadCache.get(leadId);
      if (!hit) {
        hit = (async () => ({
          opportunities: await deps.leadOpportunities([leadId]),
          notes: await deps.leadNotesSince(leadId, yearIso),
          activities: await deps.leadActivitiesSince(leadId, recentActivityIso),
          // Newer reads: a failure leaves them out rather than turning the draft into a template.
          calls: await soft('call summaries', leadId, deps.leadCallSummariesSince(leadId, callsIso)),
          tasks: await soft('open tasks', leadId, deps.leadOpenTasks(leadId)),
          contacts: await soft('contacts', leadId, deps.leadContacts(leadId)),
          // Only for "was this teacher ever emailed": a lead too busy to list is "could not tell".
          emails: await deps.leadEmailsSince(leadId, yearIso).catch((err) => { console.warn(`[lapseNudges] 12-month emails on ${leadId} not read:`, closeErrorText(err)); return null; }),
        }))();
        hit.catch(() => leadCache.delete(leadId));
        leadCache.set(leadId, hit);
      }
      return hit;
    };
    const schoolContext = async (t: NudgeTeacher, lead: HealthLead, district: HealthLead[]): Promise<CheckinContext & { contacts: CloseContactRow[] }> => {
      const out: CheckinContext & { contacts: CloseContactRow[] } = { opportunities: [], notes: [], activities: [], tasks: [], leadsRead: [], teacherEmailed: false, othersActive: null, colleagues: [], contacts: [] };
      for (const l of [lead, ...district.slice(0, 2)]) {
        const role: LeadRole = l === lead ? 'school' : 'district';
        const c = await leadContext(l.id);
        out.leadsRead!.push(`${role} lead ${l.name.trim() || l.id}`);
        out.opportunities.push(...c.opportunities.map((o) => ({ lead: role, statusLabel: o.statusLabel, statusType: o.statusType, note: o.note, dateUpdated: o.dateUpdated })));
        out.notes.push(...c.notes.map((n) => ({ lead: role, date: n.date, text: n.text })));
        out.activities.push(...c.activities.map((a) => ({ lead: role, kind: a.kind, date: a.date, subject: a.subject, direction: a.direction, from: a.from, to: a.to, text: a.text })));
        out.activities.push(...c.calls.map((a) => ({ lead: role, kind: 'call' as const, date: a.date, subject: a.title, direction: '', from: '', to: [], text: a.text })));
        out.tasks!.push(...c.tasks.map((x) => ({ lead: role, date: x.date, text: x.text })));
        out.contacts.push(...c.contacts);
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
    for (const key of [...new Set(stillQuiet.map((e) => e.t.schoolKey))]) {
      const s = schools.get(key);
      if (!s || s.teachersEver < SCHOOL_STOPPED_MIN_TEACHERS || s.sessionsWindow > 0) continue;
      stopped.add(key);
      const list = stillQuiet.filter((e) => e.t.schoolKey === key);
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
          try { contextLines = codeContextLines(await schoolContext(list[0].t, lead, district), today); } catch (err) { contextLines = [`Close could not be read for this school: ${closeErrorText(err).slice(0, 150)}`]; }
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

    // Drafting, one school at a time (longest lapsed first): every due teacher at a school is
    // decided together and, if any needs a check-in, the school gets one post with their cards
    // in its thread (Katie, 2026-12-10). A school that already had cards this week waits.
    interface Draft { t: NudgeTeacher; kind: NudgeKind; firstSentAt?: string; lead: HealthLead; district: HealthLead[]; input: PromptInput }
    const draft = async (w: Draft): Promise<DraftOutcome & { note?: string; schoolLines?: string[] }> => {
      let c: CheckinContext & { contacts: CloseContactRow[] };
      try {
        c = await schoolContext(w.t, w.lead, w.district);
      } catch (err) {
        const msg = closeErrorText(err);
        console.error(`[lapseNudges] Close context for teacher ${w.t.teacherId} not read:`, msg);
        return { ...templateOutcome(w.input, TEMPLATE_NO_CONTEXT), contextLines: [`Close could not be read: ${msg.slice(0, 150)}`] };
      }
      const schoolLines = codeContextLines(c, today);
      const contact = contactFor(c.contacts, w.t.email);
      if (contact && notClassroomTeacher(contact.title)) return { situation: 'known_reason', reason: `not a classroom teacher in Close (${contact.title.slice(0, 60)})`, contextLines: schoolLines, source: 'rule', schoolLines };
      const onIt = alreadyOnIt(c, w.t, today);
      if (onIt) return { situation: 'known_reason', reason: `${senderName()} is already on it: ${onIt}`, contextLines: schoolLines, source: 'rule', schoolLines };
      // The name Close uses for them ("Mike"), when it differs from the account's.
      const goesBy = contact ? closeFirstName(contact.name) : '';
      const renamed = goesBy && goesBy.toLowerCase() !== w.t.firstName.toLowerCase();
      w.input.teacher = renamed ? { ...w.t, firstName: goesBy } : w.t;
      w.input.context = c;
      const out = await draftCheckin(w.input, deps.callModel);
      // The card shows facts from code; the model only adds its one-line reason.
      const lines = out.source === 'model' ? [`Why a check-in (AI): ${out.reason}`] : [];
      return { ...out, contextLines: [...lines, ...(renamed ? [`Goes by ${goesBy} in Close (the account says ${w.t.firstName})`] : [])], schoolLines, ...(renamed ? { note: goesBy } : {}) };
    };
    // Schools in order of their longest-lapsed teacher; a window takes whole schools until it holds
    // `concurrency` drafts, drafts them all at once, then posts school by school.
    const bySchool = new Map<string, Eligible[]>();
    for (const e of stillQuiet) if (!stopped.has(e.t.schoolKey)) bySchool.set(e.t.schoolKey, [...(bySchool.get(e.t.schoolKey) ?? []), e]);
    const schoolQueue = [...bySchool.entries()];
    interface SchoolWork { key: string; lead: HealthLead; work: Draft[] }
    let next = 0;
    while (next < schoolQueue.length) {
      const window: SchoolWork[] = [];
      let drafts = 0;
      while (next < schoolQueue.length && drafts < concurrency) {
        const [key, list] = schoolQueue[next];
        if ((schoolCards.get(key) ?? 0) >= SCHOOL_POSTS_PER_WEEK) { next++; result.waitingSchoolLimit += list.length; continue; }
        if (clock() - t0 > RUN_BUDGET_MS) { result.deferred += schoolQueue.slice(next).reduce((n, [, l]) => n + l.length, 0); next = schoolQueue.length; break; }
        next++;
        const { lead, district } = list[0];
        const work: Draft[] = [];
        for (const { t, kind, firstSentAt } of list) {
          if (work.length >= TEACHERS_PER_SCHOOL_POST) { result.waitingSchoolLimit++; continue; }
          // The per-teacher Close calls: emails on the school lead and its district lead(s).
          const sinceIso = firstSentAt && Date.parse(firstSentAt) < Date.parse(recentIso) ? firstSentAt : recentIso;
          const emails: CloseEmailRow[] = [];
          for (const l of [lead, ...district.slice(0, 2)]) emails.push(...(await deps.leadEmailsSince(l.id, sinceIso)));
          if (kind === 'second' && firstSentAt && repliedSince(emails, t.email, firstSentAt)) {
            // Recorded, so the same lookup isn't repeated on every run for the rest of the lapse.
            if (!dryRun) await record(t, 'second', 'skipped', { actor: 'job', note: 'teacher replied' });
            leaveAlone(t, 'replied to the first check-in');
            continue;
          }
          if (contactedSince(emails, t.email, recentIso)) { result.waitingContact++; console.log(`[lapseNudges] teacher ${t.teacherId}: waiting (in touch in the last ${RECENT_CONTACT_DAYS} days)`); continue; }
          if (dryRun) {
            // No Close context and no model call in a dry run: it only works out who is due.
            console.log(`[lapseNudges] would draft a ${kind} check-in for teacher ${t.teacherId} at ${t.schoolName} (last session ${t.lastSessionDate}, lead ${lead.id})`);
            result.cards++;
            result[kind]++;
            continue;
          }
          work.push({ t, kind, firstSentAt, lead, district, input: { kind, teacher: t, today, senderName: senderName(), firstSentAt, context: { opportunities: [], notes: [], activities: [], teacherEmailed: null, othersActive: null, colleagues: [] } } });
        }
        if (!work.length) continue;
        window.push({ key, lead, work });
        drafts += work.length;
      }
      const all = window.flatMap((w) => w.work);
      const outcomes = new Map<Draft, Awaited<ReturnType<typeof draft>>>();
      await Promise.all(all.map(async (w) => { outcomes.set(w, await draft(w)); }));

      for (const { key, lead, work } of window) {
        const cards: Array<{ w: Draft; o: Awaited<ReturnType<typeof draft>> }> = [];
        for (const w of work) {
          const o = outcomes.get(w)!;
          const data = cardData(w.t, w.kind, lead.id, today);
          if (o.errors) console.warn(`[lapseNudges] teacher ${w.t.teacherId}: template draft (${o.errors.join('; ').slice(0, 500)})`);
          if (o.situation !== 'check_in') {
            // In preview nothing is decided: shown in the summary, decided again in draft or live.
            if (mode === 'preview') await record(w.t, w.kind, 'previewed', { actor: 'job', note: previewOutcomeNote(o.situation, o.reason) });
            else await record(w.t, w.kind, 'skipped', { actor: 'job', note: `${o.situation}: ${o.reason}`.slice(0, 300) });
            leaveAlone(w.t, o.situation === 'pilot_ended' ? 'pilot ended' : o.source === 'rule' ? o.reason.split(':')[0] : 'known reason');
            result.notDrafted++;
            notDrafted.push(notDraftedLine(data.name, data.school, o.situation, o.reason));
            continue;
          }
          cards.push({ w, o });
        }
        if (!cards.length) continue;

        const display = (c: (typeof cards)[number]) => { const d = cardData(c.w.t, c.w.kind, lead.id, today); return c.o.note ? { ...d, name: `${c.o.note} ${c.w.t.lastName}`.trim().slice(0, 80) } : d; };
        const school = display(cards[0]).school;
        const parent = await deps.postCard(schoolPostBlocks({ school, leadUrl: closeLeadUrl(lead.id), teachers: cards.map((c) => display(c).name), contextLines: cards[0].o.schoolLines ?? [], mode }), `Check-ins at ${school}`);
        if (!parent) throw new Error(`Slack did not accept the post for ${school}, so the run stopped`);
        for (const c of cards) {
          const data = display(c);
          if (c.o.source === 'template') result.templateDrafts++;
          const ts = await deps.postCard(cardBlocks(data, c.o.email!, { mode, sender: senderLabel(), leadUrl: closeLeadUrl(lead.id), contextLines: c.o.contextLines, draftNote: c.o.draftNote }), `Check-in for ${data.name} at ${data.school}`, parent);
          if (!ts) throw new Error(`Slack did not accept the card for teacher ${c.w.t.teacherId}, so the run stopped`);
          await record(c.w.t, c.w.kind, mode === 'preview' ? 'previewed' : 'drafted', { slack_ts: ts, actor: 'job', ...(mode === 'preview' ? { note: PREVIEW_VERSION } : { subject: c.o.email!.subject, body: c.o.email!.body }) });
          schoolCards.set(key, (schoolCards.get(key) ?? 0) + 1);
          result.cards++;
          result[c.w.kind]++;
        }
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
