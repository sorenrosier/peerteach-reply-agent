import axios, { AxiosInstance } from 'axios';
import { envOptional } from './env';

// Minimal Close CRM client (https://developer.close.com). Auth is HTTP basic with the API key as
// the username. Records are "created by" whoever owns the key.

let client: AxiosInstance | null = null;
function close(): AxiosInstance {
  const key = envOptional('CLOSE_API_KEY');
  if (!key) throw new Error('CLOSE_API_KEY is not set');
  if (!client) {
    client = axios.create({ baseURL: 'https://api.close.com/api/v1/', auth: { username: key, password: '' }, timeout: 15000 });
    // Close rate-limits with 429 + a retry hint; wait it out once or twice.
    client.interceptors.response.use(undefined, async (err) => {
      const cfg = err.config || {};
      if (err.response?.status === 429 && (cfg.__tries = (cfg.__tries || 0) + 1) <= 2) {
        const wait = Number(err.response.headers?.['retry-after'] || err.response.data?.error?.rate_reset || 2);
        await new Promise((r) => setTimeout(r, Math.min(wait, 10) * 1000));
        return client!.request(cfg);
      }
      throw err;
    });
  }
  return client;
}

export function closeErrorText(err: unknown): string {
  const e = err as any;
  const body = e?.response?.data ? JSON.stringify(e.response.data).slice(0, 300) : '';
  return `${e?.response?.status ?? ''} ${e?.message ?? String(err)} ${body}`.trim();
}

// Custom field IDs by name, per object type (looked up once per run, so renamed or newly added
// fields keep working).
type FieldKind = 'lead' | 'contact' | 'opportunity';
const fieldCache = new Map<FieldKind, Map<string, string>>();
export async function customFieldIds(kind: FieldKind): Promise<Map<string, string>> {
  const hit = fieldCache.get(kind);
  if (hit) return hit;
  const res = await close().get(`custom_field/${kind}/`, { params: { _limit: 200 } });
  const map = new Map<string, string>((res.data.data ?? []).map((f: any) => [String(f.name).toLowerCase(), f.id]));
  fieldCache.set(kind, map);
  return map;
}

// A text lead custom field's ID, creating the field if it doesn't exist yet.
export async function ensureLeadTextField(name: string): Promise<string> {
  const map = await customFieldIds('lead');
  const existing = map.get(name.toLowerCase());
  if (existing) return existing;
  const res = await close().post('custom_field/lead/', { name, type: 'text' });
  map.set(name.toLowerCase(), res.data.id);
  return res.data.id;
}

export interface CloseLead {
  id: string;
  name: string;
  contacts: Array<{ id: string; name?: string; emails?: Array<{ email: string }> }>;
  opportunities: Array<{ id: string; status_type: string }>;
  custom: Record<string, any>; // custom field id -> value
}

function toLead(d: any): CloseLead {
  const custom: Record<string, any> = {};
  for (const [k, v] of Object.entries(d)) if (k.startsWith('custom.')) custom[k.slice(7)] = v;
  return { id: d.id, name: d.name, contacts: d.contacts ?? [], opportunities: d.opportunities ?? [], custom };
}

// Leads matching a Close search query (the lead search syntax), full records.
async function searchLeads(query: string): Promise<CloseLead[]> {
  const res = await close().get('lead/', { params: { query, _limit: 25 } });
  return (res.data.data ?? []).map(toLead);
}

// The lead that has a contact with exactly this email, if any.
export async function findLeadByContactEmail(email: string): Promise<{ lead: CloseLead; contactId: string } | null> {
  const want = email.toLowerCase();
  for (const lead of await searchLeads(`email:"${email}"`)) {
    const c = lead.contacts.find((x) => (x.emails ?? []).some((e) => e.email.toLowerCase() === want));
    if (c) return { lead, contactId: c.id };
  }
  return null;
}

// The lead whose custom field (by name) equals any of the given values. Used for School NCES,
// which older records stored without leading zeros (so both forms are passed in).
export async function findLeadByCustomField(fieldName: string, values: string[]): Promise<CloseLead | null> {
  const ids = await customFieldIds('lead');
  const fieldId = ids.get(fieldName.toLowerCase());
  if (!fieldId) return null;
  for (const v of [...new Set(values.filter(Boolean))]) {
    for (const lead of await searchLeads(`"custom.${fieldName}":"${v}"`)) {
      if (values.includes(String(lead.custom[fieldId] ?? ''))) return lead;
    }
  }
  return null;
}

// A lead as the paginated listing returns it: only what was asked for. `name` is the lead's own
// name (blank on unnamed leads); `displayName` is what Close shows, which falls back to a contact.
export interface CloseLeadRow {
  id: string;
  name: string;
  displayName: string;
  dateCreated: string;
  statusLabel?: string;
  custom: Record<string, any>; // custom field id -> value
}

// Every lead matching a Close search query, page by page, carrying only the listed custom
// fields. For jobs that match many leads in memory instead of running one search per record.
// Throws rather than return a partial list, so a caller never mistakes a cut-off for "no lead".
export async function listLeads(query: string, customFieldIdList: string[]): Promise<CloseLeadRow[]> {
  const _fields = ['id', 'name', 'display_name', 'date_created', 'status_label', ...customFieldIdList.map((id) => `custom.${id}`)].join(',');
  const out: CloseLeadRow[] = [];
  for (let page = 0; page < 300; page++) {
    const res = await close().get('lead/', { params: { query, _fields, _limit: 100, _skip: out.length } });
    const rows: any[] = res.data.data ?? [];
    for (const d of rows) out.push({ id: d.id, name: d.name ?? '', displayName: d.display_name ?? '', dateCreated: d.date_created ?? '', statusLabel: d.status_label ?? '', custom: toLead(d).custom });
    if (!res.data.has_more || !rows.length) return out;
  }
  throw new Error(`listLeads: more than ${out.length} leads match ${query}`);
}

export async function createLead(body: Record<string, any>): Promise<CloseLead> {
  const res = await close().post('lead/', body);
  return toLead(res.data);
}

export async function updateLead(leadId: string, body: Record<string, any>): Promise<void> {
  await close().put(`lead/${leadId}/`, body);
}

export async function createContact(body: Record<string, any>): Promise<string> {
  const res = await close().post('contact/', body);
  return res.data.id;
}

export async function createOpportunity(body: Record<string, any>): Promise<string> {
  const res = await close().post('opportunity/', body);
  return res.data.id;
}

// ---- for the check-in emails (src/lapseNudges.ts) and the health digest (src/usageHealth.ts) ----

// An active opportunity cut down to its lead, stage and last change.
export interface ActiveOpportunity { leadId: string; statusLabel: string; dateUpdated: string }

// Every active opportunity, in one paginated listing.
export async function listActiveOpportunities(): Promise<ActiveOpportunity[]> {
  const out: ActiveOpportunity[] = [];
  let seen = 0;
  for (let page = 0; page < 300; page++) {
    const res = await close().get('opportunity/', { params: { status_type: 'active', _fields: 'lead_id,status_label,date_updated', _limit: 100, _skip: seen } });
    const rows: any[] = res.data.data ?? [];
    seen += rows.length;
    for (const o of rows) if (o?.lead_id) out.push({ leadId: String(o.lead_id), statusLabel: String(o.status_label ?? ''), dateUpdated: String(o.date_updated ?? '') });
    if (!res.data.has_more || !rows.length) return out;
  }
  throw new Error(`listActiveOpportunities: more than ${seen} active opportunities`);
}

// The lead IDs that have at least one active opportunity.
export async function listActiveOpportunityLeadIds(): Promise<Set<string>> {
  return new Set((await listActiveOpportunities()).map((o) => o.leadId));
}

// An email activity on a lead, cut down to who and when. Addresses are lower-cased and bare.
export interface CloseEmailRow { direction: 'incoming' | 'outgoing'; date: string; from: string; to: string[] }

// Every address in a Close field, whatever its shape ("Name <a@b.org>", a list, an envelope).
export function addressesIn(v: unknown): string[] {
  return JSON.stringify(v ?? '').toLowerCase().match(/[a-z0-9._%+'-]+@[a-z0-9.-]+\.[a-z]{2,}/g) ?? [];
}

// Every email on a lead (sent, received, drafts) created after `sinceIso`.
export async function listLeadEmailsSince(leadId: string, sinceIso: string): Promise<CloseEmailRow[]> {
  const out: CloseEmailRow[] = [];
  for (let page = 0; page < 20; page++) {
    const res = await close().get('activity/email/', { params: { lead_id: leadId, date_created__gt: sinceIso, _fields: 'direction,to,cc,bcc,sender,envelope,date_created', _limit: 100, _skip: out.length } });
    const rows: any[] = res.data.data ?? [];
    for (const e of rows) {
      const from = addressesIn(e.sender)[0] ?? addressesIn(e.envelope?.from)[0] ?? '';
      out.push({ direction: e.direction === 'incoming' ? 'incoming' : 'outgoing', date: String(e.date_created ?? ''), from, to: [...addressesIn(e.to), ...addressesIn(e.cc), ...addressesIn(e.bcc)] });
    }
    if (!res.data.has_more || !rows.length) return out;
  }
  throw new Error(`listLeadEmailsSince: more than ${out.length} emails on ${leadId}`);
}

// ---- context for drafting check-ins (src/checkinDraftRules.ts) ----
// These return what fits in a few pages rather than throw: they feed a draft a person reads, not
// a rule. Close lists activities newest first, so a cut-off loses the oldest.

// Every opportunity (any status) on these leads, newest change first.
export interface CloseOpportunityRow { leadId: string; statusLabel: string; statusType: string; note: string; dateUpdated: string }
export async function listLeadOpportunities(leadIds: string[]): Promise<CloseOpportunityRow[]> {
  const out: CloseOpportunityRow[] = [];
  for (const leadId of [...new Set(leadIds.filter(Boolean))]) {
    let seen = 0;
    for (let page = 0; page < 5; page++) {
      const res = await close().get('opportunity/', { params: { lead_id: leadId, _fields: 'lead_id,status_label,status_type,note,date_updated', _limit: 100, _skip: seen } });
      const rows: any[] = res.data.data ?? [];
      seen += rows.length;
      for (const o of rows) out.push({ leadId: String(o.lead_id ?? leadId), statusLabel: String(o.status_label ?? ''), statusType: String(o.status_type ?? ''), note: String(o.note ?? ''), dateUpdated: String(o.date_updated ?? '') });
      if (!res.data.has_more || !rows.length) break;
    }
  }
  return out.sort((a, b) => b.dateUpdated.localeCompare(a.dateUpdated));
}

// Notes on a lead created after `sinceIso`, newest first (up to 300).
export interface CloseNoteRow { leadId: string; date: string; text: string }
export async function listLeadNotesSince(leadId: string, sinceIso: string): Promise<CloseNoteRow[]> {
  const out: CloseNoteRow[] = [];
  for (let page = 0; page < 3; page++) {
    const res = await close().get('activity/note/', { params: { lead_id: leadId, date_created__gt: sinceIso, _fields: 'lead_id,note,date_created', _limit: 100, _skip: out.length } });
    const rows: any[] = res.data.data ?? [];
    for (const n of rows) out.push({ leadId, date: String(n.date_created ?? ''), text: String(n.note ?? '') });
    if (!res.data.has_more || !rows.length) break;
  }
  return out.sort((a, b) => b.date.localeCompare(a.date));
}

const stripHtml = (s: string) => s.replace(/<br\s*\/?>|<\/p>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');

// Emails (with subject and the start of the text) and meetings on a lead after `sinceIso`, newest
// first (up to 200 emails and 100 meetings). NOT yet checked against real Close for meetings: the
// field names follow the public API docs (title, starts_at, note / user_note_html).
export interface CloseActivityRow { leadId: string; kind: 'email' | 'meeting'; date: string; subject: string; direction: string; from: string; to: string[]; text: string }
export async function listLeadActivitiesSince(leadId: string, sinceIso: string): Promise<CloseActivityRow[]> {
  const out: CloseActivityRow[] = [];
  let seen = 0;
  for (let page = 0; page < 2; page++) {
    const res = await close().get('activity/email/', { params: { lead_id: leadId, date_created__gt: sinceIso, _fields: 'direction,to,cc,sender,envelope,date_created,subject,body_text', _limit: 100, _skip: seen } });
    const rows: any[] = res.data.data ?? [];
    seen += rows.length;
    for (const e of rows) {
      out.push({ leadId, kind: 'email', date: String(e.date_created ?? ''), subject: String(e.subject ?? ''), direction: e.direction === 'incoming' ? 'incoming' : 'outgoing',
        from: addressesIn(e.sender)[0] ?? addressesIn(e.envelope?.from)[0] ?? '', to: [...addressesIn(e.to), ...addressesIn(e.cc)], text: String(e.body_text ?? '').slice(0, 2000) });
    }
    if (!res.data.has_more || !rows.length) break;
  }
  // Meetings by when they happen, not when they were booked, so one booked weeks ago for next month
  // (a check-in call on the calendar) is included. Newest first, so the future ones come first.
  const res = await close().get('activity/meeting/', { params: { lead_id: leadId, _limit: 100 } });
  for (const m of (res.data.data ?? []) as any[]) {
    const when = String(m.starts_at ?? m.date_created ?? '');
    if (!when || Date.parse(when) <= Date.parse(sinceIso)) continue;
    const note = String(m.note ?? '') || stripHtml(String(m.user_note_html ?? ''));
    out.push({ leadId, kind: 'meeting', date: when, subject: String(m.title ?? ''), direction: '', from: '', to: addressesIn(m.attendees), text: note.slice(0, 2000) });
  }
  return out.sort((a, b) => b.date.localeCompare(a.date));
}

// Custom activities on a lead after `sinceIso`, newest first (up to 100): in practice the Fathom
// call summaries, where most of what Katie learns on calls is written down (2026-12-10). Close
// returns their fields as "custom.cf_..."; every text value of some length is kept.
export interface CloseCallSummaryRow { leadId: string; date: string; title: string; text: string }
export async function listLeadCallSummariesSince(leadId: string, sinceIso: string): Promise<CloseCallSummaryRow[]> {
  const res = await close().get('activity/custom/', { params: { lead_id: leadId, date_created__gt: sinceIso, _limit: 100 } });
  const out: CloseCallSummaryRow[] = [];
  for (const a of (res.data.data ?? []) as any[]) {
    const texts = Object.entries(a ?? {}).filter(([k, v]) => k.startsWith('custom.') && typeof v === 'string' && v.trim().length >= 40).map(([, v]) => String(v).trim());
    if (!texts.length) continue;
    out.push({ leadId, date: String(a.activity_at ?? a.date_created ?? ''), title: String(a.custom_activity_type_name ?? a._type ?? 'call summary'), text: texts.join('\n\n').slice(0, 6000) });
  }
  return out.sort((a, b) => b.date.localeCompare(a.date));
}

// Open (not completed) tasks on a lead: "follow up in the new year" means someone is on it.
export interface CloseTaskRow { leadId: string; date: string; text: string }
export async function listLeadOpenTasks(leadId: string): Promise<CloseTaskRow[]> {
  const res = await close().get('task/', { params: { lead_id: leadId, is_complete: false, _fields: 'lead_id,text,date,due_date,date_created', _limit: 100 } });
  return ((res.data.data ?? []) as any[]).map((t) => ({ leadId, date: String(t.date ?? t.due_date ?? t.date_created ?? ''), text: String(t.text ?? '') }));
}

// The contacts on a lead with their titles and addresses, so a check-in uses the name a teacher
// goes by in Close ("Mike", not "Glen") and skips coaches and administrators.
export interface CloseContactRow { leadId: string; name: string; title: string; emails: string[] }
export async function listLeadContacts(leadId: string): Promise<CloseContactRow[]> {
  const res = await close().get('contact/', { params: { lead_id: leadId, _fields: 'lead_id,name,title,emails', _limit: 200 } });
  return ((res.data.data ?? []) as any[]).map((c) => ({ leadId, name: String(c.name ?? '').trim(), title: String(c.title ?? '').trim(), emails: addressesIn(c.emails) }));
}

// The Close user with this email (the user list is read once per invocation), or null.
export interface CloseUser { id: string; email: string; name: string }
let userCache: CloseUser[] | null = null;
export async function findUserByEmail(email: string): Promise<CloseUser | null> {
  if (!userCache) {
    const res = await close().get('user/', { params: { _limit: 100 } });
    userCache = ((res.data.data ?? []) as any[]).map((u) => ({ id: String(u.id), email: String(u.email ?? '').toLowerCase(), name: [u.first_name, u.last_name].filter(Boolean).join(' ') }));
  }
  return userCache.find((u) => u.email === email.trim().toLowerCase()) ?? null;
}

// Creates an email on a lead from a user's connected mailbox. status 'draft' leaves it in that
// user's drafts; 'outbox' hands it to Close to send. NOT yet checked against real Close: the
// field names follow the public API docs (POST /activity/email/). Returns the activity's ID.
export async function createLeadEmail(p: { leadId: string; to: string; subject: string; bodyText: string; status: 'draft' | 'outbox'; user: CloseUser }): Promise<string> {
  const res = await close().post('activity/email/', {
    lead_id: p.leadId,
    user_id: p.user.id,
    sender: p.user.name ? `${p.user.name} <${p.user.email}>` : p.user.email,
    to: [p.to],
    subject: p.subject,
    body_text: p.bodyText,
    status: p.status,
  });
  if (!res.data?.id) throw new Error(`Close returned no email activity: ${JSON.stringify(res.data ?? null).slice(0, 200)}`);
  return String(res.data.id);
}

export function closeLeadUrl(leadId: string): string {
  return `https://app.close.com/lead/${leadId}/`;
}

// ---- for the pre-call briefs (src/precallBriefs.ts) ----

// A lead's opportunities with what's needed to update one's note.
export interface BriefOpportunity { id: string; statusType: string; note: string; contactId: string; dateUpdated: string }
export async function listOpportunitiesForBrief(leadId: string): Promise<BriefOpportunity[]> {
  const res = await close().get('opportunity/', { params: { lead_id: leadId, _fields: 'id,status_type,note,contact_id,date_updated', _limit: 100 } });
  return ((res.data.data ?? []) as any[]).map((o) => ({
    id: String(o.id), statusType: String(o.status_type ?? ''), note: String(o.note ?? ''), contactId: String(o.contact_id ?? ''), dateUpdated: String(o.date_updated ?? ''),
  }));
}

export async function updateOpportunityNote(opportunityId: string, note: string): Promise<void> {
  await close().put(`opportunity/${opportunityId}/`, { note });
}

export async function createLeadNote(leadId: string, note: string): Promise<void> {
  await close().post('activity/note/', { lead_id: leadId, note });
}
