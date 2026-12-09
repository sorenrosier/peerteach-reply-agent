import { findLeadByEmailAnyCampaign, findLeadByFullName, LeadLookup } from './instantly';

// What we can read off a calendar booking, and who a booker is in Instantly. Shared by the
// Close sync and the pre-call briefs (Soren, 2026-12-09, after Kelly Bower booked from her
// Gmail and Samantha Bahna, who isn't in Instantly at all, booked a launch call: both were
// skipped, so Katie met them with nothing in Close and no brief).

// A Calendly booking: Calendly writes "Powered by Calendly.com" and its cancel links into the
// event description. Katie's hand-made events don't have them.
export function isCalendlyBooking(description: string): boolean {
  return /calendly\.com/i.test(description || '');
}

// Katie's 40-minute teacher event type, booked through Calendly ("Event Name PeerTeach Launch
// Call" in the description) or made by hand ("PeerTeach Launch Call: <name>").
export function isLaunchCall(summary: string, description: string): boolean {
  const text = String(description || '').replace(/<[^>]+>/g, ' ');
  return /^\s*PeerTeach Launch Call\b/i.test(summary || '') || /Event Name:?\s*PeerTeach Launch Call/i.test(text);
}

// The booker's name. Calendly titles events "<Invitee> and Katie Kaplan" (or "<Invitee> + PeerTeach");
// attendees usually have no display name.
export function bookerNameFromTitle(summary: string): string | undefined {
  const m = String(summary || '').match(/^\s*(.+?)\s+(?:and|\+|&)\s+(?:Katie\b.*|PeerTeach\b.*)$/i);
  const name = m?.[1]?.trim();
  return name && !/peerteach|katie/i.test(name) && name.split(/\s+/).length >= 2 ? name : undefined;
}

// The Calendly form answers, without links and boilerplate.
export function bookingFormText(description: string): string {
  return String(description || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/Need to make changes to this event\?[\s\S]*$/i, '')
    .replace(/Powered by Calendly\.com/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1500);
}

export type Guest = { email: string; name?: string };

// The guest who made the booking: the one whose email looks like the name in the event title
// (bowerk120@gmail.com for "Kelly Bower and Katie Kaplan"), else the first guest.
export function bookerGuest(b: { bookerName?: string; guests: Guest[] }): Guest | undefined {
  if (!b.guests.length) return undefined;
  const { first, last } = splitName(b.bookerName || '');
  const clean = (x: string) => x.toLowerCase().replace(/[^a-z]/g, '');
  const f = clean(first), l = clean(last);
  return b.guests.find((g) => { const local = clean(g.email.split('@')[0]); return (l.length > 2 && local.includes(l)) || (f.length > 2 && local.includes(f)); }) ?? b.guests[0];
}

export function splitName(full: string): { first: string; last: string } {
  const parts = String(full || '').trim().split(/\s+/).filter(Boolean);
  return { first: parts[0] || '', last: parts.length > 1 ? parts[parts.length - 1] : '' };
}

export interface LeadMatch {
  lead: LeadLookup;
  // 'name' means they booked with an address we don't have; worth confirming.
  matchedBy: 'email' | 'name';
}

// The Instantly lead for a guest: by email, then (only if a name is known) the one lead with
// exactly that first and last name.
export async function findLeadForGuest(email: string, name: string | undefined, pace: () => Promise<void> = async () => {}): Promise<LeadMatch | null> {
  await pace();
  const byEmail = await findLeadByEmailAnyCampaign(email);
  if (byEmail) return { lead: byEmail, matchedBy: 'email' };
  const { first, last } = splitName(name || '');
  if (!first || !last) return null;
  await pace();
  const byName = await findLeadByFullName(first, last);
  return byName ? { lead: byName, matchedBy: 'name' } : null;
}
