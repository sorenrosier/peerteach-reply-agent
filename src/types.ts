export type ReplyClassification =
  | 'SCHEDULING'
  | 'SOFT_YES'
  | 'REFERRED'
  | 'SOFT_NO'
  | 'HARD_NO'
  | 'OOO'
  | 'WRONG_PERSON'
  | 'NO_REPLY'
  | 'ESCALATE';

export type AgentAction = 'draft' | 'no_reply' | 'hard_no' | 'ooo' | 'escalate';

// Another lead's tentative "proposed" hold sitting on a slot that a different lead has now
// asked for. Carried on the pending booking so that when a human approves it, the hold is
// released first and that other lead is told their time went elsewhere.
export interface DisplacedHold {
  eventId: string;
  calendarEmail?: string; // undefined = Katie's calendar
  leadEmail: string;
  leadName: string;
  campaignId: string;
  label: string;
  timezone?: string;
  startIso: string;
  endIso: string;
}

export interface AgentResult {
  action: AgentAction;
  draft?: string;
  booked?: boolean; // true when a booking is PREPARED (created only on Send approval)
  pendingBooking?: {
    startTime: string;
    name: string;
    email: string;
    timezone: string;
    guests: string[];
    host: 'katie' | 'soren';
    displaces?: DisplacedHold[];
  };
  // Everyone else on the thread (colleagues looped in via to/cc) who should be cc'd if
  // this draft is sent. Computed in code from thread data, not left to the model.
  ccEmails?: string[];
  // The real To of the reply: the sender of the email being answered (Instantly addresses it
  // there), which isn't always the lead. For display; see replyRecipients.
  replyTo?: string;
  returnDate?: string;
  reason?: string;
}

export interface InstantlyWebhookPayload {
  timestamp: string;
  event_type: string;
  workspace: string;
  campaign_id: string;
  campaign_name: string;
  lead_email: string;
  email_account: string;
  unibox_url: string;
  email_id: string;
  email_subject: string;
  email_text: string;
  reply_text: string;
  reply_html: string;
  reply_subject: string;
  reply_text_snippet: string;
  firstName?: string;
  lastName?: string;
  School?: string;
  'School/District Nickname'?: string;
  'District Name'?: string;
  Role?: string;
  Persona?: string;
  [key: string]: any;
}

export interface ClassificationResult {
  classification: ReplyClassification;
  confidence: number;
  reasoning: string;
  extractedInfo: {
    proposedTimes?: string[];
    referralContact?: string;
    objection?: string;
    question?: string;
    returnDate?: string;
  };
}

export interface SlackActionPayload {
  type: string;
  actions: Array<{
    action_id: string;
    value: string;
  }>;
  message: {
    ts: string;
    blocks: any[];
  };
  response_url: string;
  channel: { id: string };
  user?: { id: string; name?: string; username?: string };
  // Present on button clicks; needed to open a modal (check-in cards' Edit button).
  trigger_id?: string;
  // Present when a modal is submitted (type 'view_submission').
  view?: { callback_id?: string; private_metadata?: string; state?: { values?: Record<string, Record<string, { value?: string | null }>> } };
}

export interface SendReplyButtonValue {
  email_id: string;
  eaccount: string;
  subject: string;
  body_text: string;
  lead_email: string;
  campaign_id: string;
  // Everyone else who should be cc'd on the reply itself (colleagues looped in on the
  // thread). Distinct from booking.guests, which controls the Calendly invite.
  cc?: string[];
  // Who Instantly will address the reply to (the sender of email_id). Display only; older
  // buttons without it fall back to lead_email.
  to?: string;
  // When present, the meeting is booked at Send time (before the reply is sent) — onto
  // Katie's Calendly or directly onto Soren's Google Calendar, depending on host.
  booking?: {
    startTime: string;
    name: string;
    email: string;
    timezone: string;
    guests: string[];
    host: 'katie' | 'soren';
    displaces?: DisplacedHold[];
  };
  // Present only for demo-reminder cards — the calendar event this reminder is for, so the
  // Send/Skip handlers can mark it (reminder_status extended property) and never re-send or
  // re-post the same reminder on a later cron tick.
  calendar_event_id?: string;
  calendar_host?: 'katie' | 'soren';
}
