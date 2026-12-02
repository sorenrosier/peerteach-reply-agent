import { runAgent, AgentResult, computeGuestEmails, replyRecipients, getBookingHost, BookingHost } from './agent';
import { replyToEmail, fetchEmailThread, stopFollowUpsIfSomeoneElseReplied, checkAndMarkEmailProcessed, findRecentHumanReply, getReleasedSlots } from './instantly';
import { bookMeeting } from './calendly';
import { bookSorenMeeting } from './sorenBooking';
import { deleteHoldsForLead, hasExistingHold, getHoldsForLead } from './googleCalendar';
import { envOptional, isAutoSendEnabled, isNewRuleAutoSendEnabled, isSorenBookingEnabled, SOREN_EMAIL } from './env';
import { releaseDisplacedHolds, restoreDisplacedHolds, notifyDisplacedLeads } from './displacement';
import { routeTeacherReply, isTeacherPersona } from './teacherAgent';
import { flagBookingsForRecheck } from './calendlySync';
import { renderLinks } from './linkFormat';
import { addForwardDemoLink } from './forwardDemo';
import {
  postAgentDraft,
  postAutoSentNotification,
  postEscalateNotification,
  postErrorNotification,
  postHardNoNotification,
  replySubject,
} from './slack';
import { InstantlyWebhookPayload } from './types';

// Books the meeting (if any) and sends the reply for a non-escalated draft with no human
// review. Mirrors what a human clicking "Send Reply" in Slack does — including releasing
// our own tentative hold BEFORE booking, since Calendly would otherwise reject the real
// booking as conflicting with our own placeholder (see api/slack-action.ts for the same
// fix on the human-click path).
async function autoSendDraft(payload: InstantlyWebhookPayload, result: AgentResult): Promise<void> {
  let releasedDisplaced: Awaited<ReturnType<typeof releaseDisplacedHolds>>['released'] = [];
  if (result.pendingBooking) {
    if (envOptional('GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON')) {
      try {
        await deleteHoldsForLead(payload.lead_email, payload.campaign_id, result.pendingBooking.host === 'soren' ? SOREN_EMAIL : undefined);
      } catch (err) {
        console.warn('[router] autoSendDraft: deleteHoldsForLead failed:', err instanceof Error ? err.message : String(err));
      }
    }
    // This booking takes a slot another lead was only tentatively offered: release their hold
    // first (Calendly would reject the booking over it), put it back if the booking fails.
    if (result.pendingBooking.displaces?.length) {
      const d = await releaseDisplacedHolds(result.pendingBooking.displaces);
      if (d.blockedReason) {
        await postEscalateNotification(
          payload,
          { classification: 'ESCALATE', confidence: 0, reasoning: `Auto-send: couldn't take the requested slot, ${d.blockedReason}. Handle manually.`, extractedInfo: {} },
          result.draft,
        );
        return;
      }
      releasedDisplaced = d.released;
    }
    try {
      if (result.pendingBooking.host === 'soren') {
        await bookSorenMeeting({
          startTime: result.pendingBooking.startTime,
          name: result.pendingBooking.name,
          email: result.pendingBooking.email,
          guests: result.pendingBooking.guests,
          timezone: result.pendingBooking.timezone,
          leadEmail: payload.lead_email,
          campaignId: payload.campaign_id,
          eaccount: payload.email_account,
          emailId: payload.email_id,
          subject: replySubject(payload.reply_subject || payload.email_subject || ''),
        });
      } else {
        await bookMeeting({
          startTime: result.pendingBooking.startTime,
          name: result.pendingBooking.name,
          email: result.pendingBooking.email,
          timezone: result.pendingBooking.timezone,
          guests: result.pendingBooking.guests,
        });
      }
      console.log('[router] autoSendDraft: booked', result.pendingBooking.startTime, `(host=${result.pendingBooking.host})`);
    } catch (err) {
      // Slot may no longer be available — do NOT send the confirmation. Escalate with
      // the drafted text still attached so a human can pick up from here.
      if (releasedDisplaced.length) await restoreDisplacedHolds(releasedDisplaced);
      await postEscalateNotification(
        payload,
        {
          classification: 'ESCALATE',
          confidence: 0,
          reasoning: `Auto-send: booking failed (${err instanceof Error ? err.message : String(err)}). Slot may no longer be available — handle manually.`,
          extractedInfo: {},
        },
        result.draft,
      );
      return;
    }
  }

  try {
    const rendered = renderLinks(result.draft!);
    await replyToEmail({
      reply_to_uuid: payload.email_id,
      eaccount: payload.email_account,
      subject: replySubject(payload.reply_subject || payload.email_subject || ''),
      body: { text: rendered.plainText, html: rendered.html },
      cc: result.ccEmails,
      stamp: { campaignId: payload.campaign_id, leadEmail: payload.lead_email },
    });
    console.log('[router] autoSendDraft: reply sent to', result.replyTo || payload.lead_email, result.ccEmails?.length ? `cc: ${result.ccEmails.join(', ')}` : '');
  } catch (err) {
    await postErrorNotification(payload, err, 'autoSendDraft: replyToEmail failed');
    return;
  }

  await postAutoSentNotification(payload, result);
  if (releasedDisplaced.length) await notifyDisplacedLeads(releasedDisplaced, payload.lead_email);
}

export async function routeReply(payload: InstantlyWebhookPayload): Promise<void> {
  console.log(`[router] lead=${payload.lead_email} campaign=${payload.campaign_id}`);

  // Instantly's webhook delivery isn't guaranteed exactly-once (a slow response — even a
  // cold Vercel start before this handler starts running, well before any of our own
  // processing — can make it treat a delivery as failed and retry). Checked and marked
  // FIRST, before anything else, so a near-duplicate delivery arriving moments later sees
  // the mark even if this run hasn't finished yet. A real incident: the same reply got
  // processed twice about 3 minutes apart, each run independently booking a meeting for
  // the same lead — one silently (its own confirmation email failed), leaving two real,
  // conflicting invites that a human had to notice and clean up by hand.
  if (await checkAndMarkEmailProcessed(payload.campaign_id, payload.lead_email, payload.email_id)) {
    console.log(`[router] duplicate delivery for email_id=${payload.email_id} — already processed, skipping`);
    return;
  }

  // A reply makes Instantly relabel the lead "Interested", undoing "Meeting booked" for anyone
  // who already booked. Flag their booking so the next calendar sweep marks it again. Never throws.
  if (process.env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON) await flagBookingsForRecheck(payload.lead_email);

  // Branch to the teacher-facing system BEFORE any of the admin/principal-specific logic
  // below runs (holds, booking, the demo-scheduling agent). Only a lead whose Persona field
  // itself says teacher branches; everything else, including a missing Persona, stays on the
  // existing path. (classifyAudience() was used here before, but its Role fallback calls any
  // non-admin title a teacher, e.g. "Math Coach" or "Counselor" — too broad for routing.)
  // Checked live against 133 real leads from the last 30 days before switching to persona:
  // 123 principals, 2 site admins, 1 teacher (an existing-user edge case).
  if (isTeacherPersona(payload)) {
    await routeTeacherReply(payload);
    return;
  }

  // Whether this lead already has an active hold on Soren's calendar — checked BEFORE the
  // stale-hold cleanup below wipes it out. This is what lets an already-in-flight
  // conversation finish even when Soren isn't accepting new bookings (SOREN_BOOKING_ENABLED
  // off): no manual exception list to maintain, it just naturally covers whoever's
  // mid-negotiation and stops applying once their hold is used or expires.
  let hadSorenHold = false;
  // The real ISO start times of any active holds for this lead, tagged by which calendar
  // they're on — read before the cleanup below wipes them, so the agent can ground a
  // "Tuesday works" style confirmation in the actual times it offered instead of having to
  // recompute the date from memory of an earlier email (see getHoldsForLead in
  // googleCalendar.ts for why this matters).
  let previousOfferedTimes: Array<{ startTime: string; host: BookingHost }> = [];
  if (envOptional('GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON')) {
    hadSorenHold = await hasExistingHold(payload.lead_email, payload.campaign_id, SOREN_EMAIL);
    const [katieHolds, sorenHolds] = await Promise.all([
      getHoldsForLead(payload.lead_email, payload.campaign_id),
      getHoldsForLead(payload.lead_email, payload.campaign_id, SOREN_EMAIL),
    ]);
    previousOfferedTimes = [
      ...katieHolds.map((h) => ({ ...h, host: 'katie' as BookingHost })),
      ...sorenHolds.map((h) => ({ ...h, host: 'soren' as BookingHost })),
    ];
  }

  // A new reply means any calendar holds from prior offers to this lead are now stale —
  // whatever they said (confirmed a time, asked for different times, or something else
  // entirely), clear them before the agent decides what's next. Fails open. Cleared on
  // both calendars since which one a prior message landed on isn't known yet here.
  if (envOptional('GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON')) {
    try {
      await deleteHoldsForLead(payload.lead_email, payload.campaign_id);
      await deleteHoldsForLead(payload.lead_email, payload.campaign_id, SOREN_EMAIL);
    } catch (err) {
      console.warn('[router] deleteHoldsForLead failed:', err instanceof Error ? err.message : String(err));
    }
  }

  // Fetch full email thread for context. Falls back to empty array on failure.
  const thread = await fetchEmailThread(payload.campaign_id, payload.lead_email);
  console.log(`[router] thread emails fetched: ${thread.length}`);

  // Times offered to this lead earlier that have since been given to someone else.
  const releasedSlots = await getReleasedSlots(payload.campaign_id, payload.lead_email);

  let result;
  try {
    result = await runAgent(payload, thread, {}, hadSorenHold, previousOfferedTimes, releasedSlots);
  } catch (err) {
    console.error('[router] agent threw:', err instanceof Error ? err.stack : String(err));
    try {
      await postErrorNotification(
        payload,
        err,
        'runAgent',
      );
    } catch {}
    return;
  }

  // A forwarded contact who may be a teacher gets a demo link of their own in the draft.
  result = await addForwardDemoLink(result, payload, thread);

  console.log(`[router] agent action=${result.action} booked=${result.booked ?? false}`);

  // Someone else wrote (a forward, a colleague): stop Instantly's follow-ups to the lead.
  // Done after the agent run on purpose: Instantly enrolls the lead 15-35s after the reply
  // arrives, so checking any earlier can find nothing to remove. Checked again on Slack Send.
  await stopFollowUpsIfSomeoneElseReplied(payload.campaign_id, payload.lead_email, replyRecipients(thread, payload).to);

  // Deterministic safety net: until CC/loop-in handling is fully validated in production,
  // force human review for ANY reply where someone besides us and the primary lead is on
  // the thread — regardless of what the model decided. Detection is code-based (thread
  // to/cc data via computeGuestEmails), not left to the model, since misjudging exactly
  // this situation is what caused a real incident (wrong-recipient reply, asking for a
  // contact who was already on the thread).
  if (result.action === 'draft' && result.draft) {
    const loopedIn = computeGuestEmails(thread, payload);
    if (loopedIn.length > 0) {
      let reason = `Loop-in detected on thread (${loopedIn.join(', ')}) — escalating for human review until CC handling is fully validated.`;

      // If a booking is about to happen, call out specifically whether the chosen
      // Calendly invitee actually matches who's been corresponding — this exact mismatch
      // (booked under the original cold-email contact instead of whoever actually took
      // over and confirmed) has already caused a real no-show.
      if (result.pendingBooking) {
        const latestInbound = [...thread].reverse().find((e) => !e.isOutbound);
        const activeSender = (latestInbound?.from || '').toLowerCase().trim();
        const bookedEmail = result.pendingBooking.email.toLowerCase().trim();
        if (activeSender && activeSender !== bookedEmail) {
          reason = `BOOKING IDENTITY CHECK: about to book the meeting under ${bookedEmail}, but the most recent message on this thread came from ${activeSender} — confirm this is the right person before sending, or the invite/reminders will go to the wrong contact. (${reason})`;
        }
      }

      console.log(`[router] loop-in detected (${loopedIn.join(', ')}) — forcing escalation`);
      const forcedEscalation: AgentResult = {
        action: 'escalate',
        reason,
        draft: result.draft,
        // The email's own recipients, not the Calendly guest list (which drops the lead).
        ccEmails: replyRecipients(thread, payload).cc,
        replyTo: replyRecipients(thread, payload).to,
        // Preserve the prepared booking so a human clicking Send on the escalated card
        // still actually books the meeting, rather than sending a confirmation for
        // nothing — dropping this here was a real bug found in a later audit.
        pendingBooking: result.pendingBooking,
      };
      result = forcedEscalation;
    }
  }

  // Deterministic: Kreg's and Soren's inbox threads book onto Soren's calendar (not
  // Katie's), but only while he's actually accepting bookings this week — or this specific
  // lead already had a hold on his calendar (an already-in-flight conversation, allowed to
  // finish). With the toggle off and no existing hold, there is no valid calendar to
  // schedule against for these inboxes — Katie is intentionally excluded as a fallback —
  // so force human review rather than letting the model improvise or a confusing tool
  // response happen.
  if (result.action === 'draft' && result.draft) {
    if (getBookingHost(payload.email_account) === 'soren' && !isSorenBookingEnabled() && !hadSorenHold) {
      console.log('[router] Soren-booking is off and this thread routes to his calendar — forcing escalation');
      const forced: AgentResult = {
        action: 'escalate',
        reason: 'Soren is not accepting new bookings this week (SOREN_BOOKING_ENABLED is off) and this lead had no existing hold on his calendar — this inbox routes to his calendar, not Katie\'s, so it needs manual scheduling until he turns it back on.',
        draft: result.draft,
        ccEmails: result.ccEmails,
        replyTo: result.replyTo,
        pendingBooking: result.pendingBooking,
      };
      result = forced;
    }
  }

  try {
    switch (result.action) {
      case 'no_reply':
        console.log(`[router] no_reply — silent`);
        return;

      case 'ooo':
        console.log(`[router] ooo return=${result.returnDate ?? 'unknown'}`);
        return;

      case 'hard_no':
        await postHardNoNotification(payload);
        return;

      case 'escalate':
        await postEscalateNotification(
          payload,
          {
            classification: 'ESCALATE',
            confidence: 0,
            reasoning: result.reason ?? 'Agent escalated',
            extractedInfo: {},
          },
          result.draft,
          result.ccEmails,
          result.pendingBooking,
          result.replyTo,
        );
        return;

      case 'draft':
        if (!result.draft) {
          await postEscalateNotification(payload, {
            classification: 'ESCALATE',
            confidence: 0,
            reasoning: 'Agent returned empty draft',
            extractedInfo: {},
          });
          return;
        }
        if (isAutoSendEnabled()) {
          // New-rule emails wait for a human until they've been watched working: a booking that
          // takes a slot held for another lead, and any reply to a lead whose offered time was
          // given away (they may be accepting a time that's gone). One switch lifts this:
          // NEW_RULE_EMAILS_AUTO_SEND_ENABLED.
          const newRuleReason = result.pendingBooking?.displaces?.length
            ? 'Slot override: this booking takes a time that was only tentatively held for another lead (they will be told after you Send).'
            : releasedSlots.length
              ? 'This lead was previously offered a time that has since been given to someone else. Check the reply handles that right (taken slot, different time, calendar link).'
              : '';
          if (newRuleReason && !isNewRuleAutoSendEnabled()) {
            await postEscalateNotification(
              payload,
              { classification: 'ESCALATE', confidence: 0, reasoning: newRuleReason, extractedInfo: {} },
              result.draft,
              result.ccEmails,
              result.pendingBooking,
              result.replyTo,
            );
            return;
          }
          // If a teammate has been writing to this lead by hand, don't auto-send over them:
          // hold the draft for one-click review instead (same card as any escalation, draft
          // attached). The agent can't know a human is mid-conversation, and in real
          // threads this produced doubled replies and an auto-reply contradicting a time
          // the human had just confirmed. Only affects threads a human recently touched.
          const humanReply = await findRecentHumanReply(payload.campaign_id, payload.lead_email);
          if (humanReply) {
            const ago = humanReply.minutesAgo >= 120 ? `${Math.round(humanReply.minutesAgo / 60)} hours` : `${humanReply.minutesAgo} min`;
            console.log(`[router] holding auto-send for ${payload.lead_email}: teammate replied ${ago} ago`);
            await postEscalateNotification(
              payload,
              {
                classification: 'ESCALATE',
                confidence: 0,
                reasoning: `A teammate wrote to this lead ${ago} ago ("${humanReply.preview}"). Holding the agent's draft for your review instead of auto-sending, so it doesn't cross or contradict what they said.`,
                extractedInfo: {},
              },
              result.draft,
              result.ccEmails,
              result.pendingBooking,
              result.replyTo,
            );
            return;
          }
          await autoSendDraft(payload, result);
          return;
        }
        await postAgentDraft(payload, result);
        return;
    }
  } catch (err) {
    console.error('[router] unhandled error routing result:', err instanceof Error ? err.stack : String(err));
    try {
      await postErrorNotification(payload, err, 'routeReply');
    } catch {}
  }
}
