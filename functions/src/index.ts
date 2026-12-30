// functions/src/index.ts

import * as functions from 'firebase-functions';
import { defineSecret } from 'firebase-functions/params';
import * as admin from 'firebase-admin';
import * as nodemailer from 'nodemailer';
import twilio from 'twilio';
import { prepareSmsBody } from './sms-text';
import { summarizeServiceRequest } from './ai-digest';
import {
    LEAD_WATCHDOG_LOOKBACK_HOURS,
    LEAD_WATCHDOG_MAX_PER_RUN,
    LEAD_WATCHDOG_RECIPIENTS,
    decideEscalation,
    escalationMessage,
    type WatchdogLead,
} from './lead-watchdog';
import {
    DIGEST_MAX_ATTEMPTS,
    DIGEST_MAX_ITEMS,
    DIGEST_STUCK_MINUTES,
    FIRST_PAYMENT_WAIT_MS,
    NEW_PLAN_MAX_WAIT_MS,
    NEW_PLAN_POLL_MS,
    digestDue,
    digestEmail,
    digestText,
    orderItems,
    routePayment,
    totalCents,
    type DigestItem,
} from './payment-digest';
import {
    DEFAULT_TEAM,
    QUEUE_MAX_ATTEMPTS,
    activePhones,
    customerReplyText,
    isAcknowledgment,
    isQuietNow,
    memberName,
    plainRequestSummary,
    queueItemDue,
    quietRelease,
    reactionRelayText,
    readRoster,
    requestSms,
    withLinkInside,
    type TeamMember,
} from './team-delivery';
const PdfPrinter = require('pdfmake');


// Initialize Firebase Admin SDK
admin.initializeApp();

// Define secrets (values stored in Cloud Secret Manager)
const gmailPass = defineSecret('GMAIL_PASS');
const twilioSid = defineSecret('TWILIO_SID');
const twilioToken = defineSecret('TWILIO_TOKEN');
const twilioPhone = defineSecret('TWILIO_PHONE');
// Shared bearer token that authenticates calls to the Next.js cron endpoints.
// Must equal the CRON_SECRET env var set in the Vercel project (Vercel used to
// send this header automatically for vercel.json crons; the every-15-min
// scheduled-sms job now lives here instead — see scheduledSmsRelay below).
const cronSecret = defineSecret('CRON_SECRET');
// Optional. Powers the concise service-request digest in the office SMS; when
// unset the alert falls back to the enumerated body and nothing breaks.
const anthropicKey = defineSecret('ANTHROPIC_API_KEY');
// 'true' = the lead watchdog really texts the office; anything else = DRY-RUN
// (it logs what it would send). Create it before the first deploy:
//   printf '%s' false | firebase functions:secrets:set LEAD_WATCHDOG_SMS_ENABLED --data-file -
const leadWatchdogSmsEnabled = defineSecret('LEAD_WATCHDOG_SMS_ENABLED');

const allSecrets = [gmailPass, twilioSid, twilioToken, twilioPhone, anthropicKey];

// Email config
const gmailUser = "RichardSV15@gmail.com";

// Email recipients. The LLC inbox is included so notifications land in the
// actively-monitored business account too (personal inboxes can filter
// self-/peer-sent Gmail unpredictably).
const recipientEmails = ['RichardSV15@gmail.com', 'DanielSV17@gmail.com', 'SuarezLawnServices.LLC@gmail.com'];

// Who gets team texts, and who the relay knows by name: ONE list, the Firestore
// doc `settings/team_recipients`, edited by the office at /admin/notifications
// (2026-11-29). Until then this file and the website each kept their own copy
// and they drifted (Inocencio got request alerts and no payment alerts for
// months). Rules and the fallback list: team-delivery.ts. A missing or broken
// doc means the default team, never silence.
let teamCache: { atMs: number; team: TeamMember[] } | null = null;

async function loadTeam(): Promise<TeamMember[]> {
    if (teamCache && Date.now() - teamCache.atMs < 60_000) return teamCache.team;
    try {
        const snap = await admin.firestore().collection('settings').doc('team_recipients').get();
        teamCache = { atMs: Date.now(), team: readRoster(snap.exists ? snap.data() : null) };
    } catch (err) {
        console.error('Could not read the team list, using the last known one:', err);
        if (!teamCache) return DEFAULT_TEAM.map((m) => ({ ...m }));
    }
    return teamCache!.team;
}

/** The phones a team text goes to: everyone on the list who is not paused. */
async function teamPhones(): Promise<string[]> {
    return activePhones(await loadTeam());
}

/** Every website and function team text reports its delivery here (website route). */
const TEAM_SMS_STATUS_URL = 'https://www.suarezlawnservices.com/api/twilio/sms-status';



// ── Utility Helpers ──

/** Map plan type slug to human-readable label */
/**
 * The team's test home address. Same rule as the website's
 * lib/analytics/test-identities.ts (keep the two copies the same): street line
 * "27 Burgan Ave" in any town, or the half-typed "27 Burgan"; never
 * "27 North Burgan Ave" or "127 Burgan Ave".
 */
function isTestAddress(address: unknown): boolean {
    if (typeof address !== 'string' || !address.trim()) return false;
    const first = address.split(',')[0].toLowerCase()
        .replace(/[.#]/g, ' ').replace(/\bavenue\b/g, 'ave').replace(/\s+/g, ' ').trim();
    return first === '27 burgan ave' || first.startsWith('27 burgan ave ') || first === '27 burgan';
}

function formatPlanType(planType: string): string {
    const labels: Record<string, string> = {
        // Never "Monthly": every plan is per visit, every 2 or 4 weeks. Same
        // names as the website's formatPlanName.
        'front_biweekly': 'Front Yard - Every 2 Weeks',
        'front_monthly': 'Front Yard - Every 4 Weeks',
        'front_back_biweekly': 'Front + Back Yard - Every 2 Weeks',
        'front_back_monthly': 'Front + Back Yard - Every 4 Weeks',
        'back_biweekly': 'Back Yard Only - Every 2 Weeks',
        'back_monthly': 'Back Yard Only - Every 4 Weeks',
    };
    return labels[planType] || planType;
}

/**
 * The office link a plan was paid on, read only when the plan doc is missing
 * its plan type or address (2026-12-09: a plan text said "Plan: N/A" while the
 * link said "Front & Back Yard Lawn Care Service, Every 4 Weeks"). null when
 * there is no link or nothing is missing. Never throws.
 */
async function planLinkFacts(data: FirebaseFirestore.DocumentData): Promise<{ serviceName: string; frequencyLabel: string; address: string } | null> {
    const id = typeof data.customLinkId === 'string' ? data.customLinkId.trim() : '';
    if (!id || (data.planType && data.address)) return null;
    try {
        const l = (await admin.firestore().collection('custom_links').doc(id).get()).data() || {};
        const s = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
        return { serviceName: s(l.serviceName), frequencyLabel: s(l.frequencyLabel), address: s(l.address) };
    } catch (err) {
        console.error(`Could not read link ${id} for the plan text:`, err);
        return null;
    }
}

/** "Front + Back Yard - Every 4 Weeks", else the link's own words, else NOT SET. Never "N/A". */
function planWords(planType: unknown, link: { serviceName: string; frequencyLabel: string } | null): string {
    const type = typeof planType === 'string' ? planType.trim() : '';
    if (type && type !== 'N/A') return formatPlanType(type);
    const fromLink = [link?.serviceName, link?.frequencyLabel?.toLowerCase()].filter(Boolean).join(', ');
    return fromLink || 'NOT SET (check the plan)';
}

/** Format cents to dollar string */
function formatPrice(cents: number): string {
    return `$${(cents / 100).toFixed(2)}`;
}

/** Format a Firestore timestamp or ISO string to readable Pacific Time date */
function formatDate(dateValue: any): string {
    if (!dateValue) return 'N/A';
    const date = dateValue.toDate ? dateValue.toDate() : new Date(dateValue);
    return date.toLocaleString('en-US', {
        timeZone: 'America/Los_Angeles',
        month: 'long',
        day: 'numeric',
        year: 'numeric',
    });
}

/** Capitalize first letter of a string */
function capitalize(str: string): string {
    if (!str) return str;
    return str.charAt(0).toUpperCase() + str.slice(1);
}


// ── Card special ("Friends & Neighbors") extras ──

/**
 * Payment methods offered on the card-special page. Collected as a PREFERENCE
 * only — that page never takes a payment. Mirrors PAYMENT_OPTIONS in the
 * Next.js app (lib/specials/types.ts).
 */
const PAYMENT_PREF_LABELS: Record<string, string> = {
    zelle: 'Zelle',
    venmo: 'Venmo',
    cashapp: 'Cash App',
    card: 'Credit / Debit (3% fee)',
    cash: 'Cash',
    check: 'Check',
};

/**
 * The bonus authorization (POST /api/specials/claim in the Next.js app) stamps
 * `neighborOffer` onto the request a beat AFTER the doc is created, so this
 * onCreate trigger races it. Wait briefly for the stamp rather than telling the
 * office "pending" on every single card lead — but keep the wait short: a lead
 * alert that arrives late is worse than one missing the honored flag.
 */
async function awaitNeighborOfferStamp(
    ref: FirebaseFirestore.DocumentReference,
    data: any
): Promise<any> {
    if (!data || data.source !== 'neighbor_offer' || data.neighborOffer) return data;
    for (let attempt = 0; attempt < 5; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 800));
        try {
            const fresh = (await ref.get()).data();
            if (fresh?.neighborOffer) return fresh;
        } catch (error) {
            console.error('Error re-reading request for neighborOffer stamp:', error);
            break;
        }
    }
    return data;
}

/**
 * Everything a card-special lead selected that exists NOWHERE else.
 *
 * The handwritten card price lives only in the photo, the bonus is labor the
 * crew actually has to perform, rush changes which day the truck goes, and the
 * back yard is a quote request rather than part of the booked plan. If these
 * don't ride along in the office SMS/email, the only way to see them is to open
 * the dashboard — which defeats the point of the alert.
 *
 * Each row carries two phrasings on purpose. The email is read at a desk and
 * gets the full sentence; the SMS shares a hard character budget with the rest
 * of the alert (a 2026-06-10 oversized body was silently dropped by the carrier
 * — Twilio 30019), so it gets the terse one. `smsValue: null` means email-only.
 */
function neighborOfferDetails(
    d: any
): { label: string; value: string; smsValue: string | null }[] {
    if (!d || d.source !== 'neighbor_offer') return [];

    const rows: { label: string; value: string; smsValue: string | null }[] = [];
    const add = (
        label: string,
        value: string | null | undefined,
        smsValue?: string | null
    ) => {
        if (value) {
            rows.push({ label, value, smsValue: smsValue === undefined ? value : smsValue });
        }
    };

    add('Card special', d.neighborOfferSlug ? String(d.neighborOfferSlug) : 'unknown batch');
    add('Plan picked', d.planType ? formatPlanType(String(d.planType)) : null);

    // The next date this street's rotation offers (stamped by the claim route
    // from the zone schedule, 'YYYY-MM-DD'). It's the date to tell the
    // customer, and what a rush request is jumping ahead of. Parsed as LOCAL
    // date parts — new Date('YYYY-MM-DD') reads UTC midnight and would render
    // the previous day in Pacific.
    const nextSvcRaw = d.neighborOffer?.nextServiceDate;
    if (typeof nextSvcRaw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(nextSvcRaw)) {
        const [y, m, day] = nextSvcRaw.split('-').map(Number);
        // UTC midnight read back in UTC: the calendar date stays put on any
        // server clock. (new Date(y, m-1, d) is UTC midnight on Cloud Functions,
        // and reading it in America/Los_Angeles printed the day before.)
        const label = new Date(Date.UTC(y, m - 1, day)).toLocaleDateString('en-US', {
            timeZone: 'UTC',
            weekday: 'short', month: 'short', day: 'numeric',
        });
        add(
            'Next route visit',
            `${label} — the customer was told this street's rotation date`,
            label
        );
    }

    // On this flow the card photo IS the price — the crew hand-wrote it for
    // that specific house and we honor whatever it says. No photo means nobody
    // knows what was promised.
    add(
        'Card price photo',
        d.special_offer_photo_url
            ? 'ATTACHED — read the handwritten price off it'
            : 'MISSING — confirm the price with the customer before scheduling',
        d.special_offer_photo_url ? 'attached (price is on it)' : 'MISSING — confirm price first'
    );
    if (typeof d.zonePricePerVisit === 'number' && d.zonePricePerVisit > 0) {
        add(
            'Zone price (reference)',
            `$${d.zonePricePerVisit}/visit for this address — never billed, use it to sanity-check the card`,
            `$${d.zonePricePerVisit}/visit (not billed — sanity-check the card)`
        );
    }
    if (typeof d.zoneMonthlyEstimateCents === 'number' && d.zoneMonthlyEstimateCents > 0) {
        // Email only, and the "/mo" is load-bearing: a recurring lead's value is
        // an INCREASE IN MRR, never a one-time job total.
        add('Est. value at zone price', `${formatPrice(d.zoneMonthlyEstimateCents)}/mo`, null);
    }

    // The `neighborOffer` stamp is the authority (server clock decided whether
    // the window was still open); `neighborOfferBonusRequested` is only what
    // the customer tapped.
    const stamped = d.neighborOffer;
    if (stamped && stamped.bonusId) {
        // A label can already name its visit ("… — on your second visit"); the
        // row adds "on visit N" itself, so drop the label's own words first
        // (it read "on your second visit on visit 2", 2026-12-10). Same rule
        // as `bonusLabelWithoutVisit` in the website's lib/specials/confirmation.ts.
        const label = String(stamped.bonusLabel || stamped.bonusId)
            .replace(/\*\*/g, '')
            .replace(/\s*[—–-]?\s*(on (your|the) (1st|2nd|first|second) visit|en su (primera|segunda) visita)\s*\.?\s*$/i, '')
            .trim();
        const visit = stamped.bonusVisit ? ` on visit ${stamped.bonusVisit}` : '';
        add(
            'Bonus',
            stamped.bonusHonored
                ? `${label}${visit} — HONORED, crew owes this`
                : `${label}${visit} — window closed, NOT owed (tell them before the visit)`,
            stamped.bonusHonored
                ? `${label}${visit} — OWED`
                : `${label}${visit} — NOT owed (window closed)`
        );
    } else if (d.neighborOfferBonusRequested) {
        add(
            'Bonus',
            `${d.neighborOfferBonusRequested} — picked, authorization still pending (check the dashboard)`,
            `${d.neighborOfferBonusRequested} — pending, see dashboard`
        );
    } else {
        add('Bonus', 'none picked');
    }

    if (d.rushRequested) {
        const fee = typeof d.rushFeeUsd === 'number' ? d.rushFeeUsd : 10;
        add(
            'RUSH',
            `wants a visit THIS WEEK instead of the next route pass (+$${fee} one time)`,
            `wants a visit THIS WEEK (+$${fee})`
        );
    }

    add('Pays by', d.preferredPayment
        ? (PAYMENT_PREF_LABELS[String(d.preferredPayment)] || String(d.preferredPayment))
        : null);

    if (d.backYardRequested) {
        const flags = [
            d.backYardGateLocked ? 'gate has a lock' : '',
            d.backYardPets ? 'pets in back' : '',
        ].filter(Boolean).join(', ');
        const suffix = flags ? ` · ${flags}` : '';
        add(
            'Back yard',
            `QUOTE REQUESTED, not booked — ${
                d.backYardPricing === 'on_site'
                    ? 'price it during the first front-yard visit'
                    : 'photos attached'
            }${suffix}`,
            `QUOTE ONLY — ${
                d.backYardPricing === 'on_site' ? 'price on 1st visit' : 'photos attached'
            }${suffix}`
        );
    }

    return rows;
}



/**
 * A truck-scan doc is written at the GATE — the moment the customer hands over
 * their details, BEFORE they've seen the price and decided. So this onCreate
 * trigger fires on what is often still just a lead, and the answer to "did they
 * actually book?" lands seconds to minutes later (POST /api/truck/complete, or
 * the Stripe webhook).
 *
 * Waiting ~30s here means the common case — someone who reads the price and
 * taps yes right away — produces ONE text that says BOOKED, instead of a lead
 * text followed by a booking text. A slower decider still gets the lead text
 * now, and the completion route sends the booking one when they finish.
 *
 * A lead alert arriving 30s late costs nothing; nobody dispatches a crew in
 * thirty seconds. Two texts for one customer costs attention, which is the
 * scarce thing.
 */
async function awaitTruckBookingStamp(
    ref: FirebaseFirestore.DocumentReference,
    data: any
): Promise<any> {
    if (!data || data.source !== 'truck_scan' || data.leadStage === 'booked') return data;
    for (let attempt = 0; attempt < 20; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        try {
            const fresh = (await ref.get()).data();
            if (fresh?.leadStage === 'booked') return fresh;
        } catch (error) {
            console.error('Error re-reading request for truck booking stamp:', error);
            break;
        }
    }
    return data;
}

/**
 * Everything a truck-scan lead decided that exists nowhere else in the alert.
 *
 * The two facts that change what the office DOES are at the top: whether this
 * is a booking or just a lead, and the price we quoted them. Unlike the card
 * special — where the handwritten photo is the price — this number came from
 * our own zone pricing, so the office is committed to it and must not quote
 * something different when they call.
 *
 * Same two-phrasing convention as neighborOfferDetails(): the email gets the
 * sentence, the SMS gets the terse form, `smsValue: null` means email-only.
 */
function truckScanDetails(
    d: any
): { label: string; value: string; smsValue: string | null }[] {
    if (!d || d.source !== 'truck_scan') return [];

    const rows: { label: string; value: string; smsValue: string | null }[] = [];
    const add = (
        label: string,
        value: string | null | undefined,
        smsValue?: string | null
    ) => {
        if (value) {
            rows.push({ label, value, smsValue: smsValue === undefined ? value : smsValue });
        }
    };

    const booked = d.leadStage === 'booked';
    const booking = d.truckBooking || {};
    const price = typeof booking.pricePerVisit === 'number' && booking.pricePerVisit > 0
        ? booking.pricePerVisit
        : (typeof d.zonePricePerVisit === 'number' && d.zonePricePerVisit > 0
            ? d.zonePricePerVisit
            : null);

    // Which truck earned this scan. One QR slug per truck, so this is how a
    // decal (and the route it drives) gets credit for the lead.
    add(
        'Truck',
        d.truckCode ? String(d.truckCode) : 'unknown (scanned without a truck code)',
        d.truckCode ? String(d.truckCode) : 'unknown code'
    );

    if (booked) {
        // How they said yes decides who does what next. A card customer is
        // already on autopay; a text-first customer needs the office to set
        // billing up by hand, and nobody has taken money from them yet.
        const path = booking.bookingPath;
        if (path === 'stripe') {
            add('Booked via', 'CARD ON FILE — Stripe checkout completed, autopay is live', 'CARD on file (autopay live)');
        } else if (path === 'stripe_started') {
            add(
                'Booked via',
                'started card checkout but has NOT paid — treat as a hot lead, not a customer',
                'started checkout, NOT paid'
            );
        } else {
            add(
                'Booked via',
                'NO CARD — they asked us to text them. Office sets up billing.',
                'NO CARD — office sets up billing'
            );
        }
    } else {
        add(
            'Stage',
            'LEAD ONLY — gave us their details and saw the price, has not booked',
            'LEAD only (saw price, no booking)'
        );
    }

    add('Plan', d.planType ? formatPlanType(String(d.planType)) : null);

    if (price) {
        // We quoted this off zone pricing, so it is what we owe them.
        add(
            'Price we QUOTED',
            `$${price}/visit — this is the number shown on their screen, honor it`,
            `$${price}/visit — QUOTED, honor it`
        );
    } else {
        add(
            'Price we QUOTED',
            'none — address is outside our route pricing, so they were told we would text a quote',
            'none — OUT OF AREA, owes a quote'
        );
    }

    // The date the page told them. Local date parts — new Date('YYYY-MM-DD')
    // reads UTC midnight and renders the previous day in Pacific.
    const nextSvcRaw = booking.nextServiceDate;
    if (typeof nextSvcRaw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(nextSvcRaw)) {
        const [y, m, day] = nextSvcRaw.split('-').map(Number);
        // UTC midnight read back in UTC: the calendar date stays put on any
        // server clock. (new Date(y, m-1, d) is UTC midnight on Cloud Functions,
        // and reading it in America/Los_Angeles printed the day before.)
        const label = new Date(Date.UTC(y, m - 1, day)).toLocaleDateString('en-US', {
            timeZone: 'UTC',
            weekday: 'short', month: 'short', day: 'numeric',
        });
        add('First visit told', `${label} — the date shown on their screen`, label);
    }

    // The gate takes phone OR email, so an alert with no phone is normal here
    // and the office needs to know to reply by email instead of calling.
    if (!d.phoneNumber) {
        add(
            'No phone given',
            'they left email only — reply by email, there is no number to call',
            'EMAIL ONLY (no phone)'
        );
    }

    return rows;
}


function getPdfFonts() {
    return {
        Helvetica: {
            normal: 'Helvetica',
            bold: 'Helvetica-Bold',
            italics: 'Helvetica-Oblique',
            bolditalics: 'Helvetica-BoldOblique',
        },
    };
}

function createPdfBuffer(docDefinition: any): Promise<Buffer> {
    const printer = new PdfPrinter(getPdfFonts());
    const pdfDoc = printer.createPdfKitDocument(docDefinition);
    const chunks: Buffer[] = [];

    return new Promise((resolve, reject) => {
        pdfDoc.on('data', (chunk: Buffer) => chunks.push(chunk));
        pdfDoc.on('end', () => resolve(Buffer.concat(chunks)));
        pdfDoc.on('error', reject);
        pdfDoc.end();
    });
}

function buildChecklistPdfDefinition(checklistId: string, checklist: any, title?: string) {
    const sections = Array.isArray(checklist?.sections) ? checklist.sections : [];
    const hazards = Array.isArray(checklist?.hazards) ? checklist.hazards : [];
    const signature = checklist?.signature || null;
    const generatedTitle = title || `DES Checklist Report`;
    const content: any[] = [
        { text: 'Suarez Lawn Services', style: 'header' },
        { text: generatedTitle, style: 'subheader' },
        {
            columns: [
                [
                    { text: `Checklist ID: ${checklistId}` },
                    { text: `Truck: ${checklist?.truckDisplayName || checklist?.truckId || 'N/A'}` },
                    { text: `Department: ${capitalize(checklist?.department || 'n/a')}` },
                ],
                [
                    { text: `Date: ${checklist?.date || 'N/A'}` },
                    { text: `Status: ${String(checklist?.status || 'N/A').replace('_', ' ')}` },
                    { text: `Completed By: ${checklist?.completedByName || 'N/A'}` },
                ],
            ],
            columnGap: 20,
            margin: [0, 0, 0, 12],
        },
    ];

    sections.forEach((section: any) => {
        content.push({ text: section?.title || 'Section', style: 'sectionHeader' });
        const items = Array.isArray(section?.items) ? section.items : [];
        if (items.length === 0) {
            content.push({ text: 'No items recorded.', margin: [0, 0, 0, 8] });
        } else {
            content.push({
                margin: [0, 0, 0, 8],
                layout: 'lightHorizontalLines',
                table: {
                    widths: [20, '*', 55, 55],
                    body: [
                        [
                            { text: '', bold: true },
                            { text: 'Item', bold: true },
                            { text: 'Source', bold: true },
                            { text: 'Status', bold: true },
                        ],
                        ...items.map((item: any) => [
                            { text: item?.checked ? '☑' : '☐', alignment: 'center' },
                            { text: item?.label || 'Item' },
                            { text: item?.source || 'base' },
                            { text: item?.flagged ? 'Flagged' : item?.checked ? 'Checked' : 'Unchecked' },
                        ]),
                    ],
                },
            });
        }

        if (section?.weatherData) {
            content.push({
                margin: [0, 0, 0, 8],
                text: `Weather: High ${section.weatherData.highTemp || 0}°F · Shade Ready: ${section.weatherData.shadeReady ? 'Yes' : 'No'} · Buddy System: ${section.weatherData.buddySystemOn ? 'Yes' : 'No'}`,
            });
        }
    });

    content.push({ text: 'Hazards', style: 'sectionHeader' });
    content.push({
        margin: [0, 0, 0, 8],
        layout: 'lightHorizontalLines',
        table: {
            widths: [55, 90, '*', '*', 45, 60],
            body: [
                [
                    { text: 'Time', bold: true },
                    { text: 'Location', bold: true },
                    { text: 'Hazard', bold: true },
                    { text: 'Corrective Action', bold: true },
                    { text: 'Fixed', bold: true },
                    { text: 'Date', bold: true },
                ],
                ...(hazards.length > 0
                    ? hazards.map((hazard: any) => [
                        { text: hazard?.time || 'N/A' },
                        { text: hazard?.location || 'N/A' },
                        { text: hazard?.hazardFound || 'N/A' },
                        { text: hazard?.correctiveAction || 'N/A' },
                        { text: hazard?.fixed ? 'Yes' : 'No' },
                        { text: hazard?.fixedDate || '—' },
                    ])
                    : [[
                        { text: '—' },
                        { text: '—' },
                        { text: 'No hazards recorded', colSpan: 4 },
                        {},
                        {},
                        {},
                    ]]),
            ],
        },
    });

    content.push({ text: 'Digital Signature', style: 'sectionHeader' });
    content.push({
        text: signature
            ? `Employee: ${signature.employeeName} (${signature.employeeUid}) · Phone: ${signature.employeePhone} · Timestamp: ${formatDate(signature.timestamp)}`
            : 'No submission signature recorded.',
        margin: [0, 0, 0, 8],
    });

    content.push({
        text: 'Legal basis: Cal/OSHA inspection records maintained electronically with authenticated submission, attribution, integrity, and retention.',
        style: 'footerNote',
    });

    return {
        pageMargins: [32, 32, 32, 32],
        content,
        styles: {
            header: { fontSize: 18, bold: true },
            subheader: { fontSize: 13, margin: [0, 4, 0, 12] },
            sectionHeader: { fontSize: 12, bold: true, margin: [0, 8, 0, 6] },
            footerNote: { fontSize: 9, italics: true, margin: [0, 12, 0, 0] },
        },
        defaultStyle: {
            font: 'Helvetica',
            fontSize: 10,
        },
    };
}

async function uploadBufferToStorage(storagePath: string, buffer: Buffer, contentType: string): Promise<string> {
    const bucket = admin.storage().bucket();
    const token = admin.firestore().collection('_').doc().id;
    const file = bucket.file(storagePath);

    await file.save(buffer, {
        resumable: false,
        metadata: {
            contentType,
            metadata: {
                firebaseStorageDownloadTokens: token,
            },
        },
    });

    return `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(storagePath)}?alt=media&token=${token}`;
}

async function uploadPdfBuffer(storagePath: string, buffer: Buffer): Promise<string> {
    return uploadBufferToStorage(storagePath, buffer, 'application/pdf');
}

async function generateChecklistPdfFile(checklistId: string, title?: string): Promise<{ pdfUrl: string; buffer: Buffer }> {
    const doc = await admin.firestore().collection('checklists').doc(checklistId).get();
    if (!doc.exists) {
        throw new Error('Checklist not found');
    }

    const checklist = doc.data()!;
    const pdfBuffer = await createPdfBuffer(
        buildChecklistPdfDefinition(checklistId, checklist, title)
    );
    const pdfUrl = await uploadPdfBuffer(`checklists/${checklistId}/report.pdf`, pdfBuffer);

    return { pdfUrl, buffer: pdfBuffer };
}

function getMonthRange(month?: string) {
    if (month) {
        if (!/^\d{4}-\d{2}$/.test(month)) {
            throw new Error('Invalid month format');
        }
        const [yearString, monthString] = month.split('-');
        const year = Number(yearString);
        const monthIndex = Number(monthString) - 1;
        if (!Number.isInteger(year) || !Number.isInteger(monthIndex) || monthIndex < 0 || monthIndex > 11) {
            throw new Error('Invalid month format');
        }

        const start = new Date(Date.UTC(year, monthIndex, 1));
        const end = new Date(Date.UTC(year, monthIndex + 1, 1));
        return {
            month,
            start: start.toISOString().slice(0, 10),
            end: end.toISOString().slice(0, 10),
            label: start.toLocaleString('en-US', {
                month: 'long',
                year: 'numeric',
                timeZone: 'America/Los_Angeles',
            }),
        };
    }

    const now = new Date();
    const start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const end = new Date(now.getFullYear(), now.getMonth(), 1);
    return {
        month: start.toISOString().slice(0, 7),
        start: start.toISOString().slice(0, 10),
        end: end.toISOString().slice(0, 10),
        label: start.toLocaleString('en-US', {
            month: 'long',
            year: 'numeric',
            timeZone: 'America/Los_Angeles',
        }),
    };
}

async function loadMonthlyChecklistEntries(filters: { month?: string; department?: string | null; truckId?: string | null }) {
    const range = getMonthRange(filters.month);
    const snapshot = await admin.firestore()
        .collection('checklists')
        .where('date', '>=', range.start)
        .where('date', '<', range.end)
        .get();

    const checklists = snapshot.docs
        .map((doc) => ({
            id: doc.id,
            ...doc.data(),
        }))
        .filter((entry: any) => {
            if (filters.department && entry.department !== filters.department) {
                return false;
            }
            if (filters.truckId && entry.truckId !== filters.truckId) {
                return false;
            }
            return true;
        })
        .sort((a: any, b: any) => {
            if (a.date === b.date) {
                return String(a.truckDisplayName || a.truckId || a.id).localeCompare(
                    String(b.truckDisplayName || b.truckId || b.id)
                );
            }
            return String(a.date || '').localeCompare(String(b.date || ''));
        });

    return { range, checklists };
}

async function generateMonthlyChecklistReportFile(filters: { month?: string; department?: string | null; truckId?: string | null }) {
    const { range, checklists } = await loadMonthlyChecklistEntries(filters);

    if (checklists.length === 0) {
        throw new Error('No checklists found for the selected month');
    }

    const scopeParts = [
        filters.department ? `Department: ${capitalize(filters.department)}` : null,
        filters.truckId ? `Truck: ${filters.truckId}` : null,
    ].filter(Boolean);
    const scopeLabel = scopeParts.length > 0 ? ` (${scopeParts.join(' · ')})` : '';

    const summaryDefinition = {
        pageMargins: [32, 32, 32, 32],
        content: [
            { text: 'Suarez Lawn Services', style: 'header' },
            { text: `Monthly Checklist Report - ${range.label}${scopeLabel}`, style: 'subheader' },
            {
                table: {
                    widths: ['*', 80, 90, 80],
                    body: [
                        [
                            { text: 'Truck', bold: true },
                            { text: 'Date', bold: true },
                            { text: 'Status', bold: true },
                            { text: 'Hazards', bold: true },
                        ],
                        ...checklists.map((entry: any) => [
                            { text: entry.truckDisplayName || entry.truckId || entry.id },
                            { text: entry.date || 'N/A' },
                            { text: String(entry.status || 'N/A').replace('_', ' ') },
                            { text: String((entry.hazards || []).length) },
                        ]),
                    ],
                },
            },
            ...checklists.flatMap((entry: any, index: number) => ([
                { text: '', pageBreak: index === 0 ? undefined : 'before' },
                ...buildChecklistPdfDefinition(entry.id, entry, `Checklist ${index + 1}`).content,
            ])),
        ],
        styles: {
            header: { fontSize: 18, bold: true },
            subheader: { fontSize: 13, margin: [0, 4, 0, 12] },
        },
        defaultStyle: {
            font: 'Helvetica',
            fontSize: 10,
        },
    };

    const pdfBuffer = await createPdfBuffer(summaryDefinition);
    const pathParts = ['reports', 'checklists', 'monthly', range.month];
    if (filters.department) pathParts.push(filters.department);
    if (filters.truckId) pathParts.push(filters.truckId);
    const storagePath = `${pathParts.join('/')}.pdf`;
    const pdfUrl = await uploadPdfBuffer(storagePath, pdfBuffer);

    return {
        pdfUrl,
        buffer: pdfBuffer,
        checklistCount: checklists.length,
        label: range.label,
    };
}

/**
 * Checklist submission alert — fires only on status transitions
 * (morning_complete or completed) and only if there are actionable
 * items: notes on required items, hazards, or unfixed defects.
 * Sends email only (no SMS) to the business inbox.
 */
export const onChecklistSubmissionAlert = functions
    .runWith({ secrets: allSecrets })
    .firestore
    .document('checklists/{checklistId}')
    .onUpdate(async (change, context) => {
        const beforeData = change.before.data();
        const afterData = change.after.data();

        if (!beforeData || !afterData) return null;

        const beforeStatus = String(beforeData.status || '');
        const afterStatus = String(afterData.status || '');

        // Only fire on actual submission transitions
        const isMorningSubmission = beforeStatus !== 'morning_complete' && afterStatus === 'morning_complete';
        const isDayCompletion = beforeStatus !== 'completed' && afterStatus === 'completed';

        if (!isMorningSubmission && !isDayCompletion) return null;

        // Collect actionable items: required items with notes, all hazards, unfixed flagged items
        const sections = Array.isArray(afterData.sections) ? afterData.sections : [];
        const hazards = Array.isArray(afterData.hazards) ? afterData.hazards : [];

        const itemsWithNotes: Array<{ label: string; note: string; photoUrls: string[] }> = [];
        sections.forEach((section: any) => {
            const items = Array.isArray(section?.items) ? section.items : [];
            items.forEach((item: any) => {
                if (item?.required && item?.note && String(item.note).trim()) {
                    itemsWithNotes.push({
                        label: String(item.label || 'Item'),
                        note: String(item.note),
                        photoUrls: Array.isArray(item.photoUrls) ? item.photoUrls : [],
                    });
                }
            });
        });

        const unfixedHazards = hazards.filter((h: any) => !h.fixed);

        // Nothing actionable — no email needed
        if (itemsWithNotes.length === 0 && hazards.length === 0) {
            return null;
        }

        const checklistId = context.params.checklistId;
        const adminLink = `https://www.suarezlawnservices.com/admin/checklists`;
        const truckName = afterData.truckDisplayName || afterData.truckId || checklistId;
        const submittedBy = afterData.morningCompletedByName || afterData.completedByName
            || afterData.signature?.employeeName || 'Field employee';
        const phase = isDayCompletion ? 'End of Day' : 'Morning Inspection';

        const notesHtml = itemsWithNotes.map((item) => `
            <li><strong>${item.label}</strong><br />
            Note: ${item.note}
            ${item.photoUrls.length > 0 ? `<br />Photos: ${item.photoUrls.join(', ')}` : ''}</li>
        `).join('');

        const hazardHtml = hazards.map((hazard: any) => `
            <li><strong>${hazard.hazardFound || 'N/A'}</strong><br />
            Location: ${hazard.location || 'N/A'} ·
            Fixed: ${hazard.fixed ? 'Yes' : '<strong style="color:red">No</strong>'}
            ${hazard.correctiveAction ? `<br />Action: ${hazard.correctiveAction}` : ''}
            ${(hazard.photoUrls || []).length > 0 ? `<br />Photos: ${hazard.photoUrls.join(', ')}` : ''}</li>
        `).join('');

        const subjectParts = [];
        if (unfixedHazards.length > 0) subjectParts.push(`${unfixedHazards.length} unfixed hazard(s)`);
        if (itemsWithNotes.length > 0) subjectParts.push(`${itemsWithNotes.length} noted issue(s)`);
        if (subjectParts.length === 0 && hazards.length > 0) subjectParts.push(`${hazards.length} hazard(s) reported`);

        const html = `
            <h2>Checklist Action Required</h2>
            <p><strong>Truck:</strong> ${truckName}<br />
            <strong>Submitted by:</strong> ${submittedBy}<br />
            <strong>Phase:</strong> ${phase}<br />
            <strong>Date:</strong> ${afterData.date || 'N/A'}</p>
            ${itemsWithNotes.length > 0 ? `<h3>Required Items with Notes</h3><ul>${notesHtml}</ul>` : ''}
            ${hazards.length > 0 ? `<h3>Hazards Reported</h3><ul>${hazardHtml}</ul>` : ''}
            <p><a href="${adminLink}">Open Admin Checklist View</a></p>
        `;

        await sendEmail(
            `Checklist: ${subjectParts.join(', ')} — ${truckName}`,
            html,
            { to: ['SuarezLawnServices.LLC@gmail.com'] }
        );

        return null;
    });

export const generateChecklistPdf = functions
    .https.onRequest(async (req, res) => {
        if (req.method !== 'POST') {
            res.status(405).json({ error: 'Method not allowed' });
            return;
        }

        try {
            const checklistId = String(req.body?.checklistId || '').trim();
            if (!checklistId) {
                res.status(400).json({ error: 'checklistId is required' });
                return;
            }

            const result = await generateChecklistPdfFile(checklistId);
            res.status(200).json(result);
        } catch (error: any) {
            console.error('Error generating checklist PDF:', error);
            res.status(500).json({ error: error?.message || 'Failed to generate checklist PDF' });
        }
    });

export const generateMonthlyChecklistReportPdf = functions
    .https.onRequest(async (req, res) => {
        if (req.method !== 'POST') {
            res.status(405).json({ error: 'Method not allowed' });
            return;
        }

        try {
            const month = req.body?.month ? String(req.body.month).trim() : undefined;
            const department = req.body?.department ? String(req.body.department).trim() : null;
            const truckId = req.body?.truckId ? String(req.body.truckId).trim() : null;

            const result = await generateMonthlyChecklistReportFile({
                month,
                department,
                truckId,
            });

            res.status(200).json(result);
        } catch (error: any) {
            console.error('Error generating monthly checklist PDF:', error);
            res.status(500).json({ error: error?.message || 'Failed to generate monthly checklist PDF' });
        }
    });

export const monthlyChecklistReport = functions
    .runWith({ secrets: allSecrets })
    .pubsub.schedule('0 8 1 * *')
    .timeZone('America/Los_Angeles')
    .onRun(async () => {
        let result;
        try {
            result = await generateMonthlyChecklistReportFile({});
        } catch (error: any) {
            if (error?.message === 'No checklists found for the selected month') {
                const range = getMonthRange();
                await sendEmail(
                    `Monthly Checklist Report - ${range.label}`,
                    `<p>No checklists were recorded for ${range.label}.</p>`,
                    { to: ['SuarezLawnServices.LLC@gmail.com'] }
                );
                return null;
            }

            throw error;
        }

        const range = getMonthRange();
        if (!result) {
            await sendEmail(
                `Monthly Checklist Report - ${range.label}`,
                `<p>No checklists were recorded for ${range.label}.</p>`,
                { to: ['SuarezLawnServices.LLC@gmail.com'] }
            );
            return null;
        }
        const attachmentName = `monthly-checklists-${range.start}.pdf`;

        await sendEmail(
            `Monthly Checklist Report - ${range.label}`,
            `<p>Attached is the checklist report for ${range.label}.</p>`,
            {
                to: ['SuarezLawnServices.LLC@gmail.com'],
                attachments: [
                    {
                        filename: attachmentName,
                        content: result.buffer,
                        contentType: 'application/pdf',
                    },
                ],
            }
        );

        return null;
    });


/**
 * Scheduled relay for the customer scheduled-SMS queue.
 *
 * Vercel's Hobby plan only allows once-daily crons, so the every-15-minutes
 * scheduled-sms poll can't live in vercel.json. This runs on Cloud Scheduler
 * instead and simply pings the existing Next.js endpoint
 * (GET /api/cron/scheduled-sms) with the shared CRON_SECRET bearer token — all
 * the send/re-arm logic stays in the Next.js app; this is just the heartbeat.
 *
 * The endpoint is itself gated behind SCHEDULED_SMS_ENABLED (dry-run until set),
 * so enabling actual sends is still a one-flag change in Vercel, unaffected by
 * this function.
 */
const SCHEDULED_SMS_ENDPOINT = 'https://www.suarezlawnservices.com/api/cron/scheduled-sms';

export const scheduledSmsRelay = functions
    .runWith({ secrets: [cronSecret], timeoutSeconds: 120 })
    .pubsub.schedule('*/15 * * * *')
    .timeZone('America/Los_Angeles')
    .onRun(async () => {
        const secret = cronSecret.value().trim();
        if (!secret) {
            console.error('[scheduledSmsRelay] CRON_SECRET is empty — skipping run');
            return null;
        }

        try {
            const res = await fetch(SCHEDULED_SMS_ENDPOINT, {
                method: 'GET',
                headers: { authorization: `Bearer ${secret}` },
            });
            const bodyText = await res.text();
            if (!res.ok) {
                console.error(`[scheduledSmsRelay] endpoint returned ${res.status}: ${bodyText.slice(0, 500)}`);
            } else {
                console.log(`[scheduledSmsRelay] ok: ${bodyText.slice(0, 500)}`);
            }
        } catch (error: any) {
            console.error('[scheduledSmsRelay] request failed:', error?.message || error);
        }

        return null;
    });


/**
 * Heartbeat for the welcome texts of special bookings (door card, truck page).
 *
 * Richard, 2026-12-10: the booking text waits about 10 minutes, so it lands
 * after the card step and can check off what the customer already did. The
 * website schedules it at sign-up; this pings GET /api/cron/welcome-texts every
 * 5 minutes (Vercel Hobby crons run once a day), so a text goes out 10–15
 * minutes after the sign-up. All send logic stays in the website
 * (lib/specials/welcome-text.ts); its own on/off switches still apply.
 */
const WELCOME_TEXTS_ENDPOINT = 'https://www.suarezlawnservices.com/api/cron/welcome-texts';
export const welcomeTextRelay = functions
    .runWith({ secrets: [cronSecret], timeoutSeconds: 120 })
    .pubsub.schedule('*/5 * * * *')
    .timeZone('America/Los_Angeles')
    .onRun(async () => {
        const secret = cronSecret.value().trim();
        if (!secret) {
            console.error('[welcomeTextRelay] CRON_SECRET is empty — skipping run');
            return null;
        }
        try {
            const res = await fetch(WELCOME_TEXTS_ENDPOINT, {
                method: 'GET',
                headers: { authorization: `Bearer ${secret}` },
            });
            const bodyText = await res.text();
            if (!res.ok) {
                console.error(`[welcomeTextRelay] endpoint returned ${res.status}: ${bodyText.slice(0, 500)}`);
            } else {
                console.log(`[welcomeTextRelay] ok: ${bodyText.slice(0, 500)}`);
            }
        } catch (error: any) {
            console.error('[welcomeTextRelay] request failed:', error?.message || error);
        }
        return null;
    });

/**
 * Lead response watchdog — every 15 minutes (Pacific).
 *
 * A live, non-spam request created in the last 48 h that has waited more than
 * 2 BUSINESS hours (Mon–Sat 7:00 AM–7:30 PM) with no first contact
 * (`firstContactAt`, written by the website when Jazz or the office logs the
 * first text or call) and is still New gets ONE text to the office
 * (LEAD_WATCHDOG_RECIPIENTS). `contactEscalatedAt` is claimed in a transaction
 * BEFORE the send, so a lead is texted at most once even if two runs overlap.
 *
 * DRY-RUN unless the LEAD_WATCHDOG_SMS_ENABLED secret is exactly 'true': the
 * run logs the text and marks the lead `contactEscalation.mode = 'dry_run'`
 * (so the log does not repeat every 15 minutes). Rules: lead-watchdog.ts.
 */
export const leadResponseWatchdog = functions
    .runWith({ secrets: [twilioSid, twilioToken, twilioPhone, leadWatchdogSmsEnabled], timeoutSeconds: 120 })
    .pubsub.schedule('*/15 * * * *')
    .timeZone('America/Los_Angeles')
    .onRun(async () => {
        const live = leadWatchdogSmsEnabled.value().trim() === 'true';
        const nowMs = Date.now();
        const db = admin.firestore();
        const snap = await db
            .collection('serviceRequests')
            .where('timestamp', '>=', admin.firestore.Timestamp.fromMillis(nowMs - LEAD_WATCHDOG_LOOKBACK_HOURS * 3_600_000))
            .get();

        const due: { ref: FirebaseFirestore.DocumentReference; lead: WatchdogLead; businessMinutes: number; visitorId: string | null }[] = [];
        for (const doc of snap.docs) {
            const x = doc.data();
            const lead: WatchdogLead = {
                id: doc.id,
                createdMs: x.timestamp?.toMillis?.() ?? null,
                mode: x.mode,
                status: x.status,
                lostReason: x.lostReason,
                dismissed: x.dismissed,
                source: x.source,
                leadStage: x.leadStage,
                firstContactAt: x.firstContactAt,
                contactEscalatedAt: x.contactEscalatedAt,
                fullName: x.fullName,
                phoneNumber: x.phoneNumber,
                serviceType: x.serviceType,
            };
            const decision = decideEscalation(lead, nowMs);
            if (decision.escalate) {
                due.push({
                    ref: doc.ref,
                    lead,
                    businessMinutes: decision.businessMinutes,
                    visitorId: typeof x.visitorId === 'string' && x.visitorId ? x.visitorId.slice(0, 100) : null,
                });
            }
        }
        // Longest wait first; a backlog is capped per run.
        due.sort((a, b) => (a.lead.createdMs ?? 0) - (b.lead.createdMs ?? 0));

        let handled = 0;
        for (const item of due) {
            if (handled >= LEAD_WATCHDOG_MAX_PER_RUN) break;
            // The office's own test visits are not leads.
            if (item.visitorId) {
                try {
                    const v = await db.collection('analytics_visitors').doc(item.visitorId).get();
                    if (v.exists && v.data()?.isInternal === true) continue;
                } catch (error) {
                    console.error('[leadResponseWatchdog] visitor check failed:', error);
                }
            }

            // Claim first: at most one text per lead, ever.
            const claimed = await db.runTransaction(async (tx) => {
                const fresh = await tx.get(item.ref);
                const f = fresh.data() || {};
                if (f.contactEscalatedAt || f.firstContactAt) return false;
                if ((typeof f.status === 'string' && f.status ? f.status : 'new') !== 'new') return false;
                tx.update(item.ref, {
                    contactEscalatedAt: admin.firestore.FieldValue.serverTimestamp(),
                    contactEscalation: {
                        mode: live ? 'sending' : 'dry_run',
                        businessMinutes: item.businessMinutes,
                        to: LEAD_WATCHDOG_RECIPIENTS.map((r) => r.phone),
                    },
                });
                return true;
            });
            if (!claimed) continue;
            handled++;

            const body = escalationMessage(item.lead, item.businessMinutes);
            if (!live) {
                console.log(`[leadResponseWatchdog] DRY-RUN — would text ${LEAD_WATCHDOG_RECIPIENTS.map((r) => r.name).join(', ')}:\n${body}`);
                continue;
            }
            try {
                const sids = await sendSMS(body, { to: LEAD_WATCHDOG_RECIPIENTS.map((r) => r.phone) });
                await item.ref.update({ 'contactEscalation.mode': 'sent', 'contactEscalation.sids': sids });
                console.log(`[leadResponseWatchdog] texted the office about ${item.lead.id}: ${sids.join(', ')}`);
            } catch (error: any) {
                console.error(`[leadResponseWatchdog] SMS failed for ${item.lead.id}:`, error?.message || error);
                await item.ref.update({ 'contactEscalation.mode': 'failed', 'contactEscalation.error': String(error?.message || error) });
            }
        }

        console.log(`[leadResponseWatchdog] ${live ? 'LIVE' : 'DRY-RUN'}: ${snap.size} recent requests, ${due.length} due, ${handled} handled`);
        return null;
    });


/**
 * Cloud Function to send an email upon service request creation.
 */
export const sendCompletionNotification = functions
    // 120s: a truck-scan lead waits up to ~30s for the booking stamp (see
    // awaitTruckBookingStamp) on top of the AI digest + email + SMS, which
    // would otherwise crowd the default 60s budget.
    .runWith({ secrets: allSecrets, timeoutSeconds: 120 })
    .firestore
    .document('serviceRequests/{requestId}')
    .onCreate(async (snapshot, context) => {
        let newValue = snapshot.data();
        const requestId = context.params.requestId;

        if (!newValue) {
            console.error('No data found in the new service request.');
            return null;
        }

        // A request at the test home address texts and emails no one (Richard,
        // 2026-10-25). It still shows on /admin/requests with a TEST badge.
        if (isTestAddress(newValue.address)) {
            try {
                await snapshot.ref.set(
                    { notifications: { suppressed: 'test_address', at: admin.firestore.FieldValue.serverTimestamp() } },
                    { merge: true }
                );
            } catch (error) {
                console.error('Error recording suppressed test request:', error);
            }
            console.log(`Test-address request ${requestId} — no team alert`);
            return null;
        }

        // Card-special leads get their bonus authorized a beat after the doc is
        // written — give that stamp a moment to land so the office alert can say
        // whether the bonus is actually owed. No-op for every other request.
        newValue = await awaitNeighborOfferStamp(snapshot.ref, newValue);

        // Truck-scan docs are written at the GATE, before the customer has
        // decided — wait briefly so a fast yes produces one BOOKED text
        // instead of a lead text chased by a booking text.
        newValue = await awaitTruckBookingStamp(snapshot.ref, newValue);
        const isTruckScan = newValue.source === 'truck_scan';
        const truckBooked = isTruckScan && newValue.leadStage === 'booked';

        const neighborRows = neighborOfferDetails(newValue);
        const truckRows = truckScanDetails(newValue);
        const neighborEmailRows = neighborRows.length
            ? `
            <tr>
            <td colspan="2" style="padding: 8px; border: 1px solid #ddd; background: #f1f5ec;"><strong>Card Special — customer selections</strong></td>
            </tr>
            ${neighborRows.map((r) => `
            <tr>
            <td style="padding: 8px; border: 1px solid #ddd;"><strong>${r.label}:</strong></td>
            <td style="padding: 8px; border: 1px solid #ddd;">${r.value}</td>
            </tr>
            `).join('')}`
            : '';

        const truckEmailRows = truckRows.length
            ? `
            <tr>
            <td colspan="2" style="padding: 8px; border: 1px solid #ddd; background: #f1f5ec;"><strong>Truck Scan — ${truckBooked ? 'BOOKED' : 'lead only'}</strong></td>
            </tr>
            ${truckRows.map((r) => `
            <tr>
            <td style="padding: 8px; border: 1px solid #ddd;"><strong>${r.label}:</strong></td>
            <td style="padding: 8px; border: 1px solid #ddd;">${r.value}</td>
            </tr>
            `).join('')}`
            : '';

        // Extract fields with default values
        const serviceType = newValue.serviceType || 'N/A';
        const customerName = newValue.fullName || 'N/A';
        const customerEmail = newValue.customerEmail || 'N/A'; // Optional: if you have customer's email


        // Construct the HTML email body
        const formattedTimestamp = newValue.timestamp
            ? newValue.timestamp.toDate().toLocaleString('en-US', {
                timeZone: 'America/Los_Angeles', // Convert to Pacific Time
                month: 'long',
                day: 'numeric',
                year: 'numeric',
                hour: 'numeric',
                minute: 'numeric',
                hour12: true
            })
            : 'N/A';

        const messageBody = `
            <h2>${isTruckScan
                ? (truckBooked ? 'Truck Scan — BOOKED' : 'Truck Scan — lead (no booking yet)')
                : 'New Service Request Created'}</h2>
            <p>A new service request has been created with the following details:</p>
            <table style="width: 100%; border-collapse: collapse;">
            <tr>
            <td style="padding: 8px; border: 1px solid #ddd;"><strong>Request ID:</strong></td>
            <td style="padding: 8px; border: 1px solid #ddd;">${requestId}</td>
            </tr>
            <tr>
            <td style="padding: 8px; border: 1px solid #ddd;"><strong>Name:</strong></td>
            <td style="padding: 8px; border: 1px solid #ddd;">${customerName}</td>
            </tr>
            <tr>
            <td style="padding: 8px; border: 1px solid #ddd;"><strong>Phone Number:</strong></td>
            <td style="padding: 8px; border: 1px solid #ddd;">${newValue.phoneNumber ? newValue.phoneNumber : 'N/A'}</td>
            </tr>
            <tr>
            <td style="padding: 8px; border: 1px solid #ddd;"><strong>Service Type:</strong></td>
            <td style="padding: 8px; border: 1px solid #ddd;">${serviceType}</td>
            </tr>
            <tr>
            <td style="padding: 8px; border: 1px solid #ddd;"><strong>Time:</strong></td>
            <td style="padding: 8px; border: 1px solid #ddd;">${formattedTimestamp}</td>
            </tr>
            <tr>
            <td style="padding: 8px; border: 1px solid #ddd;"><strong>Address:</strong></td>
            <td style="padding: 8px; border: 1px solid #ddd;">${newValue.address ? newValue.address : 'N/A'}</td>
            </tr>
            <tr>
            <td style="padding: 8px; border: 1px solid #ddd;"><strong>Recurring Info:</strong></td>
            <td style="padding: 8px; border: 1px solid #ddd;">${newValue.recurringServices ? newValue.recurringServices : 'N/A'}</td>
            </tr>
            <tr>
            <td style="padding: 8px; border: 1px solid #ddd;"><strong>One Time Services Wanted:</strong></td>
            <td style="padding: 8px; border: 1px solid #ddd;">${newValue.oneTimeServices ? newValue.oneTimeServices : 'N/A'}</td>
            </tr>
            <tr>
            <td style="padding: 8px; border: 1px solid #ddd;"><strong>Landscape Services Wanted:</strong></td>
            <td style="padding: 8px; border: 1px solid #ddd;">${newValue.landscapingServices ? newValue.landscapingServices : 'N/A'}</td>
            </tr>
            <tr>
            <td style="padding: 8px; border: 1px solid #ddd;"><strong>Optional Details:</strong></td>
            <td style="padding: 8px; border: 1px solid #ddd;">${newValue.optionalDetails ? newValue.optionalDetails : 'N/A'}</td>
            </tr>
            <tr>
            <td style="padding: 8px; border: 1px solid #ddd;"><strong>Additional Details:</strong></td>
            <td style="padding: 8px; border: 1px solid #ddd;">${newValue.additionalInfo ? newValue.additionalInfo : 'N/A'}</td>
            </tr>
            ${neighborEmailRows}
            ${truckEmailRows}
            ${customerEmail !== 'N/A' ? `
            <tr>
            <td style="padding: 8px; border: 1px solid #ddd;"><strong>Customer Email:</strong></td>
            <td style="padding: 8px; border: 1px solid #ddd;">${customerEmail}</td>
            </tr>
            ` : ''}
            </table>
        `;

        // Construct the SMS message body (compact, SMS-friendly).
        //
        // Long customer free-text MUST be truncated: a ~1,300-char pasted
        // project description pushed a request SMS past the carrier content
        // limit (Twilio error 30019) on 2026-06-10 and ALL recipients silently
        // missed it. Full details are always in the email + dashboard link.
        //
        // sendSMS() now also GSM-7 sanitizes and segment-caps every body, so the
        // caps here are about keeping the alert readable, not about delivery.
        const requestPhotoCount = Array.isArray(newValue.request_photo_urls)
            ? newValue.request_photo_urls.length
            : 0;

        // One Haiku call turns the selected options plus the customer's notes
        // into a couple of readable lines. Null means the model was unavailable
        // or had nothing to work with, and we fall through to the enumeration.
        // Truck-scan leads carry no free text (the gate asks four fields), and
        // the truck block below already states the plan, the price and the
        // stage. A digest there would just spend SMS characters restating
        // "recurring lawn maintenance".
        const aiDigest = isTruckScan ? null : await summarizeServiceRequest(
            {
                serviceType,
                recurringFrequency: newValue.recurringFrequency,
                recurringServices: newValue.recurringServices,
                oneTimeServices: newValue.oneTimeServices,
                landscapingServices: newValue.landscapingServices,
                optionalDetails: newValue.optionalDetails,
                additionalInfo: newValue.additionalInfo,
                photoCount: requestPhotoCount,
                hasPromoPhoto: newValue.special_offer_photo_url != null,
            },
            anthropicKey.value().trim() || undefined
        );

        // Two segments, not four (Richard, 2026-11-29): who, where, what, the
        // link. Rules: requestSms in team-delivery.ts. The card-special and
        // truck rows stay whole because each one changes what the crew does.
        const neighborSmsLines = neighborRows
            .filter((r) => r.smsValue)
            .map((r) => `${r.label}: ${r.smsValue}`);
        const truckSmsLines = truckRows
            .filter((r) => r.smsValue)
            .map((r) => `${r.label}: ${r.smsValue}`);
        const textMessageBody = requestSms({
            headline: isTruckScan
                ? (truckBooked ? 'SLS: TRUCK SCAN - BOOKED' : 'SLS: Truck scan lead (not booked)')
                : 'SLS: New request',
            name: customerName,
            phone: newValue.phoneNumber,
            address: newValue.address,
            // A truck scan has no notes; its rows below say the plan and price.
            summary: isTruckScan ? null : (aiDigest || plainRequestSummary({
                serviceType,
                recurringFrequency: newValue.recurringFrequency,
                recurringServices: newValue.recurringServices,
                oneTimeServices: newValue.oneTimeServices,
                landscapingServices: newValue.landscapingServices,
                optionalDetails: newValue.optionalDetails,
                additionalInfo: newValue.additionalInfo,
                photoCount: requestPhotoCount,
            })),
            link: `https://www.suarezlawnservices.com/service-request/${requestId}`,
            cardLines: neighborSmsLines,
            truckLines: truckSmsLines,
        });
        // sendSMS() applies the GSM-7 sanitize + 6-segment cap.

        const mode = newValue.mode || 'live';

        // A truck-scan doc that has not booked is a LEAD, and leads do not
        // interrupt anyone. The gate writes a doc for everyone who hands over
        // their details — that is the point of the page — so alerting on each
        // one would text the office for every scanner who looked at a price
        // and walked. They are all sitting in /admin/requests, and the
        // completion route texts the moment one actually books.
        const suppressLeadAlert = isTruckScan && !truckBooked;

        if (mode === 'live' && suppressLeadAlert) {
            // Still record the stage, so POST /api/truck/complete knows no
            // booking has been announced yet and must send its own.
            try {
                await snapshot.ref.set(
                    {
                        notifications: {
                            truckStage: 'contact',
                            suppressed: 'lead_only',
                            at: admin.firestore.FieldValue.serverTimestamp(),
                        },
                    },
                    { merge: true }
                );
            } catch (error) {
                console.error('Error recording suppressed truck lead:', error);
            }
            console.log(`Truck-scan LEAD (not booked) ${requestId} — alert suppressed`);
            return null;
        }

        if (mode === 'live') {
            // Per-channel result, written back to the request doc so the admin
            // dashboard can show delivery status instead of failures being
            // invisible (Twilio "accepted" ≠ delivered).
            const notifications: Record<string, unknown> = {};
            // What this alert actually announced. POST /api/truck/complete
            // reads it: if the office was told "lead" and the customer books
            // afterwards, that booking owes them a second text — and if they
            // were already told "BOOKED", it must not send one.
            if (isTruckScan) {
                notifications.truckStage = truckBooked ? 'booked' : 'contact';
            }

            console.log('LIVE MODE: Sending email');
            try {
                // The name is in the subject so Gmail does not fold every
                // request into one "New Service Request" thread.
                await sendEmail(`${isTruckScan ? 'Truck scan' : 'New request'} - ${customerName}${serviceType !== 'N/A' ? ` (${serviceType})` : ''}`, messageBody);
                console.log('Email sent successfully');
                notifications.email = { status: 'sent', to: recipientEmails };
            } catch (error) {
                console.error('Error sending email:', error);
                notifications.email = { status: 'failed', error: String(error) };
            }

            try {
                const statusCallback =
                    `https://us-central1-suarezlawnservices-sls.cloudfunctions.net/twilioSmsStatus?requestId=${requestId}`;
                const sids = await sendSMS(textMessageBody, { statusCallback });
                console.log('SMS accepted by Twilio:', sids.join(', '));
                // "accepted" — final per-recipient delivery status arrives via
                // the twilioSmsStatus callback and is recorded under
                // notifications.sms.delivery.{sid}.
                notifications.sms = { status: 'accepted', sids, to: await teamPhones() };
            } catch (error) {
                console.error('Error sending SMS:', error);
                notifications.sms = { status: 'failed', error: String(error) };
            }

            try {
                await snapshot.ref.set(
                    { notifications: { ...notifications, at: admin.firestore.FieldValue.serverTimestamp() } },
                    { merge: true }
                );
            } catch (error) {
                console.error('Error writing notification status:', error);
            }

        } else {
            console.log('DEBUG MODE: Email not sent');
            console.log('Email content:', messageBody);
        }

        return null;
    });


/**
 * Twilio SMS status callback — records the FINAL delivery status of each
 * team-notification SMS on the originating serviceRequests doc, and emails the
 * team when a message fails to deliver (e.g. carrier content filtering, which
 * Twilio reports AFTER accepting the send).
 *
 * Auth: instead of fragile signature/URL reconstruction, we require that the
 * posted MessageSid matches one of the SIDs we stored on the request doc when
 * sending — only Twilio (and this project) know those SIDs.
 */
export const twilioSmsStatus = functions
    .runWith({ secrets: allSecrets })
    .https.onRequest(async (req, res) => {
        try {
            const requestId = String(req.query.requestId || '');
            const messageSid = String(req.body?.MessageSid || req.body?.SmsSid || '');
            const messageStatus = String(req.body?.MessageStatus || '');
            const to = String(req.body?.To || '');
            const errorCode = req.body?.ErrorCode ? String(req.body.ErrorCode) : null;

            if (!requestId || !messageSid || !messageStatus) {
                res.status(400).send('Missing requestId, MessageSid, or MessageStatus');
                return;
            }

            const docRef = admin.firestore().collection('serviceRequests').doc(requestId);
            const snap = await docRef.get();
            if (!snap.exists) {
                res.status(404).send('Unknown request');
                return;
            }
            const data = snap.data() || {};
            const knownSids: string[] = data.notifications?.sms?.sids || [];
            if (!knownSids.includes(messageSid)) {
                console.error(`SID ${messageSid} not registered on request ${requestId}`);
                res.status(403).send('Unknown message SID');
                return;
            }

            const prevStatus: string | undefined =
                data.notifications?.sms?.delivery?.[messageSid]?.status;

            await docRef.set({
                notifications: {
                    sms: {
                        delivery: {
                            [messageSid]: {
                                to,
                                status: messageStatus,
                                errorCode,
                                at: admin.firestore.FieldValue.serverTimestamp(),
                            },
                        },
                    },
                },
            }, { merge: true });

            // The same row the website's status route writes, so the team list
            // on /admin/notifications counts new-request texts too.
            try {
                await admin.firestore().collection('team_sms_log').doc(messageSid).set({
                    to,
                    status: messageStatus,
                    errorCode,
                    updatedAtMs: Date.now(),
                    ...(prevStatus ? {} : { firstAtMs: Date.now() }),
                }, { merge: true });
            } catch (error) {
                console.error('Could not write the delivery log:', error);
            }

            // Terminal failure → alert the team by email (a different failure
            // domain than SMS). Guard against duplicate callbacks for the same
            // terminal status.
            const isFailure = messageStatus === 'undelivered' || messageStatus === 'failed';
            if (isFailure && prevStatus !== messageStatus) {
                const name = memberName(await loadTeam(), to) || to;
                console.error(`SMS to ${to} ${messageStatus} (error ${errorCode}) for request ${requestId}`);
                try {
                    await sendEmail(
                        `⚠️ SMS notification FAILED — service request ${requestId}`,
                        `<p>The new-service-request SMS to <strong>${name}</strong> (${to}) was ` +
                        `<strong>${messageStatus}</strong>${errorCode ? ` (Twilio error ${errorCode})` : ''}.</p>` +
                        `<p>Customer: ${data.fullName || 'N/A'} — ${data.phoneNumber || 'N/A'}</p>` +
                        `<p><a href="https://www.suarezlawnservices.com/service-request/${requestId}">View the request</a> ` +
                        `so it doesn't get missed.</p>`
                    );
                } catch (error) {
                    console.error('Error sending SMS-failure alert email:', error);
                }
            }

            res.status(200).send('OK');
        } catch (error) {
            console.error('twilioSmsStatus error:', error);
            res.status(500).send('Internal error');
        }
    });


/**
 * How a new plan doc came to exist — the first line of the team alert, so an
 * office-added property never reads as a new customer.
 */
function newPlanHeadline(data: FirebaseFirestore.DocumentData): string {
    if (data.lineRole === 'additional') return 'Property added to a plan';
    if (data.syncedFromStripe) return 'Plan synced from Stripe (not new)';
    switch (data.createdVia) {
        case 'checkout': return 'New plan, booked online!';
        case 'admin_custom_link': return 'New plan, paid on an office link';
        case 'admin_convert': return 'New plan, office converted a customer';
        case 'admin_add_service': return 'New plan, office added a property';
        default: return 'New plan';
    }
}

/** '2026-11-04' -> 'Wednesday, Nov 4'. The doc already holds the Pacific day. */
function formatServiceDate(ymd: string): string {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd || '');
    if (!m) return ymd || 'N/A';
    return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).toLocaleDateString('en-US', {
        weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC',
    });
}

/**
 * The ONE team alert (text + email) for a new plan. Every new
 * `subscriptions/{subId}` doc lands here: a website checkout, an office custom
 * link, an office convert, and a property the office adds. The website webhook
 * stopped sending its own team alert on 2026-10-28 (it still sends the
 * customer's welcome email), because every new plan texted the team twice.
 * Triggers on: subscriptions/{subId} — onCreate
 */
export const sendNewSubscriptionNotification = functions
    .runWith({ secrets: allSecrets })
    .firestore
    .document('subscriptions/{subId}')
    .onCreate(async (snapshot, context) => {
        const data = snapshot.data();
        const subId = context.params.subId;

        if (!data) {
            console.error('No data found in new subscription doc.');
            return null;
        }

        // The admin "New Subscription" toggle (settings/notifications
        // .newSubscriptionAlertEnabled, /admin/notifications). Fail-open, like
        // the payment-received toggle: a missing or unreadable doc sends.
        try {
            const settingsSnap = await admin.firestore()
                .collection('settings')
                .doc('notifications')
                .get();
            if (settingsSnap.exists && settingsSnap.data()?.newSubscriptionAlertEnabled === false) {
                console.log('New-plan team alert disabled via settings, skipping');
                return null;
            }
        } catch (err) {
            console.error('Could not read notification settings, defaulting to send:', err);
        }

        const headline = newPlanHeadline(data);
        const customerName = data.customerName || 'N/A';
        const customerPhone = data.customerPhone || 'N/A';
        const customerEmail = data.customerEmail || 'N/A';
        // A plan doc with no plan type or address: the office link it was paid on says what it is.
        const linkFacts = await planLinkFacts(data);
        const address = data.address || linkFacts?.address || 'MISSING (add it to the plan)';
        const plan = planWords(data.planType, linkFacts);
        const priceInCents = data.priceInCents || 0;
        const serviceDay = data.serviceDay || 'N/A';
        const firstVisit = formatServiceDate(data.nextServiceDate || '');
        const zoneName = data.zoneName || '';
        const department = data.department || 'N/A';
        const referredByCode = data.referredByCode || null;
        const adminLink = `https://www.suarezlawnservices.com/admin/subscriptions/${subId}`;

        // The first payment goes in THIS text (2026-11-29): a new plan that paid
        // on day one used to text the team twice, "new plan" then "payment
        // received". The payment doc lands 0 to 16 s after the plan doc, so
        // look every 6 s for up to 24 s and claim what is there. A payment that
        // lands later is not claimed and texts by itself.
        let paidTodayCents = 0;
        if (data.lineRole !== 'additional' && !data.syncedFromStripe) {
            try {
                for (let waited = 0; waited < NEW_PLAN_MAX_WAIT_MS && paidTodayCents === 0; waited += NEW_PLAN_POLL_MS) {
                    await sleep(NEW_PLAN_POLL_MS);
                    paidTodayCents = await claimFirstPayments(subId);
                }
            } catch (err) {
                console.error('Could not look for the first payment, alert goes without it:', err);
            }
        }
        const paidToday = paidTodayCents > 0 ? formatPrice(paidTodayCents) : null;

        const row = (label: string, value: string) => `
            <tr>
                <td style="padding: 8px; border: 1px solid #ddd;"><strong>${label}:</strong></td>
                <td style="padding: 8px; border: 1px solid #ddd;">${value}</td>
            </tr>`;

        // HTML email
        const emailHtml = `
            <h2>${headline}</h2>
            <table style="width: 100%; border-collapse: collapse;">
            ${row('Customer', customerName)}
            ${row('Phone', customerPhone)}
            ${row('Email', customerEmail)}
            ${row('Address', address)}
            ${row('Plan', plan)}
            ${row('Price', `${formatPrice(priceInCents)} per visit`)}
            ${paidToday ? row('Paid today', paidToday) : ''}
            ${row('Service Day', capitalize(serviceDay))}
            ${row('First Visit', firstVisit)}
            ${row('Zone', zoneName || 'none')}
            ${row('Department', capitalize(department))}
            ${referredByCode ? row('Referred By', referredByCode) : ''}
            </table>
            <p><a href="${adminLink}">View in Admin Panel</a></p>
        `;

        // SMS
        const smsLines: string[] = [];
        smsLines.push(`SLS: ${headline}`);
        smsLines.push('');
        smsLines.push(`Customer: ${customerName}`);
        smsLines.push(`Phone: ${customerPhone}`);
        smsLines.push(`Address: ${address}`);
        smsLines.push(`Plan: ${plan}`);
        smsLines.push(`Price: ${formatPrice(priceInCents)} per visit`);
        if (paidToday) smsLines.push(`Paid today: ${paidToday}`);
        smsLines.push(`Service Day: ${capitalize(serviceDay)}`);
        smsLines.push(`First Visit: ${firstVisit}`);
        smsLines.push(zoneName ? `Zone: ${zoneName}  Dept: ${capitalize(department)}` : `Dept: ${capitalize(department)}`);
        if (referredByCode) smsLines.push(`Referred by: ${referredByCode}`);
        // The link after the customer and phone: a link that ENDS a text is its own iPhone bubble.
        const smsBody = withLinkInside(smsLines, adminLink, 4).join('\n');

        try {
            await sendEmail(`${headline} - ${customerName}`, emailHtml);
            console.log('New subscription email sent');
        } catch (error) {
            console.error('Error sending new subscription email:', error);
        }

        try {
            await sendSMS(smsBody);
            console.log('New subscription SMS sent');
        } catch (error) {
            console.error('Error sending new subscription SMS:', error);
        }

        return null;
    });


/**
 * Cloud Function to notify the team when a subscription payment is received.
 * Triggers on: subscriptions/{subId}/payments/{paymentId} — onCreate
 */
export const sendPaymentReceivedNotification = functions
    .runWith({ secrets: allSecrets })
    .firestore
    .document('subscriptions/{subId}/payments/{paymentId}')
    .onCreate(async (snapshot, context) => {
        const paymentData = snapshot.data();
        const subId = context.params.subId;

        if (!paymentData) {
            console.error('No data found in payment doc.');
            return null;
        }

        // A $0 invoice is not a payment. The website's charge-time realign
        // moves a plan's billing moment with trial_end, and Stripe closes the
        // old period with a $0 invoice: every plan at once after a DST change
        // (13 "Payment received $0.00" texts on 2026-09-21). A new plan's $0
        // first invoice is already announced by sendNewSubscriptionNotification.
        if ((paymentData.amountPaid || 0) <= 0) {
            console.log(`Payment ${context.params.paymentId} on ${subId} is $0 (${paymentData.billingReason || 'no billing reason'}), no team alert`);
            return null;
        }

        // Respect the admin "Payment Received" team-alert toggle
        // (settings/notifications.paymentReceivedAlertEnabled, surfaced at
        // /admin/notifications). Fail-open: if the doc is missing or unreadable,
        // send anyway — the alert is the safe default.
        //
        // `paymentDigestEnabled` (same doc) is the renewal digest's switch. Off
        // or unreadable = every payment texts by itself, as it always has, and
        // the digest is only WRITTEN (dry run) so the office can read what it
        // would have said at /admin/notifications/payments.
        let digestEnabled = false;
        let newPlanAlertOn = true;
        try {
            const settingsSnap = await admin.firestore()
                .collection('settings')
                .doc('notifications')
                .get();
            const settings = settingsSnap.exists ? settingsSnap.data() || {} : {};
            if (settings.paymentReceivedAlertEnabled === false) {
                console.log('Payment-received team alert disabled via settings, skipping');
                return null;
            }
            digestEnabled = settings.paymentDigestEnabled === true;
            newPlanAlertOn = settings.newSubscriptionAlertEnabled !== false;
        } catch (err) {
            console.error('Could not read notification settings, defaulting to send:', err);
        }

        // Fetch parent subscription for customer details
        const subDoc = await admin.firestore()
            .collection('subscriptions')
            .doc(subId)
            .get();

        if (!subDoc.exists) {
            console.error(`Parent subscription ${subId} not found for payment notification`);
            return null;
        }

        const subData = subDoc.data()!;
        const customerName = subData.customerName || 'N/A';
        const amountPaid = paymentData.amountPaid || 0;

        // News texts now; an expected renewal waits for the digest
        // (payment-digest.ts). Anything that goes wrong here texts now.
        let route: ReturnType<typeof routePayment> = 'instant';
        try {
            const others = await snapshot.ref.parent.get();
            const priorPaidCount = others.docs.filter(
                (d) => d.id !== snapshot.id && (d.data().amountPaid || 0) > 0
            ).length;
            route = routePayment({
                amountPaid,
                billingReason: paymentData.billingReason,
                wasFailing: paymentData.wasFailing,
                priorPaidCount,
            });
        } catch (err) {
            console.error('Could not route the payment alert, sending now:', err);
        }

        if (route === 'digest') {
            let queued = false;
            try {
                await admin.firestore().collection('payment_alert_queue').doc(snapshot.id).create({
                    subId,
                    paymentId: snapshot.id,
                    customerName,
                    amountCents: amountPaid,
                    department: subData.department || paymentData.department || null,
                    paidAtMs: paymentData.paidAt?.toMillis?.() ?? Date.now(),
                    queuedAt: admin.firestore.FieldValue.serverTimestamp(),
                    queuedAtMs: Date.now(),
                    // shadow = this payment ALSO texted by itself (digest off).
                    shadow: !digestEnabled,
                    digestId: null,
                });
                queued = true;
            } catch (err: any) {
                if (err?.code === 6 || err?.code === 'already-exists') {
                    console.log(`Payment ${snapshot.id} is already queued for the digest`);
                    return null;
                }
                console.error('Could not queue the payment for the digest, sending now:', err);
            }
            if (queued && digestEnabled) {
                console.log(`Payment ${snapshot.id} on ${subId} queued for the renewal digest`);
                return null;
            }
        }

        if (route === 'first_payment' && newPlanAlertOn) {
            // The new-plan text carries a first payment ("Paid today"). Give it
            // time to claim this one; text only if it did not.
            await sleep(FIRST_PAYMENT_WAIT_MS);
            try {
                const mine = await admin.firestore().runTransaction(async (tx) => {
                    const fresh = await tx.get(snapshot.ref);
                    if (fresh.data()?.teamAlert) return false;
                    tx.update(snapshot.ref, { teamAlert: 'own_text' });
                    return true;
                });
                if (!mine) {
                    console.log(`Payment ${snapshot.id} on ${subId} is in the new-plan text, no second text`);
                    return null;
                }
            } catch (err) {
                console.error('Could not claim the first payment, sending now:', err);
            }
        }

        const invoiceId = paymentData.stripeInvoiceId || 'N/A';
        const planType = subData.planType || 'N/A';
        const subscriptionStatus = subData.status || 'N/A';
        const adminLink = `https://www.suarezlawnservices.com/admin/subscriptions/${subId}`;

        // HTML email
        const emailHtml = `
            <h2>Payment Received</h2>
            <p>A subscription payment has been received:</p>
            <table style="width: 100%; border-collapse: collapse;">
            <tr>
                <td style="padding: 8px; border: 1px solid #ddd;"><strong>Customer:</strong></td>
                <td style="padding: 8px; border: 1px solid #ddd;">${customerName}</td>
            </tr>
            <tr>
                <td style="padding: 8px; border: 1px solid #ddd;"><strong>Amount:</strong></td>
                <td style="padding: 8px; border: 1px solid #ddd;">${formatPrice(amountPaid)}</td>
            </tr>
            <tr>
                <td style="padding: 8px; border: 1px solid #ddd;"><strong>Plan:</strong></td>
                <td style="padding: 8px; border: 1px solid #ddd;">${formatPlanType(planType)}</td>
            </tr>
            <tr>
                <td style="padding: 8px; border: 1px solid #ddd;"><strong>Invoice ID:</strong></td>
                <td style="padding: 8px; border: 1px solid #ddd;">${invoiceId}</td>
            </tr>
            <tr>
                <td style="padding: 8px; border: 1px solid #ddd;"><strong>Status:</strong></td>
                <td style="padding: 8px; border: 1px solid #ddd;">${subscriptionStatus}</td>
            </tr>
            </table>
            <p><a href="${adminLink}">View in Admin Panel</a></p>
        `;

        // SMS
        // The link after the customer and amount, never last (one iPhone bubble).
        // How a failing payment got fixed, when the customer did it on the fix
        // link (the website webhook writes `fixedVia` on the payment doc).
        // "Did they try the same card, or switch cards?" ASCII only.
        const fixedHow =
            paymentData.fixedVia === 'retry'
                ? 'How: The customer tried the same card again on the link'
                : paymentData.fixedVia === 'new_card'
                    ? 'How: The customer entered a different card on the link'
                    // The admin's "Try the card again" button (website:
                    // app/api/admin/subscriptions/[id]/retry-card).
                    : paymentData.fixedVia === 'office'
                        ? `How: ${String(paymentData.fixedBy || '').replace(/[^\x20-\x7E]/g, '').trim() || 'The office'} tried the card again from the admin`
                        : null;
        const smsBody = withLinkInside([
            'SLS: Payment received!',
            '',
            `Customer: ${customerName}`,
            `Amount: ${formatPrice(amountPaid)}`,
            ...(fixedHow ? [fixedHow] : []),
            `Plan: ${planWords(subData.planType, await planLinkFacts(subData))}`,
            `Invoice: ${invoiceId}`,
            `Status: ${subscriptionStatus}`,
        ], adminLink, fixedHow ? 5 : 4).join('\n');

        try {
            await sendEmail(`Payment Received - ${customerName}`, emailHtml);
            console.log('Payment received email sent');
        } catch (error) {
            console.error('Error sending payment received email:', error);
        }

        try {
            // Money that is in needs nobody at night: it waits for 7 AM.
            await sendSMS(smsBody, { quiet: true });
            console.log('Payment received SMS sent');
        } catch (error) {
            console.error('Error sending payment received SMS:', error);
        }

        return null;
    });


function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Claim every paid, unannounced payment on a brand-new plan for the new-plan
 * text. Returns the cents claimed. The claim is a transaction on the payment
 * doc, the same field `sendPaymentReceivedNotification` claims, so exactly one
 * of the two texts mentions the money.
 */
async function claimFirstPayments(subId: string): Promise<number> {
    const db = admin.firestore();
    const snap = await db.collection('subscriptions').doc(subId).collection('payments').get();
    let cents = 0;
    for (const doc of snap.docs) {
        if (!((doc.data().amountPaid || 0) > 0)) continue;
        const claimed = await db.runTransaction(async (tx) => {
            const fresh = await tx.get(doc.ref);
            const f = fresh.data() || {};
            if (f.teamAlert || !((f.amountPaid || 0) > 0)) return 0;
            tx.update(doc.ref, { teamAlert: 'new_plan_text' });
            return f.amountPaid as number;
        });
        cents += claimed;
    }
    return cents;
}

/** Text each phone by itself so one bad number cannot hide the others' result. */
async function sendDigestSms(body: string, phones: string[]): Promise<{ sent: string[]; failed: string[]; error: string | null }> {
    const sent: string[] = [];
    const failed: string[] = [];
    let error: string | null = null;
    for (const phone of phones) {
        try {
            await sendSMS(body, { to: [phone] });
            sent.push(phone);
        } catch (err: any) {
            failed.push(phone);
            error = String(err?.message || err);
        }
    }
    return { sent, failed, error };
}

/**
 * Renewal digest — every 10 minutes (Pacific).
 *
 * Renewals wait in `payment_alert_queue` (written by
 * `sendPaymentReceivedNotification`). Once the queue has been quiet for 30
 * minutes, or its oldest item is 2 hours old, they leave as ONE text + ONE
 * email, recorded in `payment_digests/{id}` (the page behind the text's link).
 *
 * The digest doc is created and every item stamped with its id in ONE
 * transaction BEFORE the send, so two overlapping runs cannot text a payment
 * twice. A text that failed is retried for the phones that did not get it.
 *
 * `shadow` items already texted by themselves (the digest switch was off):
 * their digest is written with status 'dry_run' and never sent.
 */
export const paymentDigest = functions
    .runWith({ secrets: allSecrets, timeoutSeconds: 120 })
    .pubsub.schedule('*/10 * * * *')
    .timeZone('America/Los_Angeles')
    .onRun(async () => {
        const db = admin.firestore();
        const nowMs = Date.now();

        // The Payment Received switch can go off while renewals wait. Then
        // nothing is texted: the digest is recorded as 'muted'.
        let muted = false;
        try {
            const settingsSnap = await db.collection('settings').doc('notifications').get();
            muted = settingsSnap.exists && settingsSnap.data()?.paymentReceivedAlertEnabled === false;
        } catch (err) {
            console.error('[paymentDigest] could not read settings, sending:', err);
        }

        // 0. A digest that was claimed and never finished (the run died between
        // the claim and the send). Its payments are stamped, so nothing else
        // will ever text them: send it again. A second copy beats silence.
        try {
            const stuckSnap = await db.collection('payment_digests').where('status', '==', 'sending').get();
            for (const doc of stuckSnap.docs) {
                if (nowMs - (doc.data().createdAtMs || 0) < DIGEST_STUCK_MINUTES * 60_000) continue;
                await doc.ref.update({ status: 'failed', failedPhones: await teamPhones(), error: 'never finished sending' });
            }
        } catch (err) {
            console.error('[paymentDigest] stuck pass failed:', err);
        }

        // 1. A digest whose text did not reach everyone.
        try {
            const failedSnap = await db.collection('payment_digests').where('status', '==', 'failed').get();
            for (const doc of failedSnap.docs) {
                const d = doc.data();
                const attempts = d.attempts || 1;
                const phones: string[] = Array.isArray(d.failedPhones) ? d.failedPhones : [];
                if (attempts >= DIGEST_MAX_ATTEMPTS || !phones.length || !d.smsBody) {
                    await doc.ref.update({ status: 'gave_up' });
                    continue;
                }
                const result = await sendDigestSms(d.smsBody, phones);
                await doc.ref.update({
                    attempts: attempts + 1,
                    status: result.failed.length ? 'failed' : 'sent',
                    failedPhones: result.failed,
                    ...(result.sent.length ? { sentPhones: admin.firestore.FieldValue.arrayUnion(...result.sent) } : {}),
                    error: result.error,
                    ...(result.failed.length ? {} : { sentAt: admin.firestore.FieldValue.serverTimestamp() }),
                });
            }
        } catch (err) {
            console.error('[paymentDigest] retry pass failed:', err);
        }

        // Renewals that finish their wait at night leave at 7 AM (quiet hours).
        if (await quietHoursOn() && isQuietNow(nowMs)) return null;

        // 2. What is waiting.
        const waiting = await db.collection('payment_alert_queue').where('digestId', '==', null).limit(DIGEST_MAX_ITEMS * 2).get();
        if (waiting.empty) return null;

        for (const shadow of [false, true]) {
            const docs = waiting.docs.filter((d) => (d.data().shadow === true) === shadow).slice(0, DIGEST_MAX_ITEMS);
            if (!docs.length) continue;
            if (!digestDue(docs.map((d) => ({ queuedAtMs: d.data().queuedAtMs || 0 })), nowMs)) continue;

            // 3. Claim: the digest doc and every item's stamp, or nothing.
            const digestRef = db.collection('payment_digests').doc();
            const items: DigestItem[] = await db.runTransaction(async (tx) => {
                const fresh = await tx.getAll(...docs.map((d) => d.ref));
                const open = fresh.filter((f) => f.exists && f.data()?.digestId === null);
                if (!open.length) return [];
                const list: DigestItem[] = orderItems(open.map((f) => {
                    const x = f.data()!;
                    return {
                        subId: String(x.subId || ''),
                        paymentId: String(x.paymentId || f.id),
                        customerName: String(x.customerName || 'No name'),
                        amountCents: Number(x.amountCents) || 0,
                        department: x.department ? String(x.department) : null,
                        paidAtMs: Number(x.paidAtMs) || 0,
                        queuedAtMs: Number(x.queuedAtMs) || 0,
                    };
                }));
                tx.create(digestRef, {
                    createdAt: admin.firestore.FieldValue.serverTimestamp(),
                    createdAtMs: nowMs,
                    status: shadow ? 'dry_run' : muted ? 'muted' : 'sending',
                    count: list.length,
                    totalCents: totalCents(list),
                    firstPaidAtMs: Math.min(...list.map((i) => i.paidAtMs)),
                    lastPaidAtMs: Math.max(...list.map((i) => i.paidAtMs)),
                    items: list,
                    smsBody: digestText(list, digestRef.id, nowMs),
                    attempts: shadow || muted ? 0 : 1,
                });
                for (const f of open) tx.update(f.ref, { digestId: digestRef.id });
                return list;
            });
            if (!items.length) continue;

            const body = digestText(items, digestRef.id, nowMs);
            if (shadow) {
                console.log(`[paymentDigest] DRY-RUN ${digestRef.id}: ${items.length} payments already texted one by one. The digest would say:\n${body}`);
                continue;
            }
            if (muted) {
                console.log(`[paymentDigest] ${digestRef.id}: ${items.length} payments recorded, Payment Received alerts are off`);
                continue;
            }

            // 4. Send. Nothing below may undo the claim.
            const result = await sendDigestSms(body, await teamPhones());
            await digestRef.update({
                status: result.failed.length ? 'failed' : 'sent',
                sentPhones: result.sent,
                failedPhones: result.failed,
                error: result.error,
                ...(result.failed.length ? {} : { sentAt: admin.firestore.FieldValue.serverTimestamp() }),
            }).catch((err) => console.error('[paymentDigest] could not record the send:', err));

            try {
                const mail = digestEmail(items, digestRef.id, nowMs);
                await sendEmail(mail.subject, mail.html);
            } catch (err) {
                console.error('[paymentDigest] email failed:', err);
            }
            console.log(`[paymentDigest] ${digestRef.id}: ${items.length} payments, text to ${result.sent.length} phones, ${result.failed.length} failed`);
        }
        return null;
    });


/**
 * Cloud Function to notify the team on subscription status changes.
 * Handles: payment_failed and canceled status transitions.
 * Triggers on: subscriptions/{subId} — onUpdate
 */
export const onSubscriptionStatusChange = functions
    .runWith({ secrets: allSecrets })
    .firestore
    .document('subscriptions/{subId}')
    .onUpdate(async (change, context) => {
        const beforeData = change.before.data();
        const afterData = change.after.data();
        const subId = context.params.subId;

        const beforeStatus = beforeData.status;
        const afterStatus = afterData.status;

        // Only proceed if status actually changed
        if (beforeStatus === afterStatus) {
            return null;
        }

        if (afterStatus === 'payment_failed') {
            await notifyPaymentFailed(subId, afterData);
        } else if (afterStatus === 'canceled') {
            await notifyCancellation(subId, afterData);
        }

        return null;
    });


/**
 * Email the team about a failed payment. No text: the website's
 * `invoice.payment_failed` webhook sends the ONE team text (with phone,
 * address, plan and the retry link), on every failed attempt. This function
 * used to text too, so the team got two texts for each first failure
 * (2026-10-27). The email stays.
 */
async function notifyPaymentFailed(
    subId: string,
    data: FirebaseFirestore.DocumentData
): Promise<void> {
    // One invoice covers every property on a bundled plan, and the webhook
    // marks each property's doc payment_failed — email once, from the plan's
    // own doc, not once per property.
    if (data.lineRole === 'additional') {
        console.log(`Payment failed on an additional property (${subId}) — the plan's own doc emails`);
        return;
    }
    const customerName = data.customerName || 'N/A';
    const customerPhone = data.customerPhone || 'N/A';
    const address = data.address || 'N/A';
    const planType = data.planType || 'N/A';
    const priceInCents = data.priceInCents || 0;
    const adminLink = `https://www.suarezlawnservices.com/admin/subscriptions/${subId}`;
    // The customer's "update your card and retry" link. The website's webhook
    // writes `paymentFixToken` in the SAME update that sets payment_failed, so it
    // is on afterData here (website: lib/stripe/payment-fix.ts). It never
    // expires; a Stripe portal URL would be dead by the time the office sent it.
    const token = typeof data.paymentFixToken === 'string' ? data.paymentFixToken : '';
    const fixLink = /^[A-Za-z0-9_-]{32}$/.test(token)
        ? `https://www.suarezlawnservices.com/pay/${token}`
        : '';
    const amountCents = typeof data.lastFailedAmountCents === 'number' && data.lastFailedAmountCents > 0
        ? data.lastFailedAmountCents
        : priceInCents;
    // Why the card failed and what to do. The website's webhook reads Stripe's
    // reason and writes it as `lastFailure` in the SAME update that sets
    // payment_failed (website: lib/stripe/payment-failure.ts). The plain words
    // are worked out there (lib/stripe/decline-reasons.ts): this repo keeps no
    // copy of the table. Absent when Stripe could not be read.
    const failure = data.lastFailure && typeof data.lastFailure === 'object' ? data.lastFailure : null;
    const esc = (v: unknown) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const failurePlain = failure && typeof failure.plain === 'string' ? failure.plain : '';
    const failureAction = failure && typeof failure.actionLabel === 'string' ? failure.actionLabel : '';
    const failureCode = failure ? (failure.declineCode || failure.code || '') : '';
    // The website stores a "Wait..." label for a first failure of a good card
    // that Stripe will retry by itself (website: waitForStripe). Then this is a
    // notice, not a job: no "follow up", no customer link.
    const waiting = /^Wait\b/.test(failureAction);
    const nextTryUnix = failure && typeof failure.nextAttemptAt === 'number' ? failure.nextAttemptAt : 0;
    const nextTryLabel = waiting && nextTryUnix > 0
        ? new Date(nextTryUnix * 1000).toLocaleString('en-US', {
            timeZone: 'America/Los_Angeles', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
        })
        : '';
    const failureRows = failurePlain
        ? `
        <tr>
            <td style="padding: 8px; border: 1px solid #ddd;"><strong>Why it failed:</strong></td>
            <td style="padding: 8px; border: 1px solid #ddd;">${esc(failurePlain)}${failureCode ? ` <span style="color:#777;">(${esc(failureCode)})</span>` : ''}</td>
        </tr>
        <tr>
            <td style="padding: 8px; border: 1px solid #ddd;"><strong>What to do:</strong></td>
            <td style="padding: 8px; border: 1px solid #ddd;">${esc(failureAction)}${failure.tellCustomer === false ? '<br><strong style="color:#d32f2f;">Do not tell the customer this reason. Say their bank declined the charge.</strong>' : ''}</td>
        </tr>`
        : '';

    const emailHtml = `
        ${waiting
            ? `<h2 style="color: #b45309;">Payment did not go through. The system will retry</h2>
        <p style="color: #b45309;"><strong>No action yet.</strong> The system (Stripe) tries the card again${nextTryLabel ? ` ${esc(nextTryLabel)} (about)` : ' by itself'}. Do not contact the customer yet. The customer was not emailed. The team gets a text if that try fails too.</p>`
            : `<h2 style="color: #d32f2f;">Payment Failed</h2>
        <p style="color: #d32f2f;">A subscription payment has failed. Please follow up with the customer:</p>`}
        <table style="width: 100%; border-collapse: collapse;">
        <tr>
            <td style="padding: 8px; border: 1px solid #ddd;"><strong>Customer:</strong></td>
            <td style="padding: 8px; border: 1px solid #ddd;">${customerName}</td>
        </tr>
        <tr>
            <td style="padding: 8px; border: 1px solid #ddd;"><strong>Phone:</strong></td>
            <td style="padding: 8px; border: 1px solid #ddd;">${customerPhone}</td>
        </tr>
        <tr>
            <td style="padding: 8px; border: 1px solid #ddd;"><strong>Address:</strong></td>
            <td style="padding: 8px; border: 1px solid #ddd;">${address}</td>
        </tr>
        <tr>
            <td style="padding: 8px; border: 1px solid #ddd;"><strong>Plan:</strong></td>
            <td style="padding: 8px; border: 1px solid #ddd;">${formatPlanType(planType)}</td>
        </tr>
        <tr>
            <td style="padding: 8px; border: 1px solid #ddd;"><strong>Amount:</strong></td>
            <td style="padding: 8px; border: 1px solid #ddd;">${formatPrice(amountCents)}</td>
        </tr>${failureRows}
        </table>
        ${fixLink && !waiting ? `<p><strong>Send the customer this link to update their card and retry:</strong><br><a href="${fixLink}">${fixLink}</a></p>` : ''}
        <p><a href="${adminLink}">View in Admin Panel</a></p>
    `;

    try {
        await sendEmail(waiting ? `Payment did not go through, will retry - ${customerName}` : `Payment Failed - ${customerName}`, emailHtml);
        console.log('Payment failed email sent');
    } catch (error) {
        console.error('Error sending payment failed email:', error);
    }
}


/** Send cancellation notification to the team */
async function notifyCancellation(
    subId: string,
    data: FirebaseFirestore.DocumentData
): Promise<void> {
    const customerName = data.customerName || 'N/A';
    const planType = data.planType || 'N/A';
    const priceInCents = data.priceInCents || 0;
    const canceledAt = data.canceledAt ? formatDate(data.canceledAt) : 'N/A';
    const adminLink = `https://www.suarezlawnservices.com/admin/subscriptions/${subId}`;

    const emailHtml = `
        <h2>Subscription Canceled</h2>
        <p>A customer has canceled their subscription:</p>
        <table style="width: 100%; border-collapse: collapse;">
        <tr>
            <td style="padding: 8px; border: 1px solid #ddd;"><strong>Customer:</strong></td>
            <td style="padding: 8px; border: 1px solid #ddd;">${customerName}</td>
        </tr>
        <tr>
            <td style="padding: 8px; border: 1px solid #ddd;"><strong>Plan:</strong></td>
            <td style="padding: 8px; border: 1px solid #ddd;">${formatPlanType(planType)}</td>
        </tr>
        <tr>
            <td style="padding: 8px; border: 1px solid #ddd;"><strong>Price:</strong></td>
            <td style="padding: 8px; border: 1px solid #ddd;">${formatPrice(priceInCents)}</td>
        </tr>
        <tr>
            <td style="padding: 8px; border: 1px solid #ddd;"><strong>Canceled At:</strong></td>
            <td style="padding: 8px; border: 1px solid #ddd;">${canceledAt}</td>
        </tr>
        </table>
        <p><a href="${adminLink}">View in Admin Panel</a></p>
    `;

    // The link after the customer, never last (one iPhone bubble).
    const smsBody = withLinkInside([
        'SLS: Subscription CANCELED',
        '',
        `Customer: ${customerName}`,
        `Plan: ${planWords(data.planType, await planLinkFacts(data))}`,
        `Price: ${formatPrice(priceInCents)}`,
        `Canceled: ${canceledAt}`,
    ], adminLink, 3).join('\n');

    try {
        await sendEmail(`Subscription Canceled - ${customerName}`, emailHtml);
        console.log('Cancellation email sent');
    } catch (error) {
        console.error('Error sending cancellation email:', error);
    }

    try {
        await sendSMS(smsBody, { quiet: true });
        console.log('Cancellation SMS sent');
    } catch (error) {
        console.error('Error sending cancellation SMS:', error);
    }
}


/**
 * Team SMS relay — incoming messages to the Twilio number from a team member
 * are forwarded (text + any MMS media) to the other office staff
 * (Richard / Daniel / Julia), prefixed with the sender's name.
 *
 * Loop safety: only messages FROM a known team member's personal number are
 * relayed, the sender is excluded from the recipients, and anything claiming
 * to be from our own Twilio number is dropped. Forwarded messages go out from
 * the Twilio number, so a reply to a forward re-enters here as a new
 * team-member message — relayed once to the others, never echoed back.
 *
 * NOTE: Twilio signs the EXACT webhook URL configured in the Twilio console.
 * We pin that URL as a constant instead of reconstructing it from forwarded
 * headers (the old reconstruction was fragile). If the webhook URL in the
 * Twilio console ever changes, update TWILIO_WEBHOOK_URL to match.
 */
const TWILIO_WEBHOOK_URL =
    'https://us-central1-suarezlawnservices-sls.cloudfunctions.net/handleIncomingSms';

export const handleIncomingSms = functions
    .runWith({ secrets: allSecrets })
    .https.onRequest(async (req, res) => {
        // Twilio expects a TwiML response; an empty <Response/> means
        // "handled, don't auto-reply to the sender".
        const respondTwiml = () => {
            res.status(200).type('text/xml').send('<Response></Response>');
        };

        try {
            if (req.method !== 'POST') {
                res.status(405).send('Method not allowed');
                return;
            }

            // Firebase already parses the urlencoded body into req.body.
            const params = (req.body || {}) as Record<string, string>;

            // Signature is an exact-bytes HMAC — .trim() matters: secret values
            // stored with a trailing newline broke validation for months while
            // outbound API calls (which tolerate whitespace) kept working.
            const authToken = twilioToken.value().trim();
            const twilioSignature = String(req.headers['x-twilio-signature'] || '');
            const isValid = twilio.validateRequest(
                authToken,
                twilioSignature,
                TWILIO_WEBHOOK_URL,
                params
            );
            if (!isValid) {
                console.error('Invalid Twilio signature');
                res.status(403).send('Invalid Twilio signature');
                return;
            }

            const fromNumber = String(params.From || '');
            const messageBody = String(params.Body || '').trim();

            // Collect MMS attachments (MediaUrl0..N) so images/files relay too.
            const numMedia = Math.min(parseInt(String(params.NumMedia || '0'), 10) || 0, 10);
            const mediaUrls: string[] = [];
            for (let i = 0; i < numMedia; i++) {
                const url = params[`MediaUrl${i}`];
                if (url) mediaUrls.push(String(url));
            }

            console.log(`Received message from ${fromNumber} (${mediaUrls.length} media):`, messageBody);

            const twilioNumber = twilioPhone.value().trim();
            if (!fromNumber || fromNumber === twilioNumber) {
                // Our own number or malformed — never relay (loop guard).
                respondTwiml();
                return;
            }

            const team = await loadTeam();
            const senderName = memberName(team, fromNumber);
            if (!senderName) {
                // Not a team member — a customer replying to the notification
                // line. Instead of dropping it: look them up by phone to find
                // their department, forward the message to that department's
                // monitored number (or the team), and auto-reply pointing them
                // to that number so nothing is lost.
                console.log('Customer inbound from', fromNumber);
                const digitsOnly = (s: string) => (s || '').replace(/\D/g, '');
                const last10 = (s: string) => digitsOnly(s).slice(-10);
                const toE164 = (s: string): string | null => {
                    const d = digitsOnly(s);
                    if (d.length === 10) return `+1${d}`;
                    if (d.length === 11 && d.startsWith('1')) return `+${d}`;
                    return null;
                };

                const fromLast10 = last10(fromNumber);
                let matchedName = '';
                let dept = '';
                try {
                    const subs = await admin.firestore().collection('subscriptions').get();
                    let best: any = null;
                    subs.forEach((doc) => {
                        const d = doc.data();
                        if (last10(String(d.customerPhone || '')) === fromLast10) {
                            if (!best || (d.status === 'active' && best.status !== 'active')) best = d;
                        }
                    });
                    if (best) {
                        matchedName = String(best.customerName || '');
                        dept = String(best.department || '');
                    }
                } catch (e) {
                    console.error('customer subscription lookup failed:', e);
                }

                // Not a plan customer: the person may be on the reminder list
                // (a customer or a crew member the office texts on a schedule)
                // or have sent a request. Until 2026-11-29 only plans were
                // searched, so a reminder customer's reply showed a bare number.
                let crew = false;
                if (!matchedName) {
                    try {
                        const e164 = toE164(fromNumber) || fromNumber;
                        const sched = await admin.firestore().collection('scheduled_sms')
                            .where('recipientPhone', '==', e164).limit(5).get();
                        sched.forEach((doc) => {
                            const d = doc.data();
                            if (matchedName) return;
                            matchedName = String(d.recipientName || '');
                            dept = String(d.department || '');
                            crew = d.recipientType === 'employee';
                        });
                    } catch (e) {
                        console.error('reminder-list lookup failed:', e);
                    }
                }
                if (!matchedName) {
                    try {
                        const reqs = await admin.firestore().collection('serviceRequests')
                            .orderBy('timestamp', 'desc').limit(400).select('phoneNumber', 'fullName', 'department').get();
                        const hit = reqs.docs.find((doc) => last10(String(doc.data().phoneNumber || '')) === fromLast10);
                        if (hit) {
                            matchedName = String(hit.data().fullName || '');
                            dept = dept || String(hit.data().department || '');
                        }
                    } catch (e) {
                        console.error('request lookup failed:', e);
                    }
                }

                // "Got it" (a thumbs-up, ok, thanks, gracias, a Liked tap):
                // nobody acts on it. No team text, no automatic answer. Kept
                // in `customer_inbound` so the office can still find it.
                const ack = mediaUrls.length === 0 && isAcknowledgment(messageBody);
                const logInbound = (kind: string, forwardedTo: number) =>
                    admin.firestore().collection('customer_inbound')
                        .doc(String(params.MessageSid || params.SmsSid || `${fromLast10}_${Date.now()}`))
                        .set({
                            from: fromNumber,
                            name: matchedName || null,
                            department: dept || null,
                            crew,
                            kind,
                            body: messageBody.slice(0, 600),
                            mediaCount: mediaUrls.length,
                            forwardedTo,
                            atMs: Date.now(),
                            createdAt: admin.firestore.FieldValue.serverTimestamp(),
                        })
                        .catch((e) => console.error('customer_inbound write failed:', e));
                if (ack) {
                    console.log(`Acknowledgment from ${fromNumber} (${matchedName || 'no name'}): nothing sent`);
                    await logInbound('acknowledgment', 0);
                    respondTwiml();
                    return;
                }

                let monitoredPhone = '';
                if (dept) {
                    try {
                        const cfg = await admin.firestore()
                            .collection('department_config').doc(dept).get();
                        if (cfg.exists) monitoredPhone = String((cfg.data() as any)?.monitoredPhone || '');
                    } catch (e) {
                        console.error('department_config lookup failed:', e);
                    }
                }

                // Forward the reply so a human actually sees it.
                let forwardedTo = 0;
                if (messageBody || mediaUrls.length > 0) {
                    const fwd = customerReplyText({
                        name: matchedName,
                        phone: fromNumber,
                        department: dept,
                        crew,
                        body: messageBody,
                        mediaCount: mediaUrls.length,
                    });
                    const target = toE164(monitoredPhone);
                    const targets = target ? [target] : activePhones(team);
                    try {
                        // The one team sender: plain text, delivery tracked.
                        forwardedTo = (await sendSMS(fwd, { to: targets })).length;
                        console.log(`Forwarded customer reply to ${targets.join(', ')}`);
                    } catch (e) {
                        console.error('customer reply forward failed:', e);
                    }
                }
                await logInbound('reply', forwardedTo);

                // The automatic answer goes ONCE per person per Pacific day.
                // (The comment here always said "once"; nothing enforced it,
                // so a customer got it after every reply.) The claim is a
                // create(): a second reply the same day finds the doc and
                // gets nothing. If the claim cannot be checked, answer: a
                // customer told twice beats a customer told nothing.
                const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());
                let answer = true;
                try {
                    await admin.firestore().collection('customer_autoreply').doc(`${fromLast10}_${ymd}`)
                        .create({ from: fromNumber, atMs: Date.now() });
                } catch (e: any) {
                    if (e?.code === 6 || /ALREADY_EXISTS/i.test(String(e?.message || ''))) answer = false;
                    else console.error('auto-reply claim failed, answering anyway:', e);
                }
                if (!answer) {
                    respondTwiml();
                    return;
                }
                const callNumber = monitoredPhone || '(559) 809-1230';
                const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
                const reply = `Thanks for reaching out to Suarez Lawn Services! This number isn't monitored for replies - please call or text us directly at ${callNumber} and we'll get right back to you.`;
                res.status(200).type('text/xml').send(`<Response><Message>${esc(reply)}</Message></Response>`);
                return;
            }

            if (!messageBody && mediaUrls.length === 0) {
                respondTwiml();
                return;
            }

            // Paused members get nothing; the sender never gets their own text.
            const recipients = team.filter((m) => !m.paused && m.phone !== fromNumber).map((m) => m.phone);

            // A "Liked" tap arrives as a new text holding the whole alert it
            // reacts to. Relay one short line, not the alert again.
            const reaction = mediaUrls.length === 0 ? reactionRelayText(senderName, messageBody) : undefined;
            if (reaction === null) {
                respondTwiml();
                return;
            }
            if (typeof reaction === 'string') {
                try {
                    await sendSMS(reaction, { to: recipients });
                    console.log(`Relayed ${senderName}'s reaction to ${recipients.length} staff`);
                } catch (error) {
                    console.error('Reaction relay failed:', error);
                }
                respondTwiml();
                return;
            }

            // This account enforces HTTP auth on inbound media (anonymous GET
            // → 401), so Twilio's MMS sender can't fetch the original
            // MediaUrls when forwarding (error 11200). Download each item
            // ourselves (authenticated) and re-host it in Storage behind a
            // tokened URL, then forward that.
            const accountSid = twilioSid.value().trim();
            const messageSid = String(params.MessageSid || params.SmsSid || 'unknown');
            const rehostedUrls = (await Promise.all(mediaUrls.map(async (sourceUrl, index) => {
                try {
                    const resp = await fetch(sourceUrl, {
                        headers: {
                            Authorization: 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64'),
                        },
                    });
                    if (!resp.ok) throw new Error(`media fetch returned ${resp.status}`);
                    const contentType = (resp.headers.get('content-type') || 'application/octet-stream').split(';')[0];
                    const ext = contentType.split('/')[1] || 'bin';
                    const buffer = Buffer.from(await resp.arrayBuffer());
                    return await uploadBufferToStorage(`team-relay/${messageSid}/${index}.${ext}`, buffer, contentType);
                } catch (error) {
                    console.error(`Failed to re-host media ${index} of ${messageSid}:`, error);
                    return null;
                }
            }))).filter((url): url is string => Boolean(url));

            const droppedCount = mediaUrls.length - rehostedUrls.length;
            let text = messageBody
                ? `${senderName}: ${messageBody}`
                : `${senderName} sent ${mediaUrls.length} attachment(s)`;
            if (droppedCount > 0) {
                text += `\n(${droppedCount} attachment(s) could not be forwarded)`;
            }

            const client = twilio(accountSid, authToken);
            const results = await Promise.allSettled(recipients.map((to) =>
                client.messages.create({
                    body: text,
                    from: twilioNumber,
                    to,
                    statusCallback: TEAM_SMS_STATUS_URL,
                    ...(rehostedUrls.length > 0 ? { mediaUrl: rehostedUrls } : {}),
                })
            ));

            let sent = 0;
            results.forEach((result, i) => {
                if (result.status === 'rejected') {
                    console.error(`Relay to ${recipients[i]} failed:`, result.reason);
                } else {
                    sent++;
                }
            });
            console.log(`Relayed ${senderName}'s message to ${sent}/${recipients.length} staff`);
            respondTwiml();
        } catch (error) {
            console.error('handleIncomingSms error:', error);
            res.status(500).send('Internal error');
        }
    });



/**
 * Sends an email using Nodemailer.
 *
 * @param {string} subject - The email subject.
 * @param {string} html - The email body in HTML format.
 * @return {Promise<void>} - A promise that resolves when the email is sent.
 */
async function sendEmail(
    subject: string,
    html: string,
    options?: {
        to?: string[];
        attachments?: nodemailer.SendMailOptions['attachments'];
    }
): Promise<void> {
    const transporter = nodemailer.createTransport({
        service: 'gmail',
        auth: {
            user: gmailUser,
            pass: gmailPass.value().trim()
        }
    });

    const mailOptions = {
        from: 'RichardSV15@gmail.com',  // Sender address from config
        to: (options?.to || recipientEmails).join(', '),   // List of recipients
        subject: subject,                // Subject line
        html: html,                      // HTML body
        attachments: options?.attachments,
    };

    await transporter.sendMail(mailOptions);
}

/** The "Quiet hours" switch on /admin/notifications. Unreadable = off: send now. */
async function quietHoursOn(): Promise<boolean> {
    try {
        const snap = await admin.firestore().collection('settings').doc('notifications').get();
        return !snap.exists || snap.data()?.quietHoursEnabled !== false;
    } catch (err) {
        console.error('Could not read the quiet-hours switch, sending now:', err);
        return false;
    }
}

/**
 * Text the team (or `options.to`). The body is forced into GSM-7 and capped.
 *
 * `quiet: true` marks a text nobody acts on at night (money in, a
 * cancellation). From 9 PM to 7 AM Pacific it is written to `team_text_queue`
 * and `teamTextQueue` sends it at 7 AM. Returns no SIDs in that case.
 *
 * One bad number does not fail the others: the call throws only when NO phone
 * accepted the text.
 */
async function sendSMS(
    body: string,
    options?: {
        to?: string[];
        /** Twilio status-callback URL. Default: the website's delivery log. */
        statusCallback?: string;
        quiet?: boolean;
    }
): Promise<string[]> {
    const safeBody = prepareSmsBody(body);
    if (options?.quiet) {
        const release = quietRelease(Date.now());
        if (release !== null && await quietHoursOn()) {
            try {
                await admin.firestore().collection('team_text_queue').add({
                    kind: 'quiet_hours',
                    source: 'functions',
                    body: safeBody,
                    ...(options.to ? { to: options.to } : {}),
                    sendAfterMs: release,
                    status: 'waiting',
                    attempts: 0,
                    createdAtMs: Date.now(),
                    createdAt: admin.firestore.FieldValue.serverTimestamp(),
                });
                console.log(`Quiet hours: text held until ${new Date(release).toISOString()}`);
                return [];
            } catch (err) {
                console.error('Could not hold the text, sending now:', err);
            }
        }
    }
    const client = twilio(twilioSid.value().trim(), twilioToken.value().trim());
    const targets = options?.to || await teamPhones();
    const results = await Promise.allSettled(targets.map((phoneNumber) =>
        client.messages.create({
            body: safeBody,
            from: twilioPhone.value().trim(),
            to: phoneNumber,
            statusCallback: options?.statusCallback || TEAM_SMS_STATUS_URL,
        })
    ));
    const sids: string[] = [];
    let lastError: unknown = null;
    results.forEach((r, i) => {
        if (r.status === 'fulfilled') sids.push(r.value.sid);
        else {
            lastError = r.reason;
            console.error(`SMS to ${targets[i]} was refused:`, r.reason);
        }
    });
    if (!sids.length && targets.length) throw lastError || new Error('No phone accepted the text');
    return sids;
}

/**
 * Held team texts — every 5 minutes (Pacific).
 *
 * `team_text_queue` holds texts that must not leave yet: a money alert written
 * during quiet hours (leaves at 7 AM), and the website's "customer added
 * photos" alert, which waits for 10 quiet minutes so three uploads are one
 * text. Each doc carries its finished `body` and `sendAfterMs`.
 *
 * A doc is claimed ('sending') in a transaction before the send, so two runs
 * cannot send it twice. One still 'sending' after 15 minutes died mid-send and
 * is sent again (3 attempts in total).
 */
export const teamTextQueue = functions
    .runWith({ secrets: allSecrets, timeoutSeconds: 120 })
    .pubsub.schedule('*/5 * * * *')
    .timeZone('America/Los_Angeles')
    .onRun(async () => {
        const db = admin.firestore();
        const nowMs = Date.now();
        const col = db.collection('team_text_queue');
        const [waiting, sending] = await Promise.all([
            col.where('status', '==', 'waiting').limit(200).get(),
            col.where('status', '==', 'sending').limit(50).get(),
        ]);
        const due = [...waiting.docs, ...sending.docs].filter((d) => queueItemDue(d.data(), nowMs));
        for (const doc of due) {
            const claimed = await db.runTransaction(async (tx) => {
                const fresh = await tx.get(doc.ref);
                const d = fresh.data();
                if (!fresh.exists || !d || !queueItemDue(d, Date.now())) return null;
                const attempts = (Number(d.attempts) || 0) + 1;
                if (attempts > QUEUE_MAX_ATTEMPTS) {
                    tx.update(doc.ref, { status: 'gave_up' });
                    return null;
                }
                tx.update(doc.ref, { status: 'sending', claimedAtMs: Date.now(), attempts });
                return d;
            });
            if (!claimed || !claimed.body) continue;
            try {
                const to = Array.isArray(claimed.to) && claimed.to.length ? claimed.to as string[] : undefined;
                const sids = await sendSMS(String(claimed.body), to ? { to } : undefined);
                await doc.ref.update({ status: 'sent', sids, sentAt: admin.firestore.FieldValue.serverTimestamp() });
                console.log(`[teamTextQueue] ${doc.id} (${claimed.kind || 'held'}) sent to ${sids.length} phones`);
            } catch (err: any) {
                // Stays 'sending': the stuck rule sends it again in 15 minutes.
                await doc.ref.update({ error: String(err?.message || err) }).catch(() => undefined);
                console.error(`[teamTextQueue] ${doc.id} failed:`, err);
            }
        }
        return null;
    });
