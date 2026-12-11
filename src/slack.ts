import { WebClient } from '@slack/web-api';
import axios from 'axios';
import { env, envOptional } from './env';
import { renderLinks } from './linkFormat';
import {
  AgentResult,
  ClassificationResult,
  InstantlyWebhookPayload,
  ReplyClassification,
  SendReplyButtonValue,
} from './types';

let _client: WebClient | null = null;
function client(): WebClient {
  if (!_client) _client = new WebClient(env('SLACK_BOT_TOKEN'));
  return _client;
}

const HEADER_BY_CLASS: Record<ReplyClassification, string> = {
  SCHEDULING: ':calendar: Scheduling — needs approval',
  SOFT_YES: ':thinking_face: Soft Yes — needs approval',
  REFERRED: ':arrow_right: Referred — needs approval',
  WRONG_PERSON: ':no_entry_sign: Wrong Person — needs approval',
  SOFT_NO: ':wave: Soft No — auto-handled',
  HARD_NO: ':no_entry: Unsubscribe request — sequence stopped',
  OOO: ':palm_tree: Out of office',
  NO_REPLY: ':white_check_mark: No reply needed',
  ESCALATE: ':rotating_light: Escalation — human review required',
};

function prospectSummary(payload: InstantlyWebhookPayload): string {
  const name =
    [payload.firstName, payload.lastName].filter(Boolean).join(' ') || '(no name)';
  const role = payload.Role || '(no role)';
  const school =
    payload.School ||
    payload['School/District Nickname'] ||
    payload['District Name'] ||
    '(no school)';
  return `*${name}* — ${role} @ ${school}\n<mailto:${payload.lead_email}|${payload.lead_email}> · Campaign: _${payload.campaign_name}_`;
}

function quoteBlock(text: string, max = 1500): string {
  const t = (text || '').trim();
  const truncated = t.length > max ? t.slice(0, max) + '…' : t;
  return truncated
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n');
}

function uniboxButton(payload: InstantlyWebhookPayload) {
  return {
    type: 'button',
    text: { type: 'plain_text', text: 'Open in Unibox', emoji: true },
    url: payload.unibox_url,
    action_id: 'open_unibox',
  };
}

// `channel` is for reports that have their own channel. If posting there fails (the bot was never
// invited, the ID is wrong) the message goes to the main channel instead, so it is never lost.
async function postMessage(blocks: any[], fallbackText: string, channel?: string, threadTs?: string): Promise<string | undefined> {
  if (threadTs) {
    // A reply in a thread: only where its parent is. The parent may have fallen back to the main
    // channel, so that is tried second. No webhook fallback (it can't post into a thread).
    for (const ch of [...new Set([channel || env('SLACK_CHANNEL_ID'), env('SLACK_CHANNEL_ID')])]) {
      try {
        const res = await client().chat.postMessage({ channel: ch, thread_ts: threadTs, text: fallbackText, blocks });
        return res.ts as string | undefined;
      } catch (err) {
        console.error(`[slack] thread reply in ${ch} failed:`, err instanceof Error ? err.message : String(err));
      }
    }
    return undefined;
  }
  if (channel && channel !== env('SLACK_CHANNEL_ID')) {
    try {
      const res = await client().chat.postMessage({ channel, text: fallbackText, blocks });
      return res.ts as string | undefined;
    } catch (err) {
      console.error(`[slack] postMessage to ${channel} failed, using the main channel:`, err instanceof Error ? err.message : String(err));
    }
  }
  try {
    const res = await client().chat.postMessage({
      channel: env('SLACK_CHANNEL_ID'),
      text: fallbackText,
      blocks,
    });
    return res.ts as string | undefined;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[slack] postMessage failed:', msg);
    // best-effort fallback to incoming webhook if configured
    const hook = envOptional('SLACK_WEBHOOK_URL');
    if (hook) {
      try {
        await axios.post(hook, { text: fallbackText, blocks });
      } catch (e) {
        console.error(
          '[slack] webhook fallback also failed:',
          e instanceof Error ? e.message : String(e),
        );
      }
    }
    return undefined;
  }
}

export function replySubject(subject: string): string {
  const s = subject.trim();
  return /^re:/i.test(s) ? s : `Re: ${s}`;
}

// Which calendar a pending booking targets — shown on approval cards so reviewers aren't
// surprised by which calendar/inbox actually gets the meeting.
function hostLabel(host: 'katie' | 'soren'): string {
  return host === 'soren' ? "Soren's calendar" : "Katie's calendar";
}

// Human-readable booking time for the Slack approval card, in the prospect's timezone.
export function formatBookingTime(startTimeIso: string, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
      timeZone: timezone || 'America/New_York',
    }).format(new Date(startTimeIso));
  } catch {
    return startTimeIso;
  }
}

export async function postForHumanApproval(
  payload: InstantlyWebhookPayload,
  classification: ClassificationResult,
  draftReply: string,
): Promise<void> {
  const buttonValue: SendReplyButtonValue = {
    email_id: payload.email_id,
    eaccount: payload.email_account,
    subject: replySubject(payload.reply_subject || payload.email_subject || ''),
    body_text: draftReply,
    lead_email: payload.lead_email,
    campaign_id: payload.campaign_id,
  };

  const valueStr = JSON.stringify(buttonValue);
  // Slack action value limit is 2000 chars. Truncate body if needed.
  let finalValue = valueStr;
  if (valueStr.length > 1900) {
    const overhead = valueStr.length - buttonValue.body_text.length;
    const room = 1900 - overhead - 20;
    const truncatedBody = buttonValue.body_text.slice(0, Math.max(0, room));
    finalValue = JSON.stringify({ ...buttonValue, body_text: truncatedBody });
  }

  const skipValue = JSON.stringify({
    email_id: payload.email_id,
    lead_email: payload.lead_email,
    campaign_id: payload.campaign_id,
  });

  const blocks: any[] = [
    {
      type: 'header',
      text: {
        type: 'plain_text',
        text: HEADER_BY_CLASS[classification.classification],
        emoji: true,
      },
    },
    { type: 'section', text: { type: 'mrkdwn', text: prospectSummary(payload) } },
    { type: 'divider' },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*Draft reply (from ${payload.email_account}):*\n${quoteBlock(draftReply, 2500)}`,
      },
    },
    {
      type: 'actions',
      block_id: 'reply_actions',
      elements: [
        {
          type: 'button',
          style: 'primary',
          text: { type: 'plain_text', text: ':white_check_mark: Send Reply', emoji: true },
          action_id: 'send_reply',
          value: finalValue,
        },
        {
          type: 'button',
          text: { type: 'plain_text', text: ':pencil2: Edit & Send', emoji: true },
          action_id: 'edit_send',
          value: skipValue,
          url: payload.unibox_url,
        },
        {
          type: 'button',
          style: 'danger',
          text: { type: 'plain_text', text: ':x: Skip', emoji: true },
          action_id: 'skip',
          value: skipValue,
        },
        uniboxButton(payload),
      ],
    },
    { type: 'divider' },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*Their reply:*\n${quoteBlock(payload.reply_text || payload.reply_text_snippet || '')}`,
      },
    },
    {
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: `Classifier confidence: *${classification.confidence.toFixed(2)}* · ${classification.reasoning}`,
        },
      ],
    },
  ];

  await postMessage(
    blocks,
    `${HEADER_BY_CLASS[classification.classification]} from ${payload.lead_email}`,
  );
}

// "Goes to" line for an approval or sent card: the real To (Instantly replies to the sender of
// the email being answered, which can be a principal, not the lead) and the cc list.
function recipientsLine(payload: InstantlyWebhookPayload, ccEmails?: string[], replyTo?: string, verb = 'Will send'): string {
  const to = replyTo || payload.lead_email;
  const notLead = to.toLowerCase() !== (payload.lead_email || '').toLowerCase();
  return `:link: *${verb} to:* ${to}${notLead ? ' _(not the lead: they wrote last)_' : ''}${ccEmails && ccEmails.length ? `  ·  *cc:* ${ccEmails.join(', ')}` : ''}`;
}

export async function postEscalateNotification(
  payload: InstantlyWebhookPayload,
  classification: ClassificationResult,
  suggestedReply?: string,
  ccEmails?: string[],
  pendingBooking?: AgentResult['pendingBooking'],
  replyTo?: string,
): Promise<void> {
  const blocks: any[] = [
    {
      type: 'header',
      text: { type: 'plain_text', text: HEADER_BY_CLASS.ESCALATE, emoji: true },
    },
    { type: 'section', text: { type: 'mrkdwn', text: prospectSummary(payload) } },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*Full reply:*\n${quoteBlock(payload.reply_text || payload.reply_text_snippet || '', 2500)}`,
      },
    },
  ];

  const actionsElements: any[] = [];

  if (suggestedReply && suggestedReply.trim()) {
    const buttonValue: SendReplyButtonValue = {
      email_id: payload.email_id,
      eaccount: payload.email_account,
      subject: replySubject(payload.reply_subject || payload.email_subject || ''),
      body_text: suggestedReply,
      lead_email: payload.lead_email,
      campaign_id: payload.campaign_id,
      ...(ccEmails && ccEmails.length ? { cc: ccEmails } : {}),
      ...(replyTo ? { to: replyTo } : {}),
      ...(pendingBooking ? { booking: pendingBooking } : {}),
    };
    const valueStr = JSON.stringify(buttonValue);
    let finalValue = valueStr;
    if (valueStr.length > 1900) {
      const overhead = valueStr.length - buttonValue.body_text.length;
      const room = 1900 - overhead - 20;
      finalValue = JSON.stringify({ ...buttonValue, body_text: buttonValue.body_text.slice(0, Math.max(0, room)) });
    }
    const skipValue = JSON.stringify({
      email_id: payload.email_id,
      lead_email: payload.lead_email,
      campaign_id: payload.campaign_id,
    });

    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: `*Suggested reply (needs human review before sending):*\n${quoteBlock(renderLinks(suggestedReply).slackMrkdwn, 2500)}` },
    });

    if (pendingBooking) {
      blocks.push({
        type: 'context',
        elements: [{ type: 'mrkdwn', text: `:calendar: *Will book on Send (${hostLabel(pendingBooking.host)}):* ${formatBookingTime(pendingBooking.startTime, pendingBooking.timezone)}${pendingBooking.guests.length ? `  ·  guests: ${pendingBooking.guests.join(', ')}` : ''}` }],
      });
    }

    if (pendingBooking?.displaces?.length) {
      blocks.push({
        type: 'context',
        elements: [{ type: 'mrkdwn', text: `:arrows_counterclockwise: *Takes this time from:* ${pendingBooking.displaces.map((d) => d.leadName || d.leadEmail).join(', ')} (an offer they hadn't accepted). They get a separate approval card to be told after you Send.` }],
      });
    }

    if ((ccEmails && ccEmails.length) || (replyTo && replyTo.toLowerCase() !== payload.lead_email.toLowerCase())) {
      blocks.push({
        type: 'context',
        elements: [{ type: 'mrkdwn', text: recipientsLine(payload, ccEmails, replyTo, 'On Send, goes') }],
      });
    }

    actionsElements.push(
      {
        type: 'button',
        style: 'primary',
        text: { type: 'plain_text', text: ':white_check_mark: Send Reply', emoji: true },
        action_id: 'send_reply',
        value: finalValue,
      },
      {
        type: 'button',
        text: { type: 'plain_text', text: ':pencil2: Edit & Send', emoji: true },
        action_id: 'edit_send',
        value: skipValue,
        url: payload.unibox_url,
      },
      {
        type: 'button',
        style: 'danger',
        text: { type: 'plain_text', text: ':x: Skip', emoji: true },
        action_id: 'skip',
        value: skipValue,
      },
    );
  }

  actionsElements.push(uniboxButton(payload));

  blocks.push(
    {
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: `Why: ${classification.reasoning} (confidence ${classification.confidence.toFixed(2)})`,
        },
      ],
    },
    { type: 'actions', elements: actionsElements },
  );

  await postMessage(blocks, `Escalation from ${payload.lead_email}`);
}

export async function postSoftNoNotification(
  payload: InstantlyWebhookPayload,
  autoReplySent: string,
): Promise<void> {
  const blocks: any[] = [
    {
      type: 'header',
      text: { type: 'plain_text', text: HEADER_BY_CLASS.SOFT_NO, emoji: true },
    },
    { type: 'section', text: { type: 'mrkdwn', text: prospectSummary(payload) } },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*Their reply:*\n${quoteBlock(payload.reply_text_snippet || payload.reply_text || '', 600)}`,
      },
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*Auto-reply sent:*\n${quoteBlock(autoReplySent, 600)}`,
      },
    },
    { type: 'actions', elements: [uniboxButton(payload)] },
  ];
  await postMessage(blocks, `Soft No auto-handled: ${payload.lead_email}`);
}

export async function postHardNoNotification(
  payload: InstantlyWebhookPayload,
): Promise<void> {
  const blocks: any[] = [
    {
      type: 'header',
      text: { type: 'plain_text', text: HEADER_BY_CLASS.HARD_NO, emoji: true },
    },
    { type: 'section', text: { type: 'mrkdwn', text: prospectSummary(payload) } },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*Their reply:*\n${quoteBlock(payload.reply_text_snippet || payload.reply_text || '', 600)}`,
      },
    },
    { type: 'actions', elements: [uniboxButton(payload)] },
  ];
  await postMessage(blocks, `Unsubscribe: ${payload.lead_email}`);
}

export async function postAutoBookedNotification(
  payload: InstantlyWebhookPayload,
  bookedTime: string,
): Promise<void> {
  const blocks: any[] = [
    {
      type: 'header',
      text: { type: 'plain_text', text: ':date: Auto-booked', emoji: true },
    },
    { type: 'section', text: { type: 'mrkdwn', text: prospectSummary(payload) } },
    {
      type: 'section',
      text: { type: 'mrkdwn', text: `Booked for *${bookedTime}*` },
    },
    { type: 'actions', elements: [uniboxButton(payload)] },
  ];
  await postMessage(blocks, `Auto-booked ${payload.lead_email} at ${bookedTime}`);
}

export async function postErrorNotification(
  payload: InstantlyWebhookPayload,
  error: unknown,
  context: string,
): Promise<void> {
  const msg = error instanceof Error ? error.message : String(error);
  const blocks: any[] = [
    {
      type: 'header',
      text: { type: 'plain_text', text: ':warning: Reply agent error', emoji: true },
    },
    { type: 'section', text: { type: 'mrkdwn', text: prospectSummary(payload) } },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*Context:* ${context}\n*Error:* \`${msg.slice(0, 1500)}\``,
      },
    },
    { type: 'actions', elements: [uniboxButton(payload)] },
  ];
  await postMessage(blocks, `Reply agent error: ${context}`);
}

// Posts an agent-generated draft for human approval.
export async function postAgentDraft(
  payload: InstantlyWebhookPayload,
  result: AgentResult,
  // Optional replacement header, e.g. to label teacher-system cards. Omitted = unchanged.
  headerOverride?: string,
): Promise<void> {
  const draft = result.draft ?? '';
  const header = headerOverride ?? (result.booked
    ? ':calendar: Reply ready — books the meeting when you click Send'
    : ':pencil2: Draft reply — needs approval');

  const buttonValue: SendReplyButtonValue = {
    email_id: payload.email_id,
    eaccount: payload.email_account,
    subject: replySubject(payload.reply_subject || payload.email_subject || ''),
    body_text: draft,
    lead_email: payload.lead_email,
    campaign_id: payload.campaign_id,
    ...(result.ccEmails && result.ccEmails.length ? { cc: result.ccEmails } : {}),
    ...(result.replyTo ? { to: result.replyTo } : {}),
    ...(result.pendingBooking ? { booking: result.pendingBooking } : {}),
  };
  const valueStr = JSON.stringify(buttonValue);
  let finalValue = valueStr;
  if (valueStr.length > 1900) {
    const overhead = valueStr.length - buttonValue.body_text.length;
    const room = 1900 - overhead - 20;
    finalValue = JSON.stringify({ ...buttonValue, body_text: buttonValue.body_text.slice(0, Math.max(0, room)) });
  }
  const skipValue = JSON.stringify({
    email_id: payload.email_id,
    lead_email: payload.lead_email,
    campaign_id: payload.campaign_id,
  });
  // Edit & Send carries the booking flag so the handler can warn that the meeting
  // isn't booked yet (it does not auto-book — the human may change the time).
  const editValue = JSON.stringify({
    email_id: payload.email_id,
    lead_email: payload.lead_email,
    campaign_id: payload.campaign_id,
    ...(result.ccEmails && result.ccEmails.length ? { cc: result.ccEmails } : {}),
    ...(result.pendingBooking ? { booking: result.pendingBooking } : {}),
  });

  const blocks: any[] = [
    { type: 'header', text: { type: 'plain_text', text: header, emoji: true } },
    { type: 'section', text: { type: 'mrkdwn', text: prospectSummary(payload) } },
    {
      type: 'section',
      text: { type: 'mrkdwn', text: `*Draft reply (from ${payload.email_account}):*\n${quoteBlock(renderLinks(draft).slackMrkdwn, 2500)}` },
    },
    ...((result.ccEmails && result.ccEmails.length) || (result.replyTo && result.replyTo.toLowerCase() !== payload.lead_email.toLowerCase()) ? [{
      type: 'context',
      elements: [{ type: 'mrkdwn', text: recipientsLine(payload, result.ccEmails, result.replyTo, 'On Send, goes') }],
    }] : []),
    ...(result.booked && result.pendingBooking ? [{
      type: 'context',
      elements: [{ type: 'mrkdwn', text: `:calendar: *Will book on Send (${hostLabel(result.pendingBooking.host)}):* ${formatBookingTime(result.pendingBooking.startTime, result.pendingBooking.timezone)}${result.pendingBooking.guests.length ? `  ·  guests: ${result.pendingBooking.guests.join(', ')}` : ''}` }],
    }] : []),
    {
      type: 'section',
      text: { type: 'mrkdwn', text: `*Their reply:*\n${quoteBlock(payload.reply_text || payload.reply_text_snippet || '')}` },
    },
    {
      type: 'actions',
      block_id: 'reply_actions',
      elements: [
        {
          type: 'button',
          style: 'primary',
          text: { type: 'plain_text', text: ':white_check_mark: Send Reply', emoji: true },
          action_id: 'send_reply',
          value: finalValue,
        },
        {
          type: 'button',
          text: { type: 'plain_text', text: ':pencil2: Edit & Send', emoji: true },
          action_id: 'edit_send',
          value: editValue,
          url: payload.unibox_url,
        },
        {
          type: 'button',
          style: 'danger',
          text: { type: 'plain_text', text: ':x: Skip', emoji: true },
          action_id: 'skip',
          value: skipValue,
        },
        uniboxButton(payload),
      ],
    },
  ];

  await postMessage(blocks, `${header} from ${payload.lead_email}`);
}

// Posts an informational (no buttons) notice for a draft that was sent automatically,
// with no human review. Kept visually distinct from postAgentDraft's approval cards, and
// uses the same ":white_check_mark: Reply sent" style phrasing conventions elsewhere in
// this file so historical Slack-history analysis keeps working the same way.
export async function postAutoSentNotification(
  payload: InstantlyWebhookPayload,
  result: AgentResult,
  // Optional replacement header, e.g. to label teacher-system cards. Omitted = unchanged.
  headerOverride?: string,
): Promise<void> {
  const draft = result.draft ?? '';
  const header = headerOverride ?? (result.booked
    ? ':zap: Auto-sent — meeting booked (no human review)'
    : ':zap: Auto-sent (no human review)');

  const blocks: any[] = [
    { type: 'header', text: { type: 'plain_text', text: header, emoji: true } },
    { type: 'section', text: { type: 'mrkdwn', text: prospectSummary(payload) } },
    {
      type: 'section',
      text: { type: 'mrkdwn', text: `*Sent (from ${payload.email_account}):*\n${quoteBlock(renderLinks(draft).slackMrkdwn, 2500)}` },
    },
    ...((result.ccEmails && result.ccEmails.length) || (result.replyTo && result.replyTo.toLowerCase() !== payload.lead_email.toLowerCase()) ? [{
      type: 'context',
      elements: [{ type: 'mrkdwn', text: recipientsLine(payload, result.ccEmails, result.replyTo, 'Sent') }],
    }] : []),
    ...(result.booked && result.pendingBooking ? [{
      type: 'context',
      elements: [{ type: 'mrkdwn', text: `:calendar: *Booked (${hostLabel(result.pendingBooking.host)}):* ${formatBookingTime(result.pendingBooking.startTime, result.pendingBooking.timezone)}${result.pendingBooking.guests.length ? `  ·  guests: ${result.pendingBooking.guests.join(', ')}` : ''}` }],
    }] : []),
    {
      type: 'section',
      text: { type: 'mrkdwn', text: `*Their reply:*\n${quoteBlock(payload.reply_text || payload.reply_text_snippet || '')}` },
    },
    { type: 'actions', elements: [uniboxButton(payload)] },
  ];

  await postMessage(blocks, `${header} to ${payload.lead_email}`);
}

// Posts a demo-call reminder for approval before it sends — reuses the existing
// send_reply/skip buttons (via the calendar_event_id/calendar_host fields on
// SendReplyButtonValue) rather than a parallel approval flow, so slack-action.ts's
// handlers work unchanged.
export async function postReminderApproval(params: {
  name: string;
  leadEmail: string;
  campaignId: string;
  eaccount: string;
  emailId: string;
  subject: string;
  startTimeIso: string;
  timezone: string;
  draftText: string;
  eventId: string;
  otherGuests: string[];
}): Promise<void> {
  const buttonValue: SendReplyButtonValue = {
    email_id: params.emailId,
    eaccount: params.eaccount,
    subject: params.subject,
    body_text: params.draftText,
    lead_email: params.leadEmail,
    campaign_id: params.campaignId,
    ...(params.otherGuests.length ? { cc: params.otherGuests } : {}),
    calendar_event_id: params.eventId,
    calendar_host: 'soren',
  };
  const valueStr = JSON.stringify(buttonValue);
  let finalValue = valueStr;
  if (valueStr.length > 1900) {
    const overhead = valueStr.length - buttonValue.body_text.length;
    const room = 1900 - overhead - 20;
    finalValue = JSON.stringify({ ...buttonValue, body_text: buttonValue.body_text.slice(0, Math.max(0, room)) });
  }
  const skipValue = JSON.stringify({
    lead_email: params.leadEmail,
    campaign_id: params.campaignId,
    calendar_event_id: params.eventId,
    calendar_host: 'soren',
  });

  const blocks: any[] = [
    { type: 'header', text: { type: 'plain_text', text: ':alarm_clock: Demo reminder — needs approval', emoji: true } },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*${params.name}* — <mailto:${params.leadEmail}|${params.leadEmail}>\nCall at *${formatBookingTime(params.startTimeIso, params.timezone)}*`,
      },
    },
    {
      type: 'section',
      text: { type: 'mrkdwn', text: `*Reminder draft:*\n${quoteBlock(params.draftText, 2000)}` },
    },
    ...(params.otherGuests.length ? [{
      type: 'context',
      elements: [{ type: 'mrkdwn', text: `:link: *Will cc:* ${params.otherGuests.join(', ')}` }],
    }] : []),
    {
      type: 'actions',
      elements: [
        {
          type: 'button',
          style: 'primary',
          text: { type: 'plain_text', text: ':white_check_mark: Send Reminder', emoji: true },
          action_id: 'send_reply',
          value: finalValue,
        },
        {
          type: 'button',
          style: 'danger',
          text: { type: 'plain_text', text: ':x: Skip', emoji: true },
          action_id: 'skip',
          value: skipValue,
        },
      ],
    },
  ];

  await postMessage(blocks, `Demo reminder for ${params.leadEmail} at ${formatBookingTime(params.startTimeIso, params.timezone)}`);
}

// A proactive email (one nobody just replied to) that needs a human's OK before it goes: the
// notice to a lead whose offered time was given to someone else, and the 24-hour follow-up.
// Same Send/Skip mechanics as the demo-reminder card. Skip carries no lead/campaign on
// purpose: the Skip handler releases a lead's calendar holds when it sees them, and skipping
// one of these must not touch a hold.
export async function postProactiveApproval(params: {
  header: string; // e.g. ":bell: Slot reassigned — notify lead (needs approval)"
  why: string; // one line: what happened and why this email exists
  name: string;
  leadEmail: string;
  campaignId: string;
  eaccount: string;
  emailId: string;
  subject: string;
  draftText: string;
}): Promise<void> {
  const buttonValue: SendReplyButtonValue = {
    email_id: params.emailId,
    eaccount: params.eaccount,
    subject: params.subject,
    body_text: params.draftText,
    lead_email: params.leadEmail,
    campaign_id: params.campaignId,
  };
  const valueStr = JSON.stringify(buttonValue);
  let finalValue = valueStr;
  if (valueStr.length > 1900) {
    const overhead = valueStr.length - buttonValue.body_text.length;
    finalValue = JSON.stringify({ ...buttonValue, body_text: buttonValue.body_text.slice(0, Math.max(0, 1900 - overhead - 20)) });
  }
  const blocks: any[] = [
    { type: 'header', text: { type: 'plain_text', text: params.header, emoji: true } },
    { type: 'section', text: { type: 'mrkdwn', text: `*${params.name}* — <mailto:${params.leadEmail}|${params.leadEmail}>\n${params.why}` } },
    { type: 'section', text: { type: 'mrkdwn', text: `*Draft:*\n${quoteBlock(renderLinks(params.draftText).slackMrkdwn, 2000)}` } },
    {
      type: 'actions',
      elements: [
        { type: 'button', style: 'primary', text: { type: 'plain_text', text: ':white_check_mark: Send', emoji: true }, action_id: 'send_reply', value: finalValue },
        { type: 'button', style: 'danger', text: { type: 'plain_text', text: ':x: Skip', emoji: true }, action_id: 'skip', value: JSON.stringify({ proactive: true }) },
      ],
    },
  ];
  await postMessage(blocks, `${params.header}: ${params.leadEmail}`);
}

// A plain heads-up in the channel (no buttons): something happened that a person should know
// about or do by hand.
export async function postInfoNote(text: string, channel?: string): Promise<void> {
  await postMessage([{ type: 'section', text: { type: 'mrkdwn', text } }], text.slice(0, 150), channel);
}

// A card built by its own module (blocks and all), e.g. the check-in cards of src/lapseNudges.ts.
// Returns the message's timestamp, or undefined when it could not be posted with the bot token.
export async function postBlocks(blocks: any[], fallbackText: string, channel?: string, threadTs?: string): Promise<string | undefined> {
  return postMessage(blocks, fallbackText, channel, threadTs);
}

// Opens a modal for whoever just clicked. The trigger_id of a click is only good for 3 seconds.
export async function openModal(triggerId: string, view: any): Promise<void> {
  await client().views.open({ trigger_id: triggerId, view });
}

// Replaces a message the bot posted (for when there is no response_url, as after a modal).
export async function updateMessage(channel: string, ts: string, text: string, blocks: any[]): Promise<void> {
  await client().chat.update({ channel, ts, text, blocks });
}

// The blocks a message holds right now, or null when it can't be read (the bot needs the
// channel's history scope: channels:history, or groups:history for a private channel).
// `threadTs`: the message is a reply in that thread (history does not list replies).
export async function fetchMessageBlocks(channel: string, ts: string, threadTs?: string): Promise<any[] | null> {
  try {
    const res = threadTs && threadTs !== ts
      ? await client().conversations.replies({ channel, ts: threadTs, latest: ts, oldest: ts, inclusive: true, limit: 1 })
      : await client().conversations.history({ channel, latest: ts, oldest: ts, inclusive: true, limit: 1 });
    const msg = (res.messages ?? []).find((m: any) => m.ts === ts);
    return msg ? ((msg as any).blocks ?? []) : null;
  } catch (err) {
    console.error('[slack] conversations.history failed:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

// A note only one person sees, in a channel (for when there is no response_url).
export async function postEphemeral(channel: string, user: string, text: string): Promise<void> {
  try {
    await client().chat.postEphemeral({ channel, user, text });
  } catch (err) {
    console.error('[slack] postEphemeral failed:', err instanceof Error ? err.message : String(err));
  }
}

// A private note to whoever clicked, leaving the card itself untouched (used when a click is
// ignored, so a stale click can't overwrite the "Reply sent" record).
export async function notifyClickerViaResponseUrl(responseUrl: string, text: string): Promise<void> {
  try {
    await axios.post(responseUrl, { response_type: 'ephemeral', replace_original: false, text });
  } catch (err) {
    console.error('[slack] response_url ephemeral note failed:', err instanceof Error ? err.message : String(err));
  }
}

// Update an existing message via response_url (used by slack-action handler).
export async function updateViaResponseUrl(
  responseUrl: string,
  text: string,
  blocks?: any[],
): Promise<void> {
  try {
    await axios.post(responseUrl, {
      replace_original: true,
      text,
      blocks: blocks ?? [
        { type: 'section', text: { type: 'mrkdwn', text } },
      ],
    });
  } catch (err) {
    console.error(
      '[slack] response_url update failed:',
      err instanceof Error ? err.message : String(err),
    );
  }
}

// The channel's messages since `oldestTs`, with the replies of every thread among them, oldest
// first (up to about 2,000). For the nightly check-in card refresh (src/checkinCardRefresh.ts).
export interface ChannelMessage { ts: string; threadTs?: string; blocks: any[] }
export async function listChannelMessages(channel: string, oldestTs: string): Promise<ChannelMessage[]> {
  const out: ChannelMessage[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const res: any = await client().conversations.history({ channel, oldest: oldestTs, limit: 200, ...(cursor ? { cursor } : {}) });
    for (const m of (res.messages ?? []) as any[]) {
      out.push({ ts: String(m.ts), blocks: m.blocks ?? [] });
      if (Number(m.reply_count) > 0) {
        let rc: string | undefined;
        for (let p = 0; p < 5; p++) {
          const r: any = await client().conversations.replies({ channel, ts: String(m.ts), limit: 200, ...(rc ? { cursor: rc } : {}) });
          for (const x of (r.messages ?? []) as any[]) if (String(x.ts) !== String(m.ts)) out.push({ ts: String(x.ts), threadTs: String(m.ts), blocks: x.blocks ?? [] });
          rc = r.response_metadata?.next_cursor || undefined;
          if (!rc) break;
        }
      }
    }
    cursor = res.response_metadata?.next_cursor || undefined;
    if (!cursor) break;
  }
  return out.sort((a, b) => Number(a.ts) - Number(b.ts));
}
