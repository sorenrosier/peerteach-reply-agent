import axios from 'axios';
import Anthropic from '@anthropic-ai/sdk';
import { env, envOptional, PEERTEACH_API_URL_DEFAULT } from './env';
import { getAccessToken } from './googleCalendar';
import { fetchEmailThread, LeadLookup } from './instantly';
import { bookerGuest, bookerNameFromTitle, findLeadForGuest, isCalendlyBooking, isLaunchCall } from './bookings';
import { isTeacherPersona } from './teacherAgent';
import { CallSummary, recentCalls } from './remyFollowups';
import { postInfoNote } from './slack';
import {
  closeErrorText,
  closeLeadUrl,
  createLeadNote,
  findLeadByContactEmail,
  listOpportunitiesForBrief,
  updateOpportunityNote,
} from './closeCrm';

// Pre-call briefs for Katie (Soren, 2026-11-30). On the morning of a meeting on Katie's calendar
// with a teacher (an Instantly lead with the teacher persona, or anyone who did a Remy demo, or
// whoever booked the launch call through Calendly, lead or not; matched by name when they booked
// from an address we don't have, 2026-12-09),
// Claude writes a summary of everything we know: the Remy demo (what they want PeerTeach for,
// grades, challenge, questions), what they've said about their principal and what we've seen
// confirmed, the email thread, and the booking itself. It goes:
//   1. to Katie in Slack (PRECALL_BRIEF_SLACK_CHANNEL, by default her member ID, so her DM with the bot), and
//   2. to the top of the school's active Close opportunity note, or, when the school has no
//      active opportunity, as a Note on the Close lead.
// Until PRECALL_BRIEF_MODE=live, briefs are previews posted in the main channel and nothing is
// written to Close.
//
// Timing: every run (cron every 15 min on weekdays) briefs that day's meetings (Eastern) that
// start at least 30 minutes from now, from 6:30am ET on. So the 6:30 run covers the day, and a
// same-day booking made later gets its brief at the next run.
// Each event is tagged in its private extended properties (precall_brief = done | preview | na)
// so it's briefed once. 'na' marks a meeting with no teacher, so it isn't looked up again.
// Check-ins, refreshers and debriefs with existing customers are left out by title.

const TAG = 'precall_brief';
const MIN_LEAD_MINUTES = 30;
const START_MINUTES_ET = 6 * 60 + 30;
const MAX_BRIEFS_PER_RUN = 3; // each takes a model call; the rest go at the next run
const CALL_LOOKBACK_DAYS = 60;
const MODEL = 'claude-opus-5-5';
const SKIP_TITLE = /check-?in|refresher|debrief/i;
// Katie's member ID: posting to it lands in her DM with the bot (D075KJU4D60 is a DM the bot isn't in).
const DEFAULT_KATIE_DM = 'U075AFNBW3Y';

function isLive(): boolean {
  return envOptional('PRECALL_BRIEF_MODE') === 'live';
}

// "2026-11-30" and minutes since midnight, Eastern.
function easternParts(ms: number): { date: string; minutes: number } {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
}

function easternTime(ms: number): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(ms)) + ' ET';
}

const isInternal = (email: string) => /@(?:get)?peerteach\.(?:org|com)$/i.test(email);

interface CalEvent {
  id: string;
  summary: string;
  description: string;
  startMs: number;
  attendees: string[];
  tag: string;
}

async function katieEvents(fromMs: number, toMs: number): Promise<CalEvent[]> {
  const token = await getAccessToken();
  const res = await axios.get('https://www.googleapis.com/calendar/v3/calendars/primary/events', {
    headers: { Authorization: `Bearer ${token}` },
    params: { timeMin: new Date(fromMs).toISOString(), timeMax: new Date(toMs).toISOString(), singleEvents: true, orderBy: 'startTime', maxResults: 250 },
    timeout: 15000,
  });
  const out: CalEvent[] = [];
  for (const e of (res.data.items ?? []) as any[]) {
    if (e.status === 'cancelled' || e.extendedProperties?.private?.peerteach_hold) continue;
    if (!e.start?.dateTime) continue; // all-day events aren't meetings
    const summary = String(e.summary ?? '');
    if (/^cancel/i.test(summary)) continue;
    const attendees = ((e.attendees ?? []) as any[])
      .filter((a) => a?.responseStatus !== 'declined')
      .map((a) => String(a?.email ?? '').toLowerCase().trim())
      .filter((a) => a && !isInternal(a));
    out.push({ id: e.id, summary, description: String(e.description ?? ''), startMs: Date.parse(e.start.dateTime), attendees, tag: String(e.extendedProperties?.private?.[TAG] ?? '') });
  }
  return out;
}

async function tagEvent(eventId: string, value: string): Promise<void> {
  const token = await getAccessToken();
  await axios.patch(
    `https://www.googleapis.com/calendar/v3/calendars/primary/events/${eventId}`,
    { extendedProperties: { private: { [TAG]: value } } },
    { headers: { Authorization: `Bearer ${token}` }, timeout: 10000 },
  );
}

// The Calendly invite text without its links and boilerplate (keeps the form answers).
function bookingText(description: string): string {
  return description
    .replace(/<[^>]+>/g, ' ')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/Need to make changes to this event\?[\s\S]*$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1500);
}

async function callDetail(id: number): Promise<any | null> {
  const token = envOptional('PEERTEACH_ADMIN_TOKEN');
  if (!token) return null;
  const base = (envOptional('PEERTEACH_API_URL') || PEERTEACH_API_URL_DEFAULT).replace(/\/$/, '');
  const res = await axios.get(`${base}/admin/ai-agents/calls/${id}`, { headers: { Authorization: `Bearer ${token}` }, timeout: 15000, validateStatus: () => true });
  return res.status === 200 && res.data?.success ? res.data.call : null;
}

function transcriptText(t: any[], max = 12000): string {
  // The demo page records who as "Agent" (Remy) or "You" (the teacher).
  const lines = (Array.isArray(t) ? t : [])
    .map((x) => `${/^(agent|remy|assistant)$/i.test(String(x?.who ?? '')) ? 'Remy' : 'Teacher'}: ${String(x?.text ?? '').trim()}`)
    .filter((l) => !/:\s*$/.test(l));
  const s = lines.join('\n');
  return s.length > max ? '…(earlier part cut)\n' + s.slice(-max) : s;
}

interface Sources {
  event: CalEvent;
  teacherEmail: string;
  lead: LeadLookup | null;
  calls: Array<{ summary: CallSummary; detail: any | null }>;
  thread: Array<{ body: string; timestamp: string; isOutbound: boolean }>;
  closeLeadName: string | null;
  // The Close opportunity note (the Close sync's research: role, school, things to confirm).
  closeNote: string;
}

function buildPrompt(s: Sources): { system: string; user: string } {
  const system = `You write a pre-call brief for Katie, PeerTeach's head of school partnerships, about a teacher she meets today (sometimes a coach or district leader books instead; if so, say what their role is). PeerTeach is peer tutoring for math classes. Teachers find us through cold email, often try a self-serve demo with Remy (our AI guide, voice call), then book onboarding ("launch call") with Katie. A pilot is free for a month; the teacher's principal is expected to be in the loop.

Use ONLY the sources given. Never guess or fill gaps; if something isn't in the sources, say "not mentioned" or leave the line out. Quote short phrases from the teacher when they help. Dates as "Nov 19". No em dashes.

PRINCIPAL: report exactly what we know, in order: what the teacher said about their principal (to Remy or by email), whether they said they'd get approval before meeting, whether they copied Remy's principal email, whether the district needs approval, and whether anything in the sources CONFIRMS the principal approved or replied. Only call it confirmed if an email or the teacher explicitly says so. Otherwise write "Not confirmed in anything we can see."

Format: Slack mrkdwn, under 220 words, exactly these sections, each a bold label then 1 to 4 short bullets ("• "):
*Wants PeerTeach for*
*Class*  (grades, subject or course, class size, devices, schedule, curriculum; only what's known)
*From the Remy demo*  (date and length; how far they got; challenge; questions they asked; anything they liked or worried about; if no demo, say so)
*Principal*
*Email thread*  (what they wrote us and when; skip our templated emails)
*Booking*  (form answers, other people invited)
*Worth raising*  (1 to 2 things from the sources Katie should follow up on)
Output only the brief, starting with the first label.`;

  let u = `MEETING: ${s.event.summary} · ${easternTime(s.event.startMs)}\nTEACHER EMAIL: ${s.teacherEmail}\nOTHER INVITEES: ${s.event.attendees.filter((a) => a !== s.teacherEmail).join(', ') || 'none'}\nBOOKING TEXT (Calendly): ${bookingText(s.event.description) || '(none, event made by hand)'}\n\n`;
  if (s.lead) {
    const p = s.lead.payload || {};
    const keep = ['firstName', 'lastName', 'companyName', 'school', 'state', 'State', 'city', 'Persona', 'jobTitle', 'demo_name', 'current_school', 'remy_followup'];
    const fields = keep.filter((k) => p[k]).map((k) => `${k}: ${String(p[k]).slice(0, 200)}`).join('\n');
    u += `INSTANTLY LEAD:\n${fields || '(no fields)'}\n\n`;
  } else {
    u += `INSTANTLY LEAD: none found\n\n`;
  }
  if (s.closeLeadName) u += `CLOSE: school lead "${s.closeLeadName}"\n\n`;
  if (s.closeNote) u += `CLOSE OPPORTUNITY NOTE (our research before the call; anything under "To confirm" is unverified, say so if you use it):\n${s.closeNote.slice(0, 2500)}\n\n`;
  if (!s.calls.length) u += `REMY DEMO: no demo call found for this email\n\n`;
  for (const c of s.calls) {
    const d = c.detail;
    u += `REMY DEMO CALL ${c.summary.id} · ${c.summary.createdAt} UTC · ${c.summary.minutes ?? 0} min · card choice: ${c.summary.nextStep || 'none'} · Remy saved next step: ${c.summary.remyNextStep || 'none'}\n`;
    if (d) {
      u += `What Remy saved (needs): ${JSON.stringify(d.needs ?? {}).slice(0, 4000)}\n`;
      u += `Parts reached: ${JSON.stringify(d.parts ?? [])}\n`;
      u += `Transcript:\n${transcriptText(d.transcript)}\n\n`;
    } else {
      u += `(details unavailable)\n\n`;
    }
  }
  if (s.thread.length) {
    u += `EMAIL THREAD (oldest first):\n`;
    for (const e of s.thread) u += `[${e.isOutbound ? 'Us' : 'Teacher'} · ${e.timestamp}]\n${e.body.slice(0, 1500)}\n\n`;
  } else {
    u += `EMAIL THREAD: none found\n`;
  }
  return { system, user: u };
}

async function writeBrief(s: Sources): Promise<string> {
  const { system, user } = buildPrompt(s);
  const client = new Anthropic({ apiKey: env('ANTHROPIC_API_KEY'), timeout: 60_000, maxRetries: 1 });
  const res = await client.messages.create({
    model: MODEL,
    max_tokens: 4000,
    output_config: { effort: 'low' },
    system,
    messages: [{ role: 'user', content: user }],
  });
  if (res.stop_reason === 'refusal') throw new Error('the model declined to write this brief');
  if (res.stop_reason === 'max_tokens') throw new Error('the model ran out of room');
  const text = res.content.map((b) => (b.type === 'text' ? b.text : '')).join('').trim();
  if (!text.startsWith('*')) throw new Error(`unexpected brief output: ${text.slice(0, 120)}`);
  // A Slack section holds 3000 characters, with the title and Close line around the brief.
  const clean = text.replace(/[–—]/g, ', ');
  return clean.length > 2400 ? clean.slice(0, 2400) + '…' : clean;
}

// The Slack brief as plain text for Close (no mrkdwn).
function plainText(mrkdwn: string): string {
  return mrkdwn.replace(/\*([^*\n]+)\*/g, '$1').replace(/<([^|>]+)\|([^>]+)>/g, '$2 ($1)');
}

const BRIEF_START = '=== Pre-call brief';
const BRIEF_END = '=== end of pre-call brief ===';

// The opportunity note with this brief on top, replacing an earlier brief block if there is one.
export function noteWithBrief(existing: string, header: string, brief: string): string {
  let rest = existing || '';
  const start = rest.indexOf(BRIEF_START);
  const end = rest.indexOf(BRIEF_END);
  if (start === 0 && end > start) rest = rest.slice(end + BRIEF_END.length).replace(/^\s+/, '');
  return `${header}\n${brief}\n${BRIEF_END}${rest ? `\n\n${rest}` : ''}`;
}

// The active opportunity's note (their contact's first), without an earlier brief block.
async function currentOpportunityNote(leadId: string, contactId: string): Promise<string> {
  const opps = (await listOpportunitiesForBrief(leadId)).filter((o) => o.statusType === 'active');
  opps.sort((a, b) => Number(b.contactId === contactId) - Number(a.contactId === contactId) || b.dateUpdated.localeCompare(a.dateUpdated));
  let note = opps[0]?.note || '';
  const end = note.indexOf(BRIEF_END);
  if (note.startsWith(BRIEF_START) && end > 0) note = note.slice(end + BRIEF_END.length).trim();
  return note;
}

async function saveToClose(email: string, header: string, brief: string): Promise<string> {
  const found = await findLeadByContactEmail(email);
  if (!found) return 'not in Close yet, so nothing was added there';
  const { lead, contactId } = found;
  const opps = (await listOpportunitiesForBrief(lead.id)).filter((o) => o.statusType === 'active');
  opps.sort((a, b) => Number(b.contactId === contactId) - Number(a.contactId === contactId) || b.dateUpdated.localeCompare(a.dateUpdated));
  const opp = opps[0];
  if (opp) {
    await updateOpportunityNote(opp.id, noteWithBrief(opp.note, header, brief));
    return `added to the top of the opportunity note on <${closeLeadUrl(lead.id)}|${lead.name}>`;
  }
  await createLeadNote(lead.id, `${header}\n${brief}`);
  return `added as a note on <${closeLeadUrl(lead.id)}|${lead.name}> (no active opportunity)`;
}

export interface PrecallBriefResult {
  meetings: number;
  briefed: number;
  notTeachers: number;
  errors: number;
  later: number;
}

// opts.onlyEmail: brief just that person's next or most recent meeting (any day, last 3 days to
// next 30), as a preview, without tagging the event. For checking briefs by hand.
export async function runPrecallBriefs(opts: { onlyEmail?: string; nowMs?: number } = {}): Promise<PrecallBriefResult> {
  const result: PrecallBriefResult = { meetings: 0, briefed: 0, notTeachers: 0, errors: 0, later: 0 };
  const now = opts.nowMs ?? Date.now();
  const manual = (opts.onlyEmail || '').toLowerCase().trim();
  const live = isLive() && !manual;
  const today = easternParts(now);

  let events: CalEvent[];
  if (manual) {
    events = (await katieEvents(now - 3 * 86400000, now + 30 * 86400000)).filter((e) => e.attendees.includes(manual));
    // Prefer the next one; otherwise the most recent.
    const next = events.find((e) => e.startMs >= now);
    events = next ? [next] : events.slice(-1);
  } else {
    if (today.minutes < START_MINUTES_ET) return result;
    events = (await katieEvents(now, now + 26 * 3600000)).filter(
      (e) =>
        easternParts(e.startMs).date === today.date &&
        e.startMs - now >= MIN_LEAD_MINUTES * 60000 &&
        !SKIP_TITLE.test(e.summary) &&
        e.attendees.length > 0 &&
        e.tag !== 'done' && e.tag !== 'na' && (live || e.tag !== 'preview'),
    );
  }
  result.meetings = events.length;
  if (!events.length) return result;

  let calls: CallSummary[] | null = null;
  const allCalls = async () => (calls ??= await recentCalls(now - CALL_LOOKBACK_DAYS * 86400000));

  for (const event of events) {
    if (result.briefed + result.errors >= MAX_BRIEFS_PER_RUN) {
      result.later++;
      continue;
    }
    try {
      // The teacher: the first invitee who's a teacher lead or did a Remy demo.
      let teacherEmail = '';
      let lead: LeadLookup | null = null;
      let theirCalls: CallSummary[] = [];
      const bookerName = bookerNameFromTitle(event.summary);
      const booker = bookerGuest({ bookerName, guests: event.attendees.map((email) => ({ email })) })?.email;
      let bookerLead: LeadLookup | null = null;
      for (const email of manual ? [manual] : event.attendees) {
        const l = (await findLeadForGuest(email, email === booker ? bookerName : undefined))?.lead ?? null;
        if (email === booker) bookerLead = l;
        const mine = new Set([email, l?.email].filter(Boolean));
        const c = (await allCalls()).filter((x) => mine.has((x.visitorEmail || '').toLowerCase().trim()));
        if ((l && isTeacherPersona(l.payload as any)) || c.length) {
          teacherEmail = email;
          lead = l;
          theirCalls = c.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
          break;
        }
      }
      // A launch call booked through Calendly is a teacher's onboarding even when we have no
      // record of them (Samantha Bahna, 2026-12-09): brief whoever booked it.
      if (!teacherEmail && !manual && booker && isCalendlyBooking(event.description) && isLaunchCall(event.summary, event.description)) {
        teacherEmail = booker;
        lead = bookerLead;
      }
      if (!teacherEmail) {
        result.notTeachers++;
        if (!manual) await tagEvent(event.id, 'na');
        continue;
      }

      const recent = theirCalls.slice(-2);
      const details = await Promise.all(recent.map((c) => callDetail(c.id).catch(() => null)));
      const thread = lead ? await fetchEmailThread(lead.campaignId, lead.email || teacherEmail) : [];
      thread.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
      const closeLead = await findLeadByContactEmail(teacherEmail).catch(() => null);
      const closeNote = closeLead ? await currentOpportunityNote(closeLead.lead.id, closeLead.contactId).catch(() => '') : '';

      const brief = await writeBrief({
        event,
        teacherEmail,
        lead,
        calls: recent.map((summary, i) => ({ summary, detail: details[i] })),
        thread,
        closeLeadName: closeLead?.lead.name ?? null,
        closeNote,
      });

      const name = [lead?.firstName, lead?.lastName].filter(Boolean).join(' ') || (teacherEmail === booker ? bookerName : '') || teacherEmail;
      const school = String(lead?.payload?.current_school || lead?.payload?.school || lead?.payload?.companyName || closeLead?.lead.name || '').trim();
      const title = `*${name}*${school ? ` · ${school}` : ''} · ${easternTime(event.startMs)} · _${event.summary}_`;
      const header = `${BRIEF_START}: ${event.summary}, ${easternTime(event.startMs)} (written by the reply agent) ===`;

      if (live) {
        let closeLine: string;
        try {
          closeLine = await saveToClose(teacherEmail, header, plainText(brief));
        } catch (err) {
          closeLine = `couldn't be saved to Close (${closeErrorText(err)})`;
        }
        await postInfoNote(`:clipboard: Pre-call brief\n${title}\n\n${brief}\n\n_Close: ${closeLine}._`, envOptional('PRECALL_BRIEF_SLACK_CHANNEL') || DEFAULT_KATIE_DM);
        await tagEvent(event.id, 'done');
      } else {
        await postInfoNote(`:eyes: *PREVIEW* pre-call brief (live, this goes to Katie's DM and Close)\n${title}\n\n${brief}`);
        if (!manual) await tagEvent(event.id, 'preview');
      }
      result.briefed++;
    } catch (err) {
      result.errors++;
      console.warn(`[precallBriefs] event ${event.id} (${event.summary}) failed, will retry next run:`, err instanceof Error ? err.message : String(err));
    }
  }
  console.log(`[precallBriefs] live=${live} meetings=${result.meetings} briefed=${result.briefed} notTeachers=${result.notTeachers} errors=${result.errors} later=${result.later}`);
  return result;
}
