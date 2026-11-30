import fs from 'fs';
import { buildPrompt } from '../src/checkinDraftRules';
import { NudgeKind, parseTeacher } from '../src/lapseNudgeRules';
import { CHECKIN_MODEL } from '../src/checkinModel';

// Prints the exact prompt a check-in draft would send to the model, for a person to read. No
// network: the teacher (in the nudge-candidates feed's shape) and the Close context come from a
// JSON fixture.
//   npx ts-node scripts/previewCheckinPrompt.ts [scripts/fixtures/checkinPrompt.example.json]
// Fixture: { "today": "YYYY-MM-DD", "kind": "first" | "second", "firstSentAt"?: ISO, "senderName"?: string,
//            "teacher": {...feed row...}, "context": CheckinContext (see src/checkinDraftRules.ts) }

const file = process.argv[2] || 'scripts/fixtures/checkinPrompt.example.json';
const fx = JSON.parse(fs.readFileSync(file, 'utf8'));
const teacher = parseTeacher(fx.teacher);
if (!teacher) throw new Error(`${file}: "teacher" needs at least a teacher_id`);
const kind: NudgeKind = fx.kind === 'second' ? 'second' : 'first';
const prompt = buildPrompt({
  kind, teacher, today: String(fx.today ?? new Date().toISOString().slice(0, 10)), senderName: fx.senderName || 'Katie', firstSentAt: fx.firstSentAt,
  context: { opportunities: [], notes: [], activities: [], teacherEmailed: null, othersActive: null, colleagues: [], ...(fx.contexts ?? fx.context ?? {}) },
});
console.log(`model: ${CHECKIN_MODEL} (effort low, max_tokens 4000)\n`);
console.log('===== SYSTEM =====');
console.log(prompt.system);
for (const m of prompt.messages) {
  console.log(`\n===== ${m.role.toUpperCase()} =====`);
  console.log(m.content);
}
