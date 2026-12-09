// Replays forwarded replies in the teacher campaign through the real teacher agent (Claude),
// with a fake demo link and nothing sent. Run: npx tsx --env-file=.env scripts/replayTeacherForwards.ts
// Cases: Samantha Bahna (a supervisor Denise Cafiero forwarded us to, 12/8), a made-up fellow
// teacher at the same school, Bethany Mielke writing from her other address (same person), and
// Andrea Whitwell's principal joining after her demo (the normal approval flow).
import { draftTeacherReply } from '../src/teacherAgent';
import { fetchEmailThread } from '../src/instantly';
import { ThreadEmail } from '../src/agent';
import { InstantlyWebhookPayload } from '../src/types';
import { CALENDLY_SCHEDULING_URL, TEACHER_CALENDLY_URL } from '../src/env';

const TEACHER_CAMPAIGN = '5abe9984-1bc9-418f-83b7-416d6959bc18';
const ACCOUNT = 'katie@peerteach.email';
const pause = () => new Promise((r) => setTimeout(r, 4000));

function payloadFor(lead: string, first: string, last: string, school: string, state: string, reply: string, extra: Record<string, any> = {}): InstantlyWebhookPayload {
  return {
    timestamp: new Date().toISOString(), event_type: 'reply_received', workspace: '', campaign_id: TEACHER_CAMPAIGN, campaign_name: '(replay)',
    lead_email: lead, email_account: ACCOUNT, unibox_url: '', email_id: 'replay', email_subject: 'Peer tutoring', email_text: '',
    reply_text: reply, reply_html: '', reply_subject: 'Re: Peer tutoring', reply_text_snippet: reply.slice(0, 200),
    firstName: first, lastName: last, School: school, school_name: school, State: state, state, persona: 'classroom_teachers', ...extra,
  } as any;
}

async function threadUpTo(lead: string, isLast: (e: ThreadEmail) => boolean): Promise<ThreadEmail[]> {
  await pause();
  const t = (await fetchEmailThread(TEACHER_CAMPAIGN, lead)).sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  const i = t.findIndex(isLast);
  if (i < 0) throw new Error(`message not found in ${lead}'s thread`);
  // Our own reply to that message (sent seconds before its timestamp) is left out.
  return t.slice(0, i + 1).filter((e, j) => j === i || !(e.isOutbound && Date.parse(t[i].timestamp) - Date.parse(e.timestamp) < 600_000));
}

(async () => {
  const links: Array<{ for: string }> = [];
  const deps = {
    createDemoLink: async (_d: any, f?: any) => { links.push({ for: f?.writer || 'the lead' }); return `https://app.peerteach.org/ai-agents/demo?link=FAKE-${(f?.writer || 'lead').split('@')[0]}`; },
  };
  const denise = await threadUpTo('cafierod@washboro.org', (e) => (e.from || '').includes('bahnas@'));
  const samantha = denise[denise.length - 1];
  const rachelMsg = "Hi Katie,\n\nDenise forwarded me your email. I teach 4th grade math here at Washington Memorial and I'd love to see the demo!\n\nThanks,\nRachel Kim\n4th Grade Teacher";
  const rachel: ThreadEmail[] = [...denise.slice(0, -1), { body: rachelMsg, timestamp: samantha.timestamp, isOutbound: false, from: 'kimr@washboro.org', to: [ACCOUNT], cc: ['cafierod@washboro.org'] }];
  const bethany = await threadUpTo('bmielke@frrsd.org', (e) => (e.from || '').includes('bmather@'));
  const andrea = await threadUpTo('awhitwell@usd310.org', (e) => (e.from || '').includes('jhammer@') && /I think this is great/.test(e.body));

  const cases = [
    { name: 'Samantha (supervisor, forwarded)', expect: 'leader', p: payloadFor('cafierod@washboro.org', 'Denise', 'Cafiero', 'Washington Memorial Elementary School', 'NJ', samantha.body), t: denise },
    { name: 'Rachel (fellow teacher, made up)', expect: 'teacher', p: payloadFor('cafierod@washboro.org', 'Denise', 'Cafiero', 'Washington Memorial Elementary School', 'NJ', rachelMsg), t: rachel },
    { name: 'Bethany (same person, other address)', expect: 'same', p: payloadFor('bmielke@frrsd.org', 'Bethany', 'Mielke', 'Farmington River Elementary', 'MA', bethany[bethany.length - 1].body), t: bethany },
    { name: "Andrea's principal (after her demo)", expect: 'after_demo', p: payloadFor('awhitwell@usd310.org', 'Andrea', 'Whitwell', 'USD 310', 'KS', andrea[andrea.length - 1].body, { demo_link: 'https://app.peerteach.org/ai-agents/demo?link=existing' }), t: andrea },
  ];
  for (const c of cases) {
    links.length = 0;
    const r = await draftTeacherReply(c.p, c.t, 'Katie', deps);
    const d = r.draft || '';
    const has = { demo: /ai-agents\/demo/.test(d), launch: d.includes(TEACHER_CALENDLY_URL), call30: d.includes(CALENDLY_SCHEDULING_URL) };
    console.log(`\n=========== ${c.name}\naction=${r.action} to=${r.replyTo} cc=${(r.ccEmails || []).join(',')}\nlinks: demo=${has.demo} (made for ${links.map((l) => l.for).join(', ') || 'nobody'}) launch-call=${has.launch} 30-min=${has.call30}\nreason: ${r.reason || '-'}\n---\n${d}`);
  }
})().catch((e) => { console.error('ERR', e); process.exit(1); });
