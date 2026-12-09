import Anthropic from '@anthropic-ai/sdk';
import { env } from './env';

// Who a booker is, for their Close record (Soren, 2026-12-09). Claude reads what we have (the
// email thread, the Calendly answers, the Instantly lead) and searches the web, then reports
// their role and school with where each came from. Role sources, in Soren's order of trust:
//   1. their email thread / email signature
//   2. the school website's staff directory
//   3. the Instantly profile (what our lead list says)
// Anything it isn't sure of goes in toConfirm, which ends up in the Close opportunity note so
// someone can check it.

const MODEL = 'claude-opus-5-5';

export type Persona = 'Teacher' | 'Site Admin' | 'District Admin' | 'Instructional Leader';
export type RoleSource = 'email_signature' | 'school_website' | 'instantly' | 'booking_form' | 'none';

export interface BookerFacts {
  role?: string;
  roleSource: RoleSource;
  persona?: Persona;
  schoolName?: string;
  districtName?: string;
  city?: string;
  state?: string;
  ncesSchoolId?: string;
  ncesDistrictId?: string;
  toConfirm: string[];
  sources: string[];
}

export interface BookerInput {
  name: string;
  emails: string[];
  bookingAnswers: string;
  otherInvitees: string[];
  // Their messages to us, oldest first (signatures live here).
  inboundEmails: Array<{ timestamp: string; body: string }>;
  // The Instantly lead's fields, if they're a lead.
  instantly?: Record<string, any>;
}

const SOURCE_LABEL: Record<RoleSource, string> = {
  email_signature: 'their email signature',
  school_website: 'the school website',
  instantly: 'our Instantly lead list',
  booking_form: 'their Calendly answers',
  none: 'other sources online, not their signature or school website; please confirm',
};
export const roleSourceLabel = (s: RoleSource) => SOURCE_LABEL[s] ?? s;

function prompt(input: BookerInput): { system: string; user: string } {
  const system = `You research a person who booked a call with Katie at PeerTeach (peer tutoring for K-12 math classes), so their CRM record is right. Find their job title and their school.

Role: use the FIRST of these that answers it, and report which you used:
1. email_signature: their email thread / signature (given below)
2. school_website: the school's or district's own website, especially a staff directory (search for it)
3. instantly: the Instantly lead fields given below
4. booking_form: their Calendly answers (only if they plainly state a role)
If two sources disagree, use the higher one and put the disagreement in to_confirm.

School: the school where they work now. Their email domain usually points to the district; search the district website and staff directories. Find the school's 12-digit NCES school ID and 7-digit NCES district ID (the NCES / Common Core of Data school search, or a reliable site that lists them). If the lead fields already give a school and NCES IDs and nothing contradicts them, keep them.

Research only the person named. Don't look up or guess who the other people on the booking are (a guess at a colleague's identity was wrong on 2026-12-09).

Be careful: never guess silently. Anything you are not sure of (a role you could only infer, a school you picked between several, an NCES ID you couldn't confirm, someone with a different name on the website) goes in to_confirm as one short sentence a colleague can check. If you find nothing, leave the field null and say so in to_confirm.

persona is one of: "Teacher" (classroom teacher, including math interventionist or teacher on special assignment), "Instructional Leader" (coach, coordinator, specialist, curriculum lead), "Site Admin" (principal or assistant principal), "District Admin" (superintendent or district office leader), or null.

Reply with ONLY a JSON object, no other text:
{"role": string|null, "role_source": "email_signature"|"school_website"|"instantly"|"booking_form"|"none", "persona": string|null, "school_name": string|null, "district_name": string|null, "city": string|null, "state": "two-letter"|null, "nces_school_id": string|null, "nces_district_id": string|null, "to_confirm": [string], "sources": [url]}`;

  let u = `NAME: ${input.name}\nEMAILS THEY USED: ${input.emails.join(', ')}\nOTHER PEOPLE ON THE BOOKING: ${input.otherInvitees.join(', ') || 'none'}\nCALENDLY ANSWERS: ${input.bookingAnswers || '(none)'}\n\n`;
  if (input.instantly) {
    const p = input.instantly;
    const keep = ['firstName', 'lastName', 'Role', 'jobTitle', 'persona', 'Persona', 'school_name', 'companyName', 'current_school', 'district_name', 'District Name', 'state', 'State', 'nces_school_id', 'NCES School ID', 'nces_district_id', 'NCES District ID'];
    u += `INSTANTLY LEAD FIELDS:\n${keep.filter((k) => p[k]).map((k) => `${k}: ${String(p[k]).slice(0, 200)}`).join('\n') || '(none)'}\n\n`;
  } else {
    u += `INSTANTLY LEAD: none (they aren't in our outreach lists)\n\n`;
  }
  if (input.inboundEmails.length) {
    u += `THEIR EMAILS TO US (oldest first):\n`;
    for (const e of input.inboundEmails.slice(-4)) u += `[${e.timestamp}]\n${e.body.slice(0, 2500)}\n\n`;
  } else {
    u += `THEIR EMAILS TO US: none\n`;
  }
  return { system, user: u };
}

const PERSONAS: Persona[] = ['Teacher', 'Site Admin', 'District Admin', 'Instructional Leader'];
const SOURCES: RoleSource[] = ['email_signature', 'school_website', 'instantly', 'booking_form', 'none'];
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

export function parseFacts(text: string): BookerFacts {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error(`no JSON in research output: ${text.slice(0, 200)}`);
  const j = JSON.parse(m[0]);
  const digits = (v: unknown, n: number) => { const d = String(v ?? '').replace(/\D/g, ''); return d && d.length <= n ? d.padStart(n, '0') : undefined; };
  return {
    role: str(j.role),
    roleSource: SOURCES.includes(j.role_source) ? j.role_source : 'none',
    persona: PERSONAS.includes(j.persona) ? j.persona : undefined,
    schoolName: str(j.school_name),
    districtName: str(j.district_name),
    city: str(j.city),
    state: str(j.state)?.toUpperCase().slice(0, 2),
    ncesSchoolId: digits(j.nces_school_id, 12),
    ncesDistrictId: digits(j.nces_district_id, 7),
    toConfirm: Array.isArray(j.to_confirm) ? j.to_confirm.map(str).filter(Boolean).slice(0, 8) as string[] : [],
    sources: Array.isArray(j.sources) ? j.sources.map(str).filter(Boolean).slice(0, 6) as string[] : [],
  };
}

export async function researchBooker(input: BookerInput): Promise<BookerFacts> {
  const { system, user } = prompt(input);
  const client = new Anthropic({ apiKey: env('ANTHROPIC_API_KEY'), timeout: 100_000, maxRetries: 0 });
  const tools: any[] = [
    { type: 'web_search_20260209', name: 'web_search', max_uses: 6 },
    { type: 'web_fetch_20260209', name: 'web_fetch', max_uses: 4 },
  ];
  const messages: any[] = [{ role: 'user', content: user }];
  // A long search can pause the turn; continue it (a couple of times at most).
  for (let i = 0; i < 3; i++) {
    const res = await client.messages.create({ model: MODEL, max_tokens: 8000, output_config: { effort: 'low' }, system, tools, messages } as any);
    if (res.stop_reason === 'pause_turn') {
      messages.push({ role: 'assistant', content: res.content });
      continue;
    }
    if (res.stop_reason === 'refusal') throw new Error('the model declined the research');
    const text = res.content.map((b: any) => (b.type === 'text' ? b.text : '')).join('').trim();
    return parseFacts(text);
  }
  throw new Error('research did not finish');
}
