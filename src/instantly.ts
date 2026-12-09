import axios, { AxiosError, AxiosRequestConfig } from 'axios';
import crypto from 'crypto';
import { env } from './env';

const BASE_URL = 'https://api.instantly.ai/api/v2';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function instantlyRequest<T = any>(
  config: AxiosRequestConfig,
  attempt = 0,
): Promise<T> {
  const apiKey = env('INSTANTLY_API_KEY');
  try {
    const res = await axios.request<T>({
      baseURL: BASE_URL,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...(config.headers || {}),
      },
      timeout: 15000,
      ...config,
    });
    return res.data;
  } catch (err) {
    const ax = err as AxiosError;
    const status = ax.response?.status;
    // No response at all (timeout / connection reset / DNS) → no status. Only retry these
    // for idempotent GETs. Never auto-retry a POST after a timeout: the request may have
    // actually succeeded server-side (e.g. /emails/reply), so retrying risks a duplicate
    // email or booking.
    const method = (config.method || 'GET').toString().toUpperCase();
    const noResponse =
      ax.response === undefined &&
      (ax.code === 'ECONNABORTED' ||
        ax.code === 'ETIMEDOUT' ||
        ax.code === 'ECONNRESET' ||
        ax.code === 'ENOTFOUND' ||
        ax.message.toLowerCase().includes('timeout'));
    const retriable =
      status === 429 ||
      (status !== undefined && status >= 500) ||
      (noResponse && method === 'GET');
    if (retriable && attempt < 3) {
      const backoff = 500 * Math.pow(2, attempt) + Math.floor(Math.random() * 250);
      console.warn(
        `[instantly] retriable error ${status} on ${config.method} ${config.url}, retrying in ${backoff}ms (attempt ${attempt + 1}/3)`,
      );
      await sleep(backoff);
      return instantlyRequest<T>(config, attempt + 1);
    }
    const respData = ax.response?.data;
    console.error(
      `[instantly] request failed: ${config.method} ${config.url} status=${status}`,
      typeof respData === 'string' ? respData : JSON.stringify(respData),
    );
    throw new Error(
      `Instantly API error (${status ?? 'no-status'}) on ${config.method} ${config.url}: ${ax.message}`,
    );
  }
}

export interface ReplyToEmailParams {
  reply_to_uuid: string;
  eaccount: string;
  subject: string;
  body: { text: string; html?: string };
  cc?: string[];
  // Pass for any send made by this system (auto-send, a human approving a draft in Slack,
  // reminders) so it can later be told apart from a message a teammate typed by hand — see
  // recordAgentSend.
  stamp?: { campaignId: string; leadEmail: string };
}

export async function replyToEmail(params: ReplyToEmailParams): Promise<void> {
  const html =
    params.body.html ??
    `<div>${escapeHtml(params.body.text).replace(/\n/g, '<br>')}</div>`;
  await instantlyRequest({
    method: 'POST',
    url: '/emails/reply',
    data: {
      eaccount: params.eaccount,
      reply_to_uuid: params.reply_to_uuid,
      subject: params.subject,
      body: {
        text: params.body.text,
        html,
      },
      ...(params.cc && params.cc.length ? { cc_address_email_list: params.cc.join(',') } : {}),
    },
  });
  if (params.stamp) await recordAgentSend(params.stamp.campaignId, params.stamp.leadEmail);
}

// Instantly doesn't distinguish an email sent through the API (ours) from one a teammate
// typed in Unibox — checked on a real thread: identical fields, both type 3. So every send
// this system makes leaves its own record: epoch seconds, in a lead custom variable (same
// technique as the duplicate-delivery guard), comma-separated, trimmed to recent sends. Any
// reply in a thread with no matching record is a human's. Never throws: this runs after the
// email is already out, and a lost record only risks a false "human" read, which just means
// one extra reply held for review.
const AGENT_SEND_VAR = 'agent_send_ts';
const AGENT_SEND_KEEP_SECONDS = 3 * 24 * 3600;
// Slack's own record of an agent send lands 0-4s after Instantly's timestamp (measured over
// ~300 real sends); anything past that is a different message.
const AGENT_SEND_MATCH_SECONDS = 15;
export const HUMAN_REPLY_HOLD_HOURS = 6;

function parseSendStamps(raw: unknown): number[] {
  return String(raw ?? '')
    .split(',')
    .map((s) => Number(s))
    .filter((n) => Number.isFinite(n) && n > 0);
}

export async function recordAgentSend(campaign_id: string, lead_email: string): Promise<void> {
  const sentAt = Math.floor(Date.now() / 1000);
  try {
    const id = await findLeadIdByEmail(campaign_id, lead_email);
    if (!id) return;
    const lead = await instantlyRequest<{ payload?: Record<string, string> }>({
      method: 'GET',
      url: `/leads/${id}`,
    });
    const kept = parseSendStamps(lead.payload?.[AGENT_SEND_VAR]).filter((t) => t >= sentAt - AGENT_SEND_KEEP_SECONDS);
    kept.push(sentAt);
    await instantlyRequest({
      method: 'PATCH',
      url: `/leads/${id}`,
      data: { custom_variables: { [AGENT_SEND_VAR]: kept.slice(-12).join(',') } },
    });
  } catch (err) {
    console.warn('[instantly] recordAgentSend failed (email was sent):', err instanceof Error ? err.message : String(err));
  }
}

// Guards a Slack "Send" button against sending the same card twice. A real incident
// (2026-11-16): one teacher card was sent 5 times in 70s, and another twice. Each click is its own
// request, double clicks land 138ms apart, and a stale Slack client kept showing the buttons
// after the card had been replaced, so updating the card alone can't stop it.
//
// There's no database, so the record is a lead variable: the last few claims, comma-separated,
// each `cardKey:token:epochSeconds`. Lead variables are read-then-write, not atomic, so a plain
// "already claimed?" check would let two near-simultaneous clicks both through. Instead: write
// our claim, wait for any racing click's write to land, read back, and only proceed if OUR token
// is the one that stuck (last write wins, so exactly one racer sees its own token). Not
// airtight: a click whose read lands before ours is written AND whose write lands after our
// read-back (more than SEND_CLAIM_SETTLE_MS later) would still get through.
//
// Fails CLOSED, unlike the other guards here: a person is looking at the card and can click
// again or send from Unibox, while a duplicate email to a lead can't be taken back.
const SEND_CLAIMS_VAR = 'slack_send_claims';
const SEND_CLAIMS_KEEP = 10;
const SEND_CLAIM_SETTLE_MS = 1500;

export type CardSendClaim =
  | { status: 'claimed' }
  | { status: 'already_claimed'; at: number }
  | { status: 'error'; reason: string };

function parseSendClaims(raw: unknown): Array<{ key: string; token: string; at: number }> {
  return String(raw ?? '')
    .split(',')
    .map((s) => s.trim().split(':'))
    .filter((p) => p.length === 3 && p[0] && p[1])
    .map(([key, token, at]) => ({ key, token, at: Number(at) || 0 }));
}

export async function claimCardSendOnLead(leadId: string, cardKey: string, settleMs = SEND_CLAIM_SETTLE_MS): Promise<CardSendClaim> {
  try {
    const readClaims = async () => {
      const lead = await instantlyRequest<{ payload?: Record<string, string> }>({ method: 'GET', url: `/leads/${leadId}` });
      return parseSendClaims(lead.payload?.[SEND_CLAIMS_VAR]);
    };
    const before = await readClaims();
    const prior = before.find((c) => c.key === cardKey);
    if (prior) return { status: 'already_claimed', at: prior.at };

    const token = crypto.randomBytes(6).toString('hex');
    const mine = { key: cardKey, token, at: Math.floor(Date.now() / 1000) };
    const next = [...before, mine].slice(-SEND_CLAIMS_KEEP).map((c) => `${c.key}:${c.token}:${c.at}`).join(',');
    await instantlyRequest({ method: 'PATCH', url: `/leads/${leadId}`, data: { custom_variables: { [SEND_CLAIMS_VAR]: next } } });

    await new Promise((r) => setTimeout(r, settleMs));
    const after = (await readClaims()).find((c) => c.key === cardKey);
    if (after?.token === token) return { status: 'claimed' };
    if (after) return { status: 'already_claimed', at: after.at };
    // Our entry vanished: a claim for a different card on this lead overwrote it at the same
    // moment. Nothing was sent, so clicking again is safe.
    return { status: 'error', reason: 'another card for this lead was being sent at the same moment' };
  } catch (err) {
    return { status: 'error', reason: err instanceof Error ? err.message : String(err) };
  }
}

export async function claimCardSend(campaign_id: string, lead_email: string, cardKey: string): Promise<CardSendClaim> {
  try {
    const id = await findLeadIdByEmail(campaign_id, lead_email);
    if (!id) return { status: 'error', reason: `lead ${lead_email} not found in campaign ${campaign_id}` };
    return await claimCardSendOnLead(id, cardKey);
  } catch (err) {
    return { status: 'error', reason: err instanceof Error ? err.message : String(err) };
  }
}

export interface LeadEmail {
  id: string;
  t: number; // epoch seconds
  ue: number; // 1 = campaign sequence step, 2 = received, 3 = manual/API reply
  from: string;
  eaccount: string;
  subject: string;
  prev: string;
}

// A lead's emails across all campaigns, newest first (Instantly returns them that way).
export async function listLeadEmails(lead_email: string, limit = 30): Promise<LeadEmail[]> {
  const res = await instantlyRequest<{ items?: any[] }>({ method: 'GET', url: '/emails', params: { lead: lead_email, limit } });
  return (res.items ?? []).map((e: any) => ({
    id: e.id,
    t: new Date(e.timestamp_email).getTime() / 1000,
    ue: e.ue_type as number,
    from: String(e.from_address_email ?? '').toLowerCase(),
    eaccount: String(e.eaccount ?? ''),
    subject: String(e.subject ?? ''),
    prev: String(e.content_preview ?? '').replace(/\s+/g, ' ').trim().slice(0, 140),
  }));
}

// The lead's most recent message to us — what a proactive email to them replies to (Instantly
// needs a real email id in the thread plus the sending account that owns it).
export async function findLatestInbound(lead_email: string): Promise<LeadEmail | null> {
  const emails = await listLeadEmails(lead_email);
  return emails.filter((e) => e.ue === 2 && e.from === lead_email.toLowerCase()).sort((a, b) => b.t - a.t)[0] ?? null;
}

// Slots that were offered to a lead and then given to someone else, kept on their lead record
// ("iso|epochReleased", comma-separated, 14 days) so that if they later accept the old time the
// agent can tell them it's gone instead of treating it as still open. Same custom-variable
// technique as the send records above.
const RELEASED_SLOTS_VAR = 'released_slots';
const RELEASED_SLOT_KEEP_SECONDS = 14 * 24 * 3600;

function parseReleased(raw: unknown): Array<{ iso: string; at: number }> {
  return String(raw ?? '')
    .split(',')
    .map((s) => s.split('|'))
    .filter((p) => p[0] && Number.isFinite(Number(p[1])))
    .map((p) => ({ iso: p[0], at: Number(p[1]) }));
}

export async function markSlotReleased(campaign_id: string, lead_email: string, startIso: string): Promise<void> {
  try {
    const now = Math.floor(Date.now() / 1000);
    const id = await findLeadIdByEmail(campaign_id, lead_email);
    if (!id) return;
    const lead = await instantlyRequest<{ payload?: Record<string, string> }>({ method: 'GET', url: `/leads/${id}` });
    const kept = parseReleased(lead.payload?.[RELEASED_SLOTS_VAR]).filter((r) => r.at >= now - RELEASED_SLOT_KEEP_SECONDS);
    kept.push({ iso: startIso, at: now });
    await instantlyRequest({
      method: 'PATCH',
      url: `/leads/${id}`,
      data: { custom_variables: { [RELEASED_SLOTS_VAR]: kept.slice(-5).map((r) => `${r.iso}|${r.at}`).join(',') } },
    });
  } catch (err) {
    console.warn('[instantly] markSlotReleased failed:', err instanceof Error ? err.message : String(err));
  }
}

// Fails open ([]): a lookup problem just means the agent behaves as it did before.
export async function getReleasedSlots(campaign_id: string, lead_email: string): Promise<string[]> {
  try {
    const now = Math.floor(Date.now() / 1000);
    const id = await findLeadIdByEmail(campaign_id, lead_email);
    if (!id) return [];
    const lead = await instantlyRequest<{ payload?: Record<string, string> }>({ method: 'GET', url: `/leads/${id}` });
    // A slot that has already come and gone is no longer something they could be accepting.
    return parseReleased(lead.payload?.[RELEASED_SLOTS_VAR])
      .filter((r) => r.at >= now - RELEASED_SLOT_KEEP_SECONDS && new Date(r.iso).getTime() / 1000 > now - 24 * 3600)
      .map((r) => r.iso);
  } catch (err) {
    console.warn('[instantly] getReleasedSlots failed:', err instanceof Error ? err.message : String(err));
    return [];
  }
}

export interface HumanReply {
  sentAt: number; // epoch seconds
  minutesAgo: number;
  preview: string;
}

// The most recent message in the window that a teammate wrote by hand: a type-3 (manual
// reply) email with no matching agent-send record. Campaign sequence emails are a
// different type and never count. Pure, so it can be checked against real thread data.
export function findHumanReply(
  emails: Array<{ t: number; ue: number; prev: string }>,
  agentStamps: number[],
  nowSec: number,
  hours = HUMAN_REPLY_HOLD_HOURS,
): HumanReply | null {
  const human = emails
    .filter((e) => e.ue === 3 && e.t >= nowSec - hours * 3600 && e.t <= nowSec)
    .filter((e) => !agentStamps.some((s) => Math.abs(s - e.t) <= AGENT_SEND_MATCH_SECONDS))
    .sort((a, b) => b.t - a.t)[0];
  if (!human) return null;
  return { sentAt: human.t, minutesAgo: Math.max(0, Math.round((nowSec - human.t) / 60)), preview: human.prev };
}

// Did a teammate write to this lead recently? Checked right before an auto-send: the agent
// can't know a human is mid-conversation (a real incident: the agent and Katie replied to
// the same message 30 seconds apart; another, the agent told a prospect his already-agreed
// time "doesn't work" right after Katie had confirmed it). Fails open — if anything here
// errors, the reply auto-sends exactly as before.
export async function findRecentHumanReply(campaign_id: string, lead_email: string): Promise<HumanReply | null> {
  try {
    const nowSec = Date.now() / 1000;
    const res = await instantlyRequest<{ items?: any[] }>({
      method: 'GET',
      url: '/emails',
      params: { lead: lead_email, limit: 30 },
    });
    const emails = (res.items ?? []).map((e: any) => ({
      t: new Date(e.timestamp_email).getTime() / 1000,
      ue: e.ue_type as number,
      prev: String(e.content_preview ?? '').replace(/\s+/g, ' ').trim().slice(0, 140),
    }));
    // Cheap exit for the common case: no manual replies in the window at all.
    if (!emails.some((e) => e.ue === 3 && e.t >= nowSec - HUMAN_REPLY_HOLD_HOURS * 3600)) return null;

    let stamps: number[] = [];
    const id = await findLeadIdByEmail(campaign_id, lead_email);
    if (id) {
      const lead = await instantlyRequest<{ payload?: Record<string, string> }>({ method: 'GET', url: `/leads/${id}` });
      stamps = parseSendStamps(lead.payload?.[AGENT_SEND_VAR]);
    }
    return findHumanReply(emails, stamps, nowSec);
  } catch (err) {
    console.warn('[instantly] findRecentHumanReply failed, not holding:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

// Instantly v2 lead endpoints require lead UUIDs, not emails.
// "interest_status": 1=interested, 2=meeting_booked, 3=meeting_completed, 4=closed, -1=not_interested, -2=wrong_person, -3=lost

async function findLeadIdByEmail(
  campaign_id: string,
  lead_email: string,
): Promise<string | null> {
  const res = await instantlyRequest<{
    items?: Array<{ id: string; email: string }>;
  }>({
    method: 'POST',
    url: '/leads/list',
    data: {
      campaign: campaign_id,
      search: lead_email,
      limit: 5,
    },
  });
  const items = res.items ?? [];
  const match = items.find(
    (i) => i.email && i.email.toLowerCase() === lead_email.toLowerCase(),
  );
  return match?.id ?? null;
}

// Confirmed directly against the live API (a 202 "background job submitted" response) — the
// endpoint takes lead_email + interest_value + an optional campaign_id to disambiguate, NOT
// lead_ids + interest_status as originally written here. That original shape always 400'd;
// it went unnoticed because nothing called markLeadInterested/markLeadNotInterested until
// calendlySync.ts started exercising this path for real.
async function updateInterestStatus(
  lead_email: string,
  interest_value: number,
  campaign_id?: string,
): Promise<void> {
  await instantlyRequest({
    method: 'POST',
    url: '/leads/update-interest-status',
    data: {
      lead_email,
      interest_value,
      ...(campaign_id ? { campaign_id } : {}),
    },
  });
}

export async function markLeadNotInterested(
  campaign_id: string,
  lead_email: string,
): Promise<void> {
  await updateInterestStatus(lead_email, -1, campaign_id);
}

export async function markLeadInterested(
  campaign_id: string,
  lead_email: string,
): Promise<void> {
  await updateInterestStatus(lead_email, 1, campaign_id);
}

export interface LeadLookup {
  id: string;
  email?: string;
  campaignId: string;
  interestStatus: number;
  subsequenceId: string | null;
  firstName: string;
  lastName: string;
  // Times (epoch seconds) of emails this agent sent to the lead, from the agent_send_ts variable.
  agentSendStamps: number[];
  // The lead's custom variables (state, persona, demo link fields...).
  payload: Record<string, any>;
}

// Finds a lead by email with no campaign filter — for cases where we only know the email
// and not which campaign they belong to, e.g. matching a Calendly booking's attendee back
// to whichever campaign they're in. Confirmed live that /leads/list's `search` param works
// this way without a `campaign` field.
export async function findLeadByEmailAnyCampaign(leadEmail: string): Promise<LeadLookup | null> {
  const res = await instantlyRequest<{ items?: any[]; data?: any[] }>({
    method: 'POST',
    url: '/leads/list',
    data: { search: leadEmail, limit: 5 },
  });
  const items = res.items ?? res.data ?? [];
  const match = items.find(
    (i: any) => (i.email || '').toLowerCase() === leadEmail.toLowerCase(),
  );
  if (!match) return null;
  return toLeadLookup(match);
}

function toLeadLookup(match: any): LeadLookup {
  return {
    id: match.id,
    email: String(match.email ?? '').toLowerCase(),
    campaignId: match.campaign,
    interestStatus: match.lt_interest_status ?? 0,
    subsequenceId: match.subsequence_id ?? null,
    firstName: String(match.first_name ?? match.payload?.firstName ?? ''),
    lastName: String(match.last_name ?? match.payload?.lastName ?? ''),
    agentSendStamps: parseSendStamps(match.payload?.[AGENT_SEND_VAR]),
    payload: match.payload ?? {},
  };
}

// The one lead with exactly this first and last name (case and punctuation ignored), for a
// booking made with an address we don't have (Kelly Bower booked from her Gmail, 2026-12-09).
// Searches by last name; null when nobody matches or more than one person does.
export async function findLeadByFullName(firstName: string, lastName: string): Promise<LeadLookup | null> {
  const norm = (x: unknown) => String(x ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z]/g, '');
  const first = norm(firstName), last = norm(lastName);
  if (first.length < 2 || last.length < 2) return null;
  const res = await instantlyRequest<{ items?: any[]; data?: any[] }>({
    method: 'POST',
    url: '/leads/list',
    data: { search: lastName.trim(), limit: 100 },
  });
  const items = (res.items ?? res.data ?? []).filter(
    (i: any) => norm(i.first_name ?? i.payload?.firstName) === first && norm(i.last_name ?? i.payload?.lastName) === last,
  );
  const emails = new Set(items.map((i: any) => String(i.email ?? '').toLowerCase()));
  if (emails.size !== 1) return null;
  // Same person in several campaigns: the most recently touched one.
  items.sort((a: any, b: any) => Date.parse(b.timestamp_updated ?? 0) - Date.parse(a.timestamp_updated ?? 0));
  return toLeadLookup(items[0]);
}

// True if an email sent at `t` (epoch seconds) is one of this agent's own sends rather than
// something a teammate wrote by hand.
export function isAgentSendAt(stamps: number[], t: number): boolean {
  return stamps.some((s) => Math.abs(s - t) <= AGENT_SEND_MATCH_SECONDS);
}

export interface RecentEmail {
  id: string;
  t: number; // epoch seconds
  ue: number; // 2 = received from the lead, 3 = manual/API reply from us
  from: string;
  eaccount: string;
  lead: string;
  campaignId: string;
  subject: string;
  html: string;
  // Plain text of the message with the quoted earlier thread cut off.
  text: string;
}

function plainText(raw: string): string {
  const t = raw
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>|<\/p>|<\/div>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
  // Cut the quoted earlier thread ("On Wed, Nov 11 ... wrote:").
  const cut = t.search(/\n?\s*On [^\n]{0,120}wrote:|\n\s*-{2,}\s*Original Message|\n\s*From:\s/i);
  return (cut > 0 ? t.slice(0, cut) : t).trim().slice(0, 2000);
}

// Every manual-type email (our replies, ue_type 3, and the replies they answer, ue_type 2) created
// since `sinceIso`, across all leads. Used to find emails that shared the Calendly link, and what
// the lead said just before, without needing any other record.
export async function listRecentEmails(sinceIso: string, maxPages = 12): Promise<RecentEmail[]> {
  const out: RecentEmail[] = [];
  let startingAfter: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const res = await instantlyRequest<{ items?: any[]; next_starting_after?: string }>({
      method: 'GET',
      url: '/emails',
      params: { email_type: 'manual', min_timestamp_created: sinceIso, limit: 100, ...(startingAfter ? { starting_after: startingAfter } : {}) },
    });
    for (const e of res.items ?? []) {
      if (e.ue_type !== 2 && e.ue_type !== 3) continue;
      const raw = String(e.body?.html ?? e.body?.text ?? '');
      out.push({
        id: e.id,
        t: new Date(e.timestamp_email).getTime() / 1000,
        ue: e.ue_type as number,
        from: String(e.from_address_email ?? '').toLowerCase(),
        eaccount: String(e.eaccount ?? ''),
        lead: String(e.lead ?? '').toLowerCase(),
        campaignId: String(e.campaign_id ?? ''),
        subject: String(e.subject ?? ''),
        html: raw,
        text: e.body?.text ? plainText(String(e.body.text)) : plainText(raw),
      });
    }
    startingAfter = res.next_starting_after;
    if (!startingAfter) break;
    // The API allows ~20 requests a minute across everything; don't spend it all paging.
    await new Promise((r) => setTimeout(r, 2500));
  }
  return out;
}

export interface SentEmail {
  id: string;
  t: number; // epoch seconds
  eaccount: string;
  lead: string;
  campaignId: string;
  html: string;
}

// Our own manual/API replies only (ue_type 3). Used by the teacher nudges.
export async function listRecentSentEmails(sinceIso: string, maxPages = 10): Promise<SentEmail[]> {
  const all = await listRecentEmails(sinceIso, maxPages);
  return all.filter((e) => e.ue === 3).map((e) => ({ id: e.id, t: e.t, eaccount: e.eaccount, lead: e.lead, campaignId: e.campaignId, html: e.html }));
}

// Sets custom variables on a lead we already have the id of (a lookup just done).
export async function setLeadVariablesById(leadId: string, variables: Record<string, string>): Promise<void> {
  await instantlyRequest({ method: 'PATCH', url: `/leads/${leadId}`, data: { custom_variables: variables } });
}

// Marks a lead as having booked a meeting (interest_value 2).
export async function markMeetingBooked(leadEmail: string, campaignId: string): Promise<void> {
  await updateInterestStatus(leadEmail, 2, campaignId);
}

// Removes a lead from whatever subsequence they're currently in — e.g. a "book a demo"
// follow-up sequence — once we know they've actually booked, so they stop being asked to
// do the thing they already did. Endpoint confirmed directly against the live API (no
// single docs page gave a fully consistent answer): a bogus lead id returns a clean 404
// "Lead not found" business-logic error, not a route-not-found, confirming this is the
// right URL and body shape.
export async function removeLeadFromSubsequence(leadId: string): Promise<void> {
  await instantlyRequest({
    method: 'POST',
    url: '/leads/subsequence/remove',
    data: { id: leadId },
  });
}

// When someone other than the lead wrote the reply (a principal forwarded us to a teacher, a
// colleague took over), Instantly still files it under the lead and marks the LEAD
// "Interested", which starts the campaign's follow-up subsequence. That subsequence then
// chases the lead, who has stepped out and never replies, so it never stops (Bloomsbury,
// Nov 13 and 20: "check back and see when you might be free" to the superintendent after
// she'd handed us to Kim, whom Katie was already scheduling). The conversation is with
// someone else now, and the agent follows up with them itself, so pull the lead out.
// Only the lead record in this campaign. Never throws: a failure just leaves things as
// they were before this existed.
export async function stopFollowUpsIfSomeoneElseReplied(campaignId: string, leadEmail: string, latestSender: string): Promise<void> {
  const sender = (latestSender || '').toLowerCase().trim();
  if (!sender || sender === leadEmail.toLowerCase().trim()) return;
  try {
    const lead = await findLeadByEmailAnyCampaign(leadEmail);
    if (!lead || lead.campaignId !== campaignId || !lead.subsequenceId) return;
    await removeLeadFromSubsequence(lead.id);
    console.log(`[instantly] ${sender} replied on ${leadEmail}'s thread: removed ${leadEmail} from follow-up subsequence ${lead.subsequenceId}`);
  } catch (err) {
    console.warn('[instantly] stopFollowUpsIfSomeoneElseReplied failed:', err instanceof Error ? err.message : String(err));
  }
}

// A lead's custom variables (they come back merged into `payload` — see
// checkAndMarkEmailProcessed). Empty object if the lead isn't found.
export async function getLeadVariables(campaign_id: string, lead_email: string): Promise<Record<string, string>> {
  const id = await findLeadIdByEmail(campaign_id, lead_email);
  if (!id) return {};
  const lead = await instantlyRequest<{ payload?: Record<string, string> }>({ method: 'GET', url: `/leads/${id}` });
  return lead.payload ?? {};
}

// First name on a sending account, e.g. "Katie" for katiek@gopeerteach.com. Checked live: the
// account lookup returns first_name/last_name, and an unknown address is a clean 404.
export async function getAccountFirstName(eaccount: string): Promise<string | null> {
  try {
    const acct = await instantlyRequest<{ first_name?: string }>({
      method: 'GET',
      url: `/accounts/${encodeURIComponent(eaccount)}`,
    });
    return acct.first_name?.trim() || null;
  } catch (err) {
    console.warn('[instantly] getAccountFirstName failed:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

export async function updateLeadVariables(
  lead_email: string,
  campaign_id: string,
  variables: Record<string, string>,
): Promise<void> {
  const id = await findLeadIdByEmail(campaign_id, lead_email);
  if (!id) {
    console.warn(
      `[instantly] updateLeadVariables: lead not found for ${lead_email}`,
    );
    return;
  }
  await instantlyRequest({
    method: 'PATCH',
    url: `/leads/${id}`,
    data: { custom_variables: variables },
  });
}

// Guards against processing the same inbound email twice — Instantly's webhook delivery
// isn't guaranteed exactly-once (a slow response, e.g. from a cold Vercel start before our
// handler even begins running, can make it treat a delivery as failed and retry), and
// nothing previously tracked which email_ids had already been handled. A real incident:
// the same reply got processed by two separate runs about 3 minutes apart, each of which
// independently booked a meeting — one silently (its own confirmation email failed), the
// other confirmed and visible, leaving two real, conflicting calendar invites for the same
// lead that a human had to notice and clean up by hand.
//
// Storage is a single lead custom_variable holding the most recently processed email_id —
// no separate store needed (there's no database in this project), self-limiting (one field,
// always overwritten, nothing to expire or clean up), and reuses infrastructure this
// pipeline already depends on. Returns true if this exact email_id was already processed
// (caller should skip it entirely) — false if it's new (and now marked, so a near-duplicate
// arriving moments later will see the mark). Fails OPEN on any read/write error: an
// idempotency check that can't confirm anything should never be the reason a real reply
// goes unanswered.
export async function checkAndMarkEmailProcessed(
  campaign_id: string,
  lead_email: string,
  email_id: string,
): Promise<boolean> {
  try {
    const id = await findLeadIdByEmail(campaign_id, lead_email);
    if (!id) return false;
    // Sent as `custom_variables` on write, but the API merges those directly into the
    // lead's `payload` object (the same bag firstName/lastName/state live in) rather than
    // returning a separate `custom_variables` field — confirmed empirically, not documented.
    const lead = await instantlyRequest<{ payload?: Record<string, string> }>({
      method: 'GET',
      url: `/leads/${id}`,
    });
    const existing = lead.payload ?? {};
    if (existing.last_processed_email_id === email_id) {
      return true;
    }
    await instantlyRequest({
      method: 'PATCH',
      url: `/leads/${id}`,
      data: { custom_variables: { last_processed_email_id: email_id } },
    });
    return false;
  } catch (err) {
    console.warn(
      '[instantly] checkAndMarkEmailProcessed failed, proceeding as if new:',
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}

export interface ThreadEmail {
  body: string;
  timestamp: string;
  isOutbound: boolean;
  from?: string;
  to?: string[];
  cc?: string[];
}

// Fetches the email thread for a lead. Falls back to empty array on any error.
// Our own sent emails come back from Instantly with only an HTML body (body.html, no
// body.text). Before 2026-11-19 they were dropped by the empty-body filter below, so the agents
// only ever saw the lead's messages; now the HTML is turned into text.
export async function fetchEmailThread(
  campaignId: string,
  leadEmail: string,
): Promise<ThreadEmail[]> {
  try {
    const res = await instantlyRequest<{ items?: any[]; data?: any[] }>({
      method: 'GET',
      url: '/emails',
      params: {
        campaign_id: campaignId,
        lead: leadEmail,
        limit: 20,
      },
    });
    const items: any[] = res.items ?? res.data ?? [];
    const emails = items
      .filter((e: any) => {
        // Safety: only include emails that belong to this lead
        const itemLead = (e.lead_email ?? e.lead ?? '').toLowerCase();
        const itemTo = (e.to_address ?? e.to ?? '').toLowerCase();
        const itemFrom = (e.from_address ?? e.from ?? '').toLowerCase();
        const target = leadEmail.toLowerCase();
        // If the API returns a lead_email field, use it strictly
        if (itemLead) return itemLead === target;
        // Otherwise accept if to or from matches (outbound = to, inbound = from)
        if (itemTo || itemFrom) return itemTo === target || itemFrom === target;
        // No address fields at all — include and let Claude sort it out
        return true;
      })
      .map((e: any) => {
        // Parse recipient lists: prefer the structured *_json arrays, fall back to CSV strings.
        const addrList = (json: any, csv: any): string[] => {
          if (Array.isArray(json)) {
            return json.map((r: any) => (r?.address ?? r?.email ?? '').toLowerCase().trim()).filter(Boolean);
          }
          if (typeof csv === 'string') {
            return csv.split(',').map((s) => s.toLowerCase().trim()).filter(Boolean);
          }
          return [];
        };
        const eaccount = (e.eaccount ?? '').toLowerCase().trim();
        const from = (e.from_address_email ?? e.from_address ?? e.from ?? '').toLowerCase().trim();
        // Direction: explicit flag if present, otherwise an email FROM our own account is outbound.
        const isOutbound =
          e.is_sent !== undefined || e.is_outbound !== undefined
            ? !!(e.is_sent ?? e.is_outbound)
            : !!(eaccount && from === eaccount);
        return {
          body: (
            e.body?.text || e.text || e.reply_text || e.email_text ||
            (typeof e.body?.html === 'string' ? htmlToText(e.body.html) : '')
          ).trim(),
          timestamp: e.timestamp ?? e.timestamp_email ?? e.created_at ?? e.date_created ?? '',
          isOutbound,
          from,
          to: addrList(e.to_address_json, e.to_address_email_list),
          cc: addrList(e.cc_address_json, e.cc_address_email_list),
        };
      })
      .filter((e) => e.body.length > 0)
      .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
    console.log(`[instantly] fetchEmailThread: ${emails.length} emails for ${leadEmail}`);
    return emails;
  } catch (err) {
    console.warn(
      '[instantly] fetchEmailThread failed, proceeding without thread:',
      err instanceof Error ? err.message : String(err),
    );
    return [];
  }
}

// Plain text from an email's HTML body: line breaks for block ends, tags dropped, the common
// entities decoded. Links keep their visible text (our links show the URL itself).
export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script|title|head)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// A campaign's name (for the CRM's "Channel Details"). null if it can't be read.
export async function getCampaignName(campaignId: string): Promise<string | null> {
  try {
    const res = await instantlyRequest<{ name?: string }>({ method: 'GET', url: `/campaigns/${encodeURIComponent(campaignId)}` });
    return res.name ?? null;
  } catch {
    return null;
  }
}
