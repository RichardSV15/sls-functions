// Team text delivery — the rules. Pure: no Firebase, no Twilio, so every rule
// is checked offline (functions/scripts/test-team-delivery.ts).
//
// The website keeps an IDENTICAL copy at lib/notifications/team-delivery.ts
// (and sls-functions at functions/src/team-delivery.ts). Change both together.
//
// Why (Richard, 2026-11-29): 954 team texts in 30 days, every one to six phones.
//  - The team list lived in two repos as code. It is now ONE Firestore doc the
//    office edits at /admin/notifications (`settings/team_recipients`).
//  - Money alerts nobody acts on at night wait until 7 AM.
//  - A "Liked" reaction re-sent the whole alert to everyone.
//  - The new-request text was 4 segments.

const TZ = 'America/Los_Angeles';

// ── The team list ──

export interface TeamMember {
    id: string;
    /** The nickname the relay shows ("Daniel: on my way"). */
    name: string;
    /** E.164, US only: +1XXXXXXXXXX. */
    phone: string;
    /** Paused = gets no texts. Their own messages still relay under their name. */
    paused: boolean;
}

/**
 * The list used when `settings/team_recipients` is missing, unreadable or
 * holds no usable member. A broken doc must never silence the team.
 */
export const DEFAULT_TEAM: TeamMember[] = [
    { id: 'richard', name: 'Richard', phone: '+15595675330', paused: false },
    { id: 'daniel', name: 'Daniel', phone: '+15595677354', paused: false },
    { id: 'daniel-personal', name: 'Daniel (personal)', phone: '+15595675328', paused: false },
    { id: 'julia', name: 'Julia', phone: '+15592136764', paused: false },
    { id: 'inocencio', name: 'Inocencio', phone: '+15592419140', paused: false },
    { id: 'rs-office', name: 'RS Office', phone: '+15598091230', paused: false },
];

export const TEAM_MAX_MEMBERS = 20;
export const TEAM_NAME_MAX = 30;

/** "(559) 567-5330" / "5595675330" / "+15595675330" → "+15595675330"; anything else → null. */
export function normalizeUsPhone(raw: unknown): string | null {
    const digits = String(raw ?? '').replace(/\D/g, '');
    const ten = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
    if (ten.length !== 10) return null;
    // Area code and exchange never start with 0 or 1.
    if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(ten)) return null;
    return `+1${ten}`;
}

function cleanName(raw: unknown): string {
    return String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, TEAM_NAME_MAX);
}

/**
 * What the stored doc means. Bad rows are dropped, a repeated phone keeps its
 * first row. No usable row at all = the default team.
 */
export function readRoster(raw: unknown): TeamMember[] {
    const list = raw && typeof raw === 'object' && Array.isArray((raw as { members?: unknown }).members)
        ? ((raw as { members: unknown[] }).members)
        : [];
    const out: TeamMember[] = [];
    const seen = new Set<string>();
    for (const row of list) {
        if (!row || typeof row !== 'object') continue;
        const r = row as Record<string, unknown>;
        const phone = normalizeUsPhone(r.phone);
        const name = cleanName(r.name);
        if (!phone || !name || seen.has(phone)) continue;
        seen.add(phone);
        out.push({
            id: typeof r.id === 'string' && r.id ? r.id.slice(0, 40) : phone.slice(2),
            name,
            phone,
            paused: r.paused === true,
        });
        if (out.length >= TEAM_MAX_MEMBERS) break;
    }
    return out.length ? out : DEFAULT_TEAM.map((m) => ({ ...m }));
}

/** Who gets a team text. Never empty: if every member is paused, nobody is. */
export function activePhones(team: TeamMember[]): string[] {
    const active = team.filter((m) => !m.paused).map((m) => m.phone);
    return active.length ? active : team.map((m) => m.phone);
}

/** The relay's "who is this" look-up. Paused members still count as team. */
export function memberName(team: TeamMember[], phone: string): string | null {
    const p = normalizeUsPhone(phone);
    return (p && team.find((m) => m.phone === p)?.name) || null;
}

/**
 * Check a list the office wants to save. Returns the clean list or the first
 * problem in plain words.
 */
export function validateRosterSave(raw: unknown): { ok: true; members: TeamMember[] } | { ok: false; error: string } {
    if (!Array.isArray(raw)) return { ok: false, error: 'The list is missing.' };
    if (raw.length === 0) return { ok: false, error: 'Keep at least one person on the list.' };
    if (raw.length > TEAM_MAX_MEMBERS) return { ok: false, error: `The list holds ${TEAM_MAX_MEMBERS} people at most.` };
    const members: TeamMember[] = [];
    const phones = new Set<string>();
    for (let i = 0; i < raw.length; i++) {
        const r = (raw[i] && typeof raw[i] === 'object' ? raw[i] : {}) as Record<string, unknown>;
        const name = cleanName(r.name);
        if (!name) return { ok: false, error: `Row ${i + 1} needs a name.` };
        const phone = normalizeUsPhone(r.phone);
        if (!phone) return { ok: false, error: `${name}: enter a 10-digit US phone number.` };
        if (phones.has(phone)) return { ok: false, error: `${name}: this number is on the list twice.` };
        phones.add(phone);
        members.push({
            id: typeof r.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(r.id) ? r.id : `m${phone.slice(2)}`,
            name,
            phone,
            paused: r.paused === true,
        });
    }
    if (!members.some((m) => !m.paused)) return { ok: false, error: 'At least one person must not be paused.' };
    return { ok: true, members };
}

// ── Quiet hours ──

/** No money alert buzzes a phone from 9 PM... */
export const QUIET_START_HOUR = 21;
/** ...until 7 AM Pacific. */
export const QUIET_END_HOUR = 7;

function pacificParts(ms: number): { hour: number; minute: number; second: number } {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: TZ, hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23',
    }).formatToParts(new Date(ms));
    const n = (t: string) => Number(parts.find((p) => p.type === t)?.value || 0);
    return { hour: n('hour') % 24, minute: n('minute'), second: n('second') };
}

export function isQuietNow(nowMs: number): boolean {
    const { hour } = pacificParts(nowMs);
    return hour >= QUIET_START_HOUR || hour < QUIET_END_HOUR;
}

/**
 * When a text held now may leave: the next 7:00 AM Pacific. `null` = it is
 * not quiet, send now. Correct across a clock change: the answer is checked
 * against the Pacific clock and moved by the hour the change added or removed.
 */
export function quietRelease(nowMs: number): number | null {
    if (!isQuietNow(nowMs)) return null;
    const { hour, minute, second } = pacificParts(nowMs);
    const minutesNow = hour * 60 + minute;
    const minutesLeft = (QUIET_END_HOUR * 60 - minutesNow + 1440) % 1440;
    let release = nowMs + minutesLeft * 60_000 - second * 1000 - (nowMs % 1000);
    const at = pacificParts(release).hour;
    if (at === QUIET_END_HOUR - 1) release += 3_600_000;
    else if (at === QUIET_END_HOUR + 1) release -= 3_600_000;
    return release;
}

// ── Held texts (`team_text_queue`) ──

/** A text still 'sending' after this long died mid-send: it is sent again. */
export const QUEUE_STUCK_MINUTES = 15;
export const QUEUE_MAX_ATTEMPTS = 3;

/** Is this waiting text ready to leave? */
export function queueItemDue(item: { status?: unknown; sendAfterMs?: unknown; claimedAtMs?: unknown }, nowMs: number): boolean {
    if (item.status === 'waiting') return (Number(item.sendAfterMs) || 0) <= nowMs;
    if (item.status === 'sending') return nowMs - (Number(item.claimedAtMs) || 0) >= QUEUE_STUCK_MINUTES * 60_000;
    return false;
}

// ── Reactions ("tapbacks") in the team relay ──

const REACTION_WORDS: Record<string, string> = {
    liked: 'liked',
    loved: 'loved',
    disliked: 'disliked',
    'laughed at': 'laughed at',
    emphasized: 'emphasized',
    questioned: 'questioned',
};

/**
 * An iPhone or Android reaction arrives as a new text holding the WHOLE
 * message it reacts to: 'Liked “SLS: New service request!!! …”'. Relayed as it
 * came, one tap re-sent a 4-segment alert to five phones (and Twilio rejected
 * four of five as too long, error 30019). Returns the verb and a short piece
 * of the quoted text, or null when the body is an ordinary message.
 */
export function parseReaction(body: string): { verb: string; quoted: string } | null {
    const text = String(body || '').trim();
    // iPhone: Liked “…” / Loved “…” / Laughed at “…” / Reacted 👍 to “…”
    let m = /^(Liked|Loved|Disliked|Laughed at|Emphasized|Questioned)\s+[“"]([\s\S]*)[”"]?\s*$/i.exec(text);
    if (m) return { verb: REACTION_WORDS[m[1].toLowerCase()], quoted: m[2] };
    m = /^Reacted\s+(\S+)\s+to\s+[“"]([\s\S]*)[”"]?\s*$/i.exec(text);
    if (m) return { verb: 'reacted to', quoted: m[2] };
    // A removed reaction is noise: nobody needs "Removed a like from …".
    m = /^Removed an? .{1,20} from\s+[“"]([\s\S]*)[”"]?\s*$/i.exec(text);
    if (m) return { verb: 'removed', quoted: m[1] };
    // Android: 👍 to “…”
    m = /^(\S{1,8})\s+to\s+[“"]([\s\S]*)[”"]?\s*$/.exec(text);
    if (m && /[^\x00-\x7F]/.test(m[1])) return { verb: 'reacted to', quoted: m[2] };
    return null;
}

/** Which alert the reaction was on, in a few words. */
export function reactionSubject(quoted: string, max = 60): string {
    const lines = String(quoted || '')
        .replace(/[”"]\s*$/, '')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
    // "SLS: New request" + the customer line says which alert; the rest is the alert itself.
    const subject = lines.slice(0, 2).join(' - ').replace(/^SLS:\s*/i, '');
    return subject.length > max ? `${subject.slice(0, max - 3).trimEnd()}...` : subject;
}

/** The one-segment relay line for a reaction, or null to relay nothing. */
export function reactionRelayText(senderName: string, body: string): string | null | undefined {
    const r = parseReaction(body);
    if (!r) return undefined; // not a reaction: relay the message as usual
    if (r.verb === 'removed') return null;
    const subject = reactionSubject(r.quoted);
    return subject ? `${senderName} ${r.verb} "${subject}"` : `${senderName} ${r.verb} a message`;
}

// ── A customer's reply to our line ──

/** Pictographs, variation selectors, joiners and skin tones. Written as ranges: the functions build targets ES2017 (no \p{…}). */
// Built with RegExp(): the website type-check targets ES5 and refuses a /u literal (its production build failed on one, 2026-11-29).
const EMOJI = new RegExp('[\\u{1F000}-\\u{1FAFF}\\u{2190}-\\u{2BFF}\\u{2600}-\\u{27BF}\\u{FE0F}\\u{200D}\\u{3030}\\u{303D}\\u{3297}\\u{3299}\\u{E0020}-\\u{E007F}]', 'gu');
/** An emoji that is NOT "got it": the office must see these. */
const NEEDS_A_LOOK = new RegExp('[\\u{1F44E}\\u{1F620}\\u{1F621}\\u{1F92C}\\u{1F624}\\u{1F622}\\u{1F62D}\\u{1F61E}\\u{1F614}\\u{2753}\\u{2754}\\u{2757}\\u{1F914}\\u{1F6AB}\\u{26D4}\\u{274C}\\u{1F198}]', 'u');

/** Longest first: "thank you so much" must go before "thank you". */
const ACK_PHRASES = [
    'thank you so much', 'thank you very much', 'see you tomorrow', 'muchisimas gracias', 'muchas gracias', 'see you then',
    'sounds good', 'sounds great', 'thanks a lot', 'de acuerdo', 'thank you', 'esta bien', 'muy bien', 'no problem',
    'will do', 'perfecto', 'gracias', 'perfect', 'awesome', 'got it', 'thanks', 'great', 'bueno', 'okay', 'cool',
    'vale', 'sale', 'good', 'yes', 'yep', 'thx', 'ok', 'si', 'ty', 'kk', 'np', 'k',
];

/**
 * Is this reply only "got it"? A thumbs-up, "ok", "thanks", "gracias", or a
 * Liked / Loved tap on our text. Nobody has to act on these, so they text no
 * one and get no automatic answer (2026-11-29: a customer's thumbs-up on her
 * visit reminder texted five phones and told HER the number is not monitored).
 *
 * Careful by design: a question mark, a thumbs-down or any word that is not on
 * the list makes it a real reply, and a real reply always reaches the team.
 */
export function isAcknowledgment(body: unknown): boolean {
    const text = String(body || '').trim();
    if (!text || text.length > 400) return false;
    const reaction = parseReaction(text);
    if (reaction) return reaction.verb !== 'disliked' && reaction.verb !== 'questioned' && !NEEDS_A_LOOK.test(text.slice(0, 24));
    if (text.length > 60 || text.includes('?') || text.includes('¿') || NEEDS_A_LOOK.test(text)) return false;
    let rest = text
        .replace(EMOJI, ' ')
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9 ]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    // Only emoji and punctuation, none of them a warning: a thumbs-up, a heart, "!!".
    if (!rest) return true;
    for (let guard = 0; guard < 6 && rest; guard++) {
        const hit = ACK_PHRASES.find((p) => rest === p || rest.startsWith(`${p} `));
        if (!hit) return false;
        rest = rest.slice(hit.length).trim();
    }
    return !rest;
}

/**
 * The team text for a real customer reply. Plain text: the sender strips
 * emoji, so a reply that is ONLY emoji is described in words.
 */
export function customerReplyText(r: { name?: string; phone: string; department?: string; crew?: boolean; body: string; mediaCount?: number }): string {
    const who = r.name ? `${clip(r.name, 30)} (${r.phone})` : r.phone;
    const tag = r.department ? ` [${r.department.charAt(0).toUpperCase()}${r.department.slice(1)}]` : '';
    const kind = r.crew ? 'Crew' : 'Customer';
    const media = r.mediaCount ? ` (+${r.mediaCount} attachment${r.mediaCount === 1 ? '' : 's'})` : '';
    const words = String(r.body || '').replace(EMOJI, ' ').replace(/\s+/g, ' ').trim();
    if (!r.body.trim()) return `${kind} ${who}${tag} sent ${r.mediaCount || 0} attachment${r.mediaCount === 1 ? '' : 's'}`;
    if (!words) return `${kind} reply from ${who}${tag}: an emoji that may need a look${r.body.indexOf('👎') >= 0 ? ' (thumbs down)' : ''}${media}`;
    return `${kind} reply from ${who}${tag}: ${clip(words, 300)}${media}`;
}

// ── The new-request text ──

/** Notes and the AI summary share this much room (2 segments in total). */
export const REQUEST_SUMMARY_MAX = 115;

/** "123 Main St, Fresno, CA 93722, USA" → "123 Main St, Fresno". The town stays: it says which crew. */
export function shortAddress(raw: unknown): string {
    return String(raw ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/,?\s*(USA|United States)\.?$/i, '')
        .replace(/,?\s*(CA|California)\.?(\s+\d{5}(-\d{4})?)?$/i, '')
        .replace(/,?\s*\d{5}(-\d{4})?$/, '')
        .trim();
}

export function clip(text: unknown, max: number): string {
    const s = String(text ?? '').replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max - 3).trimEnd()}...` : s;
}

/**
 * The summary line when the AI digest is not there: what they want, then as
 * much of their note as fits.
 */
export function plainRequestSummary(r: {
    serviceType?: unknown;
    recurringFrequency?: unknown;
    recurringServices?: unknown;
    oneTimeServices?: unknown;
    landscapingServices?: unknown;
    optionalDetails?: unknown;
    additionalInfo?: unknown;
    photoCount?: number;
}): string {
    const recurring = Array.isArray(r.recurringServices)
        ? r.recurringServices.filter(Boolean).join(', ')
        : String(r.recurringServices || '').trim();
    const wants = [
        String(r.recurringFrequency || '').trim(),
        recurring,
        String(r.oneTimeServices || '').trim(),
        String(r.landscapingServices || '').trim(),
    ].filter(Boolean).join(', ') || `${String(r.serviceType || 'A').trim()} service`;
    const photos = r.photoCount && r.photoCount > 0 ? `${r.photoCount} photo${r.photoCount === 1 ? '' : 's'}` : '';
    const note = [String(r.optionalDetails || '').trim(), String(r.additionalInfo || '').trim()].filter(Boolean).join(' / ');
    return clip([wants, photos, note].filter(Boolean).join('. '), REQUEST_SUMMARY_MAX);
}

/**
 * Put a link INSIDE a text, never at its end (Richard, 2026-12-09). iPhone
 * shows a link that ends a message as its own preview bubble, so one alert read
 * as two. The link goes after the first `after` lines; when nothing would
 * follow it, it moves up one line. Every team text with a link uses this.
 */
export function withLinkInside(lines: string[], link: string, after: number): string[] {
    const at = Math.max(1, Math.min(after, lines.length - 1));
    return [...lines.slice(0, at), link, ...lines.slice(at)];
}

/**
 * The team text for a new request. Order: who, where, the link, what. The time
 * (the text arrives at that time), the email and the id (both behind the link)
 * are gone: they made every alert 4 segments. Card-special and truck rows stay
 * whole, because each one changes what the crew does. The link sits after the
 * address, never last (`withLinkInside`).
 */
export function requestSms(r: {
    headline: string;
    name: string;
    phone?: unknown;
    address?: unknown;
    summary?: string | null;
    link: string;
    /** "Label: value" rows from a card special. */
    cardLines?: string[];
    /** "Label: value" rows from a truck scan. */
    truckLines?: string[];
}): string {
    const who = [clip(r.name || 'No name', 30), String(r.phone || '').trim()].filter(Boolean).join(' ');
    const lines: string[] = [r.headline, who];
    const where = shortAddress(r.address);
    if (where) lines.push(clip(where, 50));
    const head = lines.length;
    if (r.summary) lines.push(clip(r.summary, REQUEST_SUMMARY_MAX));
    // The rows name themselves ("Card special: neighbors"): no second "Card special:" over them.
    if (r.cardLines?.length) lines.push(...(/^card special\b/i.test(r.cardLines[0]) ? [] : ['Card special:']), ...r.cardLines);
    if (r.truckLines?.length) lines.push('Truck scan:', ...r.truckLines);
    // The link right after who and where: early, so a carrier cut never takes it, and never last.
    return withLinkInside(lines, r.link, head).join('\n');
}
