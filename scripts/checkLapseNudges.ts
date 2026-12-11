import assert from 'assert';
import {
  ACTION,
  CardData,
  PREVIEW_VERSION,
  NudgeMode,
  NudgeTeacher,
  SUBJECT,
  buildEmail,
  cardBlocks,
  cardData,
  cardIsOpen,
  classPhrase,
  openCardData,
  schoolPostBlocks,
  contactedSince,
  doneBlocks,
  isHeldOut,
  lastBefore,
  noRunReason,
  outsideSendHours,
  parseCardData,
  parseMode,
  parseTeacher,
  quietDays,
  readCardEmail,
  readCardExtras,
  repliedSince,
  schoolCardsThisWeek,
  semesterStart,
  stableHash,
  stateFromNces,
  summaryLine,
  verdict,
  whenPhrase,
  SKIP_REASONS,
  skipReasonFromAction,
} from '../src/lapseNudgeRules';
import { LapseNudgeDeps, NudgeRecord, runLapseNudges } from '../src/lapseNudges';
import type { CheckinContext, CheckinPrompt } from '../src/checkinDraftRules';
import { alreadyOnIt, closeFirstName, codeContextLines, notClassroomTeacher } from '../src/checkinDraftRules';
import { refreshCheckinCards } from '../src/checkinCardRefresh';
import { CONTEXT_CAP, TEMPLATE_API_ERROR, TEMPLATE_FAILED_CHECKS, TEMPLATE_NO_CONTEXT, buildPrompt, checkDraft, contextText, draftCheckin, emailProblems, quietSincePhrase, STYLE_EXAMPLE } from '../src/checkinDraftRules';
import { SCHOOL_STOPPED_MIN_TEACHERS } from '../src/lapseNudges';
import { NudgeActionDeps, applyLapseNudgeEdit, handleLapseNudgeAction, isLapseNudgeAction, isLapseNudgeModal, lapseNudgeEditErrors, teacherTimeZone } from '../src/lapseNudgeActions';
import { salesOpsBase } from '../src/usageHealth';
import { addressesIn } from '../src/closeCrm';
import type { CloseEmailRow, CloseLeadRow } from '../src/closeCrm';

// Offline check of the check-in emails to teachers who stopped (src/lapseNudgeRules.ts,
// src/lapseNudges.ts, src/lapseNudgeActions.ts): the rules with plain asserts, then whole runs
// and button clicks on fake feed / nudge log / Close / Slack. No network.
//   npx ts-node scripts/checkLapseNudges.ts

let passed = 0;
const failures: string[] = [];
function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`PASS | ${label}`); })
    .catch((err) => { failures.push(label); console.log(`FAIL | ${label}\n       ${err instanceof Error ? err.message : err}`); });
}

const WED = new Date('2026-12-09T16:00:00Z'); // 8am Pacific, the second week after Thanksgiving
const TODAY = '2026-12-09';
const NOON = new Date('2026-12-09T18:00:00Z'); // Wednesday 10am Pacific, 1pm Eastern: fine for any US teacher
const DASH = /[‒-―−]/;

// ---- the feed ----

const nudge = (kind: string, action: string, created_at: string, lapse_started_on = '2026-10-28', note?: string) => ({ id: `n_${kind}_${action}_${created_at}`, kind, action, lapse_started_on, created_at, ...(note === undefined ? {} : { note }) });
const RECENT = '2026-11-25T00:00:00Z'; // the 14-day contact look-up (the 12-month one is for the draft's context)
const raw = (over: Record<string, any> = {}) => ({
  teacher_id: '100', first_name: 'Melissa', last_name: 'Wright', email: 'mwright@srvusd.net',
  nces_school_id: '063513007356', nces_district_id: '0635130', school_name: 'Bollinger Canyon Elementary', district_name: 'San Ramon Valley Unified', state: null,
  sessions_year: 7, first_session_date: '2026-09-30', last_session_date: '2026-10-28',
  classes: [{ class_id: '123', class_name: 'Period 3', sessions: 4, last_session_date: '2026-10-28' }],
  opted_out: false, nudges: [] as any[], ...over,
});
const teacher = (over: Record<string, any> = {}): NudgeTeacher => parseTeacher(raw(over))!;
const rule = (over: Record<string, any> = {}, today = TODAY, mode: NudgeMode = 'live') => verdict(teacher(over), { today, mode, excludedTeacherIds: new Set(['999']) });
const feed = (teachers: any[], latest = '2026-12-08') => ({ ok: true, latest_usage_date: latest, teachers });

// Teacher IDs on each side of the holdout.
const numbered = Array.from({ length: 40 }, (_, i) => String(200 + i));
const EVEN = numbered.filter((id) => stableHash(id) % 2 === 0);
const ODD = numbered.filter((id) => stableHash(id) % 2 === 1);

// ---- fakes for whole runs ----

const IDS: Array<[string, string]> = [['school nces', 'cf_school'], ['district nces', 'cf_district']];
const row = (id: string, name: string, dateCreated: string, custom: Record<string, string>): CloseLeadRow => ({ id, name, displayName: name || 'Some Contact', dateCreated, custom });
const closeLeads = (): CloseLeadRow[] => [
  // Close holds 11 digits; the feed holds 12. The deal is on the district lead.
  row('lead_bollinger', 'Bollinger Canyon Elementary', '2025-03-01T00:00:00Z', { cf_school: '63513007356', cf_district: '635130' }),
  row('lead_bollinger_unnamed', '', '2024-01-01T00:00:00Z', { cf_school: '063513007356', cf_district: '635130' }),
  row('lead_district', 'San Ramon Valley Unified', '2025-01-01T00:00:00Z', { cf_district: '0635130' }),
  row('lead_own_deal', 'Own Deal School', '2025-02-01T00:00:00Z', { cf_school: '888' }),
  row('lead_no_deal', 'No Deal School', '2025-02-02T00:00:00Z', { cf_school: '777', cf_district: '555' }),
];

// A model answer that passes every check, for whoever the prompt is about.
const goodBody = (first: string) => `Hi ${first},\n\nI noticed your class was on a roll with PeerTeach earlier this fall, and it has been quiet for a few weeks now. Totally understand if your schedule filled up with other things!\n\nIs there anything that got in the way? If it is finding the time, I would love to show you a couple hacks for running quicker sessions that still keep all of the learning benefits. Would you be up for 20 min this week? Just reply with a time that works.\n\nKatie`;
const firstNameIn = (p: CheckinPrompt) => /Teacher first name: (\S+)/.exec(p.messages[0].content)?.[1] ?? 'there';
const answer = (o: Record<string, any>) => JSON.stringify({ situation: 'check_in', reason: 'Active deal, nothing in Close explains the stop', context_lines: ['Opportunity "2026-27 school license" is active', 'No notes about this teacher'], subject: 'Checking in on PeerTeach', ...o });
const goodModel = async (p: CheckinPrompt) => answer({ body: goodBody(firstNameIn(p)) });
// The health feed: by default every school in the candidates feed also has a colleague who ran
// sessions since the cut-off, so no school counts as gone quiet.
const healthFrom = (teachers: any[]) => ({ ok: true, latest_usage_date: '2026-12-08', teachers: [
  ...teachers.map((t) => ({ teacher_id: t.teacher_id, nces_school_id: t.nces_school_id, nces_district_id: t.nces_district_id, school_name: t.school_name, sessions_year: t.sessions_year, sessions_window: 0, last_session_date: t.last_session_date })),
  ...[...new Set(teachers.map((t) => t.nces_school_id))].map((s, i) => ({ teacher_id: `colleague_${i}`, nces_school_id: s, sessions_year: 9, sessions_window: 2, last_session_date: '2026-12-07' })),
] });

// `cards` are the teacher and whole-school cards; `posts` the per-school posts whose threads hold
// the teacher cards (`thread` on a card is its post's ts).
interface Fake { deps: LapseNudgeDeps; cards: Array<{ blocks: any[]; text: string; thread?: string }>; posts: Array<{ blocks: any[]; text: string; ts: string }>; rows: NudgeRecord[]; warnings: string[]; reports: string[]; fetches: any[]; emailCalls: Array<{ leadId: string; since: string }>; listed: number; prompts: CheckinPrompt[]; healthQueries: any[] }
function fake(teachers: any[], over: Partial<LapseNudgeDeps> = {}, emails: Record<string, CloseEmailRow[]> = {}): Fake {
  const f: Fake = { cards: [], posts: [], rows: [], warnings: [], reports: [], fetches: [], emailCalls: [], listed: 0, prompts: [], healthQueries: [], deps: null as any };
  f.deps = {
    fetchCandidates: async (q) => { f.fetches.push(q); return feed(teachers); },
    recordNudge: async (r) => { f.rows.push(r); },
    leadFieldIds: async () => new Map(IDS),
    listLeads: async () => { f.listed++; return closeLeads(); },
    activeDealLeadIds: async () => new Set(['lead_district', 'lead_own_deal']),
    leadEmailsSince: async (leadId, since) => { f.emailCalls.push({ leadId, since }); return emails[leadId] ?? []; },
    fetchHealth: async (q) => { f.healthQueries.push(q); return healthFrom(teachers); },
    leadOpportunities: async () => [],
    leadNotesSince: async () => [],
    leadActivitiesSince: async () => [],
    leadCallSummariesSince: async () => [],
    leadOpenTasks: async () => [],
    leadContacts: async () => [],
    callModel: async (p) => { f.prompts.push(JSON.parse(JSON.stringify(p))); return goodModel(p); },
    postCard: async (blocks, text, thread) => {
      if (text.startsWith('Check-ins at ')) { const ts = `18000000${f.posts.length + 1}.000100`; f.posts.push({ blocks, text, ts }); return ts; }
      f.cards.push({ blocks, text, ...(thread ? { thread } : {}) });
      return `17000000${f.cards.length}.000100`;
    },
    postNote: async (text) => { f.warnings.push(text); },
    postReport: async (text) => { f.reports.push(text); },
    ...over,
  };
  return f;
}
const header = (blocks: any[]) => blocks[0].text.text as string;
const actionIds = (blocks: any[]) => (blocks.find((b) => b.type === 'actions')?.elements ?? []).map((e: any) => e.action_id);
const allText = (blocks: any[]) => JSON.stringify(blocks);

// ---- fakes for clicks ----

const KATIE = { id: 'user_katie', email: 'katie@peerteach.org', name: 'Katie Example' };
const CARD: CardData = { t: '100', s: '063513007356', k: 'first', l: '2026-10-28', lead: 'lead_bollinger', to: 'mwright@srvusd.net', name: 'Melissa Wright', school: 'Bollinger Canyon Elementary', n: 7, days: 42 };
const EMAIL = { subject: SUBJECT, body: "Hi Melissa,\n\nIt's been quiet & I wondered <why>.\n\nKatie" };
const CARD_TS = '1796832000.000100'; // 2026-12-09T16:00:00Z
const liveCard = (mode: NudgeMode = 'live') => cardBlocks(CARD, EMAIL, { mode, sender: 'Katie (katie@peerteach.org)', leadUrl: 'https://app.close.com/lead/lead_bollinger/' });

interface ClickFake { deps: NudgeActionDeps; rows: NudgeRecord[]; created: any[]; cardUpdates: Array<{ text: string; blocks: any[] }>; told: string[]; modals: any[]; messageUpdates: any[]; notes: string[]; emailChecks: Array<{ leadId: string; since: string }>; current: any[] | null; toldUsers: Array<{ channel: string; user: string; text: string }> }
function clickFake(over: Partial<NudgeActionDeps> = {}, leadEmails: CloseEmailRow[] = []): ClickFake {
  const f: ClickFake = { rows: [], created: [], cardUpdates: [], told: [], modals: [], messageUpdates: [], notes: [], emailChecks: [], current: liveCard(), toldUsers: [], deps: null as any };
  f.deps = {
    recordNudge: async (r) => { f.rows.push(r); },
    leadEmailsSince: async (leadId, since) => { f.emailChecks.push({ leadId, since }); return leadEmails; },
    findSender: async (email) => (email === KATIE.email ? KATIE : null),
    createEmail: async (p) => { f.created.push(p); return 'acti_1'; },
    updateCard: async (_url, text, blocks) => { f.cardUpdates.push({ text, blocks }); },
    tellClicker: async (_url, text) => { f.told.push(text); },
    openModal: async (triggerId, view) => { f.modals.push({ triggerId, view }); },
    updateMessage: async (channel, ts, text, blocks) => { f.messageUpdates.push({ channel, ts, text, blocks }); },
    messageBlocks: async () => f.current, // the card as Slack holds it now
    sessionAfter: async () => '', // no session since the card's lapse began
    tellUser: async (channel, user, text) => { f.toldUsers.push({ channel, user, text }); },
    postNote: async (text) => { f.notes.push(text); },
    ...over,
  };
  return f;
}
const click = (actionId: string, blocks: any[] = liveCard()) => {
  const value = JSON.stringify(CARD);
  return { action: { action_id: actionId, value }, payload: { type: 'block_actions', actions: [{ action_id: actionId, value }], message: { ts: CARD_TS, blocks }, response_url: 'https://hooks.slack.test/x', channel: { id: 'C_HEALTH' }, user: { id: 'U1', name: 'soren' }, trigger_id: 'trig_1' } };
};
const lastCard = (f: ClickFake) => f.cardUpdates[f.cardUpdates.length - 1];

async function main() {
  for (const k of ['LAPSE_NUDGE_MODE', 'NUDGE_HOLDOUT_UNTIL', 'NUDGE_CALENDAR_URL', 'NUDGE_SENDER_NAME', 'NUDGE_SENDER_EMAIL', 'SALES_OPS_BASE_URL', 'SALES_OPS_HEALTH_URL', 'USAGE_HEALTH_SLACK_CHANNEL']) delete process.env[k];
  process.env.HEALTH_EXCLUDED_TEACHER_IDS = '999';

  // ---- the lapse window ----
  await check('run days: LAPSE_NUDGE_RUN_ON lets a hand-started run go on that one day only', () => {
    // Friday of Thanksgiving week.
    assert.notStrictEqual(noRunReason('2026-11-27'), null);
    assert.strictEqual(noRunReason('2026-11-27', { runOn: '2026-11-27' }), null);
    assert.notStrictEqual(noRunReason('2026-11-28', { runOn: '2026-11-27' }), null);
    assert.strictEqual(noRunReason('2027-07-06', { runOn: '2027-07-06' }), 'summer pause');
  });
  await check('window: 21 quiet days in mid-October', () => {
    assert.strictEqual(quietDays('2026-10-14', 21), 21);
    assert.strictEqual(lastBefore('2026-10-14'), '2026-09-23');
  });
  await check('window: 28 days when the 21 touch Thanksgiving week, 35 across both winter-break weeks', () => {
    assert.strictEqual(lastBefore(TODAY), '2026-11-11'); // Nov 19 to Dec 9 touches Nov 23-29
    assert.strictEqual(quietDays('2026-12-22', 21), 28); // Dec 2-22 touches the Dec 25 week only, no longer Thanksgiving
    assert.strictEqual(quietDays('2027-01-12', 21), 35);
    assert.strictEqual(lastBefore('2027-01-12'), '2026-12-08');
    assert.strictEqual(quietDays('2027-02-10', 21), 21);
  });
  await check('lapsed: last session on the cut-off day counts, the day after does not; 3 sessions needed', () => {
    assert.deepStrictEqual(rule({ last_session_date: '2026-11-11' }), { kind: 'first' });
    assert.deepStrictEqual(rule({ last_session_date: '2026-11-12' }), { skip: 'not lapsed' });
    assert.deepStrictEqual(rule({ last_session_date: null }), { skip: 'not lapsed' });
    assert.deepStrictEqual(rule({ sessions_year: 2 }), { skip: 'fewer than 3 sessions' });
    assert.deepStrictEqual(rule({ sessions_year: 3 }), { kind: 'first' });
  });

  // ---- who is never nudged ----
  await check('never: opted out (the flag, or an opted_out row from any lapse)', () => {
    assert.deepStrictEqual(rule({ opted_out: true }), { skip: 'opted out' });
    assert.deepStrictEqual(rule({ nudges: [nudge('first', 'opted_out', '2026-09-20T16:00:00Z', '2026-08-30')] }), { skip: 'opted out' });
  });
  await check('never: internal and partner domains, excluded IDs, missing or broken emails', () => {
    assert.deepStrictEqual(rule({ email: 'Someone@PeerTeach.org' }), { skip: 'internal or partner' });
    assert.deepStrictEqual(rule({ email: 'x@leanlabeducation.org' }), { skip: 'internal or partner' });
    assert.deepStrictEqual(rule({ teacher_id: '999' }), { skip: 'internal or partner' });
    for (const email of [null, '', 'not an email', 'a@b', 'two@x.org, three@x.org', 'Name <a@b.org>']) assert.deepStrictEqual(rule({ email }), { skip: 'no usable email' }, String(email));
    assert.deepStrictEqual(rule({ nces_school_id: null }), { skip: 'no school ID' });
  });
  await check('feed: junk entries are dropped, junk nudge rows ignored', () => {
    for (const junk of [null, 'x', 5, {}, { first_name: 'No ID' }]) assert.strictEqual(parseTeacher(junk), null);
    const t = teacher({ teacher_id: 21775, nudges: [null, { kind: 'third', action: 'sent', created_at: '2026-11-01T00:00:00Z' }, { kind: 'first', action: 'sent' }, nudge('first', 'drafted', '2026-11-01T16:00:00Z')], classes: 'nope' });
    assert.strictEqual(t.teacherId, '21775');
    assert.strictEqual(t.nudges.length, 1);
    assert.deepStrictEqual(t.classes, []);
  });

  // ---- first, second, and what stops them ----
  await check('first: no rows for this lapse', () => assert.deepStrictEqual(rule(), { kind: 'first' }));
  await check('second: 21 days after the first was sent, stretched by holiday weeks like the lapse', () => {
    // Today Dec 9: the last 21 days touch Thanksgiving week, so the first must be 28 days old.
    assert.deepStrictEqual(rule({ nudges: [nudge('first', 'drafted', '2026-11-10T16:00:00Z'), nudge('first', 'sent', '2026-11-10T17:30:00Z')] }), { kind: 'second', firstSentAt: '2026-11-10T17:30:00Z' });
    assert.deepStrictEqual(rule({ nudges: [nudge('first', 'sent', '2026-11-12T17:30:00Z')] }), { skip: 'second check-in not due yet' });
    // No holidays near Feb 10: 21 days.
    const feb = (sent: string) => rule({ first_session_date: '2026-10-01', last_session_date: '2027-01-05', nudges: [nudge('first', 'sent', sent, '2027-01-05')] }, '2027-02-10');
    assert.deepStrictEqual(feb('2027-01-20T16:00:00Z'), { kind: 'second', firstSentAt: '2027-01-20T16:00:00Z' });
    assert.deepStrictEqual(feb('2027-01-21T16:00:00Z'), { skip: 'second check-in not due yet' });
  });
  await check('second sent: nothing more for this lapse', () => {
    const t = rule({ last_session_date: '2026-09-01', first_session_date: '2026-08-10', nudges: [nudge('first', 'sent', '2026-07-01T16:00:00Z', '2026-09-01'), nudge('second', 'sent', '2026-07-25T16:00:00Z', '2026-09-01')] });
    assert.deepStrictEqual(t, { skip: 'both check-ins sent' }); // (rows dated before August, so the semester limit isn't what stops it)
  });
  await check('skipped: that kind is not drafted again for this lapse', () => {
    assert.deepStrictEqual(rule({ nudges: [nudge('first', 'drafted', '2026-11-18T16:00:00Z'), nudge('first', 'skipped', '2026-11-18T18:00:00Z')] }), { skip: 'skipped by a person' });
    assert.deepStrictEqual(rule({ nudges: [nudge('first', 'sent', '2026-11-03T16:00:00Z'), nudge('second', 'skipped', '2026-12-02T16:00:00Z')] }), { skip: 'skipped by a person' });
    // A skip in an earlier lapse doesn't carry over.
    assert.deepStrictEqual(rule({ nudges: [nudge('first', 'skipped', '2026-10-01T16:00:00Z', '2026-09-08')] }), { kind: 'first' });
  });
  await check('waiting card: under 14 days no second card, at 14 days it may be drafted again', () => {
    assert.deepStrictEqual(rule({ nudges: [nudge('first', 'drafted', '2026-11-26T16:00:00Z')] }), { skip: 'card already waiting' }); // 13 days
    assert.deepStrictEqual(rule({ nudges: [nudge('first', 'drafted', '2026-11-25T16:00:00Z')] }), { kind: 'first' }); // 14 days
    // A failed send leaves the card clickable: still waiting.
    assert.deepStrictEqual(rule({ nudges: [nudge('first', 'drafted', '2026-12-02T16:00:00Z'), nudge('first', 'failed', '2026-12-02T17:00:00Z')] }), { skip: 'card already waiting' });
    // The same for a second check-in's card.
    assert.deepStrictEqual(rule({ nudges: [nudge('first', 'sent', '2026-11-03T16:00:00Z'), nudge('second', 'drafted', '2026-12-08T16:00:00Z')] }), { skip: 'card already waiting' });
  });
  await check('previewed: not previewed twice; once the mode is draft or live a real card is made', () => {
    const nudges = [nudge('first', 'previewed', '2026-12-01T16:00:00Z', '2026-10-28', PREVIEW_VERSION)];
    assert.deepStrictEqual(rule({ nudges }, TODAY, 'preview'), { skip: 'already previewed' });
    assert.deepStrictEqual(rule({ nudges }, TODAY, 'draft'), { kind: 'first' });
    assert.deepStrictEqual(rule({ nudges }, TODAY, 'live'), { kind: 'first' });
  });
  await check('new lapse: starts over with a first check-in', () => {
    const earlier = [nudge('first', 'sent', '2026-09-22T16:00:00Z', '2026-08-28'), nudge('second', 'skipped', '2026-10-13T16:00:00Z', '2026-08-28')];
    assert.deepStrictEqual(rule({ first_session_date: '2026-08-12', nudges: earlier }), { kind: 'first' });
  });
  await check('semester limit: two sent this semester (across lapses) and no more; January starts a new count', () => {
    assert.strictEqual(semesterStart('2026-12-09'), '2026-08-01');
    assert.strictEqual(semesterStart('2027-02-10'), '2027-01-01');
    const two = [nudge('first', 'sent', '2026-09-08T16:00:00Z', '2026-08-14'), nudge('second', 'sent', '2026-09-30T16:00:00Z', '2026-08-14')];
    assert.deepStrictEqual(rule({ first_session_date: '2026-08-10', nudges: two }), { skip: 'two already sent this semester' });
    // A Close draft counts: it is recorded as sent.
    assert.deepStrictEqual(rule({ first_session_date: '2026-08-10', nudges: [nudge('first', 'sent', '2026-09-08T16:00:00Z', '2026-08-14'), nudge('first', 'sent', '2026-10-13T16:00:00Z', '2026-09-20')] }), { skip: 'two already sent this semester' });
    assert.deepStrictEqual(rule({ first_session_date: '2026-08-10', last_session_date: '2027-01-15', nudges: [...two, nudge('first', 'sent', '2027-01-05T16:00:00Z', '2026-12-10')] }, '2027-02-10'), { kind: 'first' });
  });

  // ---- school weekly limit ----
  await check('school limit: a card drafted and then sent counts once; last week does not count', () => {
    const a = teacher({ teacher_id: 'a', nudges: [nudge('first', 'drafted', '2026-12-08T16:00:00Z'), nudge('first', 'sent', '2026-12-08T18:00:00Z')] });
    const b = teacher({ teacher_id: 'b', nudges: [nudge('first', 'drafted', '2026-12-06T16:00:00Z'), nudge('first', 'skipped', '2026-12-08T16:00:00Z')] }); // drafted on Sunday: last week
    const c = teacher({ teacher_id: 'c', nces_school_id: '888', nudges: [nudge('first', 'previewed', '2026-12-07T16:00:00Z')] });
    assert.deepStrictEqual([...schoolCardsThisWeek([a, b, c], TODAY)], [['63513007356', 1], ['888', 1]]);
    // Once cards can be sent, a preview was never outreach: it does not use up the week.
    assert.deepStrictEqual([...schoolCardsThisWeek([a, b, c], TODAY, 'live')], [['63513007356', 1]]);
    assert.deepStrictEqual([...schoolCardsThisWeek([a, b, c], TODAY, 'draft')], [['63513007356', 1]]);
  });
  await check('school limit: a card posted Sunday evening Pacific (Monday in UTC) is last week', () => {
    // 2026-12-07 01:18Z is Sunday Dec 6, 5:18pm in Pacific time; TODAY is in the week of Dec 7.
    const sunday = teacher({ teacher_id: 's', nudges: [nudge('first', 'drafted', '2026-12-07T01:18:00Z')] });
    assert.strictEqual(sunday.nudges[0].day, '2026-12-06');
    assert.strictEqual(schoolCardsThisWeek([sunday], TODAY, 'live').size, 0);
    // The Sales Ops log writes timestamps as "2026-12-07 01:18:19.551+00".
    const pg = teacher({ teacher_id: 'p', nudges: [nudge('first', 'drafted', '2026-12-07 01:18:19.551+00')] });
    assert.strictEqual(pg.nudges[0].day, '2026-12-06');
    const monday = teacher({ teacher_id: 'm', nudges: [nudge('first', 'drafted', '2026-12-07T16:00:00Z')] });
    assert.deepStrictEqual([...schoolCardsThisWeek([monday], TODAY, 'live')], [['63513007356', 1]]);
  });
  await check('run: every due teacher at a school under one post (cards in its thread), longest lapsed first', async () => {
    process.env.LAPSE_NUDGE_MODE = 'live';
    const f = fake([
      raw({ teacher_id: 'newest', last_session_date: '2026-11-05', email: 'n@srvusd.net' }),
      raw({ teacher_id: 'oldest', last_session_date: '2026-10-01', email: 'o@srvusd.net' }),
      raw({ teacher_id: 'middle', last_session_date: '2026-10-20', email: 'm@srvusd.net' }),
      raw({ teacher_id: 'other', nces_school_id: '000000000888', school_name: 'Own Deal School', last_session_date: '2026-11-10', email: 'x@other.org' }),
    ]);
    const r = await runLapseNudges({ now: WED }, f.deps);
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(f.rows.map((x) => [x.teacher_id, x.action]), [['oldest', 'drafted'], ['middle', 'drafted'], ['newest', 'drafted'], ['other', 'drafted']]);
    assert.deepStrictEqual([r.cards, r.waitingSchoolLimit], [4, 0]);
    assert.deepStrictEqual(f.posts.map((p) => p.text), ['Check-ins at Bollinger Canyon Elementary', 'Check-ins at Own Deal School']);
    assert.deepStrictEqual(f.cards.map((c) => c.thread), [f.posts[0].ts, f.posts[0].ts, f.posts[0].ts, f.posts[1].ts]);
    assert.ok(allText(f.posts[0].blocks).includes('3 teachers stopped running sessions'));
    assert.deepStrictEqual(f.reports, [':wave: 4 check-in drafts posted']);
  });
  await check('run: a school that already had its cards this week waits for next week', async () => {
    const f = fake([
      raw({ teacher_id: 'has_card', nudges: [nudge('first', 'drafted', '2026-12-08T16:00:00Z')] }),
      raw({ teacher_id: 'oldest', last_session_date: '2026-10-01', email: 'o@srvusd.net' }),
      raw({ teacher_id: 'middle', last_session_date: '2026-10-20', email: 'm@srvusd.net' }),
    ]);
    const r = await runLapseNudges({ now: WED }, f.deps);
    assert.deepStrictEqual(f.rows.map((x) => x.teacher_id), []);
    assert.deepStrictEqual([r.cards, r.waitingSchoolLimit, r.leftAlone['card already waiting']], [0, 2, 1]);
  });

  // ---- holdout ----
  await check('holdout: the hash is stable (FNV-1a) and splits teachers by ID', () => {
    assert.strictEqual(stableHash(''), 0x811c9dc5);
    assert.strictEqual(stableHash('a'), 0xe40c292c);
    assert.strictEqual(stableHash('21775'), stableHash('21775'));
    assert.ok(EVEN.length >= 10 && ODD.length >= 10, `lopsided split: ${EVEN.length} even, ${ODD.length} odd`);
  });
  await check('holdout: odd IDs are held out up to and on the date, nobody after it or with no date', () => {
    assert.strictEqual(isHeldOut(ODD[0], '2026-12-09', '2027-01-31'), true);
    assert.strictEqual(isHeldOut(ODD[0], '2027-01-31', '2027-01-31'), true);
    assert.strictEqual(isHeldOut(ODD[0], '2027-02-01', '2027-01-31'), false);
    assert.strictEqual(isHeldOut(ODD[0], '2026-12-09', null), false);
    assert.strictEqual(isHeldOut(EVEN[0], '2026-12-09', '2027-01-31'), false);
  });
  await check('run: a held-out teacher gets no card and one held_out row per lapse; after the date, a card', async () => {
    process.env.LAPSE_NUDGE_MODE = 'live';
    process.env.NUDGE_HOLDOUT_UNTIL = '2027-01-31';
    const teachers = [raw({ teacher_id: ODD[0], email: 'odd@srvusd.net' }), raw({ teacher_id: EVEN[0], email: 'even@srvusd.net' })];
    const f = fake(teachers);
    const r = await runLapseNudges({ now: WED }, f.deps);
    assert.deepStrictEqual(f.rows.map((x) => [x.teacher_id, x.kind, x.action, x.lapse_started_on]), [[ODD[0], 'first', 'held_out', '2026-10-28'], [EVEN[0], 'first', 'drafted', '2026-10-28']]);
    assert.strictEqual(f.cards.length, 1);
    assert.deepStrictEqual(f.reports, [':wave: 1 check-in draft posted, 1 held out for the comparison group']);
    assert.strictEqual(f.emailCalls.filter((c) => c.leadId === 'lead_bollinger' && c.since === RECENT).length, 1); // Close was only asked about the teacher who got a card
    assert.strictEqual(f.prompts.length, 1); // and only that teacher went to the model

    // Already recorded for this lapse: no second row, and a run with nothing new says nothing.
    const again = fake([raw({ teacher_id: ODD[0], email: 'odd@srvusd.net', nudges: [nudge('first', 'held_out', '2026-12-09T16:00:00Z')] })]);
    const r2 = await runLapseNudges({ now: WED }, again.deps);
    assert.deepStrictEqual([again.rows.length, again.cards.length, again.reports.length, r2.heldOut], [0, 0, 0, 0]);

    // After the date they are eligible like anyone else (the held_out row doesn't block).
    process.env.NUDGE_HOLDOUT_UNTIL = '2026-12-08';
    const after = fake([raw({ teacher_id: ODD[0], email: 'odd@srvusd.net', nudges: [nudge('first', 'held_out', '2026-12-02T16:00:00Z')] })]);
    await runLapseNudges({ now: WED }, after.deps);
    assert.deepStrictEqual(after.rows.map((x) => x.action), ['drafted']);
    assert.strictEqual(r.heldOut, 1);

    // A date that isn't one stops the run instead of guessing.
    process.env.NUDGE_HOLDOUT_UNTIL = 'January';
    const bad = fake(teachers);
    const r3 = await runLapseNudges({ now: WED }, bad.deps);
    assert.deepStrictEqual([r3.ok, bad.cards.length, bad.rows.length, bad.warnings.length], [false, 0, 0, 1]);
    delete process.env.NUDGE_HOLDOUT_UNTIL;
  });

  // ---- when the job runs ----
  await check('run days: Tuesday to Thursday only', () => {
    assert.deepStrictEqual(['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13'].map((d) => noRunReason(d)),
      ['not a Tuesday, Wednesday or Thursday', null, null, null, 'not a Tuesday, Wednesday or Thursday', 'not a Tuesday, Wednesday or Thursday', 'not a Tuesday, Wednesday or Thursday']);
    assert.strictEqual(noRunReason('2026-12-11', { anyWeekday: true }), null);
  });
  await check('run days: never in a holiday week, the week after one, or the summer pause', () => {
    assert.strictEqual(noRunReason('2026-11-24'), 'holiday week'); // Thanksgiving week
    assert.strictEqual(noRunReason('2026-12-01'), 'first week after a holiday week');
    assert.strictEqual(noRunReason('2026-11-18'), null);
    assert.strictEqual(noRunReason('2026-12-23'), 'holiday week');
    assert.strictEqual(noRunReason('2026-12-30'), 'holiday week'); // Jan 1 week
    assert.strictEqual(noRunReason('2027-01-06'), 'first week after a holiday week');
    assert.strictEqual(noRunReason('2027-01-12'), null);
    assert.strictEqual(noRunReason('2027-07-06'), 'summer pause');
    assert.strictEqual(noRunReason('2027-07-06', { anyWeekday: true }), 'summer pause');
    assert.strictEqual(noRunReason('2026-11-24', { anyWeekday: true }), 'holiday week');
  });
  await check('run: on a day it does not run, nothing is read, posted or recorded', async () => {
    process.env.LAPSE_NUDGE_MODE = 'live';
    for (const [now, why] of [['2026-12-07T16:00:00Z', 'not a Tuesday, Wednesday or Thursday'], ['2026-11-24T16:00:00Z', 'holiday week'], ['2026-12-02T16:00:00Z', 'first week after a holiday week'], ['2027-07-07T16:00:00Z', 'summer pause']]) {
      const f = fake([raw()]);
      const r = await runLapseNudges({ now: new Date(now) }, f.deps);
      assert.deepStrictEqual([r.ok, r.notToday], [true, why]);
      assert.deepStrictEqual([f.fetches.length, f.listed, f.cards.length, f.rows.length, f.warnings.length, f.reports.length], [0, 0, 0, 0, 0, 0]);
    }
    // The day is the Pacific one: 03:00 UTC on Friday is still Thursday evening in California.
    const f = fake([raw()]);
    assert.strictEqual((await runLapseNudges({ now: new Date('2026-12-11T03:00:00Z') }, f.deps)).today, '2026-12-10');
    assert.strictEqual(f.cards.length, 1);
  });
  await check('run: a stale feed makes no cards and posts one warning to the main channel', async () => {
    const f = fake([raw()], { fetchCandidates: async () => feed([raw()], '2026-11-30') });
    const r = await runLapseNudges({ now: WED }, f.deps);
    assert.strictEqual(r.stale, true);
    assert.deepStrictEqual([f.cards.length, f.rows.length, f.listed, f.reports.length, f.warnings.length], [0, 0, 0, 0, 1]);
    assert.ok(f.warnings[0].includes('stale') && f.warnings[0].includes('2026-11-30'));
  });
  await check('run: asks the feed for this school year and the holiday-stretched cut-off', async () => {
    const f = fake([]);
    const r = await runLapseNudges({ now: WED }, f.deps);
    assert.deepStrictEqual(f.fetches, [{ since: '2026-08-01', last_before: '2026-11-11' }]);
    assert.deepStrictEqual([r.ok, r.teachers, f.listed, f.reports.length], [true, 0, 0, 0]); // nobody lapsed: Close isn't even read
  });

  // ---- Close ----
  await check('run: a school with no Close lead, or no active deal on it or its district, gets nothing', async () => {
    const f = fake([
      raw({ teacher_id: 'nolead', nces_school_id: '000000000111', email: 'a@x.org' }),
      raw({ teacher_id: 'nodeal', nces_school_id: '000000000777', nces_district_id: '0000555', email: 'b@x.org' }),
    ]);
    const r = await runLapseNudges({ now: WED }, f.deps);
    assert.deepStrictEqual(r.leftAlone, { 'school has no Close lead': 1, 'no active deal': 1 });
    assert.deepStrictEqual([f.cards.length, f.rows.length, f.emailCalls.length, f.reports.length], [0, 0, 0, 0]);
  });
  await check('run: the deal may be on the school lead itself or on its district lead; the named lead is the one used', async () => {
    const f = fake([raw(), raw({ teacher_id: 'own', nces_school_id: '000000000888', nces_district_id: null, email: 'own@x.org' })]);
    await runLapseNudges({ now: WED }, f.deps);
    assert.deepStrictEqual(f.cards.map((c) => parseCardData(actionIdsValue(c.blocks))!.lead), ['lead_bollinger', 'lead_own_deal']);
    // Emails are looked up on the school lead and its district lead, for the last 14 days.
    assert.deepStrictEqual(f.emailCalls.filter((c) => c.since === RECENT), [{ leadId: 'lead_bollinger', since: RECENT }, { leadId: 'lead_district', since: RECENT }, { leadId: 'lead_own_deal', since: RECENT }]);
    // For the draft, the same leads are read back 12 months (was the teacher ever emailed).
    assert.deepStrictEqual(f.emailCalls.filter((c) => c.since !== RECENT).map((c) => [c.leadId, c.since]).sort(), [['lead_bollinger', '2025-12-09T00:00:00Z'], ['lead_district', '2025-12-09T00:00:00Z'], ['lead_own_deal', '2025-12-09T00:00:00Z']]);
  });
  await check('run: in touch in the last 14 days (either direction, school or district lead) waits and records nothing', async () => {
    const cases: Array<Record<string, CloseEmailRow[]>> = [
      { lead_bollinger: [{ direction: 'outgoing', date: '2026-12-01T18:00:00Z', from: 'katie@peerteach.org', to: ['mwright@srvusd.net'] }] },
      { lead_district: [{ direction: 'incoming', date: '2026-11-30T18:00:00Z', from: 'mwright@srvusd.net', to: ['soren@peerteach.org'] }] },
    ];
    for (const emails of cases) {
      const f = fake([raw()], {}, emails);
      const r = await runLapseNudges({ now: WED }, f.deps);
      assert.deepStrictEqual([r.waitingContact, f.cards.length, f.rows.length, f.reports.length], [1, 0, 0, 0]);
    }
    // Mail with someone else at the school doesn't hold this teacher back.
    const f = fake([raw()], {}, { lead_bollinger: [{ direction: 'outgoing', date: '2026-12-01T18:00:00Z', from: 'katie@peerteach.org', to: ['principal@srvusd.net'] }] });
    await runLapseNudges({ now: WED }, f.deps);
    assert.strictEqual(f.cards.length, 1);
  });
  await check('contact rules: who and when', () => {
    const emails: CloseEmailRow[] = [{ direction: 'outgoing', date: '2026-11-10T17:30:00Z', from: 'katie@peerteach.org', to: ['t@d.org'] }, { direction: 'incoming', date: '2026-11-15T09:00:00Z', from: 't@d.org', to: ['katie@peerteach.org'] }];
    assert.strictEqual(contactedSince(emails, 't@d.org', '2026-11-20T00:00:00Z'), false);
    assert.strictEqual(contactedSince(emails, 't@d.org', '2026-11-12T00:00:00Z'), true);
    assert.strictEqual(repliedSince(emails, 't@d.org', '2026-11-10T17:30:00Z'), true);
    assert.strictEqual(repliedSince(emails.slice(0, 1), 't@d.org', '2026-11-01T00:00:00Z'), false); // our own email is not a reply
    assert.strictEqual(repliedSince(emails, 't@d.org', '2026-11-16T00:00:00Z'), false);
    assert.deepStrictEqual(addressesIn(['Melissa Wright <MWright@SRVUSD.net>', { email: 'o\'brien@x.org' }]), ['mwright@srvusd.net', "o'brien@x.org"]);
  });
  const firstSent = [nudge('first', 'drafted', '2026-11-10T16:00:00Z'), nudge('first', 'sent', '2026-11-10T17:30:00Z')];
  await check('run: second check-in when the first went unanswered', async () => {
    const f = fake([raw({ nudges: firstSent })]);
    const r = await runLapseNudges({ now: WED }, f.deps);
    assert.deepStrictEqual([r.cards, r.second], [1, 1]);
    assert.strictEqual(header(f.cards[0].blocks), 'Second check-in');
    assert.deepStrictEqual(f.rows.map((x) => [x.kind, x.action]), [['second', 'drafted']]);
    assert.strictEqual(f.emailCalls[0].since, '2026-11-10T17:30:00Z'); // Close is read back to when the first went out
  });
  await check('run: a reply after the first check-in means no second one', async () => {
    const f = fake([raw({ nudges: firstSent })], {}, { lead_bollinger: [{ direction: 'incoming', date: '2026-11-12T09:00:00Z', from: 'mwright@srvusd.net', to: ['katie@peerteach.org'] }] });
    const r = await runLapseNudges({ now: WED }, f.deps);
    assert.deepStrictEqual([r.cards, f.cards.length, r.leftAlone['replied to the first check-in']], [0, 0, 1]);
    assert.deepStrictEqual(f.rows.map((x) => [x.kind, x.action, x.note]), [['second', 'skipped', 'teacher replied']]);
  });

  // ---- the emails ----
  const melissa = teacher();
  await check('first email (template): Soren\'s example, with the class and a fuzzy quiet-since phrase', () => {
    const e = buildEmail('first', melissa, TODAY, { senderName: 'Katie' });
    assert.strictEqual(e.subject, 'Checking in on PeerTeach');
    assert.strictEqual(e.body, "Hi Melissa,\n\nI noticed your class was on a roll with PeerTeach earlier this fall, and it's been quiet since late October. Totally understand if your schedule got packed with other things!\n\nIs there anything that got in the way? If it's finding the time, I'd love to show you a couple hacks for running quicker PeerTeach sessions and still getting all of the learning benefits. Would you like to meet for 20 min this week to brainstorm?\n\nKatie");
  });
  await check('second email (template): the exact text', () => {
    const e = buildEmail('second', melissa, TODAY, { senderName: 'Katie' });
    assert.strictEqual(e.subject, 'Checking in on PeerTeach');
    assert.strictEqual(e.body, "Hi Melissa,\n\nJust floating this back up in case it got buried. If PeerTeach isn't a fit for your class right now, no worries at all: just reply and I won't nudge again. And if it's finding the time, I'm still happy to share a couple hacks for quicker sessions. Would 20 min this week work?\n\nKatie");
  });
  await check('class phrase: named, already says class, blank, too long, an ID, several classes', () => {
    const c = (name: string, sessions = 4) => ({ name, sessions });
    assert.strictEqual(classPhrase([c('Period 3')]), 'your Period 3 class');
    assert.strictEqual(classPhrase([c('6th Grade Math')]), 'your 6th Grade Math class');
    assert.strictEqual(classPhrase([c('Math Class B')]), 'your class');
    assert.strictEqual(classPhrase([c('')]), 'your class');
    assert.strictEqual(classPhrase([]), 'your class');
    assert.strictEqual(classPhrase([c('A very long class-free name that goes on and on and on')]), 'your class');
    for (const id of ['123456', '9f8b2c1d-77aa-4c11-9d2e-000000000000', 'SEC00412', '3B', 'Math – Period 3', 'Math — P3']) assert.strictEqual(classPhrase([c(id)]), 'your class', id);
    assert.strictEqual(classPhrase([c('Period 3'), c('Period 5', 3)]), 'your classes');
  });
  await check('first email (template): several classes, no first name, another sender; no counts or day numbers', () => {
    const several = buildEmail('first', teacher({ classes: [{ class_name: 'Period 3', sessions: 4 }, { class_name: 'Period 5', sessions: 3 }, { class_name: 'Unused', sessions: 0 }] }), TODAY, { senderName: 'Katie' });
    assert.ok(several.body.includes('I noticed your classes were on a roll with PeerTeach earlier this fall'), several.body);
    const none = buildEmail('first', teacher({ classes: null, first_name: ' ' }), TODAY, { senderName: 'Katie' });
    assert.ok(none.body.startsWith('Hi there,\n\nI noticed your class was on a roll'), none.body);
    assert.ok(buildEmail('first', melissa, TODAY, { senderName: 'Jo' }).body.endsWith('\n\nJo'));
    assert.ok(buildEmail('first', teacher({ classes: [{ class_name: 'Biology', sessions: 4 }] }), TODAY, { senderName: 'Katie' }).body.includes('your Biology class was on a roll'));
    // A class name with a number is left out, so the template has no digit but the 20 min.
    assert.ok(!/\d/.test(buildEmail('first', melissa, TODAY, { senderName: 'Katie' }).body.replace(/\b20\b/g, '')));
  });
  await check('when phrase: a season only when it is true of the first session and of today', () => {
    assert.strictEqual(whenPhrase('2026-09-30', '2026-12-09'), 'earlier this fall');
    assert.strictEqual(whenPhrase('2026-09-30', '2027-02-10'), 'earlier this year'); // "this fall" would be wrong in February
    assert.strictEqual(whenPhrase('2026-12-03', '2027-01-20'), 'this winter');
    assert.strictEqual(whenPhrase('2027-01-11', '2027-03-02'), 'this winter');
    assert.strictEqual(whenPhrase('2027-01-11', '2027-05-04'), 'earlier this year');
    assert.strictEqual(whenPhrase('2027-03-09', '2027-05-04'), 'this spring');
    assert.strictEqual(whenPhrase('', '2027-05-04'), 'earlier this year');
    assert.strictEqual(whenPhrase('2027-06-01', '2027-05-04'), 'earlier this year');
  });
  await check('no em or en dashes in any email, whatever the feed sends', () => {
    const dashy = teacher({ first_name: 'Anne–Marie', classes: [{ class_name: 'Math — Period 3', sessions: 5 }] });
    for (const kind of ['first', 'second'] as const) {
      for (const t of [melissa, dashy]) {
        const e = buildEmail(kind, t, TODAY, { senderName: 'Katie' });
        assert.ok(!DASH.test(e.subject + e.body), e.body);
      }
    }
    assert.ok(buildEmail('second', dashy, TODAY, { senderName: 'Katie' }).body.startsWith('Hi Anne-Marie,'));
  });

  // ---- cards ----
  await check('card: header, why, recipient, the whole email, four buttons; the email is not in a button value', () => {
    const blocks = liveCard();
    assert.strictEqual(header(blocks), 'Check-in for a teacher who stopped');
    const all = allText(blocks);
    for (const want of ['Bollinger Canyon Elementary: 7 sessions this year, last session 2026-10-28, 42 days ago', 'Melissa Wright (mwright@srvusd.net)', 'Katie (katie@peerteach.org), through Close', 'Checking in on PeerTeach']) assert.ok(all.includes(want), `card is missing: ${want}`);
    assert.deepStrictEqual(actionIds(blocks), [ACTION.approve, ACTION.edit, ACTION.skip, ACTION.never]);
    assert.deepStrictEqual(readCardEmail(blocks), EMAIL);
    for (const el of blocks.find((b: any) => b.type === 'actions').elements) {
      assert.ok(el.value.length < 2000 && !el.value.includes('quiet'), el.value);
      assert.deepStrictEqual(parseCardData(el.value), CARD);
    }
    assert.strictEqual(header(cardBlocks({ ...CARD, k: 'second' }, EMAIL, { mode: 'live', sender: 'Katie', leadUrl: 'x' })), 'Second check-in');
    // Long names can't push the value over Slack's limit.
    const long = cardData(teacher({ school_name: 'S'.repeat(5000), first_name: 'F'.repeat(5000) }), 'first', 'lead_x', TODAY);
    assert.ok(JSON.stringify(long).length < 600);
  });
  await check('card: Slack hands text back escaped; the email read from the card is the original', () => {
    const escaped = JSON.parse(JSON.stringify(liveCard()).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'));
    assert.deepStrictEqual(readCardEmail(escaped), EMAIL);
    assert.strictEqual(readCardEmail(doneBlocks('done', CARD, EMAIL)), null);
    assert.strictEqual(parseCardData('{"t":"1"}'), null);
    assert.strictEqual(parseCardData('not json'), null);
  });
  await check('card, preview mode: no Approve and no Edit, only Skip and Never, and it says why', () => {
    const blocks = liveCard('preview');
    assert.deepStrictEqual(actionIds(blocks), [ACTION.skip, ACTION.never]);
    assert.ok(allText(blocks).includes('Preview only: sending is switched off'));
    assert.ok(!allText(liveCard('live')).includes('Preview only'));
    assert.strictEqual(parseMode(undefined), 'preview');
    assert.strictEqual(parseMode('LIVE'), 'live');
    assert.strictEqual(parseMode('draft'), 'draft');
    assert.strictEqual(parseMode('on'), 'preview');
  });
  await check('summary line: only when there is something to say', () => {
    assert.strictEqual(summaryLine({ mode: 'live', cards: 3, heldOut: 2, waiting: 4 }), ':wave: 3 check-in drafts posted, 2 held out for the comparison group, 4 waiting: recent contact or weekly school limit');
    assert.strictEqual(summaryLine({ mode: 'preview', cards: 1, heldOut: 0, waiting: 0 }), ':wave: 1 check-in preview posted (sending is switched off)');
    assert.strictEqual(summaryLine({ mode: 'live', cards: 0, heldOut: 0, waiting: 9 }), null);
  });

  // ---- whole runs: modes ----
  await check('run, preview (the default): a card with no Approve, a previewed row, and not posted twice', async () => {
    delete process.env.LAPSE_NUDGE_MODE;
    const f = fake([raw()]);
    const r = await runLapseNudges({ now: WED }, f.deps);
    assert.deepStrictEqual([r.ok, r.mode, r.cards], [true, 'preview', 1]);
    assert.deepStrictEqual(actionIds(f.cards[0].blocks), [ACTION.skip, ACTION.never]);
    assert.deepStrictEqual(f.rows, [{ teacher_id: '100', nces_school_id: '063513007356', kind: 'first', action: 'previewed', lapse_started_on: '2026-10-28', slack_ts: '170000001.000100', actor: 'job', note: PREVIEW_VERSION }]);
    assert.deepStrictEqual(f.reports, [':wave: 1 check-in preview posted (sending is switched off)']);
    const again = fake([raw({ nudges: [nudge('first', 'previewed', '2026-12-08T16:00:00Z', '2026-10-28', PREVIEW_VERSION)] })]);
    await runLapseNudges({ now: WED }, again.deps);
    assert.deepStrictEqual([again.cards.length, again.rows.length, again.listed, again.prompts.length], [0, 0, 0, 0]);
  });
  await check('run, draft and live: a card with Approve and a drafted row; the card carries the email', async () => {
    for (const mode of ['draft', 'live']) {
      process.env.LAPSE_NUDGE_MODE = mode;
      const f = fake([raw()]);
      const r = await runLapseNudges({ now: WED }, f.deps);
      assert.strictEqual(r.mode, mode);
      assert.deepStrictEqual(actionIds(f.cards[0].blocks), [ACTION.approve, ACTION.edit, ACTION.skip, ACTION.never]);
      assert.deepStrictEqual(f.rows.map((x) => [x.action, x.slack_ts]), [['drafted', '170000001.000100']]);
      assert.strictEqual(readCardEmail(f.cards[0].blocks)!.body, goodBody('Melissa'));
      // The draft as written, kept for comparing with what is sent.
      assert.deepStrictEqual([f.rows[0].subject, f.rows[0].body], [readCardEmail(f.cards[0].blocks)!.subject, goodBody('Melissa')]);
    }
  });
  await check('run, dry: works out the cards (on any weekday) but posts nothing and records nothing', async () => {
    process.env.LAPSE_NUDGE_MODE = 'live';
    process.env.NUDGE_HOLDOUT_UNTIL = '2027-01-31';
    for (const now of [WED, new Date('2026-12-11T16:00:00Z')]) {
      const f = fake([raw({ teacher_id: EVEN[0] }), raw({ teacher_id: ODD[0], email: 'odd@srvusd.net' })]);
      const r = await runLapseNudges({ now, dryRun: true }, f.deps);
      assert.deepStrictEqual([r.ok, r.dryRun, r.cards, r.heldOut], [true, true, 1, 1]);
      assert.deepStrictEqual([f.cards.length, f.rows.length, f.warnings.length, f.reports.length], [0, 0, 0, 0]);
    }
    delete process.env.NUDGE_HOLDOUT_UNTIL;
    // Even an error stays out of Slack in a dry run.
    const f = fake([raw()], { listLeads: async () => { throw new Error('close down'); } });
    const r = await runLapseNudges({ now: WED, dryRun: true }, f.deps);
    assert.deepStrictEqual([r.ok, f.warnings.length], [false, 0]);
  });
  await check('run: never throws; a broken feed or Close is reported to the main channel and no card is made', async () => {
    process.env.LAPSE_NUDGE_MODE = 'live';
    const cases: Array<Partial<LapseNudgeDeps>> = [
      { fetchCandidates: async () => { throw new Error('Request failed with status code 500'); } },
      { fetchCandidates: async () => ({ ok: false, error: 'bad secret' }) },
      { fetchCandidates: async () => '<html>' },
      { listLeads: async () => [] },
      { leadFieldIds: async () => new Map<string, string>() },
      { activeDealLeadIds: async () => { throw new Error('close down'); } },
      { leadEmailsSince: async () => { throw new Error('429'); } },
      { postNote: async () => { throw new Error('slack down'); }, listLeads: async () => { throw new Error('close down'); } },
    ];
    for (const over of cases) {
      const f = fake([raw()], over);
      const r = await runLapseNudges({ now: WED }, f.deps);
      assert.strictEqual(r.ok, false);
      assert.ok(r.error);
      assert.deepStrictEqual([f.cards.length, f.rows.length, f.reports.length], [0, 0, 0]);
      if (!over.postNote) assert.ok(f.warnings.length === 1 && f.warnings[0].includes('Teacher check-in job failed'), JSON.stringify(f.warnings));
    }
  });
  await check('run: if the nudge log or Slack stops taking writes, the run stops instead of posting more cards', async () => {
    const two = [raw(), raw({ teacher_id: 'own', nces_school_id: '000000000888', email: 'own@x.org' })];
    const f = fake(two, { recordNudge: async () => { throw new Error('503'); } });
    const r = await runLapseNudges({ now: WED }, f.deps);
    assert.deepStrictEqual([r.ok, f.cards.length], [false, 1]);
    assert.ok(f.warnings[0].includes('nudge log could not be written'));
    const g = fake(two, { postCard: async () => undefined });
    const r2 = await runLapseNudges({ now: WED }, g.deps);
    assert.deepStrictEqual([r2.ok, g.rows.length], [false, 0]);
  });

  // ---- clicks ----
  await check('routing: only check-in buttons and the check-in edit window are ours', () => {
    for (const id of Object.values(ACTION)) assert.ok(isLapseNudgeAction(id));
    for (const id of ['send_reply', 'edit_send', 'skip', 'open_unibox', '', undefined]) assert.ok(!isLapseNudgeAction(id), String(id));
    assert.ok(!isLapseNudgeModal({ type: 'block_actions' }) && !isLapseNudgeModal({ type: 'view_submission', view: { callback_id: 'something_else' } }) && !isLapseNudgeModal(null));
  });
  await check('click, preview mode: Approve (even a forged one) creates nothing in Close and records nothing', async () => {
    for (const blocks of [liveCard('preview'), liveCard('live')]) {
      const f = clickFake();
      const c = click(ACTION.approve, blocks);
      await handleLapseNudgeAction(c.action, c.payload, f.deps, 'preview', NOON);
      assert.deepStrictEqual([f.created.length, f.rows.length, f.cardUpdates.length, f.emailChecks.length], [0, 0, 0, 0]);
      assert.ok(f.told[0].includes('Preview only: sending is switched off'));
    }
    const f = clickFake();
    const c = click(ACTION.edit, liveCard('preview'));
    await handleLapseNudgeAction(c.action, c.payload, f.deps, 'preview', NOON);
    assert.deepStrictEqual([f.modals.length, f.created.length], [0, 0]);
  });
  await check('click, live: Approve creates the Close email in the outbox from Katie, records sent, and the card says who', async () => {
    const f = clickFake();
    const c = click(ACTION.approve);
    await handleLapseNudgeAction(c.action, c.payload, f.deps, 'live', NOON);
    assert.deepStrictEqual(f.created, [{ leadId: 'lead_bollinger', to: 'mwright@srvusd.net', subject: SUBJECT, bodyText: EMAIL.body, status: 'outbox', user: KATIE }]);
    assert.deepStrictEqual(f.rows, [{ teacher_id: '100', nces_school_id: '063513007356', kind: 'first', action: 'sent', lapse_started_on: '2026-10-28', slack_ts: CARD_TS, actor: 'soren', subject: SUBJECT, body: EMAIL.body, edited: false }]);
    assert.deepStrictEqual(f.emailChecks, [{ leadId: 'lead_bollinger', since: '2026-12-09T16:00:00.000Z' }]);
    assert.ok(allText(lastCard(f).blocks).includes(':white_check_mark: *Sent* by <@U1>'));
    assert.ok(!cardIsOpen(lastCard(f).blocks)); // no buttons left
    assert.ok(allText(lastCard(f).blocks).includes('wondered <why>')); // the sent email stays on the card
  });
  await check('click, draft: Approve creates a Close draft, recorded as sent with the note "close draft"', async () => {
    const f = clickFake();
    const c = click(ACTION.approve, liveCard('draft'));
    await handleLapseNudgeAction(c.action, c.payload, f.deps, 'draft', NOON);
    assert.deepStrictEqual(f.created.map((p) => [p.status, p.leadId, p.to, p.user.id]), [['draft', 'lead_bollinger', 'mwright@srvusd.net', 'user_katie']]);
    assert.deepStrictEqual(f.rows.map((x) => [x.action, x.note, x.actor]), [['sent', 'close draft', 'soren']]);
    const done = allText(lastCard(f).blocks);
    assert.ok(done.includes(':memo: *Saved as a draft for Katie* by <@U1>') && !done.includes('*Sent*'), done);
  });
  await check('click: a Close failure records failed, says so, keeps the buttons, and never says sent', async () => {
    for (const over of [{ createEmail: async () => { throw new Error('400 sender is not a connected account'); } }, { findSender: async () => null }] as Array<Partial<NudgeActionDeps>>) {
      const f = clickFake(over);
      const c = click(ACTION.approve);
      await handleLapseNudgeAction(c.action, c.payload, f.deps, 'live', NOON);
      assert.deepStrictEqual(f.rows.map((x) => x.action), ['failed']);
      assert.ok(f.rows[0].note);
      const card = lastCard(f);
      assert.ok(cardIsOpen(card.blocks) && actionIds(card.blocks).includes(ACTION.approve));
      assert.ok(allText(card.blocks).includes('Close could not create the email') && allText(card.blocks).includes('nothing was sent'));
      assert.ok(!f.cardUpdates.some((u) => /\*Sent\*|Saved as a draft/.test(allText(u.blocks) + u.text)));
      assert.deepStrictEqual(readCardEmail(card.blocks), EMAIL); // a retry sends the same email
    }
  });
  await check('click: a second click on a card already dealt with does nothing', async () => {
    const first = clickFake();
    const c1 = click(ACTION.approve);
    await handleLapseNudgeAction(c1.action, c1.payload, first.deps, 'live', NOON);
    // Slack now shows the "Sent" card; a window still showing the old buttons clicks each of them.
    for (const id of Object.values(ACTION)) {
      const f = clickFake();
      const c = click(id, lastCard(first).blocks);
      await handleLapseNudgeAction(c.action, c.payload, f.deps, 'live', NOON);
      assert.deepStrictEqual([f.created.length, f.rows.length, f.cardUpdates.length, f.modals.length], [0, 0, 0, 0], id);
      assert.ok(f.told[0].includes('already dealt with'));
    }
  });
  await check('click: even with the buttons still showing, Approve sends nothing if Close already has an email with the teacher since the card', async () => {
    const f = clickFake({}, [{ direction: 'outgoing', date: '2026-12-09T16:05:00Z', from: 'katie@peerteach.org', to: ['mwright@srvusd.net'] }]);
    const c = click(ACTION.approve);
    await handleLapseNudgeAction(c.action, c.payload, f.deps, 'live', NOON);
    assert.deepStrictEqual([f.created.length, f.rows.length, f.cardUpdates.length], [0, 0, 0]);
    assert.ok(f.told[0].includes('Nothing was sent'));
    // If Close can't be asked, nothing is sent either.
    const g = clickFake({ leadEmailsSince: async () => { throw new Error('timeout'); } });
    await handleLapseNudgeAction(c.action, c.payload, g.deps, 'live', NOON);
    assert.deepStrictEqual([g.created.length, g.rows.length], [0, 0]);
  });
  await check('click: two Approve clicks at the same moment create one email', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const f = clickFake();
    const slow = f.deps.createEmail;
    f.deps.createEmail = async (p) => { await gate; return slow(p); };
    const c = click(ACTION.approve);
    const a = handleLapseNudgeAction(c.action, c.payload, f.deps, 'live', NOON);
    const b = handleLapseNudgeAction(c.action, c.payload, f.deps, 'live', NOON);
    await b;
    release();
    await a;
    assert.deepStrictEqual([f.created.length, f.rows.map((x) => x.action)], [1, ['sent']]);
  });
  await check('click: sent but the log is down: the card still says sent, with a warning, and the main channel is told', async () => {
    const f = clickFake({ recordNudge: async () => { throw new Error('503'); } });
    const c = click(ACTION.approve);
    await handleLapseNudgeAction(c.action, c.payload, f.deps, 'live', NOON);
    assert.strictEqual(f.created.length, 1);
    assert.ok(allText(lastCard(f).blocks).includes('*Sent* by <@U1>') && allText(lastCard(f).blocks).includes('could not be recorded'));
    assert.strictEqual(f.notes.length, 1);
  });
  await check('click: Skip and Never record who clicked and close the card; nothing goes to Close', async () => {
    for (const [id, action, words] of [[ACTION.skip, 'skipped', '*Skipped* by <@U1>'], [ACTION.never, 'opted_out', '*Never nudge this teacher*, set by <@U1>']]) {
      for (const mode of ['preview', 'live'] as const) {
        const f = clickFake();
        const c = click(id, liveCard(mode));
        await handleLapseNudgeAction(c.action, c.payload, f.deps, mode, NOON);
        assert.deepStrictEqual(f.rows, [{ teacher_id: '100', nces_school_id: '063513007356', kind: 'first', action, lapse_started_on: '2026-10-28', slack_ts: CARD_TS, actor: 'soren' }]);
        assert.ok(allText(lastCard(f).blocks).includes(words) && !cardIsOpen(lastCard(f).blocks));
        assert.deepStrictEqual([f.created.length, f.emailChecks.length], [0, 0]);
      }
    }
    // The log is down: the card is left as it was, so the click can be repeated.
    const f = clickFake({ recordNudge: async () => { throw new Error('503'); } });
    const c = click(ACTION.skip);
    await handleLapseNudgeAction(c.action, c.payload, f.deps, 'live', NOON);
    assert.deepStrictEqual([f.cardUpdates.length, f.told.length], [0, 1]);
  });
  await check('click: Edit opens a window with the email; saving puts the new text on the card, and Approve then sends exactly that', async () => {
    const f = clickFake();
    const c = click(ACTION.edit);
    await handleLapseNudgeAction(c.action, c.payload, f.deps, 'live', NOON);
    assert.deepStrictEqual([f.modals.length, f.rows.length, f.created.length], [1, 0, 0]);
    const view = f.modals[0].view;
    assert.strictEqual(f.modals[0].triggerId, 'trig_1');
    assert.strictEqual(view.blocks[2].element.initial_value, EMAIL.body);
    assert.ok(view.private_metadata.length < 3000);

    const submit = (subject: string, body: string) => ({ type: 'view_submission', user: { id: 'U2', name: 'katie' }, view: { callback_id: view.callback_id, private_metadata: view.private_metadata, state: { values: { subject: { value: { value: subject } }, body: { value: { value: body } } } } } });
    assert.ok(isLapseNudgeModal(submit('s', 'b')));
    assert.deepStrictEqual(lapseNudgeEditErrors(submit('Hello', '   ')), { body: 'The email needs a message.' });
    assert.deepStrictEqual(lapseNudgeEditErrors(submit('', 'Hi')), { subject: 'The email needs a subject.' });
    const edited = submit('A quick hello', 'Hi Melissa,\n\nShorter.\n\nKatie');
    assert.strictEqual(lapseNudgeEditErrors(edited), null);
    await applyLapseNudgeEdit(edited, f.deps, 'live');
    assert.deepStrictEqual([f.messageUpdates[0].channel, f.messageUpdates[0].ts], ['C_HEALTH', CARD_TS]);
    const card = f.messageUpdates[0].blocks;
    assert.ok(cardIsOpen(card) && allText(card).includes('Edited by <@U2>'));
    assert.deepStrictEqual([f.rows.length, f.created.length], [0, 0]); // saving an edit sends nothing

    const c2 = click(ACTION.approve, card);
    await handleLapseNudgeAction(c2.action, c2.payload, f.deps, 'live', NOON);
    assert.deepStrictEqual(f.created.map((p) => [p.subject, p.bodyText, p.status]), [['A quick hello', 'Hi Melissa,\n\nShorter.\n\nKatie', 'outbox']]);
  });
  await check('learning: a sent row records the email as sent and whether it was edited (from the button value or, on older cards, the "Edited by" note)', async () => {
    const f = clickFake();
    const c = click(ACTION.edit);
    await handleLapseNudgeAction(c.action, c.payload, f.deps, 'live', NOON);
    await applyLapseNudgeEdit({ type: 'view_submission', user: { id: 'U2', name: 'katie' }, view: { callback_id: f.modals[0].view.callback_id, private_metadata: f.modals[0].view.private_metadata, state: { values: { subject: { value: { value: SUBJECT } }, body: { value: { value: 'Hi Melissa,\n\nEdited.\n\nKatie' } } } } } }, f.deps, 'live');
    const card = f.messageUpdates[0].blocks;
    const approveBtn = card.find((b: any) => b.type === 'actions').elements.find((e: any) => e.action_id === ACTION.approve);
    assert.strictEqual(JSON.parse(approveBtn.value).e, 1); // the edited card's buttons say so
    await handleLapseNudgeAction({ action_id: ACTION.approve, value: approveBtn.value }, { ...c.payload, actions: [{ action_id: ACTION.approve, value: approveBtn.value }], message: { ts: CARD_TS, blocks: card } } as any, f.deps, 'live', NOON);
    assert.deepStrictEqual(f.rows.map((r) => [r.action, r.body, r.edited]), [['sent', 'Hi Melissa,\n\nEdited.\n\nKatie', true]]);
    // A card edited before the flag existed: its buttons lack `e`, the note is enough.
    const g = clickFake();
    const old = click(ACTION.approve, card);
    await handleLapseNudgeAction(old.action, old.payload, g.deps, 'live', NOON);
    assert.strictEqual(g.rows[0].edited, true);
    // An edit carries over a failed Approve's rebuilt card too.
    assert.strictEqual(parseCardData(JSON.stringify({ ...CARD, e: 1 }))!.e, 1);
    assert.strictEqual(parseCardData(JSON.stringify(CARD))!.e, undefined);
  });
  await check('learning: after Skip the card offers optional reasons; one click records reason:<key> once, and the card stays closed to Approve', async () => {
    const f = clickFake();
    const s1 = click(ACTION.skip);
    await handleLapseNudgeAction(s1.action, s1.payload, f.deps, 'live', NOON);
    const skipped = lastCard(f).blocks;
    assert.ok(!cardIsOpen(skipped), 'a skipped card is not open even with the reason buttons');
    const reasonIds = skipped.filter((b: any) => b.type === 'actions').flatMap((b: any) => b.elements.map((e: any) => e.action_id));
    assert.deepStrictEqual(reasonIds, SKIP_REASONS.map((r) => `${ACTION.reason}_${r.key}`));
    assert.ok(reasonIds.every((id: string) => isLapseNudgeAction(id)));
    // A stale Approve from a window still showing the open card is ignored.
    const stale = click(ACTION.approve, skipped);
    await handleLapseNudgeAction(stale.action, stale.payload, f.deps, 'live', NOON);
    assert.deepStrictEqual([f.created.length, f.rows.length], [0, 1]);
    // Picking a reason.
    const r1 = click(`${ACTION.reason}_timing`, skipped);
    await handleLapseNudgeAction(r1.action, r1.payload, f.deps, 'live', NOON);
    assert.deepStrictEqual(f.rows.map((r) => [r.action, r.note ?? null]), [['skipped', null], ['skipped', 'reason:timing']]);
    const done = lastCard(f).blocks;
    assert.ok(allText(done).includes('reason: Bad timing') && !done.some((b: any) => b.type === 'actions'));
    // A second pick (another window) records nothing.
    const r2 = click(`${ACTION.reason}_wording`, done);
    await handleLapseNudgeAction(r2.action, r2.payload, f.deps, 'live', NOON);
    assert.strictEqual(f.rows.length, 2);
    // Never nudge asks for no reason; an unknown reason id does nothing.
    const g = clickFake();
    const n = click(ACTION.never);
    await handleLapseNudgeAction(n.action, n.payload, g.deps, 'live', NOON);
    assert.ok(!lastCard(g).blocks.some((b: any) => b.type === 'actions'));
    assert.strictEqual(skipReasonFromAction(`${ACTION.reason}_bogus`), null);
    // The log is down: the reasons stay so the click can be repeated.
    const h = clickFake({ recordNudge: async () => { throw new Error('503'); } });
    const r3 = click(`${ACTION.reason}_other`, skipped);
    await handleLapseNudgeAction(r3.action, r3.payload, h.deps, 'live', NOON);
    assert.deepStrictEqual([h.cardUpdates.length, h.told.length], [0, 1]);
    // A reason row changes no decision: still "skipped by a person" for this lapse.
  });

  // ---- an edit never re-opens a card someone already dealt with ----
  const editSubmit = (view: any, body: string) => ({ type: 'view_submission', user: { id: 'U2', name: 'katie' }, view: { callback_id: view.callback_id, private_metadata: view.private_metadata, state: { values: { subject: { value: { value: SUBJECT } }, body: { value: { value: body } } } } } });
  await check('click: Edit on a card already sent, saved as a draft, skipped or set to never opens nothing and only tells the clicker', async () => {
    const handled = [
      doneBlocks(':white_check_mark: *Sent* by <@U1>', CARD, EMAIL),
      doneBlocks(':memo: *Saved as a draft for Katie* by <@U1>', CARD, EMAIL),
      doneBlocks(':next_track_button: *Skipped* by <@U1>', CARD),
      doneBlocks(':no_entry_sign: *Never nudge this teacher*, set by <@U1>', CARD),
    ];
    for (const blocks of handled) {
      const f = clickFake();
      const c = click(ACTION.edit, blocks);
      await handleLapseNudgeAction(c.action, c.payload, f.deps, 'live', NOON);
      assert.deepStrictEqual([f.modals.length, f.cardUpdates.length, f.messageUpdates.length, f.rows.length, f.created.length, f.told.length], [0, 0, 0, 0, 0, 1]);
      assert.ok(f.told[0].includes('already dealt with'));
    }
  });
  await check('edit saved after the card was dealt with (approved while the window was open): the card is left exactly as it is and the editor is told privately', async () => {
    const f = clickFake();
    const c = click(ACTION.edit);
    await handleLapseNudgeAction(c.action, c.payload, f.deps, 'live', NOON);
    const view = f.modals[0].view; // opened while the card was still open
    for (const now of [doneBlocks(':white_check_mark: *Sent* by <@U1>', CARD, EMAIL), doneBlocks(':next_track_button: *Skipped* by <@U1>', CARD), doneBlocks(':hourglass_flowing_sand: Sending… (approved by <@U1>)', CARD, EMAIL)]) {
      f.current = now; // what the card holds when the edit arrives
      f.toldUsers.length = 0;
      await applyLapseNudgeEdit(editSubmit(view, 'Hi Melissa,\n\nA late edit.\n\nKatie'), f.deps, 'live');
      assert.deepStrictEqual([f.messageUpdates.length, f.cardUpdates.length, f.rows.length, f.created.length], [0, 0, 0, 0]);
      assert.deepStrictEqual(f.toldUsers.map((t) => [t.channel, t.user]), [['C_HEALTH', 'U2']]);
      assert.ok(f.toldUsers[0].text.includes('not saved') && f.toldUsers[0].text.includes('already dealt with'));
    }
    // If the card can't be read, it isn't touched either.
    f.current = null;
    f.toldUsers.length = 0;
    await applyLapseNudgeEdit(editSubmit(view, 'Hi'), f.deps, 'live');
    assert.deepStrictEqual([f.messageUpdates.length, f.toldUsers.length], [0, 1]);
    assert.ok(f.toldUsers[0].text.includes('could not be read'));
    // Still open: the edit goes on the card.
    f.current = liveCard();
    await applyLapseNudgeEdit(editSubmit(view, 'Hi Melissa,\n\nIn time.\n\nKatie'), f.deps, 'live');
    assert.strictEqual(f.messageUpdates.length, 1);
  });

  // ---- Approve only during the teacher's working day ----
  await check('time zone: state FIPS from the 12-digit NCES ID (06 CA, 48 TX, 36 NY, 27 MN), unknown and private IDs fall back to Pacific', () => {
    assert.deepStrictEqual(['063513007356', '482364002481', '360007702877', '270042000123'].map(stateFromNces), ['CA', 'TX', 'NY', 'MN']);
    for (const id of ['000001160686', '01160686', '421641', '990000000000', '', null, '63513007356']) assert.strictEqual(stateFromNces(id), '', String(id));
    assert.deepStrictEqual(['063513007356', '482364002481', '360007702877', '270042000123'].map((s) => teacherTimeZone({ s })), ['America/Los_Angeles', 'America/Chicago', 'America/New_York', 'America/Chicago']);
    assert.strictEqual(teacherTimeZone({ s: '000001160686' }), 'America/Los_Angeles');
    assert.strictEqual(teacherTimeZone({ s: '01160686' }), 'America/Los_Angeles');
    // The feed's state wins when it gives one; a state we don't know is ignored.
    assert.strictEqual(teacherTimeZone({ s: '063513007356', st: 'NY' }), 'America/New_York');
    assert.strictEqual(cardData(teacher({ state: 'ny' }), 'first', 'lead_x', TODAY).st, 'NY');
    assert.strictEqual(cardData(teacher({ state: 'Narnia' }), 'first', 'lead_x', TODAY).st, undefined);
    assert.strictEqual(parseCardData(JSON.stringify({ ...CARD, st: 'TX' }))!.st, 'TX');
  });
  await check('send hours: weekdays 7am to 6pm in the given zone', () => {
    const la = (iso: string) => outsideSendHours(new Date(iso), 'America/Los_Angeles');
    assert.strictEqual(la('2026-12-09T14:59:00Z'), '6:59am');
    assert.strictEqual(la('2026-12-09T15:00:00Z'), null);
    assert.strictEqual(la('2026-12-10T01:59:00Z'), null); // 5:59pm
    assert.strictEqual(la('2026-12-10T02:00:00Z'), '6:00pm');
    assert.strictEqual(la('2026-12-10T05:40:00Z'), '9:40pm');
    assert.strictEqual(la('2026-12-10T08:05:00Z'), '12:05am');
    assert.strictEqual(la('2026-12-12T18:15:00Z'), 'Saturday 10:15am');
    assert.strictEqual(la('2026-12-13T20:00:00Z'), 'Sunday 12:00pm');
    assert.strictEqual(outsideSendHours(new Date('2026-12-09T23:30:00Z'), 'America/New_York'), '6:30pm'); // 3:30pm Pacific
  });
  await check('click, live: Approve at night or on a weekend for the teacher sends nothing, tells the clicker, and leaves the card clickable', async () => {
    for (const [iso, said] of [['2026-12-10T05:40:00Z', "It's 9:40pm for this teacher. Approve again on a weekday between 7am and 6pm their time."], ['2026-12-12T18:15:00Z', "It's Saturday 10:15am for this teacher. Approve again on a weekday between 7am and 6pm their time."]]) {
      const f = clickFake();
      const c = click(ACTION.approve);
      await handleLapseNudgeAction(c.action, c.payload, f.deps, 'live', new Date(iso));
      assert.deepStrictEqual([f.created.length, f.rows.length, f.cardUpdates.length, f.emailChecks.length], [0, 0, 0, 0]); // the card was never touched
      assert.ok(f.told.length === 1 && f.told[0].includes(said), f.told[0]);
    }
    // 3:30pm in California is 6:30pm for a New York teacher (by NCES ID, or by the feed's state).
    for (const card of [{ ...CARD, s: '360007702877' }, { ...CARD, st: 'NY' }]) {
      const f = clickFake();
      const value = JSON.stringify(card);
      const c = click(ACTION.approve);
      await handleLapseNudgeAction({ action_id: ACTION.approve, value }, c.payload, f.deps, 'live', new Date('2026-12-09T23:30:00Z'));
      assert.strictEqual(f.created.length, 0);
      assert.ok(f.told[0].includes("It's 6:30pm for this teacher"), f.told[0]);
    }
    // The same moment is fine for the California teacher, and Skip works at any hour.
    const ok = clickFake();
    const c = click(ACTION.approve);
    await handleLapseNudgeAction(c.action, c.payload, ok.deps, 'live', new Date('2026-12-09T23:30:00Z'));
    assert.strictEqual(ok.created.length, 1);
    const skip = clickFake();
    const s = click(ACTION.skip);
    await handleLapseNudgeAction(s.action, s.payload, skip.deps, 'live', new Date('2026-12-10T05:40:00Z'));
    assert.deepStrictEqual(skip.rows.map((x) => x.action), ['skipped']);
  });
  await check('click, draft: a draft is saved at any hour, and nothing on the card or in the summary says "sent"', async () => {
    for (const iso of ['2026-12-10T05:40:00Z', '2026-12-12T18:15:00Z']) {
      const f = clickFake();
      const c = click(ACTION.approve, liveCard('draft'));
      await handleLapseNudgeAction(c.action, c.payload, f.deps, 'draft', new Date(iso));
      assert.deepStrictEqual(f.created.map((p) => p.status), ['draft']);
      assert.deepStrictEqual(f.rows.map((x) => [x.action, x.note]), [['sent', 'close draft']]);
      for (const u of f.cardUpdates) assert.ok(!/\bsent\b|sending/i.test(u.text + allText(u.blocks)), u.text + allText(u.blocks));
      assert.ok(allText(lastCard(f).blocks).includes('Saved as a draft for Katie'));
    }
    // A failed draft doesn't talk about sending either.
    const f = clickFake({ createEmail: async () => { throw new Error('400'); } });
    const c = click(ACTION.approve, liveCard('draft'));
    await handleLapseNudgeAction(c.action, c.payload, f.deps, 'draft', NOON);
    assert.ok(allText(lastCard(f).blocks).includes('no draft was saved') && !/\bsent\b/i.test(allText(lastCard(f).blocks)));
    assert.ok(!/\bsent\b/i.test(allText(liveCard('draft'))) && allText(liveCard('draft')).includes('Approve & save draft'));
    const line = summaryLine({ mode: 'draft', senderName: 'Katie', cards: 2, heldOut: 0, waiting: 1 })!;
    assert.strictEqual(line, ':wave: 2 check-in drafts posted (approving saves a draft for Katie in Close), 1 waiting: recent contact or weekly school limit');
  });
  await check('a Close draft (recorded as sent, note "close draft") counts like a sent email for the semester limit and the second check-in', () => {
    const closeDraft = (kind: string, at: string, lapse?: string) => ({ ...nudge(kind, 'sent', at, lapse), note: 'close draft' });
    assert.deepStrictEqual(rule({ first_session_date: '2026-08-10', nudges: [closeDraft('first', '2026-09-08T16:00:00Z', '2026-08-14'), closeDraft('second', '2026-09-30T16:00:00Z', '2026-08-14')] }), { skip: 'two already sent this semester' });
    assert.deepStrictEqual(rule({ nudges: [closeDraft('first', '2026-11-10T17:30:00Z')] }), { kind: 'second', firstSentAt: '2026-11-10T17:30:00Z' });
    assert.deepStrictEqual(rule({ nudges: [closeDraft('first', '2026-11-12T17:30:00Z')] }), { skip: 'second check-in not due yet' });
    assert.deepStrictEqual(rule({ nudges: [closeDraft('first', '2026-10-30T16:00:00Z'), closeDraft('second', '2026-11-30T16:00:00Z')] }), { skip: 'two already sent this semester' });
  });


  // ---- drafting from Close context (src/checkinDraftRules.ts) ----
  const noCtx = (): CheckinContext => ({ opportunities: [], notes: [], activities: [], teacherEmailed: false, othersActive: 2, colleagues: ['Ana Ruiz'] });
  const opts = { kind: 'first' as const, firstName: 'Melissa', senderName: 'Katie', colleagues: ['Ana Ruiz'] };
  const input = (over: Record<string, any> = {}) => ({ kind: 'first' as const, teacher: melissa, today: TODAY, senderName: 'Katie', context: noCtx(), ...over });

  await check('fuzzy time: early (1-10), mid (11-20), late (21 on), never a day number', () => {
    assert.deepStrictEqual(['2026-09-01', '2026-09-08', '2026-09-10', '2026-09-11', '2026-09-20', '2026-09-21', '2026-10-31', '2027-02-28'].map(quietSincePhrase),
      ['early September', 'early September', 'early September', 'mid September', 'mid September', 'late September', 'late October', 'late February']);
    assert.strictEqual(quietSincePhrase(''), 'a while');
  });
  await check('validator: a good draft and both templates pass; the style example passes for Alejandra', () => {
    assert.deepStrictEqual(emailProblems('Checking in on PeerTeach', goodBody('Melissa'), opts), []);
    assert.deepStrictEqual(emailProblems(SUBJECT, buildEmail('first', melissa, TODAY, { senderName: 'Katie' }).body, opts), []);
    assert.deepStrictEqual(emailProblems(SUBJECT, buildEmail('second', melissa, TODAY, { senderName: 'Katie' }).body, { ...opts, kind: 'second' }), []);
    assert.deepStrictEqual(emailProblems(SUBJECT, STYLE_EXAMPLE, { ...opts, firstName: 'Alejandra' }), []);
    const ok = checkDraft('Here you go:\n' + answer({ body: goodBody('Melissa') }), opts);
    assert.ok(ok.ok && ok.draft.situation === 'check_in' && ok.draft.contextLines.length === 2);
  });
  await check('validator: digits, day-number dates, dashes, banned words, colleague names, greeting, sign-off, length, exclamations, links', () => {
    const good = goodBody('Melissa');
    const bad: Array<[string, string]> = [
      [good.replace('a few weeks now', 'a few weeks, since your 4 sessions'), 'no digits'],
      [good.replace('a few weeks now', 'since October 28'), 'no digits'],
      [good.replace('a few weeks now', 'since October twenty eighth'), 'no month and day'],
      [good.replace('earlier this fall,', 'earlier this fall —'), 'no em dashes'],
      [good.replace('earlier this fall,', 'earlier this fall –'), 'no em dashes'],
      [good.replace('other things', 'the pilot wrapping up'), 'pilot'],
      [good.replace('other things', 'contract talks'), 'contract'],
      [good.replace('other things', 'the renewal'), 'renew'],
      [good.replace('other things', 'the PO'), 'PO'],
      [good.replace('other things', 'budget season'), 'budget'],
      [good.replace('other things', 'pricing questions'), 'price'],
      [good.replace('other things', 'what our notes say'), 'notes'],
      [good.replace('other things', 'what Ana Ruiz mentioned'), 'other teachers'],
      [good.replace('Hi Melissa,', 'Hello Melissa,'), 'must start with "Hi Melissa,"'],
      [good.replace('\n\nKatie', '\n\nBest'), 'must end with "Katie"'],
      [good.replace('Would you be up', 'Really! Would you be up'), 'one exclamation'],
      [good.replace('Just reply with a time that works.', 'Grab a time at https://calendly.com/x'), 'a link'],
      [good.replace('Is there anything that got in the way?', 'Is there anything that got in the way? ' + 'Truly, I would really love to hear about it. '.repeat(6)), 'must be 60 to 110'],
      ['Hi Melissa,\n\nQuick hello.\n\nKatie', 'must be 60 to 110'],
    ];
    for (const [body, want] of bad) {
      const res = checkDraft(answer({ body }), opts);
      assert.ok(!res.ok && res.errors.some((e) => e.includes(want)), `${want}: ${JSON.stringify(res)}`);
    }
    assert.ok(!checkDraft('not json at all', opts).ok);
    assert.ok(!checkDraft(answer({ situation: 'maybe', body: good }), opts).ok);
    // A second check-in is held to 40-70 words.
    assert.ok(emailProblems(SUBJECT, good, { ...opts, kind: 'second' }).some((e) => e.includes('40 to 70')));
    // pilot_ended / known_reason need no email.
    const skip = checkDraft(answer({ situation: 'pilot_ended', reason: 'Opportunity lost in October: pilot ended, chose not to continue', subject: '', body: '' }), opts);
    assert.ok(skip.ok && skip.draft.situation === 'pilot_ended');
  });
  await check('draft: a failed check is retried once with the errors listed, then the template, marked on the outcome', async () => {
    const prompts: CheckinPrompt[] = [];
    const bad = async (p: CheckinPrompt) => { prompts.push(JSON.parse(JSON.stringify(p))); return answer({ body: goodBody('Melissa').replace('a few weeks now', 'October 28') }); };
    const out = await draftCheckin(input(), bad);
    assert.strictEqual(prompts.length, 2);
    assert.strictEqual(prompts[1].messages.length, 3);
    assert.ok(prompts[1].messages[2].content.includes('no digits allowed'));
    assert.deepStrictEqual([out.source, out.situation, out.draftNote], ['template', 'check_in', TEMPLATE_FAILED_CHECKS]);
    assert.strictEqual(out.email!.body, buildEmail('first', melissa, TODAY, { senderName: 'Katie' }).body);
    assert.deepStrictEqual(out.contextLines, ['No deal on the leads read']); // never "no notes": it can only say what it read
    // Fixed on the retry: the model's draft is used.
    let n = 0;
    const fixed = await draftCheckin(input(), async (p) => (++n === 1 ? 'oops' : goodModel(p)));
    assert.deepStrictEqual([n, fixed.source, fixed.email!.body], [2, 'model', goodBody('Melissa')]);
  });
  await check('draft: an API error goes straight to the template, marked, with a plain summary of Close', async () => {
    const ctx = { ...noCtx(), opportunities: [{ lead: 'district' as const, statusLabel: '2026-27 license', statusType: 'active', note: '', dateUpdated: '2026-10-01T00:00:00Z' }, { lead: 'school' as const, statusLabel: 'Pilot', statusType: 'won', note: '', dateUpdated: '2026-05-01T00:00:00Z' }], notes: [{ lead: 'school' as const, date: '2026-11-02T10:00:00Z', text: '\nCall with champion: they love it, Wednesday flex days.\nMore detail.' }] };
    let calls = 0;
    const out = await draftCheckin(input({ context: ctx }), async () => { calls++; throw new Error('529 overloaded'); });
    assert.deepStrictEqual([calls, out.source, out.draftNote], [1, 'template', TEMPLATE_API_ERROR]);
    assert.deepStrictEqual(out.contextLines, ['Deal: "2026-27 license" (active, district lead), updated 2026-10-01', 'Latest note (2026-11-02, school lead): Call with champion: they love it, Wednesday flex days.']);
  });
  await check('prompt: facts with fuzzy phrases only, the style example verbatim, the Close context, the rules', () => {
    const ctx = { ...noCtx(), notes: [{ lead: 'school' as const, date: '2026-11-02T10:00:00Z', text: 'Champion says they run it on Wednesday flex days.' }] };
    const p = buildPrompt(input({ context: ctx }));
    assert.ok(p.system.includes(STYLE_EXAMPLE));
    for (const want of ['No em dashes or en dashes', 'The only number allowed is 20', 'Never mention money', 'No links', '"situation": "check_in" | "pilot_ended" | "known_reason"']) assert.ok(p.system.includes(want), want);
    const u = p.messages[0].content;
    for (const want of ['Teacher first name: Melissa', 'Quiet since: late October', 'earlier this fall', 'some are still running sessions', 'Wednesday flex days', 'Check-in: FIRST']) assert.ok(u.includes(want), want);
    assert.ok(!u.includes('2026-10-28') && !/\b7 sessions\b/.test(u)); // the teacher's facts carry no exact date or count
    const second = buildPrompt(input({ kind: 'second', firstSentAt: '2026-11-10T17:30:00Z' })).messages[0].content;
    assert.ok(second.includes('SECOND (the first was sent in early November and got no reply)'), second);
  });
  await check('context cap: the oldest items are dropped first; notes and bodies are trimmed', () => {
    const notes = Array.from({ length: 30 }, (_, i) => ({ lead: 'school' as const, date: `2026-${String(1 + (i % 11)).padStart(2, '0')}-${String(1 + i).padStart(2, '0')}T00:00:00Z`, text: `note ${i} ` + 'x'.repeat(2000) }));
    const { text, dropped } = contextText({ ...noCtx(), notes });
    assert.ok(text.length <= CONTEXT_CAP + 500, String(text.length));
    assert.ok(dropped > 0 && text.includes(`${dropped} older items left out`));
    const kept = [...text.matchAll(/note (\d+) /g)].map((m) => Number(m[1]));
    const byDate = [...notes].sort((a, b) => b.date.localeCompare(a.date)).map((n) => Number(n.text.split(' ')[1]));
    assert.deepStrictEqual(kept, byDate.slice(0, kept.length)); // the newest, in order
    assert.ok(!text.includes('x'.repeat(1600))); // each note trimmed to ~1,500 characters
    const email = contextText({ ...noCtx(), activities: [{ lead: 'school', kind: 'email', date: '2026-11-20T00:00:00Z', subject: 'Re: hi', direction: 'incoming', from: 'a@b.org', to: ['katie@peerteach.org'], text: 'y'.repeat(5000) }] }).text;
    assert.ok(email.includes('y'.repeat(590)) && !email.includes('y'.repeat(601)));
  });
  await check('preview v2: a v1 preview row (no note, or another note) no longer holds a teacher back; a v2 row does', () => {
    assert.deepStrictEqual(rule({ nudges: [nudge('first', 'previewed', '2026-11-28T16:00:00Z')] }, TODAY, 'preview'), { kind: 'first' });
    assert.deepStrictEqual(rule({ nudges: [nudge('first', 'previewed', '2026-11-28T16:00:00Z', '2026-10-28', 'v1')] }, TODAY, 'preview'), { kind: 'first' });
    assert.deepStrictEqual(rule({ nudges: [nudge('first', 'previewed', '2026-12-08T16:00:00Z', '2026-10-28', 'v2')] }, TODAY, 'preview'), { skip: 'already previewed' });
    assert.strictEqual(PREVIEW_VERSION, 'v2');
  });

  // ---- whole runs: the three outcomes ----
  const closeCtx = (): Partial<LapseNudgeDeps> => ({
    leadOpportunities: async ([id]) => (id === 'lead_district' ? [{ leadId: id, statusLabel: '2026-27 district license', statusType: 'active', note: '', dateUpdated: '2026-09-15T00:00:00Z' }] : []),
    leadNotesSince: async (id) => (id === 'lead_bollinger' ? [{ leadId: id, date: '2026-11-02T10:00:00Z', text: 'Champion: Bollinger runs PeerTeach on Wednesday flex days.' }] : []),
    leadActivitiesSince: async () => [],
  });
  await check('run, check_in: the card shows "What Close says" and the model body, and Close context went into the prompt', async () => {
    process.env.LAPSE_NUDGE_MODE = 'live';
    const reads: string[] = [];
    const f = fake([raw()], { ...closeCtx(), leadNotesSince: async (id, since) => { reads.push(`${id}|${since}`); return closeCtx().leadNotesSince!(id, since); } });
    const r = await runLapseNudges({ now: WED }, f.deps);
    assert.deepStrictEqual([r.ok, r.cards, r.templateDrafts, f.prompts.length], [true, 1, 0, 1]);
    assert.deepStrictEqual(reads, ['lead_bollinger|2025-12-09T00:00:00Z', 'lead_district|2025-12-09T00:00:00Z']);
    const u = f.prompts[0].messages[0].content;
    assert.ok(u.includes('2026-27 district license') && u.includes('Wednesday flex days') && u.includes('Other teachers at the school: some are still running sessions'));
    const blocks = f.cards[0].blocks;
    // The teacher card carries only the model's one-line reason; the facts are on the school post,
    // written by code from what was read.
    assert.deepStrictEqual(readCardExtras(blocks), { contextLines: ['Why a check-in (AI): Active deal, nothing in Close explains the stop'] });
    const post = allText(f.posts[0].blocks);
    for (const want of ['Read: school lead Bollinger Canyon Elementary and district lead San Ramon Valley Unified', 'Deal: \\"2026-27 district license\\" (active, district lead)', 'Latest note (2026-11-02, school lead): Champion: Bollinger runs PeerTeach']) assert.ok(post.includes(want), `${want}\n${post}`);
    assert.strictEqual(f.cards[0].thread, f.posts[0].ts);
    assert.strictEqual(readCardEmail(blocks)!.body, goodBody('Melissa'));
    const all = allText(blocks);
    assert.ok(all.includes('What Close says') && all.includes('*Why:*') && !all.includes('Template draft'));
    assert.ok(all.indexOf('What Close says') < all.indexOf('lapse_nudge_body')); // above the email
    for (const b of blocks) if (b.text?.text) assert.ok(b.text.text.length <= 3000);
    assert.ok(blocks.length <= 50);
  });
  await check('run: failed checks twice, an API error, or unreadable Close: a template card, marked', async () => {
    process.env.LAPSE_NUDGE_MODE = 'live';
    const cases: Array<[Partial<LapseNudgeDeps>, string, number]> = [
      [{ callModel: async () => answer({ body: goodBody('Melissa').replace('quiet', 'quiet — sadly') }) }, TEMPLATE_FAILED_CHECKS, 2],
      [{ callModel: async () => { throw new Error('500'); } }, TEMPLATE_API_ERROR, 1],
      [{ leadNotesSince: async () => { throw new Error('close 503'); } }, TEMPLATE_NO_CONTEXT, 0],
    ];
    for (const [over, note, calls] of cases) {
      let n = 0;
      const model = over.callModel;
      const f = fake([raw()], { ...over, ...(model ? { callModel: async (p) => { n++; return model(p); } } : {}) });
      const r = await runLapseNudges({ now: WED }, f.deps);
      assert.deepStrictEqual([r.ok, r.cards, r.templateDrafts, model ? n : f.prompts.length], [true, 1, 1, calls]);
      assert.strictEqual(readCardEmail(f.cards[0].blocks)!.body, buildEmail('first', teacher(), TODAY, { senderName: 'Katie' }).body);
      assert.strictEqual(readCardExtras(f.cards[0].blocks).draftNote, note);
      assert.deepStrictEqual(f.rows.map((x) => x.action), ['drafted']);
    }
  });
  await check('run, pilot_ended and known_reason: no card, a skipped row with the reason, a line in the summary', async () => {
    process.env.LAPSE_NUDGE_MODE = 'live';
    for (const [situation, reason, line] of [
      ['pilot_ended', 'Pilot ended in October per Close notes', 'Not drafted: Melissa Wright (Bollinger Canyon Elementary), pilot ended in October per Close notes.'],
      ['known_reason', 'On maternity leave until January per a note', 'Not drafted: Melissa Wright (Bollinger Canyon Elementary), on maternity leave until January per a note.'],
    ]) {
      const f = fake([raw()], { callModel: async () => answer({ situation, reason, subject: '', body: '' }) });
      const r = await runLapseNudges({ now: WED }, f.deps);
      assert.deepStrictEqual([r.ok, r.cards, r.notDrafted, f.cards.length], [true, 0, 1, 0]);
      assert.deepStrictEqual(f.rows.map((x) => [x.action, x.actor, x.note]), [['skipped', 'job', `${situation}: ${reason}`]]);
      assert.deepStrictEqual(f.reports, [`:wave: No check-in cards this run\n• ${line}`]);
      // That skipped row keeps the teacher out for the rest of the lapse.
      assert.deepStrictEqual(rule({ nudges: [nudge('first', 'skipped', '2026-12-09T16:00:00Z', '2026-10-28', `${situation}: ${reason}`)] }), { skip: 'skipped by a person' });
    }
  });
  await check('run, school_stopped: one school card (Skip only), a skipped row per teacher, no teacher cards or model calls, not repeated', async () => {
    process.env.LAPSE_NUDGE_MODE = 'live';
    const two = [raw(), raw({ teacher_id: '101', first_name: 'Jon', last_name: 'Park', email: 'jpark@srvusd.net', last_session_date: '2026-10-20' })];
    const quiet = (ts: any[]) => ({ ok: true, latest_usage_date: '2026-12-08', teachers: ts.map((t) => ({ teacher_id: t.teacher_id, nces_school_id: t.nces_school_id, school_name: t.school_name, sessions_year: 7, sessions_window: 0, last_session_date: t.last_session_date })) });
    const f = fake(two, { ...closeCtx(), fetchHealth: async (q) => { f.healthQueries.push(q); return quiet(two); } });
    const r = await runLapseNudges({ now: WED }, f.deps);
    assert.deepStrictEqual(f.healthQueries, [{ since: '2026-08-01', from: '2026-11-12', to: TODAY, minPairs: 0 }]); // since the lapse cut-off, any session
    assert.deepStrictEqual([r.ok, r.cards, r.schoolCards, r.schoolStopped, f.prompts.length, f.cards.length], [true, 0, 1, 2, 0, 1]);
    const card = f.cards[0];
    assert.strictEqual(header(card.blocks), 'Whole school went quiet: Bollinger Canyon Elementary');
    assert.deepStrictEqual(actionIds(card.blocks), [ACTION.schoolSkip]);
    const all = allText(card.blocks);
    for (const want of ['Jon Park, Melissa Wright', "talk to the school's champion", 'What Close says', '2026-27 district license']) assert.ok(all.includes(want), want);
    assert.ok(readCardEmail(card.blocks) === null);
    assert.deepStrictEqual(f.rows.map((x) => [x.teacher_id, x.action, x.actor, x.note, x.slack_ts]), [['101', 'skipped', 'job', 'school_stopped', '170000001.000100'], ['100', 'skipped', 'job', 'school_stopped', '170000001.000100']]);
    assert.deepStrictEqual(f.reports, [':wave: No check-in cards this run\n• Not drafted: Jon Park, Melissa Wright (Bollinger Canyon Elementary), the whole school went quiet; one school card posted.']);
    // Next run: those two are out by their skipped rows. A third teacher there who is now due gets
    // a skipped row too, but no second school card.
    const done = (t: any) => ({ ...t, nudges: [nudge('first', 'skipped', '2026-12-09T16:00:00Z', t.last_session_date, 'school_stopped')] });
    const three = [done(two[0]), done(two[1]), raw({ teacher_id: '102', first_name: 'Lee', last_name: 'Ng', email: 'lng@srvusd.net', last_session_date: '2026-10-25' })];
    const g = fake(three, { fetchHealth: async () => quiet(three) });
    const r2 = await runLapseNudges({ now: new Date('2026-12-10T16:00:00Z') }, g.deps);
    assert.deepStrictEqual([r2.schoolCards, g.cards.length, g.prompts.length], [0, 0, 0]);
    assert.deepStrictEqual(g.rows.map((x) => [x.teacher_id, x.note, x.slack_ts]), [['102', 'school_stopped', undefined]]);
    assert.ok(g.reports[0].includes('Lee Ng (Bollinger Canyon Elementary), the whole school went quiet; the school card was already posted.'));
    // A school with one PeerTeach teacher is not "the whole school": the model decides.
    assert.strictEqual(SCHOOL_STOPPED_MIN_TEACHERS, 2);
    const one = fake([raw()], { fetchHealth: async () => quiet([raw()]) });
    const r3 = await runLapseNudges({ now: WED }, one.deps);
    assert.deepStrictEqual([r3.schoolCards, r3.cards, one.prompts.length], [0, 1, 1]);
    assert.ok(one.prompts[0].messages[0].content.includes('none has run a session since this teacher stopped'));
  });
  await check('click: Skip on a whole-school card dismisses it; nothing goes to Close or the log', async () => {
    const blocks = (await (async () => { const f = fake([raw(), raw({ teacher_id: '101', email: 'j@srvusd.net' })], { fetchHealth: async () => ({ ok: true, teachers: [{ teacher_id: '100', nces_school_id: '063513007356', sessions_year: 7, sessions_window: 0 }, { teacher_id: '101', nces_school_id: '063513007356', sessions_year: 7, sessions_window: 0 }] }) }); await runLapseNudges({ now: WED }, f.deps); return f.cards[0].blocks; })());
    const value = blocks.find((b: any) => b.type === 'actions').elements[0].value;
    const f = clickFake();
    const payload = { ...click(ACTION.schoolSkip, blocks).payload, actions: [{ action_id: ACTION.schoolSkip, value }] };
    await handleLapseNudgeAction({ action_id: ACTION.schoolSkip, value }, payload as any, f.deps, 'live', NOON);
    assert.deepStrictEqual([f.rows.length, f.created.length, f.cardUpdates.length], [0, 0, 1]);
    assert.ok(allText(f.cardUpdates[0].blocks).includes('*Dismissed* by <@U1>') && !cardIsOpen(f.cardUpdates[0].blocks));
    const again = clickFake();
    await handleLapseNudgeAction({ action_id: ACTION.schoolSkip, value }, { ...payload, message: { ts: CARD_TS, blocks: f.cardUpdates[0].blocks } } as any, again.deps, 'live', NOON);
    assert.deepStrictEqual([again.cardUpdates.length, again.told.length], [0, 1]);
  });
  await check('click: Approve on a model-drafted card sends exactly its text; after Edit, exactly the edit, and "What Close says" stays', async () => {
    process.env.LAPSE_NUDGE_MODE = 'live';
    const run = fake([raw()]);
    await runLapseNudges({ now: WED }, run.deps);
    const posted = run.cards[0].blocks;
    const value = actionIdsValue(posted);
    const f = clickFake();
    f.current = posted;
    const approveOn = (blocks: any[]) => ({ action: { action_id: ACTION.approve, value }, payload: { ...click(ACTION.approve, blocks).payload, actions: [{ action_id: ACTION.approve, value }] } });
    const a = approveOn(posted);
    await handleLapseNudgeAction(a.action, a.payload as any, f.deps, 'live', NOON);
    assert.deepStrictEqual(f.created.map((p) => [p.subject, p.bodyText, p.to]), [['Checking in on PeerTeach', goodBody('Melissa'), 'mwright@srvusd.net']]);

    const g = clickFake();
    g.current = posted;
    const e = { action: { action_id: ACTION.edit, value }, payload: { ...click(ACTION.edit, posted).payload, actions: [{ action_id: ACTION.edit, value }] } };
    await handleLapseNudgeAction(e.action, e.payload as any, g.deps, 'live', NOON);
    const view = g.modals[0].view;
    assert.strictEqual(view.blocks[2].element.initial_value, goodBody('Melissa'));
    await applyLapseNudgeEdit(editSubmit(view, 'Hi Melissa,\n\nShorter & kinder.\n\nKatie'), g.deps, 'live');
    const edited = g.messageUpdates[0].blocks;
    assert.deepStrictEqual(readCardExtras(edited).contextLines, readCardExtras(posted).contextLines);
    const a2 = approveOn(edited);
    await handleLapseNudgeAction(a2.action, a2.payload as any, g.deps, 'live', NOON);
    assert.deepStrictEqual(g.created.map((p) => p.bodyText), ['Hi Melissa,\n\nShorter & kinder.\n\nKatie']);
    // A Close failure rebuilds the card with its context lines and template note intact.
    const h = clickFake({ createEmail: async () => { throw new Error('400'); } });
    const tpl = cardBlocks(CARD, EMAIL, { mode: 'live', sender: 'Katie', leadUrl: 'x', contextLines: ['Deal active'], draftNote: TEMPLATE_FAILED_CHECKS });
    const c = click(ACTION.approve, tpl);
    await handleLapseNudgeAction(c.action, c.payload, h.deps, 'live', NOON);
    assert.deepStrictEqual(readCardExtras(lastCard(h).blocks), { contextLines: ['Deal active'], draftNote: TEMPLATE_FAILED_CHECKS });
  });


  // ---- preview decides nothing; a missing note is an old row ----
  await check('note: a nudge row with note missing or null is an old row (it never blocks a v2 preview)', () => {
    const t = teacher({ nudges: [{ ...nudge('first', 'previewed', '2026-11-28T16:00:00Z'), note: null }] });
    assert.strictEqual(t.nudges[0].note, '');
    assert.deepStrictEqual(verdict(t, { today: TODAY, mode: 'preview', excludedTeacherIds: new Set() }), { kind: 'first' });
  });
  await check('preview: pilot_ended / known_reason are recorded as previewed "v2:<situation>:<reason>", shown in the summary, and decided again in draft or live', async () => {
    delete process.env.LAPSE_NUDGE_MODE;
    for (const situation of ['pilot_ended', 'known_reason']) {
      const f = fake([raw()], { callModel: async () => answer({ situation, reason: 'Pilot ended in October per Close notes', subject: '', body: '' }) });
      const r = await runLapseNudges({ now: WED }, f.deps);
      assert.deepStrictEqual([r.mode, r.cards, r.notDrafted, f.cards.length], ['preview', 0, 1, 0]);
      assert.deepStrictEqual(f.rows.map((x) => [x.action, x.note]), [['previewed', `v2:${situation}:Pilot ended in October per Close notes`]]);
      assert.ok(f.reports[0].includes('Not drafted: Melissa Wright (Bollinger Canyon Elementary), pilot ended in October per Close notes.'));
      const row = nudge('first', 'previewed', '2026-12-09T16:00:00Z', '2026-10-28', f.rows[0].note);
      assert.deepStrictEqual(rule({ nudges: [row] }, TODAY, 'preview'), { skip: 'already previewed' });
      assert.deepStrictEqual(rule({ nudges: [row] }, TODAY, 'draft'), { kind: 'first' });
      assert.deepStrictEqual(rule({ nudges: [row] }, TODAY, 'live'), { kind: 'first' });
      assert.strictEqual(schoolCardsThisWeek([teacher({ nudges: [row] })], TODAY).size, 0); // no teacher card was posted
    }
    // Live, the same answer is a skipped row (permanent for the lapse).
    process.env.LAPSE_NUDGE_MODE = 'live';
    const g = fake([raw()], { callModel: async () => answer({ situation: 'pilot_ended', reason: 'Pilot ended', subject: '', body: '' }) });
    await runLapseNudges({ now: WED }, g.deps);
    assert.deepStrictEqual(g.rows.map((x) => [x.action, x.note]), [['skipped', 'pilot_ended: Pilot ended']]);
  });
  await check('preview: a whole school that went quiet is a previewed row per teacher; one card per lapse in preview; live decides it again for real', async () => {
    delete process.env.LAPSE_NUDGE_MODE;
    const two = [raw(), raw({ teacher_id: '101', first_name: 'Jon', last_name: 'Park', email: 'jpark@srvusd.net', last_session_date: '2026-10-20' })];
    const quiet = (ts: any[]) => ({ ok: true, teachers: ts.map((t) => ({ teacher_id: t.teacher_id, nces_school_id: t.nces_school_id, sessions_year: 7, sessions_window: 0, last_session_date: t.last_session_date })) });
    const f = fake(two, { fetchHealth: async () => quiet(two) });
    const r = await runLapseNudges({ now: WED }, f.deps);
    assert.deepStrictEqual([r.schoolCards, f.cards.length], [1, 1]);
    assert.deepStrictEqual(f.rows.map((x) => [x.teacher_id, x.action, x.note]), [['101', 'previewed', 'v2:school_stopped:whole school went quiet'], ['100', 'previewed', 'v2:school_stopped:whole school went quiet']]);
    const shown = (t: any) => ({ ...t, nudges: [nudge('first', 'previewed', '2026-12-09T16:00:00Z', t.last_session_date, 'v2:school_stopped:whole school went quiet')] });
    const three = [shown(two[0]), shown(two[1]), raw({ teacher_id: '102', first_name: 'Lee', last_name: 'Ng', email: 'lng@srvusd.net', last_session_date: '2026-10-25' })];
    // Preview again: the two are held back, the new one gets a row but no second school card.
    const g = fake(three, { fetchHealth: async () => quiet(three) });
    const r2 = await runLapseNudges({ now: new Date('2026-12-10T16:00:00Z') }, g.deps);
    assert.deepStrictEqual([r2.schoolCards, g.cards.length, g.rows.map((x) => [x.teacher_id, x.action])], [0, 0, [['102', 'previewed']]]);
    // Live: the preview rows decide nothing, so all three are decided now and one real card goes up.
    process.env.LAPSE_NUDGE_MODE = 'live';
    const h = fake(three, { fetchHealth: async () => quiet(three) });
    const r3 = await runLapseNudges({ now: new Date('2026-12-10T16:00:00Z') }, h.deps);
    assert.deepStrictEqual([r3.schoolCards, h.cards.length], [1, 1]);
    assert.deepStrictEqual(h.rows.map((x) => [x.teacher_id, x.action, x.note]), [['101', 'skipped', 'school_stopped'], ['102', 'skipped', 'school_stopped'], ['100', 'skipped', 'school_stopped']]);
  });

  // ---- drafting several teachers at a time ----
  await check('time budget: 10 teachers with a 15s model finish inside the budget 4 at a time, posted and logged longest lapsed first; one at a time, half wait', async () => {
    process.env.LAPSE_NUDGE_MODE = 'live';
    const ten = Array.from({ length: 10 }, (_, i) => raw({ teacher_id: `t${i}`, first_name: 'Melissa', email: `t${i}@x.org`, nces_school_id: `00000000100${i}`, nces_district_id: null, last_session_date: `2026-10-${String(20 - i).padStart(2, '0')}` }));
    const leads = ten.map((t, i) => row(`lead_${i}`, `School ${i}`, '2025-01-01T00:00:00Z', { cf_school: t.nces_school_id }));
    for (const [concurrency, cards, deferred, clockEnd] of [[4, 10, 0, 45_000], [1, 5, 5, 75_000]]) {
      let v = 0; // a virtual clock: a model call takes 15s of it, calls at the same time overlap
      let inFlight = 0, most = 0;
      const f = fake(ten, {
        listLeads: async () => leads, activeDealLeadIds: async () => new Set(leads.map((l) => l.id)),
        callModel: async (p) => { const start = v; inFlight++; most = Math.max(most, inFlight); await new Promise((r) => setTimeout(r, 5)); inFlight--; v = Math.max(v, start + 15_000); return goodModel(p); },
      });
      const r = await runLapseNudges({ now: WED, clock: () => v, concurrency }, f.deps);
      assert.deepStrictEqual([r.ok, r.cards, r.deferred, v, most], [true, cards, deferred, clockEnd, concurrency], `concurrency ${concurrency}`);
      const order = ten.map((t) => t.teacher_id).reverse().slice(0, cards); // t9 lapsed longest
      assert.deepStrictEqual(f.cards.map((c) => parseCardData(actionIdsValue(c.blocks))!.t), order);
      assert.deepStrictEqual(f.rows.map((x) => x.teacher_id), order);
    }
  });
  await check('a school\'s teachers are drafted together: one turning out known_reason does not hold back the others', async () => {
    process.env.LAPSE_NUDGE_MODE = 'live';
    const three = ['a', 'b', 'c'].map((id, i) => raw({ teacher_id: id, email: `${id}@srvusd.net`, last_session_date: `2026-10-0${i + 1}` }));
    // The longest lapsed turns out pilot_ended: the third still gets a card.
    const f = fake(three, { callModel: async (p) => (p.messages[0].content.includes('Teacher email: a@') ? answer({ situation: 'known_reason', reason: 'On leave', subject: '', body: '' }) : goodModel(p)) });
    const r = await runLapseNudges({ now: WED }, f.deps);
    assert.deepStrictEqual([r.cards, r.notDrafted, r.waitingSchoolLimit], [2, 1, 0]);
    assert.deepStrictEqual(f.rows.map((x) => [x.teacher_id, x.action]), [['a', 'skipped'], ['b', 'drafted'], ['c', 'drafted']]);
    assert.deepStrictEqual(f.posts.length, 1);
    const g = fake(three);
    const r2 = await runLapseNudges({ now: WED }, g.deps);
    assert.deepStrictEqual([r2.cards, r2.waitingSchoolLimit, g.prompts.length, g.posts.length], [3, 0, 3, 1]);
    // More than 8 due at once: the first 8 now, the rest next week.
    const many = Array.from({ length: 10 }, (_, i) => raw({ teacher_id: `m${i}`, email: `m${i}@srvusd.net`, last_session_date: `2026-10-${String(i + 1).padStart(2, '0')}` }));
    const h = fake(many);
    const r3 = await runLapseNudges({ now: WED }, h.deps);
    assert.deepStrictEqual([r3.cards, r3.waitingSchoolLimit, h.posts.length], [8, 2, 1]);
  });

  // ---- Katie's review of the first cards (2026-12-10) ----
  await check('small sessions: a teacher with any session since the cut-off (even under 2 pairs) gets no card', async () => {
    process.env.LAPSE_NUDGE_MODE = 'live';
    const two = [raw(), raw({ teacher_id: '101', first_name: 'Jon', last_name: 'Park', email: 'jpark@srvusd.net' })];
    const f = fake(two, { fetchHealth: async (q) => { f.healthQueries.push(q); const h = healthFrom(two); h.teachers[1].sessions_window = 1; return h; } });
    const r = await runLapseNudges({ now: WED }, f.deps);
    assert.deepStrictEqual([r.cards, r.smallSessions, f.rows.map((x) => x.teacher_id)], [1, 1, ['100']]);
    assert.strictEqual(f.healthQueries[0].minPairs, 0);
  });
  await check('already on it: an open task or a recent/upcoming meeting on the school lead means no card, recorded with why', async () => {
    process.env.LAPSE_NUDGE_MODE = 'live';
    const cases: Array<[Partial<LapseNudgeDeps>, string]> = [
      [{ leadOpenTasks: async (id) => (id === 'lead_bollinger' ? [{ leadId: id, date: '2027-01-06', text: 'Follow up with Bollinger after break' }] : []) }, 'open task in Close'],
      [{ leadActivitiesSince: async (id) => (id === 'lead_bollinger' ? [{ leadId: id, kind: 'meeting' as const, date: '2027-01-12T17:00:00Z', subject: 'Bollinger spring kickoff', direction: '', from: '', to: [], text: '' }] : []) }, 'meeting on the calendar for 2027-01-12'],
      [{ leadCallSummariesSince: async (id) => (id === 'lead_bollinger' ? [{ leadId: id, date: '2026-12-01T17:00:00Z', title: 'Fathom Call', text: 'Talked through which teachers are still using it.' }] : []) }, 'call with the school on 2026-12-01'],
      // A district call names this teacher.
      [{ leadCallSummariesSince: async (id) => (id === 'lead_district' ? [{ leadId: id, date: '2026-11-20T17:00:00Z', title: 'Fathom Call', text: 'Melissa Wright is on leave until February.' }] : []) }, 'call with the school on 2026-11-20'],
    ];
    for (const [over, why] of cases) {
      const f = fake([raw()], over);
      const r = await runLapseNudges({ now: WED }, f.deps);
      assert.deepStrictEqual([r.cards, r.notDrafted, f.prompts.length, f.posts.length], [0, 1, 0, 0], why);
      assert.ok(f.rows[0].action === 'skipped' && f.rows[0].note!.startsWith('known_reason: Katie is already on it: ') && f.rows[0].note!.includes(why), f.rows[0].note);
    }
    // A district call that doesn't name the teacher is context, not a stop; neither is an old one.
    for (const over of [
      { leadCallSummariesSince: async (id: string) => (id === 'lead_district' ? [{ leadId: id, date: '2026-12-01T17:00:00Z', title: 'Fathom Call', text: 'District-wide check-in on eleven schools.' }] : []) },
      { leadCallSummariesSince: async (id: string) => (id === 'lead_bollinger' ? [{ leadId: id, date: '2026-10-01T17:00:00Z', title: 'Fathom Call', text: 'Kickoff call, long ago.' }] : []) },
    ]) {
      const f = fake([raw()], over);
      const r = await runLapseNudges({ now: WED }, f.deps);
      assert.deepStrictEqual([r.cards, f.prompts.length], [1, 1]);
      assert.ok(f.prompts[0].messages[0].content.includes('call summary on the'), 'the call went into the prompt');
    }
  });
  await check('Close contacts: a coach / TOSA / principal title means no card; the name Close uses goes in the email', async () => {
    process.env.LAPSE_NUDGE_MODE = 'live';
    const coach = fake([raw()], { leadContacts: async (id) => (id === 'lead_bollinger' ? [{ leadId: id, name: 'Melissa Wright', title: 'Math Coach', emails: ['mwright@srvusd.net'] }] : []) });
    const r = await runLapseNudges({ now: WED }, coach.deps);
    assert.deepStrictEqual([r.cards, coach.prompts.length], [0, 0]);
    assert.ok(coach.rows[0].note!.includes('not a classroom teacher in Close (Math Coach)'), coach.rows[0].note);
    for (const title of ['TOSA', 'Assistant Principal', 'Director of Curriculum', 'Instructional coach']) assert.ok(notClassroomTeacher(title), title);
    for (const title of ['', '6th Grade Math Teacher', 'Teacher', 'Math dept chair']) assert.ok(!notClassroomTeacher(title), title);

    const mike = fake([raw({ first_name: 'Glen', last_name: 'Charlton', email: 'gcharlton@np3.org' })], { leadContacts: async (id) => (id === 'lead_bollinger' ? [{ leadId: id, name: 'Mike Charlton', title: '7th grade science', emails: ['gcharlton@np3.org'] }] : []) });
    const r2 = await runLapseNudges({ now: WED }, mike.deps);
    assert.strictEqual(r2.cards, 1);
    assert.ok(mike.prompts[0].messages[0].content.includes('Teacher first name: Mike'));
    assert.ok(readCardEmail(mike.cards[0].blocks)!.body.startsWith('Hi Mike,'));
    assert.ok(allText(mike.cards[0].blocks).includes('Mike Charlton') && allText(mike.cards[0].blocks).includes('Goes by Mike in Close (the account says Glen)'));
    assert.strictEqual(closeFirstName('Dr. Smith'), '');
    assert.strictEqual(closeFirstName('  Ana  Ruiz '), 'Ana');
  });
  await check('alreadyOnIt / codeContextLines: facts from what was read, upcoming meeting and tasks shown, nothing about what is missing', () => {
    const t = { email: 'mwright@srvusd.net', firstName: 'Melissa', lastName: 'Wright' };
    const ctx: CheckinContext = { ...noCtx(), leadsRead: ['school lead Bollinger', 'district lead SRVUSD'],
      activities: [
        { lead: 'district', kind: 'call', date: '2026-12-01T00:00:00Z', subject: 'Fathom Call', direction: '', from: '', to: [], text: 'View Recording: https://x\nShelene wants a spring relaunch.' },
        { lead: 'district', kind: 'meeting', date: '2027-02-09T18:00:00Z', subject: 'LVJUSD renewal', direction: '', from: '', to: ['shelene@lvjusd.org'], text: '' },
      ],
      tasks: [{ lead: 'district', date: '2027-01-05', text: 'Send spring plan' }] };
    assert.strictEqual(alreadyOnIt(ctx, t, TODAY), null); // district-level only, nothing names her
    assert.deepStrictEqual(codeContextLines(ctx, TODAY), [
      'Read: school lead Bollinger and district lead SRVUSD',
      'No deal on the leads read',
      'Latest call summary (2026-12-01, district lead): Shelene wants a spring relaunch.',
      'Upcoming meeting 2027-02-09 (district lead): LVJUSD renewal',
    ]);
    assert.ok(alreadyOnIt({ ...ctx, activities: [{ ...ctx.activities[1], to: ['mwright@srvusd.net'] }] }, t, TODAY)!.startsWith('meeting on the calendar for 2027-02-09'));
    const p = buildPrompt(input({ context: ctx })).messages[0].content;
    assert.ok(p.includes('call summary on the district lead') && p.includes('spring relaunch') && p.includes('OPEN TASKS:') && p.includes('Send spring plan'), p);
    assert.ok(buildPrompt(input()).system.includes('Never say that Close has no notes'));
  });
  await check('click, live: Approve when the teacher has run a session since: nothing sent, "Back in action", skipped resumed', async () => {
    const asked: any[] = [];
    const f = clickFake({ sessionAfter: async (...a) => { asked.push(a.slice(0, 3)); return '2026-12-03'; } });
    const c = click(ACTION.approve);
    await handleLapseNudgeAction(c.action, c.payload, f.deps, 'live', NOON);
    assert.deepStrictEqual(asked, [['100', '063513007356', '2026-10-28']]);
    assert.deepStrictEqual(f.created, []);
    assert.deepStrictEqual(f.rows.map((r) => [r.action, r.note]), [['skipped', 'resumed:2026-12-03']]);
    assert.ok(allText(lastCard(f).blocks).includes('Back in action') && !cardIsOpen(lastCard(f).blocks));
    // The feed can't be read: the email still goes.
    const g = clickFake({ sessionAfter: async () => null });
    await handleLapseNudgeAction(c.action, c.payload, g.deps, 'live', NOON);
    assert.deepStrictEqual(g.rows.map((r) => r.action), ['sent']);
  });
  await check('click: Edit on a card in a thread reads it back from the thread', async () => {
    const reads: any[] = [];
    const f = clickFake({ messageBlocks: async (...a) => { reads.push(a); return f.current; } });
    const c = click(ACTION.edit);
    (c.payload.message as any).thread_ts = '1796830000.000100';
    await handleLapseNudgeAction(c.action, c.payload, f.deps, 'live', NOON);
    const view = f.modals[0].view;
    await applyLapseNudgeEdit({ type: 'view_submission', user: { id: 'U2', name: 'katie' }, view: { callback_id: view.callback_id, private_metadata: view.private_metadata, state: { values: { subject: { value: { value: SUBJECT } }, body: { value: { value: 'Hi Melissa,\n\nEdited.\n\nKatie' } } } } } }, f.deps, 'live');
    assert.deepStrictEqual(reads, [['C_HEALTH', CARD_TS, '1796830000.000100']]);
    assert.strictEqual(f.messageUpdates.length, 1);
  });
  await check('nightly card refresh: open cards whose teacher ran a session since become "Back in action"; others untouched', async () => {
    const other: CardData = { ...CARD, t: '200', to: 'b@srvusd.net' };
    const decided = doneBlocks(':next_track_button: *Skipped*', { ...CARD, t: '300' });
    const msgs = [
      { ts: '1796000000.000100', blocks: schoolPostBlocks({ school: 'Bollinger', leadUrl: 'u', teachers: ['Melissa Wright', 'B'], contextLines: [], mode: 'live' }) },
      { ts: '1796000001.000100', threadTs: '1796000000.000100', blocks: liveCard() },
      { ts: '1796000002.000100', threadTs: '1796000000.000100', blocks: cardBlocks(other, EMAIL, { mode: 'live', sender: 'Katie', leadUrl: 'u' }) },
      { ts: '1796000003.000100', blocks: decided },
    ];
    const run = async (dryRun: boolean) => {
      const out = { updates: [] as any[], rows: [] as NudgeRecord[], queries: [] as any[] };
      const res = await refreshCheckinCards(TODAY, { dryRun }, {
        messages: async () => msgs,
        fetchHealth: async (q) => { out.queries.push(q); return { ok: true, teachers: [{ teacher_id: '100', nces_school_id: '63513007356', last_session_date: '2026-12-03' }, { teacher_id: '200', nces_school_id: '063513007356', last_session_date: '2026-10-28' }] }; },
        updateCard: async (ts, text, blocks) => { out.updates.push({ ts, text, blocks }); },
        recordNudge: async (r) => { out.rows.push(r); },
      });
      return { res, ...out };
    };
    const live = await run(false);
    assert.deepStrictEqual(live.res, { open: 2, resumed: 1, failed: 0 });
    assert.deepStrictEqual(live.queries, [{ since: '2026-08-01', from: '2026-10-29', to: TODAY, minPairs: 0 }]);
    assert.deepStrictEqual(live.updates.map((u) => [u.ts, u.text]), [['1796000001.000100', 'Back in action']]);
    assert.ok(allText(live.updates[0].blocks).includes('ran a session on 2026-12-03'));
    assert.deepStrictEqual(live.rows.map((r) => [r.teacher_id, r.action, r.note, r.slack_ts]), [['100', 'skipped', 'resumed:2026-12-03', '1796000001.000100']]);
    const dry = await run(true);
    assert.deepStrictEqual([dry.res.resumed, dry.updates.length, dry.rows.length], [1, 0, 0]);
    assert.strictEqual(openCardData(decided), null);
  });

  // ---- shared with the health job ----
  await check('Sales Ops address: SALES_OPS_BASE_URL, else where SALES_OPS_HEALTH_URL points, else the default', () => {
    assert.strictEqual(salesOpsBase(), 'https://peerteach-email.lovable.app');
    process.env.SALES_OPS_HEALTH_URL = 'https://staging.example.test/api/public/peerteach/health';
    assert.strictEqual(salesOpsBase(), 'https://staging.example.test');
    process.env.SALES_OPS_BASE_URL = 'https://other.example.test/';
    assert.strictEqual(salesOpsBase(), 'https://other.example.test');
    delete process.env.SALES_OPS_HEALTH_URL;
    delete process.env.SALES_OPS_BASE_URL;
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
}

// The value of a card's first button (every button on a card carries the same one).
function actionIdsValue(blocks: any[]): string {
  return blocks.find((b) => b.type === 'actions').elements[0].value;
}

main();
