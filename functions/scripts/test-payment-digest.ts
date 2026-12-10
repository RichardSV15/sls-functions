// Offline checks for the renewal digest rules. Run: npx tsx scripts/test-payment-digest.ts
// Pure: no network, no Firestore, no texts.
import {
    DIGEST_MAX_NAMES,
    FIRST_PAYMENT_WAIT_MS,
    NEW_PLAN_MAX_WAIT_MS,
    textName,
    digestDue,
    digestEmail,
    digestText,
    routePayment,
    shortMoney,
    timeRange,
    type DigestItem,
} from '../src/payment-digest';

let failed = 0;
function check(name: string, ok: boolean, detail?: unknown) {
    if (ok) console.log(`  ok  ${name}`);
    else { failed++; console.error(`FAIL  ${name}`, detail ?? ''); }
}

const MIN = 60_000;
const at8 = Date.UTC(2026, 10, 30, 16, 0); // 8:00 AM Pacific (PST)

// ── routing ──
check('$0 is not a payment', routePayment({ amountPaid: 0, billingReason: 'subscription_cycle', wasFailing: false, priorPaidCount: 3 }) === 'skip');
check('a renewal on a plan that has paid before waits', routePayment({ amountPaid: 9000, billingReason: 'subscription_cycle', wasFailing: false, priorPaidCount: 1 }) === 'digest');
check('the first invoice of a new plan is a first payment', routePayment({ amountPaid: 9000, billingReason: 'subscription_create', wasFailing: false, priorPaidCount: 0 }) === 'first_payment');
check('first real money on a trial-start plan texts now', routePayment({ amountPaid: 9000, billingReason: 'subscription_cycle', wasFailing: false, priorPaidCount: 0 }) === 'instant');
check('a payment that had been failing texts now', routePayment({ amountPaid: 9000, billingReason: 'subscription_cycle', wasFailing: true, priorPaidCount: 5 }) === 'instant');
check('an office charge texts now', routePayment({ amountPaid: 9000, billingReason: 'manual', wasFailing: false, priorPaidCount: 5 }) === 'instant');
check('an added service texts now', routePayment({ amountPaid: 9000, billingReason: 'subscription_update', wasFailing: false, priorPaidCount: 5 }) === 'instant');
check('no billing reason texts now', routePayment({ amountPaid: 9000, billingReason: null, wasFailing: undefined, priorPaidCount: 5 }) === 'instant');
check('an old doc with no wasFailing field still waits', routePayment({ amountPaid: 9000, billingReason: 'subscription_cycle', wasFailing: undefined, priorPaidCount: 2 }) === 'digest');

// ── when the queue leaves ──
check('an empty queue never leaves', !digestDue([], at8));
check('a payment 10 minutes old waits', !digestDue([{ queuedAtMs: at8 }], at8 + 10 * MIN));
check('quiet for 30 minutes leaves', digestDue([{ queuedAtMs: at8 }, { queuedAtMs: at8 + 5 * MIN }], at8 + 35 * MIN));
check('a new arrival restarts the quiet window', !digestDue([{ queuedAtMs: at8 }, { queuedAtMs: at8 + 25 * MIN }], at8 + 35 * MIN));
check('a steady trickle still leaves at 2 hours', digestDue([{ queuedAtMs: at8 }, { queuedAtMs: at8 + 115 * MIN }], at8 + 120 * MIN));

// ── wording ──
check('whole dollars have no cents', shortMoney(9000) === '$90');
check('cents are kept', shortMoney(9050) === '$90.50');
check('thousands get a comma', shortMoney(184000) === '$1,840');
check('one minute is one time', timeRange([{ paidAtMs: at8 + 2 * MIN }]) === '8:02 AM');
check('a range inside the morning', timeRange([{ paidAtMs: at8 }, { paidAtMs: at8 + 12 * MIN }]) === '8:00-8:12 AM', timeRange([{ paidAtMs: at8 }, { paidAtMs: at8 + 12 * MIN }]));
check('a range across noon names both halves', timeRange([{ paidAtMs: at8 + 230 * MIN }, { paidAtMs: at8 + 245 * MIN }]) === '11:50 AM-12:05 PM');

const item = (n: number, cents: number): DigestItem => ({
    subId: `sub_${n}`, paymentId: `in_${n}`, customerName: `Customer ${n}`, amountCents: cents,
    department: 'richard', paidAtMs: at8 + n * 30_000, queuedAtMs: at8 + n * 30_000,
});

const three = digestText([item(1, 4500), item(2, 9000), item(3, 6000)], 'abc');
const threeLines = three.split('\n');
check('headline has the count and the total', threeLines[0] === 'SLS: 3 plan payments received, $195', threeLines[0]);
check('largest payment is listed first', threeLines[3] === 'Customer 2 $90', threeLines[3]);
check('three names, no "more" line', !three.includes('more'));
// A link that ENDS a text is its own iPhone bubble (Richard, 2026-12-09): it sits under the headline.
check('the link is under the headline, not the last line', threeLines[2] === 'https://www.suarezlawnservices.com/admin/notifications/payments?d=abc' && !threeLines[threeLines.length - 1].startsWith('https://'));

const one = digestText([item(1, 4500)], 'abc');
check('one payment is singular', one.startsWith('SLS: 1 plan payment received, $45'));

const twenty = Array.from({ length: 20 }, (_, i) => item(i + 1, 5000 + i * 100));
const big = digestText(twenty, 'xyz');
const bigLines = big.split('\n');
check('twenty payments list ten names', bigLines.filter((l) => l.startsWith('Customer ')).length === DIGEST_MAX_NAMES);
check('the rest are counted', big.includes('+10 more (full list at the link)'));
check('the total covers all twenty, not the ten shown', bigLines[0] === 'SLS: 20 plan payments received, $1,190', bigLines[0]);
check('twenty payments stay under 4 SMS segments', big.length <= 153 * 4, big.length);

// ── edge cases found in review (2026-11-29) ──
const longName = digestText([{ ...item(1, 9000), customerName: 'Bartholomew Montgomery-Fitzgerald the Third' }], 'a').split('\n')[3];
check('a long name is cut in the text', longName.length <= 28 + ' $90'.length && longName.endsWith('. $90'), longName);
check('an empty name still makes a line', textName('   ') === 'No name');
const DAY = 86_400_000;
check('today\'s payments show the time', timeRange([{ paidAtMs: at8 }], at8 + 45 * MIN) === '8:00 AM');
check('an imported old payment shows its day, not a bare time', timeRange([{ paidAtMs: at8 - 18 * DAY }], at8) === 'Paid Nov 12', timeRange([{ paidAtMs: at8 - 18 * DAY }], at8));
check('old payments across days show both days', timeRange([{ paidAtMs: at8 - 18 * DAY }, { paidAtMs: at8 - 16 * DAY }], at8) === 'Paid Nov 12 to Nov 14');
check('a renewal just before midnight, texted after it, shows its day', timeRange([{ paidAtMs: at8 + 15.9 * 60 * MIN }], at8 + 16.5 * 60 * MIN) === 'Paid Nov 30');
check('the payment waits longer than the new-plan alert watches', FIRST_PAYMENT_WAIT_MS > NEW_PLAN_MAX_WAIT_MS);
check('the new-plan alert watches past the 16 s seen live', NEW_PLAN_MAX_WAIT_MS >= 18_000 && NEW_PLAN_MAX_WAIT_MS <= 30_000);

const mail = digestEmail(twenty, 'xyz');
check('the email lists every payment', (mail.html.match(/Customer \d+</g) || []).length === 20);
check('the email subject has count and total', mail.subject === '20 plan payments received - $1,190');
check('a name cannot inject HTML', digestEmail([{ ...item(1, 100), customerName: '<b>x</b>' }], 'a').html.includes('&lt;b&gt;x&lt;/b&gt;'));

if (failed) { console.error(`\n${failed} check(s) failed`); process.exit(1); }
console.log('\nAll payment digest checks passed');
