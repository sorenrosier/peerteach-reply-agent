import axios from 'axios';
import { getAccessToken } from './googleCalendar';
import { fetchEmailThread, getCampaignName } from './instantly';
import { bookerGuest, bookerNameFromTitle, bookingFormText, findLeadForGuest, Guest, isCalendlyBooking, isLaunchCall, LeadMatch } from './bookings';
import { BookerFacts, Persona, researchBooker, roleSourceLabel } from './bookerResearch';
import { envOptional, SOREN_EMAIL } from './env';
import { postInfoNote } from './slack';
import { findSchoolInDistrict, getSchoolStats, padNces, PRICE_PER_STUDENT, SchoolStats } from './schoolData';
import {
  CloseLead,
  closeErrorText,
  closeLeadUrl,
  createContact,
  createLead,
  createOpportunity,
  customFieldIds,
  ensureLeadTextField,
  findLeadByContactEmail,
  findLeadByCustomField,
  updateLead,
} from './closeCrm';

// Puts everyone who books a call into Close, the way King used to by hand: the school as a
// lead (with NCES IDs, address and public stats), the person as a contact, and an opportunity
// at "Demo Scheduled". Replaces King's spreadsheet process (Soren, 2026-11-12).
//
// Runs on a schedule over Katie's and Soren's calendars (bookings from Calendly and from the
// reply agent both land there). Each calendar event is processed once: it's tagged
// close_sync=done via extendedProperties, the same pattern as calendlySync.ts. Only attendees
// who are Instantly leads are synced (that's where the school data comes from); other guests on
// the same booking are added as extra contacts on that school's lead.
//
// Duplicates: before creating anything it looks for the person's email in Close, then for the
// school by School NCES, in both the 12-digit form and the leading-zero-stripped form older
// records used. An existing school gets the new contact and an opportunity (if it has no active
// one); empty fields are filled in, existing values are never overwritten.
//
// CLOSE_SYNC_MODE=live writes to Close. Anything else (the default) is a dry run: it reads Close
// and the public data, logs what it would do, and writes nothing and tags nothing.

const LEAD_STATUS_POTENTIAL = 'stat_kkTYEatbgiYoFWQmVetjI0U6poNyLqvV9XKjRkShVo3';
const OPP_STATUS_DEMO_SCHEDULED = 'stat_QY3C0jsXiiJhg0XhUitqLw769EGgdIqQZzceIWoecij';
// A teacher who booked the 40-minute launch call has done the Remy demo (Soren, 2026-12-09).
const OPP_STATUS_REMY_DEMO_COMPLETED = 'stat_3Bf9PJaonWkoCVRKyjT8OeSs5al27A8IXSpjxRbX0Tu';
// Check-ins and debriefs with existing customers aren't new prospects.
const SKIP_TITLE = /check-?in|refresher|debrief/i;
// Tag on processed events. 'done' was the first version's tag: Calendly bookings it tagged get
// one more pass, so bookers it skipped (not Instantly leads) are picked up.
const TAG_DONE = 'v2';
const OPP_CONFIDENCE = 50;
const OPP_CLOSE_DAYS = 61; // King's convention: expected close about two months out
const INSTANTLY_WORKSPACE = 'c123c474-887d-4bdb-92d2-bc28fcb0ab43';
const OWN_DOMAINS = /@(peerteach\.org|[a-z0-9-]*peerteach[a-z0-9-]*\.[a-z.]+)$/i;
const FREE_MAIL = /@(gmail|yahoo|hotmail|outlook|icloud|aol|live|msn|me|comcast|protonmail)\./i;
// Time budget: stop starting new bookings after this, so the run finishes inside its limit.
const RUN_BUDGET_MS = 120_000; // a booking can then take ~150s more (research + public data) inside the 300s limit
// Meetings this far back still get synced (widened from 3 to 8 days at go-live, 2026-11-19, so
// the past week's bookings are caught; already-synced events are tagged and skipped).
const LOOKBACK_DAYS = 8;

export const isLive = () => envOptional('CLOSE_SYNC_MODE') === 'live';


export function personaFor(personaField: string, campaignName: string): Persona | undefined {
  const p = `${personaField}`.toLowerCase();
  if (p.includes('teacher')) return 'Teacher';
  if (/district|superintendent/.test(p)) return 'District Admin';
  if (/coach|coordinator|specialist|instructional|curriculum/.test(p)) return 'Instructional Leader';
  if (/principal|admin|site/.test(p)) return 'Site Admin';
  const c = campaignName.toLowerCase();
  if (c.includes('teacher')) return 'Teacher';
  if (c.includes('district')) return 'District Admin';
  if (c.includes('site admin') || c.includes('principal')) return 'Site Admin';
  return undefined;
}

const TITLE_FOR: Record<Persona, string> = {
  Teacher: 'Teacher',
  'Site Admin': 'Principal',
  'District Admin': 'District Administrator',
  'Instructional Leader': 'Instructional Leader',
};

// The school year a booking belongs to, as Close's choice values spell it ("26-27").
export function schoolYear(d = new Date()): string {
  const y = d.getUTCFullYear() % 100;
  const start = d.getUTCMonth() >= 6 ? y : y - 1; // July starts a new school year
  return `${String(start).padStart(2, '0')}-${String(start + 1).padStart(2, '0')}`;
}

function websiteFor(email: string): string | undefined {
  const domain = email.split('@')[1];
  return domain && !FREE_MAIL.test(email) ? `https://www.${domain}` : undefined;
}

export interface CloseSyncOutcome {
  email: string;
  action: 'created_lead' | 'added_to_existing_lead' | 'opportunity_added' | 'already_in_close' | 'would_create_lead' | 'would_add_to_existing_lead' | 'would_add_opportunity' | 'deferred' | 'error';
  leadId?: string;
  detail?: string;
}

export interface CloseSyncResult {
  mode: 'live' | 'dry';
  events: number;
  processed: number;
  deferred: number;
  outcomes: CloseSyncOutcome[];
}

export interface Booking {
  calendarEmail?: string;
  eventId: string;
  start: string;
  summary: string;
  description: string;
  isCalendly: boolean;
  launchCall: boolean;
  bookerName?: string;
  guests: Guest[];
}

async function listBookings(calendarEmail?: string): Promise<{ token: string; items: any[] }> {
  const token = await getAccessToken(calendarEmail);
  const res = await axios.get('https://www.googleapis.com/calendar/v3/calendars/primary/events', {
    headers: { Authorization: `Bearer ${token}` },
    params: { timeMin: new Date(Date.now() - LOOKBACK_DAYS * 86400000).toISOString(), timeMax: new Date(Date.now() + 60 * 86400000).toISOString(), singleEvents: true, maxResults: 250 },
    timeout: 15000,
  });
  return { token, items: res.data.items ?? [] };
}

async function tagEvent(token: string, eventId: string, value: string): Promise<void> {
  await axios.patch(
    `https://www.googleapis.com/calendar/v3/calendars/primary/events/${eventId}`,
    { extendedProperties: { private: { close_sync: value } } },
    { headers: { Authorization: `Bearer ${token}` }, timeout: 10000 },
  );
}

export async function runCloseSync(opts: { maxBookings?: number; skipFirst?: number } = {}): Promise<CloseSyncResult> {
  const live = isLive();
  const t0 = Date.now();
  const result: CloseSyncResult = { mode: live ? 'live' : 'dry', events: 0, processed: 0, deferred: 0, outcomes: [] };
  // A dry run tags nothing, so it would re-read the same first bookings every run. Instead each
  // run in the hour takes a different slice of 12 (by quarter hour), covering ~48 bookings an
  // hour without eating the Instantly rate limit the live agent shares (20 requests/minute).
  const maxBookings = opts.maxBookings ?? (live ? 3 : 12);
  const skipFirst = live ? 0 : opts.skipFirst ?? Math.floor(new Date().getUTCMinutes() / 15) * 12;
  let seen = 0;

  for (const calendarEmail of [undefined, SOREN_EMAIL]) {
    let token: string, items: any[];
    try {
      ({ token, items } = await listBookings(calendarEmail));
    } catch (err) {
      console.warn(`[closeSync] couldn't read ${calendarEmail || 'Katie'}'s calendar:`, closeErrorText(err));
      continue;
    }
    for (const item of items) {
      if (item.status === 'cancelled') continue;
      const priv = item.extendedProperties?.private ?? {};
      if (priv.peerteach_hold || priv.close_sync === TAG_DONE) continue;
      const booking = toBooking(item, calendarEmail);
      if (!booking) continue;
      if (priv.close_sync && !booking.isCalendly) continue;
      result.events++;
      if (seen++ < skipFirst) continue;
      if (result.processed >= maxBookings || Date.now() - t0 > RUN_BUDGET_MS) { result.deferred++; continue; }

      result.processed++;
      const outcomes = await syncBooking(booking);
      result.outcomes.push(...outcomes);
      // Errors and deferrals (public data didn't load) leave the event untagged for the next run.
      const failed = outcomes.some((o) => o.action === 'error' || o.action === 'deferred');
      if (live && !failed) {
        try { await tagEvent(token, item.id, TAG_DONE); } catch (err) { console.warn('[closeSync] tag failed:', closeErrorText(err)); }
      }
    }
  }
  console.log(`[closeSync] ${JSON.stringify({ mode: result.mode, events: result.events, processed: result.processed, deferred: result.deferred })}`);
  for (const o of result.outcomes) console.log(`[closeSync] ${o.action} ${o.email}${o.leadId ? ' ' + o.leadId : ''}${o.detail ? ' :: ' + o.detail : ''}`);
  return result;
}

// One booking. Each guest is matched to an Instantly lead (by email, then by name) and synced.
// A Calendly booking whose booker isn't a lead at all is still synced from research (Soren,
// 2026-12-09: everyone who books with Katie through Calendly goes in Close). Other guests ride
// along as extra contacts on the first synced lead.
export function toBooking(item: any, calendarEmail?: string): Booking | null {
  const guests = ((item.attendees ?? []) as any[])
    .filter((a) => a?.email && !a.self && !a.organizer && !OWN_DOMAINS.test(a.email))
    .map((a) => ({ email: String(a.email).toLowerCase().trim(), name: a.displayName || undefined }));
  if (!guests.length) return null;
  const summary = String(item.summary ?? '');
  const description = String(item.description ?? '');
  return {
    calendarEmail,
    eventId: item.id,
    start: item.start?.dateTime || item.start?.date || '',
    summary,
    description,
    isCalendly: isCalendlyBooking(description),
    launchCall: isLaunchCall(summary, description),
    bookerName: bookerNameFromTitle(summary),
    guests,
  };
}

export async function syncBooking(b: Booking): Promise<CloseSyncOutcome[]> {
  const outcomes: CloseSyncOutcome[] = [];
  const matched: Array<{ guest: Guest; match: LeadMatch }> = [];
  const others: Guest[] = [];
  const bookerEmail = bookerGuest(b)?.email;
  for (const g of b.guests) {
    try {
      // Pace Instantly lookups: the API's 20 requests/minute is shared with the live reply agent.
      const name = g.name || (g.email === bookerEmail ? b.bookerName : undefined);
      const match = await findLeadForGuest(g.email, name, () => new Promise((r) => setTimeout(r, 3000)));
      if (match) matched.push({ guest: { ...g, name }, match }); else { others.push(g); console.log(`[closeSync] not an Instantly lead: ${g.email}`); }
    } catch (err) {
      outcomes.push({ email: g.email, action: 'error', detail: `Instantly lookup: ${closeErrorText(err)}` });
    }
  }
  let firstLeadId: string | undefined;
  for (const { guest, match } of matched) {
    try {
      const o = await syncPerson(guest, b, match);
      outcomes.push(o);
      firstLeadId = firstLeadId || o.leadId;
    } catch (err) {
      outcomes.push({ email: guest.email, action: 'error', detail: closeErrorText(err) });
    }
  }
  // Nobody on a Calendly booking is a lead: sync the booker from research. (Not when a lookup
  // failed: the booker may be a lead we couldn't see; the event is retried next run.)
  const unknownBooker = !matched.length && b.isCalendly && !SKIP_TITLE.test(b.summary) && !outcomes.some((o) => o.action === 'error')
    ? others.find((g) => g.email === bookerEmail)
    : undefined;
  if (unknownBooker) {
    try {
      const o = await syncPerson({ ...unknownBooker, name: unknownBooker.name || b.bookerName }, b, null);
      outcomes.push(o);
      firstLeadId = o.leadId;
    } catch (err) {
      outcomes.push({ email: unknownBooker.email, action: 'error', detail: closeErrorText(err) });
    }
  }
  // Colleagues on the invite who aren't leads: extra contacts on the same school.
  if (firstLeadId) {
    for (const g of others) {
      if (g.email === unknownBooker?.email) continue;
      try {
        const existing = await findLeadByContactEmail(g.email);
        if (existing) continue;
        if (isLive()) await createContact({ lead_id: firstLeadId, name: g.name || g.email.split('@')[0], emails: [{ type: 'office', email: g.email }] });
        console.log(`[closeSync] ${isLive() ? 'added' : 'would add'} guest ${g.email} to ${firstLeadId}`);
      } catch (err) {
        outcomes.push({ email: g.email, action: 'error', detail: `guest contact: ${closeErrorText(err)}` });
      }
    }
  }
  return outcomes;
}

// Public data sometimes fails to load (the API times out). Rather than create a record without
// its numbers, wait for a later run unless the meeting is about to start.
const DEFER_IF_MEETING_MORE_THAN_MS = 2 * 3600_000;
function shouldDefer(stats: SchoolStats, schoolNces: string, meetingStart: string): boolean {
  const key = schoolNces ? ['school directory', 'school grades 3-9'] : ['district grades 3-9'];
  const gap = stats.missing.some((m) => key.includes(m));
  const startMs = Date.parse(meetingStart);
  return gap && Number.isFinite(startMs) && startMs - Date.now() > DEFER_IF_MEETING_MORE_THAN_MS;
}

// Loose name match for a school found by research against the public directory's name.
export function sameSchoolName(a: string, b: string): boolean {
  const words = (x: string) => new Set(x.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !/^(school|schools|elementary|elem|middle|high|junior|senior|the|academy|center|district)$/.test(w)));
  const A = words(a), B = words(b);
  if (!A.size || !B.size) return false;
  return [...A].some((w) => B.has(w));
}

async function syncPerson(guest: Guest, booking: Booking, match: LeadMatch | null): Promise<CloseSyncOutcome> {
  const live = isLive();
  const lead = match?.lead ?? null;
  const p: Record<string, any> = lead?.payload ?? {};
  const emails = [...new Set([guest.email, lead?.email].filter((e): e is string => !!e))];
  const toConfirm: string[] = [];
  if (match?.matchedBy === 'name') toConfirm.push(`Booked as ${guest.email}; matched by name to our lead ${lead?.email}. Confirm it's the same person.`);

  // 1. The person is already in Close (under any of their addresses): leave their lead alone,
  // whatever its opportunities say. A closed one may be a decision Katie made (Do Not Contact,
  // nurture), and the booking may not be a demo at all (a study debrief, a check-in). Found
  // 2026-11-19: ROE #12 and South Range would otherwise have been given a fresh opportunity.
  for (const e of emails) {
    const byEmail = await findLeadByContactEmail(e);
    if (byEmail) {
      const active = byEmail.lead.opportunities.some((o) => o.status_type === 'active');
      return { email: guest.email, action: 'already_in_close', leadId: byEmail.lead.id, ...(active ? {} : { detail: 'no active opportunity; left as is' }) };
    }
  }

  const campaignName = (lead?.campaignId && (await getCampaignName(lead.campaignId))) || '';
  const instantlyPersona = lead ? personaFor(String(p.persona ?? p.Persona ?? ''), campaignName) : undefined;
  // The name they go by (set by the teacher agent when they sign differently), then the lead's.
  const preferred = String(p.demo_name || '').trim();
  const name = preferred || [lead?.firstName, lead?.lastName].filter(Boolean).join(' ').trim() || guest.name || guest.email;

  // 2. Who they are: role (signature, then school website, then Instantly) and, for someone
  // who isn't a lead, their school. A failed lookup doesn't block the record.
  let facts: BookerFacts | null = null;
  try {
    const thread = lead ? await fetchEmailThread(lead.campaignId, lead.email || guest.email) : [];
    facts = await researchBooker({
      name,
      emails,
      bookingAnswers: bookingFormText(booking.description),
      otherInvitees: booking.guests.map((g) => g.email).filter((e) => !emails.includes(e)),
      inboundEmails: thread.filter((e) => !e.isOutbound).map((e) => ({ timestamp: e.timestamp, body: e.body })),
      instantly: lead ? p : undefined,
    });
    toConfirm.push(...facts.toConfirm);
  } catch (err) {
    console.warn(`[closeSync] research failed for ${guest.email}:`, closeErrorText(err));
    // Someone we know nothing else about: try again next run rather than make an empty record,
    // unless the meeting is about to start.
    const startMs = Date.parse(booking.start);
    if (!lead && Number.isFinite(startMs) && startMs - Date.now() > DEFER_IF_MEETING_MORE_THAN_MS) {
      return { email: guest.email, action: 'deferred', detail: `research failed: ${closeErrorText(err)}` };
    }
    toConfirm.push(lead ? "Couldn't look up their role; it's from our Instantly list." : "Couldn't look them up; their role and school are unknown.");
  }
  // Role priority: what research found in their signature or on the school website, then our
  // Instantly list, then whatever else research found.
  const trusted = !!facts && (facts.roleSource === 'email_signature' || facts.roleSource === 'school_website');
  const persona: Persona | undefined = (trusted ? facts?.persona : undefined) ?? instantlyPersona ?? facts?.persona;
  const role = facts?.role;

  // 3. The school. A lead's NCES IDs come from our list; someone new gets the IDs research found,
  // checked against the public directory.
  let schoolNces = padNces(p.nces_school_id ?? p['NCES School ID'], 12);
  let districtNces = padNces(p.nces_district_id ?? p['NCES District ID'], 7) || (schoolNces ? schoolNces.slice(0, 7) : '');
  let schoolNameOverride: string | undefined;
  const current = String(p.current_school || '').trim();
  if (lead && current && current.toLowerCase() !== String(p.school_name || '').trim().toLowerCase()) {
    // A teacher who told us they moved (the teacher agent saves current_school): use that school,
    // found by name in their district. If it can't be found, the lead is named for it but carries
    // only district data, never the old school's NCES ID or stats.
    const found = await findSchoolInDistrict(districtNces, current);
    schoolNces = found ? padNces(found.ncessch, 12) : '';
    schoolNameOverride = found?.name || current;
  }
  if (!lead && facts) {
    schoolNces = facts.ncesSchoolId || '';
    districtNces = facts.ncesDistrictId || (schoolNces ? schoolNces.slice(0, 7) : '');
  }
  let stats = await getSchoolStats(schoolNces, districtNces);
  if (!lead && schoolNces && facts?.schoolName && stats.schoolName && !sameSchoolName(stats.schoolName, facts.schoolName)) {
    toConfirm.push(`Research named the school "${facts.schoolName}", but NCES ${schoolNces} is "${stats.schoolName}". Left the school NCES off; please check.`);
    schoolNces = '';
    stats = await getSchoolStats('', districtNces);
  }
  if (shouldDefer(stats, schoolNces, booking.start)) return { email: guest.email, action: 'deferred', detail: `public data missing: ${stats.missing.join(', ')}` };

  const baseFields: Record<string, any> = lead
    ? (schoolNameOverride ? { ...p, 'School/District Nickname': schoolNameOverride } : p)
    : { district_name: facts?.districtName || stats.districtName || '' };
  const leadFields = await leadCustomFields(baseFields, stats, schoolNces, districtNces, live);
  const contact = await contactBody(name, emails, persona, role, !!lead);
  const channelDetails = campaignName ? `Campaign: ${campaignName}` : '';
  const oppNote = opportunityNote({ campaignName, isLead: !!lead, role, facts, toConfirm });
  const status = persona === 'Teacher' && booking.launchCall ? OPP_STATUS_REMY_DEMO_COMPLETED : OPP_STATUS_DEMO_SCHEDULED;
  const oppInput: OppInput = { stats, persona, channelDetails, note: oppNote, status, fromCampaign: !!lead };
  const confirmLine = toConfirm.length ? `, ${toConfirm.length} thing${toConfirm.length === 1 ? '' : 's'} to confirm in the opportunity note` : '';

  // 4. The school is already in Close (by NCES, with or without leading zeros).
  const unpadded = schoolNces.replace(/^0+/, '');
  const school = schoolNces ? await findLeadByCustomField('School NCES', [schoolNces, unpadded]) : null;
  if (school) {
    if (!live) return { email: guest.email, action: 'would_add_to_existing_lead', leadId: school.id, detail: `${school.name}; ${oppSummary(stats, persona, campaignName, status)}; contact ${JSON.stringify(contact)}; note: ${oppNote}` };
    const contactId = await createContact({ lead_id: school.id, ...contact });
    const fill = missingOnly(school, leadFields);
    if (Object.keys(fill).length) await updateLead(school.id, fill);
    if (!school.opportunities.some((o) => o.status_type === 'active')) {
      await createOpportunity(await opportunityBody(school.id, contactId, oppInput));
    }
    await note(`:card_index: Added ${name} (${role || persona || 'role unknown'}) to ${school.name} in Close${confirmLine}`, school.id);
    return { email: guest.email, action: 'added_to_existing_lead', leadId: school.id };
  }

  // 5. New school (or district, for someone who works at the district office).
  const domain = guest.email.split('@')[1] || '';
  const schoolName = String(schoolNameOverride || p.school_name || facts?.schoolName || stats.schoolName || p['School/District Nickname'] || facts?.districtName || stats.districtName || '').trim() || `${name} (${domain})`;
  const websiteEmail = emails.find((e) => !FREE_MAIL.test(e)) || guest.email;
  if (!live) return { email: guest.email, action: 'would_create_lead', detail: `${schoolName}; ${oppSummary(stats, persona, campaignName, status)}; contact ${JSON.stringify(contact)}; fields ${JSON.stringify(leadFields)}; missing data: ${stats.missing.join(', ') || 'none'}; note: ${oppNote}` };
  const created = await createLead({
    name: schoolName,
    status_id: LEAD_STATUS_POTENTIAL,
    ...(websiteFor(websiteEmail) ? { url: websiteFor(websiteEmail) } : {}),
    ...(stats.address ? { addresses: [{ label: 'business', address_1: stats.address.street, city: stats.address.city, state: stats.address.state, zipcode: stats.address.zip, country: 'US' }] } : {}),
    contacts: [contact],
    ...leadFields,
  });
  const contactId = created.contacts[0]?.id;
  await createOpportunity(await opportunityBody(created.id, contactId, oppInput));
  await note(`:card_index: Added ${name} (${role || persona || 'role unknown'}) at ${schoolName} to Close${confirmLine}`, created.id, stats.missing);
  return { email: guest.email, action: 'created_lead', leadId: created.id };
}

// The opportunity note: how they came to us, their role and where it came from, and anything
// someone should confirm.
export function opportunityNote(o: { campaignName: string; isLead: boolean; role?: string; facts: BookerFacts | null; toConfirm: string[] }): string {
  const lines: string[] = [];
  lines.push(o.campaignName ? `Campaign: ${o.campaignName}` : o.isLead ? 'From our email outreach.' : 'Booked through Calendly; not on our outreach lists.');
  if (o.role && o.facts) lines.push(`Role: ${o.role} (from ${roleSourceLabel(o.facts.roleSource)})`);
  const place = [o.facts?.city, o.facts?.state].filter(Boolean).join(', ');
  const where = [o.facts?.schoolName, o.facts?.districtName, place].filter(Boolean);
  if (!o.isLead && where.length) lines.push(`Works at: ${where.join(' · ')}`);
  if (o.toConfirm.length) lines.push('', 'To confirm:', ...o.toConfirm.map((t) => `- ${t}`));
  if (o.facts?.sources.length) lines.push('', `Sources: ${o.facts.sources.join(' ')}`);
  return lines.join('\n');
}

async function note(text: string, leadId: string, missing: string[] = []): Promise<void> {
  try {
    await postInfoNote(`${text}: <${closeLeadUrl(leadId)}|open in Close>${missing.length ? ` (couldn't get: ${missing.join(', ')})` : ''}`);
  } catch {}
}

function oppSummary(stats: SchoolStats, persona: string | undefined, campaign: string, status: string): string {
  const value = stats.schoolGrades3to9 ?? stats.districtGrades3to9;
  return `opp ${value !== undefined ? `$${value * PRICE_PER_STUDENT}` : '(no value)'}, ${status === OPP_STATUS_REMY_DEMO_COMPLETED ? 'Remy Demo Completed' : 'Demo Scheduled'}, persona ${persona ?? '?'}, campaign "${campaign}"`;
}

// Lead custom fields as Close's "custom.<id>" keys. Only fields we have values for.
async function leadCustomFields(p: Record<string, any>, stats: SchoolStats, schoolNces: string, districtNces: string, live: boolean): Promise<Record<string, string>> {
  const ids = await customFieldIds('lead');
  const values: Record<string, string | undefined> = {
    District: String(p.district_name || p['District Name'] || stats.districtName || '').trim() || undefined,
    'District NCES': districtNces || undefined,
    'School NCES': schoolNces || undefined,
    'School/District Nickname': String(p['School/District Nickname'] || '').trim() || undefined,
    'School Opportunity': stats.schoolOpportunity,
    'District Opportunity': stats.districtOpportunity,
    'School FRL %': stats.schoolFrlPct,
    'District FRL %': stats.districtFrlPct,
    'School Hispanic Students %': stats.schoolHispanicPct,
    'District Hispanic Student %': stats.districtHispanicPct,
    'School English Learner %': stats.schoolElPct,
    'District English Learner %': stats.districtElPct,
  };
  const out: Record<string, string> = {};
  for (const [fieldName, v] of Object.entries(values)) {
    if (!v) continue;
    let id = ids.get(fieldName.toLowerCase());
    // The English Learner fields are new (King's sheet had no EL data); create them on first use.
    if (!id && live && fieldName.includes('English Learner')) id = await ensureLeadTextField(fieldName);
    out[`custom.${id || `(new field) ${fieldName}`}`] = v;
  }
  return out;
}

// Only the fields the existing lead doesn't have a value for yet.
function missingOnly(lead: CloseLead, fields: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(fields)) {
    const id = k.slice('custom.'.length);
    const cur = lead.custom[id];
    if (cur === undefined || cur === null || cur === '') out[k] = v;
  }
  return out;
}

async function contactBody(name: string, emails: string[], persona: Persona | undefined, role: string | undefined, fromCampaign: boolean): Promise<Record<string, any>> {
  const ids = await customFieldIds('contact');
  const title = role || (persona ? TITLE_FOR[persona] : undefined);
  const body: Record<string, any> = {
    name,
    ...(title ? { title } : {}),
    emails: emails.map((email) => ({ type: FREE_MAIL.test(email) ? 'home' : 'office', email })),
    ...(fromCampaign ? { urls: emails.map((e) => ({ type: 'url', url: `https://app.instantly.ai/app/unibox?thread_search=${encodeURIComponent(e)}&selected_wks=${INSTANTLY_WORKSPACE}` })).slice(-1) } : {}),
  };
  const channel = ids.get('channel');
  if (channel && fromCampaign) body[`custom.${channel}`] = 'Cold Email';
  const personaId = ids.get('persona');
  if (personaId && persona) body[`custom.${personaId}`] = persona;
  return body;
}

interface OppInput { stats: SchoolStats; persona: Persona | undefined; channelDetails: string; note: string; status: string; fromCampaign: boolean }

async function opportunityBody(leadId: string, contactId: string | undefined, o: OppInput): Promise<Record<string, any>> {
  const ids = await customFieldIds('opportunity');
  const close = new Date(Date.now() + OPP_CLOSE_DAYS * 86400000).toISOString().slice(0, 10);
  const body: Record<string, any> = {
    lead_id: leadId,
    ...(contactId ? { contact_id: contactId } : {}),
    status_id: o.status,
    confidence: OPP_CONFIDENCE,
    // Close stores values in cents. A district-office booker with no school: the district's number.
    value: (o.stats.schoolGrades3to9 ?? o.stats.districtGrades3to9 ?? 0) * PRICE_PER_STUDENT * 100,
    value_period: 'one_time',
    date_won: close, // Close uses date_won as the expected close date for active opportunities
    ...(o.note ? { note: o.note } : {}),
  };
  const set = (name: string, v: string | undefined) => { const id = ids.get(name); if (id && v) body[`custom.${id}`] = v; };
  // Someone who isn't from our outreach: channel left blank (the note says how they booked).
  if (o.fromCampaign) set('channel', 'Cold Outreach');
  set('channel details', o.channelDetails);
  set('persona', o.persona);
  set('school year', schoolYear());
  return body;
}
