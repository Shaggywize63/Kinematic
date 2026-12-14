/**
 * Lead service: CRUD, dedup, scoring orchestration, conversion.
 */
import { supabaseAdmin } from '../../lib/supabase';
import { notify, notifyUsers, resolveManagers } from '../notify';
import { currentProjectKey, DEFAULT_PROJECT } from '../../lib/projects';
import { isSteelDealerClient } from '../../lib/steelDealer';
import { AppError, sanitisePostgrestSearch } from '../../utils';
import * as scoring from './ai/leadScoring.service';
import * as enrichment from './ai/leadEnrichment.service';
import * as duplicateDetection from './ai/leadDuplicate.service';
import * as dedup from './dedup.service';
import * as assignment from './assignment.service';
import * as automations from './automations.service';
import { validateAndStampCustomFields } from './customFields.service';
import { syncNextFollowUpReminder } from './leadFollowUp.service';
import { assertValidLeadStatus, resolveCreateStatus, disqualifiedStatesFor } from './leadStatuses';
import { isMinor } from '../../lib/age';
import { logger } from '../../lib/logger';
import { allocateLeadRef, normalizeLeadRef, LEAD_TYPES } from '../../lib/leadRef';
import { isB2bClient } from '../../lib/b2bClients';
import { allowsDuplicateLeadPhone } from '../../lib/leadDupeClients';
import { blamesOptional, isUndefinedColumn, withoutKeys } from '../expenses/dbErrors';
import type { Lead, LeadStatus } from '../../types/crm.types';

// Helper: erase the structural-type-narrowing TS does on Lead so we can
// reach optional/dynamic columns (lifecycle_stage, lost_reason, won_*) that
// live on the DB row but aren't in the Lead interface. The "as unknown as"
// dance is what TS demands for casts between non-overlapping shapes.
const asRow = (x: unknown): Record<string, unknown> => x as Record<string, unknown>;

// ── Sample invoices (Spark & Ray) ───────────────────────────────────────────
// A lead can carry a free-form list of sample-invoice NUMBERS (just strings —
// no invoice generation, delivery, airway bill or line items). It is stored in
// the lead's existing `custom_fields` jsonb under `sample_invoices` as an array
// of strings — exactly how deals-per-lead stashed make/brand there — so it needs
// NO new column, table or migration. The list already round-trips generically
// through the custom_fields blob (leadCreateSchema accepts z.record(z.unknown())
// and validateAndStampCustomFields passes unknown keys through untouched); this
// helper only NORMALIZES its shape on write.
//
// The normalization is deliberately tenant-agnostic and a no-op unless the key
// is present, so it is harmless for every tenant — only Spark & Ray (an
// isB2bClient) surfaces the UI that populates it. There is no built-in column
// here, so the field-override `isHidden` contract does not apply.
export const SAMPLE_INVOICES_KEY = 'sample_invoices';
export const MAX_SAMPLE_INVOICES = 100;
export const MAX_SAMPLE_INVOICE_LEN = 60;

/**
 * Normalize `custom_fields.sample_invoices`. Returns a NEW object (never mutates
 * the input) and is a no-op unless the key is present. When present, the value
 * is coerced to an array of clean strings:
 *   • each entry trimmed; blank/empty entries dropped;
 *   • each entry capped at 60 chars (overflow truncated);
 *   • duplicates removed on exact string match, keeping the first occurrence;
 *   • the list capped at 100 entries (overflow dropped).
 * Every other custom_fields key is preserved untouched. Truncation runs before
 * dedupe so two over-length numbers that collapse to the same 60-char value
 * don't leave a duplicate in the output.
 */
export function normalizeSampleInvoicesField(
  customFields: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const cf: Record<string, unknown> = { ...(customFields ?? {}) };
  if (!(SAMPLE_INVOICES_KEY in cf)) return cf;
  const raw = cf[SAMPLE_INVOICES_KEY];
  const arr: unknown[] = Array.isArray(raw)
    ? raw
    : raw === null || raw === undefined || raw === ''
      ? []
      : [raw];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of arr) {
    if (item === null || item === undefined) continue;
    let s = (typeof item === 'string' ? item : String(item)).trim();
    if (!s) continue;
    if (s.length > MAX_SAMPLE_INVOICE_LEN) s = s.slice(0, MAX_SAMPLE_INVOICE_LEN);
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= MAX_SAMPLE_INVOICES) break;
  }
  cf[SAMPLE_INVOICES_KEY] = out;
  return cf;
}

export interface CreateLeadInput {
  org_id: string;
  user_id?: string;
  payload: Partial<Lead>;
  skipDedup?: boolean;
  // Interactive create paths (the dashboard / mobile lead form) set this so
  // required custom fields are enforced server-side — a mandatory field left
  // blank is rejected instead of silently saved. Off by default so inbound
  // webhooks, CSV imports and agentic (KINI) flows can still capture partial
  // leads that a human completes later.
  enforceRequired?: boolean;
}

/**
 * Stamp the org's sole client onto a lead that arrived without a client
 * scope. A super-admin (client_id = null) creating leads would otherwise
 * strand them with client_id = null — invisible to client-scoped views and
 * unable to resolve a client-pinned pipeline on lead→deal convert. Only
 * fires when the org has EXACTLY ONE active client; multi-client orgs (and
 * any create that already carries a client_id) are left untouched.
 */
async function resolveSoleClientId(org_id: string, provided: string | null): Promise<string | null> {
  if (provided) return provided;
  const { data } = await supabaseAdmin.from('clients')
    .select('id').eq('org_id', org_id).eq('is_active', true).limit(2);
  const rows = (data ?? []) as Array<{ id: string }>;
  return rows.length === 1 ? rows[0].id : null;
}

/**
 * Optional lead columns that only exist once migration_lead_ref_and_type.sql has run. An insert that fails because
 * one of them is absent is retried once without them, so lead creation never breaks on an unmigrated tenant.
 */
export const LEAD_TYPE_COLUMNS = ['lead_type'] as const;
export const LEAD_REF_TYPE_COLUMNS = ['ref_no', 'lead_type'] as const;

export async function createLead({ org_id, user_id, payload, skipDedup, enforceRequired }: CreateLeadInput) {
  // The lead number is server-assigned and read-only: whatever a caller (route, import, webhook, KINI) put in the
  // payload is discarded; the number is only ever allocated below (connected-B2B clients only).
  delete (payload as Record<string, unknown>).ref_no;

  // Resolve the sole-client id UP FRONT (single-client orgs where a super-admin
  // create arrives with client_id = null — e.g. Aadinath, whose org has exactly
  // one client) so BOTH the B2B requirement check and the duplicate-phone
  // exemption below see the real client_id rather than null. No-op for
  // multi-client orgs and when a client_id was already supplied.
  payload.client_id = await resolveSoleClientId(org_id, payload.client_id ?? null);

  // Connected-B2B (Spark & Ray): a lead is a REQUIREMENT, not a person. One nodal
  // contact at a plant legitimately has several open leads — "NTPC · Dadri ·
  // Procurement — 150 mm Gate Valves" and "… — Butterfly Valves" are different
  // opportunities with the same phone and email. Email/phone dedup exists for B2C
  // inbound, where the phone IS the customer's identity; applied here it rejected
  // every lead after the first for that person ("A lead with this phone already
  // exists"), which is the exact flow the structured lead form is built around.
  //
  // Duplicates still cannot slip in unnoticed for these clients: the lead form
  // links an EXISTING contact rather than retyping a person, and the account page
  // shows the contact's leads together, so a true repeat is visible where it
  // matters. Every other tenant keeps the guard exactly as it was.
  const requirementLeads = isB2bClient((payload.client_id as string | null) ?? null);
  // Aadinath (and any client in allowsDuplicateLeadPhone) books several open
  // enquiries against ONE contact's mobile, so the phone guard — but NOT the
  // email guard — is lifted for them. Kept in lockstep with the partial unique
  // index ux_crm_leads_org_phone_hash_open, whose WHERE excludes the same
  // client_id(s) (see migrations/migration_aadinath_dup_phone.sql); without
  // that the DB race-net would still 23505 the second same-phone lead.
  const dupePhoneAllowed = allowsDuplicateLeadPhone((payload.client_id as string | null) ?? null);
  if (!skipDedup && !requirementLeads) {
    if (payload.email) {
      const dup = await dedup.findLeadByEmail(org_id, payload.email);
      if (dup) {
        throw new AppError(409, `A lead with this email already exists (id=${dup.id})`, 'DUPLICATE_LEAD');
      }
    }
    if (payload.phone && !dupePhoneAllowed) {
      // Phone dedup runs alongside email — for B2C inbound where the user
      // forgets / reuses email, phone is the canonical identity. Helper
      // normalises both sides to last-10-digits so format variants collide.
      const dup = await dedup.findLeadByPhone(org_id, payload.phone);
      if (dup) {
        throw new AppError(409, `A lead with this phone already exists (id=${dup.id})`, 'DUPLICATE_LEAD');
      }
    }
  }

  // Resolve the create-time status BEFORE validating/inserting it: every
  // frontend ships the historical default "new", but a tenant whose custom
  // stages omit "new" (e.g. Aadinath starts at "new_lead") would 400 on that
  // default. resolveCreateStatus snaps an absent/"new" status to the client's
  // first open stage when its set lacks "new"; any other value is untouched.
  // No-op for tenants without a custom set and for sets that include "new".
  payload.status = (await resolveCreateStatus(
    org_id, payload.client_id ?? null, payload.status as string | undefined,
  )) as typeof payload.status;

  // Validate status against the client's configured set (or the built-in
  // create whitelist when no custom statuses are configured). Zod only checks
  // the slug shape; the real per-client whitelist lives here.
  await assertValidLeadStatus(org_id, payload.client_id ?? null, payload.status as string | undefined, true);

  // Owner resolution: explicit owner_id wins, then assignment rules, then
  // the creator (user_id), then the org-wide default, then null. Passing
  // user_id into assignOwner lets the rule engine still take precedence
  // when a real rule matches, while keeping the "creator becomes owner"
  // fallback for the common "rep types in a new lead" case.
  // Coerce + validate the custom_fields blob against admin-defined types,
  // then stamp any formula results. Runs BEFORE owner-assignment so any
  // formula that references custom_fields sees the cleaned values.
  payload.custom_fields = await validateAndStampCustomFields(
    org_id, payload.client_id ?? null, 'lead', payload.custom_fields,
    { enforceRequired, isB2c: payload.is_b2c },
  );
  // Shape the free-form sample-invoice number list (Spark & Ray) — tenant-
  // agnostic, no-op unless the key is present. See normalizeSampleInvoicesField.
  payload.custom_fields = normalizeSampleInvoicesField(payload.custom_fields);

  const owner_id = payload.owner_id ?? (await assignment.assignOwner(org_id, payload, user_id));

  // City fallback. Tata Tiscon hides the city field from the lead-create
  // form (admin override), so on the create path payload.city is always
  // null. Without this fallback the lead lands city-less and every
  // city-scoped report / route-planner / nearest-outlet query misses
  // it. Sequence: payload value → creator's user.city → null. The
  // creator is typically the Consumer Champion who captured the lead
  // on the ground, so their assigned city is the right inference.
  // Fetch the creator once — used for both the city fallback and the lead
  // approval gate. Leads captured by a FIELD REP enter a 'pending' approval
  // state (and notify their manager); admin/system/inbound leads (no user_id or
  // an admin creator) are auto-approved so existing flows are unchanged.
  let approvalStatus: 'pending' | 'approved' = 'approved';
  let creatorSupervisorId: string | null = null;
  if (user_id) {
    const { data: creator } = await supabaseAdmin
      .from('users')
      .select('city, role, supervisor_id')
      .eq('id', user_id)
      .maybeSingle();
    const c = creator as { city?: string | null; role?: string | null; supervisor_id?: string | null } | null;
    if (!payload.city) {
      const champCity = c?.city;
      if (champCity && champCity.trim()) payload.city = champCity.trim();
    }
    const isFieldRep = !!c && !LEAD_APPROVAL_ADMIN_ROLES.includes((c.role ?? '').toLowerCase());
    // Lead approval is OPT-IN per org (default OFF) so shipping the workflow
    // changes no existing tenant's behaviour — a field rep's lead only enters
    // 'pending' (and notifies a manager) once an org turns it on. See
    // leadApprovalEnabled().
    if (isFieldRep && await leadApprovalEnabled(org_id)) {
      approvalStatus = 'pending';
      creatorSupervisorId = c?.supervisor_id ?? null;
    }
  }
  // Unified scorer — branches B2B/B2C correctly, no zero-padding of
  // off-profile signals in the breakdown. Engagement is skipped on
  // creation since there are no activities for a lead that doesn't
  // exist yet; rescoreLead picks them up later from crm_activities +
  // crm_lead_updates.
  const { score, breakdown } = await scoring.computeUnifiedScore(
    org_id, payload.client_id ?? null, payload, { skipEngagement: true },
  );

  const p = asRow(payload);
  const nowIso = new Date().toISOString();
  // Safety net: when the tenant's crm_settings has business_type='b2c' (or
  // 'b2b'), force is_b2c on insert. Otherwise an older mobile build / API
  // integration that doesn't send is_b2c lands on the DB default (false)
  // and the tenant's B2C-only leads show up as B2B — exactly the
  // regression that bit Tata Tiscon after the B2B→B2C backfill.
  let tenantIsB2c: boolean | undefined;
  if (payload.client_id) {
    const { data: cs } = await supabaseAdmin
      .from('crm_settings')
      .select('business_type')
      .eq('org_id', org_id).eq('client_id', payload.client_id)
      .maybeSingle();
    const bt = (cs as { business_type?: string } | null)?.business_type;
    if (bt === 'b2c') tenantIsB2c = true;
    else if (bt === 'b2b') tenantIsB2c = false;
  }
  const insertRow = {
    org_id,
    client_id: payload.client_id ?? null,
    // Blank → null so a form that posts an empty string for the part it
    // doesn't collect (e.g. a hidden Last Name field) stores null, not "".
    // The leadCreateSchema .refine() already guaranteed at least one part
    // is non-empty.
    first_name: (typeof payload.first_name === 'string' ? payload.first_name.trim() : payload.first_name) || null,
    last_name: (typeof payload.last_name === 'string' ? payload.last_name.trim() : payload.last_name) || null,
    email: payload.email ?? null,
    phone: payload.phone ?? null,
    company: payload.company ?? null,
    title: payload.title ?? null,
    source_id: payload.source_id ?? null,
    status: (payload.status as LeadStatus) ?? 'new',
    // Funnel position. Defaults to 'lead' at the DB level — only set
    // explicitly when the caller wants to start somewhere else (e.g. an
    // inbound subscriber form would set 'subscriber').
    lifecycle_stage: (p.lifecycle_stage as string | undefined) ?? undefined,
    owner_id,
    score,
    score_breakdown: breakdown,
    score_updated_at: nowIso,
    // Baseline for SLA tracking. Every lead starts "now" so the stuck-leads
    // query has a deterministic clock from creation. Bumped on every status
    // flip in updateLead.
    stage_changed_at: nowIso,
    country: payload.country ?? null,
    city: payload.city ?? null,
    // B2C + address fields. Previously only `city` survived the create
    // call — `is_b2c`, address_line1, state, postal_code, consents, DOB,
    // gender etc. were validated by leadCreateSchema and then silently
    // dropped before insert, so every new Tata-Tiscon lead landed as
    // is_b2c=false (DB default) with a blank address. Persist them all.
    is_b2c:                   tenantIsB2c ?? (p.is_b2c as boolean | undefined) ?? undefined,
    date_of_birth:            (p.date_of_birth            as string  | undefined) ?? null,
    // DPDP §9 — flag minors at capture (from DOB) so they're excluded from
    // scoring/LLM profiling and from marketing sends.
    is_minor:                 isMinor(p.date_of_birth as string | undefined),
    gender:                   (p.gender                   as string  | undefined) ?? null,
    address_line1:            (p.address_line1            as string  | undefined) ?? null,
    address_line2:            (p.address_line2            as string  | undefined) ?? null,
    state:                    (p.state                    as string  | undefined) ?? null,
    postal_code:              (p.postal_code              as string  | undefined) ?? null,
    preferred_contact_method: (p.preferred_contact_method as string  | undefined) ?? null,
    marketing_consent:        (p.marketing_consent        as boolean | undefined) ?? undefined,
    whatsapp_consent:         (p.whatsapp_consent         as boolean | undefined) ?? undefined,
    interests:                (p.interests                as string[] | undefined) ?? undefined,
    alternate_mobiles:        (p.alternate_mobiles        as string[] | undefined) ?? undefined,
    // Geo coordinates captured on add (device GPS / manual). Optional — the
    // map falls back to the city centroid when absent.
    latitude:  (p.latitude  as number | undefined) ?? null,
    longitude: (p.longitude as number | undefined) ?? null,
    industry: payload.industry ?? null,
    notes: payload.notes ?? null,
    tags: payload.tags ?? [],
    next_follow_up_at: (p.next_follow_up_at as string | undefined) ?? null,
    custom_fields: payload.custom_fields ?? {},
    // Campaign attribution — optional, only populated for inbound vectors
    // that actually carry UTM params (web form, ad click, email link).
    utm_source:   (p.utm_source   as string | undefined) ?? null,
    utm_medium:   (p.utm_medium   as string | undefined) ?? null,
    utm_campaign: (p.utm_campaign as string | undefined) ?? null,
    utm_term:     (p.utm_term     as string | undefined) ?? null,
    utm_content:  (p.utm_content  as string | undefined) ?? null,
    referrer_url: (p.referrer_url as string | undefined) ?? null,
    landing_page: (p.landing_page as string | undefined) ?? null,
    photo_url:    (p.photo_url    as string | undefined) ?? null,
    created_by: user_id ?? null,
    // Lead approval (default 'approved'; 'pending' only for field-rep captures).
    approval_status: approvalStatus,
    approval_requested_by: approvalStatus === 'pending' ? (user_id ?? null) : null,
  };

  // Lead number (connected-B2B clients only; allocateLeadRef never throws and returns null for everyone else) +
  // lead type (requirement | discussion). Each key is only added when there is something to write, so a tenant
  // without lead numbers / a lead type inserts the exact row it always did.
  const leadRef = await allocateLeadRef(payload.client_id ?? null);
  const leadType = (LEAD_TYPES as readonly string[]).includes(p.lead_type as string) ? (p.lead_type as string) : undefined;
  const insertWithRef: Record<string, unknown> = {
    ...insertRow,
    ...(leadRef ? { ref_no: leadRef } : {}),
    ...(leadType ? { lead_type: leadType } : {}),
  };

  let { data, error } = await supabaseAdmin.from('crm_leads').insert(insertWithRef).select('*').single();
  // A tenant database that has not run migration_lead_ref_and_type.sql lacks these columns: retry once without them
  // (the lead is saved un-numbered / untyped; the backfill numbers it once the migration is applied).
  if (error && isUndefinedColumn(error) && blamesOptional(error, LEAD_REF_TYPE_COLUMNS)
      && LEAD_REF_TYPE_COLUMNS.some((k) => k in insertWithRef)) {
    logger.warn({ clientId: payload.client_id ?? null, err: error.message }, 'leads: ref_no/lead_type columns missing in this database, saving the lead without them');
    ({ data, error } = await supabaseAdmin.from('crm_leads').insert(withoutKeys(insertWithRef, LEAD_REF_TYPE_COLUMNS)).select('*').single());
  } else if (error && (error as { code?: string }).code === '23505' && 'ref_no' in insertWithRef && /ref_no/i.test(String(error.message ?? ''))) {
    // The lead-number unique index refused the number (cannot happen with the atomic counter unless the series was
    // reset by hand): save the lead un-numbered rather than failing the create; the backfill numbers it later.
    logger.warn({ clientId: payload.client_id ?? null, ref: leadRef }, 'leads: lead number already taken, saving the lead without one');
    ({ data, error } = await supabaseAdmin.from('crm_leads').insert(withoutKeys(insertWithRef, ['ref_no'])).select('*').single());
  }
  if (error) {
    // Race-safe net for the dedup unique indexes (ux_crm_leads_org_email_open
    // and ux_crm_leads_org_phone_hash_open). If two parallel POSTs both
    // pass the pre-insert dedup check, one of them lands here with
    // Postgres error 23505 — translate it to the same 409 the synchronous
    // path returns so the API contract stays consistent.
    const pgCode = (error as { code?: string }).code;
    if (pgCode === '23505') {
      throw new AppError(409, 'A lead with this email or phone already exists.', 'DUPLICATE_LEAD');
    }
    throw new AppError(500, error.message, 'DB_ERROR');
  }

  await supabaseAdmin.from('crm_lead_scores').insert({
    lead_id: data.id, org_id, score, model: 'heuristic_v1', breakdown,
  });

  // Async LLM rerank, in-process (was the crm-rescore-lead edge function).
  scoring.rerankLeadAsync(org_id, data.id).catch(() => {});

  // Module 4 (lead enrichment): one-shot LLM inference of industry/company
  // size/deal-value/urgency from what's already on the lead. Fire-and-forget
  // — never blocks or fails the create call; a later manual "Enrich now" can
  // retry if this attempt fails.
  enrichment.enrichLeadAsync(org_id, data.id).catch(() => {});

  // Module 5 (semantic duplicate detection): one-shot fuzzy-candidate +
  // LLM check against the org's other leads. Fire-and-forget — never
  // blocks or fails the create call.
  duplicateDetection.checkForDuplicatesAsync(org_id, data.id).catch(() => {});

  // Fire any automations subscribed to lead_created. Non-blocking — a
  // misconfigured automation can't 500 the create call.
  automations.fireForTrigger('lead_created', {
    org_id, user_id, entity: 'lead', entity_id: data.id,
    data: { lead: data, client_id: data.client_id },
  }).catch(() => {});

  // Field-rep lead → notify the approving manager. Best-effort; never fails create.
  if (approvalStatus === 'pending') {
    notifyLeadApprover(org_id, user_id ?? null, creatorSupervisorId, data).catch(() => {});
  } else if (data.owner_id && data.owner_id !== (user_id ?? null)) {
    // A new lead landed with an owner who isn't the creator → tell the owner.
    // (Approval-pending leads are deferred until approved; Google-Ads inbound
    // leads take the dedup-orchestrator path, so this is the manual/assigned case.)
    notify({ orgId: org_id, userId: data.owner_id, kind: 'lead_assigned',
      title: 'New lead assigned to you',
      body: `${leadDisplayName(data)} was added and assigned to you.`,
      data: { lead_id: data.id } });
  }

  // Team visibility: also alert the tenant's managers/admins that a new lead
  // landed, so a rep-created or unassigned inbound lead is never missed by the
  // people watching the pipeline (the "I'm not getting notified of new leads"
  // gap — the owner branch above stays silent when the creator IS the owner).
  // Best-effort, non-blocking. Kept OFF for the Tata `default` project so its
  // (high-volume) production behavior is byte-for-byte unchanged per CLAUDE.md;
  // only non-default tenants (Kinematic + any client project) opt in.
  if (approvalStatus !== 'pending' && currentProjectKey() !== DEFAULT_PROJECT) {
    resolveManagers(org_id, { clientId: (data as any).client_id ?? null })
      .then((mgrs) => notifyUsers(
        mgrs.filter((id) => id !== data.owner_id),
        { orgId: org_id, kind: 'new_lead',
          title: 'New lead added',
          body: `${leadDisplayName(data)} was added.`,
          data: { lead_id: data.id } },
        { exclude: user_id ?? null },
      ))
      .catch(() => {});
  }

  return data as Lead;
}

// Roles that DON'T require lead approval (admins/system). A creator with any
// other role is treated as a field rep whose leads need manager sign-off.
const LEAD_APPROVAL_ADMIN_ROLES = [
  'admin', 'super_admin', 'main_admin', 'org_admin', 'sub_admin', 'client', 'master_admin',
];

/**
 * Is the lead-approval workflow enabled for this org? OFF by default — enabling
 * it is an explicit `org_settings` opt-in (key `crm.lead_approval`, value
 * on/true/1/enabled). This keeps the deployed workflow inert for every existing
 * tenant (no leads go 'pending', no manager notifications fire) until an org
 * turns it on, so shipping it changes no client's usage.
 */
async function leadApprovalEnabled(org_id: string): Promise<boolean> {
  const { data } = await supabaseAdmin
    .from('org_settings')
    .select('value')
    .eq('org_id', org_id)
    .eq('key', 'crm.lead_approval')
    .maybeSingle();
  const v = String((data as { value?: unknown } | null)?.value ?? '').toLowerCase();
  return v === 'on' || v === 'true' || v === '1' || v === 'enabled';
}

function leadDisplayName(lead: any): string {
  return [lead.first_name, lead.last_name].filter(Boolean).join(' ').trim() || lead.company || 'A new lead';
}

/** Notify the rep's manager (supervisor, else an admin in the org) that a lead
 *  is awaiting approval. Reuses the `general` notification_type. */
async function notifyLeadApprover(
  org_id: string, creatorId: string | null, supervisorId: string | null, lead: any,
): Promise<void> {
  let recipient = supervisorId;
  if (!recipient) {
    const { data: admins } = await supabaseAdmin
      .from('users').select('id, role').eq('org_id', org_id).eq('is_active', true).limit(100);
    recipient = (admins ?? []).find((u: any) =>
      LEAD_APPROVAL_ADMIN_ROLES.includes((u.role ?? '').toLowerCase()) && u.id !== creatorId,
    )?.id ?? null;
  }
  if (!recipient) return;
  await supabaseAdmin.from('notifications').insert({
    org_id, user_id: recipient,
    title: 'Lead needs approval',
    body: `${leadDisplayName(lead)} was captured and is awaiting your approval.`,
    type: 'general',
    data: { kind: 'lead_pending_approval', lead_id: lead.id },
    is_read: false, sent_at: null,
  });
}

/** Approve / reject a pending lead. Notifies the rep who captured it. */
export async function decideLeadApproval(
  org_id: string, actorId: string, leadId: string,
  decision: 'approved' | 'rejected', note?: string,
): Promise<Lead> {
  const { data: lead } = await supabaseAdmin
    .from('crm_leads').select('*').eq('org_id', org_id).eq('id', leadId).maybeSingle();
  if (!lead) throw new AppError(404, 'Lead not found', 'NOT_FOUND');

  const { data: updated, error } = await supabaseAdmin
    .from('crm_leads')
    .update({ approval_status: decision, approved_by: actorId, approved_at: new Date().toISOString() })
    .eq('id', leadId).eq('org_id', org_id)
    .select('*').single();
  if (error) throw new AppError(500, error.message, 'DB_ERROR');

  const requester = (lead as any).approval_requested_by ?? (lead as any).created_by;
  if (requester) {
    try {
      await supabaseAdmin.from('notifications').insert({
        org_id, user_id: requester,
        title: decision === 'approved' ? 'Lead approved' : 'Lead rejected',
        body: `${leadDisplayName(lead)} was ${decision}${note ? `: ${note}` : ''}.`,
        type: 'general',
        data: { kind: 'lead_approval_decided', lead_id: leadId, decision },
        is_read: false, sent_at: null,
      });
    } catch { /* best-effort */ }
  }
  return updated as Lead;
}

export async function listLeads(
  org_id: string,
  filters: Record<string, unknown> = {},
  client_id: string | null = null,
  options: { strictClient?: boolean; effectiveCities?: string[] | null; visibleOwnerIds?: string[] | null; selfOwnerId?: string | null; includeNullCity?: boolean; ownOnly?: boolean; noLeadRef?: boolean } = {},
) {
  const { rows } = await listLeadsWithCount(org_id, filters, client_id, options);
  return rows;
}

// Inbound = a lead whose source is backed by a lead-source integration
// (Google Ads, web form, Meta, generic webhook, …). We derive the set of
// integration-backed source ids for the org and tag / filter leads by it.
// Short TTL cache — integrations are configured rarely, and this runs on every
// leads-list call, so a per-org snapshot keeps it to ~one query a minute.
const inboundSourceCache = new Map<string, { ids: string[]; at: number }>();
const INBOUND_SOURCE_TTL_MS = 60_000;

/** Distinct crm_lead_sources ids that have a lead-source integration, for org. */
export async function inboundSourceIdsForOrg(org_id: string): Promise<string[]> {
  const cached = inboundSourceCache.get(org_id);
  if (cached && Date.now() - cached.at < INBOUND_SOURCE_TTL_MS) return cached.ids;
  const { data } = await supabaseAdmin
    .from('crm_lead_source_integrations')
    .select('source_id')
    .eq('org_id', org_id);
  const ids = Array.from(new Set(
    (data ?? [])
      .map((r) => (r as { source_id?: string | null }).source_id)
      .filter((v): v is string => typeof v === 'string' && v.length > 0),
  ));
  inboundSourceCache.set(org_id, { ids, at: Date.now() });
  return ids;
}

/** Forget the cached inbound-source set for an org (call after an integration is added/removed). */
export function clearInboundSourceCache(org_id?: string): void {
  if (org_id) inboundSourceCache.delete(org_id);
  else inboundSourceCache.clear();
}

/**
 * Same filter set as listLeads but returns both the page of rows AND the
 * total row count (matching the full filter, not the page). Used by the
 * paginated list endpoint so the UI can render "Page 2 of 47" and a
 * jump-to-page control. Counts are computed in the same Supabase query
 * via `{ count: 'exact' }` so this is one DB round trip, not two.
 */
export async function listLeadsWithCount(
  org_id: string,
  filters: Record<string, unknown> = {},
  client_id: string | null = null,
  options: { strictClient?: boolean; effectiveCities?: string[] | null; visibleOwnerIds?: string[] | null; selfOwnerId?: string | null; includeNullCity?: boolean; ownOnly?: boolean; noLeadRef?: boolean; coOwnedIds?: string[] } = {},
): Promise<{ rows: Lead[]; total: number; page: number; limit: number }> {
  const limit = Math.min(Number(filters.limit ?? 50), 200);
  const page = Math.max(Number(filters.page ?? 1), 1);

  // Integration-backed source ids for this org, to tag/filter inbound leads.
  const inboundSet = new Set(await inboundSourceIdsForOrg(org_id));

  // `followup_due=true` narrows to leads with an open follow-up that is due or overdue. It is an
  // existence test on crm_activities (lead_id FK), done as an INNER embed so the filter, the page
  // range and the exact count all stay in this one round trip — a lead with five due activities is
  // still one row. The embed is only added when asked for, so every other call is byte-for-byte the
  // query it was before.
  const followupDue = String(filters.followup_due ?? '') === 'true';
  let q = supabaseAdmin.from('crm_leads')
    .select(followupDue ? '*, crm_activities!inner(id)' : '*', { count: 'exact' })
    .eq('org_id', org_id).is('deleted_at', null);
  if (client_id) {
    q = options.strictClient
      ? q.eq('client_id', client_id)
      : q.or(`client_id.is.null,client_id.eq.${client_id}`);
  }
  // City scope, broadened so it never hides a lead from the people who
  // must always see it. A lead is visible when ANY of these hold:
  //   • its city is in the caller's effective city set (the existing rule);
  //   • the caller OWNS it (owner_id = self) — a rep always sees their own
  //     leads even when the lead carries no city or a city outside their
  //     scope (e.g. web-form / Excel-imported leads with no geo);
  //   • the lead has no city AND the caller is a tenant-wide admin
  //     (data_scope='all') — city-less leads aren't pinned to any region,
  //     so an admin should see them rather than have them vanish.
  // Expressed as a single PostgREST OR so pagination + exact count stay
  // correct in one round trip.
  // Visibility scope — a lead is visible if ANY of these hold:
  //   • its city is in the caller's effective city set (so a city-allocated
  //     user like an Area Sales Officer sees every lead in their cities,
  //     whoever created it — e.g. the Consumer Champions working there);
  //   • the caller owns it (always);
  //   • its owner is in the caller's hierarchy subtree (team scope);
  //   • it has no city and there's no hierarchy owner bound (admin /
  //     data_scope='all') — city-less leads aren't pinned to a region.
  //
  // Combined into a SINGLE PostgREST OR. Previously the city scope and the
  // hierarchy owner scope were applied as two filters (i.e. AND-ed), which
  // hid every city lead from an 'own'-scope ASO: their subtree is just
  // themselves, and they own none of the leads their Consumer Champions
  // create. OR-ing the two restores the intended "see my cities OR my team".
  const hasCityScope = options.effectiveCities !== undefined && options.effectiveCities !== null;
  const hasOwnerScope = options.visibleOwnerIds !== undefined && options.visibleOwnerIds !== null;
  // ownOnly short-circuits the city / null-city OR-terms — used for users
  // whose designation has data_scope='own' (e.g. Consumer Champion). They
  // only ever see leads they personally own; city allocation does NOT
  // expand visibility for them. A new Champion with no assigned leads
  // should land on an empty list, not on every lead in their city.
  // A co-owner (crm_record_owners) sees the lead in their own list even when its primary owner /
  // city is out of their scope. OR-ed into whichever scope branch runs below; ignored for an
  // unscoped admin (no branch runs — they already see every lead).
  const coOwnedPart = options.coOwnedIds && options.coOwnedIds.length ? `id.in.(${options.coOwnedIds.join(',')})` : null;
  if (options.ownOnly) {
    const orParts: string[] = [];
    if (options.selfOwnerId) orParts.push(`owner_id.eq.${options.selfOwnerId}`);
    if (hasOwnerScope && options.visibleOwnerIds!.length > 0) {
      orParts.push(`owner_id.in.(${options.visibleOwnerIds!.join(',')})`);
    }
    if (coOwnedPart) orParts.push(coOwnedPart);
    if (orParts.length === 0) {
      return { rows: [], total: 0, page, limit };
    }
    q = q.or(orParts.join(','));
  } else if (hasCityScope || hasOwnerScope) {
    const orParts: string[] = [];
    if (hasCityScope && options.effectiveCities!.length > 0) {
      // Quote each city for the in.() list so names with spaces/commas
      // (e.g. "Vasco da Gama") parse correctly.
      const cityCsv = options.effectiveCities!
        .map((c) => `"${String(c).replace(/[\\"]/g, (m) => '\\' + m)}"`)
        .join(',');
      orParts.push(`city.in.(${cityCsv})`);
    }
    if (options.selfOwnerId) orParts.push(`owner_id.eq.${options.selfOwnerId}`);
    if (hasOwnerScope && options.visibleOwnerIds!.length > 0) {
      orParts.push(`owner_id.in.(${options.visibleOwnerIds!.join(',')})`);
    }
    if (coOwnedPart) orParts.push(coOwnedPart);
    // Null-city leads: only surface broadly when there's NO hierarchy owner
    // bound (admin / data_scope='all'). Under hierarchy they're already
    // covered by the owner-subtree term, so we must not OR-in every
    // city-less lead (that would leak other regions' leads to an ASO).
    if (options.includeNullCity && !hasOwnerScope) orParts.push('city.is.null');
    if (orParts.length === 0) {
      return { rows: [], total: 0, page, limit };
    }
    q = q.or(orParts.join(','));
  }
  if (filters.status) q = q.eq('status', String(filters.status));
  if (filters.approval_status) q = q.eq('approval_status', String(filters.approval_status));
  if (filters.lifecycle_stage) q = q.eq('lifecycle_stage', String(filters.lifecycle_stage));
  if (filters.owner_id) q = q.eq('owner_id', String(filters.owner_id));
  // Unassigned queue: leads nobody owns yet. AND-ed with the visibility scope above, so a rep who
  // only sees their own leads gets an empty list — correct, they own none that are unowned.
  if (String(filters.unassigned ?? '') === 'true') q = q.is('owner_id', null);
  if (followupDue) {
    // Open (not completed / done / cancelled) activity whose due time has arrived. due_at <= now also
    // excludes undated activities, which are tasks without a deadline rather than follow-ups.
    q = q.is('crm_activities.completed_at', null)
         .is('crm_activities.deleted_at', null)
         .not('crm_activities.status', 'in', '(done,cancelled)')
         .lte('crm_activities.due_at', new Date().toISOString());
  }
  if (filters.source_id) q = q.eq('source_id', String(filters.source_id));
  // Inbound-only view: leads whose source is an integration (Google Ads, web
  // form, Meta, …). Powers the "N from Google Ads / web forms" counter chip and
  // its click-to-filter. No integrations configured → nothing is inbound.
  if (String(filters.inbound ?? '') === 'true') {
    if (inboundSet.size === 0) return { rows: [], total: 0, page, limit };
    q = q.in('source_id', Array.from(inboundSet));
  }
  if (filters.score_gte) q = q.gte('score', Number(filters.score_gte));
  // Attribution is free text and inconsistently cased/spelled: a smart filter
  // (or a user) saying "web" must find "website" / "web_chat" / "Web Form", and
  // "google" must find "google_ads". Match these LOOSELY — case-insensitive and
  // partial (ILIKE) — rather than the exact eq that silently returned nothing.
  if (filters.utm_source)   q = q.ilike('utm_source',   `%${String(filters.utm_source)}%`);
  if (filters.utm_campaign) q = q.ilike('utm_campaign', `%${String(filters.utm_campaign)}%`);
  // Geo narrowing (the app's global State/City location scope). For a
  // frontline own-only rep this must NEVER hide their OWN leads. Some tenants
  // (e.g. BMW Ventures) don't capture geo on lead-create, so every lead is
  // null city/state/district — a bare `.eq()` would then AND the list down to
  // zero even though the rep owns every row (the reported "can't see my leads"
  // bug). For own-only callers, match the value OR a null cell so ungeotagged
  // own-leads stay visible; everyone else (admins, managers, territory ASOs)
  // keeps strict geo narrowing, so other tenants' behaviour is unchanged.
  const applyGeo = (col: 'state' | 'city' | 'district' | 'block', raw: unknown) => {
    if (raw === undefined || raw === null || raw === '') return;
    const val = String(raw);
    if (options.ownOnly) {
      const quoted = `"${val.replace(/[\\"]/g, (m) => '\\' + m)}"`;
      q = q.or(`${col}.eq.${quoted},${col}.is.null`);
    } else {
      q = q.eq(col, val);
    }
  };
  applyGeo('state', filters.state);
  applyGeo('city', filters.city);
  applyGeo('district', filters.district);
  applyGeo('block', filters.block);
  if (filters.score_grade) q = q.eq('score_grade', String(filters.score_grade));
  // Converted-lead default: converted leads remain visible in the Leads
  // list with their `status='converted'` badge so reps can still track
  // the customer's history end-to-end without bouncing into Deals.
  // Callers that explicitly want to FILTER converted rows still can —
  // pass `is_converted=false` for active-only, `is_converted=true` for
  // converted-only. Tolerates legacy NULL on `is_converted` — those
  // rows came in before the column existed and are by definition not
  // converted.
  if (filters.is_converted !== undefined) {
    q = q.eq('is_converted', String(filters.is_converted) === 'true');
  }
  // ── Additive filters (used by AI Smart Filters; all backwards-compatible —
  // only applied when the param is present, so existing callers are unchanged).
  if (filters.is_b2c !== undefined) q = q.eq('is_b2c', String(filters.is_b2c) === 'true');
  if (filters.industry) q = q.eq('industry', String(filters.industry));
  // Campaign section filter (telecaller phase 3). Leads are tagged with their
  // calling campaign in custom_fields.campaign; this powers the per-campaign
  // sections (General Calls / App & DigiGold / After-Sales) on the apps +
  // dashboard. Value is one of the campaign custom-field options. Only applied
  // when present, so every other caller/tenant is unchanged.
  // "General Calls" is the catch-all: it ALSO sweeps up untagged leads (no /
  // null campaign key), mirroring the app/dashboard classification where a
  // blank campaign ⇒ General. The other two campaigns stay exact-match.
  if (filters.campaign) {
    const camp = String(filters.campaign);
    if (camp === 'General Calls') {
      q = q.or('custom_fields->>campaign.eq."General Calls",custom_fields->>campaign.is.null');
    } else {
      q = q.eq('custom_fields->>campaign', camp);
    }
  }
  if (filters.score_lte !== undefined && filters.score_lte !== '') q = q.lte('score', Number(filters.score_lte));
  if (filters.status_in) {
    const vals = String(filters.status_in).split(',').map((s) => s.trim()).filter(Boolean);
    if (vals.length) q = q.in('status', vals);
  }
  if (filters.created_within_days) {
    const n = Number(filters.created_within_days);
    if (n > 0) q = q.gte('created_at', new Date(Date.now() - n * 86_400_000).toISOString());
  }
  if (filters.not_contacted_days) {
    const n = Number(filters.not_contacted_days);
    if (n > 0) q = q.or(`last_contacted_at.is.null,last_contacted_at.lt.${new Date(Date.now() - n * 86_400_000).toISOString()}`);
  }
  if (filters.no_activity_days) {
    const n = Number(filters.no_activity_days);
    if (n > 0) q = q.or(`last_activity_at.is.null,last_activity_at.lt.${new Date(Date.now() - n * 86_400_000).toISOString()}`);
  }
  // Tags — comma-separated, ANY match (overlap), same convention as other
  // csv filters (status_in). No-op for tenants that never tag a lead.
  if (filters.tags) {
    const vals = String(filters.tags).split(',').map((s) => s.trim()).filter(Boolean);
    if (vals.length) q = q.overlaps('tags', vals);
  }
  // Universal next-follow-up due/overdue (native next_follow_up_at column —
  // every tenant, not the BMW-only custom field). Distinct from `followup_due`
  // above, which tests for an open crm_activities row instead.
  if (String(filters.next_follow_up_due ?? '') === 'true') {
    q = q.not('next_follow_up_at', 'is', null).lte('next_follow_up_at', new Date().toISOString());
  }
  // Lead number / lead type (migration_lead_ref_and_type.sql). Both are validated, never interpolated raw.
  let usesLeadRefColumn = false;
  let usesSearchRef = false;
  if (filters.lead_type !== undefined && filters.lead_type !== '') {
    const lt = String(filters.lead_type).trim().toLowerCase();
    if (!(LEAD_TYPES as readonly string[]).includes(lt)) {
      throw new AppError(400, `lead_type must be one of: ${LEAD_TYPES.join(', ')}`, 'VALIDATION');
    }
    q = q.eq('lead_type', lt);
    usesLeadRefColumn = true;
  }
  if (filters.ref_no !== undefined && filters.ref_no !== '') {
    const ref = normalizeLeadRef(filters.ref_no);
    if (!ref) throw new AppError(400, 'ref_no must look like SR/LD/2627-12', 'VALIDATION');
    q = q.eq('ref_no', ref);
    usesLeadRefColumn = true;
  }
  if (filters.q) {
    const s = sanitisePostgrestSearch(filters.q);
    if (s) {
      // The search box also finds a lead by its number (case-insensitive contains). Only offered where lead numbers
      // exist or the text looks like one (a "/" or "2627-1"), and dropped again below on a database without the column.
      const searchRef = !options.noLeadRef && (isB2bClient(client_id) || /\/|\d{4}-\d/.test(s));
      q = q.or(`first_name.ilike.%${s}%,last_name.ilike.%${s}%,company.ilike.%${s}%,email.ilike.%${s}%,phone.ilike.%${s}%${searchRef ? `,ref_no.ilike.%${s}%` : ''}`);
      if (searchRef) usesSearchRef = true;
    }
  }
  if (filters.from) q = q.gte('created_at', String(filters.from));
  if (filters.to) q = q.lte('created_at', String(filters.to));
  // Sorting. An explicit `sort` query param wins; otherwise we fall back to
  // the "latest-update first" default below so a rep typing in a note (or any
  // backend event that bumps latest_update_at) bubbles the row to the top.
  const sortKey = filters.sort ? String(filters.sort) : '';
  const ascending = String(filters.order ?? '').toLowerCase() === 'asc';
  // Sink low-value terminal leads (unqualified, lost) to the very bottom of the
  // listing so they don't crowd the active pipeline, while everything else
  // keeps its chosen / default order. Relies on the generated column
  // crm_leads.status_rank (0 = active, 1 = unqualified/lost — see migration
  // lead_status_rank.sql). Gated per-project via env LEADS_STATUS_RANK_PROJECTS
  // (comma-separated project keys) and OFF by default, so:
  //   • Tata's `default` order is never changed unless explicitly opted in
  //     (CLAUDE.md golden rule), and
  //   • the query never ORDER BYs a column on a DB that hasn't run the
  //     migration yet — a project is opted in only after its DB has the column.
  // Skipped when the caller explicitly sorts by status (that sort is the point).
  const rankProjects = new Set(
    (process.env.LEADS_STATUS_RANK_PROJECTS ?? '')
      .split(',').map((s) => s.trim()).filter(Boolean),
  );
  const sinkTerminal = sortKey !== 'status' && rankProjects.has(currentProjectKey());
  // Whitelist sortable columns → real DB columns. Name maps to first_name
  // with last_name as the tie-breaker so "by name" reads alphabetically.
  const SORT_COLUMNS: Record<string, string> = {
    name: 'first_name',
    created: 'created_at',
    created_at: 'created_at',
    updated: 'updated_at',
    updated_at: 'updated_at',
    score: 'score',
    company: 'company',
    status: 'status',
    ghost_risk: 'ghost_risk_score',
    prequal: 'prequal_score',
    next_follow_up: 'next_follow_up_at',
  };
  if (sortKey && SORT_COLUMNS[sortKey]) {
    if (sinkTerminal) q = q.order('status_rank', { ascending: true, nullsFirst: false });
    q = q.order(SORT_COLUMNS[sortKey], { ascending, nullsFirst: false });
    if (sortKey === 'name') q = q.order('last_name', { ascending, nullsFirst: false });
    q = q.range((page - 1) * limit, page * limit - 1);
  } else {
  // Default sort: latest-update first so a rep typing in a note (or any
  // backend event that bumps latest_update_at) bubbles the row to the
  // top. Falls back to updated_at then score so leads with no updates
  // yet still get a sensible order. Existing `sort=score` callers stay
  // honoured via the explicit filter handling above.
  if (sinkTerminal) q = q.order('status_rank', { ascending: true, nullsFirst: false });
  q = q.order('latest_update_at', { ascending: false, nullsFirst: false })
       .order('updated_at', { ascending: false })
       .order('score', { ascending: false })
       .range((page - 1) * limit, page * limit - 1);
  }
  const { data, error, count } = await q;
  if (error && (usesLeadRefColumn || usesSearchRef) && isUndefinedColumn(error)) {
    // A database that has not run migration_lead_ref_and_type.sql: no lead has a number or a type, so a filter on
    // either matches nothing; a plain search just loses the number term and runs as it always did.
    if (usesLeadRefColumn) return { rows: [], total: 0, page, limit };
    return listLeadsWithCount(org_id, filters, client_id, { ...options, noLeadRef: true });
  }
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  // Tag each row so the list can badge inbound leads without a second lookup.
  const rows = (data ?? []).map((r) => {
    // The follow-up embed is only a join key — never leak it into the lead payload (or the CSV export).
    const { crm_activities: _embed, ...lead } = r as unknown as Lead & { crm_activities?: unknown };
    const sid = (lead as { source_id?: string | null }).source_id;
    return { ...(lead as Lead), is_inbound: !!sid && inboundSet.has(sid) };
  });
  return { rows, total: count ?? 0, page, limit };
}

/**
 * "Stuck" leads — open leads whose stage hasn't moved in N days. Drives the
 * SLA aging dashboard so reps can see what's stalling. Excludes terminal
 * statuses (converted / lost / unqualified) because those are intentionally
 * not moving.
 */
export async function listStuckLeads(
  org_id: string,
  days: number,
  client_id: string | null = null,
  options: { strictClient?: boolean } = {},
) {
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  let q = supabaseAdmin.from('crm_leads').select('*')
    .eq('org_id', org_id)
    .is('deleted_at', null)
    .in('status', ['new', 'working', 'nurturing', 'qualified'])
    .lt('stage_changed_at', cutoff);
  if (client_id) {
    q = options.strictClient
      ? q.eq('client_id', client_id)
      : q.or(`client_id.is.null,client_id.eq.${client_id}`);
  }
  q = q.order('stage_changed_at', { ascending: true }).limit(200);
  const { data, error } = await q;
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  return (data ?? []) as Lead[];
}

/**
 * Toggle a lead's "important" star. Stored as a reserved key in the existing
 * custom_fields jsonb (`__important`) rather than a new column, so it needs no
 * schema migration. The key can't collide with an admin-defined custom field
 * (those must match /^[a-z].../ — a leading underscore is impossible), and we
 * write it with a raw read-modify-write so the custom-field validator (which
 * would strip an unknown key) is bypassed. Org-scoped; visibility-scoped by
 * client. Returns the new state.
 */
export async function setLeadImportant(
  org_id: string,
  id: string,
  important: boolean,
  client_id: string | null = null,
): Promise<{ id: string; important: boolean }> {
  let sel = supabaseAdmin.from('crm_leads')
    .select('id, custom_fields')
    .eq('id', id).eq('org_id', org_id).is('deleted_at', null);
  if (client_id) sel = sel.or(`client_id.is.null,client_id.eq.${client_id}`);
  const { data: row, error: selErr } = await sel.maybeSingle();
  if (selErr) throw new AppError(500, selErr.message, 'DB_ERROR');
  if (!row) throw new AppError(404, 'Lead not found', 'NOT_FOUND');

  const cf = { ...(((row as { custom_fields?: Record<string, unknown> }).custom_fields) || {}) };
  if (important) cf.__important = true; else delete cf.__important;

  const { error: updErr } = await supabaseAdmin.from('crm_leads')
    .update({ custom_fields: cf })
    .eq('id', id).eq('org_id', org_id);
  if (updErr) throw new AppError(500, updErr.message, 'DB_ERROR');
  return { id, important };
}

export async function getLead(org_id: string, id: string) {
  const { data, error } = await supabaseAdmin.from('crm_leads').select('*')
    .eq('org_id', org_id).eq('id', id).is('deleted_at', null).single();
  if (error) throw new AppError(404, 'Lead not found', 'NOT_FOUND');
  return data as Lead;
}

export async function updateLead(org_id: string, id: string, payload: Partial<Lead>, user_id?: string) {
  const before = await getLead(org_id, id);
  const leadClientId = (before as { client_id?: string | null }).client_id ?? null;

  // Validate the incoming status against the client's configured set (or the
  // built-in set). No-op when the PATCH doesn't touch status.
  await assertValidLeadStatus(org_id, leadClientId, payload.status as string | undefined, false);

  // Same coercion/validation pass as createLead. Skipped when the PATCH
  // doesn't touch custom_fields at all (no defs lookup needed). Merges
  // the incoming blob into the existing one so formula stamping has
  // every column it might reference, then writes back the merged result.
  if (payload.custom_fields !== undefined) {
    const beforeCf = (asRow(before).custom_fields as Record<string, unknown> | null | undefined) ?? {};
    const merged = { ...beforeCf, ...payload.custom_fields };
    payload.custom_fields = await validateAndStampCustomFields(
      org_id, (before as { client_id?: string | null }).client_id ?? null, 'lead', merged,
    );
    // Shape the free-form sample-invoice number list (Spark & Ray) — tenant-
    // agnostic, no-op unless the key is present. See normalizeSampleInvoicesField.
    payload.custom_fields = normalizeSampleInvoicesField(payload.custom_fields);
  }

  // Terminal/"disqualified" states — the client's own is_lost statuses when a
  // custom set is configured, else the built-in unqualified/lost pair.
  const DISQUALIFIED_STATES = await disqualifiedStatesFor(org_id, leadClientId);
  const nowIso = new Date().toISOString();
  const enteringDisqualified =
    payload.status !== undefined
    && DISQUALIFIED_STATES.has(payload.status as string)
    && !DISQUALIFIED_STATES.has(before.status as string);

  const update: Record<string, unknown> = {
    ...payload,
    updated_by: user_id ?? null,
    updated_at: nowIso,
  };
  // The lead number is read-only: no caller (route, merge, import, KINI) can change or clear it through an update.
  delete update.ref_no;
  if (enteringDisqualified && asRow(before).disqualified_at == null) {
    update.disqualified_at = nowIso;
  }
  // DPDP §9 — keep the minor flag in sync when DOB is edited.
  if ((payload as any).date_of_birth !== undefined) {
    update.is_minor = isMinor((payload as any).date_of_birth as string | null | undefined);
  }

  if (payload.status !== undefined && payload.status !== before.status) {
    update.stage_changed_at = nowIso;
  }

  let { data, error } = await supabaseAdmin.from('crm_leads')
    .update(update).eq('org_id', org_id).eq('id', id).select('*').single();
  // lead_type only exists after migration_lead_ref_and_type.sql: on an unmigrated tenant save the rest of the edit.
  if (error && 'lead_type' in update && isUndefinedColumn(error) && blamesOptional(error, ['lead_type'])) {
    logger.warn({ leadId: id, err: error.message }, 'leads: lead_type column missing in this database, saving the edit without it');
    ({ data, error } = await supabaseAdmin.from('crm_leads')
      .update(withoutKeys(update, ['lead_type'])).eq('org_id', org_id).eq('id', id).select('*').single());
  }
  if (error) throw new AppError(500, error.message, 'DB_ERROR');

  if (before.status !== data.status) {
    await supabaseAdmin.from('crm_lead_history').insert({
      lead_id: id, org_id, field: 'status',
      old_value: before.status, new_value: data.status, changed_by: user_id ?? null,
    });

    if (enteringDisqualified) {
      const reason =
        asRow(payload).lost_reason
        ?? asRow(data).lost_reason
        ?? null;
      await supabaseAdmin.from('crm_lead_history').insert({
        lead_id: id, org_id, field: 'disqualified',
        old_value: before.status, new_value: { status: data.status, lost_reason: reason },
        changed_by: user_id ?? null,
      });
    }
  }

  if (before.status !== data.status) {
    automations.fireForTrigger('lead_status_changed', {
      org_id, user_id, entity: 'lead', entity_id: id,
      data: { lead: data, before, after: data, old_status: before.status, new_status: data.status, client_id: data.client_id },
    }).catch(() => {});
    if (enteringDisqualified) {
      automations.fireForTrigger('lead_disqualified', {
        org_id, user_id, entity: 'lead', entity_id: id,
        data: { lead: data, lost_reason: asRow(data).lost_reason ?? null, client_id: data.client_id },
      }).catch(() => {});
    }
  }

  const beforeStage = asRow(before).lifecycle_stage;
  const afterStage  = asRow(data).lifecycle_stage;
  if (beforeStage !== afterStage) {
    await supabaseAdmin.from('crm_lead_history').insert({
      lead_id: id, org_id, field: 'lifecycle_stage',
      old_value: beforeStage, new_value: afterStage, changed_by: user_id ?? null,
    });
    automations.fireForTrigger('lead_lifecycle_stage_changed', {
      org_id, user_id, entity: 'lead', entity_id: id,
      data: { lead: data, old_stage: beforeStage, new_stage: afterStage, client_id: data.client_id },
    }).catch(() => {});
  }

  if (before.owner_id !== data.owner_id) {
    await supabaseAdmin.from('crm_lead_history').insert({
      lead_id: id, org_id, field: 'owner_id',
      old_value: before.owner_id, new_value: data.owner_id, changed_by: user_id ?? null,
    });
    automations.fireForTrigger('lead_owner_changed', {
      org_id, user_id, entity: 'lead', entity_id: id,
      data: { lead: data, old_owner_id: before.owner_id, new_owner_id: data.owner_id, client_id: data.client_id },
    }).catch(() => {});
    // Tell the new owner the lead is now theirs (unless they reassigned it to themselves).
    if (data.owner_id && data.owner_id !== (user_id ?? null)) {
      notify({ orgId: org_id, userId: data.owner_id, kind: 'lead_assigned',
        title: 'Lead assigned to you',
        body: `${leadDisplayName(data)} was assigned to you.`,
        data: { lead_id: id } });
    }
  }

  // Universal "next follow-up" — keep the linked reminder activity in sync
  // whenever the date is set/changed/cleared. Best-effort; never fails the update.
  syncNextFollowUpReminder({
    org_id, user_id, lead: data as Record<string, unknown>,
    previousDueAt: (before as { next_follow_up_at?: string | null }).next_follow_up_at ?? null,
  }).catch(() => {});

  // Any update to a lead refreshes its AI intelligence. Recompute the heuristic
  // score SYNCHRONOUSLY from the updated row so the response we return already
  // carries the new score / grade / breakdown (the UI folds this straight in, so
  // the score reflects the edit immediately — no manual "Re-score"). Invalidate
  // the cached next-best-action (next_action_updated_at = null) so the next NBA
  // read is derived from the updated lead. The profile-field LLM rerank stays
  // fire-and-forget (a ±15 polish, one Anthropic call). Scoring is wrapped so a
  // hiccup can never fail or slow the update itself.
  try {
    const result = await scoring.computeUnifiedScore(
      org_id, (data as any).client_id ?? null, data as Lead, { skipEngagement: false },
    );
    const scored = {
      score: result.score,
      score_grade: result.grade,
      score_breakdown: result.breakdown,
      score_updated_at: new Date().toISOString(),
      next_action_updated_at: null as string | null,
    };
    await supabaseAdmin.from('crm_leads').update(scored).eq('org_id', org_id).eq('id', id);
    Object.assign(data as Record<string, unknown>, scored);
  } catch { /* scoring must never break a lead update */ }

  const profileChanged = ['title','company','industry','country','source_id'].some(k =>
    asRow(payload)[k] !== undefined);
  if (profileChanged) {
    scoring.rerankLeadAsync(org_id, id).catch(() => {});
  }

  return data as Lead;
}

export async function deleteLead(org_id: string, id: string) {
  const { error } = await supabaseAdmin.from('crm_leads')
    .update({ deleted_at: new Date().toISOString() }).eq('org_id', org_id).eq('id', id);
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
}

export async function rescoreLead(org_id: string, id: string, opts: { skipLlmRerank?: boolean } = {}) {
  const lead = await getLead(org_id, id);
  // v2 path — pulls real engagement signals from crm_activities +
  // crm_lead_updates so a hot lead with recent WhatsApp / call traffic
  // gets the engagement credit the v1 heuristic was blind to.
  const result = await scoring.computeUnifiedScore(
    org_id, (lead as any).client_id ?? null, lead, { skipEngagement: false },
  );
  // grade is computed inside computeUnifiedScore but the existing
  // crm_leads schema also has score_grade — keep it in sync so the list
  // view's grade chip matches the breakdown's grade.
  await supabaseAdmin.from('crm_leads').update({
    score: result.score,
    score_grade: result.grade,
    score_breakdown: result.breakdown,
    score_updated_at: new Date().toISOString(),
  }).eq('id', id).eq('org_id', org_id);
  await supabaseAdmin.from('crm_lead_scores').insert({
    lead_id: id, org_id, score: result.score, grade: result.grade,
    model: result.breakdown.model || 'heuristic_v2', breakdown: result.breakdown,
  });
  // Async LLM rerank — one Anthropic call per lead (was the crm-rescore-lead
  // edge function, now in-process). SKIPPED on the daily bulk sweep
  // (rescore-all-leads): that path only needs the cheap heuristic refresh, and
  // firing the paid rerank for every non-terminal lead each morning was the
  // 02:00 UTC / 7:30 AM IST spend spike on the shared Anthropic key. The rerank
  // stays on for on-demand single-lead events (create / profile update /
  // manual rescore), which call rescoreLead with no opts.
  if (!opts.skipLlmRerank) scoring.rerankLeadAsync(org_id, id).catch(() => {});
  return { score: result.score, breakdown: result.breakdown, grade: result.grade };
}

/**
 * Keep a lead's AI intelligence in step with any change to it: recompute and
 * persist the heuristic score (live `crm_leads` columns only — NO
 * `crm_lead_scores` history row, so frequent edits don't bloat the score log)
 * and invalidate the cached next-best-action so it is recomputed on the next
 * read. Best-effort and fire-and-forget: wrapped so a scoring hiccup can never
 * fail or slow the mutation that triggered it.
 *
 * `updateLead` recomputes inline (so it can return the fresh score on the row);
 * the status-transition and lead-note paths call this instead.
 */
export async function recomputeLeadIntelligence(
  org_id: string, id: string, opts: { llmRerank?: boolean } = {},
): Promise<void> {
  try {
    const lead = await getLead(org_id, id);
    const result = await scoring.computeUnifiedScore(
      org_id, (lead as any).client_id ?? null, lead, { skipEngagement: false },
    );
    await supabaseAdmin.from('crm_leads').update({
      score: result.score,
      score_grade: result.grade,
      score_breakdown: result.breakdown,
      score_updated_at: new Date().toISOString(),
      next_action_updated_at: null,
    }).eq('org_id', org_id).eq('id', id);
    if (opts.llmRerank) scoring.rerankLeadAsync(org_id, id).catch(() => {});
  } catch { /* best-effort — never break the mutation that triggered this */ }
}

// ── Bulk rescore ────────────────────────────────────────────────────────────
// Shared engine behind BOTH the daily cron sweep (/api/v1/cron/
// rescore-all-leads-now) and the authenticated "Update all scores" button
// (POST /api/v1/crm/leads/rescore-all). Recomputes the scoring-v2 heuristic for
// every non-terminal lead in scope. The per-lead LLM rerank is SKIPPED by
// default (skipLlmRerank) — reranking a whole tenant's lead set is a paid
// Anthropic call per lead and only makes sense for on-demand single-lead events.
//
// One guard for both callers: a manual click can't collide with the 02:00 sweep
// (or a second click), which would double the DB write load and race the
// per-lead score_updated_at stamps.
let rescoreAllRunning = false;
export function isRescoreAllRunning(): boolean { return rescoreAllRunning; }

export interface RescoreAllOptions {
  org_id?: string;
  client_id?: string | null;
  batchSize?: number;
  maxBatches?: number;
  skipLlmRerank?: boolean;
}

/**
 * Run a full non-terminal-lead rescore for the given scope. Long-running
 * (per-lead heuristic + engagement fetch), so callers launch it DETACHED and
 * return 202 — do not await this in a request handler. Idempotent: re-running
 * just overwrites with the same heuristic result. Returns final counts.
 */
export async function runRescoreAllLeads(opts: RescoreAllOptions): Promise<{ processed: number; failed: number }> {
  const batchSize = Math.min(500, Math.max(10, Number(opts.batchSize) || 100));
  const maxBatches = Math.min(500, Math.max(1, Number(opts.maxBatches) || 50));
  const skipLlmRerank = opts.skipLlmRerank !== false; // default true
  let processed = 0;
  let failed = 0;
  let lastId: string | null = null;
  rescoreAllRunning = true;
  try {
    for (let i = 0; i < maxBatches; i++) {
      let q = supabaseAdmin.from('crm_leads')
        .select('id, org_id')
        .is('deleted_at', null)
        .neq('status', 'converted')
        .neq('status', 'unqualified')
        .neq('status', 'lost')
        .order('id', { ascending: true })
        .limit(batchSize);
      if (opts.org_id) q = q.eq('org_id', opts.org_id);
      if (opts.client_id) q = q.eq('client_id', opts.client_id);
      if (lastId) q = q.gt('id', lastId);

      const { data: rows, error } = await q;
      if (error) { logger.error(`[rescore-all] query failed: ${error.message}`); break; }
      if (!rows || rows.length === 0) break;

      for (const row of rows) {
        try {
          await rescoreLead(row.org_id, row.id, { skipLlmRerank });
          processed += 1;
        } catch (e: any) {
          failed += 1;
          logger.warn(`[rescore-all] rescore failed for ${row.id}: ${e?.message || e}`);
        }
      }
      lastId = rows[rows.length - 1].id;
      if (rows.length < batchSize) break;
    }
  } finally {
    rescoreAllRunning = false;
  }
  logger.info(`[rescore-all] complete: org=${opts.org_id ?? 'ALL'} client=${opts.client_id ?? 'ALL'} processed=${processed} failed=${failed}`);
  return { processed, failed };
}

/**
 * Mark a lead as won (status=converted, lifecycle_stage=customer) without
 * spawning Account+Contact+Deal records.
 *
 * Distinct from convertLead() which is the "full conversion" path that
 * creates downstream entities. markLeadAsWon() is the lightweight close-
 * the-loop path used by mobile + dashboard lead detail screens when the
 * rep just wants to flag the win + capture an optional reason. Reports
 * key on (status='converted' AND won_reason IS NOT NULL) to distinguish
 * "marked won" from "fully converted".
 *
 * Stamps won_reason / won_at on the lead row, writes a crm_lead_history
 * audit record, and fires the 'lead_converted' automation trigger so
 * downstream workflows (Slack alerts, follow-up tasks) still react.
 *
 * Graceful fallback: if the deployment hasn't run the won_reason / won_at
 * migration yet, retries with just status + lifecycle_stage and stashes
 * the reason into notes — so the action still succeeds on older DBs.
 */
export async function markLeadAsWon(
  org_id: string,
  id: string,
  reason?: string | null,
  user_id?: string,
): Promise<Lead> {
  const before = await getLead(org_id, id);

  const nowIso = new Date().toISOString();
  const coreUpdate: Record<string, unknown> = {
    status: 'converted',
    lifecycle_stage: 'customer',
    stage_changed_at: nowIso,
    updated_by: user_id ?? null,
    updated_at: nowIso,
  };
  const richUpdate = { ...coreUpdate, won_reason: reason ?? null, won_at: nowIso };

  let data: Lead;
  const richResult = await supabaseAdmin.from('crm_leads')
    .update(richUpdate).eq('org_id', org_id).eq('id', id).select('*').single();

  if (richResult.error) {
    const code = asRow(richResult.error).code as string | undefined;
    const msg  = (richResult.error.message ?? '').toLowerCase();
    const isMissingColumn =
      code === '42703' ||
      (msg.includes('column') && (msg.includes('won_reason') || msg.includes('won_at')));

    if (isMissingColumn) {
      // Older deployment without won_reason/won_at — stash reason into notes.
      const fallback: Record<string, unknown> = { ...coreUpdate };
      if (reason) fallback.notes = `Won reason: ${reason}`;
      const fallbackResult = await supabaseAdmin.from('crm_leads')
        .update(fallback).eq('org_id', org_id).eq('id', id).select('*').single();
      if (fallbackResult.error) throw new AppError(500, fallbackResult.error.message, 'DB_ERROR');
      data = fallbackResult.data as Lead;
    } else {
      throw new AppError(500, richResult.error.message, 'DB_ERROR');
    }
  } else {
    data = richResult.data as Lead;
  }

  if (before.status !== 'converted') {
    await supabaseAdmin.from('crm_lead_history').insert({
      lead_id: id,
      org_id,
      field: 'status',
      old_value: before.status,
      new_value: 'converted',
      changed_by: user_id ?? null,
    });
  }

  automations.fireForTrigger('lead_converted', {
    org_id, user_id, entity: 'lead', entity_id: id,
    data: { lead: data, won_reason: reason ?? null, client_id: asRow(data).client_id },
  }).catch(() => {});

  // Won is a status change — refresh score + NBA (fire-and-forget).
  void recomputeLeadIntelligence(org_id, id);

  return data;
}

// Public / free email providers. A contact's personal inbox domain (gmail,
// yahoo, …) is shared by unrelated companies, so it must NEVER become an
// account's unique domain — otherwise the second lead with a gmail address
// collides on the ux_crm_accounts_org_domain unique index and lead→deal
// conversion fails. For these we store no account domain.
const FREE_EMAIL_DOMAINS = new Set<string>([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.in', 'yahoo.in', 'ymail.com',
  'rocketmail.com', 'hotmail.com', 'hotmail.co.uk', 'outlook.com', 'live.com', 'msn.com',
  'icloud.com', 'me.com', 'mac.com', 'aol.com', 'protonmail.com', 'proton.me',
  'rediffmail.com', 'rediff.com', 'zoho.com', 'zohomail.com', 'gmx.com', 'mail.com',
  'yandex.com', 'ymail.in',
]);

// Map the unified-score result to the LeadScore shape the apps decode. iOS AND
// Android both expect `lead_id`, `score`, `band`, and `breakdown` as an ARRAY of
// factor objects; the raw rescore result exposes `breakdown` as an object with
// no `lead_id`, which made the iOS Codable throw "keyNotFound: lead_id" (and
// left Android's breakdown list null). This returns a superset object so the
// iOS, Android and web LeadScore models each find the keys they read.
const SCORE_META_KEYS = new Set([
  'total', 'base', 'llm_adjustment', 'llm_reasons', 'llm_reason', 'llm_confidence',
  'model', 'version', 'grade', 'score',
]);
function gradeToBand(grade?: string | null): string {
  switch (String(grade || '').toUpperCase()) {
    case 'A': return 'hot';
    case 'B': case 'C': return 'warm';
    case 'D': return 'cold';
    default: return 'warm';
  }
}
export function toLeadScoreResponse(
  lead_id: string,
  out: { score: number; grade?: string | null; breakdown?: unknown },
) {
  const b = (out.breakdown && typeof out.breakdown === 'object'
    ? out.breakdown : {}) as Record<string, unknown>;
  const factors = Object.entries(b)
    .filter(([k, v]) => typeof v === 'number' && !SCORE_META_KEYS.has(k))
    .sort((a, c) => (c[1] as number) - (a[1] as number))
    .map(([factor, points]) => ({
      factor,
      points: points as number,        // iOS ScoreBreakdown.points
      weight: points as number,        // Android/web weight
      contribution: points as number,  // Android/web contribution
      rationale: null as string | null,    // iOS optional
      description: null as string | null,  // Android optional
    }));
  const reasoning = typeof b.llm_reason === 'string' ? (b.llm_reason as string)
    : typeof b.llm_reasons === 'string' ? (b.llm_reasons as string) : null;
  const now = new Date().toISOString();
  return {
    lead_id,
    score: out.score,
    grade: out.grade ?? null,
    band: gradeToBand(out.grade),
    breakdown: factors, // iOS + Android read `breakdown` (array)
    factors,            // web LeadScore reads `factors`
    reasoning,
    computed_at: now,   // iOS
    generated_at: now,  // web
    updated_at: now,    // Android
  };
}

export async function convertLead(org_id: string, id: string, opts: {
  create_deal?: boolean; deal_name?: string; deal_amount?: number;
  deal_volume_kg?: number; deal_product_id?: string;
  // Multi-product deal lines. Each row carries the product, the pieces
  // and/or kg the rep entered, and the computed subtotal. If present,
  // overrides the single-product fields above.
  deal_line_items?: Array<{ product_id?: string; pieces?: number; volume_kg?: number; subtotal?: number }>;
  // Full product basket captured in the Convert dialog (Kaiyo moves Products of
  // Interest off the lead form). Overlaid onto the lead's custom_fields below so
  // the amount/volume/mirror logic sources from it and it lands on the deal.
  deal_product_lines?: Array<{ product_id?: string; quantity?: number; measuring_unit?: string; estimated_amount?: number }>;
  pipeline_id?: string; stage_id?: string;
}, user_id?: string) {
  const lead = await getLead(org_id, id);
  if (lead.status === 'converted') throw new AppError(400, 'Lead already converted', 'ALREADY_CONVERTED');

  // Convert-dialog product basket (Kaiyo): treat it as the lead's product_lines
  // so every downstream read (amount fast/slow path, volume, deal mirror) uses
  // it without threading a second source through each branch.
  if (Array.isArray(opts.deal_product_lines) && opts.deal_product_lines.length > 0) {
    const cf = ((lead as { custom_fields?: Record<string, unknown> | null }).custom_fields ?? {}) as Record<string, unknown>;
    const basket = opts.deal_product_lines.reduce((s, l) => s + (Number(l.estimated_amount) || 0), 0);
    (lead as { custom_fields?: Record<string, unknown> | null }).custom_fields = {
      ...cf,
      product_lines: opts.deal_product_lines,
      ...(basket > 0 ? { estimated_amount: Math.round(basket * 100) / 100 } : {}),
    };
  }

  // Convert inherits the source lead's client_id onto every downstream
  // record (account, contact, deal). Without this, the new rows land with
  // client_id=null and the strict client scoping in crm.routes.ts hides
  // them from the user who just created them — looked exactly like
  // "convert did nothing" because they vanished from the filtered list.
  const leadClientId = (lead.client_id ?? null) as string | null;

  let account_id: string | null = null;
  if (lead.company) {
    // Only a corporate email domain identifies an account. Personal/free
    // providers (gmail, yahoo, …) are shared by unrelated companies, so we
    // store no domain for them — otherwise the account insert collides on the
    // ux_crm_accounts_org_domain unique index (the reported convert error).
    const rawDomain = lead.email?.split('@')[1]?.trim().toLowerCase() || null;
    const domain = rawDomain && !FREE_EMAIL_DOMAINS.has(rawDomain) ? rawDomain : null;

    // Reuse an existing account: first by name, then by corporate domain when
    // we have one (so two leads at the same company converge on one account
    // and never trip the unique domain index).
    let existingId: string | null = null;
    {
      const { data } = await supabaseAdmin.from('crm_accounts').select('id')
        .eq('org_id', org_id).eq('name', lead.company).is('deleted_at', null).maybeSingle();
      existingId = data?.id ?? null;
    }
    if (!existingId && domain) {
      const { data } = await supabaseAdmin.from('crm_accounts').select('id')
        .eq('org_id', org_id).eq('domain', domain).is('deleted_at', null).maybeSingle();
      existingId = data?.id ?? null;
    }
    if (existingId) {
      account_id = existingId;
    } else {
      const { data: acc, error: accErr } = await supabaseAdmin.from('crm_accounts').insert({
        org_id, client_id: leadClientId,
        name: lead.company, domain, industry: lead.industry, owner_id: lead.owner_id,
        created_by: user_id ?? null,
      }).select('id').single();
      if (accErr) {
        // A concurrent convert, or an account already holds this corporate
        // domain under a different name: recover by reusing it rather than
        // surfacing a raw unique-constraint error to the app.
        if ((accErr as { code?: string }).code === '23505' && domain) {
          const { data: dup } = await supabaseAdmin.from('crm_accounts').select('id')
            .eq('org_id', org_id).eq('domain', domain).order('deleted_at', { ascending: true, nullsFirst: true })
            .limit(1).maybeSingle();
          if (dup?.id) account_id = dup.id;
          else throw new AppError(500, accErr.message, 'DB_ERROR');
        } else {
          throw new AppError(500, accErr.message, 'DB_ERROR');
        }
      } else {
        account_id = acc.id;
      }
    }
  }

  let contact_id: string | null = null;
  if (lead.email) {
    const { data: existingContact } = await supabaseAdmin.from('crm_contacts').select('id')
      .eq('org_id', org_id).eq('email', lead.email).is('deleted_at', null).maybeSingle();
    if (existingContact?.id) {
      contact_id = existingContact.id;
    } else {
      const { data: c, error: cErr } = await supabaseAdmin.from('crm_contacts').insert({
        org_id, client_id: leadClientId, account_id,
        first_name: lead.first_name, last_name: lead.last_name, email: lead.email,
        phone: lead.phone, title: lead.title, owner_id: lead.owner_id,
        created_by: user_id ?? null,
      }).select('id').single();
      if (cErr) throw new AppError(500, cErr.message, 'DB_ERROR');
      contact_id = c.id;
    }
  }

  let deal_id: string | null = null;
  if (opts.create_deal !== false) {
    // Client-aware pipeline resolution. Pass the lead's client_id so
    // tenants with a client-specific default (e.g. Tata Tiscon's
    // "Home Construction Pipeline") get THEIR default, not the
    // org-wide one. Previously the helper assumed only one
    // `is_default=true` row per org and crashed with
    // "No default pipeline configured" when both existed.
    const pipeline_id = opts.pipeline_id || await getDefaultPipelineId(org_id, leadClientId);
    const stage_id = opts.stage_id || await getFirstOpenStageId(pipeline_id);

    let amount = opts.deal_amount ?? 0;
    let totalVolumeKg: number | null = null;
    let lineItemsForCustomFields: Array<Record<string, unknown>> | null = null;

    // Multi-product path. Fetch the referenced products once, build the
    // canonical line-items array (with resolved name/price/weight so
    // future renderers don't have to re-query), and sum into the deal
    // total. Overrides the single-product fields when present.
    if (opts.deal_line_items && opts.deal_line_items.length > 0) {
      // Drop rows that came in without a product_id — the validator
      // marks the field optional so a half-filled row can sneak through.
      const validLines = opts.deal_line_items.filter((l): l is { product_id: string; pieces?: number; volume_kg?: number; subtotal?: number } => !!l.product_id);
      const productIds = Array.from(new Set(validLines.map((l) => l.product_id)));
      const { data: products } = productIds.length
        ? await supabaseAdmin.from('crm_products')
            .select('id, name, price, weight_kg')
            .eq('org_id', org_id)
            .in('id', productIds)
        : { data: [] as any[] };
      const byId = new Map((products ?? []).map((p: any) => [p.id, p]));
      const computed = validLines.map((l) => {
        const p = byId.get(l.product_id) as any;
        const price = Number(p?.price ?? 0);
        const weightKg = Number(p?.weight_kg ?? 0);
        const pieces = Number(l.pieces ?? 0);
        // Prefer pieces → derive kg + subtotal so the math is identical
        // to what the frontend showed. Fall back to client-provided kg
        // when pieces isn't supplied (legacy callers).
        const kg = pieces > 0 ? pieces * weightKg : Number(l.volume_kg ?? 0);
        const subtotal = Number(l.subtotal ?? (pieces > 0 ? pieces * price : (weightKg > 0 ? (kg / weightKg) * price : 0)));
        return {
          product_id: l.product_id,
          product_name: p?.name ?? null,
          unit_price: price,
          unit_weight_kg: weightKg,
          pieces,
          volume_kg: Math.round(kg * 100) / 100,
          subtotal: Math.round(subtotal),
        };
      });
      const totalAmount = computed.reduce((s, r) => s + (r.subtotal || 0), 0);
      const totalKg     = computed.reduce((s, r) => s + (r.volume_kg || 0), 0);
      if (totalAmount > 0) amount = totalAmount;
      totalVolumeKg = Math.round(totalKg * 100) / 100;
      lineItemsForCustomFields = computed;
    } else if ((amount == null || amount === 0) && opts.deal_volume_kg && opts.deal_product_id) {
      const { data: product } = await supabaseAdmin.from('crm_products')
        .select('price, weight_kg').eq('id', opts.deal_product_id).eq('org_id', org_id).maybeSingle();
      if (product?.price && product?.weight_kg) {
        const ppk = Number(product.price) / Number(product.weight_kg);
        amount = Math.round(Number(opts.deal_volume_kg) * ppk);
      }
    }

    // ── SRS TATA Steel: deal amount = value of the interested product ──
    // The mobile convert flow sends NO amount for this tenant (the options
    // sheet is bypassed), so the deal would otherwise land at 0. Derive it
    // from the lead's captured Product Interested + Quantity as the LIVE
    // product value: unit price × quantity, unit-aware —
    //   • pieces / blank unit → price × quantity
    //   • kg                  → (price ÷ weight_kg) × quantity           (per-kg price × kg)
    //   • tonne               → (price ÷ weight_kg) × quantity × 1000    (per-kg price × kg)
    // Runs BEFORE the estimated_amount fallback below so the live product
    // price wins over any stale cached basket total. Scoped to Tata so no
    // other tenant's convert behaviour changes.
    // BMW is the second steel-dealer tenant (TMT dealer, same product-basket
    // deal workflow as SRS/Tata), so it gets the identical amount derivation.
    // Steel-dealer detection (the hardcoded SRS/BMW set OR the data-driven
    // `steel_dealer_deal_amount` client flag, e.g. PASA) now lives in one
    // place — src/lib/steelDealer.ts — so this convert-amount derivation and
    // the deals volume summary stay in sync. SRS/BMW behaviour is unchanged.
    const isSteelDealer = await isSteelDealerClient(leadClientId);
    if (isSteelDealer && (amount == null || amount === 0)) {
      const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const cf = (lead as { custom_fields?: Record<string, unknown> | null }).custom_fields ?? {};
      const rawLines = (cf as Record<string, unknown>).product_lines;
      const lines: Array<{ product_id?: string; quantity?: unknown; measuring_unit?: unknown }> =
        Array.isArray(rawLines)
          ? (rawLines as Array<Record<string, unknown>>).map((r) => ({
              product_id: typeof r.product_id === 'string' ? r.product_id : undefined,
              quantity: r.quantity,
              measuring_unit: r.measuring_unit,
            }))
          : (typeof (cf as Record<string, unknown>).product_interested === 'string'
              ? [{
                  product_id: (cf as Record<string, unknown>).product_interested as string,
                  quantity: (cf as Record<string, unknown>).quantity,
                  measuring_unit: (cf as Record<string, unknown>).measuring_unit,
                }]
              : []);
      const ids = Array.from(new Set(
        lines.map((l) => l.product_id).filter((x): x is string => typeof x === 'string' && UUID_RE.test(x)),
      ));
      if (ids.length > 0) {
        const { data: prods } = await supabaseAdmin.from('crm_products')
          .select('id, price, weight_kg')
          .eq('org_id', org_id)
          .in('id', ids);
        const byId = new Map((prods ?? []).map((p) => [p.id as string, p]));
        let total = 0;
        for (const l of lines) {
          if (!l.product_id) continue;
          const p = byId.get(l.product_id) as { price?: number | string | null; weight_kg?: number | string | null } | undefined;
          const price = Number(p?.price ?? 0);
          const qty = typeof l.quantity === 'number' ? l.quantity : Number(l.quantity ?? 0);
          if (!(price > 0) || !Number.isFinite(qty) || qty <= 0) continue;
          const unit = String(l.measuring_unit ?? '').trim().toLowerCase();
          const weight = Number(p?.weight_kg ?? 0);
          if ((unit === 'kg' || unit === 'tonne' || unit === 'tonnes' || unit === 'ton') && weight > 0) {
            const kg = unit === 'kg' ? qty : qty * 1000;   // tonne → kg
            total += (price / weight) * kg;
          } else {
            total += price * qty;                          // pieces / blank unit
          }
        }
        if (total > 0) amount = Math.round(total * 100) / 100;
      }
    }

    // Final fallback — pull the deal amount from the lead's
    // custom_fields.product_lines that the rep captured on the lead form.
    //
    // Fast path: the lead form already wrote the basket total to
    // custom_fields.estimated_amount whenever it persisted product_lines.
    // Trust it when present so we don't need to round-trip the products
    // table just to recompute the same number.
    //
    // Slow path: recompute from price + weight + quantity per line in
    // case the cached number was lost / never written / out-of-date.
    //
    //   amount = Σ (product.price / product.weight_kg) × (qty × unitFactor)
    //
    // unitFactor = 1 for kg, 1000 for tonne. Lines without a resolvable
    // product or non-positive numbers contribute 0.
    if (amount == null || amount === 0) {
      const leadCfFast = (lead as { custom_fields?: Record<string, unknown> | null }).custom_fields ?? {};
      const cachedTotal = (leadCfFast as Record<string, unknown>).estimated_amount;
      const cachedNum = typeof cachedTotal === 'number'
        ? cachedTotal
        : (typeof cachedTotal === 'string' ? Number(cachedTotal) : NaN);
      if (Number.isFinite(cachedNum) && cachedNum > 0) {
        amount = Math.round(cachedNum * 100) / 100;
      }
    }
    if (amount == null || amount === 0) {
      const leadCf = (lead as { custom_fields?: Record<string, unknown> | null }).custom_fields ?? {};
      const rawLines = (leadCf as Record<string, unknown>).product_lines;
      const lines: Array<{ product_id?: string; quantity?: unknown; measuring_unit?: unknown }> =
        Array.isArray(rawLines)
          ? (rawLines as Array<Record<string, unknown>>).map((r) => ({
              product_id: typeof r.product_id === 'string' ? r.product_id : undefined,
              quantity: r.quantity,
              measuring_unit: r.measuring_unit,
            }))
          : (typeof (leadCf as Record<string, unknown>).product_interested === 'string'
              ? [{
                  product_id: (leadCf as Record<string, unknown>).product_interested as string,
                  quantity: (leadCf as Record<string, unknown>).quantity,
                  measuring_unit: (leadCf as Record<string, unknown>).measuring_unit,
                }]
              : []);
      const lineProductIds = Array.from(new Set(
        lines.map((l) => l.product_id).filter((x): x is string => typeof x === 'string' && x.length > 0),
      ));
      if (lineProductIds.length > 0) {
        const { data: lineProducts } = await supabaseAdmin.from('crm_products')
          .select('id, price, weight_kg')
          .eq('org_id', org_id)
          .in('id', lineProductIds);
        const productById = new Map((lineProducts ?? []).map((p) => [p.id as string, p]));
        let basket = 0;
        for (const l of lines) {
          const pid = l.product_id;
          if (!pid) continue;
          const p = productById.get(pid) as { price?: number | string | null; weight_kg?: number | string | null } | undefined;
          const price = Number(p?.price ?? 0);
          const weight = Number(p?.weight_kg ?? 0);
          const qtyNum = typeof l.quantity === 'number' ? l.quantity : Number(l.quantity ?? 0);
          if (price <= 0 || weight <= 0 || !Number.isFinite(qtyNum) || qtyNum <= 0) continue;
          const unit = String(l.measuring_unit ?? '').trim().toLowerCase();
          const factor = unit === 'tonne' ? 1000 : 1;
          basket += (price / weight) * (qtyNum * factor);
        }
        if (basket > 0) amount = Math.round(basket * 100) / 100;
      }
    }

    const dealInsert: Record<string, unknown> = {
      org_id, client_id: leadClientId, pipeline_id, stage_id,
      // Deal name defaults to the lead's own name (no "Opportunity"
      // suffix) so a converted deal reads the same as the lead it came
      // from. Clients pass deal_name explicitly; this is the API fallback.
      name: opts.deal_name
        || [lead.first_name, lead.last_name].filter(Boolean).join(' ').trim()
        || lead.email || lead.company || 'New deal',
      account_id, primary_contact_id: contact_id, lead_id: id,
      amount, owner_id: lead.owner_id, source_id: lead.source_id,
      created_by: user_id ?? null,
    };
    // Mirror the lead's product_lines + derived basket weight onto the
    // deal at convert time so dashboard / analytics weight aggregations
    // read the volume off the deal row directly (instead of joining
    // back through the lead). Falls through when the lead used the old
    // single-product fields and totalVolumeKg is already set.
    const leadCfMirror = ((lead as { custom_fields?: Record<string, unknown> | null }).custom_fields ?? {}) as Record<string, unknown>;
    const leadLines = leadCfMirror.product_lines;
    let derivedVolumeKg: number | null = null;
    if (Array.isArray(leadLines)) {
      let sum = 0;
      for (const l of leadLines as Array<Record<string, unknown>>) {
        const qty = Number((l as Record<string, unknown>).quantity ?? 0);
        if (!Number.isFinite(qty) || qty <= 0) continue;
        const u = String((l as Record<string, unknown>).measuring_unit ?? '').trim().toLowerCase();
        sum += qty * (u === 'tonne' ? 1000 : 1);
      }
      if (sum > 0) derivedVolumeKg = Math.round(sum * 100) / 100;
    }
    const cfOut: Record<string, unknown> = {};
    if (lineItemsForCustomFields) cfOut.line_items = lineItemsForCustomFields;
    if (totalVolumeKg != null) cfOut.volume_kg = totalVolumeKg;
    else if (derivedVolumeKg != null) cfOut.volume_kg = derivedVolumeKg;
    if (Array.isArray(leadLines)) cfOut.product_lines = leadLines;
    // Carry the lead's Dealer lookup onto the deal so the deal detail,
    // listing, and CSV export show the dealer without joining back
    // through the lead. Without this, every converted deal had an empty
    // dealer even though the rep picked one on the lead form.
    const leadDealer = leadCfMirror.dealer;
    if (typeof leadDealer === 'string' && leadDealer.trim() !== '') cfOut.dealer = leadDealer;
    if (Object.keys(cfOut).length > 0) {
      dealInsert.custom_fields = cfOut;
    }
    const { data: deal, error: dErr } = await supabaseAdmin.from('crm_deals').insert(dealInsert)
      .select('id').single();
    if (dErr) throw new AppError(500, dErr.message, 'DB_ERROR');
    deal_id = deal.id;
  }

  const nowIso = new Date().toISOString();
  const leadUpdate: Record<string, unknown> = {
    status: 'converted',
    is_converted: true,
    lifecycle_stage: 'customer',
    converted_at: nowIso,
    converted_account_id: account_id, converted_contact_id: contact_id, converted_deal_id: deal_id,
    stage_changed_at: nowIso,
    updated_by: user_id ?? null,
  };
  // Persist the Convert-dialog product basket onto the (now converted) lead as
  // well. `lead.custom_fields` was overlaid with product_lines + estimated_amount
  // above, so writing it here means every existing display that reads the lead's
  // product_lines — the deal detail's Products card, analytics baskets — shows
  // the basket unchanged, even though it was captured at conversion rather than
  // on the lead form.
  if (Array.isArray(opts.deal_product_lines) && opts.deal_product_lines.length > 0) {
    leadUpdate.custom_fields = (lead as { custom_fields?: Record<string, unknown> | null }).custom_fields ?? {};
  }
  await supabaseAdmin.from('crm_leads').update(leadUpdate).eq('org_id', org_id).eq('id', id);

  automations.fireForTrigger('lead_converted', {
    org_id, user_id, entity: 'lead', entity_id: id,
    data: { lead, account_id, contact_id, deal_id, client_id: lead.client_id },
  }).catch(() => {});

  return { lead_id: id, account_id, contact_id, deal_id };
}

/**
 * Reopen a lead that was previously disqualified (lost/unqualified) or
 * converted. Flips the row back to 'working' and clears every
 * lifecycle-terminal field (lost_reason, disqualified_at, converted_*
 * FKs, is_converted, converted_at).
 */
export async function reopenLead(
  org_id: string,
  id: string,
  body: { reason?: string },
  user_id?: string,
) {
  const before = await getLead(org_id, id);

  if (before.status === 'working' || before.status === 'new') {
    throw new AppError(400, 'Lead is not disqualified or converted', 'LEAD_NOT_DISQUALIFIED');
  }

  const b = asRow(before);
  const previousState = {
    status: before.status,
    is_converted: b.is_converted ?? null,
    lifecycle_stage: b.lifecycle_stage ?? null,
    converted_account_id: b.converted_account_id ?? null,
    converted_contact_id: b.converted_contact_id ?? null,
    converted_deal_id: b.converted_deal_id ?? null,
    converted_at: b.converted_at ?? null,
    lost_reason: b.lost_reason ?? null,
    disqualified_at: b.disqualified_at ?? null,
  };

  const nowIso = new Date().toISOString();
  const wasCustomer = b.lifecycle_stage === 'customer';
  const update: Record<string, unknown> = {
    status: 'working',
    is_converted: false,
    converted_at: null,
    converted_account_id: null,
    converted_contact_id: null,
    converted_deal_id: null,
    lost_reason: null,
    disqualified_at: null,
    stage_changed_at: nowIso,
    updated_by: user_id ?? null,
    updated_at: nowIso,
  };
  if (wasCustomer) update.lifecycle_stage = 'sql';

  const { data, error } = await supabaseAdmin.from('crm_leads')
    .update(update).eq('org_id', org_id).eq('id', id).select('*').single();
  if (error) throw new AppError(500, error.message, 'DB_ERROR');

  await supabaseAdmin.from('crm_lead_history').insert({
    lead_id: id, org_id, field: 'reopened',
    old_value: previousState,
    new_value: { reason: body.reason ?? null },
    changed_by: user_id ?? null,
  });

  // Reactivating a lead brings it back into play — refresh score + NBA.
  void recomputeLeadIntelligence(org_id, id);

  return data as Lead;
}

/**
 * Pick the right pipeline for a lead conversion. Tenants can have
 * a client-specific default (`client_id = X AND is_default=true`)
 * AND an org-wide default (`client_id IS NULL AND is_default=true`)
 * at the same time. Old impl was a `.maybeSingle()` over
 * `is_default=true` which returned NULL when both existed and
 * threw "No default pipeline configured" — exactly the bug that
 * blocked conversions on Tata Tiscon.
 *
 * Resolution order (matches deals.service.ts:resolveDefaultPipeline):
 *   1. If client_id given, look for the client's own default
 *   2. Otherwise the org-wide default (client_id IS NULL, is_default)
 *   3. Otherwise the first active pipeline in the client/org scope
 *
 * Throws only when NO pipelines exist at all — that's a real
 * configuration error, not a resolution ambiguity.
 */
export async function getDefaultPipelineId(org_id: string, client_id: string | null = null): Promise<string> {
  let q = supabaseAdmin.from('crm_pipelines')
    .select('id, is_default, client_id, created_at')
    .eq('org_id', org_id).eq('is_active', true).is('deleted_at', null)
    .order('created_at', { ascending: true });
  // Eligible = org-wide (client_id NULL) pipelines plus this client's own.
  // When there's NO client scope (e.g. a super-admin whose leads carry
  // client_id = NULL), do NOT restrict to client_id IS NULL — fall back to
  // ANY active pipeline in the org, exactly like
  // deals.service.ts:resolveDefaultPipeline. The old `else` branch pinned
  // the query to client_id IS NULL and threw NO_PIPELINE whenever the org's
  // only live pipelines were client-pinned (org-wide ones deleted) — the
  // "but a pipeline is clearly active" bug.
  if (client_id) {
    q = q.or(`client_id.is.null,client_id.eq.${client_id}`);
  }
  const { data } = await q;
  const list = (data ?? []) as Array<{ id: string; is_default: boolean; client_id: string | null }>;
  if (list.length === 0) {
    throw new AppError(400, 'No pipeline configured for this org/client. Create one under CRM › Settings › Pipelines first.', 'NO_PIPELINE');
  }
  // Client-pinned default > org-wide default > first pipeline.
  const winner =
    list.find((p) => p.is_default && p.client_id)
    ?? list.find((p) => p.is_default)
    ?? list[0];
  return winner.id;
}

export async function getFirstOpenStageId(pipeline_id: string): Promise<string> {
  // Prefer the lowest-position stage explicitly tagged stage_type='open'.
  // Fall back to the lowest-position stage of any type if no 'open'
  // exists (some legacy pipelines were imported without stage_type).
  const { data: openStage } = await supabaseAdmin.from('crm_deal_stages').select('id')
    .eq('pipeline_id', pipeline_id).eq('stage_type', 'open').order('position').limit(1).maybeSingle();
  if (openStage?.id) return openStage.id;
  const { data: anyStage } = await supabaseAdmin.from('crm_deal_stages').select('id')
    .eq('pipeline_id', pipeline_id).order('position').limit(1).maybeSingle();
  if (anyStage?.id) return anyStage.id;
  throw new AppError(400, 'Selected pipeline has no stages. Add at least one stage under CRM › Settings › Pipelines.', 'NO_STAGE');
}

export async function listScoreHistory(org_id: string, lead_id: string) {
  const { data, error } = await supabaseAdmin.from('crm_lead_scores').select('*')
    .eq('org_id', org_id).eq('lead_id', lead_id).order('computed_at', { ascending: false }).limit(50);
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  return data;
}

export async function bulkAssign(org_id: string, lead_ids: string[], owner_id: string, user_id?: string) {
  if (lead_ids.length === 0) return { updated: 0 };

  const { data: before, error: beforeErr } = await supabaseAdmin.from('crm_leads')
    .select('id, owner_id').eq('org_id', org_id).in('id', lead_ids);
  if (beforeErr) throw new AppError(500, beforeErr.message, 'DB_ERROR');
  const prevByLead = new Map<string, string | null>(
    (before ?? []).map((r) => [r.id as string, (r.owner_id as string | null) ?? null]),
  );

  const { error } = await supabaseAdmin.from('crm_leads')
    .update({ owner_id, updated_by: user_id ?? null }).eq('org_id', org_id).in('id', lead_ids);
  if (error) throw new AppError(500, error.message, 'DB_ERROR');

  const historyRows = lead_ids
    .filter((lead_id) => prevByLead.get(lead_id) !== owner_id)
    .map((lead_id) => ({
      lead_id,
      org_id,
      field: 'owner_id',
      old_value: prevByLead.get(lead_id) ?? null,
      new_value: owner_id,
      changed_by: user_id ?? null,
    }));
  if (historyRows.length > 0) {
    await supabaseAdmin.from('crm_lead_history').insert(historyRows);
  }

  return { updated: lead_ids.length };
}

/**
 * Bulk tag/untag a set of leads. Per-lead merge (not a blind overwrite) since
 * each lead can carry a different existing tag set — add unions new tags in,
 * remove drops them, both applied in one pass when both are given.
 */
export async function bulkTag(
  org_id: string, lead_ids: string[], add: string[] = [], remove: string[] = [],
): Promise<{ updated: number }> {
  if (lead_ids.length === 0 || (add.length === 0 && remove.length === 0)) return { updated: 0 };
  const { data: before, error: beforeErr } = await supabaseAdmin.from('crm_leads')
    .select('id, tags').eq('org_id', org_id).in('id', lead_ids);
  if (beforeErr) throw new AppError(500, beforeErr.message, 'DB_ERROR');
  const removeSet = new Set(remove);
  await Promise.all((before ?? []).map(async (row) => {
    const existing = ((row as { tags?: string[] | null }).tags ?? []);
    const next = Array.from(new Set([...existing.filter((t) => !removeSet.has(t)), ...add]));
    await supabaseAdmin.from('crm_leads').update({ tags: next })
      .eq('org_id', org_id).eq('id', (row as { id: string }).id);
  }));
  return { updated: (before ?? []).length };
}

export interface BulkCoordinateRow {
  id?: string | null;
  email?: string | null;
  phone?: string | null;
  latitude: number;
  longitude: number;
}

/**
 * Backfill lat/long on existing leads in one shot. Each row is matched to a
 * lead by id (preferred), then email, then phone — all scoped to org_id so a
 * row can never touch another tenant's lead. Returns per-row outcome counts
 * so the dashboard uploader can show "geotagged 412, skipped 8".
 */
export async function bulkUpdateCoordinates(
  org_id: string,
  rows: BulkCoordinateRow[],
  user_id?: string,
): Promise<{ updated: number; skipped: number; errors: Array<{ row: number; reason: string }> }> {
  const errors: Array<{ row: number; reason: string }> = [];

  // Resolve id + email matches in bulk to keep round trips low; phone-only
  // rows (the rare fallback) are resolved individually via the dedup helper
  // so its last-10-digits normalisation applies.
  const idRows    = rows.filter((r) => r.id);
  const emailRows = rows.filter((r) => !r.id && r.email);

  const validIds = new Set<string>();
  if (idRows.length) {
    const ids = [...new Set(idRows.map((r) => r.id as string))];
    for (let i = 0; i < ids.length; i += 500) {
      const { data } = await supabaseAdmin.from('crm_leads')
        .select('id').eq('org_id', org_id).is('deleted_at', null).in('id', ids.slice(i, i + 500));
      for (const r of data ?? []) validIds.add(r.id as string);
    }
  }

  const emailToId = new Map<string, string>();
  if (emailRows.length) {
    const emails = [...new Set(emailRows.map((r) => (r.email as string).toLowerCase()))];
    for (let i = 0; i < emails.length; i += 500) {
      const { data } = await supabaseAdmin.from('crm_leads')
        .select('id, email').eq('org_id', org_id).is('deleted_at', null).in('email', emails.slice(i, i + 500));
      for (const r of data ?? []) {
        const key = String(r.email ?? '').toLowerCase();
        if (key && !emailToId.has(key)) emailToId.set(key, r.id as string);
      }
    }
  }

  // Resolve every row to a target lead id.
  const targets: Array<{ index: number; id: string; latitude: number; longitude: number }> = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    let id: string | null = null;
    if (r.id) {
      if (validIds.has(r.id)) id = r.id;
      else { errors.push({ row: i + 1, reason: `No lead with id ${r.id} in this org` }); continue; }
    } else if (r.email) {
      id = emailToId.get(r.email.toLowerCase()) ?? null;
      if (!id) { errors.push({ row: i + 1, reason: `No lead matched email ${r.email}` }); continue; }
    } else if (r.phone) {
      const dup = await dedup.findLeadByPhone(org_id, r.phone);
      if (!dup) { errors.push({ row: i + 1, reason: `No lead matched phone ${r.phone}` }); continue; }
      id = dup.id as string;
    } else {
      errors.push({ row: i + 1, reason: 'Row has no id, email, or phone' });
      continue;
    }
    targets.push({ index: i, id, latitude: r.latitude, longitude: r.longitude });
  }

  // Apply updates with bounded concurrency so a large backfill doesn't open
  // thousands of simultaneous connections.
  let updated = 0;
  const nowIso = new Date().toISOString();
  const CONCURRENCY = 20;
  for (let i = 0; i < targets.length; i += CONCURRENCY) {
    const batch = targets.slice(i, i + CONCURRENCY);
    const results = await Promise.all(batch.map(async (t) => {
      const { error } = await supabaseAdmin.from('crm_leads')
        .update({ latitude: t.latitude, longitude: t.longitude, updated_by: user_id ?? null, updated_at: nowIso })
        .eq('org_id', org_id).eq('id', t.id);
      return error ? { ok: false as const, index: t.index, msg: error.message } : { ok: true as const };
    }));
    for (const res of results) {
      if (res.ok) updated++;
      else errors.push({ row: res.index + 1, reason: res.msg });
    }
  }

  return { updated, skipped: rows.length - updated, errors };
}
