// Offline: the link rule for forwarded replies in the teacher campaign (2026-12-09).
// Run: npx tsx scripts/verifyTeacherForwards.ts
import { applyForwardLinkRule, forwardInfo, ForwardInfo } from '../src/teacherAgent';
import { CALENDLY_SCHEDULING_URL, TEACHER_CALENDLY_URL } from '../src/env';

let pass = 0, fail = 0;
const check = (label: string, ok: boolean, got?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'} | ${label}${ok ? '' : `\n--- got ---\n${typeof got === 'string' ? got : JSON.stringify(got, null, 2)}`}`); ok ? pass++ : fail++; };
const P = '{{DEMO_LINK}}';
const teacher: ForwardInfo = { writer: 'kimr@x.org', name: 'Rachel Kim', kind: 'teacher' };
const leader: ForwardInfo = { writer: 'boss@x.org', name: 'Sam Boss', kind: 'leader' };

(async () => {
  let r = applyForwardLinkRule(`Hi Rachel,\n\nHere's your personal demo link: ${P}\n\nOr grab time with Katie: ${TEACHER_CALENDLY_URL}\n\n-Katie`, teacher, 'Katie');
  check('teacher: Calendly line removed when the demo link is there', !r.draft.includes(TEACHER_CALENDLY_URL) && r.draft.includes(P) && !!r.note, r);
  r = applyForwardLinkRule(`Hi Rachel,\n\nHappy to talk: ${TEACHER_CALENDLY_URL}\n\n-Katie`, teacher, 'Katie');
  check('teacher: Calendly with no demo link is flagged, not rewritten', r.draft.includes(TEACHER_CALENDLY_URL) && /no demo link/.test(r.note || ''), r);
  r = applyForwardLinkRule(`I'm so glad you want to check out PeerTeach, Sam!\n\nHere's your personal demo link: ${P}\n\n-Katie`, leader, 'Katie');
  check('leader: demo link removed, 30-minute call added above the sign-off', !r.draft.includes(P) && r.draft.includes(`grab 30 minutes with me: ${CALENDLY_SCHEDULING_URL}\n\n-Katie`), r.draft);
  r = applyForwardLinkRule(`Hi Sam,\n\nI'd be glad to talk it through: ${TEACHER_CALENDLY_URL}\n\n-Katie`, leader, 'Katie');
  check('leader: launch-call link swapped for the 30-minute one', r.draft.includes(CALENDLY_SCHEDULING_URL) && !r.draft.includes(TEACHER_CALENDLY_URL), r.draft);
  r = applyForwardLinkRule(`Hi Sam,\n\nHappy to talk: ${CALENDLY_SCHEDULING_URL}\n\n-Katie`, leader, 'Katie');
  check('leader: already right, left alone with no note', r.note === undefined, r);
  r = applyForwardLinkRule(`Hi Sam,\n\nThanks, no worries at all.\n\n-Katie`, leader, 'Katie');
  check('leader: a reply with no link gets none forced in', !r.draft.includes('calendly') && r.note === undefined, r);
  r = applyForwardLinkRule(`Hi Jake,\n\nAndrea can book here: ${TEACHER_CALENDLY_URL}\n\n-Katie`, { ...leader, kind: 'leader_after_demo' }, 'Katie');
  check('principal after the demo: untouched', r.draft.includes(TEACHER_CALENDLY_URL) && r.note === undefined, r);

  const base: any = { lead_email: 'lead@x.org', email_account: 'katie@peerteach.email' };
  const thread: any[] = [{ body: 'cold email', isOutbound: true, timestamp: '2026-12-01', to: ['lead@x.org'] }, { body: 'hi', isOutbound: false, from: 'boss@x.org', timestamp: '2026-12-02', to: ['katie@peerteach.email'] }];
  let f = await forwardInfo(base, thread, async () => ({ kind: 'not_teacher', name: 'Sam Boss' }));
  check('leader before any demo link', f?.kind === 'leader', f);
  f = await forwardInfo({ ...base, demo_link: 'https://app.peerteach.org/ai-agents/demo?link=a' }, thread, async () => ({ kind: 'not_teacher', name: 'Sam Boss' }));
  check('leader after the teacher got a demo link', f?.kind === 'leader_after_demo', f);
  f = await forwardInfo(base, thread, async () => ({ kind: 'same_person', name: '' }));
  check('same person from another address: not a forward', f === null, f);
  f = await forwardInfo(base, thread, async () => { throw new Error('down'); });
  check('classifier down: unknown (still flagged on the card)', f?.kind === 'unknown', f);
  f = await forwardInfo(base, [thread[0], { ...thread[1], from: 'lead@x.org' }], async () => ({ kind: 'teacher', name: '' }));
  check('the lead wrote: not a forward', f === null, f);

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
})();
