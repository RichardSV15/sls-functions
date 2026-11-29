// Payment digest — the rules. The trigger and the scheduled function
// (`sendPaymentReceivedNotification`, `paymentDigest`) live in index.ts next to
// the Twilio secrets.
//
// Why (Richard, 2026-11-29): every plan charges at 8 AM, so renewals arrive
// together and each one texted six phones. A renewal is expected money; it does
// not need its own text. The team still hears AT ONCE about anything that is
// news: a first payment, an office charge, a payment that had been failing.
// Renewals wait in `payment_alert_queue` and leave as ONE text + ONE email once
// the queue has been quiet for a while.
//
// Pure: no Firebase imports, so the rules can be checked offline
// (functions/scripts/test-payment-digest.ts).

/** Send once no new renewal has arrived for this long. */
export const DIGEST_QUIET_MINUTES = 30;
/** ...or once the oldest waiting renewal is this old, quiet or not. */
export const DIGEST_MAX_WAIT_MINUTES = 120;
/** Names in the text. The rest are "+N more" behind the link. */
export const DIGEST_MAX_NAMES = 10;
/** One digest never holds more than this (Firestore transaction size). */
export const DIGEST_MAX_ITEMS = 200;
/** A digest whose text failed is tried again this many times in total. */
export const DIGEST_MAX_ATTEMPTS = 3;
/** The new-plan alert waits this long for the first payment to land. */
export const NEW_PLAN_WAIT_MS = 6_000;
/** A first payment waits this long for the new-plan alert to claim it. */
export const FIRST_PAYMENT_WAIT_MS = 20_000;

const SITE = 'https://www.suarezlawnservices.com';
const TZ = 'America/Los_Angeles';

export type PaymentRoute =
    /** $0: not a payment. */
    | 'skip'
    /** The first invoice of a new plan: goes in the new-plan text when it can. */
    | 'first_payment'
    /** News: text now, as before. */
    | 'instant'
    /** An expected renewal: wait for the digest. */
    | 'digest';

/**
 * Where one paid invoice goes. Anything we are not SURE is an ordinary renewal
 * is instant: a missing billing reason, a plan's first real money (a plan that
 * started on a trial pays first on a `subscription_cycle` invoice), a payment
 * that had been failing (the team was texted about the failure and is waiting).
 */
export function routePayment(p: {
    amountPaid: unknown;
    billingReason: unknown;
    /** The plan needed payment attention when this invoice was paid. */
    wasFailing: unknown;
    /** Other paid (> $0) payments already on this plan. */
    priorPaidCount: number;
}): PaymentRoute {
    const amount = typeof p.amountPaid === 'number' ? p.amountPaid : 0;
    if (!(amount > 0)) return 'skip';
    if (p.billingReason === 'subscription_create') return 'first_payment';
    if (p.billingReason === 'subscription_cycle' && p.wasFailing !== true && p.priorPaidCount > 0) return 'digest';
    return 'instant';
}

export interface DigestItem {
    subId: string;
    paymentId: string;
    customerName: string;
    amountCents: number;
    department: string | null;
    paidAtMs: number;
    queuedAtMs: number;
}

/** Is the waiting queue ready to leave? */
export function digestDue(
    items: { queuedAtMs: number }[],
    nowMs: number,
    opts: { quietMinutes?: number; maxWaitMinutes?: number } = {}
): boolean {
    if (!items.length) return false;
    const quiet = (opts.quietMinutes ?? DIGEST_QUIET_MINUTES) * 60_000;
    const maxWait = (opts.maxWaitMinutes ?? DIGEST_MAX_WAIT_MINUTES) * 60_000;
    let newest = -Infinity;
    let oldest = Infinity;
    for (const i of items) {
        if (i.queuedAtMs > newest) newest = i.queuedAtMs;
        if (i.queuedAtMs < oldest) oldest = i.queuedAtMs;
    }
    return nowMs - newest >= quiet || nowMs - oldest >= maxWait;
}

/** $90 / $90.50 / $1,840 — short, for a list line. */
export function shortMoney(cents: number): string {
    const dollars = (Number.isFinite(cents) ? cents : 0) / 100;
    const whole = Number.isInteger(dollars);
    return `$${dollars.toLocaleString('en-US', { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 })}`;
}

function pacificClock(ms: number): { time: string; ampm: string } {
    const s = new Date(ms).toLocaleTimeString('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' });
    const m = /^(\d{1,2}:\d{2})\s*(AM|PM)$/i.exec(s.replace(/ /g, ' '));
    return m ? { time: m[1], ampm: m[2].toUpperCase() } : { time: s, ampm: '' };
}

/** "8:02 AM" or "8:00-8:12 AM" or "11:50 AM-12:05 PM", Pacific. */
export function timeRange(items: { paidAtMs: number }[]): string {
    if (!items.length) return '';
    const first = pacificClock(Math.min(...items.map((i) => i.paidAtMs)));
    const last = pacificClock(Math.max(...items.map((i) => i.paidAtMs)));
    if (first.time === last.time && first.ampm === last.ampm) return `${first.time} ${first.ampm}`;
    if (first.ampm === last.ampm) return `${first.time}-${last.time} ${last.ampm}`;
    return `${first.time} ${first.ampm}-${last.time} ${last.ampm}`;
}

export function digestUrl(digestId: string): string {
    return `${SITE}/admin/notifications/payments?d=${encodeURIComponent(digestId)}`;
}

/** Largest first: the name the office most wants to see is never behind the link. */
export function orderItems<T extends { amountCents: number; customerName: string }>(items: T[]): T[] {
    return [...items].sort((a, b) => b.amountCents - a.amountCents || a.customerName.localeCompare(b.customerName));
}

export function totalCents(items: { amountCents: number }[]): number {
    return items.reduce((sum, i) => sum + (i.amountCents || 0), 0);
}

/** The one text for a batch of renewals. */
export function digestText(items: DigestItem[], digestId: string): string {
    const ordered = orderItems(items);
    const n = ordered.length;
    const lines: string[] = [
        `SLS: ${n} plan payment${n === 1 ? '' : 's'} received, ${shortMoney(totalCents(ordered))}`,
        timeRange(ordered),
    ];
    for (const i of ordered.slice(0, DIGEST_MAX_NAMES)) {
        lines.push(`${i.customerName || 'No name'} ${shortMoney(i.amountCents)}`);
    }
    if (n > DIGEST_MAX_NAMES) lines.push(`+${n - DIGEST_MAX_NAMES} more. Full list:`);
    lines.push(digestUrl(digestId));
    return lines.join('\n');
}

function esc(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** The one email: every payment, never cut short. */
export function digestEmail(items: DigestItem[], digestId: string): { subject: string; html: string } {
    const ordered = orderItems(items);
    const n = ordered.length;
    const total = shortMoney(totalCents(ordered));
    const cell = 'padding: 8px; border: 1px solid #ddd;';
    const rows = ordered
        .map(
            (i) => `
            <tr>
                <td style="${cell}"><a href="${SITE}/admin/subscriptions/${encodeURIComponent(i.subId)}">${esc(i.customerName || 'No name')}</a></td>
                <td style="${cell} text-align: right;">${shortMoney(i.amountCents)}</td>
                <td style="${cell}">${esc(i.department || '')}</td>
            </tr>`
        )
        .join('');
    return {
        subject: `${n} plan payment${n === 1 ? '' : 's'} received - ${total}`,
        html: `
            <h2>${n} plan payment${n === 1 ? '' : 's'} received: ${total}</h2>
            <p>${timeRange(ordered)} Pacific. Renewals only. A new customer's payment still alerts at once.</p>
            <table style="width: 100%; border-collapse: collapse;">
            <tr>
                <th style="${cell} text-align: left;">Customer</th>
                <th style="${cell} text-align: right;">Amount</th>
                <th style="${cell} text-align: left;">Department</th>
            </tr>${rows}
            </table>
            <p><a href="${digestUrl(digestId)}">Open this list in the admin</a></p>
        `,
    };
}
