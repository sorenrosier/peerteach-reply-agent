import { insertDemoLine } from '../src/forwardDemo';

// Offline: the forwarded-contact demo line lands just above each sender's sign-off.
// Run: npx ts-node scripts/verifyForwardDemo.ts
let pass = 0, fail = 0;
const LINE = 'DEMO LINE';
function check(label: string, got: string, expected: string) {
  const ok = got === expected;
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${label}${ok ? '' : `\n--- got ---\n${got}\n--- expected ---\n${expected}`}`);
  ok ? pass++ : fail++;
}
check('Katie', insertDemoLine('Hi Kim,\n\nGrab a time on my Calendly.\n\n-Katie', LINE, 'katiekaplan@peerteachmath.org'),
  'Hi Kim,\n\nGrab a time on my Calendly.\n\nDEMO LINE\n\n-Katie');
check('Katie with trailing period and spaces', insertDemoLine('Hi Kim,\n\nBody.\n\n-Katie.\n  ', LINE, 'katiekaplan@peerteachmath.org'),
  'Hi Kim,\n\nBody.\n\nDEMO LINE\n\n-Katie.');
check('Kreg (two-line signature)', insertDemoLine('Hi Kim,\n\nBody.\n\nKreg\nCo-Founder, PeerTeach', LINE, 'kreg@peerteach.us'),
  'Hi Kim,\n\nBody.\n\nDEMO LINE\n\nKreg\nCo-Founder, PeerTeach');
check('Soren (three-line signature)', insertDemoLine('Hi Kim,\n\nBody.\n\nSoren Rosier, Ph.D.\nFounder & CEO, PeerTeach\nLecturer, Stanford Graduate School of Education', LINE, 'soren@peerteach.org'),
  'Hi Kim,\n\nBody.\n\nDEMO LINE\n\nSoren Rosier, Ph.D.\nFounder & CEO, PeerTeach\nLecturer, Stanford Graduate School of Education');
check('no sign-off found: appended at the end', insertDemoLine('Hi Kim,\n\nBody.', LINE, 'katiekaplan@peerteachmath.org'),
  'Hi Kim,\n\nBody.\n\nDEMO LINE');
console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
