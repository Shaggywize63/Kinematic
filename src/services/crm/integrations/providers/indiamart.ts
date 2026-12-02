/**
 * IndiaMART Lead Manager provider — BOTH transports in one provider.
 *
 * IndiaMART exposes two mechanisms for the same lead payload, and a seller
 * can have both switched on at once:
 *
 *   1. PUSH API (real-time)  — IndiaMART POSTs each lead to a webhook listener
 *      URL as it is generated. This is the path that makes "a lead on
 *      IndiaMART shows up in Kinematic automatically" actually immediate, so
 *      it is the one we ask admins to set up first.
 *   2. PULL API (every 5 min) — we GET
 *      https://mapi.indiamart.com/wservce/crm/crmListing/v2/ for a time
 *      window. Used as the backfill + safety net: the Push API only carries
 *      leads generated AFTER it was activated, and IndiaMART deactivates a
 *      push endpoint that fails to return 200 for 48h straight. The pull keeps
 *      running underneath, so nothing is permanently lost.
 *
 * Both paths converge on `mapLead()` and are deduped by the orchestrator, so a
 * lead arriving twice (once pushed, once pulled) merges onto one CRM lead
 * rather than doubling up. IndiaMART's own guidance is to dedupe on
 * UNIQUE_QUERY_ID, which we carry through as `external_id`.
 *
 * ── Auth ────────────────────────────────────────────────────────────────
 * PUSH: IndiaMART sends NO signature, HMAC or auth header — the secrecy of
 *   the listener URL is the entire authentication model (their docs:
 *   "Attach Identifier ... used to identify the client"). So we verify our own
 *   per-integration `webhook_secret`, accepted either as `?key=<secret>` or as
 *   a trailing path segment (`/webhook/indiamart/<id>/<secret>`) because
 *   IndiaMART's URL-formation guidance is path-shaped, and some CRM-platform
 *   entries in their dropdown strip query strings.
 * PULL: the `glusr_crm_key` (their "Pull API Key"), held encrypted in the
 *   credentials vault — never in `config`, which is returned to the browser.
 *
 * ── Facts that shaped this file (verified against IndiaMART's docs) ──────
 *   - start_time / end_time are IST, formatted `DD-MM-YYYYHH:MM:SS`
 *     (e.g. `01-01-202216:30:00` — no separator before the time).
 *   - Max window 7 days; only the last 365 days are available.
 *   - Minimum 5 minutes between pull hits; >5 hits/minute blocks the key for
 *     15 minutes. The pull service enforces both floors.
 *   - CODE 204 means "no leads in this window". It carries
 *     STATUS:"FAILURE" but it is a SUCCESSFUL empty result, not an error —
 *     treating it as an error would park every quiet integration in 'error'.
 *   - QUERY_TIME ("2024-04-10 11:17:14") has no timezone suffix and is IST.
 *   - SENDER_NAME falls back to the literal 'IndiaMART Buyer' when the buyer
 *     gave no name (hence the placeholder handling in dedup.orchestrator).
 */
import type { Request } from 'express';
import type { IntegrationProvider, IntegrationRow } from './types';
import type { NormalizedLead } from '../dedup.orchestrator';
import { readCredentials } from '../credentialsVault';

export const INDIAMART_PULL_URL = 'https://mapi.indiamart.com/wservce/crm/crmListing/v2/';

/** IndiaMART's own ceilings — the pull service reads these, don't inline them. */
export const INDIAMART_MAX_WINDOW_DAYS = 7;
export const INDIAMART_MAX_HISTORY_DAYS = 365;
export const INDIAMART_MIN_HIT_INTERVAL_MS = 5 * 60 * 1000;
/** IndiaMART blocks a key for 15 min after >5 hits in a minute. */
export const INDIAMART_BLOCK_COOLDOWN_MS = 15 * 60 * 1000;

/** `QUERY_TYPE` → human label. Unknown codes fall back to the raw code. */
const QUERY_TYPE_LABELS: Record<string, string> = {
  W:   'Direct Enquiry',
  B:   'Buy-Lead',
  P:   'PNS Call',
  BIZ: 'Catalog View',
  WA:  'WhatsApp Enquiry',
};

export function queryTypeLabel(code: unknown): string {
  const key = String(code ?? '').trim().toUpperCase();
  return QUERY_TYPE_LABELS[key] ?? (key || 'Enquiry');
}

/** One lead object as IndiaMART sends it (push `body.RESPONSE`, pull `RESPONSE[]`). */
export interface IndiamartLead {
  UNIQUE_QUERY_ID?: string | number;
  QUERY_TYPE?: string;
  QUERY_TIME?: string;
  SENDER_NAME?: string;
  SENDER_MOBILE?: string;
  SENDER_EMAIL?: string;
  SUBJECT?: string;
  SENDER_COMPANY?: string;
  SENDER_ADDRESS?: string;
  SENDER_CITY?: string;
  SENDER_STATE?: string;
  SENDER_PINCODE?: string;
  SENDER_COUNTRY_ISO?: string;
  SENDER_MOBILE_ALT?: string;
  SENDER_PHONE?: string;
  SENDER_PHONE_ALT?: string;
  SENDER_EMAIL_ALT?: string;
  QUERY_PRODUCT_NAME?: string;
  QUERY_MESSAGE?: string;
  QUERY_MCAT_NAME?: string;
  CALL_DURATION?: string;
  RECEIVER_MOBILE?: string;
}

/** Envelope IndiaMART returns from the pull API (and wraps push bodies in). */
interface IndiamartEnvelope {
  CODE?: number | string;
  STATUS?: string;
  MESSAGE?: string;
  TOTAL_RECORDS?: number;
  RESPONSE?: unknown;
}

/**
 * A pull/push call that did not yield leads. `transient` distinguishes "try
 * again shortly" (throttled, 5xx) from "an admin must fix the key" (401/400),
 * which the pull service turns into integration.status = 'error'.
 */
export class IndiamartApiError extends Error {
  readonly code: number;
  readonly transient: boolean;
  readonly retryAfterMs: number | null;
  constructor(message: string, code: number, opts: { transient?: boolean; retryAfterMs?: number | null } = {}) {
    super(message);
    this.name = 'IndiamartApiError';
    this.code = code;
    this.transient = opts.transient ?? false;
    this.retryAfterMs = opts.retryAfterMs ?? null;
  }
}

const str = (v: unknown): string => (v == null ? '' : String(v).trim());

/**
 * Format a Date as IndiaMART's timestamp parameter in IST:
 * `DD-MM-YYYYHH:MM:SS`. IST is a fixed +05:30 with no DST, so shifting the
 * epoch and reading UTC getters is exact — and crucially does NOT depend on
 * the server's TZ (ECS runs UTC).
 */
export function formatIndiamartTimestamp(d: Date): string {
  const ist = new Date(d.getTime() + 5.5 * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return (
    `${p(ist.getUTCDate())}-${p(ist.getUTCMonth() + 1)}-${ist.getUTCFullYear()}` +
    `${p(ist.getUTCHours())}:${p(ist.getUTCMinutes())}:${p(ist.getUTCSeconds())}`
  );
}

/**
 * `QUERY_TIME` is IST with no offset ("2024-04-10 11:17:14"). Return a real
 * offset-qualified ISO string so downstream readers don't silently treat it as
 * UTC and shift every IndiaMART lead 5.5 hours into the past.
 */
export function indiamartTimeToIso(raw: unknown): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(str(raw));
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] ?? '00'}+05:30`;
}

/**
 * Canonicalise a buyer phone so dedup actually matches leads that already
 * exist in the CRM.
 *
 * This matters more than it looks: `crm_leads.phone_hash` (and `hashPhone`)
 * hash ALL digits, so IndiaMART's "+91-9876543210" would hash as
 * `919876543210` and never match the same person stored as `9876543210` by a
 * rep typing it in. Indian numbers are therefore reduced to the bare national
 * 10 digits — the form the rest of the codebase canonicalises to (see
 * whatsapp.service, activityImport.service, identity.service, all `slice(-10)`).
 * Anything that isn't a recognisable Indian mobile is left as digits (with a
 * leading + preserved) rather than mangled.
 */
export function normaliseBuyerPhone(raw: unknown, countryIso?: unknown): string | null {
  const text = str(raw);
  if (!text) return null;
  const digits = text.replace(/\D/g, '');
  if (!digits) return null;

  const iso = str(countryIso).toUpperCase();
  const indian = iso === 'IN' || iso === '';
  if (indian) {
    // Drop trunk / international prefix zeros ("0…", "0091…") before looking
    // for the country code, so every spelling of the same mobile converges:
    //   +91-9876543210 · 91 98765 43210 · 0091-9876543210 · 09876543210
    const trimmed = digits.replace(/^0+/, '');
    if (trimmed.length === 10) return trimmed;
    if (trimmed.length === 12 && trimmed.startsWith('91')) return trimmed.slice(2);
  }
  // Foreign number, or an STD landline like "0120-22222222" that does not
  // resolve to a 10-digit mobile — keep it intact rather than guessing.
  return text.startsWith('+') ? `+${digits}` : digits;
}

/**
 * Pull the lead rows out of whatever shape arrived.
 *
 * IndiaMART's push documentation describes a root object of
 * `{ method, json, headers, url, body, timeout }` with the lead at
 * `body.RESPONSE`, but real deployments (and their own test console) also POST
 * the inner `{ CODE, STATUS, RESPONSE }` directly. `RESPONSE` is an OBJECT on
 * push and an ARRAY on pull. Rather than bet on one, accept them all — a
 * missed shape here means silently dropping a customer's leads.
 */
export function extractIndiamartLeads(raw: unknown): IndiamartLead[] {
  if (!raw || typeof raw !== 'object') return [];

  // Unwrap the documented push envelope: { ..., body: { CODE, STATUS, RESPONSE } }.
  const outer = raw as Record<string, unknown>;
  const inner =
    outer.body && typeof outer.body === 'object' && !Array.isArray(outer.body)
      ? (outer.body as Record<string, unknown>)
      : outer;

  const response = (inner as IndiamartEnvelope).RESPONSE;

  const rows: unknown[] =
    Array.isArray(response) ? response
    : response && typeof response === 'object' ? [response]
    // No RESPONSE key at all — maybe a bare lead object was posted.
    : 'UNIQUE_QUERY_ID' in inner || 'SENDER_MOBILE' in inner || 'SENDER_EMAIL' in inner ? [inner]
    : [];

  return rows.filter((r): r is IndiamartLead => !!r && typeof r === 'object' && !Array.isArray(r));
}

function splitName(full: string): { first: string | null; last: string | null } {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { first: null, last: null };
  if (parts.length === 1) return { first: parts[0], last: null };
  return { first: parts[0], last: parts.slice(1).join(' ') };
}

/** Human-readable enquiry summary for the lead's notes. */
function buildNotes(row: IndiamartLead): string {
  const lines: string[] = [`IndiaMART ${queryTypeLabel(row.QUERY_TYPE)}`];
  const add = (label: string, value: unknown) => {
    const v = str(value);
    if (v) lines.push(`${label}: ${v}`);
  };
  add('Received', str(row.QUERY_TIME) ? `${str(row.QUERY_TIME)} IST` : '');
  add('Subject', row.SUBJECT);
  add('Product', row.QUERY_PRODUCT_NAME);
  add('Category', row.QUERY_MCAT_NAME);
  // A call lead carries a duration and the seller number that received it.
  add('Call duration', row.CALL_DURATION);
  add('Received on', row.RECEIVER_MOBILE);
  const message = str(row.QUERY_MESSAGE);
  if (message) lines.push('', message);
  return lines.join('\n');
}

/** Map one IndiaMART lead onto the orchestrator's NormalizedLead. */
export function mapLead(row: IndiamartLead): NormalizedLead {
  const iso = str(row.SENDER_COUNTRY_ISO);
  const { first, last } = splitName(str(row.SENDER_NAME));

  const phone = normaliseBuyerPhone(row.SENDER_MOBILE, iso);
  // Every other number IndiaMART gives us, de-duplicated, minus the primary.
  const alternates = [row.SENDER_MOBILE_ALT, row.SENDER_PHONE, row.SENDER_PHONE_ALT]
    .map((v) => normaliseBuyerPhone(v, iso))
    .filter((v): v is string => !!v && v !== phone);

  const email = str(row.SENDER_EMAIL).toLowerCase() || null;
  const emailAlt = str(row.SENDER_EMAIL_ALT).toLowerCase() || null;

  const queryId = str(row.UNIQUE_QUERY_ID) || null;
  const typeLabel = queryTypeLabel(row.QUERY_TYPE);

  return {
    first_name: first,
    last_name:  last,
    email,
    phone,
    company: str(row.SENDER_COMPANY) || null,
    // IndiaMART is a B2B marketplace — never a consumer lead. Keeping this
    // explicit means the B2C/B2B field gating on the lead forms resolves the
    // same way for an IndiaMART lead as for a rep-created B2B one.
    is_b2c: false,
    city:    str(row.SENDER_CITY) || null,
    state:   str(row.SENDER_STATE) || null,
    country: iso || null,
    address_line1: str(row.SENDER_ADDRESS) || null,
    postal_code:   str(row.SENDER_PINCODE) || null,
    alternate_mobiles: alternates.length ? Array.from(new Set(alternates)) : undefined,
    notes: buildNotes(row),
    tags: ['IndiaMART', typeLabel],
    utm_source:   'indiamart',
    utm_medium:   'marketplace',
    // The micro-category is the closest thing IndiaMART gives to a campaign,
    // and it's what sellers actually slice performance by.
    utm_campaign: str(row.QUERY_MCAT_NAME) || null,
    // IndiaMART's own dedup key — kept on the attribution row for replay/debug.
    external_id: queryId,
    custom_fields: {
      indiamart_query_id:        queryId ?? undefined,
      indiamart_query_type:      str(row.QUERY_TYPE) || undefined,
      indiamart_query_type_label: typeLabel,
      indiamart_query_time_ist:  str(row.QUERY_TIME) || undefined,
      indiamart_query_time:      indiamartTimeToIso(row.QUERY_TIME) ?? undefined,
      indiamart_subject:         str(row.SUBJECT) || undefined,
      indiamart_product:         str(row.QUERY_PRODUCT_NAME) || undefined,
      indiamart_category:        str(row.QUERY_MCAT_NAME) || undefined,
      indiamart_email_alt:       emailAlt ?? undefined,
      indiamart_call_duration:   str(row.CALL_DURATION) || undefined,
      indiamart_receiver_mobile: str(row.RECEIVER_MOBILE) || undefined,
    },
  };
}

/** Constant-time string compare (same shape as the other providers'). */
function secretMatches(provided: unknown, secret: string): boolean {
  if (typeof provided !== 'string' || provided.length !== secret.length) return false;
  let diff = 0;
  for (let i = 0; i < provided.length; i++) diff |= provided.charCodeAt(i) ^ secret.charCodeAt(i);
  return diff === 0;
}

/**
 * Read + validate the pull envelope. Returns [] for the documented "no leads"
 * codes and throws IndiamartApiError for everything genuinely wrong.
 */
export function parsePullEnvelope(payload: unknown): IndiamartLead[] {
  const env = (payload ?? {}) as IndiamartEnvelope;
  const code = Number(env.CODE ?? 0);
  const message = str(env.MESSAGE) || 'IndiaMART pull API returned no message';

  if (code === 200) return extractIndiamartLeads(env);

  // 204 = "no leads in the given time duration", or "leads before <date> will
  // be available 24h after key generation". Both are empty, not broken.
  if (code === 204) return [];

  if (code === 429) {
    // Two distinct 429s: the ordinary 5-minute advisory, and "Too Many
    // Requests" which disables the key for 15 minutes.
    const hardBlock = /too many requests/i.test(message)
      || env.STATUS == null
      || 'APP_AUTH_FAILURE_CODE' in (env as Record<string, unknown>);
    throw new IndiamartApiError(message, 429, {
      transient: true,
      retryAfterMs: hardBlock ? INDIAMART_BLOCK_COOLDOWN_MS : INDIAMART_MIN_HIT_INTERVAL_MS,
    });
  }

  // 401 = wrong key / expired key / superseded key. Needs an admin to paste a
  // freshly generated Pull API Key, so surface it rather than retrying forever.
  if (code === 401) throw new IndiamartApiError(message, 401);

  // 400 = bad window (>7 days, >365 days, missing a date parameter).
  if (code === 400) throw new IndiamartApiError(message, 400);

  // 500 = IndiaMART-side outage; their docs explicitly say to retry.
  if (code >= 500) throw new IndiamartApiError(message, code, { transient: true });

  throw new IndiamartApiError(message, code || 502, { transient: true });
}

export const indiamartProvider: IntegrationProvider = {
  id: 'indiamart',

  /**
   * PUSH auth. IndiaMART signs nothing, so the shared secret in the listener
   * URL is all we have. Accepted as `?key=`, an `x-webhook-key` header, or a
   * trailing path segment — see the file header for why the path form exists.
   */
  async verifyWebhook(req: Request, integration: IntegrationRow): Promise<boolean> {
    const secret = integration.webhook_secret;
    if (!secret) return false;
    const candidates: unknown[] = [
      req.query.key,
      req.headers['x-webhook-key'],
      (req.params as Record<string, string | undefined>)?.key,
    ];
    return candidates.some((c) => secretMatches(c, secret));
  },

  normalize(raw: unknown): NormalizedLead[] {
    return extractIndiamartLeads(raw).map(mapLead);
  },

  /**
   * PULL. `since` is the watermark the pull service computed (already
   * overlap-adjusted and clamped) — null means "no cursor yet", which
   * IndiaMART answers with the last 24 hours when both date params are
   * omitted. We always send an explicit window anyway so the request is
   * reproducible from the logs.
   */
  async syncIncremental(integration: IntegrationRow, since: Date | null): Promise<NormalizedLead[]> {
    const creds = await readCredentials<{ glusr_crm_key?: string; crm_key?: string }>(integration.id);
    const key = str(creds?.glusr_crm_key || creds?.crm_key);
    if (!key) {
      throw new IndiamartApiError(
        'IndiaMART integration has no Pull API key stored — add it in CRM Settings → Integrations',
        401,
      );
    }

    const end = new Date();
    const earliest = new Date(end.getTime() - INDIAMART_MAX_HISTORY_DAYS * 86400_000);
    const widest = new Date(end.getTime() - INDIAMART_MAX_WINDOW_DAYS * 86400_000);
    // Default to 24h of history on a first run — matches IndiaMART's own
    // no-parameters behaviour without relying on their server-side cursor.
    let start = since ?? new Date(end.getTime() - 86400_000);
    if (start < widest) start = widest;       // never exceed the 7-day ceiling
    if (start < earliest) start = earliest;   // nor the 365-day history limit
    if (start >= end) start = new Date(end.getTime() - 60_000);

    const url =
      `${INDIAMART_PULL_URL}?glusr_crm_key=${encodeURIComponent(key)}` +
      `&start_time=${encodeURIComponent(formatIndiamartTimestamp(start))}` +
      `&end_time=${encodeURIComponent(formatIndiamartTimestamp(end))}`;

    let res: Response;
    try {
      res = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      throw new IndiamartApiError(
        `IndiaMART pull request failed: ${(e as Error).message}`, 503, { transient: true },
      );
    }

    const text = await res.text();
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new IndiamartApiError(
        `IndiaMART pull returned non-JSON (HTTP ${res.status}): ${text.slice(0, 200)}`,
        res.status || 502,
        { transient: res.status >= 500 || res.status === 0 },
      );
    }

    return parsePullEnvelope(payload).map(mapLead);
  },
};
