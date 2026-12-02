import Anthropic from '@anthropic-ai/sdk';
import { env } from './env';
import { AgentResult, InstantlyWebhookPayload } from './types';
import { ThreadEmail, replyRecipients, getSenderIdentity } from './agent';
import { getOrCreateDemoLink, DemoLinkError, DemoVisitor } from './demoLinks';
import { leadSchool, cleanLastName } from './teacherAgent';

// Admin threads where someone other than the lead wrote, e.g. a principal forwarded us to a
// teacher. Soren, 12/2: a principal forwarding us makes that teacher a higher-value contact, so
// they get the meeting AND a demo link made for them; anyone we're confident isn't a classroom
// teacher (vice principal, coach...) just gets the meeting. The main agent writes the reply as
// usual; a small separate call decides who the writer is, and code adds the line. (Putting the
// instruction in the main agent's context was tried first: it ignored it in a replay.)
export const FORWARD_DEMO_LINE = "If you'd like a feel for it before we meet, here's a short interactive demo we made for you:";
const MODEL = 'claude-opus-5-5';

export type WriterRole = { kind: 'teacher' | 'not_teacher' | 'same_person' | 'unknown'; name: string };

export async function classifyWriter(payload: InstantlyWebhookPayload, thread: ThreadEmail[], writer: string): Promise<WriterRole> {
  const lead = [payload.firstName, payload.lastName].filter(Boolean).join(' ');
  const transcript = thread
    .slice(-6)
    .map((e) => `[${e.isOutbound ? 'PeerTeach' : e.from}]\n${e.body.slice(0, 3000)}`)
    .join('\n\n');
  const client = new Anthropic({ apiKey: env('ANTHROPIC_API_KEY') });
  const res = await client.messages.create({
    model: MODEL,
    max_tokens: 2000,
    output_config: { effort: 'low' },
    system: `You read a school email thread and say who one person is. Answer with ONLY JSON: {"kind": "teacher" | "not_teacher" | "same_person" | "unknown", "name": "<their full name as written in the thread, else first name, else empty>"}
- "same_person": they are the original contact (${lead || payload.lead_email}, ${payload.lead_email}) writing from another address.
- "not_teacher": the thread makes it CLEAR they are not a classroom teacher: principal, assistant or vice principal, instructional coach or leader, math lead or coordinator, curriculum or district staff, superintendent, counselor, secretary or assistant.
- "teacher": the thread shows they teach a class (title, signature, "my class", "my students", introduced as a teacher).
- "unknown": anything else. Don't guess a role from a name or email address.`,
    messages: [{ role: 'user', content: `Original contact: ${lead || '(no name)'} <${payload.lead_email}>\nWho is ${writer}?\n\n${transcript}` }],
  });
  const text = res.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map((b) => b.text).join('');
  const m = text.match(/\{[\s\S]*\}/);
  const j = m ? JSON.parse(m[0]) : {};
  const kind = ['teacher', 'not_teacher', 'same_person', 'unknown'].includes(j.kind) ? j.kind : 'unknown';
  return { kind, name: String(j.name || '').trim() };
}

// Puts the line just above the sign-off ("-Katie", or Kreg's/Soren's first sign-off line).
export function insertDemoLine(draft: string, line: string, emailAccount: string): string {
  const signFirst = getSenderIdentity(emailAccount).signOff.split('\n')[0].replace(/\.$/, '').trim();
  const lines = draft.replace(/\s+$/, '').split('\n');
  let at = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim().replace(/\.$/, '') === signFirst) { at = i; break; }
  }
  if (at < 0) return `${draft.replace(/\s+$/, '')}\n\n${line}`;
  return [...lines.slice(0, at), line, '', ...lines.slice(at)].join('\n').replace(/\n{3,}/g, '\n\n');
}

export async function addForwardDemoLink(
  result: AgentResult,
  payload: InstantlyWebhookPayload,
  thread: ThreadEmail[],
  deps: { classify?: typeof classifyWriter; createLink?: (v: DemoVisitor) => Promise<{ url: string }> } = {},
): Promise<AgentResult> {
  if (!result.draft || !(result.action === 'draft' || result.action === 'escalate')) return result;
  const lead = (payload.lead_email || '').toLowerCase().trim();
  const writer = replyRecipients(thread, payload).to;
  if (!writer || writer === lead) return result;
  if (thread.some((e) => e.isOutbound && e.body.includes('/ai-agents/demo'))) return result; // already sent one
  if (result.draft.includes('/ai-agents/demo')) return result;

  let who: WriterRole;
  try {
    who = await (deps.classify ?? classifyWriter)(payload, thread, writer);
  } catch (err) {
    // Can't tell who they are: leave the reply as the agent wrote it (a meeting, no demo).
    console.warn('[forwardDemo] classify failed, no demo link added:', err instanceof Error ? err.message : String(err));
    return result;
  }
  console.log(`[forwardDemo] ${writer} wrote on ${lead}'s thread: ${who.kind}${who.name ? ` (${who.name})` : ''}`);
  if (who.kind === 'not_teacher' || who.kind === 'same_person') return result;

  try {
    const { url } = await (deps.createLink ?? getOrCreateDemoLink)({
      campaignId: payload.campaign_id,
      email: writer,
      name: cleanLastName(who.name),
      school: leadSchool(payload),
      state: String(payload.State || payload['state'] || '').trim(),
    });
    return { ...result, draft: insertDemoLine(result.draft, `${FORWARD_DEMO_LINE} [${url}](${url})`, payload.email_account) };
  } catch (err) {
    // The link failed: send the reply without it rather than hold it up; say so on the card.
    const why = err instanceof DemoLinkError ? `${err.reason}: ${err.message}` : err instanceof Error ? err.message : String(err);
    console.warn('[forwardDemo] could not make the demo link:', why);
    return { ...result, reason: `${result.reason ? result.reason + ' ' : ''}(No demo link added for ${writer}: ${why}.)` };
  }
}
