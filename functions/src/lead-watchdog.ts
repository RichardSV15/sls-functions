// Lead response watchdog — the rules. The scheduled function itself
// (`leadResponseWatchdog`) lives in index.ts next to the Twilio secrets.
//
// Speed to lead (website, 2026-10-21): every contact with a lead is recorded on
// `serviceRequests/{id}` — `firstContactAt` is the first text or call WE sent
// (written by the website's lib/leads/contact-store.ts, from Jazz the
// office-line texting agent or the office's "Log contact"). A lead that has
// waited more than 2 BUSINESS hours with no first contact gets ONE text to the
// office, then `contactEscalatedAt` is set so it never texts twice.
//
// Vercel is on the Hobby plan (crons at most once a day), which is why this
// runs here, every 15 minutes.
//
// Pure: no Firebase imports, so the rules can be checked offline.

/** Who gets the "lead waiting" text. */
export const LEAD_WATCHDOG_RECIPIENTS: { name: string; phone: string }[] = [
    { name: 'RS Office', phone: '+15598091230' },
    { name: 'Richard', phone: '+15595675330' },
];

/** Escalate after this many business minutes with no first contact. */
export const LEAD_WATCHDOG_LATE_BUSINESS_MINUTES = 120;
/** Only leads created this recently are considered. */
export const LEAD_WATCHDOG_LOOKBACK_HOURS = 48;
/** At most this many texts per run — a backlog should not become a text storm. */
export const LEAD_WATCHDOG_MAX_PER_RUN = 5;

const SITE = 'https://www.suarezlawnservices.com';

// Business hours, Pacific. Keep in step with BUSINESS_HOURS in the website repo
// (data/business.ts — must match the Google Business Profile): Mon–Sat
// 7:00 AM–7:30 PM, Sunday closed.
export const BUSINESS_HOURS = {
    days: [1, 2, 3, 4, 5, 6], // 0 = Sunday
    opens: { h: 7, m: 0 },
    closes: { h: 19, m: 30 },
};

const TZ = 'America/Los_Angeles';
const DAY_MS = 86_400_000;

function pacificParts(ms: number): { y: number; mo: number; d: number; h: number; mi: number } {
    const dtf = new Intl.DateTimeFormat('en-CA', {
        timeZone: TZ,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
    });
    const map: Record<string, number> = {};
    for (const p of dtf.formatToParts(new Date(ms))) if (p.type !== 'literal') map[p.type] = Number(p.value);
    return { y: map.year, mo: map.month, d: map.day, h: map.hour === 24 ? 0 : map.hour, mi: map.minute };
}

/** Pacific offset (ms to ADD to UTC) in force at an instant. */
function tzOffsetMs(at: Date): number {
    const p = pacificParts(at.getTime());
    return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi) - Math.floor(at.getTime() / 60_000) * 60_000;
}

/** Epoch ms of a Pacific wall-clock time. DST-safe (two passes). */
function pacificToMs(y: number, mo: number, d: number, h: number, mi: number): number {
    const guess = Date.UTC(y, mo - 1, d, h, mi);
    const first = guess - tzOffsetMs(new Date(guess));
    return guess - tzOffsetMs(new Date(first));
}

/**
 * Minutes between two instants that fall inside business hours. A lead that
 * arrives at 9 PM and is texted at 7:05 AM waited 5 business minutes. Same
 * rule as `businessMinutesBetween` in the website's lib/leads/contact.ts.
 */
export function businessMinutesBetween(startMs: number, endMs: number): number {
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return 0;
    const s = pacificParts(startMs);
    const e = pacificParts(endMs);
    const firstDay = Math.round(Date.UTC(s.y, s.mo - 1, s.d) / DAY_MS);
    const lastDay = Math.round(Date.UTC(e.y, e.mo - 1, e.d) / DAY_MS);
    let total = 0;
    for (let n = firstDay; n <= lastDay && n - firstDay <= 800; n++) {
        const t = new Date(n * DAY_MS);
        if (!BUSINESS_HOURS.days.includes(t.getUTCDay())) continue;
        const y = t.getUTCFullYear();
        const mo = t.getUTCMonth() + 1;
        const d = t.getUTCDate();
        const a = Math.max(pacificToMs(y, mo, d, BUSINESS_HOURS.opens.h, BUSINESS_HOURS.opens.m), startMs);
        const b = Math.min(pacificToMs(y, mo, d, BUSINESS_HOURS.closes.h, BUSINESS_HOURS.closes.m), endMs);
        if (b > a) total += b - a;
    }
    return Math.round(total / 60_000);
}

/** "12 m", "2 h 15 m", "14 h". */
export function formatMinutes(minutes: number): string {
    const m = Math.max(0, Math.round(minutes));
    if (m < 60) return `${m} m`;
    const h = Math.floor(m / 60);
    const rest = m % 60;
    if (h < 10 && rest > 0) return `${h} h ${rest} m`;
    return `${Math.round(m / 60)} h`;
}

/** The request fields the watchdog reads. */
export interface WatchdogLead {
    id: string;
    createdMs: number | null;
    mode: unknown;
    status: unknown;
    lostReason: unknown;
    dismissed: unknown;
    source: unknown;
    leadStage: unknown;
    firstContactAt: unknown;
    contactEscalatedAt: unknown;
    fullName: unknown;
    phoneNumber: unknown;
    serviceType: unknown;
}

export type WatchdogDecision =
    | { escalate: true; businessMinutes: number }
    | { escalate: false; reason: string };

/**
 * Should this lead text the office now?
 *
 * Only a lead nobody has touched: no first contact logged AND still New (a
 * person who moved it to Contacted reached them, even without logging how).
 * A truck-scan doc that never booked is skipped: those leads were made not to
 * interrupt anyone (sendCompletionNotification suppresses them by design).
 */
export function decideEscalation(lead: WatchdogLead, nowMs: number): WatchdogDecision {
    if (lead.createdMs === null) return { escalate: false, reason: 'no timestamp' };
    if (lead.mode === 'debug') return { escalate: false, reason: 'debug' };
    if (lead.contactEscalatedAt) return { escalate: false, reason: 'already escalated' };
    if (lead.firstContactAt) return { escalate: false, reason: 'contacted' };
    const status = typeof lead.status === 'string' && lead.status ? lead.status : 'new';
    if (status !== 'new') return { escalate: false, reason: `status ${status}` };
    if (lead.dismissed === true) return { escalate: false, reason: 'dismissed' };
    if (lead.source === 'truck_scan' && lead.leadStage !== 'booked') {
        return { escalate: false, reason: 'truck lead (never booked) — suppressed by design' };
    }
    if (nowMs - lead.createdMs > LEAD_WATCHDOG_LOOKBACK_HOURS * 3_600_000) {
        return { escalate: false, reason: 'older than the lookback' };
    }
    const businessMinutes = businessMinutesBetween(lead.createdMs, nowMs);
    if (businessMinutes <= LEAD_WATCHDOG_LATE_BUSINESS_MINUTES) {
        return { escalate: false, reason: `waited ${businessMinutes} business minutes` };
    }
    return { escalate: true, businessMinutes };
}

function fmtPhone(raw: unknown): string {
    const d = String(raw || '').replace(/\D/g, '').slice(-10);
    return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : String(raw || 'no phone');
}

/** The office text. Plain ASCII so it stays one GSM-7 message. */
export function escalationMessage(lead: WatchdogLead, businessMinutes: number): string {
    const created = lead.createdMs
        ? new Date(lead.createdMs).toLocaleString('en-US', {
              timeZone: TZ,
              weekday: 'short',
              hour: 'numeric',
              minute: '2-digit',
          })
        : 'unknown time';
    const type = String(lead.serviceType || 'request');
    const source = lead.source === 'office_line' ? ' (office line)' : '';
    // The link in the middle: a link that ENDS a text is its own iPhone bubble.
    return [
        `SLS: lead waiting ${formatMinutes(businessMinutes)} (business hours) with no reply.`,
        `${String(lead.fullName || 'No name')} - ${fmtPhone(lead.phoneNumber)}`,
        `${SITE}/service-request/${lead.id}`,
        `${type}${source}, came in ${created}`,
    ].join('\n');
}
