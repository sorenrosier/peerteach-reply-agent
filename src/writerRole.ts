import Anthropic from '@anthropic-ai/sdk';
import { env } from './env';
import { InstantlyWebhookPayload } from './types';
import { ThreadEmail } from './agent';

// Who wrote on a lead's thread when it isn't the lead (a forward). Used by the admin replies
// (forwardDemo.ts) and the teacher replies (teacherAgent.ts).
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

