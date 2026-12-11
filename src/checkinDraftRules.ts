// Drafting the check-in emails from what Close knows (Soren, 2026-11-29). He read a real preview
// card and found the template mechanical, and said an abrupt stop is often a pilot ending and the
// school not adopting, which Close notes usually show. So before drafting, the job reads the
// school's opportunities, notes, emails and meetings from Close (src/lapseNudges.ts), and one
// model call per teacher decides the situation and, for a check-in, writes the email.
//
// Pure: no network, no env, no clock. The model call is passed in, so scripts/checkLapseNudges.ts
// can drive every path (good draft, failed checks, API error) on fakes, and
// scripts/previewCheckinPrompt.ts can print the exact prompt.

import { NudgeEmail, NudgeKind, NudgeTeacher, SUBJECT, buildEmail, quietSincePhrase, whenPhrase } from './lapseNudgeRules';

export { quietSincePhrase };

export type Situation = 'check_in' | 'pilot_ended' | 'known_reason';
const SITUATIONS: readonly string[] = ['check_in', 'pilot_ended', 'known_reason'];

// Raised 2026-12-10: Katie keeps most of what she learns in long deal notes and Fathom call
// summaries on the district lead, and the old 600-character cut lost it.
export const CONTEXT_CAP = 24_000; // characters of Close context sent to the model
export const NOTE_CHARS = 1_500;
export const BODY_CHARS = 600;
export const OPP_NOTE_CHARS = 2_500;
export const CALL_CHARS = 4_000;
export const NOTES_MONTHS = 12;
export const ACTIVITY_DAYS = 60;
export const CALL_DAYS = 120; // call summaries this recent are read
// Katie is already on it (2026-12-10): no teacher card when the school's own lead has an open task,
// a call in the last RECENT_CALL_DAYS days or a meeting in the next UPCOMING_MEETING_DAYS days, or
// when this teacher is on such a meeting.
export const RECENT_CALL_DAYS = 30;
export const UPCOMING_MEETING_DAYS = 120; // LVJUSD's renewal call was booked two months out
export const REASON_CHARS = 120;
export const CONTEXT_LINE_CHARS = 200;
export const WORDS: Record<NudgeKind, [number, number]> = { first: [60, 110], second: [40, 70] };

// ---- what Close and the feeds say about one teacher ----

export type LeadRole = 'school' | 'district';
export interface CtxOpportunity { lead: LeadRole; statusLabel: string; statusType: string; note: string; dateUpdated: string }
export interface CtxNote { lead: LeadRole; date: string; text: string }
export interface CtxActivity { lead: LeadRole; kind: 'email' | 'meeting' | 'call'; date: string; subject: string; direction: string; from: string; to: string[]; text: string }
export interface CtxTask { lead: LeadRole; date: string; text: string }

export interface CheckinContext {
  opportunities: CtxOpportunity[];
  notes: CtxNote[]; // last 12 months
  activities: CtxActivity[]; // emails and meetings (last 60 days, plus upcoming meetings), call summaries (last 120 days)
  tasks?: CtxTask[]; // open tasks
  leadsRead?: string[]; // e.g. "school lead Arroyo Seco Elementary", shown on the card so a missing district is visible
  teacherEmailed: boolean | null; // any email to or from the teacher in the last 12 months; null = could not tell
  othersActive: number | null; // other teachers at the school with a session since the lapse cut-off; null = unknown
  colleagues: string[]; // other teachers' names at the school (never to appear in an email)
}

// ---- phrases computed in code, so the model never sees a day number it could repeat ----

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
// How much they used it, without a count.
export function usagePhrase(t: NudgeTeacher): string {
  const n = t.sessionsYear;
  const how = n <= 5 ? 'a handful of PeerTeach sessions' : n <= 11 ? 'PeerTeach sessions fairly regularly' : 'PeerTeach sessions very regularly';
  const classes = t.classes.length;
  const with_ = classes >= 3 ? ' with several classes' : classes === 2 ? ' with two classes' : classes === 1 ? ' with one class' : '';
  return `ran ${how}${with_}`;
}

// ---- the Close context, capped ----

const clip = (s: string, n: number) => {
  const flat = String(s ?? '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return flat.length > n ? `${flat.slice(0, n - 1).trimEnd()}…` : flat;
};
const oneLine = (s: string, n: number) => clip(String(s ?? '').replace(/\s+/g, ' '), n);
const day = (iso: string) => String(iso ?? '').slice(0, 10) || '(no date)';
const byDateDesc = <T extends { date: string }>(a: T, b: T) => String(b.date).localeCompare(String(a.date));

interface Item { date: string; section: 'opp' | 'note' | 'activity' | 'task'; text: string }

function items(ctx: CheckinContext): Item[] {
  const out: Item[] = [];
  for (const o of ctx.opportunities) {
    out.push({ date: o.dateUpdated, section: 'opp', text: `- [${day(o.dateUpdated)}] ${o.lead} lead: "${oneLine(o.statusLabel, 80)}" (${o.statusType || 'unknown'})${o.note ? `. Note: ${oneLine(o.note, OPP_NOTE_CHARS)}` : ''}` });
  }
  for (const n of ctx.notes) out.push({ date: n.date, section: 'note', text: `- [${day(n.date)}] ${n.lead} lead:\n${clip(n.text, NOTE_CHARS)}` });
  for (const a of ctx.activities) {
    const head = a.kind === 'meeting'
      ? `- [${day(a.date)}] meeting on the ${a.lead} lead: "${oneLine(a.subject, 120)}"`
      : a.kind === 'call'
        ? `- [${day(a.date)}] call summary on the ${a.lead} lead (${oneLine(a.subject, 60)}):`
        : `- [${day(a.date)}] ${a.direction || 'email'} email on the ${a.lead} lead, from ${a.from || '?'} to ${a.to.slice(0, 4).join(', ') || '?'}: "${oneLine(a.subject, 120)}"`;
    out.push({ date: a.date, section: 'activity', text: a.text ? `${head}\n${clip(a.text, a.kind === 'call' ? CALL_CHARS : BODY_CHARS)}` : head });
  }
  for (const t of ctx.tasks ?? []) out.push({ date: t.date, section: 'task', text: `- [due ${day(t.date)}] open task on the ${t.lead} lead: ${oneLine(t.text, 200)}` });
  return out;
}

// The Close context as the model reads it: newest items kept, the oldest dropped first once the
// cap is reached. Each section lists newest first.
export function contextText(ctx: CheckinContext, cap = CONTEXT_CAP): { text: string; dropped: number } {
  const all = items(ctx).sort(byDateDesc);
  const kept: Item[] = [];
  let used = 0;
  for (const it of all) {
    if (used + it.text.length + 1 > cap) break; // this one and everything older is dropped
    kept.push(it);
    used += it.text.length + 1;
  }
  const section = (s: Item['section'], title: string, none: string) => {
    const rows = kept.filter((k) => k.section === s);
    return `${title}\n${rows.length ? rows.map((r) => r.text).join('\n') : none}`;
  };
  const dropped = all.length - kept.length;
  const text = [
    section('opp', 'OPPORTUNITIES (all statuses, newest first):', '(none on file)'),
    section('note', `NOTES (last ${NOTES_MONTHS} months, newest first):`, '(none)'),
    section('activity', `CALL SUMMARIES, EMAILS AND MEETINGS (emails last ${ACTIVITY_DAYS} days, calls last ${CALL_DAYS} days, upcoming meetings included; newest first):`, '(none)'),
    section('task', 'OPEN TASKS:', '(none)'),
    ...(dropped ? [`(${dropped} older item${dropped === 1 ? '' : 's'} left out to keep this short)`] : []),
  ].join('\n\n');
  return { text, dropped };
}

// ---- the prompt ----

export const STYLE_EXAMPLE = `Hi Alejandra,

I noticed your classes were on a roll with PeerTeach earlier this fall, and it's been quiet since mid September. Totally understand if your schedule got packed with other things!

Is there anything that got in the way? If it's finding the time, I'd love to show you a couple hacks for running quicker PeerTeach sessions and still getting all of the learning benefits. Would you like to meet for 20 min this week to brainstorm?

Katie`;

export function systemPrompt(senderName: string): string {
  return `You help ${senderName} at PeerTeach check in with teachers who ran PeerTeach sessions (peer tutoring in their classroom) for a while and then stopped. For one teacher you decide what is going on and, when a check-in fits, you write it. A teammate reads every draft before anything is sent.

SITUATION. Choose one, using the facts and the Close CRM context:
- "pilot_ended": the school's pilot or contract ended, or the school did not adopt or renew (for example the most relevant opportunity is lost, or a note says the pilot ended, they chose not to continue, or the budget was denied). No email is written.
- "known_reason": the notes or emails explain why this teacher stopped (on leave, moved school or role, left teaching, or it was already discussed with ${senderName}). No email is written.
- "check_in": everything else, including when the context says nothing relevant. Write the email.
Choose pilot_ended or known_reason only when the context clearly says so for this school or this teacher. An active or won opportunity means the school is still a customer. Do not guess.
If a call summary, note or email names this teacher (by first or last name) and says why their usage dropped or that ${senderName} already discussed them with the school (retiring, on leave, new principal, being followed up by the district), choose known_reason.

THE EMAIL (check_in only). Write as ${senderName}: warm, natural, a real person writing to a teacher.
- First check-in: 60 to 110 words, the shape of the style example: notice they were on a roll, say it has been quiet since the time given in the facts, an understanding line, ask what got in the way, offer a couple of hacks for running quicker sessions that keep the learning benefits, invite a 20 minute chat this week, sign "${senderName}".
- Second check-in (the first one got no reply): 40 to 70 words. Gently float the first note back up, keep the door open (if now is not the time, they can just reply and you won't nudge again), and repeat the hacks and 20 minute offer. Sign "${senderName}".
- Start with "Hi <first name>," exactly as given, and end with "${senderName}" on its own line.
- Never give exact session counts or exact dates (no day numbers). The only number allowed is 20 (the 20 minute chat). Use the time phrases given in the facts.
- No em dashes or en dashes. At most one exclamation mark.
- At most ONE specific detail from the context, and only if it is clearly true and natural for the teacher to hear (for example that their school runs PeerTeach on Wednesday flex days). Never mention money, prices, budgets, contracts, renewals, POs, invoices, pilots, other teachers by name, administrators or principals, or anything that shows internal notes or tracking (never "I saw in our notes", never how you know).
- Ask them to reply with a time that works. No links.
- Subject: short and human, like "${SUBJECT}".

STYLE EXAMPLE (a first check-in; match its voice and shape, not its exact words):
"""
${STYLE_EXAMPLE.replace(/\nKatie$/, `\n${senderName}`)}
"""

ANSWER with ONLY one JSON object and nothing else:
{"situation": "check_in" | "pilot_ended" | "known_reason", "reason": string, "context_lines": string[], "subject": string, "body": string}
- reason: at most 120 characters, saying what in the context led to the situation (for check_in, why a check-in fits). Grounded in the context; never invented.
- context_lines: 2 or 3 short bullets for the teammate approving: what Close says that matters for this teacher. Each grounded in the context.
- In reason and context_lines, only state what the context shows. Never say that Close has no notes, deals or emails (part of Close may not have been read), and never give dates such as when someone was onboarded or started unless the context states them.
- subject and body: the email for check_in; empty strings otherwise. Use \\n for line breaks in body.`;
}

export interface PromptInput {
  kind: NudgeKind;
  teacher: NudgeTeacher;
  today: string;
  senderName: string;
  context: CheckinContext;
  firstSentAt?: string; // second check-ins: when the first went out
  cap?: number;
}

export function userPrompt(p: PromptInput): string {
  const t = p.teacher;
  const others = p.context.othersActive;
  const facts = [
    `Check-in: ${p.kind === 'second' ? `SECOND (the first was sent in ${quietSincePhrase(p.firstSentAt ?? '')} and got no reply)` : 'FIRST'}`,
    `Teacher first name: ${t.firstName || '(none; greet with "Hi there,")'}`,
    `Teacher email: ${t.email}`,
    `School: ${t.schoolName || '(unknown)'}`,
    `Usage: they ${usagePhrase(t)} ${whenPhrase(t.firstSessionDate, p.today)}.`,
    `Quiet since: ${quietSincePhrase(t.lastSessionDate)}`,
    `Other teachers at the school: ${others === null ? 'unknown' : others > 0 ? 'some are still running sessions' : 'none has run a session since this teacher stopped'}`,
    `Emails with this teacher in Close in the last ${NOTES_MONTHS} months: ${p.context.teacherEmailed === null ? 'could not check' : p.context.teacherEmailed ? 'yes' : 'none'}`,
  ];
  return `FACTS\n${facts.join('\n')}\n\nCLOSE CRM CONTEXT (the school lead and its district lead)\n${contextText(p.context, p.cap).text}`;
}

export interface ChatTurn { role: 'user' | 'assistant'; content: string }
export interface CheckinPrompt { system: string; messages: ChatTurn[] }
export const buildPrompt = (p: PromptInput): CheckinPrompt => ({ system: systemPrompt(p.senderName), messages: [{ role: 'user', content: userPrompt(p) }] });

// ---- checking what the model wrote ----

export interface ModelDraft { situation: Situation; reason: string; contextLines: string[]; subject: string; body: string }

const DASH = /[‒-―−]/;
const MONTH_DAY = new RegExp(`\\b(${[...MONTHS, 'Jan', 'Feb', 'Mar', 'Apr', 'Jun', 'Jul', 'Aug', 'Sep', 'Sept', 'Oct', 'Nov', 'Dec'].join('|')})\\.?\\s+(\\d|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|thirteenth|fourteenth|fifteenth|sixteenth|seventeenth|eighteenth|nineteenth|twentieth|twenty|thirtieth|thirty)`, 'i');
const BANNED: Array<[RegExp, string]> = [
  [/\bpilots?\b/i, 'pilot'], [/\bcontracts?\b/i, 'contract'], [/\brenew\w*/i, 'renew'], [/\bP\.?O\.?s?\b/, 'PO'],
  [/\binvoic\w*/i, 'invoice'], [/\bbudget\w*/i, 'budget'], [/\bpric\w*/i, 'price'], [/\bnotes\b/i, 'notes'],
  [/\$/, 'a dollar sign'], [/\badministrat\w*/i, 'administrator'], [/\bprincipals?\b/i, 'principal'], [/https?:|www\./i, 'a link'],
];

export interface CheckOptions { kind: NudgeKind; firstName: string; senderName: string; colleagues: string[] }

const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The problems with an email, as a list the model can be told about (empty = fine).
export function emailProblems(subject: string, body: string, o: CheckOptions): string[] {
  const errs: string[] = [];
  const hi = `Hi ${o.firstName || 'there'},`;
  const both = `${subject}\n${body}`;
  if (!subject.trim()) errs.push('the subject is empty');
  if (subject.length > 80 || /\n/.test(subject)) errs.push('the subject must be one short line');
  if (!body.startsWith(hi)) errs.push(`the body must start with "${hi}"`);
  const lines = body.trimEnd().split('\n');
  if (lines[lines.length - 1].trim() !== o.senderName) errs.push(`the body must end with "${o.senderName}" on its own line`);
  if (/\d/.test(both.replace(/\b20\b/g, ''))) errs.push('no digits allowed except 20 (no counts, dates or times)');
  if (MONTH_DAY.test(both)) errs.push('no month and day dates; use the time phrase from the facts');
  if (DASH.test(both)) errs.push('no em dashes or en dashes');
  if ((both.match(/!/g) ?? []).length > 1) errs.push('at most one exclamation mark');
  const [min, max] = WORDS[o.kind];
  const n = words(body);
  if (n < min || n > max) errs.push(`the body is ${n} words; it must be ${min} to ${max}`);
  for (const [re, label] of BANNED) if (re.test(both)) errs.push(`do not mention ${label}`);
  const own = new Set([o.firstName, o.senderName].map((s) => s.toLowerCase()));
  for (const name of new Set(o.colleagues.flatMap((c) => [c, ...c.split(/\s+/)]).map((s) => s.trim()).filter((s) => s.length >= 3 && !own.has(s.toLowerCase())))) {
    if (new RegExp(`\\b${escapeRe(name)}\\b`).test(both)) errs.push(`do not name other teachers (${name})`);
  }
  return errs;
}

// Parses and checks the model's answer. Never throws.
export function checkDraft(raw: string, o: CheckOptions): { ok: true; draft: ModelDraft } | { ok: false; errors: string[] } {
  const m = String(raw ?? '').match(/\{[\s\S]*\}/);
  let j: any;
  try { j = m ? JSON.parse(m[0]) : null; } catch { j = null; }
  if (!j || typeof j !== 'object') return { ok: false, errors: ['the answer was not one JSON object'] };
  const errors: string[] = [];
  if (!SITUATIONS.includes(j.situation)) errors.push('situation must be "check_in", "pilot_ended" or "known_reason"');
  const reason = typeof j.reason === 'string' ? oneLine(j.reason, REASON_CHARS) : '';
  if (!reason) errors.push('reason is missing');
  const contextLines = (Array.isArray(j.context_lines) ? j.context_lines : []).filter((l: unknown) => typeof l === 'string' && l.trim()).slice(0, 3).map((l: string) => oneLine(l, CONTEXT_LINE_CHARS));
  if (!contextLines.length) errors.push('context_lines must have 2 or 3 bullets');
  const subject = typeof j.subject === 'string' ? j.subject.trim() : '';
  const body = typeof j.body === 'string' ? j.body.replace(/\r\n/g, '\n').trim() : '';
  if (j.situation === 'check_in') errors.push(...emailProblems(subject, body, o));
  if (errors.length) return { ok: false, errors };
  return { ok: true, draft: { situation: j.situation, reason, contextLines, subject, body } };
}

// ---- when the model can't be used: the template, and a plain summary of Close ----

// What the card says about Close: made by code from what was read, never by the model, so it can't
// claim something is missing that simply wasn't looked at (Katie, 2026-12-10).
export function codeContextLines(ctx: CheckinContext, today?: string): string[] {
  const opp = [...ctx.opportunities].sort((a, b) => (b.statusType === 'active' ? 1 : 0) - (a.statusType === 'active' ? 1 : 0) || b.dateUpdated.localeCompare(a.dateUpdated))[0];
  const latest = [
    ...ctx.notes.map((n) => ({ date: n.date, what: 'note', lead: n.lead, text: n.text })),
    ...ctx.activities.filter((a) => a.kind === 'call' || (a.kind === 'meeting' && (!today || day(a.date) <= today))).map((a) => ({ date: a.date, what: a.kind === 'call' ? 'call summary' : 'meeting', lead: a.lead, text: a.kind === 'call' ? a.text : a.subject })),
  ].sort(byDateDesc)[0];
  const upcoming = today ? ctx.activities.filter((a) => a.kind === 'meeting' && day(a.date) > today).sort((a, b) => a.date.localeCompare(b.date))[0] : undefined;
  const tasks = ctx.tasks ?? [];
  const firstLine = (s: string) => oneLine(s.split('\n').map((l) => l.trim()).find((l) => l && !/^(view recording|https?:)/i.test(l)) ?? '', 140);
  return [
    ...(ctx.leadsRead?.length ? [`Read: ${ctx.leadsRead.join(' and ')}`] : []),
    opp ? `Deal: "${oneLine(opp.statusLabel, 60)}" (${opp.statusType || 'unknown'}, ${opp.lead} lead), updated ${day(opp.dateUpdated)}` : 'No deal on the leads read',
    ...(latest ? [`Latest ${latest.what} (${day(latest.date)}, ${latest.lead} lead): ${firstLine(latest.text)}`] : []),
    ...(upcoming ? [`Upcoming meeting ${day(upcoming.date)} (${upcoming.lead} lead): ${oneLine(upcoming.subject, 80)}`] : []),
    ...(tasks.length ? [`Open task${tasks.length === 1 ? '' : 's'}: ${tasks.slice(0, 2).map((t) => `${oneLine(t.text, 70)} (${t.lead} lead)`).join('; ')}`] : []),
  ].slice(0, 4);
}

// ---- someone is already on it, or this isn't a classroom teacher (pure, 2026-12-10) ----

const within = (d: string, from: string, to: string) => !!d && d >= from && d <= to;
const addDaysIso = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

// Why Katie is already on it for this teacher, or null. School lead only, plus anything that names
// the teacher: a district call about eleven schools is context for the draft, not a reason to stay
// quiet (she still sent four LVJUSD check-ins after one).
export function alreadyOnIt(ctx: CheckinContext, teacher: { email: string; firstName: string; lastName: string }, today: string): string | null {
  const recentFrom = addDaysIso(today, -RECENT_CALL_DAYS);
  const ahead = addDaysIso(today, UPCOMING_MEETING_DAYS);
  const email = teacher.email.toLowerCase();
  const fullName = [teacher.firstName, teacher.lastName].filter(Boolean).join(' ').toLowerCase();
  const names = (s: string) => (!!email && s.toLowerCase().includes(email)) || (fullName.length > 3 && s.toLowerCase().includes(fullName));
  for (const t of ctx.tasks ?? []) {
    if (t.lead === 'school' || names(t.text)) return `open task in Close: "${oneLine(t.text, 80)}"`;
  }
  for (const a of ctx.activities) {
    const d = day(a.date);
    const aboutTeacher = a.to.includes(email) || names(`${a.subject}\n${a.text}`);
    if (a.kind === 'meeting' && d > today && d <= ahead && (a.lead === 'school' || aboutTeacher)) return `meeting on the calendar for ${d}: "${oneLine(a.subject, 60)}"`;
    if ((a.kind === 'meeting' || a.kind === 'call') && within(d, recentFrom, today) && (a.lead === 'school' || aboutTeacher)) return `${a.kind === 'call' ? 'call' : 'meeting'} with the school on ${d}: "${oneLine(a.subject, 60)}"`;
  }
  return null;
}

// Coaches, TOSAs and administrators run sessions too, but a "your class went quiet" email is wrong
// for them (Rebecca Tabbal, a math coach, 2026-12-10).
const NOT_CLASSROOM = /\b(coach|coaches|tosa|principal|director|coordinator|superintendent|administrator|dean)\b/i;
export const notClassroomTeacher = (title: string) => NOT_CLASSROOM.test(title);

// The Close contact for this teacher's address, if any.
export function contactFor<T extends { emails: string[] }>(contacts: T[], email: string): T | null {
  const e = email.trim().toLowerCase();
  return e ? contacts.find((c) => c.emails.includes(e)) ?? null : null;
}

// The first name Close uses for the teacher when it differs from the product's ("Mike" for an
// account named Glen): the contact's first word, if it is a plausible name.
export function closeFirstName(contactName: string): string {
  const first = contactName.trim().split(/\s+/)[0] ?? '';
  return /^[A-Za-z][A-Za-z'-]{1,30}$/.test(first) ? first : '';
}

export type DraftSource = 'model' | 'template' | 'rule'; // rule: decided by code (already on it, not a classroom teacher)
export interface DraftOutcome {
  situation: Situation;
  reason: string;
  contextLines: string[];
  email?: NudgeEmail; // check_in only
  source: DraftSource;
  draftNote?: string; // shown on the card for template drafts
  errors?: string[]; // why the model's drafts were turned down
}

export const TEMPLATE_FAILED_CHECKS = 'Template draft: the AI draft failed checks';
export const TEMPLATE_API_ERROR = 'Template draft: the AI draft could not be made';
export const TEMPLATE_NO_CONTEXT = 'Template draft: Close could not be read, so no AI draft was made. Check the school in Close before approving.';

export type CallModel = (prompt: CheckinPrompt) => Promise<string>;

export function templateOutcome(p: PromptInput, draftNote: string, errors?: string[]): DraftOutcome {
  return { situation: 'check_in', reason: 'template draft', contextLines: codeContextLines(p.context, p.today), email: buildEmail(p.kind, p.teacher, p.today, { senderName: p.senderName }), source: 'template', draftNote, ...(errors ? { errors } : {}) };
}

// One model call, and one retry listing what was wrong. Anything else ends in the template.
export async function draftCheckin(p: PromptInput, callModel: CallModel): Promise<DraftOutcome> {
  const prompt = buildPrompt(p);
  const opts: CheckOptions = { kind: p.kind, firstName: p.teacher.firstName.replace(new RegExp(DASH.source, 'g'), '-'), senderName: p.senderName, colleagues: p.context.colleagues };
  let errors: string[] = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    let raw: string;
    try {
      raw = await callModel(prompt);
    } catch (err) {
      return templateOutcome(p, TEMPLATE_API_ERROR, [`model call failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300)]);
    }
    const res = checkDraft(raw, opts);
    if (res.ok) {
      const d = res.draft;
      return d.situation === 'check_in'
        ? { situation: 'check_in', reason: d.reason, contextLines: d.contextLines, email: { subject: d.subject, body: d.body }, source: 'model' }
        : { situation: d.situation, reason: d.reason, contextLines: d.contextLines, source: 'model' };
    }
    errors = res.errors;
    prompt.messages.push({ role: 'assistant', content: raw || '(empty)' }, { role: 'user', content: `That answer failed these checks:\n- ${errors.join('\n- ')}\nFix them and answer again with the whole JSON object only.` });
  }
  return templateOutcome(p, TEMPLATE_FAILED_CHECKS, errors);
}

// ---- the run summary ----

const sentence = (s: string) => { const t = s.trim().replace(/[.\s]+$/, ''); return t ? `${t}.` : ''; };

export function notDraftedLine(name: string, school: string, situation: Exclude<Situation, 'check_in'>, reason: string): string {
  const why = sentence(reason) || (situation === 'pilot_ended' ? 'the pilot ended per Close.' : 'Close explains why they stopped.');
  return `Not drafted: ${name} (${school}), ${why.charAt(0).toLowerCase()}${why.slice(1)}`;
}

export function schoolStoppedLine(school: string, names: string[], cardPosted: boolean): string {
  return `Not drafted: ${names.join(', ')} (${school}), the whole school went quiet; ${cardPosted ? 'one school card posted' : 'the school card was already posted'}.`;
}
