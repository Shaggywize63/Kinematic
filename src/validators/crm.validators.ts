/**
 * Zod validators for CRM endpoints. Single file because schemas are small
 * and shared across multiple controllers.
 */
import { z } from 'zod';

const uuid = z.string().uuid();
const optionalUuid = uuid.nullish();
// Connected-B2B deal-line extras (dropped for every other client): the line's make and brand (null clears), the
// typed-in MAC funnel reference (required when the brand is MAC; checked in the service) and the order value.
const lineExtrasShape = {
  make_id: optionalUuid,
  brand_id: optionalUuid,
  funnel_ref: z.string().trim().max(60).nullish(),
  order_value: z.number().nonnegative().max(1_000_000_000_000).nullish(),
};

const isoDate = z.string().datetime({ offset: true }).or(z.string().date()).optional().nullable();

const contactMethod = z.enum(['email','phone','whatsapp','sms']).optional().nullable();

// --- Consent ledger (DPDP §6/§7/§9) ---
const consentSubjectType = z.enum(['lead','contact','employee']);
const consentMethod = z.enum(['in_app','web_form','verbal','imported','api']);

export const consentRecordSchema = z.object({
  subject_type: consentSubjectType,
  subject_id: uuid.nullish(),
  purpose: z.string().min(1).max(64),
  consented: z.boolean().optional(),
  method: consentMethod,
  source: z.string().max(200).nullish(),
  notice_version: z.string().max(50).nullish(),
  notes: z.string().max(1000).nullish(),
});

// Inline consent block accepted on lead/contact CREATE (popped before insert,
// written to the crm_consents ledger against the new row). DPDP §5/§6.
export const consentInlineSchema = z.object({
  consented: z.boolean(),
  method: consentMethod.optional(),
  notice_version: z.string().max(50).nullish(),
  source: z.string().max(200).nullish(),
});

// Nominee register (DPDP §14).
export const nomineeRecordSchema = z.object({
  subject_type: consentSubjectType,
  subject_id: uuid,
  nominee_name: z.string().min(1).max(200),
  nominee_relationship: z.string().max(120).nullish(),
  nominee_contact: z.string().max(200).nullish(),
  notes: z.string().max(1000).nullish(),
});

export const consentWithdrawSchema = z.object({
  id: uuid.optional(),
  subject_type: consentSubjectType.optional(),
  subject_id: uuid.nullish(),
  purpose: z.string().min(1).max(64).optional(),
}).refine(
  (val) => Boolean(val.id) || Boolean(val.subject_type && val.subject_id && val.purpose),
  { message: 'Provide id, or subject_type + subject_id + purpose' },
);
const gender = z.enum(['male','female','other','prefer_not_to_say']).optional().nullable();
const loyaltyTier = z.enum(['bronze','silver','gold','platinum','vip']).optional().nullable();

// Lead status is no longer a fixed enum: a client may define its own ordered
// status set in crm_settings.config.lead_statuses. The schema only enforces a
// safe lowercase slug here; the real per-client whitelist (and the built-in
// fallback set for tenants that never configured custom statuses) is enforced
// server-side in leads.service via assertValidLeadStatus(). See
// src/services/crm/leadStatuses.ts.
const leadStatusValue = z.string().trim().min(1).max(64)
  .regex(/^[a-z][a-z0-9_]{0,63}$/, 'Invalid lead status');

// HubSpot-style funnel position. Orthogonal to `status` — a lead can be
// `status='working' lifecycle_stage='mql'` (in active outreach + marketing-
// qualified) or `status='qualified' lifecycle_stage='sql'` (in active
// outreach + sales-qualified). Service auto-bumps to 'customer' on convert.
const lifecycleStage = z.enum([
  'subscriber',  // joined newsletter / form fill, not yet a lead
  'lead',        // default — captured but unqualified
  'mql',         // marketing-qualified (engaged with content, fits ICP)
  'sql',         // sales-qualified (sales has accepted, is actively working)
  'customer',    // converted — auto-set by convertLead()
  'evangelist',  // repeat buyer / NPS promoter
]);

// Campaign-attribution fields. Standard Google Analytics UTM params + the
// two adjacent context fields (referrer_url, landing_page) every modern
// lead-source-ROI report wants. Optional everywhere — only filled when the
// inbound vector (web form, ad click, email link) carries them.
const utmFields = {
  utm_source:   z.string().max(200).optional().nullable(),
  utm_medium:   z.string().max(200).optional().nullable(),
  utm_campaign: z.string().max(200).optional().nullable(),
  utm_term:     z.string().max(200).optional().nullable(),
  utm_content:  z.string().max(200).optional().nullable(),
  referrer_url: z.string().max(2048).optional().nullable(),
  landing_page: z.string().max(2048).optional().nullable(),
};

// B2C fields shared by leads + contacts
const b2cBase = {
  is_b2c: z.boolean().optional(),
  date_of_birth: z.string().date().optional().nullable(),
  gender,
  address_line1: z.string().max(200).optional().nullable(),
  address_line2: z.string().max(200).optional().nullable(),
  // City is normally REQUIRED — the CRM enforces per-user city scope
  // (req.user.assigned_city_names) on every read, and a lead with no
  // city slips past that filter and becomes visible to every user in
  // the org. We need a real value on disk for every lead.
  //
  // BUT: tenants that hide the city field on Settings → Custom Fields
  // (e.g. Tata Tiscon's Champion / ASO flow where the city is
  // implicit from the rep's assigned city) can't surface the input
  // in the form. So the schema only requires city to be a non-empty
  // string IF the caller supplies one. The lead-create service then
  // auto-stamps city from the user's `assigned_city_names[0]` when
  // the payload omits it, before the row hits the DB. That way the
  // "never null city" invariant is preserved without forcing every
  // form to render the input.
  city: z.string().min(1, { message: 'City is required' }).max(120).optional(),
  state: z.string().max(120).optional().nullable(),
  postal_code: z.string().max(20).optional().nullable(),
  country: z.string().max(80).optional().nullable(),
  preferred_contact_method: contactMethod,
  marketing_consent: z.boolean().optional(),
  whatsapp_consent: z.boolean().optional(),
  interests: z.array(z.string()).optional(),
  // Secondary phone numbers — the primary stays in `phone` (lead) / `mobile`
  // (contact). Stored as a text[] so the UI can manage them as chips.
  alternate_mobiles: z.array(z.string().min(3).max(40)).optional(),
};

// One person met at a B2B lead's company, with what they asked for. The field
// apps can log several of these on a single lead (the primary contact plus other
// stakeholders), each resolved to a crm_contacts row linked to the account + lead.
// Every part is optional so a half-filled row is tolerated; the service skips a
// row that carries no identity at all.
export const leadContactSchema = z.object({
  // When the rep linked this person to an existing CRM contact via the form's
  // typeahead, its id is sent so findOrCreateContact resolves to that exact
  // record (it already honours `id` ahead of email/phone matching). Absent for
  // a freshly typed person, which is then de-duped by email/phone or created.
  id: optionalUuid,
  first_name: z.string().max(120).optional().nullable(),
  last_name: z.string().max(120).optional().nullable(),
  email: z.string().email().optional().nullable(),
  phone: z.string().max(40).optional().nullable(),
  mobile: z.string().max(40).optional().nullable(),
  title: z.string().max(120).optional().nullable(),
  requirement: z.string().max(4000).optional().nullable(),
  // Optional builder form connected to this person's requirement, so the ask
  // stays linked to the form that captures it. Validated against the org's own
  // forms server-side; ignored when absent (every non-B2B flow).
  form_id: optionalUuid,
});

// One make/product/qty row under a requirement (Spark & Ray). Make & product come
// from the tenant's own crm_makes / crm_products lists (by id), with a text snapshot
// so the line still reads after a make/product is renamed. All parts optional so a
// half-filled row (e.g. make chosen, product pending) still saves.
export const leadProductLineSchema = z.object({
  id: optionalUuid,
  make_id: optionalUuid,
  make_name: z.string().max(200).optional().nullable(),
  product_id: optionalUuid,
  product_name: z.string().max(200).optional().nullable(),
  qty: z.coerce.number().nonnegative().optional().nullable(),
  unit: z.string().max(40).optional().nullable(),
  line_value: z.coerce.number().nonnegative().optional().nullable(),
});

// One customer contact linked to a lead (GM / DGM / procurement …): an existing contact id,
// optionally flagged primary (the nodal point) with a free-text role. Connected-B2B only.
export const leadContactLinkSchema = z.object({
  contact_id: z.string().uuid(),
  is_primary: z.coerce.boolean().optional(),
  role: z.string().max(120).optional().nullable(),
  position: z.coerce.number().int().min(0).max(1000).optional(),
});

// Lead type: a specific need (requirement) or a talk with no work yet (discussion). Optional + nullable; an empty
// string (a form that posts "" for "not chosen") reads as null. `ref_no` is deliberately NOT here: the lead number
// is server-assigned and read-only, and zod drops the unknown key from any body that sends it.
const leadTypeValue = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
  z.enum(['requirement', 'discussion']).nullable().optional(),
);

const leadCreateBase = z.object({
  client_id: optionalUuid,
  // B2B: an explicit account to link to (when the rep picked an existing company).
  // When absent, the service resolves/creates the account from `company` by name.
  account_id: optionalUuid,
  // Extra people met at the company, each with their own requirement. Resolved to
  // crm_contacts (de-duped) and linked to the lead's account. B2B capture only;
  // absent for every other flow, so nothing changes for them.
  contacts: z.array(leadContactSchema).max(50).optional(),
  // ── B2B structured capture (Spark & Ray). All optional; resolved server-side by
  // visitBridge.applyLeadStructure and ignored for every non-B2B flow. ────────────
  //   requirement/department/site_id are real crm_leads columns (persist directly);
  //   group*/location*/plant/product_lines are capture inputs popped before the insert.
  requirement:    z.string().max(4000).optional().nullable(),   // the lead's own requirement (one lead = one requirement)
  department:     z.string().max(160).optional().nullable(),    // the contact's department, denormalised onto the lead
  site_id:        optionalUuid,                                  // the plant/unit, when an existing one is picked
  group_id:       optionalUuid,                                  // parent-group account, when picked
  group:          z.string().max(200).optional().nullable(),    // group name to map/create (NINL → Tata Steel Limited)
  location_id:    optionalUuid,                                  // location/site (the plant's parent), when picked
  location:       z.string().max(200).optional().nullable(),    // location name to create
  location_city:  z.string().max(120).optional().nullable(),
  location_state: z.string().max(120).optional().nullable(),
  plant:          z.string().max(200).optional().nullable(),    // plant/unit name to create under the location
  product_lines:  z.array(leadProductLineSchema).max(50).optional(),
  lead_contacts:  z.array(leadContactLinkSchema).max(50).optional(),   // customer people on the lead; one primary (nodal)
  // Name: a lead needs *a* name, but not specifically both parts. Many
  // tenants (e.g. SRS retail construction customers) capture a single
  // given name, and an admin can hide the Last Name field entirely via
  // field overrides — in which case the mobile form never sends it. So
  // both parts are individually optional here and the "at least one
  // name" rule is enforced by the .refine() on leadCreateSchema below.
  // (Forcing last_name at the schema level 400'd every single-name SRS
  // submission with "last_name: Required".) Empty strings are tolerated
  // (min length dropped) so a form that posts "" for the hidden part
  // still validates; the service coerces blanks to null.
  first_name: z.string().max(120).optional().nullable(),
  last_name: z.string().max(120).optional().nullable(),
  email: z.string().email().optional().nullable(),
  // Indian mobile — exactly 10 digits. Tightened from the prior
  // free-form max(40) because reps were pasting in country codes /
  // spaces and the resulting strings didn't roll up cleanly into
  // city / source / dedup reports. Optional / nullable preserved so
  // PATCHes that don't touch phone still work; an explicit empty
  // string is coerced to null upstream in the service.
  phone: z.string().regex(/^\d{10}$/, 'Mobile number must be 10 digits').optional().nullable(),
  company: z.string().max(200).optional().nullable(),
  title: z.string().max(120).optional().nullable(),
  source_id: optionalUuid,
  status: leadStatusValue.optional(),
  // Funnel position. Defaults to 'lead' server-side via the DB column default
  // so the client doesn't have to set it explicitly on most inbound paths.
  lifecycle_stage: lifecycleStage.optional(),
  owner_id: optionalUuid,
  industry: z.string().max(120).optional().nullable(),
  lead_type: leadTypeValue,
  notes: z.string().optional().nullable(),
  tags: z.array(z.string()).optional(),
  // When the rep should next touch this lead. Universal follow-up tracking —
  // distinct from the BMW-only next_follow_up_date custom field (see
  // leadFollowUp.service.ts) which this does not replace, only generalizes
  // for every other tenant.
  next_follow_up_at: isoDate,
  custom_fields: z.record(z.unknown()).optional(),
  // Optional profile photo URL — typically a Supabase storage path
  // produced by /upload/photo. Set to null to clear an existing photo.
  photo_url: z.string().url().max(2048).optional().nullable(),
  // Geo coordinates — captured on add via device GPS / manual entry, or
  // backfilled via the bulk coordinate upload. Rendered on the dashboard
  // map. Optional + nullable so non-geo creation paths are unaffected.
  latitude:  z.coerce.number().min(-90).max(90).optional().nullable(),
  longitude: z.coerce.number().min(-180).max(180).optional().nullable(),
  // Tata Tiscon affordance: tick a "Also log as Site Visit" checkbox in
  // the create form to atomically spawn a `crm_activities` row of type
  // 'site_visit' tied to the new lead in one round-trip. The backend
  // pops this key before persisting (it isn't a column) and only honours
  // it for clients that have the matching activity type configured.
  _auto_log_site_visit: z.boolean().optional(),
  // DPDP §5/§6 — consent captured at collection for the lead's primary PII.
  // Popped before the insert (not a crm_leads column) and written to the
  // crm_consents ledger against the new lead id. `consented:false` records an
  // explicit refusal. notice_version pins which notice text the principal saw.
  _consent: consentInlineSchema.optional(),
  // Accepted but ignored — the activity subject is now derived from the
  // existing first_visit_date custom field on the lead, so we no longer
  // need a separate flag. Kept in the schema only so older clients still
  // mid-rollout don't 400 on it.
  _site_visit_first: z.boolean().optional(),
  ...utmFields,
  ...b2cBase,
});

// A lead must carry at least one name part — but which part is up to the
// tenant. This replaces the old hard-required last_name so single-name
// entries (and tenants that hide the Last Name field) create cleanly,
// while still rejecting an entirely nameless lead. Base object is kept
// separate because .refine() returns a ZodEffects, which doesn't expose
// .partial() for leadUpdateSchema below.
// A visit scheduled from the lead form ("Schedule Visit"): the server creates the
// planned activity in the same request as the lead, so it also works for a lead
// created offline on a phone. Create-only on purpose — it is not part of
// leadCreateBase, so leadUpdateSchema (a partial of the base) never accepts it.
export const scheduleVisitSchema = z.object({
  due_at: z.string().min(10).max(40).refine((s) => !Number.isNaN(Date.parse(s)), 'due_at must be a valid date and time'),
  subject: z.string().trim().max(200).optional().nullable(),
  type: z.string().trim().min(1).max(50).optional(),
});

export const leadCreateSchema = leadCreateBase.extend({
  schedule_visit: scheduleVisitSchema.optional().nullable(),
}).refine(
  (l) => Boolean((l.first_name ?? '').trim() || (l.last_name ?? '').trim()),
  { message: 'A lead name is required', path: ['last_name'] },
);

export const leadUpdateSchema = leadCreateBase.partial().extend({
  status: leadStatusValue.optional(),
  // Reason captured when a rep moves a lead into 'unqualified' or 'lost'.
  // Service auto-stamps disqualified_at on the first transition (so the
  // schema accepts it from clients but typical callers omit it).
  lost_reason: z.string().max(500).optional().nullable(),
  disqualified_at: isoDate,
  // City is `.optional()` (non-null) on CREATE, but existing rows can legitimately
  // have a null city — e.g. Kinematic inside-sales leads created without GPS/city.
  // On PATCH the edit form echoes the stored value back, so a null-city lead would
  // otherwise fail with "city: Expected string, received null" and become
  // uneditable. Accept null here so those rows can be saved; forms that require
  // city still send a real string, and the create path is unchanged.
  city: z.string().min(1, { message: 'City is required' }).max(120).optional().nullable(),
});

// POST /leads/ref-numbers/backfill — number the leads that have no lead number yet (admin, connected-B2B clients).
export const leadRefBackfillSchema = z.object({
  dry_run: z.boolean().optional(),
  limit: z.coerce.number().int().min(1).max(2000).optional(),
});

export const leadConvertSchema = z.object({
  create_deal: z.boolean().default(true),
  deal_name: z.string().max(200).optional(),
  deal_amount: z.number().nonnegative().optional(),
  // Weight-based sizing — passed instead of (or alongside) deal_amount. The
  // service derives amount = volume_kg × (product.price / product.weight_kg).
  deal_volume_kg: z.number().nonnegative().optional(),
  deal_product_id: optionalUuid,
  // Multi-product deal — overrides the single-product fields above when
  // present. Each line item carries pieces (preferred input), kg, and a
  // computed subtotal. Backend sums subtotals into deal.amount, sums
  // kg into custom_fields.volume_kg, and persists the array verbatim
  // into deal.custom_fields.line_items so the deal detail page can
  // render the breakdown later.
  deal_line_items: z.array(z.object({
    product_id: z.string().uuid(),
    pieces: z.number().nonnegative().optional(),
    volume_kg: z.number().nonnegative().optional(),
    subtotal: z.number().nonnegative().optional(),
  })).max(50).optional(),
  // Full "Products of Interest" basket captured in the Convert dialog. Kaiyo
  // moves this off the lead form onto conversion, so the basket arrives here
  // instead of on lead.custom_fields. Same shape as custom_fields.product_lines;
  // the service overlays it onto the lead's custom_fields so the existing
  // amount / volume / deal-mirror logic sources from it, and it lands on the
  // created deal's custom_fields.product_lines.
  deal_product_lines: z.array(z.object({
    product_id: optionalUuid,
    quantity: z.number().nonnegative().optional(),
    measuring_unit: z.string().max(20).optional(),
    estimated_amount: z.number().nonnegative().optional(),
  })).max(50).optional(),
  pipeline_id: optionalUuid,
  stage_id: optionalUuid,
});

// Optional free-text reason supplied when a rep re-opens a previously
// disqualified or converted lead. Kept short (≤500) so it fits in the
// crm_lead_history.new_value jsonb without bloating the audit table.
export const leadReopenSchema = z.object({
  reason: z.string().max(500).optional(),
});

// Marketing / ad-hoc field visit (GPS Start → End tied to a lead). Start
// takes either an existing lead_id OR a `lead` object (validated separately
// against leadCreateSchema at the route) to create a new lead on the spot.
const latitude = z.coerce.number().min(-90).max(90).optional().nullable();
const longitude = z.coerce.number().min(-180).max(180).optional().nullable();
export const marketingVisitStartSchema = z.object({
  lead_id: optionalUuid,
  lead: z.record(z.unknown()).optional(),
  latitude,
  longitude,
  purpose: z.string().max(64).optional().nullable(),
}).refine((d) => Boolean(d.lead_id) || Boolean(d.lead), {
  message: 'Provide lead_id or lead', path: ['lead_id'],
});
export const marketingVisitEndSchema = z.object({
  latitude,
  longitude,
  outcome: z.string().max(500).optional().nullable(),
  notes: z.string().max(2000).optional().nullable(),
  // Reuse the config-driven status slug; the per-client whitelist is enforced
  // in leads.service.updateLead.
  next_status: leadStatusValue.optional(),
  next_followup_at: isoDate,
});

// Bulk lat/long backfill for existing leads. Each row matches one lead by
// id (preferred), then email, then phone. Used by the dashboard "upload
// coordinates" tool to geotag old leads in one shot.
export const leadBulkCoordinatesSchema = z.object({
  rows: z.array(
    z.object({
      id: optionalUuid,
      email: z.string().email().optional().nullable(),
      phone: z.string().max(40).optional().nullable(),
      latitude:  z.coerce.number().min(-90).max(90),
      longitude: z.coerce.number().min(-180).max(180),
    }).refine((r) => Boolean(r.id || r.email || r.phone), {
      message: 'Each row needs an id, email, or phone to match a lead',
    }),
  ).min(1).max(10000),
});

export const contactSchema = z.object({
  account_id: optionalUuid,
  first_name: z.string().max(120).optional().nullable(),
  last_name: z.string().max(120).optional().nullable(),
  email: z.string().email().optional().nullable(),
  phone: z.string().max(40).optional().nullable(),
  mobile: z.string().max(40).optional().nullable(),
  title: z.string().max(120).optional().nullable(),
  department: z.string().max(120).optional().nullable(),
  // Free-text requirement captured on a B2B (Spark & Ray) contact. A real
  // crm_contacts column — without it here the dashboard's inline edit on the
  // lead's "Contacts & requirements" card would be silently dropped by the
  // PATCH /crm/contacts/:id validator (Zod strips unknown keys).
  requirement: z.string().max(4000).optional().nullable(),
  linkedin_url: z.string().url().optional().nullable(),
  owner_id: optionalUuid,
  do_not_contact: z.boolean().optional(),
  email_opt_out: z.boolean().optional(),
  tags: z.array(z.string()).optional(),
  custom_fields: z.record(z.unknown()).optional(),
  ...b2cBase,
  // Customer fields (B2C only)
  loyalty_tier: loyaltyTier,
  customer_since: isoDate,
  lifetime_value: z.number().nonnegative().optional(),
  total_orders: z.number().int().nonnegative().optional(),
  last_purchase_at: isoDate,
  referral_source: z.string().max(120).optional().nullable(),
  // DPDP §5/§6 — consent captured at collection (popped before insert, recorded
  // in crm_consents against the new contact).
  _consent: consentInlineSchema.optional(),
  // Existing contacts can have no city (it is optional and often hidden), and the edit form echoes the stored value
  // back, so null must be accepted on update; an actual city still may not be blank.
  city: z.string().min(1, { message: 'City is required' }).max(120).optional().nullable(),
});

export const accountSchema = z.object({
  name: z.string().min(1).max(200),
  domain: z.string().max(200).optional().nullable(),
  industry: z.string().max(120).optional().nullable(),
  size: z.string().max(40).optional().nullable(),
  annual_revenue: z.number().nonnegative().optional().nullable(),
  phone: z.string().max(40).optional().nullable(),
  website: z.string().url().optional().nullable(),
  billing_address: z.record(z.unknown()).optional().nullable(),
  shipping_address: z.record(z.unknown()).optional().nullable(),
  // The account's own location. These are real crm_accounts columns; without them here the apps' Address / City /
  // Country (and now State) were silently dropped on save.
  email: z.string().max(200).optional().nullable(),
  address_line1: z.string().max(300).optional().nullable(),
  address_line2: z.string().max(300).optional().nullable(),
  city: z.string().max(120).optional().nullable(),
  state: z.string().max(120).optional().nullable(),
  postal_code: z.string().max(20).optional().nullable(),
  country: z.string().max(80).optional().nullable(),
  // Buyer GSTIN for Tally sync (CRM won deals -> Sales Voucher): its state-code prefix
  // decides CGST+SGST vs IGST. Blank clears it instead of failing the format check.
  gstin: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
    z.string().trim().toUpperCase().regex(/^[0-9A-Z]{15}$/, 'GSTIN must be 15 characters').optional().nullable(),
  ),
  // Account geofence — latitude/longitude captured from the New Account form's
  // Google place pick. Real crm_accounts columns (added by migration_account_geo.sql);
  // without them here zod strips the pair and the geofence is silently lost on save.
  // Coerced + range-checked to match the lead lat/lng above and siteSchema's below.
  latitude:  z.coerce.number().min(-90).max(90).optional().nullable(),
  longitude: z.coerce.number().min(-180).max(180).optional().nullable(),
  owner_id: optionalUuid,
  territory_id: optionalUuid,
  parent_account_id: optionalUuid,
  // Connected-B2B (Spark & Ray): marks an account that only GROUPS its children — "NTPC Limited"
  // over its eleven plant accounts — rather than trading itself. `parent_account_id` was already
  // here, so the child end of that link saved; without `is_group` zod silently stripped the parent
  // end, and "Make this a parent account" from the account page would have written nothing.
  is_group: z.boolean().optional(),
  tags: z.array(z.string()).optional(),
  custom_fields: z.record(z.unknown()).optional(),
  // Connected-B2B (Spark & Ray): the account's outcome — required when an account is created there, and it
  // cannot be blanked afterwards. Dropped for every other client.
  outcome: z.string().trim().max(500).optional().nullable(),
});

// Merge duplicate accounts into one: every reference moves to `keep_id`, the others are soft-deleted.
// `dry_run` only counts what would move and writes nothing.
export const accountMergeSchema = z.object({
  keep_id: uuid,
  merge_ids: z.array(uuid).min(1, 'Pick at least one account to merge').max(20, 'You can merge at most 20 accounts at once'),
  dry_run: z.boolean().optional(),
}).superRefine((val, ctx) => {
  if (val.merge_ids.some((i) => i.toLowerCase() === val.keep_id.toLowerCase())) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['merge_ids'], message: 'keep_id cannot also be in merge_ids' });
  }
  if (new Set(val.merge_ids.map((i) => i.toLowerCase())).size !== val.merge_ids.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['merge_ids'], message: 'merge_ids must not contain duplicates' });
  }
});

// Plant / site under a customer account (multi-site customers).
export const siteSchema = z.object({
  account_id: uuid,
  name: z.string().min(1).max(200),
  code: z.string().max(80).optional().nullable(),
  site_type: z.string().max(80).optional().nullable(),
  address_line1: z.string().max(300).optional().nullable(),
  address_line2: z.string().max(300).optional().nullable(),
  city: z.string().max(120).optional().nullable(),
  district: z.string().max(120).optional().nullable(),
  state: z.string().max(120).optional().nullable(),
  postal_code: z.string().max(20).optional().nullable(),
  country: z.string().max(80).optional().nullable(),
  latitude: z.number().optional().nullable(),
  longitude: z.number().optional().nullable(),
  phone: z.string().max(40).optional().nullable(),
  notes: z.string().max(2000).optional().nullable(),
  is_active: z.boolean().optional(),
  tags: z.array(z.string()).optional(),
  custom_fields: z.record(z.unknown()).optional(),
});
export const siteUpdateSchema = siteSchema.partial();

// A plant visit that groups many product forms + many contacts met.
export const visitSchema = z.object({
  account_id: optionalUuid,
  site_id: optionalUuid,
  visit_date: isoDate,
  started_at: isoDate,
  ended_at: isoDate,
  check_in_gps: z.string().max(80).optional().nullable(),
  check_out_gps: z.string().max(80).optional().nullable(),
  latitude: z.number().optional().nullable(),
  longitude: z.number().optional().nullable(),
  purpose: z.string().max(500).optional().nullable(),
  notes: z.string().max(2000).optional().nullable(),
  status: z.enum(['open', 'completed', 'cancelled']).optional(),
  activity_id: optionalUuid,
  custom_fields: z.record(z.unknown()).optional(),
});
export const visitUpdateSchema = visitSchema.partial();

// Visit intake — one call resolves customer + plant + people met and opens a
// visit. Powers the merged lead/activity capture flow on mobile.
const intakeContactSchema = z.object({
  id: optionalUuid,
  first_name: z.string().max(120).optional().nullable(),
  last_name: z.string().max(120).optional().nullable(),
  email: z.string().email().optional().nullable(),
  phone: z.string().max(40).optional().nullable(),
  mobile: z.string().max(40).optional().nullable(),
  title: z.string().max(120).optional().nullable(),
  department: z.string().max(120).optional().nullable(),
});
export const visitIntakeSchema = z.object({
  visit_id: optionalUuid,
  account: z.object({
    id: optionalUuid,
    name: z.string().max(200).optional().nullable(),
    domain: z.string().max(200).optional().nullable(),
    industry: z.string().max(120).optional().nullable(),
    phone: z.string().max(40).optional().nullable(),
    website: z.string().url().optional().nullable(),
  }),
  site: z.object({
    id: optionalUuid,
    name: z.string().max(200).optional().nullable(),
    code: z.string().max(80).optional().nullable(),
    site_type: z.string().max(80).optional().nullable(),
    address_line1: z.string().max(300).optional().nullable(),
    address_line2: z.string().max(300).optional().nullable(),
    city: z.string().max(120).optional().nullable(),
    district: z.string().max(120).optional().nullable(),
    state: z.string().max(120).optional().nullable(),
    postal_code: z.string().max(20).optional().nullable(),
    country: z.string().max(80).optional().nullable(),
    latitude: z.number().optional().nullable(),
    longitude: z.number().optional().nullable(),
  }).optional().nullable(),
  contacts: z.array(intakeContactSchema).optional(),
  purpose: z.string().max(500).optional().nullable(),
  latitude: z.number().optional().nullable(),
  longitude: z.number().optional().nullable(),
  check_in_gps: z.string().max(80).optional().nullable(),
});

export const dealSchema = z.object({
  client_id: optionalUuid,
  name: z.string().min(1).max(200),
  // pipeline_id + stage_id are optional at the API boundary because
  // deals.service.ts:resolveDefaultPipeline() auto-picks the org's
  // default pipeline (and its first stage) when the caller hasn't
  // chosen. Previously these were required uuid and Zod rejected the
  // request before the auto-resolve had a chance to run — every
  // "create deal" with blank pipeline ended in a 400. Make them
  // optional so the service-level fallback can do its job.
  pipeline_id: optionalUuid,
  stage_id: optionalUuid,
  account_id: optionalUuid,
  site_id: optionalUuid,
  product_id: optionalUuid,
  primary_contact_id: optionalUuid,
  lead_id: optionalUuid,
  amount: z.number().nonnegative().default(0),
  currency: z.string().length(3).default('INR'),
  expected_close_date: isoDate,
  probability: z.number().min(0).max(99).optional().nullable(),
  owner_id: optionalUuid,
  source_id: optionalUuid,
  next_step: z.string().max(500).optional().nullable(),
  tags: z.array(z.string()).optional(),
  custom_fields: z.record(z.unknown()).optional(),
  // Connected-B2B (Spark & Ray): a quotation number and the products quoted, each with a quantity and
  // price. The deal's amount becomes the total of the lines. Dropped for every other client.
  quotation_no: z.string().trim().max(60).optional().nullable(),
  // Connected-B2B: "Convert to deal" — convert the source lead (creating / reusing its customer account) and create
  // this deal in the same request. Needs lead_id; ignored for every other client.
  convert_lead: z.boolean().optional(),
  items: z.array(z.object({
    product_id: optionalUuid,
    name: z.string().trim().min(1).max(200),
    quantity: z.number().positive().max(1_000_000_000).default(1),
    unit_price: z.number().nonnegative().max(1_000_000_000_000),
    // Make / brand / MAC funnel reference / order value per line (connected-B2B only).
    ...lineExtrasShape,
  })).max(50).optional(),
  // Connected-B2B deal sections: pricing (after the quotation), product trial and the people on the deal.
  // Dropped for every other client. See services/crm/dealSections.service.ts.
  pricing_quoted: z.number().nonnegative().max(1_000_000_000_000).optional().nullable(),
  pricing_discount_pct: z.number().min(0).max(100).optional().nullable(),
  pricing_final: z.number().nonnegative().max(1_000_000_000_000).optional().nullable(),
  pricing_valid_till: isoDate,
  trial_required: z.boolean().optional().nullable(),
  trial_start: isoDate,
  trial_end: isoDate,
  trial_result: z.enum(['pending', 'successful', 'failed']).optional().nullable(),
  trial_notes: z.string().trim().max(2000).optional().nullable(),
  // Sample-dispatch logistics for the trial: the airway bill / docket number, free-text shipment
  // details (carrier, what was sent, how), and the value of the sample shipped (INR).
  trial_awb: z.string().trim().max(120).optional().nullable(),
  trial_shipment: z.string().trim().max(500).optional().nullable(),
  trial_value: z.number().nonnegative().max(1_000_000_000_000).optional().nullable(),
  technical_approval_by: optionalUuid,
  prepared_by: optionalUuid,
  checked_by: optionalUuid,
  supervisor_id: optionalUuid,
});

export const dealUpdateSchema = dealSchema.partial();

// A dated update on an account, optionally from a named contact person (connected-B2B).
export const accountUpdateSchema = z.object({
  body: z.string().trim().min(1).max(4000),
  contact_id: optionalUuid,
});

// The bytes are already uploaded via POST /api/v1/upload/material before this call — this schema
// only carries the metadata + object reference it returned. `bucket` is NOT accepted here: the route
// always stamps the known materials bucket itself, so a caller can't point a document row at an
// arbitrary bucket. `path` is the object path from that upload response (org_id/user_id/uuid.ext),
// re-validated at read time by GET /api/v1/media/sign the same way every other upload type already is.
export const accountDocumentSchema = z.object({
  name: z.string().trim().min(1).max(200),
  file_name: z.string().trim().min(1).max(255),
  content_type: z.string().trim().max(120).optional().nullable(),
  size_bytes: z.number().int().nonnegative().optional().nullable(),
  path: z.string().trim().min(1).max(500),
});

export const moveStageSchema = z.object({ stage_id: uuid });
export const winSchema = z.object({
  actual_close_date: isoDate,
  amount: z.number().nonnegative().optional(),
  // Partial close: when the won amount is less than the deal's amount,
  // spawn an open "(Balance)" deal for the remainder (same lead/pipeline).
  create_balance_deal: z.boolean().optional(),
});
export const loseSchema = z.object({ actual_close_date: isoDate, lost_reason: z.string().max(500).optional() });

// Activity inner shape — kept separate from the refined wrapper so
// `.partial()` (used by the PATCH route) still works. ZodEffects from
// `.refine()` doesn't expose `.partial()`, so route handlers reach for
// `activitySchemaBase.partial()` on update.
export const activitySchemaBase = z.object({
  // Accept any short slug — built-ins (call/meeting/email/note/task/sms/whatsapp)
  // are still defaults, but clients can add custom types via Settings →
  // Activity Types. Shape enforced so the DB stays clean.
  type: z.string().min(1).max(40).regex(/^[a-z0-9][a-z0-9_-]*$/i, 'lowercase letters, digits, _, - only'),
  subject: z.string().max(200).optional().nullable(),
  body: z.string().optional().nullable(),
  description: z.string().optional().nullable(),
  // Free-text result of the activity (e.g. Connected, No answer, Interested),
  // set from the CRM activity editor. Backed by crm_activities.outcome.
  outcome: z.string().max(500).optional().nullable(),
  direction: z.enum(['inbound','outbound']).optional().nullable(),
  status: z.enum(['open','planned','in_progress','completed','done','cancelled']).default('completed'),
  priority: z.enum(['low','normal','medium','high','urgent']).optional().nullable(),
  due_at: isoDate,
  completed_at: isoDate,
  duration_seconds: z.number().int().nonnegative().optional().nullable(),
  lead_id: optionalUuid,
  contact_id: optionalUuid,
  account_id: optionalUuid,
  deal_id: optionalUuid,
  owner_id: optionalUuid,
  assigned_to: optionalUuid,
  metadata: z.record(z.unknown()).optional(),
  // Single image attached to the activity (e.g. site-visit photo). Front-end
  // uploads via the existing /api/v1/upload pipeline and posts the URL here.
  image_url: z.string().url().max(2048).optional().nullable(),
  // Admin-defined custom fields, keyed by `field_key` from
  // crm_custom_field_defs (entity_type='activity'). Same shape as lead /
  // deal / contact / account custom_fields. Persists into the jsonb column.
  custom_fields: z.record(z.unknown()).optional(),
  // Connected-B2B (Spark & Ray) extras — honoured for those clients only, dropped for everyone else
  // (see services/crm/activityExtras.service.ts):
  //  - several field executives on one activity (first = primary assignee, stays in assigned_to)
  //  - "product interested" (catalogue product ids)
  //  - the filled form this activity relates to, by its serial (e.g. SRPR2627-12); '' / null clears it
  assignee_ids: z.array(uuid).max(20).optional(),
  product_ids: z.array(uuid).max(20).optional().nullable(),
  form_serial: z.string().trim().max(40).optional().nullable(),
});

// Create-side schema enforces a linked entity. Activities without a
// parent record (no lead / contact / account / deal) are orphans —
// they never surface in any timeline view and can leak past the
// per-user city-scope filter (city lives on the lead/contact, not the
// activity). Block at the validator.
//
// NOTE: the POST /crm/activities route now parses with
// `activitySchemaBase` and enforces this rule itself, additionally
// accepting a non-empty lookup-typed activity custom field (a Dealer /
// People Directory link) as a valid anchor — steel-dealer reps log
// visits against a directory entry with no lead attached. This refined
// schema remains for callers that require a hard entity link (e.g. the
// activity CSV import).
export const activitySchema = activitySchemaBase.refine(
  (a) => Boolean(a.lead_id || a.contact_id || a.account_id || a.deal_id),
  {
    message: 'Activity must be linked to a lead, contact, account, or deal',
    path: ['lead_id'],
  },
);

export const taskSchema = z.object({
  subject: z.string().min(1).max(200),
  body: z.string().optional().nullable(),
  description: z.string().optional().nullable(),
  status: z.enum(['open','in_progress','done','cancelled']).default('open'),
  priority: z.enum(['low','normal','medium','high','urgent']).optional().nullable(),
  due_at: isoDate,
  completed_at: isoDate,
  lead_id: optionalUuid,
  contact_id: optionalUuid,
  account_id: optionalUuid,
  deal_id: optionalUuid,
  owner_id: optionalUuid,
  assigned_to: optionalUuid,
});

export const noteSchema = z.object({
  entity_type: z.enum(['lead','contact','account','deal','activity']),
  entity_id: uuid,
  body: z.string().min(1),
  pinned: z.boolean().optional(),
});

export const pipelineSchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().optional().nullable(),
  is_default: z.boolean().optional(),
  is_active: z.boolean().optional(),
});

export const stageSchema = z.object({
  pipeline_id: uuid,
  name: z.string().min(1).max(120),
  position: z.number().int().nonnegative(),
  // Capped at 99 — calling a deal "100% likely" is misleading and we want
  // the funnel chart's drop-off math to never divide by certainty.
  probability: z.number().min(0).max(99).default(50),
  stage_type: z.enum(['open','won','lost']).default('open'),
  color: z.string().optional(),
});

export const reorderStagesSchema = z.object({
  pipeline_id: uuid,
  stages: z.array(z.object({ id: uuid, position: z.number().int().nonnegative() })),
});

export const leadSourceSchema = z.object({
  name: z.string().min(1).max(120),
  type: z.enum(['csv','manual','web_form','email','api','referral','event','social','ads']).default('manual'),
  is_active: z.boolean().optional(),
  cost_per_lead: z.number().nonnegative().optional(),
});

export const assignmentRuleSchema = z.object({
  name: z.string().min(1).max(120),
  priority: z.number().int().min(1).max(1000).default(100),
  is_active: z.boolean().optional(),
  criteria: z.record(z.unknown()).default({}),
  assign_to_user_id: optionalUuid,
  assign_to_team_id: optionalUuid,
  round_robin_pool: z.array(uuid).optional().nullable(),
  pipeline_id: optionalUuid,
  // 'round_robin' (default) rotates round_robin_pool in turn; 'ai' ranks the
  // same pool by historical conversion fit for the incoming lead and picks
  // the top candidate (see leadRouting.service.ts).
  assign_mode: z.enum(['round_robin', 'ai']).optional(),
});

// ── After-Sales Feedback module (telecaller Phase 1) ──────────────────────
// One after-sales customer record as entered by an admin (manual) or parsed
// from a CSV/XLSX row. Name + phone are the only meaningful required fields
// (enforced in the service so import rows report a clean per-row error rather
// than a 400 on the whole batch). Everything else is optional context that
// rides on the lead's custom_fields.
export const afterSalesRecordSchema = z.object({
  name: z.string().max(200).optional().nullable(),
  first_name: z.string().max(120).optional().nullable(),
  last_name: z.string().max(120).optional().nullable(),
  phone: z.string().max(40).optional().nullable(),
  email: z.string().max(200).optional().nullable(),
  city: z.string().max(120).optional().nullable(),
  state: z.string().max(120).optional().nullable(),
  product: z.string().max(200).optional().nullable(),
  purchase_date: z.string().max(40).optional().nullable(),
  invoice_no: z.string().max(80).optional().nullable(),
  purchase_amount: z.union([z.number(), z.string()]).optional().nullable(),
  product_satisfaction: z.string().max(80).optional().nullable(),
  staff_behaviour: z.string().max(80).optional().nullable(),
  billing_experience: z.string().max(80).optional().nullable(),
  after_sales_service: z.string().max(80).optional().nullable(),
  customer_rating: z.string().max(40).optional().nullable(),
  complaint: z.string().max(2000).optional().nullable(),
  complaint_priority: z.string().max(40).optional().nullable(),
  resolution_required: z.union([z.boolean(), z.string()]).optional().nullable(),
  next_purchase_interest: z.string().max(80).optional().nullable(),
  referral_potential: z.string().max(80).optional().nullable(),
  notes: z.string().max(2000).optional().nullable(),
});

// Admin config: which telecaller(s) after-sales records auto-assign to.
// A single telecaller_id covers the current ("one telecaller") setup; the
// optional pool future-proofs round-robin across several. Either may be null
// to leave records unassigned until configured.
export const afterSalesConfigSchema = z.object({
  telecaller_id: optionalUuid,
  round_robin_pool: z.array(uuid).optional().nullable(),
});

// Marketing hand-off: assign a lead to a telecaller, optionally tagging its
// calling category (Gold Scheme / Gold Order / After-Sales / App & DigiGold).
export const assignTelecallerSchema = z.object({
  telecaller_id: uuid,
  campaign: z.string().max(60).optional().nullable(),
  // Optional capture-time follow-up date (YYYY-MM-DD) — walk-in flow.
  follow_up_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
});

export const territorySchema = z.object({
  name: z.string().min(1).max(120),
  criteria: z.record(z.unknown()).default({}),
  manager_id: optionalUuid,
});

export const emailTemplateSchema = z.object({
  name: z.string().min(1).max(120),
  subject: z.string().min(1).max(300),
  body_html: z.string().min(1),
  body_text: z.string().optional().nullable(),
  variables: z.array(z.string()).optional().nullable(),
  category: z.string().max(80).default('general').nullable(),
  is_active: z.boolean().optional(),
});

export const sendEmailSchema = z.object({
  to: z.string().email(),
  cc: z.array(z.string().email()).optional(),
  bcc: z.array(z.string().email()).optional(),
  subject: z.string().min(1).max(300),
  body_html: z.string().min(1),
  body_text: z.string().optional(),
  template_id: optionalUuid,
  lead_id: optionalUuid,
  contact_id: optionalUuid,
  deal_id: optionalUuid,
});

// Triggers fired by the event-driven engine in automations.service.ts.
// Time-based triggers (e.g. 'lead_stuck_7_days') will be added when the
// cron worker lands.
const automationTriggerType = z.enum([
  'lead_created',
  'lead_status_changed',
  'lead_lifecycle_stage_changed',
  'lead_owner_changed',
  'lead_disqualified',
  'lead_converted',
  'deal_created',
  'deal_stage_changed',
  'deal_won',
  'deal_lost',
  'activity_created',
  'activity_completed',
  // Time-based (fired by the scheduled processor). `trigger_config.days`
  // carries the idle/stall/overdue threshold.
  'lead_idle',
  'deal_stalled',
  'task_overdue',
]);

const automationActionType = z.enum([
  'create_task',
  'create_activity',
  'update_lead',
  'update_deal',
  'send_notification',
  'send_email',
  'send_whatsapp',
  'assign_owner',
  'convert_lead',
]);

const automationCondition = z.object({
  // Dotted path into the trigger's context data, e.g. 'lead.score' or
  // 'after.status'. See automations.service.ts AutomationContext.
  field: z.string().min(1),
  op: z.enum(['=','==','!=','>','>=','<','<=','in','contains','exists']),
  value: z.unknown(),
});

export const automationSchema = z.object({
  name: z.string().min(1).max(200),
  client_id: optionalUuid,
  trigger_type: automationTriggerType,
  // Conditions live inside trigger_config to keep the DB schema flat
  // (one action per row, no separate conditions table). The engine
  // reads trigger_config.conditions; everything else under trigger_config
  // is passed through for forward-compat (e.g. future time-based windows).
  trigger_config: z.object({
    conditions: z.array(automationCondition).default([]),
  }).passthrough().default({ conditions: [] }),
  action_type: automationActionType,
  action_config: z.record(z.unknown()).default({}),
  is_active: z.boolean().optional(),
});

// ── Phase 2: ordered automation flows (crm_flows / crm_flow_steps) ──
// A flow shares one trigger + conditions across an ordered set of steps.
export const flowSchema = z.object({
  name: z.string().min(1).max(200),
  client_id: optionalUuid,
  trigger_type: automationTriggerType,
  trigger_config: z.object({
    conditions: z.array(automationCondition).default([]),
  }).passthrough().default({ conditions: [] }),
  is_active: z.boolean().optional(),
});

// One step in a flow. `kind='action'` runs an action; delay/branch/stop are
// accepted now (final table shape) though the engine executes only action/stop
// in this pass.
export const flowStepSchema = z.object({
  flow_id: z.string().uuid(),
  kind: z.enum(['action', 'delay', 'branch', 'stop']).default('action'),
  position: z.number().int().min(0).default(0),
  action_type: automationActionType.optional().nullable(),
  action_config: z.record(z.unknown()).default({}),
  delay: z.record(z.unknown()).optional().nullable(),   // {amount, unit}
  branch: z.record(z.unknown()).optional().nullable(),  // {conditions:[...]}
  next_step_id: optionalUuid,
  branch_true_step_id: optionalUuid,
  branch_false_step_id: optionalUuid,
});

// entity_type is a built-in CRM entity OR a custom object's key (crm_custom_objects.key).
// A custom object's fields live in crm_custom_field_defs with entity_type = <object.key>
// (see customObjects.service.ts), so the field-def validator must accept those keys too.
// The /custom-fields route verifies that a non-built-in key names a real custom object for
// the tenant, so this stays a permissive identifier check (same shape as a custom object key).
export const CUSTOM_FIELD_BUILTIN_ENTITIES = ['lead', 'contact', 'account', 'deal', 'activity', 'product'] as const;
export const customFieldEntityType = z.string().trim().min(1).max(50)
  .regex(/^[a-z][a-z0-9_]*$/, 'entity_type must be a built-in entity (lead, contact, account, deal, activity, product) or a custom object key');

export const customFieldSchema = z.object({
  entity_type: customFieldEntityType,
  field_key: z.string().min(1).max(80).regex(/^[a-z][a-z0-9_]*$/),
  label: z.string().min(1).max(120),
  // Full set of supported field types. Beyond the originals we now also
  // include `lookup` — a Salesforce-style "linked record" field that
  // points at another table (lead/contact/account/deal/people_directory)
  // and stores the picked row's UUID in custom_fields. Configured via
  // the `target_table` + `lookup_filter` columns; the picker UI is
  // wired in the dashboard's custom-field editor.
  field_type: z.enum([
    'text', 'longtext', 'number', 'currency', 'boolean',
    'date', 'datetime',
    'select', 'multiselect', 'radio',
    'url', 'email', 'phone',
    'image', 'file',
    'lookup',
    // Read-only computed field — value is derived from a `formula`
    // expression that references other custom fields via {field_key}.
    // Supports + - * / parentheses + the small function set
    // IF / MIN / MAX / ROUND. Stored as the expression string in
    // `formula`; the computed value is stamped into `custom_fields`
    // server-side on every read of the parent row.
    'formula',
    // Google Places-backed address capture. Stores a structured object
    // ({ address_line1, city, state, postal_code, latitude, longitude })
    // in custom_fields — same shape GoogleAddressAutocomplete already
    // returns for the built-in lead address. Early-rollout: gated to the
    // master admin on the picker UI (dashboard custom-fields page); the
    // backend accepts it for any org since the gate is a UI convenience.
    'address',
  ]),
  options: z.array(z.string()).optional().nullable(),
  required: z.boolean().optional(),
  // Hides the field from create / edit forms without deleting stored
  // values. Admin toggles it under CRM Settings → Custom Fields.
  // Backend column added by migration_custom_field_hidden.sql.
  hidden: z.boolean().optional(),
  // Which lead segment the field belongs to. 'both' (default) shows it on
  // every form; 'b2c' shows it only on the B2C branch (e.g. a farmer lead),
  // 'b2b' only on the B2B branch (e.g. a distributor/retailer). Lets one
  // client run distinct field sets for its two customer types without
  // per-client code. Only meaningful for entity_type='lead' (the only form
  // with a B2C/B2B split); ignored for contact/account/deal/activity.
  // Backend column added by migration_custom_field_applies_to.sql.
  applies_to: z.enum(['both', 'b2c', 'b2b']).optional().nullable(),
  position: z.number().int().optional(),
  // Org roles that should see this field. Empty/null = all roles (universal).
  // Lets clients give each hierarchy role its own set of custom fields.
  org_role_ids: z.array(z.string().uuid()).optional().nullable(),
  // Lookup-only — which table the picker should search and the optional
  // filter that narrows the rows. Any public table that carries an `org_id`
  // column is a valid target; `list_lookup_tables()` is the source of truth
  // for what the dashboard offers. We just enforce a snake_case identifier
  // shape here so admins can't smuggle SQL / dotted names through the
  // validator. The /lookup/search endpoint is what actually scopes the
  // resulting query to the caller's org + client.
  target_table: z.string()
    .regex(/^[a-z_][a-z0-9_]*$/, 'target_table must be a lowercase snake_case table name')
    .max(63)
    .optional().nullable(),
  // Simple condition list — every clause is ANDed. `field` is a column
  // on the target table; `op` is one of {eq, ne, contains, gte, lte};
  // `value` is the raw value to match. Salesforce-style OR groups and
  // per-type operator universes are intentionally out of scope for v1.
  lookup_filter: z.array(z.object({
    field: z.string().min(1).max(80),
    op: z.enum(['eq', 'ne', 'contains', 'gte', 'lte']),
    value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
  })).optional().nullable(),
  // Formula expression for field_type='formula'. Sanity-capped to keep
  // pathological inputs from running away in the evaluator.
  formula: z.string().min(1).max(500).optional().nullable(),
});

// Bulk-reorder payload for drag-and-drop on the custom-fields page.
// Frontend sends [{ id, position }] for the new order; backend updates
// each row's position in a single batch. Position is just an int —
// gaps are fine, only relative order matters.
export const customFieldReorderSchema = z.object({
  items: z.array(z.object({
    id: uuid,
    position: z.number().int().min(0),
  })).min(1).max(200),
});

export const importPreviewSchema = z.object({
  job_id: uuid,
  mapping: z.record(z.string()),
});
// `default_owner_id` is the admin's "assign every imported lead to this one
// team member" choice. Only honoured when the caller may choose owners (the
// route drops it otherwise) and when it names a real user in the org.
export const importCommitSchema = z.object({ job_id: uuid, default_owner_id: uuid.optional() });

// Frontend posts `{ thread, goal, tone, lead_id?, deal_id? }`; backend service
// reads `{ incoming_message, intent }`. Accept both names via preprocess so
// callers don't 400 when they use the older field names.
export const draftReplySchema = z.preprocess((raw) => {
  if (raw && typeof raw === 'object') {
    const r = raw as Record<string, unknown>;
    if (r.intent === undefined && typeof r.goal === 'string') r.intent = r.goal;
    if (r.incoming_message === undefined && typeof r.thread === 'string') r.incoming_message = r.thread;
  }
  return raw;
}, z.object({
  lead_id: optionalUuid,
  deal_id: optionalUuid,
  contact_id: optionalUuid,
  incoming_message: z.string().optional(),
  intent: z.string().min(1),
  tone: z.enum(['friendly','formal','concise']).default('friendly'),
  template_hint: z.string().optional(),
}));

// Purpose-built email TEMPLATE generation (KINI AI Generate in the template
// section). Unlike draftReply this is not lead/deal-centric — just a goal +
// tone + optional audience/language.
export const draftEmailTemplateSchema = z.object({
  goal: z.string().min(1),
  tone: z.enum(['friendly','formal','concise']).default('friendly'),
  audience: z.string().optional(),
  language: z.string().max(8).optional(),
});

export const summarizeSchema = z.object({});

// Settings — including new business_type for B2B/B2C
// Per-client lead-form behaviour kept in crm_settings.config.lead_form. Everything is
// optional, and a tenant without it behaves exactly as before.
//   segment_labels  what to call the two lead types in the UI ("Dealer" / "Farmers"
//                   instead of "B2B" / "B2C"); the stored values stay b2b / b2c
//   address_on_b2b  B2B leads capture an address + map pin too (they only keep a
//                   company and a contact otherwise)
//   schedule_visit  which lead types get a "Schedule Visit" date + time on the form
//   owner_assignment  'admin_only' = only an admin may choose or change a lead's owner (the server enforces
//                   it, see services/crm/ownerAssignment.ts); absent or null = no extra rule
const segmentLabel = z.string().trim().min(1).max(40);
export const leadFormConfigSchema = z.object({
  segment_labels: z.object({ b2b: segmentLabel.optional(), b2c: segmentLabel.optional() }).strict().optional(),
  address_on_b2b: z.boolean().optional(),
  schedule_visit: z.object({ segments: z.array(z.enum(['b2b', 'b2c'])).max(2) }).strict().optional(),
  owner_assignment: z.literal('admin_only').nullish(),
}).strict();

// Rupee targets kept in crm_settings.config.targets. Opt-in per client: absent or `types: []` = the
// feature is off and the targets surface behaves exactly as before. A blank label is refused (it would
// render as an empty tab); leave `label` out for the default ("Sales target" / "Collection target").
const targetTypeLabel = z.string().trim().min(1).max(40);
export const targetsConfigSchema = z.object({
  types: z.array(z.object({
    key: z.enum(['sales', 'collection']),
    label: targetTypeLabel.optional(),
  }).strict()).max(2).refine((t) => new Set(t.map((x) => x.key)).size === t.length, { message: 'Each target type can be listed once' }).optional(),
}).strict();

// ---------- Sales / Collection rupee targets ----------
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD').refine(
  (d) => { const t = Date.parse(`${d}T00:00:00Z`); return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === d; },
  'Not a real calendar date',
);
const targetKind = z.enum(['sales', 'collection']);

// POST /crm/targets/entries. The amount is rounded to 2 decimals (paise); the date window (not in the
// future, not older than 31 days) and the lead's existence are checked server-side against IST "today".
export const targetEntryCreateSchema = z.object({
  kind: targetKind,
  amount: z.number().finite().gt(0, 'amount must be above 0').max(1_000_000_000, 'amount is too large')
    .transform((a) => Math.round(a * 100) / 100)
    .refine((a) => a > 0, 'amount must be at least 0.01'),
  lead_id: uuid.nullish(),
  note: z.string().trim().max(500).nullish(),
  entry_date: ymd.nullish(),
});

// GET /crm/targets/entries (empty query values are dropped by the route before this runs).
export const targetEntriesQuerySchema = z.object({
  kind: targetKind.optional(),
  from: ymd.optional(),
  to: ymd.optional(),
  user_id: uuid.optional(),
  all: z.enum(['1', 'true', '0', 'false']).optional(),
});

// crm_settings.config.deal_sections — which deal sections a connected-B2B client shows, how they are labelled and
// in what order. Every key is optional; an absent section is shown with its default label.
export const dealSectionsConfigSchema = z.object({
  quotation: z.object({ enabled: z.boolean().optional(), label: z.string().max(60).optional(), position: z.number().int().optional() }).optional(),
  pricing: z.object({ enabled: z.boolean().optional(), label: z.string().max(60).optional(), position: z.number().int().optional() }).optional(),
  product_trial: z.object({ enabled: z.boolean().optional(), label: z.string().max(60).optional(), position: z.number().int().optional() }).optional(),
  approvals: z.object({ enabled: z.boolean().optional(), label: z.string().max(60).optional(), position: z.number().int().optional() }).optional(),
});

// crm_settings.config.activity_reminders — the upcoming-activity reminders (days before the due date) and the
// people who get every one of them, on top of whoever the activity is assigned to.
export const activityRemindersConfigSchema = z.object({
  enabled: z.boolean().optional(),
  offsets_days: z.array(z.number().int().min(1).max(60)).min(1).max(6).optional(),
  user_ids: z.array(z.string().uuid()).max(50).optional(),
});

/**
 * Spark & Ray industry management (Settings -> Industries): the list of industries, each with a colour and its
 * sub-industries. Stored whole in crm_settings.config.industries (config keys are shallow-merged, so the client sends
 * the full list). A missing / empty list means "use the built-in seven industries and their default colours".
 */
export const industriesConfigSchema = z.array(z.object({
  name: z.string().trim().min(1).max(60),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'color must be a #RRGGBB hex value'),
  sub_industries: z.array(z.string().trim().min(1).max(60)).max(60).optional().default([]),
})).max(60).superRefine((list, ctx) => {
  const seen = new Set<string>();
  list.forEach((it, i) => {
    const k = it.name.toLowerCase();
    if (seen.has(k)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i, 'name'], message: `Duplicate industry "${it.name}"` });
    seen.add(k);
    const subs = new Set<string>();
    it.sub_industries.forEach((sub, j) => {
      const sk = sub.toLowerCase();
      if (subs.has(sk)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i, 'sub_industries', j], message: `Duplicate sub-industry "${sub}"` });
      subs.add(sk);
    });
  });
});

export const settingsUpdateSchema = z.object({
  config: z.record(z.unknown()).optional().superRefine((c, ctx) => {
    if (!c) return;
    // Both blocks are optional, and null clears them.
    for (const [key, schema] of [['lead_form', leadFormConfigSchema], ['targets', targetsConfigSchema], ['deal_sections', dealSectionsConfigSchema], ['activity_reminders', activityRemindersConfigSchema], ['industries', industriesConfigSchema]] as const) {
      if (c[key] === undefined || c[key] === null) continue;
      const r = schema.safeParse(c[key]);
      if (!r.success) {
        for (const issue of r.error.issues) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key, ...issue.path], message: issue.message });
        }
      }
    }
  }),
  business_type: z.enum(['b2b','b2c','both']).optional(),
});

// States & cities management
export const stateSchema = z.object({
  name: z.string().min(1).max(120),
  code: z.string().max(10).optional().nullable(),
  country: z.string().max(80).default('India'),
  is_active: z.boolean().optional(),
});

export const citySchema = z.object({
  state_id: uuid,
  name: z.string().min(1).max(120),
  district: z.string().max(120).optional().nullable(),
  is_active: z.boolean().optional(),
});

// ---------- Phase 2: Products + WhatsApp ----------

export const productCategorySchema = z.object({
  name: z.string().min(1).max(160),
  parent_category_id: optionalUuid,
  description: z.string().optional().nullable(),
  color: z.string().max(20).optional().nullable(),
  sort_order: z.number().int().optional(),
});

// A manufacturer ("Make") or a product brand. They are separate lists: a brand is NOT a make.
export const makeBrandSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000).optional().nullable(),
  is_active: z.boolean().optional(),
  sort_order: z.number().int().optional(),
});

export const productSchema = z.object({
  category_id: optionalUuid,
  // The product reference (its key identifier, e.g. 13280). Unique per org + client, case-insensitive,
  // among non-deleted products; the route hook (services/crm/makesBrands.service) enforces that.
  sku: z.string().trim().min(1).max(120),
  // Free-text manufacturer ("Make"), typed on the product (Spark & Ray). Null clears.
  make: z.string().trim().max(120).optional().nullable(),
  // Legacy link to one make and one brand from the master lists. Null clears. Existence is checked by the
  // route hook. `make` (above) is the current field; make_id is kept so existing products keep resolving.
  make_id: optionalUuid,
  brand_id: optionalUuid,
  name: z.string().min(1).max(200),
  description: z.string().optional().nullable(),
  unit: z.string().max(40).optional(),
  price: z.number().nonnegative().default(0),
  // Per-unit weight in kilograms. Lets the UI derive price-per-kg / per-tonne
  // for weight-based goods (TMT bars, cement, sand) without forcing every
  // product into the same pricing basis.
  weight_kg: z.number().nonnegative().optional().nullable(),
  currency: z.string().length(3).default('INR'),
  tax_rate_pct: z.number().min(0).max(100).default(0),
  hsn_code: z.string().max(40).optional().nullable(),
  image_url: z.string().url().optional().nullable(),
  is_active: z.boolean().optional(),
  tags: z.array(z.string()).optional(),
  custom_fields: z.record(z.unknown()).optional(),
});

export const lineItemSchema = z.object({
  ...lineExtrasShape,
  product_id: optionalUuid,
  name: z.string().min(1).max(200).optional(),
  description: z.string().optional().nullable(),
  sku: z.string().max(120).optional().nullable(),
  unit: z.string().max(40).optional().nullable(),
  quantity: z.number().positive().default(1),
  unit_price: z.number().nonnegative().optional(),
  discount_pct: z.number().min(0).max(100).optional(),
  tax_pct: z.number().min(0).max(100).optional(),
  position: z.number().int().nonnegative().optional(),
  custom_fields: z.record(z.unknown()).optional(),
});

// A file the rep picked via the Google Picker — the Picker itself already
// scoped access to just this file (drive.file), so there's nothing secret
// here beyond the ids Google's own UI already showed the user.
export const driveAttachmentSchema = z.object({
  entity_type: z.enum(['lead', 'contact', 'deal', 'account']),
  entity_id: uuid,
  drive_file_id: z.string().min(1).max(200),
  name: z.string().min(1).max(500),
  mime_type: z.string().max(200).optional().nullable(),
  icon_url: z.string().url().max(2048).optional().nullable(),
  web_view_link: z.string().url().max(2048),
  thumbnail_link: z.string().url().max(2048).optional().nullable(),
});

export const whatsappTemplateSchema = z.object({
  meta_template_name: z.string().min(1).max(120),
  category: z.enum(['utility','marketing','authentication']).default('utility'),
  language: z.string().min(2).max(10).default('en'),
  status: z.enum(['pending','approved','rejected']).default('pending'),
  header_text: z.string().max(300).optional().nullable(),
  body_text: z.string().min(1).max(2000),
  footer_text: z.string().max(300).optional().nullable(),
  // Frontend sends `null` to clear these fields — accept that explicitly.
  // Was rejecting saves because z.array(...).optional() doesn't allow null,
  // and the dashboard's TemplateEditModal sends `variables: form.variables || null`.
  variables: z.array(z.string()).optional().nullable(),
  provider_template_id: z.string().max(160).optional().nullable(),
  // Optional media header — image / video / document URL fetched by WhatsApp.
  header_media_type: z.enum(['image','video','document']).optional().nullable(),
  header_media_url:  z.string().url().max(2048).optional().nullable(),
  // Per-language overrides: { hi: { body_text, header_text?, footer_text? }, bn: {...}, ... }
  translations: z.record(z.object({
    body_text:   z.string().max(2000).optional(),
    header_text: z.string().max(300).optional(),
    footer_text: z.string().max(300).optional(),
  })).optional().nullable(),
});

export const sendWhatsappSchema = z.object({
  to: z.string().min(5).max(40),
  body_text: z.string().max(2000).optional(),
  template_id: optionalUuid,
  template_variables: z.record(z.string()).optional(),
  media_url: z.string().url().optional(),
  media_type: z.enum(['image','document','audio','video','sticker']).optional(),
  lead_id: optionalUuid,
  contact_id: optionalUuid,
  deal_id: optionalUuid,
}).refine((b) => Boolean(b.body_text || b.template_id || b.media_url), {
  message: 'One of body_text, template_id, or media_url is required',
  path: ['body_text'],
});

// WhatsApp Business connection config (Phase 0). Secrets (access_token,
// bsp_api_key) are plaintext on the wire and encrypted at rest; omit them on a
// plain edit to keep the stored value.
export const whatsappConnectionSchema = z.object({
  connection_type: z.enum(['cloud_api', 'bsp']),
  bsp_name: z.string().max(60).optional().nullable(),
  phone_number_id: z.string().max(120).optional().nullable(),
  waba_id: z.string().max(120).optional().nullable(),
  from_phone: z.string().max(30).optional().nullable(),
  display_name: z.string().max(120).optional().nullable(),
  bsp_base_url: z.string().url().max(300).optional().nullable(),
  access_token: z.string().max(4000).optional().nullable(),
  bsp_api_key: z.string().max(4000).optional().nullable(),
  opt_in_purposes: z.array(z.string().max(40)).max(10).optional(),
  is_active: z.boolean().optional(),
});

// ── WhatsApp Broadcast (campaigns) — Phase 1 ──────────────────────────────
// Audience filter — an explicit lead_ids selection OR a set of lead attribute
// filters. Everything is optional; an empty filter matches the whole (scoped)
// lead book.
export const broadcastAudienceSchema = z.object({
  lead_ids: z.array(uuid).max(50000).optional(),
  statuses: z.array(z.string().max(60)).max(50).optional(),
  cities: z.array(z.string().max(120)).max(200).optional(),
  states: z.array(z.string().max(120)).max(100).optional(),
  countries: z.array(z.string().max(120)).max(100).optional(),
  industries: z.array(z.string().max(120)).max(100).optional(),
  tags: z.array(z.string().max(60)).max(100).optional(),
  min_score: z.number().int().optional().nullable(),
  search: z.string().max(200).optional().nullable(),
});

// Positional template variable ({{1}},{{2}}…) → a lead field or a literal.
const broadcastVarSource = z.object({
  type: z.enum(['field', 'literal']),
  key: z.string().max(60).optional(),
  value: z.string().max(1000).optional(),
});
export const broadcastVariableMapSchema = z.record(broadcastVarSource);

export const broadcastCreateSchema = z.object({
  name: z.string().min(1).max(160),
  template_id: uuid,
  audience: broadcastAudienceSchema.default({}),
  variable_map: broadcastVariableMapSchema.optional(),
  throttle_per_min: z.number().int().min(1).max(600).optional(),
  scheduled_at: z.string().datetime({ offset: true }).optional().nullable(),
});

export const broadcastPreviewSchema = z.object({
  audience: broadcastAudienceSchema.default({}),
  variable_map: broadcastVariableMapSchema.optional(),
  template_id: optionalUuid,   // when present, the preview also returns a cost estimate
});

// Saved segment (reusable audience).
export const broadcastSegmentSchema = z.object({
  name: z.string().min(1).max(120),
  audience: broadcastAudienceSchema.default({}),
});

// Suppression list add (bulk phone numbers).
export const broadcastSuppressionSchema = z.object({
  phones: z.array(z.string().max(40)).min(1).max(5000),
  reason: z.string().max(120).optional().nullable(),
});

// Test send.
export const broadcastTestSchema = z.object({
  phones: z.array(z.string().min(5).max(40)).min(1).max(5),
});

// Compliance + cost settings (frequency cap / quiet hours / opt-out / rates).
export const broadcastSettingsSchema = z.object({
  frequency_cap_max: z.number().int().min(1).max(100).optional().nullable(),
  frequency_cap_window_days: z.number().int().min(1).max(365).optional(),
  quiet_hours_start: z.number().int().min(0).max(23).optional().nullable(),
  quiet_hours_end: z.number().int().min(0).max(23).optional().nullable(),
  quiet_hours_tz: z.string().max(60).optional(),
  opt_out_keywords: z.array(z.string().max(40)).max(50).optional().nullable(),
  cost_rates: z.record(z.record(z.number())).optional().nullable(),
  reply_creates_task: z.boolean().optional(),
});

// ── Email Campaigns (bulk email) ─────────────────────────────────────────────
// Lead audience for a bulk email send. Empty = every lead in scope with an email.
export const emailCampaignAudienceSchema = z.object({
  lead_ids: z.array(uuid).max(50000).optional(),
  marketing_consent: z.boolean().optional(),
  status: z.array(z.string().max(60)).max(50).optional(),
  source_ids: z.array(uuid).max(200).optional(),
  city: z.array(z.string().max(120)).max(200).optional(),
  state: z.array(z.string().max(120)).max(100).optional(),
  tags: z.array(z.string().max(60)).max(100).optional(),
  is_b2c: z.boolean().optional(),
});

export const emailCampaignPreviewSchema = z.object({
  audience: emailCampaignAudienceSchema.default({}),
  template_id: optionalUuid,
  subject: z.string().max(300).optional(),
  body_html: z.string().max(500000).optional(),
});

export const emailCampaignCreateSchema = z.object({
  name: z.string().min(1).max(160),
  template_id: optionalUuid,
  subject: z.string().max(300).optional(),
  body_html: z.string().max(500000).optional(),
  body_text: z.string().max(500000).optional(),
  from_email: z.string().email().max(200).optional(),
  audience: emailCampaignAudienceSchema.default({}),
  throttle_per_min: z.number().int().min(1).max(500).optional(),
});

// People Directory — per-client address book of dealers / influencers /
// referrers that aren't pipelined leads. At least one of first_name,
// last_name, mobile or email must be present so we don't accept an
// entirely empty row (the bulk-import flow skips blanks too). Base object
// is exported separately so PATCH handlers can use `.partial()` on it
// (`refine()` returns ZodEffects, which doesn't expose .partial()).
export const peopleDirectoryBase = z.object({
  first_name: z.string().max(120).optional().nullable(),
  last_name:  z.string().max(120).optional().nullable(),
  mobile:     z.string().max(40).optional().nullable(),
  email:      z.string().email().max(200).optional().nullable(),
  address:    z.string().max(1000).optional().nullable(),
  // Free-text categorisation managed by the admin via the
  // people_directory_types table — common values are Dealer / Engineer /
  // Architect, but the type list is per-tenant so we accept any string
  // the admin has seeded (no enum lock-in here).
  type:       z.string().max(80).optional().nullable(),
  city:       z.string().max(120).optional().nullable(),
  // Tenant-supplied identifier (employee id, dealer code, etc.). Free-form
  // text; tenants like Tata Tiscon need it on every person to roll up
  // their reports. Indexed per (org, client, code) for lookup speed.
  code:       z.string().max(80).optional().nullable(),
});
export const peopleDirectorySchema = peopleDirectoryBase.refine(
  (p) => Boolean(p.first_name?.trim() || p.last_name?.trim() || p.mobile?.trim() || p.email?.trim()),
  { message: 'At least one of first name, last name, mobile or email is required', path: ['first_name'] },
);

// Bulk-import payload: an array of mapped rows the operator confirmed on
// the dashboard mapping screen, plus a flag deciding what to do with
// duplicates (by mobile or email). Server returns counts so the FE can
// display "added X, updated Y, skipped Z".
export const peopleDirectoryBulkImportSchema = z.object({
  rows: z.array(z.object({
    first_name: z.string().max(120).optional().nullable(),
    last_name:  z.string().max(120).optional().nullable(),
    mobile:     z.string().max(40).optional().nullable(),
    email:      z.string().max(200).optional().nullable(),
    address:    z.string().max(1000).optional().nullable(),
    type:       z.string().max(80).optional().nullable(),
    city:       z.string().max(120).optional().nullable(),
    // CSV import sends this as the user-facing "id" column; the
    // mapper renames it to `code` before POSTing here.
    code:       z.string().max(80).optional().nullable(),
  })).min(1).max(5000),
  on_duplicate: z.enum(['skip', 'update']).default('skip'),
});

// Type catalogue managed per (org, client). The admin-facing UI lets
// users add / rename / deactivate / reorder entries. We don't constrain
// the name beyond non-empty + length so localised labels (e.g. Hindi
// transliterations) work without backend changes.
export const peopleDirectoryTypeSchema = z.object({
  name: z.string().min(1).max(80),
  is_active: z.boolean().optional(),
  position: z.number().int().min(0).optional(),
});

// Activity-subject preset — admin-managed dropdown options on the
// activity compose screen. Same shape as the people-directory type
// schema (name + is_active + position) so the settings UI stays
// uniform across catalogue editors.
export const activitySubjectSchema = z.object({
  name: z.string().min(1).max(120),
  is_active: z.boolean().optional(),
  position: z.number().int().min(0).optional(),
});

// Block (taluka) catalogue — admin-managed list of administrative
// blocks beneath a district. Drives the block lookup picker on the
// lead form. District is required on create so the lookup-search can
// filter by it; state is optional (Jharkhand for the seed list, but
// other tenants might span multiple states).
export const blockSchema = z.object({
  district: z.string().min(1).max(120),
  name: z.string().min(1).max(120),
  state: z.string().max(120).optional().nullable(),
  is_active: z.boolean().optional(),
  position: z.number().int().min(0).optional(),
});

// Scheduled report digest — recurring email of an analytics report.
// report_key is validated against the server-side catalog in the service.
// day_of_week / day_of_month are only meaningful for weekly / monthly
// respectively; computeNextRun ignores the irrelevant one.
export const reportScheduleSchema = z.object({
  name: z.string().min(1).max(200),
  report_key: z.string().min(1).max(64),
  config: z.record(z.unknown()).optional().nullable(),
  frequency: z.enum(['daily', 'weekly', 'monthly']),
  send_hour: z.number().int().min(0).max(23),
  day_of_week: z.number().int().min(0).max(6).optional().nullable(),
  day_of_month: z.number().int().min(1).max(28).optional().nullable(),
  to_emails: z.array(z.string().email()).min(1, 'At least one recipient is required'),
  is_active: z.boolean().optional(),
});
