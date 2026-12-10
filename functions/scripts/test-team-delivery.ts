// Offline checks for the team delivery rules. Run inside functions/:
//   npx tsx scripts/test-team-delivery.ts
import {
    DEFAULT_TEAM,
    activePhones,
    customerReplyText,
    isAcknowledgment,
    isQuietNow,
    memberName,
    normalizeUsPhone,
    parseReaction,
    plainRequestSummary,
    queueItemDue,
    quietRelease,
    reactionRelayText,
    readRoster,
    requestSms,
    withLinkInside,
    shortAddress,
    validateRosterSave,
} from '../src/team-delivery';
import { gsm7SegmentCount, prepareSmsBody } from '../src/sms-text';

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail?: unknown) {
    if (ok) passed++;
    else {
        failed++;
        console.error(`FAIL ${name}`, detail ?? '');
    }
}
const pt = (ms: number) => new Date(ms).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', hour12: false });

// ── phones ──
check('phone: formatted', normalizeUsPhone('(559) 567-5330') === '+15595675330');
check('phone: e164', normalizeUsPhone('+15595675330') === '+15595675330');
check('phone: 11 digits', normalizeUsPhone('15595675330') === '+15595675330');
check('phone: too short', normalizeUsPhone('559567533') === null);
check('phone: bad area code', normalizeUsPhone('0595675330') === null);
check('phone: empty', normalizeUsPhone('') === null);

// ── roster read ──
check('roster: missing doc = default team', readRoster(null).length === DEFAULT_TEAM.length);
check('roster: empty list = default team', readRoster({ members: [] }).length === DEFAULT_TEAM.length);
check('roster: only bad rows = default team', readRoster({ members: [{ name: 'X', phone: '12' }] }).length === DEFAULT_TEAM.length);
const stored = readRoster({
    members: [
        { id: 'a', name: ' Richard ', phone: '(559) 567-5330', paused: false },
        { id: 'b', name: 'Daniel (personal)', phone: '+15595675328', paused: true },
        { id: 'c', name: 'Twin', phone: '5595675330' },
        { name: '', phone: '5592136764' },
    ],
});
check('roster: bad and repeated rows dropped', stored.length === 2, stored);
check('roster: name trimmed', stored[0].name === 'Richard');
check('roster: paused kept', stored[1].paused === true);
check('active: paused gets nothing', activePhones(stored).join() === '+15595675330');
check('active: all paused = nobody is', activePhones(stored.map((m) => ({ ...m, paused: true }))).length === 2);
check('name: paused member is still team', memberName(stored, '+15595675328') === 'Daniel (personal)');
check('name: stranger', memberName(stored, '+15590000000') === null);
check('default: six phones', activePhones(DEFAULT_TEAM).length === 6);

// ── roster save ──
check('save: not a list', validateRosterSave(null).ok === false);
check('save: empty', validateRosterSave([]).ok === false);
check('save: no name', validateRosterSave([{ name: ' ', phone: '5595675330' }]).ok === false);
check('save: bad phone', validateRosterSave([{ name: 'A', phone: '555' }]).ok === false);
check('save: twice', validateRosterSave([{ name: 'A', phone: '5595675330' }, { name: 'B', phone: '+1 559 567 5330' }]).ok === false);
check('save: all paused', validateRosterSave([{ name: 'A', phone: '5595675330', paused: true }]).ok === false);
const saved = validateRosterSave([{ name: 'A', phone: '559-567-5330' }, { id: 'x1', name: 'B', phone: '5592136764', paused: true }]);
check('save: good', saved.ok === true && saved.members[0].phone === '+15595675330' && saved.members[0].paused === false && saved.members[1].id === 'x1', saved);
check('save: 21 people', validateRosterSave(Array.from({ length: 21 }, (_, i) => ({ name: `P${i}`, phone: `55956${String(70000 + i)}` }))).ok === false);

// ── quiet hours ── (PST = UTC-8 in November)
const at = (iso: string) => Date.parse(iso);
check('quiet: 8 PM is not', !isQuietNow(at('2026-11-30T04:00:00Z')));
check('quiet: 9 PM is', isQuietNow(at('2026-11-30T05:00:00Z')));
check('quiet: 6:59 AM is', isQuietNow(at('2026-11-30T14:59:00Z')));
check('quiet: 7 AM is not', !isQuietNow(at('2026-11-30T15:00:00Z')));
check('release: daytime = now', quietRelease(at('2026-11-30T20:00:00Z')) === null);
check('release: 10:30 PM → 7 AM', quietRelease(at('2026-11-30T06:30:20Z')) === at('2026-11-30T15:00:00Z'), pt(quietRelease(at('2026-11-30T06:30:20Z'))!));
check('release: 5 AM → 7 AM same day', quietRelease(at('2026-11-30T13:00:00Z')) === at('2026-11-30T15:00:00Z'));
// Clock changes: 2027-03-14 (spring forward) and 2026-11-01 (fall back).
const spring = quietRelease(at('2027-03-14T06:00:00Z'))!; // Sat 10 PM PST
check('release: spring forward lands on 7 AM PDT', spring === at('2027-03-14T14:00:00Z'), pt(spring));
const fall = quietRelease(at('2026-11-01T05:00:00Z'))!; // Sat 10 PM PDT
check('release: fall back lands on 7 AM PST', fall === at('2026-11-01T15:00:00Z'), pt(fall));
for (let h = 0; h < 48; h++) {
    const now = at('2026-07-04T00:10:00Z') + h * 3_600_000;
    const r = quietRelease(now);
    if (r !== null) check(`release: hour ${h} is 7:00 and ahead`, r > now && r - now <= 10 * 3_600_000 && !isQuietNow(r) && isQuietNow(r - 60_000), pt(r));
}

// ── queue ──
check('queue: waiting, not yet', !queueItemDue({ status: 'waiting', sendAfterMs: 2000 }, 1000));
check('queue: waiting, due', queueItemDue({ status: 'waiting', sendAfterMs: 1000 }, 1000));
check('queue: sending, fresh', !queueItemDue({ status: 'sending', claimedAtMs: 0 }, 14 * 60_000));
check('queue: sending, stuck', queueItemDue({ status: 'sending', claimedAtMs: 0 }, 15 * 60_000));
check('queue: sent', !queueItemDue({ status: 'sent', sendAfterMs: 0 }, 1000));

// ── reactions ──
const alert = 'SLS: New request\nJohn Smith (559) 555-1234\n123 Main St, Fresno\nEvery 2 weeks mowing. 3 photos.\nhttps://www.suarezlawnservices.com/service-request/abc';
check('reaction: plain message', parseReaction('On my way to the Smith job') === null);
check('reaction: plain message relays as usual', reactionRelayText('Daniel', 'Liked the new truck') === undefined);
const liked = reactionRelayText('Daniel', `Liked “${alert}”`);
check('reaction: liked is one short line', liked === 'Daniel liked "New request - John Smith (559) 555-1234"', liked);
check('reaction: one segment', gsm7SegmentCount(prepareSmsBody(liked!)) === 1);
check('reaction: loved', reactionRelayText('Julia', 'Loved “Payment received!”') === 'Julia loved "Payment received!"');
check('reaction: laughed', (reactionRelayText('Julia', 'Laughed at "ok"') || '').startsWith('Julia laughed at'));
check('reaction: iOS emoji', reactionRelayText('Julia', 'Reacted 👍 to “SLS: New request\nA B”') === 'Julia reacted to "New request - A B"');
check('reaction: android emoji', reactionRelayText('Julia', '👍 to “SLS: New request\nA B”') === 'Julia reacted to "New request - A B"');
check('reaction: removed = nothing', reactionRelayText('Julia', 'Removed a like from “SLS: New request”') === null);
check('reaction: long quote cut', (reactionRelayText('D', `Liked “${'x'.repeat(500)}”`) || '').length < 80);

// ── the new-request text ──
check('address: full', shortAddress('123 Main St, Fresno, CA 93722, USA') === '123 Main St, Fresno');
check('address: no country', shortAddress('123 Main St, Kerman, CA 93630') === '123 Main St, Kerman');
check('address: street only', shortAddress('27 Burgan Ave') === '27 Burgan Ave');
check('address: empty', shortAddress(undefined) === '');
const summary = plainRequestSummary({
    serviceType: 'recurring',
    recurringFrequency: 'Every 2 weeks',
    recurringServices: ['Mowing', 'Edging'],
    optionalDetails: 'Gate code 1234. '.repeat(20),
    photoCount: 3,
});
check('summary: starts with what they want', summary.startsWith('Every 2 weeks, Mowing, Edging. 3 photos. Gate code'), summary);
check('summary: capped', summary.length <= 115);
check('summary: nothing chosen', plainRequestSummary({ serviceType: 'photos' }) === 'photos service');
const sms = requestSms({
    headline: 'SLS: New request',
    name: 'Maria Guadalupe Hernandez-Rodriguez',
    phone: '(559) 555-1234',
    address: '12345 North Blackstone Avenue, Fresno, CA 93720, USA',
    summary: 'x'.repeat(300),
    link: 'https://www.suarezlawnservices.com/service-request/bD2R0bf0RvWwCMj7y4ZP',
});
check('request text: worst case is 2 segments', gsm7SegmentCount(prepareSmsBody(sms)) <= 2, `${sms.length} chars`);
check('request text: link kept whole', sms.includes('/service-request/bD2R0bf0RvWwCMj7y4ZP'));
check('request text: no time, email or id line', !/Time:|Email:|\nID:/.test(sms));
const card = requestSms({ headline: 'SLS: New request', name: 'A B', link: 'https://x/y', cardLines: ['Bonus: owed'], truckLines: [] });
check('request text: card rows after the link', card.indexOf('https://x/y') < card.indexOf('Card special:') && card.endsWith('Bonus: owed'));
check('request text: no address line when none, and the link is never last', requestSms({ headline: 'H', name: 'A', link: 'L' }) === 'H\nL\nA');
// iPhone splits a link that ENDS a text into its own bubble (Richard, 2026-12-09).
check('request text: the link is never the last line', !sms.endsWith('bD2R0bf0RvWwCMj7y4ZP') && !card.endsWith('https://x/y'));
check('request text: the link comes right after who and where', sms.split('\n')[3] === 'https://www.suarezlawnservices.com/service-request/bD2R0bf0RvWwCMj7y4ZP');
const named = requestSms({ headline: 'SLS: New request', name: 'Michelle', link: 'https://x/y', cardLines: ['Card special: neighbors', 'Bonus: owed'] });
check('request text: no second "Card special:" over rows that name themselves', named.split('\n').filter((l) => /^Card special/.test(l)).length === 1, named);
check('withLinkInside: after the given lines', withLinkInside(['a', 'b', 'c'], 'L', 2).join(',') === 'a,b,L,c');
check('withLinkInside: never last', withLinkInside(['a', 'b'], 'L', 5).join(',') === 'a,L,b');
check('withLinkInside: never first', withLinkInside(['a', 'b'], 'L', 0).join(',') === 'a,L,b');

const sanitizeOk = (t: string) => !/[\u{1F000}-\u{1FAFF}]/u.test(prepareSmsBody(t)) && gsm7SegmentCount(prepareSmsBody(t)) === 1;
// ── A customer's reply: is it only "got it"? ──
check('ack: a thumbs-up', isAcknowledgment('\u{1F44D}'));
check('ack: a thumbs-up with a skin tone, a heart, praying hands', ['\u{1F44D}\u{1F3FD}', '❤️', '\u{1F64F}\u{1F64F}'].every(isAcknowledgment));
check('ack: ok / Ok! / K / thanks / Thank you!! / Got it', ['ok', 'Ok!', 'K', 'thanks', 'Thank you!!', 'Got it.'].every(isAcknowledgment));
check('ack: two of them together', ['Ok thank you', 'Great, thanks! \u{1F60A}', 'Perfect see you then', 'ok ok gracias'].every(isAcknowledgment));
check('ack: Spanish', ['Gracias', 'Muchas gracias!', 'Está bien', 'Sí, gracias', 'Perfecto \u{1F44D}'].every(isAcknowledgment));
check('ack: a Liked or Loved tap on our text', ['Liked “Hi Kathy, this is a reminder from Suarez Lawn Services”', 'Loved “Hi Kathy”', '\u{1F44D} to “Hi Kathy, reminder”'].every(isAcknowledgment));
check('NOT ack: a question', !isAcknowledgment('Ok, what time?') && !isAcknowledgment('?') && !isAcknowledgment('¿A qué hora'));
check('NOT ack: a thumbs-down, an angry face, a question-mark emoji', ['\u{1F44E}', '\u{1F621}', '❓', 'ok \u{1F44E}'].every((t) => !isAcknowledgment(t)));
check('NOT ack: a Disliked or Questioned tap', !isAcknowledgment('Disliked “Hi Kathy”') && !isAcknowledgment('Questioned “Hi Kathy”'));
check('NOT ack: any other word', ['ok but please skip the back yard', 'no', 'No thanks', 'cancel', 'Thanks, the gate code is 1234', 'STOP', 'call me', 'ok tomorrow is bad'].every((t) => !isAcknowledgment(t)));
check('NOT ack: empty, or long', !isAcknowledgment('') && !isAcknowledgment('thanks '.repeat(20)));
check('reply text: name, number, department, words; emoji gone', customerReplyText({ name: 'Kathy Lee', phone: '+15597792803', department: 'daniel', body: 'Please skip tomorrow \u{1F64F}' }) === 'Customer reply from Kathy Lee (+15597792803) [Daniel]: Please skip tomorrow');
check('reply text: no name is the bare number', customerReplyText({ phone: '+15597792803', body: 'hello' }) === 'Customer reply from +15597792803: hello');
check('reply text: an emoji-only reply is said in words', customerReplyText({ phone: '+15597792803', body: '\u{1F44E}' }) === 'Customer reply from +15597792803: an emoji that may need a look (thumbs down)');
check('reply text: photos only', customerReplyText({ name: 'Kathy', phone: '+1', body: '', mediaCount: 2 }) === 'Customer Kathy (+1) sent 2 attachments');
check('reply text: crew are named as crew', customerReplyText({ name: 'Luis', phone: '+1', crew: true, body: 'running late' }).startsWith('Crew reply from Luis'));
check('reply text: stays plain', sanitizeOk(customerReplyText({ name: 'José', phone: '+1', body: 'mañana \u{1F600} ok' })));

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
