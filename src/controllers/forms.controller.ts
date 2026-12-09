import { Response } from 'express';
import { supabaseAdmin } from '../lib/supabase';
import { clientHasFlag } from '../lib/clientFlags';
import { allocateFormRef } from '../lib/formRef';
import { AuthRequest } from '../types';
import { asyncHandler, ok, created, badRequest, notFound, parseAppDate, getISTSearchRange, sendSuccess, buildPaginatedResult, isUUID, sanitisePostgrestSearch } from '../utils';
import { getPagination } from '../utils/pagination';
import { DEMO_ORG_ID, isDemo, getMockFormTemplates, getMockSubmissions, getMockSubmissionDetails } from '../utils/demoData';
import { logger } from '../lib/logger';
import { mirrorCheckinToRoutePlan } from '../services/routePlanCheckin.service';
import * as crud from '../services/crm/crud.service';
import { createLead } from '../services/crm/leads.service';
import { isMaaMansha } from '../lib/maaMansha';
import { fieldForceScopeIds } from '../services/supervisor-scope.service';
import { withVisitFields } from '../services/formVisit.service';
import { reverseGeocode } from '../services/crm/places.service';
import { resolveVisitTimes } from '../services/formVisit.store';
import { scanCard, CardMediaType } from '../services/crm/ai/cardScan.service';
import { resolveTenantScope, callerMayReadOrg, enforcedUnlessOff } from '../lib/tenantScope';
import { orgRowReachable } from '../lib/userGuard';
import { isTenantAdmin } from '../middleware/auth';
import { signStoredUrlsForUser } from './media.controller';

/** Long-lived signed-URL TTL for per-submission exports (7 days). */
const EXPORT_SIGN_TTL_SECONDS = 7 * 24 * 60 * 60;
/** Shorter TTL for in-app submission detail photo rendering (1 hour). */
const READ_SIGN_TTL_SECONDS = 60 * 60;

/**
 * Attach renderable signed URLs to each form_response row and expose a flat
 * `photos` list for the whole submission. Form photos are stored as raw
 * private-bucket object URLs in `photo_url` (comma-joined for multi-photo
 * fields); since the storage buckets went PRIVATE (SECURITY_AUDIT_2026-07) those
 * raw URLs no longer render, which is why captured photos appeared blank. We
 * sign them server-side so the apps/web get links they can show directly without
 * a second /media/sign round-trip. Best-effort: signing is additive (the
 * original `photo_url` is untouched) and a signing miss leaves `signed: null`.
 */
async function withSignedPhotos(
  user: NonNullable<AuthRequest['user']>,
  responses: any[],
  ttl: number,
): Promise<{ responses: any[]; photos: Array<{ url: string; signed: string | null }> }> {
  const rows = Array.isArray(responses) ? responses : [];
  const all: string[] = [];
  const perRow = rows.map((r) => {
    const urls = splitPhotoUrls(r?.photo_url);
    all.push(...urls);
    return urls;
  });
  if (all.length === 0) return { responses: rows, photos: [] };
  let signed: Array<{ url: string; signed: string | null }> = [];
  try {
    signed = await signStoredUrlsForUser(user, Array.from(new Set(all)), ttl);
  } catch {
    signed = all.map((u) => ({ url: u, signed: null }));
  }
  const byUrl = new Map(signed.map((s) => [s.url, s.signed] as const));
  const enriched = rows.map((r, i) => ({
    ...r,
    photo_urls: perRow[i],
    photos: perRow[i].map((u) => ({ url: u, signed: byUrl.get(u) ?? null })),
  }));
  return { responses: enriched, photos: signed };
}

/** Parse a "lat,lng" GPS string (the mobile check_in_gps field) to a coord pair. */
function parseGps(s: unknown): { lat: number; lng: number } | null {
  if (typeof s !== 'string') return null;
  const [a, b] = s.split(',').map((p) => Number(p.trim()));
  return Number.isFinite(a) && Number.isFinite(b) ? { lat: a, lng: b } : null;
}

// Normalise a builder question's `options` to an array of {label, value} objects.
//
// `builder_questions.options` is jsonb and has been written in two shapes over
// time: bare string arrays (e.g. ["Nitrile","Plastic","Other"]) and object
// arrays ([{label,value}]). iOS and the web dashboard both tolerate the string
// form, but the Android app decodes `options` as List<FormOption> (a
// {label,value} object) with plain Gson and no custom adapter — a bare string
// cannot map onto that object, so Gson throws and the ENTIRE /forms/templates
// response fails to parse. The symptom is Android-only "Couldn't load your
// forms" even though the HTTP response is 200, and it takes down every form in
// the list, not just the one with string options. Normalising here fixes all
// Android users for all forms with no app release and no data migration, and is
// backward-compatible (iOS/web already handle objects).
function normalizeOptions(raw: unknown): Array<{ label: string; value: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ label: string; value: string }> = [];
  for (const o of raw) {
    if (o == null) continue;
    if (typeof o === 'string' || typeof o === 'number' || typeof o === 'boolean') {
      const s = String(o);
      out.push({ label: s, value: s });
    } else if (typeof o === 'object') {
      const rec = o as Record<string, unknown>;
      const label = rec.label ?? rec.value ?? rec.text ?? rec.name;
      const value = rec.value ?? rec.label ?? rec.text ?? rec.name;
      if (label == null && value == null) continue;
      out.push({ label: String(label ?? value), value: String(value ?? label) });
    }
  }
  return out;
}

/**
 * Extract the stored photo value for one form answer, tolerant of EVERY shape
 * the apps have sent an image answer in. Historically the controller only read a
 * single comma-joined `r.photo` STRING and dropped anything else, so a build that
 * sent the uploaded URL(s) as an array (`r.photo: ["u1","u2"]`), under a
 * different key (`r.photos`), or as `[{url}]` objects persisted NOTHING to
 * `photo_url` — the captured photos silently vanished from the submission. This
 * normalises all of those to the canonical comma-joined string the DB column and
 * the dashboard already expect (or null when there is genuinely no photo), so no
 * app release or data migration is needed and old single-string payloads are
 * byte-identical.
 *
 * `isImageField` lets the submit/edit path also rescue a URL that an older build
 * stuffed into the generic `value`/`response` of an image-type question instead
 * of `photo`.
 */
function pickUrlString(v: unknown): string | null {
  if (typeof v === 'string') return v.trim() || null;
  if (v && typeof v === 'object') {
    const rec = v as Record<string, unknown>;
    const s = rec.url ?? rec.signed ?? rec.signedUrl ?? rec.path ?? rec.uri ?? rec.src;
    return typeof s === 'string' ? (s.trim() || null) : null;
  }
  return null;
}
export function normalizePhotoAnswer(
  r: { photo?: unknown; photos?: unknown; value?: unknown; response?: unknown },
  isImageField = false,
): string | null {
  const parts: string[] = [];
  const consume = (raw: unknown) => {
    if (raw == null) return;
    if (Array.isArray(raw)) { for (const el of raw) { const s = pickUrlString(el); if (s) parts.push(s); } return; }
    const s = pickUrlString(raw);
    if (s == null) return;
    // A single value may itself be comma-joined (the legacy wire format).
    for (const piece of s.split(',')) { const t = piece.trim(); if (t) parts.push(t); }
  };
  consume(r.photo);
  consume(r.photos);
  // Only fall back to value/response for image-typed questions, so a text answer
  // that happens to contain a URL is never mistaken for a photo.
  if (isImageField && parts.length === 0) { consume(r.value); consume(r.response); }
  if (parts.length === 0) return null;
  // De-dupe, preserve order.
  const seen = new Set<string>();
  const out = parts.filter((p) => (seen.has(p) ? false : (seen.add(p), true)));
  return out.length ? out.join(',') : null;
}

/** Split a stored `photo_url` (possibly comma-joined) into individual object URLs. */
export function splitPhotoUrls(stored: unknown): string[] {
  if (typeof stored !== 'string' || !stored.trim()) return [];
  return stored.split(',').map((s) => s.trim()).filter(Boolean);
}

/** Rajkamal Jewellers client id — mirrors the apps/dashboard isRajkamal gate. */
const RAJKAMAL_CLIENT_ID = '0490f34d-d9a3-4f39-99e2-8f3adba8c583';

// Clients for which a form's "follow-up date" field auto-creates a planned
// crm_activities reminder (which then flows to the calendar + Google + push).
// Rajkamal is always included (original behaviour); add more client UUIDs via
// FORM_FOLLOWUP_ACTIVITY_CLIENT_IDS (comma-separated) — e.g. the Spark & Ray
// client. Kept as a lowercase Set so the submit path needs no DB lookup.
const FOLLOWUP_ACTIVITY_CLIENT_IDS = new Set<string>(
  [RAJKAMAL_CLIENT_ID, ...(process.env.FORM_FOLLOWUP_ACTIVITY_CLIENT_IDS || '').split(',')]
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
);

/** A form date field counts as a follow-up date when its label reads like one. */
const FOLLOWUP_LABEL_RE = /follow[\s-]?up|preferred\s+date/i;

export const getTemplates = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, getMockFormTemplates());
  const { is_active, activity_id } = req.query;
  
  logger.info(`[Forms] Fetching templates: org_id=${user.org_id}, activity_id=${activity_id}, is_active=${is_active}`);

  let q = supabaseAdmin.from('builder_forms').select('*, builder_questions(*)').eq('org_id', user.org_id);

  // Per-client isolation (mirrors the builder GET /forms filter): a caller sees
  // org-shared forms (client_id IS NULL) plus any scoped to their own client.
  // Mobile reps carry client_id on their JWT, so a client-scoped form (e.g. the
  // DVGPL Retailer Survey) reaches only that client's apps. Platform admins with
  // no client scope (targetCid null) see every form. Combined with the activity
  // filter below as AND, so a form must be both in scope and match the activity.
  const headerClientId = (req.headers?.['x-client-id'] as string | undefined) || undefined;
  const targetCid: string | null = isUUID(user.client_id) ? (user.client_id as string)
    : isUUID(req.query.client_id as string) ? (req.query.client_id as string)
    : isUUID(headerClientId) ? (headerClientId as string)
    : null;
  if (targetCid) q = q.or(`client_id.is.null,client_id.eq.${targetCid}`);

  // If activity_id is provided, filter for forms matching it OR global forms (activity_id is null)
  if (activity_id && isUUID(activity_id as string)) {
    q = q.or(`activity_id.eq.${activity_id},activity_id.is.null`);
  }

  // Filter for live forms for mobile app / FE visibility. NOTE: builder_forms
  // has NO `is_active` column — the lifecycle column is `status`
  // (draft / published / archived). The app sends ?is_active=true to mean
  // "only live forms", so map it to status. Querying the non-existent column
  // 400'd ("column builder_forms.is_active does not exist") and silently hid
  // EVERY published form from the app (iOS always sends is_active=true).
  if (is_active !== undefined) {
    q = is_active === 'true' ? q.eq('status', 'published') : q.neq('status', 'published');
  } else {
    // The Android app sends no is_active filter, so without this it lists EVERY form —
    // including ones an admin has archived (retired) in the builder — and reps keep filling
    // in the retired copy. Archived forms are only returned when asked for explicitly
    // (?is_active=false); drafts are still returned, as before.
    q = q.neq('status', 'archived');
  }

  // Prioritize activity-specific forms over global ones, then by creation date
  const { data, error } = await q
    .order('activity_id', { ascending: false, nullsFirst: false })
    .order('created_at', { ascending: false });
  
  if (error) {
    logger.error(`[Forms] Error fetching templates: ${error.message}`);
    return badRequest(res, error.message);
  }

  // Resolve human-readable activity names so clients can group forms by activity
  // (the ByteBack ad-hoc "New" flow shows an activity picker first, then that
  // activity's forms). Look up only the activity ids present on the results.
  const activityIds = Array.from(new Set((data || []).map((f: any) => f.activity_id).filter(Boolean))) as string[];
  const activityNameById = new Map<string, string>();
  if (activityIds.length) {
    const { data: acts } = await supabaseAdmin.from('activities').select('id, name').in('id', activityIds);
    for (const a of (acts || []) as Array<{ id: string; name: string | null }>) {
      if (a.name) activityNameById.set(a.id, a.name);
    }
  }

  // Map to the format expected by the Android App (Models.kt)
  const mappedData = (data || []).map(form => ({
    id: form.id,
    activity_id: form.activity_id || "",
    activity_name: form.activity_id ? (activityNameById.get(form.activity_id) || null) : null,
    name: form.title, // App expects 'name', DB has 'title'
    description: form.description,
    requires_photo: form.requires_photo || false,
    requires_gps: form.requires_gps || true,
    form_fields: (form.builder_questions || []).map((q: any) => ({
      id: q.id,
      label: q.label,
      field_key: q.id, // Using ID as key
      field_type: q.qtype, // App expects 'field_type', DB has 'qtype'
      placeholder: q.placeholder,
      help_text: q.helper_text || q.help_text, // Handle both variants
      is_required: q.is_required,
      sort_order: q.q_order, // App expects 'sort_order', DB has 'q_order'
      keyboard_type: q.keyboard_type,
      image_count: q.image_count,
      camera_only: q.camera_only,
      is_consent: q.is_consent,
      depends_on_id: q.depends_on_id,
      depends_on_value: q.depends_on_value,
      options: normalizeOptions(q.options),
      // Builder validation rules (e.g. a rating's "Max Stars" = validation.max, min/max length).
      // Additive: older app builds ignore the unknown key.
      validation: q.validation || {}
    })).sort((a: any, b: any) => a.sort_order - b.sort_order)
  }));

  logger.info(`[Forms] Found ${mappedData.length} templates (mapped)`);
  return ok(res, mappedData);
});

export const getTemplate = asyncHandler<AuthRequest>(async (req, res) => {
  const { data, error } = await supabaseAdmin.from('builder_forms').select('*, builder_questions(*)').eq('id', req.params.id).single();
  if (error) return badRequest(res, error.message);
  // Another org's form: a 404 (BUILDER_ORG_ENFORCE=off only logs it) in case a tenant fills in a form
  // that one of its sibling orgs owns.
  if (!orgRowReachable(req.user, data.org_id)) {
    const deny = enforcedUnlessOff('BUILDER_ORG_ENFORCE');
    logger.warn(`[authz-${deny ? 'deny' : 'shadow'}] getTemplate: actor=${req.user?.id} org=${req.user?.org_id} form=${data.id} formOrg=${data.org_id}`);
    if (deny) return notFound(res, 'Form not found');
  }

  // Apply same mapping logic for consistency
  const mapped = {
    id: data.id,
    activity_id: data.activity_id || "",
    name: data.title,
    description: data.description,
    requires_photo: data.requires_photo || false,
    requires_gps: data.requires_gps || true,
    form_fields: (data.builder_questions || []).map((q: any) => ({
      id: q.id,
      label: q.label,
      field_key: q.id,
      field_type: q.qtype,
      placeholder: q.placeholder,
      help_text: q.helper_text,
      is_required: q.is_required,
      sort_order: q.q_order,
      keyboard_type: q.keyboard_type,
      image_count: q.image_count,
      camera_only: q.camera_only,
      is_consent: q.is_consent,
      depends_on_id: q.depends_on_id,
      depends_on_value: q.depends_on_value,
      options: normalizeOptions(q.options)
    })).sort((a: any, b: any) => a.sort_order - b.sort_order)
  };

  return ok(res, mapped);
});

export const createTemplate = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  const { title, description } = req.body;
  const { data, error } = await supabaseAdmin.from('builder_forms').insert({ title, description, org_id: user.org_id, created_by: user.id }).select().single();
  if (error) return badRequest(res, error.message);
  return created(res, data, 'Template created');
});

export const addField = asyncHandler<AuthRequest>(async (req, res) => {
  const { data, error } = await supabaseAdmin.from('builder_questions').insert({ ...req.body, form_id: req.params.id }).select().single();
  if (error) return badRequest(res, error.message);
  return created(res, data, 'Field added');
});

/**
 * Business-card OCR for the Form Builder's `card_scan` field. The apps capture
 * a photo of the customer's visiting card, downscale it, and POST the base64;
 * we return structured contact fields so the form can auto-fill its Contact
 * section (name / designation / phone / email / company).
 *
 * Lives on the /forms mount (auth-only) rather than /crm/ai/scan-card, so a
 * field rep who fills surveys but has no CRM module can still scan a card.
 * Thin wrapper over the same single-shot vision helper CRM lead capture uses.
 */
export const scanBusinessCard = asyncHandler<AuthRequest>(async (req, res) => {
  const { image_base64, media_type } = req.body as { image_base64?: unknown; media_type?: unknown };
  if (typeof image_base64 !== 'string' || image_base64.length < 100) {
    return badRequest(res, 'image_base64 (base64-encoded card photo) is required');
  }
  const mt: CardMediaType = (media_type === 'image/png' || media_type === 'image/webp') ? media_type : 'image/jpeg';
  const fields = await scanCard(image_base64, mt);
  return ok(res, fields);
});

export const submitForm = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  if (isDemo(user)) return created(res, { id: 'demo-sub-id', ...req.body }, 'Submission successful (Demo)');
  const {
    template_id, activity_id, outlet_id, outlet_name, latitude, longitude,
    check_in_at, check_out_at, check_in_gps, check_out_gps, gps, address, responses,
    // CRM visit links (optional; stamped by the field app's visit flow). Old
    // app builds send none, so these fall back to null — fully backward-compatible.
    account_id, site_id, contact_id, deal_id, visit_id
  } = req.body;
  const isUuid = (x: unknown): x is string => typeof x === 'string' && isUUID(x);
  // Optional geo-gate: tenants that require every submission to be geo-stamped
  // set the client flag `require_location_for_forms`. Default OFF, so existing
  // tenants keep submitting exactly as before. When ON and no fix is attached,
  // reject with the same machine-readable code the apps use to prompt the rep
  // to turn location on. (The mobile apps prompt for location before submit
  // regardless; this is the server-side enforcement for the strict tenants.)
  if ((user as { client_id?: string | null }).client_id
      && (latitude == null || longitude == null)
      && await clientHasFlag((user as { client_id?: string | null }).client_id!, 'require_location_for_forms')) {
    return badRequest(res, 'Turn on location to submit this form.', { code: 'LOCATION_REQUIRED' });
  }

  // Enforce 10-digit mobile numbers for every `phone`-type field. The builder's
  // "Phone" field type means an Indian 10-digit mobile (matching the lead/user
  // mobile rule in crm.validators.ts, /^\d{10}$/). Clients that don't cap the
  // input otherwise let 11+ digit numbers through — observed: a Gold Scheme
  // Registration "Phone Number" captured as 11 digits (83108384652). This is the
  // authoritative, client-agnostic guard; strip any formatting, require exactly
  // 10 digits, and store the normalized value. Runs before any row is written so
  // a bad submission leaves nothing behind.
  if (template_id && Array.isArray(responses) && responses.length) {
    const { data: phoneQs } = await supabaseAdmin
      .from('builder_questions')
      .select('id, label')
      .eq('form_id', template_id)
      .eq('qtype', 'phone');
    const phoneFields = new Map<string, string>(
      (phoneQs || []).map((q: any) => [String(q.id), (q.label as string) || 'Phone number']),
    );
    if (phoneFields.size) {
      for (const r of responses) {
        const fieldId = String(r.field_id ?? r.question_id ?? '');
        if (!phoneFields.has(fieldId)) continue;
        const raw = r.value ?? r.response;
        if (raw == null || String(raw).trim() === '') continue; // empty: required-ness handled by the form itself
        let digits = String(raw).replace(/\D/g, '');
        // Normalize the common Indian mobile formats reps actually type BEFORE
        // validating — these are valid numbers, not errors, and hard-rejecting
        // them was blocking real submissions (e.g. a Gold Scheme rep who entered
        // the number with +91). Strip a country code (+91 → 12 digits, 0091 → 13)
        // or a trunk 0 (11 digits) down to the 10-digit subscriber number; only a
        // genuinely wrong length is still rejected.
        if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
        else if (digits.length === 13 && digits.startsWith('091')) digits = digits.slice(3);
        else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
        if (digits.length !== 10) {
          return badRequest(
            res,
            `${phoneFields.get(fieldId)} must be a 10-digit mobile number.`,
            { code: 'INVALID_PHONE', field_id: fieldId },
          );
        }
        // Store the normalized 10 digits (drop any country code / formatting).
        r.value = digits;
      }
    }
  }

  // A `company`-type field ("Customer / Company") links the whole submission to a
  // CRM account. The apps send the picked account's UUID as the answer; here we
  //  - resolve it WITHIN the submitter's org (a UUID from another tenant, or a
  //    deleted account, never links),
  //  - store the company NAME as the answer, so exports / Form Activity / the
  //    submission modal read "Acme Ltd" instead of a raw UUID,
  //  - and adopt that account for the submission (shows on the account timeline).
  //    The rep's explicit pick WINS over a top-level account_id: the apps stamp the
  //    visit's account automatically and also pre-fill this question with it, so a
  //    rep who changes the company must not end up linked to the pre-filled one.
  //    With no company picked (free text / blank) the top-level account_id stands.
  // A rep can also type a company that isn't in the CRM yet: free text is kept as
  // the answer and simply isn't linked. Mirrors the phone pre-scan above.
  let effectiveAccountId: unknown = account_id;
  let pickedAccount = false; // first resolved company answer wins
  if (template_id && Array.isArray(responses) && responses.length) {
    const { data: companyQs } = await supabaseAdmin
      .from('builder_questions')
      .select('id')
      .eq('form_id', template_id)
      .eq('qtype', 'company');
    const companyFields = new Set<string>((companyQs || []).map((q: any) => String(q.id)));
    if (companyFields.size) {
      for (const r of responses) {
        const fieldId = String(r.field_id ?? r.question_id ?? '');
        if (!companyFields.has(fieldId)) continue;
        const raw = r.value ?? r.response;
        if (!isUuid(raw)) continue; // free text: keep as typed, no link
        const { data: acct } = await supabaseAdmin
          .from('crm_accounts')
          .select('id, name')
          .eq('org_id', user.org_id)
          .eq('id', raw)
          .maybeSingle();
        if (!acct) continue; // not in this org: don't link, don't leak
        r.value = (acct as { name?: string | null }).name || String(raw);
        if (!pickedAccount) { effectiveAccountId = (acct as { id: string }).id; pickedAccount = true; }
      }
    }
  }

  // Stamp the submitter's client_id so the per-client picker on the
  // dashboard scopes correctly. Org-level admins (no JWT client_id) fall
  // back to NULL which keeps the row visible to every picker selection.
  const submitterClientId = (user as { client_id?: string | null }).client_id ?? null;

  // Visit times are sanitised, never rejected (old app builds keep working): a bad timestamp becomes
  // null, a future one is clamped to server time, and a check-in with no check-out is closed at
  // server time for clients whose `form_checkin_required` rule is on. See formVisit.service.ts.
  const visit = await resolveVisitTimes(submitterClientId, { check_in_at, check_out_at });

  // Stamp WHERE the form was submitted. The apps send coordinates but usually
  // not a resolved address, so when a fix is present and no address was supplied
  // we reverse-geocode server-side — every submission then carries a place name
  // for all clients with no app update. Best-effort: a lookup miss (no key /
  // Geocoding API off / no result) just leaves the address null, never fails the
  // submission.
  let resolvedAddress: string | null = (typeof address === 'string' && address.trim()) ? address.trim() : null;
  if (!resolvedAddress && latitude != null && longitude != null) {
    resolvedAddress = await reverseGeocode(Number(latitude), Number(longitude));
  }

  // Unique human-readable reference (e.g. SRPR2627-1) — only for clients with a
  // `form_ref_prefix` setting; null (and omitted from the insert) for everyone
  // else, so their writes are byte-identical to before.
  const refNo = await allocateFormRef(submitterClientId);

  // Image-type question ids for THIS form, so a photo answer that arrives as an
  // array, under `photos`, or inside an image field's `value` still lands in
  // `photo_url` (see normalizePhotoAnswer). Cheap single lookup, mirrors the
  // phone/company pre-scans above; empty for text-only forms.
  let imageFieldIds = new Set<string>();
  if (template_id && Array.isArray(responses) && responses.length) {
    const { data: imgQs } = await supabaseAdmin
      .from('builder_questions')
      .select('id')
      .eq('form_id', template_id)
      .in('qtype', ['photo', 'image', 'camera', 'signature', 'file', 'card_scan', 'planogram']);
    imageFieldIds = new Set<string>((imgQs || []).map((q: any) => String(q.id)));
  }

  const { data: sub, error: subErr } = await supabaseAdmin.from('form_submissions').insert({
    user_id: user.id, org_id: user.org_id, client_id: submitterClientId,
    ...(refNo ? { ref_no: refNo } : {}),
    template_id, activity_id, outlet_id, outlet_name,
    latitude, longitude, submitted_at: new Date().toISOString(),
    check_in_at: visit.check_in_at, check_out_at: visit.check_out_at, check_in_gps, check_out_gps, gps, address: resolvedAddress,
    duration_minutes: visit.duration_minutes,
    // CRM visit links — only persist valid UUIDs so a malformed value never
    // fails the submission (the field stays null, matching old-app behaviour).
    account_id: isUuid(effectiveAccountId) ? effectiveAccountId : null,
    site_id: isUuid(site_id) ? site_id : null,
    contact_id: isUuid(contact_id) ? contact_id : null,
    deal_id: isUuid(deal_id) ? deal_id : null,
    visit_id: isUuid(visit_id) ? visit_id : null,
  }).select().single();
  if (subErr) return badRequest(res, subErr.message);
  const respRows = (responses || []).map((r: any) => {
    // Mobile app sends 'field_id' and either 'value' (text/number/bool
    // typed answers) or 'photo' (comma-joined image URLs). Previously
    // the controller collapsed both into a single `val` and stored the
    // photo URL in `value_text`, leaving the dedicated `photo_url`
    // column empty — which is why the dashboard's modal rendered text
    // for image fields and didn't show the captured images. Split them
    // out so image fields land in `photo_url` where the FE looks.
    const fieldId = r.field_id || r.question_id;
    const isImg = imageFieldIds.has(String(fieldId));
    // Resilient to array / `photos` / `[{url}]` / image-field `value` shapes.
    const photoVal: string | null = normalizePhotoAnswer(r, isImg);
    // If the photo was rescued from an image field's own `value`, don't ALSO
    // store that same URL as the text answer.
    const rescuedFromValue = isImg && photoVal != null && normalizePhotoAnswer(r, false) == null;
    const rawVal: unknown = rescuedFromValue ? null : (r.value ?? r.response ?? null);
    const textVal = typeof rawVal === 'string' ? rawVal
      : (rawVal == null ? "" : JSON.stringify(rawVal));

    return {
      submission_id: sub.id,
      field_id: fieldId, // DB column is 'field_id'
      field_key: fieldId, // Satisfy NOT NULL constraint
      value_text: textVal,
      value_number: typeof rawVal === 'number' ? rawVal : null,
      value_bool: typeof rawVal === 'boolean' ? rawVal : null,
      photo_url: photoVal,
      gps: r.gps || null
    };
  });

  const { error: respErr } = await supabaseAdmin.from('form_responses').insert(respRows);
  if (respErr) return badRequest(res, respErr.message);

  // Mirror this check-in onto the rep's matching planned route outlet so the
  // route_deviation feature has data — a form submission lands in
  // form_submissions, never in the route_plan_outlets row the deviation
  // scan/view read. Coords come from latitude/longitude, else the mobile
  // check_in_gps "lat,lng" string. Best-effort; never fails the submission.
  const ci = (latitude != null && longitude != null)
    ? { lat: Number(latitude), lng: Number(longitude) }
    : (parseGps(check_in_gps) ?? parseGps(gps));
  if (outlet_id && ci) {
    await mirrorCheckinToRoutePlan({ userId: user.id, storeId: outlet_id, lat: ci.lat, lng: ci.lng });
  }

  // Rajkamal: a form with a "follow-up date" field schedules a reminder for the
  // rep on that day. We materialise it as a planned crm_activities row with
  // due_at = 09:00 IST on the chosen date; the activityReminders cron then pushes
  // the submitter (FCM/APNs + in-app bell) the morning it comes due — the same
  // mechanism Schedule-Visit and the marketing-visit follow-up already use.
  // form_submissions has no lead_id, so the reminder is addressed to the
  // submitting rep (assigned_to). Best-effort: a failure never fails the submit.
  // Enabled for Rajkamal (original) plus any client id in
  // FORM_FOLLOWUP_ACTIVITY_CLIENT_IDS (Spark & Ray etc.). A pure in-memory set
  // check — no DB round-trip per submit — so other tenants' date fields never
  // start spawning activities and the submit path stays as lean as before.
  if (submitterClientId && FOLLOWUP_ACTIVITY_CLIENT_IDS.has(submitterClientId.toLowerCase())
      && template_id && Array.isArray(responses) && responses.length) {
    try {
      const { data: dateQs } = await supabaseAdmin
        .from('builder_questions')
        .select('id, label')
        .eq('form_id', template_id)
        .eq('qtype', 'date');
      const followupField = (dateQs || []).find((q: any) => FOLLOWUP_LABEL_RE.test(String(q.label || '')));
      if (followupField) {
        const ans = (responses as any[]).find(
          (r) => String(r.field_id ?? r.question_id ?? '') === String(followupField.id),
        );
        const raw = ans?.value ?? ans?.response;
        const dateStr = typeof raw === 'string' ? raw.trim().slice(0, 10) : '';
        // Only a real yyyy-MM-dd on or after today (IST) becomes a reminder — a
        // blank or past date is ignored so we don't create stale/overdue nags.
        const todayIST = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
        if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr) && dateStr >= todayIST) {
          const due = new Date(`${dateStr}T09:00:00+05:30`);
          if (!Number.isNaN(due.getTime())) {
            const { data: tmpl } = await supabaseAdmin
              .from('builder_forms').select('title').eq('id', template_id).single();
            const subject = `Follow-up: ${(tmpl?.title as string) || outlet_name || 'contact'}`;
            // crud.create injects org_id + created_by; 'planned' keeps it open so
            // activityReminders picks it up (it skips done/cancelled).
            await crud.create('crm_activities', user.org_id, {
              client_id: submitterClientId,
              type: 'task',
              subject,
              status: 'planned',
              owner_id: user.id,
              assigned_to: user.id,
              due_at: due.toISOString(),
              // Link to the visit's CRM records (when the field app stamped them)
              // so the follow-up shows on the account/deal timeline + calendar and
              // syncs to Google Calendar, not just as a standalone rep reminder.
              account_id: isUuid(account_id) ? account_id : null,
              contact_id: isUuid(contact_id) ? contact_id : null,
              deal_id: isUuid(deal_id) ? deal_id : null,
              site_id: isUuid(site_id) ? site_id : null,
              metadata: { kind: 'form_followup', source_submission_id: sub.id, field_label: followupField.label ?? null },
            }, user.id);
          }
        }
      }
    } catch (e: any) {
      logger.warn(`[forms.submit] follow-up reminder skipped: ${e?.message || e}`);
    }
  }

  // Maa Mansha: a form flagged `create_lead_on_submit` captures a CRM lead from
  // the submission — name / phone / email / company resolved from each question's
  // `prefill_key` (falling back to its type). Best-effort + deduped, so it never
  // fails the submit and never doubles an existing lead. Gated to Maa Mansha so
  // no other tenant's forms start spawning leads.
  if (submitterClientId && isMaaMansha(submitterClientId)
      && template_id && Array.isArray(responses) && responses.length) {
    try {
      const { data: form } = await supabaseAdmin
        .from('builder_forms').select('create_lead_on_submit, title').eq('id', template_id).maybeSingle();
      if ((form as { create_lead_on_submit?: boolean } | null)?.create_lead_on_submit) {
        const { data: qs } = await supabaseAdmin
          .from('builder_questions').select('id, qtype, prefill_key').eq('form_id', template_id);
        const ansFor = (qid: unknown): string => {
          const a = (responses as any[]).find((r) => String(r.field_id ?? r.question_id ?? '') === String(qid));
          const v = a?.value ?? a?.response;
          return v == null ? '' : String(v).trim();
        };
        const byKey: Record<string, string> = {};
        for (const q of (qs as any[]) || []) {
          const key = (String(q.prefill_key || '').toLowerCase().trim())
            || (q.qtype === 'phone' ? 'phone' : q.qtype === 'email' ? 'email' : q.qtype === 'company' ? 'company' : '');
          if (!key) continue;
          const val = ansFor(q.id);
          if (val && !byKey[key]) byKey[key] = val;
        }
        let first = byKey.first_name || '';
        let last = byKey.last_name || '';
        const whole = byKey.name || byKey.full_name || byKey.customer_name || '';
        if (!first && whole) { const parts = whole.split(/\s+/); first = parts.shift() || ''; last = last || parts.join(' '); }
        const company = byKey.company || byKey.firm || byKey.shop_name || '';
        const phone = byKey.phone || byKey.mobile || '';
        const email = byKey.email || '';
        if (first || company || phone) {
          await createLead({
            org_id: user.org_id, user_id: user.id,
            payload: {
              client_id: submitterClientId,
              first_name: first || company || 'Lead',
              last_name: last || null,
              phone: phone || null,
              email: email || null,
              company: company || null,
              owner_id: user.id,
              custom_fields: { captured_from_form: (form as { title?: string | null })?.title ?? null, source_submission_id: sub.id },
            } as never,
            enforceRequired: false,
          });
        }
      }
    } catch (e: any) {
      logger.warn(`[forms.submit] create-lead-on-submit skipped: ${e?.message || e}`);
    }
  }

  return created(res, sub, 'Submission successful');
});

export const getMySubmissions = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, buildPaginatedResult(getMockSubmissions(new Date().toISOString().split('T')[0]).data, 5, 1, 20));
  const { page, limit, from, to } = getPagination(req.query.page as any, req.query.limit as any);
  // Optional single-form filter, so the apps can show one form's reports on their own
  // (the "My Reports" surface is grouped by form — see getMySubmissionGroups).
  const templateId = (req.query.template_id as string | undefined)?.trim();
  if (templateId && !isUUID(templateId)) return badRequest(res, 'Invalid template_id');
  let q = supabaseAdmin.from('form_submissions').select('*, builder_forms:template_id(title)', { count: 'exact' }).eq('user_id', user.id);
  if (templateId) q = q.eq('template_id', templateId);
  const { data, error, count } = await q.order('submitted_at', { ascending: false }).range(from, to);
  if (error) return badRequest(res, error.message);
  return ok(res, buildPaginatedResult(data || [], count || 0, page, limit));
});

/**
 * GET /api/v1/forms/submissions/groups
 *
 * The rep's own submissions FOLDED BY FORM — what the apps' "My Reports" opens on, so a
 * rep with five different forms sees five categories instead of one undifferentiated
 * stream. Each row is `{ template_id, title, count, last_submitted_at }`, newest form
 * first; drilling in is `GET /submissions?template_id=…`.
 *
 * Counted here rather than in SQL because PostgREST has no GROUP BY: we read just the
 * three columns the fold needs (not the whole rows) and tally in memory, capped so a
 * very long history can never become an unbounded read. `has_more` says the cap was hit,
 * which the apps show as an approximate count rather than silently under-reporting.
 */
const GROUPS_SCAN_CAP = 5000;

export const getMySubmissionGroups = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  if (isDemo(user)) {
    const mock = getMockSubmissions(new Date().toISOString().split('T')[0]).data as any[];
    const byId = new Map<string, { template_id: string; title: string | null; count: number; last_submitted_at: string | null }>();
    for (const m of mock) {
      const id = m.template_id ?? 'demo';
      const row = byId.get(id) ?? { template_id: id, title: m.builder_forms?.title ?? m.form_title ?? null, count: 0, last_submitted_at: null };
      row.count += 1;
      if (!row.last_submitted_at || (m.submitted_at && m.submitted_at > row.last_submitted_at)) row.last_submitted_at = m.submitted_at ?? null;
      byId.set(id, row);
    }
    return ok(res, { data: [...byId.values()], total: mock.length, has_more: false });
  }

  const { data, error } = await supabaseAdmin
    .from('form_submissions')
    .select('template_id, submitted_at, builder_forms:template_id(title)')
    .eq('user_id', user.id)
    .order('submitted_at', { ascending: false })
    .range(0, GROUPS_SCAN_CAP - 1);
  if (error) return badRequest(res, error.message);

  const rows = (data || []) as Array<{ template_id: string | null; submitted_at: string | null; builder_forms?: { title?: string | null } | null }>;
  const byForm = new Map<string, { template_id: string | null; title: string | null; count: number; last_submitted_at: string | null }>();
  for (const r of rows) {
    const key = r.template_id ?? '';
    const existing = byForm.get(key);
    if (existing) {
      existing.count += 1;
      // Rows arrive newest-first, so the first one seen already holds the latest date;
      // compare anyway so a null submitted_at in the lead row cannot blank the group.
      if (!existing.last_submitted_at && r.submitted_at) existing.last_submitted_at = r.submitted_at;
      if (!existing.title && r.builder_forms?.title) existing.title = r.builder_forms.title;
    } else {
      byForm.set(key, {
        template_id: r.template_id ?? null,
        title: r.builder_forms?.title ?? null,
        count: 1,
        last_submitted_at: r.submitted_at ?? null,
      });
    }
  }

  const groups = [...byForm.values()].sort((a, b) => (b.last_submitted_at || '').localeCompare(a.last_submitted_at || ''));
  return ok(res, {
    data: groups,
    total: rows.length,
    has_more: rows.length >= GROUPS_SCAN_CAP,
  });
});

export const getSubmission = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, getMockSubmissionDetails(req.params.id));
  const { id } = req.params;
  if (!isUUID(id)) return badRequest(res, 'Invalid submission id');
  const { data: sub } = await supabaseAdmin.from('form_submissions').select('*, builder_forms(title), activities(name), crm_accounts(name)').eq('id', id).single();
  // One org's rows only, on every project: a submission id from another org is a 404, not a read.
  if (sub && (sub as { user_id?: string }).user_id !== user.id && !callerMayReadOrg(user, (sub as { org_id?: string | null }).org_id)) return notFound(res);
  if (sub) {
    const { data: resp } = await supabaseAdmin.from('form_responses').select('*, builder_questions(*)').eq('submission_id', id);
    // Turn stored private-bucket photo URLs into renderable signed links (additive).
    const { responses, photos } = await withSignedPhotos(user, resp || [], READ_SIGN_TTL_SECONDS);
    return ok(res, { ...sub, form_responses: responses, photos });
  }
  const { data: bSub } = await supabaseAdmin.from('builder_submissions').select('*, builder_forms(title), users(name)').eq('id', id).single();
  if (bSub && (bSub as { user_id?: string }).user_id !== user.id && !callerMayReadOrg(user, (bSub as { org_id?: string | null }).org_id)) return notFound(res);
  if (bSub) return ok(res, { ...bSub, activities: { name: bSub.builder_forms?.title }, form_responses: bSub.responses || [] });
  return notFound(res);
});

/**
 * GET /api/v1/forms/submissions/:id/export
 *
 * One submission as a self-contained, downloadable payload the apps/web can
 * save or format (we deliberately do NOT render a PDF here — a clean structured
 * export is enough and the web can lay it out). Includes the reference number,
 * form title, submitter, submitted-at and every answer, with LONG-LIVED signed
 * URLs (7 days) for any photo answers so the export keeps rendering offline.
 *
 * Gated to the submitting rep (own) or a tenant admin (any in their org) —
 * identical to the edit/history gate. Resilient: a missing optional join/column
 * degrades to null and signing is best-effort; never 500s.
 */
export const exportSubmission = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  const { id } = req.params;
  if (!isUUID(id)) return badRequest(res, 'Invalid submission id');
  if (isDemo(user)) {
    return ok(res, { submission_id: id, ref_no: null, form_title: 'Demo Form', answers: [], photos: [] });
  }

  const { data: sub } = await supabaseAdmin
    .from('form_submissions')
    .select('*, builder_forms(title), activities(name), crm_accounts(name), users:user_id(id, name, employee_id)')
    .eq('id', id)
    .single();
  if (!sub) return notFound(res, 'Submission not found');

  const isOwner = (sub as { user_id?: string }).user_id === user.id;
  const sameOrg = callerMayReadOrg(user, (sub as { org_id?: string | null }).org_id);
  // Cross-org / cross-user without admin rights: 404 (don't reveal the row).
  if (!sameOrg && !isOwner) return notFound(res);
  // In-org but neither admin nor the submitter → forbidden.
  if (!isTenantAdmin(user) && !isOwner) {
    return res.status(403).json({ success: false, error: 'Only an admin or the submitting rep can export this report.', code: 'FORBIDDEN' });
  }

  const { data: resp } = await supabaseAdmin
    .from('form_responses')
    .select('*, builder_questions(*)')
    .eq('submission_id', id);
  const rows = (resp || []) as any[];

  // Long-lived signed URLs for every captured photo.
  const { photos } = await withSignedPhotos(user, rows, EXPORT_SIGN_TTL_SECONDS);
  const signedByUrl = new Map(photos.map((p) => [p.url, p.signed] as const));

  const s = sub as any;
  const answers = rows
    .map((r) => {
      const q = r.builder_questions || {};
      const urls = splitPhotoUrls(r.photo_url);
      const value = r.value_text != null ? r.value_text
        : r.value_number != null ? r.value_number
        : r.value_bool != null ? r.value_bool
        : null;
      return {
        field_id: r.field_id ?? null,
        label: (q.label as string) ?? null,
        type: (q.qtype as string) ?? null,
        sort_order: (q.q_order as number) ?? null,
        value,
        gps: r.gps ?? null,
        photos: urls.map((u) => ({ url: u, signed: signedByUrl.get(u) ?? null })),
      };
    })
    .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));

  return ok(res, {
    submission_id: s.id,
    ref_no: s.ref_no ?? null,
    form_title: s.builder_forms?.title ?? null,
    template_id: s.template_id ?? null,
    activity_name: s.activities?.name ?? null,
    account_name: s.crm_accounts?.name ?? null,
    submitter: {
      id: s.users?.id ?? s.user_id ?? null,
      name: s.users?.name ?? null,
      employee_id: s.users?.employee_id ?? null,
    },
    submitted_at: s.submitted_at ?? null,
    outlet_name: s.outlet_name ?? null,
    address: s.address ?? null,
    latitude: s.latitude ?? null,
    longitude: s.longitude ?? null,
    check_in_at: s.check_in_at ?? null,
    check_out_at: s.check_out_at ?? null,
    answers,
    photos,
    exported_at: new Date().toISOString(),
    signed_url_ttl_seconds: EXPORT_SIGN_TTL_SECONDS,
  });
});

// Admin edit of a submitted report. A TENANT ADMIN (isTenantAdmin) may edit any
// submission in their org; the submitting rep may edit their own. Edits the
// answers (form_responses) and a couple of submission scalars (outlet_name /
// address), stamps updated_by/updated_at, and writes one form_submission_history
// row per changed field so every change is auditable.
export const updateSubmission = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, { id: req.params.id, ...req.body });
  const { id } = req.params;
  if (!isUUID(id)) return badRequest(res, 'Invalid submission id');

  const { data: sub } = await supabaseAdmin.from('form_submissions').select('*').eq('id', id).single();
  if (!sub) return notFound(res, 'Submission not found');

  const isOwner = (sub as { user_id?: string }).user_id === user.id;
  const sameOrg = callerMayReadOrg(user, (sub as { org_id?: string | null }).org_id);
  // Cross-org / cross-user without admin rights: 404 (don't reveal the row).
  if (!sameOrg && !isOwner) return notFound(res);
  // In-org but neither admin nor the submitter → forbidden.
  if (!isTenantAdmin(user) && !isOwner) {
    return res.status(403).json({ success: false, error: 'Only an admin or the submitting rep can edit this report.', code: 'FORBIDDEN' });
  }

  const body = req.body as {
    responses?: Array<{ field_id?: string; question_id?: string; value?: unknown; photo?: unknown; gps?: string | null }>;
    outlet_name?: string | null;
    address?: string | null;
  };
  const orgIdVal = (sub as { org_id?: string | null }).org_id ?? user.org_id;
  const clientIdVal = (sub as { client_id?: string | null }).client_id ?? null;
  const history: Array<Record<string, unknown>> = [];
  const nowIso = new Date().toISOString();

  const subPatch: Record<string, unknown> = { updated_by: user.id, updated_at: nowIso };
  if (typeof body.outlet_name === 'string' && body.outlet_name !== (sub as any).outlet_name) {
    history.push({ field: 'outlet_name', field_label: 'Outlet', old_value: (sub as any).outlet_name ?? null, new_value: body.outlet_name });
    subPatch.outlet_name = body.outlet_name;
  }
  if (typeof body.address === 'string' && body.address !== (sub as any).address) {
    history.push({ field: 'address', field_label: 'Address', old_value: (sub as any).address ?? null, new_value: body.address });
    subPatch.address = body.address;
  }

  if (Array.isArray(body.responses) && body.responses.length) {
    const { data: existing } = await supabaseAdmin.from('form_responses').select('*').eq('submission_id', id);
    const byField = new Map<string, any>((existing || []).map((r: any) => [String(r.field_id), r]));
    const fieldIds = body.responses.map((r) => String(r.field_id ?? r.question_id ?? '')).filter(Boolean);
    const labels = new Map<string, string>();
    const imageFieldIds = new Set<string>();
    const IMAGE_QTYPES = new Set(['photo', 'image', 'camera', 'signature', 'file', 'card_scan', 'planogram']);
    if (fieldIds.length) {
      const { data: qs } = await supabaseAdmin.from('builder_questions').select('id,label,qtype').in('id', fieldIds);
      for (const q of (qs || []) as Array<{ id: string; label: string | null; qtype?: string | null }>) {
        labels.set(String(q.id), q.label ?? '');
        if (q.qtype && IMAGE_QTYPES.has(String(q.qtype))) imageFieldIds.add(String(q.id));
      }
    }
    const display = (r: any): string | null => r == null ? null
      : (r.photo_url ?? r.value_text ?? (r.value_number != null ? String(r.value_number) : (r.value_bool != null ? String(r.value_bool) : null)));
    for (const r of body.responses) {
      const fieldId = String(r.field_id ?? r.question_id ?? '');
      if (!fieldId) continue;
      const isImg = imageFieldIds.has(fieldId);
      // Resilient to array / `photos` / `[{url}]` / image-field `value` shapes.
      const photoVal: string | null = normalizePhotoAnswer(r, isImg);
      const rescuedFromValue = isImg && photoVal != null && normalizePhotoAnswer(r, false) == null;
      const rawVal: unknown = rescuedFromValue ? null : (r.value ?? null);
      const textVal = typeof rawVal === 'string' ? rawVal : (rawVal == null ? null : JSON.stringify(rawVal));
      const row = {
        value_text: textVal,
        value_number: typeof rawVal === 'number' ? rawVal : null,
        value_bool: typeof rawVal === 'boolean' ? rawVal : null,
        photo_url: photoVal,
        gps: r.gps ?? null,
      };
      const prev = byField.get(fieldId);
      const oldDisplay = display(prev);
      const newDisplay = photoVal ?? textVal ?? (row.value_number != null ? String(row.value_number) : (row.value_bool != null ? String(row.value_bool) : null));
      if (oldDisplay === newDisplay) continue; // unchanged
      if (prev) {
        await supabaseAdmin.from('form_responses').update(row).eq('id', prev.id);
      } else {
        await supabaseAdmin.from('form_responses').insert({ submission_id: id, field_id: fieldId, field_key: fieldId, ...row });
      }
      history.push({ field: fieldId, field_label: labels.get(fieldId) ?? null, old_value: oldDisplay, new_value: newDisplay });
    }
  }

  const { error: upErr } = await supabaseAdmin.from('form_submissions').update(subPatch).eq('id', id);
  if (upErr) return badRequest(res, upErr.message);

  if (history.length) {
    await supabaseAdmin.from('form_submission_history').insert(
      history.map((h) => ({ ...h, submission_id: id, org_id: orgIdVal, client_id: clientIdVal, changed_by: user.id })),
    );
  }

  const { data: fresh } = await supabaseAdmin.from('form_submissions').select('*, builder_forms(title)').eq('id', id).single();
  const { data: resp } = await supabaseAdmin.from('form_responses').select('*, builder_questions(*)').eq('submission_id', id);
  return ok(res, { ...(fresh || sub), form_responses: resp || [], changed: history.length });
});

// Read the edit trail for a submission — admin or the submitting rep only.
export const getSubmissionHistory = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, []);
  const { id } = req.params;
  const { data: sub } = await supabaseAdmin.from('form_submissions').select('user_id, org_id').eq('id', id).single();
  if (!sub) return notFound(res, 'Submission not found');
  const isOwner = (sub as { user_id?: string }).user_id === user.id;
  if (!callerMayReadOrg(user, (sub as { org_id?: string | null }).org_id) && !isOwner) return notFound(res);
  if (!isTenantAdmin(user) && !isOwner) return res.status(403).json({ success: false, error: 'Forbidden', code: 'FORBIDDEN' });
  const { data } = await supabaseAdmin.from('form_submission_history')
    .select('*').eq('submission_id', id).order('changed_at', { ascending: false });
  return ok(res, data || []);
});

export const getAllSubmissions = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  if (isDemo(user)) {
    const today = new Date().toISOString().split('T')[0];
    const mock = getMockSubmissions(today);
    // Return all mock data in demo mode, ignoring date/user filters
    return sendSuccess(res, buildPaginatedResult(mock.data, mock.data.length, 1, 50));
  }
  const { page, limit, from, to } = getPagination(req.query.page as any, req.query.limit as any);
  const { client_id, date_from, date_to, search, user_id, template_id, activity_id, city_id, zone_id, include_responses } = req.query as any;
  const uId = (user_id as string)?.trim();
  const cId = (city_id as string)?.trim();
  const zId = (zone_id as string)?.trim();
  const tId = (template_id as string)?.trim();
  const aId = (activity_id as string)?.trim();

  // One org's rows per request on every project — the caller's own org, or the client they picked and may use.
  // Only the Tata platform operators keep the aggregated "All clients" view (scopeOrgId null). An admin, a
  // client-role user or a name containing "sagar" no longer does; a picked client that isn't theirs is a 404.
  // See lib/tenantScope.
  const scope = await resolveTenantScope(req, client_id);
  const { isGlobal, pickedClientId, scopeOrgId } = scope;

  const istDateFrom = parseAppDate(date_from as string);
  const istDateTo = date_to ? parseAppDate(date_to as string) : istDateFrom;
  
  const rangeFrom = getISTSearchRange(istDateFrom);
  const rangeTo = getISTSearchRange(istDateTo);
  const utcStart = rangeFrom.start;
  const utcEnd = rangeTo.end;

  // Supervisor-hierarchy scoping (opt-in per client): a team manager sees only
  // submissions from field reps in their supervisor subtree. null = no
  // restriction (every other tenant, the master, and data_scope='all').
  const scopeIds = await fieldForceScopeIds(req);

  logger.info(`[WorkActivities] Window: ${utcStart} to ${utcEnd} | isGlobal: ${isGlobal} | FilterUser: ${uId}`);

  logger.info(`[Forms] IST=${istDateFrom}-${istDateTo}, UTC Range=${utcStart} to ${utcEnd}`);

  // Ensure Inner Join is only used if a meaningful ID is present
  const isFilteringUserContext = !!(uId && uId.length > 10) || !!(cId && cId.length > 10) || !!(zId && zId.length > 10);
  const userJoin = isFilteringUserContext ? '!inner' : '!left';

  // The dashboard sends a city UUID as ?city_id=, but the users table stores the
  // city as a NAME in users.city — there is NO users.city_id column. Embedding or
  // filtering users.city_id made PostgREST 400 the whole query (42703), so Work
  // Activities showed nothing. Resolve the id to a name and filter users.city by
  // name, mirroring getLiveLocations.
  let cityName: string | null = null;
  if (cId) {
    const { data: cityRow } = await supabaseAdmin.from('cities').select('name').eq('id', cId).maybeSingle();
    cityName = (cityRow as { name?: string } | null)?.name ?? null;
  }

  let select1 = `
    *,
    builder_forms:template_id(title),
    activities:activity_id(name),
    users:user_id${userJoin}(name, employee_id, role, city, zone_id)
  `;
  if (include_responses === 'true') {
     select1 += `, form_responses(*, builder_questions(*))`;
  }
  let q1 = supabaseAdmin.from('form_submissions').select(select1, { count: 'exact' });
  // Everyone but a Tata platform operator in the "All clients" view is held to one org.
  if (scopeOrgId) q1 = q1.eq('org_id', scopeOrgId);
  // Client picker narrows to a specific sub-tenant, but still surfaces
  // rows with NULL client_id (org-level submissions that predate the
  // client_id stamping, or were submitted by org-level reps). Without
  // this, the picker-selected view appears empty even though data
  // exists — that was the symptom the user just reported.
  if (pickedClientId) q1 = q1.or(`client_id.is.null,client_id.eq.${pickedClientId}`);
  q1 = q1.gte('submitted_at', utcStart).lte('submitted_at', utcEnd);

  // --- ABSOLUTE FILTER ENFORCEMENT LAYER ---
  if (scopeIds) q1 = q1.in('user_id', scopeIds);
  if (uId) q1 = q1.eq('user_id', uId);
  // Filter by City/Zone through the joined 'users' alias (users.city is a name).
  if (cityName) q1 = q1.eq('users.city', cityName);
  if (zId) q1 = q1.eq('users.zone_id', zId);
  if (tId) q1 = q1.eq('template_id', tId);
  if (aId) q1 = q1.eq('activity_id', aId);
  
  if (search) {
      // sanitisePostgrestSearch strips PostgREST OR-filter syntax
      // (commas/parens/quotes) AND ilike wildcards so the user input
      // is treated as a literal substring and can't smuggle extra
      // predicates into the OR clause (e.g. `,user_id.eq.<other>`).
      const s = sanitisePostgrestSearch(search);
      if (s) q1 = q1.or(`outlet_name.ilike.%${s}%,store_name.ilike.%${s}%`);
  }

  const { data: fData, count: fCount, error: fErr } = await q1.order('submitted_at', { ascending: false }).range(from, to);

  // --- QUERY 2: Builder ---
  let select2 = `
    *,
    users:user_id${userJoin}(name, employee_id, city, zone_id),
    builder_forms:form_id(title)
  `;
  // Builder forms usually store responses in JSON, skip extra join unless needed
  let q2 = supabaseAdmin.from('builder_submissions').select(select2, { count: 'exact' });
  if (scopeOrgId) q2 = q2.eq('org_id', scopeOrgId);
  // builder_submissions doesn't carry a client_id column yet; org-level
  // builder rows are visible to every picker selection by default. If
  // and when a client_id column is added, mirror the q1 OR-filter here.
  q2 = q2.gte('submitted_at', utcStart).lte('submitted_at', utcEnd);

  // --- ABSOLUTE FILTER ENFORCEMENT LAYER (BUILDER) ---
  if (scopeIds) q2 = q2.in('user_id', scopeIds);
  if (uId) q2 = q2.eq('user_id', uId);
  if (cityName) q2 = q2.eq('users.city', cityName);
  if (zId) q2 = q2.eq('users.zone_id', zId);
  if (tId) q2 = q2.eq('form_id', tId);
  
  if (search) {
      const s = sanitisePostgrestSearch(search);
      if (s) q2 = q2.or(`outlet_name.ilike.%${s}%,users.name.ilike.%${s}%`);
  }

  const { data: bData, count: bCount, error: bErr } = await q2.order('submitted_at', { ascending: false }).range(from, to);

  // Every row exposes check_in_at / check_out_at / check_in_gps / check_out_gps / duration_minutes
  // (null when absent); old rows with both times but no stored duration get one computed.
  const normalizedF = ((fData as any[]) || []).map(f => withVisitFields({
      ...f, 
      type: 'traditional',
      outlet_name: f.outlet_name || f.store_name || 'Individual Submission',
      users: f.users || { name: 'FE' },
      activities: f.activities || { name: f.builder_forms?.title || 'Form' }
  }));

  const normalizedB = ((bData as any[]) || []).map(b => withVisitFields({
      ...b, 
      type: 'builder',
      outlet_name: b.outlet_name || 'Individual Submission',
      users: b.users || { name: 'FE' },
      activities: { name: b.builder_forms?.title || 'Form' }
  }));

  // Whole-table row counts are a cross-tenant disclosure: only the all-clients operator view gets them.
  const rawTotalF = isGlobal ? (await supabaseAdmin.from('form_submissions').select('*', { count: 'exact', head: true })).count : null;
  const rawTotalB = isGlobal ? (await supabaseAdmin.from('builder_submissions').select('*', { count: 'exact', head: true })).count : null;

  let merged = [...normalizedF, ...normalizedB].sort((a, b) => 
      new Date(b.submitted_at).getTime() - new Date(a.submitted_at).getTime()
  );

  // SAFE CONNECTIVITY FALLBACK: If strict filters yield 0 results for a Global Admin
  // with no specific Executive/City/Search selected, fetch the last 20 global rows.
  // This ensures the dashboard is never "dead" on first load.
  if (isGlobal && merged.length === 0 && !uId && !cId && !zId && !search) {
      const { data: panicF } = await supabaseAdmin.from('form_submissions').select('*, users:user_id(name), activities:activity_id(name)').order('submitted_at', { ascending: false }).limit(20);
      const { data: panicB } = await supabaseAdmin.from('builder_submissions').select('*, users:user_id(name), builder_forms:form_id(title)').order('submitted_at', { ascending: false }).limit(20);
      const pF = (panicF || []).map(f => withVisitFields({ ...f, type: 'traditional', activities: f.activities || { name: 'Log' } }));
      const pB = (panicB || []).map(b => withVisitFields({ ...b, type: 'builder', activities: { name: b.builder_forms?.title || 'Builder' } }));
      merged = [...pF, ...pB].sort((a, b) => new Date(b.submitted_at).getTime() - new Date(a.submitted_at).getTime());
  }
  
  const finalResult = merged.slice(0, limit);

  return sendSuccess(res, {
    ...buildPaginatedResult(finalResult, (fCount || 0) + (bCount || 0), page, limit),
    debug: { istDateFrom, utcStart, utcEnd, fCount, bCount, raw_total_f: rawTotalF, raw_total_b: rawTotalB }
  });
});
