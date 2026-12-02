// Replays one teacher's real thread through the teacher agent, offline: what would the agent
// write to their latest message today? Sends nothing, writes nothing to Instantly, creates no
// demo link (a fake one stands in). Uses the real Claude API and one Instantly read.
//
// Run with:
//   npx ts-node scripts/replayThread.ts <lead email> <campaign id> [first name] [school] [state]
//
// Anything we sent after the teacher's latest message is left out, so the agent answers that
// message afresh. Prints to the terminal only (the thread holds a real teacher's emails).

import * as dotenv from 'dotenv';
dotenv.config({ quiet: true } as any);

import { draftTeacherReply } from '../src/teacherAgent';
import { fetchEmailThread } from '../src/instantly';
import { InstantlyWebhookPayload } from '../src/types';

const [leadEmail, campaignId, first = '', school = '', state = ''] = process.argv.slice(2);
const FAKE_LINK = 'https://app.peerteach.org/ai-agents/demo?link=REPLAY-TEST-TOKEN';

(async () => {
  if (!leadEmail || !campaignId) throw new Error('usage: replayThread.ts <lead email> <campaign id> [first name] [school] [state]');
  const all = await fetchEmailThread(campaignId, leadEmail);
  let last = -1;
  all.forEach((e, i) => {
    if (!e.isOutbound) last = i;
  });
  if (last < 0) throw new Error('no message from the teacher in this thread');
  const thread = all.slice(0, last + 1);
  const reply = thread[last];
  const ours = thread.filter((e) => e.isOutbound).pop();
  const account = ours?.from || 'katie@gopeerteach.com';

  const payload: InstantlyWebhookPayload = {
    timestamp: new Date().toISOString(),
    event_type: 'reply_received',
    workspace: '',
    campaign_id: campaignId,
    campaign_name: '(replay)',
    lead_email: leadEmail,
    email_account: account,
    unibox_url: '',
    email_id: 'replay',
    email_subject: '',
    email_text: '',
    reply_text: reply.body,
    reply_html: '',
    reply_subject: '',
    reply_text_snippet: reply.body.slice(0, 200),
    firstName: first,
    lastName: '',
    School: school,
    State: state,
    Persona: 'Teacher',
  };

  const result = await draftTeacherReply(payload, thread, 'Katie', { createDemoLink: async () => FAKE_LINK });
  console.log(`thread: ${thread.length} messages, answering the one from ${reply.timestamp}`);
  console.log(`decision: ${result.action}${result.category ? ` [${result.category}]` : ''}${result.reason ? `: ${result.reason}` : ''}`);
  if (result.draft) console.log(`\n--- draft ---\n${result.draft}\n--- end ---`);
})().catch((e) => {
  console.error('replay failed:', e instanceof Error ? e.message : e);
  process.exit(1);
});
