// Checks for the Calendly-booker rules (2026-12-09). Run: npx tsx scripts/verifyCalendlyBookers.ts
import { bookerGuest, bookerNameFromTitle, bookingFormText, isCalendlyBooking, isLaunchCall } from '../src/bookings';
import { parseFacts } from '../src/bookerResearch';
import { opportunityNote, sameSchoolName } from '../src/closeSync';

let failed = 0;
const check = (name: string, ok: boolean, got?: unknown) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : `: got ${JSON.stringify(got)}`}`); if (!ok) failed++; };

const kellyDesc = 'Event Name PeerTeach Launch Call\nLocation: https://zoom.us/j/1\nNeed to make changes to this event? Cancel: https://calendly.com/cancellations/x\nPowered by Calendly.com';
const samDesc = 'Event Name PeerTeach Launch Call Please share anything that will help prepare for our meeting.: We use Amplify Desmos Math. Need to make changes to this event? Cancel: https://calendly.com/c/1 Powered by Calendly.com';
const adminDesc = 'Event Name New Meeting Location: https://zoom.us/j/2 Powered by Calendly.com';

check('Calendly booking detected', isCalendlyBooking(kellyDesc));
check('hand-made event is not Calendly', !isCalendlyBooking('Agenda: check-in'));
check('Calendly launch call', isLaunchCall('Kelly Bower and Katie Kaplan', kellyDesc));
check('hand-made launch call', isLaunchCall('PeerTeach Launch Call: Ariel Smith', ''));
check('admin 30-min meeting is not a launch call', !isLaunchCall('Tom Arthur and Katie Kaplan', adminDesc));
check('name from Calendly title', bookerNameFromTitle('Kelly Bower and Katie Kaplan') === 'Kelly Bower', bookerNameFromTitle('Kelly Bower and Katie Kaplan'));
check('name from "+ PeerTeach" title', bookerNameFromTitle('Rita Robinson + PeerTeach') === 'Rita Robinson');
check('no name from a hand-made title', bookerNameFromTitle('PeerTeach Check-In: Rocky Ford') === undefined);
check('form answers kept, boilerplate dropped', (() => { const t = bookingFormText(samDesc); return t.includes('Amplify Desmos') && !/calendly|Need to make/i.test(t); })(), bookingFormText(samDesc));
check('booker is the guest whose email matches the title', bookerGuest({ bookerName: 'Samantha Bahna', guests: [{ email: 'fredae@washboro.org' }, { email: 'bahnas@washboro.org' }] })?.email === 'bahnas@washboro.org');
check('booker with a personal address', bookerGuest({ bookerName: 'Kelly Bower', guests: [{ email: 'bowerk120@gmail.com' }] })?.email === 'bowerk120@gmail.com');
check('school names match loosely', sameSchoolName('Washington Memorial Elementary School', 'WASHINGTON MEMORIAL ELEM'));
check('different schools do not match', !sameSchoolName('Taylor Street Elementary', 'Washington Memorial Elementary School'));

const facts = parseFacts('Here you go: {"role":"5-6 Math Teacher","role_source":"school_website","persona":"Teacher","school_name":"Roosevelt Middle School","district_name":"River Forest SD 90","city":"River Forest","state":"il","nces_school_id":"173381003472","nces_district_id":"1733810","to_confirm":["Teacher is assumed from \'5-6 Math\'."],"sources":["https://www.district90.org/about/all-staff"]}');
check('facts parsed', facts.persona === 'Teacher' && facts.roleSource === 'school_website' && facts.state === 'IL' && facts.ncesSchoolId === '173381003472', facts);
check('bad persona and source dropped', (() => { const f = parseFacts('{"persona":"Principal-ish","role_source":"linkedin","nces_school_id":"34170100588"}'); return f.persona === undefined && f.roleSource === 'none' && f.ncesSchoolId === '034170100588'; })());
const note = opportunityNote({ campaignName: '', isLead: false, role: facts.role, facts, toConfirm: ['Check the school.'] });
check('note for a non-lead says how they booked, role source, and what to confirm', note.includes('Booked through Calendly') && note.includes('(from the school website)') && note.includes('To confirm:\n- Check the school.'), note);
const leadNote = opportunityNote({ campaignName: 'Teacher Campaign', isLead: true, role: facts.role, facts, toConfirm: [] });
check('note for a lead keeps the campaign line first and no confirm block', leadNote.startsWith('Campaign: Teacher Campaign') && !leadNote.includes('To confirm'), leadNote);

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
