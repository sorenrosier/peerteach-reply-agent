import type { VercelRequest, VercelResponse } from '@vercel/node';
import { waitUntil } from '@vercel/functions';
import crypto from 'crypto';
import { env, envOptional, validateEnv, SOREN_EMAIL } from '../src/env';
import { replyToEmail, claimCardSend, stopFollowUpsIfSomeoneElseReplied } from '../src/instantly';
import { bookMeeting } from '../src/calendly';
import { bookSorenMeeting } from '../src/sorenBooking';
import { deleteHoldsForLead, updateEventReminderStatus } from '../src/googleCalendar';
import { renderLinks } from '../src/linkFormat';
import { updateViaResponseUrl, notifyClickerViaResponseUrl } from '../src/slack';
import { releaseDisplacedHolds, restoreDisplacedHolds, notifyDisplacedLeads } from '../src/displacement';
import { SendReplyButtonValue, SlackActionPayload } from '../src/types';
import { applyLapseNudgeEdit, handleLapseNudgeAction, isLapseNudgeAction, isLapseNudgeModal, lapseNudgeEditErrors } from '../src/lapseNudgeActions';
import { ACTION as LAPSE_NUDGE_ACTION } from '../src/lapseNudgeRules';

// A human decided what happens with this lead — clear any tentative calendar holds from
// prior proposals regardless of the outcome (sent, edited elsewhere, or skipped). Fails
// open. Clears both calendars unconditionally rather than threading "which host" through
// every call site — a release on the calendar that has nothing to release is a harmless no-op.
async function releaseHolds(leadEmail: string, campaignId: string): Promise<void> {
  if (!envOptional('GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON')) return;
  try {
    await deleteHoldsForLead(leadEmail, campaignId);
    await deleteHoldsForLead(leadEmail, campaignId, SOREN_EMAIL);
  } catch (err) {
    console.warn('[slack-action] releaseHolds failed:', err instanceof Error ? err.message : String(err));
  }
}

// Disable Vercel's automatic body parser. Slack signs the RAW request body, so we must
// read the bytes ourselves before anything consumes the stream — otherwise the signature
// can never be verified and every button click 401s.
export const config = {
  api: {
    bodyParser: false,
  },
};

// Read the raw request body straight off the stream. The body parser is disabled (see
// `config` above), so the stream is intact here.
async function getRawBody(req: VercelRequest): Promise<string> {
  // If something upstream already buffered the raw body, use it.
  const raw = (req as any).rawBody ?? (req as any)._body;
  if (raw) return typeof raw === 'string' ? raw : raw.toString('utf8');

  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => { data += chunk; });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function verifySlackSignature(
  signingSecret: string,
  rawBody: string,
  timestamp: string,
  signature: string,
): boolean {
  if (!timestamp || !signature) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return false;
  if (Math.abs(Date.now() / 1000 - ts) > 60 * 5) return false;

  const base = `v0:${timestamp}:${rawBody}`;
  const hmac = crypto.createHmac('sha256', signingSecret).update(base).digest('hex');
  const expected = `v0=${hmac}`;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// Slack sends interactive payloads as application/x-www-form-urlencoded with a single
// `payload` field holding a JSON string. With the body parser disabled we parse the raw
// body ourselves so the exact bytes used for signature verification are reused here.
function parsePayload(rawBody: string): SlackActionPayload | null {
  let payloadStr: string | null = null;
  try {
    payloadStr = new URLSearchParams(rawBody).get('payload');
  } catch {
    payloadStr = null;
  }
  if (!payloadStr) return null;
  try {
    return JSON.parse(payloadStr) as SlackActionPayload;
  } catch {
    return null;
  }
}

export default async function handler(
  req: VercelRequest,
  res: VercelResponse,
): Promise<void> {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  try {
    validateEnv();
  } catch (err) {
    res.status(500).json({ error: 'Server misconfigured', detail: (err as Error).message });
    return;
  }

  const timestamp = (req.headers['x-slack-request-timestamp'] || '').toString();
  const signature = (req.headers['x-slack-signature'] || '').toString();
  const signingSecret = env('SLACK_SIGNING_SECRET');
  const rawBody = await getRawBody(req);

  console.log('[slack-action] rawBody length:', rawBody.length, 'timestamp:', timestamp);

  if (!verifySlackSignature(signingSecret, rawBody, timestamp, signature)) {
    console.warn('[slack-action] invalid signature, rawBody length:', rawBody.length);
    res.status(401).json({ error: 'Invalid Slack signature' });
    return;
  }

  const payload = parsePayload(rawBody);

  // The edit window of a check-in card (src/lapseNudgeActions.ts) was submitted. It has no
  // `actions`, so it is handled before the check below. An empty 200 closes the window.
  if (payload && isLapseNudgeModal(payload)) {
    const errors = lapseNudgeEditErrors(payload);
    if (errors) {
      res.status(200).json({ response_action: 'errors', errors });
      return;
    }
    waitUntil(applyLapseNudgeEdit(payload).catch((err) => {
      console.error('[slack-action] check-in edit failed', err instanceof Error ? err.stack : String(err));
    }));
    res.status(200).end();
    return;
  }

  if (!payload || !Array.isArray(payload.actions) || payload.actions.length === 0) {
    console.warn('[slack-action] invalid payload', rawBody.slice(0, 200));
    res.status(400).json({ error: 'Invalid Slack payload' });
    return;
  }

  // Buttons on a check-in card: their own handler, nothing shared with the reply cards below.
  if (isLapseNudgeAction(payload.actions[0].action_id)) {
    const action = payload.actions[0];
    const work = handleLapseNudgeAction(action, payload).catch(async (err) => {
      console.error('[slack-action] check-in action failed', err instanceof Error ? err.stack : String(err));
      await notifyClickerViaResponseUrl(
        payload.response_url,
        `:warning: Something went wrong with that click (${err instanceof Error ? err.message : String(err)}). Check the card and Close before clicking again.`,
      );
    });
    // Edit opens a window, and Slack only allows that within 3 seconds of the click: do it
    // before answering. Everything else runs in the background like the reply cards.
    if (action.action_id === LAPSE_NUDGE_ACTION.edit) await work; else waitUntil(work);
    res.status(200).end();
    return;
  }

  // Acknowledge Slack IMMEDIATELY (within its 3-second window) so it doesn't time out,
  // show the user an error, or re-deliver the click. A Send that books a meeting AND sends
  // the reply takes longer than 3s (Calendly + Instantly), so we do that work in the
  // background via waitUntil and report the result by editing the message via response_url.
  const work = processAction(payload.actions[0], payload).catch(async (err) => {
    console.error(
      '[slack-action] processAction failed',
      err instanceof Error ? err.stack : String(err),
    );
    try {
      await updateViaResponseUrl(
        payload.response_url,
        `:warning: Action failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } catch {}
  });
  // Keep the function alive until the background work finishes (up to maxDuration).
  waitUntil(work);

  res.status(200).end();
}

export async function processAction(
  action: SlackActionPayload['actions'][number],
  payload: SlackActionPayload,
): Promise<void> {
  const now = new Date().toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
  });

  switch (action.action_id) {
    case 'send_reply': {
      let parsed: SendReplyButtonValue;
      try {
        parsed = JSON.parse(action.value);
      } catch {
        await updateViaResponseUrl(
          payload.response_url,
          ':warning: Could not parse button payload — open Unibox to send manually.',
        );
        return;
      }
      // Claim this card BEFORE booking or sending, so a double click, or a click from a Slack
      // client still showing the old buttons, can't book or send twice. Keyed on the button's
      // own value, so a different card replying to the same email (e.g. a reminder) isn't blocked.
      const cardKey = crypto.createHash('sha256').update(action.value).digest('hex').slice(0, 16);
      const claim = await claimCardSend(parsed.campaign_id, parsed.lead_email, cardKey);
      if (claim.status === 'already_claimed') {
        const when = new Date(claim.at * 1000).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Los_Angeles' });
        console.warn(`[slack-action] duplicate Send ignored for ${parsed.lead_email} card=${cardKey} (claimed ${claim.at})`);
        await notifyClickerViaResponseUrl(
          payload.response_url,
          `:information_source: Already sent (or sending) for ${parsed.lead_email}, approved at ${when} PT. This click was ignored. If the lead didn't get it, send from Unibox.`,
        );
        return;
      }
      if (claim.status === 'error') {
        console.warn(`[slack-action] send claim failed for ${parsed.lead_email} card=${cardKey}: ${claim.reason}`);
        await notifyClickerViaResponseUrl(
          payload.response_url,
          `:warning: Couldn't confirm this reply wasn't already sent (${claim.reason}). Nothing was sent. Click Send again in a minute, or send from Unibox.`,
        );
        return;
      }
      const clickerTag = payload.user?.id ? `<@${payload.user.id}>` : 'a teammate';
      await updateViaResponseUrl(
        payload.response_url,
        `:hourglass_flowing_sand: Sending to ${parsed.lead_email}… (approved at ${now} by ${clickerTag})`,
      );
      // Book the meeting FIRST (only happens on this affirmative Send — never on Skip).
      // If booking fails (e.g. the slot was taken since the draft was created), do NOT send
      // the confirmation reply — surface the failure so a human can handle it.
      if (parsed.booking) {
        // Release our OWN tentative hold on this slot BEFORE booking — our hold shows as
        // busy on the relevant calendar, and Calendly checks that same calendar for
        // conflicts, so leaving it in place makes Calendly reject the real booking as
        // unavailable (it thinks the slot is already taken, by us). Clearing it first lets
        // the real booking go through, which then re-occupies the slot as an actual meeting.
        await releaseHolds(parsed.lead_email, parsed.campaign_id);
        // If this booking takes a slot another lead was only tentatively offered, release their
        // hold too (same reason: Calendly would reject the booking over it). Refuses if that
        // lead confirmed the time while this card sat in review.
        let releasedDisplaced: Awaited<ReturnType<typeof releaseDisplacedHolds>>['released'] = [];
        if (parsed.booking.displaces?.length) {
          const d = await releaseDisplacedHolds(parsed.booking.displaces);
          if (d.blockedReason) {
            await updateViaResponseUrl(
              payload.response_url,
              `:warning: Could not give this lead the requested time: ${d.blockedReason}. Reply NOT sent — please handle manually in Unibox.`,
            );
            return;
          }
          releasedDisplaced = d.released;
        }
        try {
          if (parsed.booking.host === 'soren') {
            await bookSorenMeeting({
              startTime: parsed.booking.startTime,
              name: parsed.booking.name,
              email: parsed.booking.email,
              guests: parsed.booking.guests,
              timezone: parsed.booking.timezone,
              leadEmail: parsed.lead_email,
              campaignId: parsed.campaign_id,
              eaccount: parsed.eaccount,
              emailId: parsed.email_id,
              subject: parsed.subject,
            });
          } else {
            await bookMeeting({
              startTime: parsed.booking.startTime,
              name: parsed.booking.name,
              email: parsed.booking.email,
              timezone: parsed.booking.timezone,
              guests: parsed.booking.guests,
            });
          }
          console.log('[slack-action] booked on send:', parsed.booking.startTime, `host=${parsed.booking.host}`, 'guests:', parsed.booking.guests.join(', ') || 'none');
          // The slot is now really this lead's: tell whoever it was offered to before.
          if (releasedDisplaced.length) await notifyDisplacedLeads(releasedDisplaced, parsed.booking.name || parsed.lead_email);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (releasedDisplaced.length) await restoreDisplacedHolds(releasedDisplaced);
          await updateViaResponseUrl(
            payload.response_url,
            `:warning: Could not book the meeting (\`${msg}\`). The slot may no longer be available. Reply NOT sent — please handle manually in Unibox.`,
          );
          return;
        }
      }
      try {
        const rendered = renderLinks(parsed.body_text);
        await replyToEmail({
          reply_to_uuid: parsed.email_id,
          eaccount: parsed.eaccount,
          subject: parsed.subject,
          body: { text: rendered.plainText, html: rendered.html },
          cc: parsed.cc,
          stamp: parsed.lead_email && parsed.campaign_id ? { campaignId: parsed.campaign_id, leadEmail: parsed.lead_email } : undefined,
        });
        if (parsed.calendar_event_id) {
          await updateEventReminderStatus(
            parsed.calendar_event_id,
            'sent',
            parsed.calendar_host === 'soren' ? SOREN_EMAIL : undefined,
          );
        }
        // Replying to someone other than the lead (a forward, a colleague): make sure Instantly's
        // follow-up subsequence isn't still chasing the lead. Never throws.
        if (parsed.to && parsed.lead_email && parsed.campaign_id) {
          await stopFollowUpsIfSomeoneElseReplied(parsed.campaign_id, parsed.lead_email, parsed.to);
        }
        const userTag = payload.user?.id ? `<@${payload.user.id}>` : 'a teammate';
        await updateViaResponseUrl(
          payload.response_url,
          `:white_check_mark: Reply sent at ${now} by ${userTag}`,
          [
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: `:white_check_mark: *Reply sent* at ${now} by ${userTag}\n\n*To:* ${parsed.to || parsed.lead_email}${parsed.cc && parsed.cc.length ? `\n*Cc:* ${parsed.cc.join(', ')}` : ''}\n\n>>> ${parsed.body_text.slice(0, 1500)}`,
              },
            },
          ],
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await updateViaResponseUrl(
          payload.response_url,
          `:warning: Failed to send reply: \`${msg}\` — open Unibox to send manually.`,
        );
      }
      return;
    }

    case 'edit_send': {
      // Manual takeover in Unibox — we do NOT auto-book here, because the human may change
      // the time while editing. If the reply confirms a meeting, warn them to book it.
      let editParsed: Partial<SendReplyButtonValue> = {};
      try {
        editParsed = JSON.parse(action.value) as Partial<SendReplyButtonValue>;
      } catch {}
      const hasBooking = !!editParsed.booking;
      // Only release holds if this draft was confirming a specific booking — a plain
      // "offering times" draft being edited should keep its holds, same as Send Reply.
      if (hasBooking && editParsed.lead_email && editParsed.campaign_id) {
        await releaseHolds(editParsed.lead_email, editParsed.campaign_id);
      }
      const bookVia = editParsed.booking?.host === 'soren' ? "on Soren's calendar" : 'in Calendly';
      const note = hasBooking
        ? ` :warning: This reply confirms a meeting that is NOT booked yet. Book it ${bookVia} manually, or use *Send Reply* to auto-book.`
        : '';
      await updateViaResponseUrl(
        payload.response_url,
        `:pencil2: Opened in Unibox for manual edit at ${now}.${note}`,
      );
      return;
    }

    case 'skip': {
      try {
        const skipParsed = JSON.parse(action.value) as {
          lead_email?: string;
          campaign_id?: string;
          calendar_event_id?: string;
          calendar_host?: 'katie' | 'soren';
        };
        if (skipParsed.lead_email && skipParsed.campaign_id) {
          await releaseHolds(skipParsed.lead_email, skipParsed.campaign_id);
        }
        if (skipParsed.calendar_event_id) {
          await updateEventReminderStatus(
            skipParsed.calendar_event_id,
            'skipped',
            skipParsed.calendar_host === 'soren' ? SOREN_EMAIL : undefined,
          );
        }
      } catch {}
      const userTag = payload.user?.id ? `<@${payload.user.id}>` : 'a teammate';
      await updateViaResponseUrl(
        payload.response_url,
        `:next_track_button: Skipped at ${now} by ${userTag}`,
      );
      return;
    }

    case 'open_unibox':
      return;

    default:
      console.warn('[slack-action] unknown action_id:', action.action_id);
      return;
  }
}
