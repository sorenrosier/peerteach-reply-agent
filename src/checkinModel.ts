import Anthropic from '@anthropic-ai/sdk';
import { env } from './env';
import { CheckinPrompt } from './checkinDraftRules';

// The one model call behind a check-in draft (src/checkinDraftRules.ts decides what to do with
// the answer). Same model as the teacher reply agent (src/teacherAgent.ts). Claude Opus 5.5 takes
// no temperature (the API rejects it), so the answer is kept steady with low effort, a strict JSON
// contract and the checks in code instead.
export const CHECKIN_MODEL = 'claude-opus-5-5';

// Throws on an API error or a refusal; the caller falls back to the template.
export async function callCheckinModel(prompt: CheckinPrompt): Promise<string> {
  // Short timeout and no SDK retry: the job has a time budget (src/lapseNudges.ts) and a marked
  // template draft to fall back on.
  const client = new Anthropic({ apiKey: env('ANTHROPIC_API_KEY'), timeout: 20_000, maxRetries: 0 });
  const res = await client.messages.create({
    model: CHECKIN_MODEL,
    max_tokens: 4000,
    output_config: { effort: 'low' },
    system: prompt.system,
    messages: prompt.messages,
  });
  if (res.stop_reason === 'refusal') throw new Error('the model declined to draft this check-in');
  if (res.stop_reason === 'max_tokens') throw new Error('the model ran out of room before finishing');
  return res.content.map((b) => (b.type === 'text' ? b.text : '')).join('').trim();
}
