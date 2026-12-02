import { replyRecipients, ThreadEmail } from '../src/agent';
import { InstantlyWebhookPayload } from '../src/types';

// Deterministic offline test for who a reply goes to (no API calls).
// Instantly addresses a reply to the sender of the email being answered, so the To is the
// latest inbound's sender; everyone else on it, plus the lead when the lead isn't the To, is cc.
// Run: npx ts-node scripts/verifyReplyRecipients.ts
let pass = 0;
let fail = 0;

function p(over: Partial<InstantlyWebhookPayload>): InstantlyWebhookPayload {
  return {
    timestamp: '', event_type: 'reply_received', workspace: '', campaign_id: '',
    campaign_name: '', lead_email: 'lead@school.edu', email_account: 'katie@peerteachclassroom.org',
    unibox_url: '', email_id: '', email_subject: '', email_text: '', reply_html: '',
    reply_subject: '', reply_text_snippet: '', reply_text: '', ...over,
  };
}

function check(label: string, got: { to: string; cc: string[] }, to: string, cc: string[]) {
  const ok = got.to === to && [...got.cc].sort().join(',') === [...cc].sort().join(',');
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${label}\n       got:      to=${got.to} cc=[${got.cc.join(', ')}]\n       expected: to=${to} cc=[${cc.join(', ')}]`);
  ok ? pass++ : fail++;
}

// Andrea Whitwell, 12/2: the principal replied to the teacher (the lead), cc'ing us. The
// reply goes To the principal; Andrea must be on cc, and the principal must not be cc'd too.
check('principal wrote last: lead goes on cc, principal is the To and not cc',
  replyRecipients([
    { body: 'demo link', timestamp: '2026-12-02T19:12:00Z', isOutbound: true, from: 'katie@peerteachclassroom.org', to: ['awhitwell@usd310.org'] },
    { body: 'approval?', timestamp: '2026-12-02T19:35:00Z', isOutbound: false, from: 'awhitwell@usd310.org', to: ['jhammer@usd310.org'], cc: ['katie@peerteachclassroom.org'] },
    { body: 'I think this is great!', timestamp: '2026-12-02T21:19:00Z', isOutbound: false, from: 'jhammer@usd310.org', to: ['awhitwell@usd310.org'], cc: ['katie@peerteachclassroom.org'] },
  ] as ThreadEmail[], p({ lead_email: 'awhitwell@usd310.org' })),
  'jhammer@usd310.org', ['awhitwell@usd310.org']);

check('plain 1:1 thread: to the lead, no cc',
  replyRecipients([
    { body: 'reply', timestamp: '2026-06-08T16:00:00Z', isOutbound: false, from: 'lead@school.edu', to: ['katie@peerteachclassroom.org'] },
  ] as ThreadEmail[], p({})),
  'lead@school.edu', []);

check('lead wrote and cc\'d a colleague: to the lead, colleague cc\'d',
  replyRecipients([
    { body: 'reply', timestamp: '2026-06-08T16:00:00Z', isOutbound: false, from: 'lead@school.edu', to: ['katie@peerteachclassroom.org'], cc: ['principal@school.edu'] },
  ] as ThreadEmail[], p({})),
  'lead@school.edu', ['principal@school.edu']);

check('lead wrote from a second address: that address is the To, lead address cc\'d',
  replyRecipients([
    { body: 'reply', timestamp: '2026-06-08T16:00:00Z', isOutbound: false, from: 'lead@district.gov', to: ['katie@peerteachclassroom.org', 'coteacher@school.edu'] },
  ] as ThreadEmail[], p({})),
  'lead@district.gov', ['coteacher@school.edu', 'lead@school.edu']);

check('mixed-case addresses are matched',
  replyRecipients([
    { body: 'reply', timestamp: '2026-06-08T16:00:00Z', isOutbound: false, from: 'Principal@School.edu', to: ['Lead@School.edu', 'KATIE@peerteachclassroom.org'] },
  ] as ThreadEmail[], p({ lead_email: 'lead@school.edu' })),
  'principal@school.edu', ['lead@school.edu']);

check('no thread fetched: falls back to the lead',
  replyRecipients([], p({})),
  'lead@school.edu', []);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
