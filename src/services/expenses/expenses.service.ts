/**
 * Field Expense / Travel Claims — core service.
 *
 * A person files a claim with one or more lines (mileage / travel / food /
 * lodging / fuel / toll / misc), attaching a receipt photo to each. On submit
 * the claim:
 *   1. resolves the policy that governs the claimant (see policy.service) and is
 *      checked against its rules — caps, receipts, late or future dates. Under a
 *      "block" policy a violating claim cannot be submitted at all;
 *   2. gets a one-line AI approver brief, plus duplicate / GPS-mileage checks;
 *   3. is approved on the spot when the policy's auto-approve threshold allows,
 *      otherwise routes up the reporting line (users.supervisor_id), climbing to
 *      the next manager when the amount is over the policy's escalation limit.
 *
 * An approver can approve or reject the whole claim, or decide line by line.
 * Every rejection — of a claim or of a single line — must carry a remark; the
 * remark is stored on the claim / line / approval trail and sent to the claimant.
 * Approving only some lines is a partial approval: the claim pays out the
 * approved amount.
 *
 * AI is best-effort throughout, so a claim can always be filed and acted on even
 * when the model is unavailable.
 */
import { supabaseAdmin } from '../../lib/supabase';
import { AppError } from '../../utils';
import { logger } from '../../lib/logger';
import { AIService } from '../ai.service';
import { mileageFromTrail } from './mileage.service';
import { reconcileGpsKm } from './gpsDistance';
import { dayTravel } from '../travel.store';
import { isValidYmd } from '../attendanceRules.service';
import { notifyUsers } from '../notify';
import { Actor, isApprover } from './access';
import { isB2bClient } from '../../lib/b2bClients';
import {
  CATEGORIES, ExpensePolicy, PolicyViolation, canAutoApprove, createPolicy, evaluateAgainstPolicy, hasPolicyV2,
  listPolicies, policyUserOf, priorMonthSpend, resolvePolicy, resolvePolicyForUserId, toClientShape, updatePolicy,
} from './policy.service';
import { assertReceiptsOwned, signReceipt } from './receipts.service';
import { DbError, blamesOptional, carriesAny, dbFailure, isUndefinedColumn, missingColumn, withoutKeys } from './dbErrors';
import {
  ODOMETER_GPS_KEYS, ODOMETER_KEYS, ODOMETER_PHOTO_KEYS, assertOdometerOrder, assertOdometerStorable,
  hasOdometerData, hasOdometerInput, isGpsDistanceLine, priceGpsLine, priceVehicleLine, stripOdometerGps,
  vehicleFlowOn, withSoleVehicle,
} from './vehicleAllowance';

export type { Actor } from './access';

const MAX_APPROVAL_LEVELS = 5; // hard stop so escalation can never loop up the tree forever
/** A rejection remark is truncated to this many characters in a notification's data / body. */
const REJECT_REASON_MAX = 500;

/** Submission blocked by a "block"-enforcement policy; carries the reasons. */
export class PolicyBlockedError extends AppError {
  constructor(public violations: PolicyViolation[]) {
    super(422, `This claim breaks the expense policy and can't be submitted: ${violations.slice(0, 3).map((v) => v.detail).join(' ')}`, 'POLICY_BLOCKED');
  }
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const cur = (c: { currency?: string | null }) => c.currency || 'INR';
const fmt = (c: { currency?: string | null }, n: number) => `${cur(c)} ${Number(n).toFixed(0)}`;

// ── the policy a person sees ────────────────────────────────────────────────
/** The policy governing the caller, in the shape the apps already parse. */
export async function getMyPolicy(actor: Actor) {
  const p = await resolvePolicyForUserId(actor.org_id, actor.client_id ?? null, actor.id);
  return toClientShape(p);
}

/**
 * Edit "the" policy through the original single-policy endpoint. Kept so older
 * dashboard builds keep working: on a v2 workspace it maintains one policy named
 * "Default policy" that applies to everyone.
 */
export async function saveDefaultPolicy(actor: Actor, body: any) {
  if (!isApprover(actor)) throw new AppError(403, 'Only an admin can edit the expense policy', 'FORBIDDEN');
  if (await hasPolicyV2()) {
    const existing = (await listPolicies(actor)).find((p) => p.name.toLowerCase() === 'default policy');
    const categories: Record<string, any> = {};
    for (const [k, v] of Object.entries((body.category_limits ?? {}) as Record<string, number>)) categories[k] = { per_day_limit: v };
    const payload = {
      name: 'Default policy', is_active: body.is_active ?? true, currency: body.currency ?? 'INR',
      applies_to: { everyone: true },
      rules: {
        ...(existing?.rules ?? {}),
        mileage_rate: body.mileage_rate ?? existing?.rules.mileage_rate ?? 12,
        auto_approve_under: body.auto_approve_under ?? existing?.rules.auto_approve_under ?? 0,
        escalate_over: body.escalate_over === undefined ? existing?.rules.escalate_over ?? null : body.escalate_over,
        receipt_required_over: body.require_receipt_over ?? existing?.rules.receipt_required_over ?? 500,
        categories: Object.fromEntries(CATEGORIES.map((c) => [c, { ...(existing?.rules.categories[c] ?? {}), ...(categories[c] ?? {}) }])),
      },
    };
    const saved = existing ? await updatePolicy(actor, existing.id as string, payload) : await createPolicy(actor, payload);
    return toClientShape(saved);
  }
  return legacySavePolicy(actor, body);
}

async function legacySavePolicy(actor: Actor, body: any) {
  const row: any = {
    org_id: actor.org_id, client_id: actor.client_id ?? null,
    currency: body.currency ?? 'INR', mileage_rate: body.mileage_rate ?? 12,
    auto_approve_under: body.auto_approve_under ?? 0, escalate_over: body.escalate_over ?? null,
    require_receipt_over: body.require_receipt_over ?? 500, category_limits: body.category_limits ?? null,
    is_active: body.is_active ?? true, updated_by: actor.id, updated_at: new Date().toISOString(),
  };
  const { data: existing } = await supabaseAdmin.from('expense_policies').select('id')
    .eq('org_id', actor.org_id).is('client_id', actor.client_id ?? null).maybeSingle();
  const q = existing
    ? supabaseAdmin.from('expense_policies').update(row).eq('id', (existing as any).id)
    : supabaseAdmin.from('expense_policies').insert(row);
  const { error } = await q;
  if (error) throw new AppError(500, error.message, 'DB');
  return getMyPolicy(actor);
}

// ── helpers ─────────────────────────────────────────────────────────────────
async function supervisorOf(user_id: string): Promise<string | null> {
  const { data } = await supabaseAdmin.from('users').select('supervisor_id').eq('id', user_id).maybeSingle();
  return (data as any)?.supervisor_id ?? null;
}

async function notify(org_id: string, user_id: string | null, title: string, body: string, data: Record<string, string>) {
  if (!user_id) return;
  try {
    // The `notification_type` enum has no 'expense' value; inserting it fails
    // silently under PostgREST. Use 'general' and carry the semantic kind in
    // data.kind — the convention the apps deep-link on (see services/notify.ts).
    const kind = data.type || 'expense';
    await supabaseAdmin.from('notifications').insert({
      org_id, user_id, title, body, type: 'general', data: { kind, ...data }, is_read: false, sent_at: null,
    });
  } catch (e: any) { logger.warn(`[expenses] notify failed: ${e?.message || e}`); }
}

/**
 * Recipients for a "new claim to review" alert: the org's real approvers —
 * anyone with a team/all data-scope RBAC role, plus legacy admin/manager roles.
 * data_scope-aware: flat field-force tenants give reps the legacy `sub_admin`
 * role, distinguished from managers only by `org_roles.data_scope = 'own'`.
 */
const APPROVER_LEGACY_ROLES = ['admin', 'super_admin', 'main_admin', 'org_admin', 'client', 'manager', 'city_manager', 'supervisor', 'hr'];
async function resolveExpenseApprovers(org_id: string, client_id: string | null, excludeUserId?: string | null): Promise<string[]> {
  const out = new Set<string>();
  try {
    let q = supabaseAdmin.from('users')
      .select('id, role, client_id, org_role:org_roles!org_role_id(data_scope)')
      .eq('org_id', org_id).eq('is_active', true).limit(300);
    if (client_id) q = q.or(`client_id.eq.${client_id},client_id.is.null`);
    const { data } = await q;
    for (const u of ((data as any[]) ?? [])) {
      const scope = (u.org_role?.data_scope ?? '').toLowerCase();
      const role = (u.role ?? '').toLowerCase();
      if ((scope === 'team' || scope === 'all' || APPROVER_LEGACY_ROLES.includes(role)) && u.id !== excludeUserId) out.add(u.id);
    }
  } catch (e: any) { logger.warn(`[expenses] resolveExpenseApprovers failed: ${e?.message || e}`); }
  return [...out];
}

export async function stampNames(rows: any[]): Promise<any[]> {
  if (!rows.length) return rows;
  const ids = Array.from(new Set(rows.flatMap((r) => [r.user_id, r.approver_id, r.reviewed_by]).filter(Boolean)));
  if (!ids.length) return rows;
  const { data } = await supabaseAdmin.from('users').select('id, name, employee_id').in('id', ids);
  const m = new Map((data ?? []).map((u: any) => [u.id, u]));
  for (const r of rows) {
    r.user_name = m.get(r.user_id)?.name ?? null;
    r.employee_id = m.get(r.user_id)?.employee_id ?? null;
    r.approver_name = r.approver_id ? (m.get(r.approver_id)?.name ?? null) : null;
    r.reviewer_name = r.reviewed_by ? (m.get(r.reviewed_by)?.name ?? null) : null;
  }
  return rows;
}

/** "First Last" for a lead, else its company, else its email — what a person would call it. */
function leadLabel(l: { first_name?: string | null; last_name?: string | null; company?: string | null; email?: string | null }): string | null {
  const person = [l.first_name, l.last_name].filter((x) => x && String(x).trim()).join(' ').trim();
  return person || (l.company && String(l.company).trim()) || (l.email && String(l.email).trim()) || null;
}

/**
 * Give every claim `lead_id`, `deal_id`, `lead_name` and `deal_name` (null when not linked, or when the lookup
 * fails — a name is decoration and must never turn a list into a 500). Two batched queries at most. Rows from a
 * tenant whose database lacks the columns simply have no ids, so the names are null.
 */
export async function stampLeadDeal(rows: any[]): Promise<any[]> {
  if (!rows.length) return rows;
  const leadIds = Array.from(new Set(rows.map((r) => r.lead_id).filter(Boolean)));
  const dealIds = Array.from(new Set(rows.map((r) => r.deal_id).filter(Boolean)));
  const leadNames = new Map<string, string | null>();
  const dealNames = new Map<string, string | null>();
  try {
    if (leadIds.length) {
      const { data } = await supabaseAdmin.from('crm_leads').select('id, first_name, last_name, company, email').in('id', leadIds);
      for (const l of (data as any[]) ?? []) leadNames.set(l.id, leadLabel(l));
    }
  } catch (e: any) { logger.warn(`[expenses] lead names not stamped: ${e?.message || e}`); }
  try {
    if (dealIds.length) {
      const { data } = await supabaseAdmin.from('crm_deals').select('id, name').in('id', dealIds);
      for (const d of (data as any[]) ?? []) dealNames.set(d.id, d.name ?? null);
    }
  } catch (e: any) { logger.warn(`[expenses] deal names not stamped: ${e?.message || e}`); }
  for (const r of rows) {
    r.lead_id = r.lead_id ?? null;
    r.deal_id = r.deal_id ?? null;
    r.lead_name = r.lead_id ? (leadNames.get(r.lead_id) ?? null) : null;
    r.deal_name = r.deal_id ? (dealNames.get(r.deal_id) ?? null) : null;
  }
  return rows;
}

/**
 * Attach the linked CRM account name (`account_name`) and builder-form title
 * (`form_title`) to claims that carry those links (the connected-B2B expense ↔
 * account/form feature). A no-op for rows without the columns populated — e.g. a
 * non-B2B claim, or a tenant whose DB has not run the link migration — so it is
 * safe on the shared list/report/detail paths.
 */
export async function stampLinks(rows: any[]): Promise<any[]> {
  if (!rows.length) return rows;
  await stampLeadDeal(rows);
  const accIds = Array.from(new Set(rows.map((r) => r.account_id).filter(Boolean)));
  const subIds = Array.from(new Set(rows.map((r) => r.form_submission_id).filter(Boolean)));
  const accNames = new Map<string, string>();
  const formTitles = new Map<string, string>();
  // A claim may link to a FILLED form (its unique reference + date are shown).
  const subs = new Map<string, { ref_no: string | null; submitted_at: string | null; template_id: string | null }>();
  if (subIds.length) {
    const { data } = await supabaseAdmin.from('form_submissions').select('id, ref_no, submitted_at, template_id').in('id', subIds);
    for (const f of (data as any[]) ?? []) subs.set(f.id, { ref_no: f.ref_no ?? null, submitted_at: f.submitted_at ?? null, template_id: f.template_id ?? null });
  }
  const formIds = Array.from(new Set([
    ...rows.map((r) => r.form_id).filter(Boolean),
    ...Array.from(subs.values()).map((x) => x.template_id).filter(Boolean),
  ]));
  if (accIds.length) {
    const { data } = await supabaseAdmin.from('crm_accounts').select('id, name').in('id', accIds);
    for (const a of (data as any[]) ?? []) accNames.set(a.id, a.name);
  }
  if (formIds.length) {
    const { data } = await supabaseAdmin.from('builder_forms').select('id, title').in('id', formIds as string[]);
    for (const f of (data as any[]) ?? []) formTitles.set(f.id, f.title);
  }
  for (const r of rows) {
    if (r.account_id) r.account_name = accNames.get(r.account_id) ?? null;
    if (r.form_id) r.form_title = formTitles.get(r.form_id) ?? null;
    const sub = r.form_submission_id ? subs.get(r.form_submission_id) : undefined;
    if (sub) {
      r.form_ref_no = sub.ref_no;
      r.form_submitted_at = sub.submitted_at;
      if (sub.template_id) r.form_title = formTitles.get(sub.template_id) ?? r.form_title ?? null;
    }
  }
  return rows;
}

/**
 * The caller's own filled forms that carry a reference (e.g. SRPR2627-1), newest
 * first — the options for linking an expense to a form. Optionally narrowed to one
 * CRM account. When an admin has flagged forms as expense-linked, only those forms'
 * entries are offered. Connected-B2B clients only (else empty).
 */
export async function listLinkableSubmissions(actor: Actor, accountId?: string | null): Promise<any[]> {
  if (!isB2bClient(actor.client_id)) return [];
  const { data: flagged } = await supabaseAdmin.from('builder_forms').select('id').eq('org_id', actor.org_id).eq('expense_linked', true);
  const flaggedIds = ((flagged as any[]) ?? []).map((f) => f.id);
  let q = supabaseAdmin.from('form_submissions')
    .select('id, ref_no, submitted_at, template_id, account_id')
    .eq('org_id', actor.org_id).eq('user_id', actor.id)
    .not('ref_no', 'is', null)
    .order('submitted_at', { ascending: false })
    .limit(50);
  if (flaggedIds.length) q = q.in('template_id', flaggedIds);
  if (accountId) q = q.eq('account_id', accountId);
  const { data } = await q;
  const rows = ((data as any[]) ?? []);
  if (!rows.length) return [];
  const tplIds = Array.from(new Set(rows.map((r) => r.template_id).filter(Boolean)));
  const accIds = Array.from(new Set(rows.map((r) => r.account_id).filter(Boolean)));
  const titles = new Map<string, string>();
  const names = new Map<string, string>();
  if (tplIds.length) {
    const { data: t } = await supabaseAdmin.from('builder_forms').select('id, title').in('id', tplIds);
    for (const f of (t as any[]) ?? []) titles.set(f.id, f.title);
  }
  if (accIds.length) {
    const { data: a } = await supabaseAdmin.from('crm_accounts').select('id, name').in('id', accIds);
    for (const x of (a as any[]) ?? []) names.set(x.id, x.name);
  }
  return rows.map((r) => ({
    id: r.id,
    ref_no: r.ref_no,
    submitted_at: r.submitted_at,
    form_title: r.template_id ? (titles.get(r.template_id) ?? null) : null,
    account_id: r.account_id ?? null,
    account_name: r.account_id ? (names.get(r.account_id) ?? null) : null,
  }));
}

function genClaimNo(): string {
  const d = new Date();
  const ym = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  return `EXP-${ym}-${Math.floor(1000 + Math.random() * 9000)}`;
}

async function loadClaim(org_id: string, id: string) {
  const { data } = await supabaseAdmin.from('expense_claims').select('*').eq('org_id', org_id).eq('id', id).maybeSingle();
  if (!data) throw new AppError(404, 'Claim not found', 'NOT_FOUND');
  return data as any;
}
async function loadOwnClaim(actor: Actor, id: string) {
  const c = await loadClaim(actor.org_id, id);
  if (c.user_id !== actor.id) throw new AppError(403, 'Not your claim', 'FORBIDDEN');
  return c;
}
async function loadItems(claim_id: string): Promise<any[]> {
  const { data } = await supabaseAdmin.from('expense_claim_items').select('*').eq('claim_id', claim_id).order('item_date', { ascending: true });
  return (data as any[]) ?? [];
}

// ── claim lines ─────────────────────────────────────────────────────────────
export interface ClaimItemInput {
  id?: string;
  category?: string;
  item_date?: string | null;
  description?: string | null;
  amount?: number | null;
  distance_km?: number | null;
  from_location?: string | null;
  to_location?: string | null;
  merchant?: string | null;
  receipt_url?: string | null;
  ai_extracted?: any;
  // GST on the bill (feeds Finance's input-tax-credit report). Written only when the client sends them.
  supplier_gstin?: string | null;
  supplier_invoice_no?: string | null;
  gst_rate?: number | null;
  gst_amount?: number | null;
  itc_eligible?: boolean | null;
  // Travel allowance by vehicle — only meaningful under a policy with vehicle_rates.
  vehicle_type?: string | null;
  odometer_start?: number | null;
  odometer_end?: number | null;
  odometer_start_photo_url?: string | null;
  odometer_end_photo_url?: string | null;
  // Where and when each odometer photo was taken (migrations/expense_odometer_gps.sql). Stored when sent;
  // dropped (never refused) on a database that has not run that migration yet.
  odometer_start_lat?: number | null;
  odometer_start_lng?: number | null;
  odometer_start_at?: string | null;
  odometer_end_lat?: number | null;
  odometer_end_lng?: number | null;
  odometer_end_at?: string | null;
}

const validItems = (items: ClaimItemInput[] | undefined) =>
  (items ?? []).filter((i) => i && (CATEGORIES as readonly string[]).includes(i.category as string))
    // "" is how a client that omits nulls asks for the receipt (or an odometer photo) to be removed.
    .map((i) => {
      const cleared: Record<string, null> = {};
      if (i.receipt_url === '') cleared.receipt_url = null;
      for (const k of ODOMETER_PHOTO_KEYS) if ((i as any)[k] === '') cleared[k] = null;
      return Object.keys(cleared).length ? { ...i, ...cleared } : i;
    });

/** A mileage line with a distance but no amount is priced at the policy rate. */
function priceMileage<T extends { category?: string | null; amount?: number | null; distance_km?: number | null }>(items: T[], rate: number): T[] {
  return items.map((i) => (i.category === 'mileage' && Number(i.distance_km) > 0 && !(Number(i.amount) > 0)
    ? { ...i, amount: round2(Number(i.distance_km) * rate) } : i));
}

/**
 * Price the lines under the policy. With vehicle rates, a mileage line's distance and amount come
 * from the odometer readings and the chosen vehicle (a line with no vehicle takes the policy's only
 * vehicle when it has exactly one rate); otherwise a mileage line with a distance and no amount is
 * priced at the single policy rate, exactly as before.
 */
function priceItems<T extends ClaimItemInput>(items: T[], rules: ExpensePolicy['rules']): T[] {
  if (vehicleFlowOn(rules)) {
    // A GPS-distance line (policy rule gps_distance, no odometer data) is left as sent: applyGpsDistance
    // fixes its distance and amount against the GPS travel service, which priceVehicleLine would wipe.
    return items.map((i) => (i.category === 'mileage' && !isGpsDistanceLine(i, rules) ? priceVehicleLine(i as any, rules.vehicle_rates!) as T : i));
  }
  return priceMileage(items, rules.mileage_rate);
}

/**
 * Which date (if any) already has a GPS-distance line from this person in a claim that is still live
 * (not cancelled, not rejected)? Returns date -> claim number. A GPS-distance line in the database is a
 * mileage line with a vehicle and no odometer data. `excludeClaimId` leaves out the claim being edited.
 */
async function claimedGpsTravel(actor: Actor, dates: string[], excludeClaimId?: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!dates.length) return out;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let q: any = supabaseAdmin.from('expense_claim_items')
    .select('id, claim_id, item_date, vehicle_type, odometer_start, odometer_end, odometer_start_photo_url, odometer_end_photo_url, '
      + 'claim:expense_claims!inner(claim_no, status, user_id, org_id)')
    .eq('org_id', actor.org_id)
    .eq('claim.org_id', actor.org_id)
    .eq('claim.user_id', actor.id)
    .eq('category', 'mileage')
    .in('item_date', dates)
    .neq('claim.status', 'cancelled')
    .neq('claim.status', 'rejected');
  if (excludeClaimId) q = q.neq('claim_id', excludeClaimId);
  const { data, error } = await q.limit(500);
  if (error) throw new AppError(500, error.message, 'DB');
  for (const r of (data as any[]) ?? []) {
    const claim = Array.isArray(r.claim) ? r.claim[0] : r.claim;
    if (!claim || claim.user_id !== actor.id || ['cancelled', 'rejected'].includes(claim.status)) continue;
    if (excludeClaimId && r.claim_id === excludeClaimId) continue;
    if (!r.vehicle_type || hasOdometerData(r)) continue;                 // an odometer line, not a GPS one
    const date = String(r.item_date ?? '').slice(0, 10);
    if (date && !out.has(date)) out.set(date, claim.claim_no || 'another claim');
  }
  return out;
}

/**
 * GPS-distance lines (policy rule `gps_distance`: a mileage line with a vehicle, a distance and no
 * odometer data). The server recomputes the person's travel for the line's date and keeps the rep's
 * figure only when it is within allowed = serverKm × 1.10 + 0.5, else stores the measured distance;
 * the amount is distance × the vehicle's rate (never typed by the client). A second GPS line for a
 * date that already has one in a live claim is refused (409). Anything else — every line under a
 * policy without `gps_distance`, every odometer line — is returned untouched.
 */
async function applyGpsDistance<T extends ClaimItemInput>(
  actor: Actor, rules: ExpensePolicy['rules'], items: T[], opts: { claimId?: string } = {},
): Promise<T[]> {
  const gpsAt = items.map((i, n) => (isGpsDistanceLine(i, rules) ? n : -1)).filter((n) => n >= 0);
  if (!gpsAt.length) return items;
  const rates = rules.vehicle_rates!;

  const dates = gpsAt.map((n) => String(items[n].item_date ?? '').slice(0, 10));
  if (dates.some((d) => !isValidYmd(d))) {
    throw new AppError(400, 'Add the date of the trip to claim its GPS distance', 'VALIDATION');
  }
  const seen = new Set<string>();
  for (const d of dates) {
    if (seen.has(d)) throw new AppError(409, `Travel for ${d} is already claimed on this claim`, 'TRAVEL_ALREADY_CLAIMED');
    seen.add(d);
  }

  // The vehicle column lives in the odometer migration: refuse early, like any vehicle line would.
  const priced = gpsAt.map((n) => priceGpsLine(items[n], rates, Number(items[n].distance_km)));
  await assertOdometerStorable(priced);

  const taken = await claimedGpsTravel(actor, dates, opts.claimId);
  for (const d of dates) {
    if (taken.has(d)) throw new AppError(409, `Travel for ${d} is already claimed on ${taken.get(d)}`, 'TRAVEL_ALREADY_CLAIMED');
  }

  const out = [...items];
  for (let k = 0; k < gpsAt.length; k++) {
    const n = gpsAt[k];
    let serverKm: number;
    try {
      serverKm = (await dayTravel(actor.id, dates[k], { orgId: actor.org_id })).total_km;
    } catch (e: any) {
      logger.warn(`[expenses] GPS travel for ${actor.id} on ${dates[k]} failed: ${e?.message || e}`);
      throw new AppError(503, 'Could not check your GPS travel right now. Please try again in a moment.', 'TRAVEL_UNAVAILABLE');
    }
    const { km } = reconcileGpsKm(Number(items[n].distance_km), serverKm, dates[k]);
    out[n] = priceGpsLine(items[n], rates, km);
  }
  return out;
}

const GST_KEYS = ['supplier_gstin', 'supplier_invoice_no', 'gst_rate', 'gst_amount', 'itc_eligible'] as const;
/**
 * Claim columns that exist only after an optional migration (migration_expense_links_clarification.sql adds
 * clarification / account_id / form_id; migration_form_ref_no.sql adds form_submission_id). They are written
 * only for connected-B2B clients, but a tenant database that never ran the migration answers every such
 * write with "column does not exist" — so a write that fails for that reason is retried once without them.
 */
export const CLAIM_LINK_KEYS = ['clarification', 'account_id', 'form_id', 'form_submission_id', 'lead_id', 'deal_id'] as const;
/** The newest link columns (migration_expense_lead_deal_links.sql): a tenant can have the older ones but not these. */
export const LEAD_DEAL_KEYS = ['lead_id', 'deal_id'] as const;

/**
 * Which link keys a failed write drops, in order. When the error names lead_id / deal_id (or does not say which
 * column is missing) and the write carries them, the first retry drops ONLY those two — a tenant that has the
 * older link columns keeps its clarification / account / form. Otherwise (or if that still fails) every link
 * key goes, exactly as before.
 */
function degradeStages(links: Record<string, unknown>, err: DbError | null | undefined): Array<readonly string[]> {
  const col = missingColumn(err);
  const newest = LEAD_DEAL_KEYS as readonly string[];
  if (carriesAny(links, LEAD_DEAL_KEYS) && (col === null || newest.includes(col))) return [LEAD_DEAL_KEYS, CLAIM_LINK_KEYS];
  return [CLAIM_LINK_KEYS];
}

/** Insert one claim row; if the optional link columns are missing from this database, retry without them. */
async function insertClaimRow(base: Record<string, unknown>, links: Record<string, unknown>) {
  const full = { ...base, ...links };
  let res = await supabaseAdmin.from('expense_claims').insert(full).select('*').single();
  if (res.error && carriesAny(links, CLAIM_LINK_KEYS)) {
    for (const drop of degradeStages(links, res.error)) {
      if (!res.error || !blamesOptional(res.error, CLAIM_LINK_KEYS)) break;
      logger.warn(`[expenses] expense_claims lacks the link columns (${res.error.message}); saving the claim without ${drop.join('/')} — apply migration_expense_links_clarification.sql, migration_form_ref_no.sql and migration_expense_lead_deal_links.sql`);
      res = await supabaseAdmin.from('expense_claims').insert(withoutKeys(full, drop)).select('*').single();
    }
  }
  return res;
}

/** Insert claim lines; if the optional GST columns are missing from this database, retry once without them. */
async function insertItemRows(rows: Record<string, unknown> | Array<Record<string, unknown>>) {
  const first = await supabaseAdmin.from('expense_claim_items').insert(rows);
  if (first.error && carriesAny(rows, GST_KEYS) && blamesOptional(first.error, GST_KEYS)) {
    logger.warn(`[expenses] expense_claim_items lacks the GST columns (${first.error.message}); saving the lines without GST — apply migrations/finance_expenses_gst.sql`);
    return supabaseAdmin.from('expense_claim_items').insert(withoutKeys(rows, GST_KEYS));
  }
  return first;
}

async function updateItemRow(id: string, row: Record<string, unknown>) {
  const first = await supabaseAdmin.from('expense_claim_items').update(row).eq('id', id);
  if (first.error && carriesAny(row, GST_KEYS) && blamesOptional(first.error, GST_KEYS)) {
    logger.warn(`[expenses] expense_claim_items lacks the GST columns (${first.error.message}); updating the line without GST`);
    return supabaseAdmin.from('expense_claim_items').update(withoutKeys(row, GST_KEYS)).eq('id', id);
  }
  return first;
}

async function updateClaimRow(id: string, update: Record<string, unknown>) {
  let res = await supabaseAdmin.from('expense_claims').update(update).eq('id', id);
  if (res.error && carriesAny(update, CLAIM_LINK_KEYS)) {
    for (const drop of degradeStages(update, res.error)) {
      if (!res.error || !blamesOptional(res.error, CLAIM_LINK_KEYS)) break;
      logger.warn(`[expenses] expense_claims lacks the link columns (${res.error.message}); updating the claim without ${drop.join('/')}`);
      res = await supabaseAdmin.from('expense_claims').update(withoutKeys(update, drop)).eq('id', id);
    }
  }
  return res;
}

const itemRow = (claim_id: string, org_id: string, i: ClaimItemInput) => {
  const row: Record<string, unknown> = {
    claim_id, org_id, category: i.category, item_date: i.item_date ?? null, description: i.description ?? null,
    amount: Number(i.amount || 0), distance_km: i.distance_km ?? null, from_location: i.from_location ?? null,
    to_location: i.to_location ?? null, merchant: i.merchant ?? null, receipt_url: i.receipt_url ?? null,
    ai_extracted: i.ai_extracted ?? null,
  };
  // Odometer columns only exist after migrations/expense_odometer.sql, so they are written only
  // when the line actually carries them — every other claim's insert is byte-for-byte unchanged.
  for (const k of ODOMETER_KEYS) {
    const v = (i as any)[k];
    if (v !== undefined) row[k] = v ?? null;
  }
  // Same for the photo coordinates (migrations/expense_odometer_gps.sql).
  for (const k of ODOMETER_GPS_KEYS) {
    const v = (i as any)[k];
    if (v !== undefined) row[k] = v ?? null;
  }
  // Same for the GST columns (migrations/finance_expenses_gst.sql).
  for (const k of GST_KEYS) {
    const v = (i as any)[k];
    if (v !== undefined) row[k] = v ?? null;
  }
  return row;
};

export interface MyClaimFilters { lead_id?: string | null; deal_id?: string | null }
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function listMyClaims(actor: Actor, status?: string, filters: MyClaimFilters = {}) {
  let q = supabaseAdmin.from('expense_claims').select('*')
    .eq('org_id', actor.org_id).eq('user_id', actor.id).order('created_at', { ascending: false }).limit(200);
  const statuses = (status ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (statuses.length) q = q.in('status', statuses);
  // A filter is applied only when it is a real id; on a database without the column nothing can match.
  const byLead = filters.lead_id && UUID_RE.test(filters.lead_id) ? filters.lead_id : null;
  const byDeal = filters.deal_id && UUID_RE.test(filters.deal_id) ? filters.deal_id : null;
  if (byLead) q = q.eq('lead_id', byLead);
  if (byDeal) q = q.eq('deal_id', byDeal);
  const { data, error } = await q;
  if (error) {
    if ((byLead || byDeal) && blamesOptional(error, LEAD_DEAL_KEYS)) return [];
    throw new AppError(500, error.message, 'DB');
  }
  return stampLinks(await stampNames(data ?? []));
}

export async function getClaim(actor: Actor, id: string) {
  const c = await loadClaim(actor.org_id, id);
  // Visibility: the owner, the current approver, an admin, or anyone in the trail.
  if (c.user_id !== actor.id && c.approver_id !== actor.id && !isApprover(actor)) {
    const { data: mine } = await supabaseAdmin.from('expense_approvals').select('id').eq('claim_id', id).eq('approver_id', actor.id).limit(1);
    if (!mine || !mine.length) throw new AppError(403, 'Not your claim', 'FORBIDDEN');
  }
  const items = await loadItems(id);
  const { data: approvals } = await supabaseAdmin.from('expense_approvals').select('*').eq('claim_id', id)
    .order('round', { ascending: true }).order('level', { ascending: true });
  await stampNames([c]);
  await stampLinks([c]);
  await stampNames((approvals as any[]) ?? []);
  // A viewable link per receipt (short-lived; gated by the visibility check above).
  const withReceipts = await Promise.all(items.map(async (it) => ({
    ...it,
    receipt_signed_url: await signReceipt(actor.org_id, it.receipt_url),
    // Same for the odometer photos (only present on lines recorded under a vehicle policy).
    ...(it.odometer_start_photo_url || it.odometer_end_photo_url ? {
      odometer_start_photo_signed_url: await signReceipt(actor.org_id, it.odometer_start_photo_url),
      odometer_end_photo_signed_url: await signReceipt(actor.org_id, it.odometer_end_photo_url),
    } : {}),
  })));
  return { ...c, items: withReceipts, approvals: approvals ?? [] };
}

/**
 * The claim-level inputs beyond the lines. `clarification` / `account_id` /
 * `form_id` are the connected-B2B links; they are only validated and stored for
 * B2B clients (see resolveLinks), so every other tenant's claim is unchanged.
 */
export interface ClaimBody {
  title?: string | null;
  clarification?: string | null;
  account_id?: string | null;
  form_id?: string | null;
  /** The CRM lead / deal this expense was spent on (connected-B2B). null clears; a deal's lead is derived when omitted. */
  lead_id?: string | null;
  deal_id?: string | null;
  /** A filled form (shown by its unique reference + date) this expense is linked to. */
  form_submission_id?: string | null;
  items?: ClaimItemInput[];
}

/**
 * The connected-B2B link columns to write, validated against the actor's org.
 * Returns {} for a non-B2B client (so the insert/update is byte-identical to
 * before, and a tenant whose DB lacks these columns never has them written).
 */
async function resolveLinks(actor: Actor, body: ClaimBody): Promise<Record<string, unknown>> {
  if (!isB2bClient(actor.client_id)) return {};
  const out: Record<string, unknown> = {};
  if (body.clarification !== undefined) out.clarification = (body.clarification ?? '').trim() || null;

  // The lead / deal this was spent on. Both must exist in the actor's org (and not be deleted); a deal
  // brings its lead and account along unless the caller said otherwise.
  let deal: { id: string; lead_id: string | null; account_id: string | null } | null = null;
  let lead: { id: string; account_id: string | null } | null = null;
  if (body.deal_id) {
    const { data } = await supabaseAdmin.from('crm_deals').select('id, lead_id, account_id')
      .eq('org_id', actor.org_id).eq('id', body.deal_id).is('deleted_at', null).maybeSingle();
    if (!data) throw new AppError(400, 'Linked deal not found', 'VALIDATION');
    deal = data as any;
  }
  if (body.lead_id) {
    let res: any = await supabaseAdmin.from('crm_leads').select('id, account_id')
      .eq('org_id', actor.org_id).eq('id', body.lead_id).is('deleted_at', null).maybeSingle();
    // A database that predates crm_leads.account_id still validates the lead (it just derives no account from it).
    if (res.error && isUndefinedColumn(res.error)) {
      res = await supabaseAdmin.from('crm_leads').select('id')
        .eq('org_id', actor.org_id).eq('id', body.lead_id).is('deleted_at', null).maybeSingle();
    }
    if (!res.data) throw new AppError(400, 'Linked lead not found', 'VALIDATION');
    lead = { id: res.data.id, account_id: res.data.account_id ?? null };
  }
  if (deal && body.lead_id && deal.lead_id && deal.lead_id !== body.lead_id) {
    throw new AppError(400, 'That deal belongs to another lead', 'VALIDATION');
  }
  if (body.deal_id !== undefined) out.deal_id = deal ? deal.id : null;     // null / '' clears the deal; the lead stays
  if (body.lead_id !== undefined) out.lead_id = lead ? lead.id : null;
  if (deal && !body.lead_id && deal.lead_id) out.lead_id = deal.lead_id;   // derived from the deal
  // The account follows the deal, else the lead, unless the caller named (or cleared) one explicitly.
  const derivedAccount = body.account_id === undefined ? (deal?.account_id ?? lead?.account_id ?? null) : null;
  if (derivedAccount) out.account_id = derivedAccount;                     // already a stored reference: no re-check
  else if (body.account_id !== undefined) {
    if (body.account_id) {
      const { data } = await supabaseAdmin.from('crm_accounts').select('id').eq('org_id', actor.org_id).eq('id', body.account_id).maybeSingle();
      if (!data) throw new AppError(400, 'Linked account not found', 'VALIDATION');
      out.account_id = body.account_id;
    } else out.account_id = null;
  }
  if (body.form_id !== undefined) {
    if (body.form_id) {
      const { data } = await supabaseAdmin.from('builder_forms').select('id').eq('org_id', actor.org_id).eq('id', body.form_id).maybeSingle();
      if (!data) throw new AppError(400, 'Linked form not found', 'VALIDATION');
      out.form_id = body.form_id;
    } else out.form_id = null;
  }
  // A filled form: must be the claimant's own entry in this org.
  if (body.form_submission_id !== undefined) {
    if (body.form_submission_id) {
      const { data } = await supabaseAdmin.from('form_submissions').select('id')
        .eq('org_id', actor.org_id).eq('user_id', actor.id).eq('id', body.form_submission_id).maybeSingle();
      if (!data) throw new AppError(400, 'Linked form entry not found', 'VALIDATION');
      out.form_submission_id = body.form_submission_id;
    } else out.form_submission_id = null;
  }
  return out;
}

/**
 * Link an EXISTING claim to a lead / deal (CRM metadata only). Unlike `updateClaim`, this is allowed
 * regardless of the claim's status — the claim's money/lines/policy are untouched, so attaching an
 * already-approved or reimbursed ("old") expense to a lead is safe. The claimant may link their own
 * claim; an approver may link any. Clears a link when the corresponding id is sent as null. Connected-B2B
 * only (resolveLinks returns {} otherwise, so it is a no-op for every other tenant). Returns the claim.
 */
export async function setClaimLinks(actor: Actor, id: string, body: ClaimBody) {
  const c = await loadClaim(actor.org_id, id);
  if (c.user_id !== actor.id && c.approver_id !== actor.id && !isApprover(actor)) {
    throw new AppError(403, 'Not your claim', 'FORBIDDEN');
  }
  const links = await resolveLinks(actor, body);
  if (Object.keys(links).length > 0) {
    const { error } = await updateClaimRow(id, { ...links, updated_at: new Date().toISOString() });
    if (error) throw dbFailure(error, 'link the expense to this lead');
  }
  return getClaim(actor, id);
}

/** Create a draft claim with its lines. Totals are computed from the lines. */
export async function createClaim(actor: Actor, body: ClaimBody) {
  const policy = await resolvePolicyForUserId(actor.org_id, actor.client_id ?? null, actor.id);
  const priced = await applyGpsDistance(actor, policy.rules, priceItems(validItems(body.items), policy.rules));
  assertReceiptsOwned(actor, priced);
  assertOdometerOrder(priced);
  await assertOdometerStorable(priced);
  // A database without the GPS migration still records the reading — minus the coordinates.
  const items = await stripOdometerGps(priced);
  const total = round2(items.reduce((s, i) => s + Number(i.amount || 0), 0));
  const distance = round2(items.filter((i) => i.category === 'mileage').reduce((s, i) => s + Number(i.distance_km || 0), 0));
  const links = await resolveLinks(actor, body);

  const { data: claim, error } = await insertClaimRow({
    org_id: actor.org_id, client_id: actor.client_id ?? null, user_id: actor.id, claim_no: genClaimNo(),
    title: body.title ?? null, status: 'draft', currency: policy.currency, total_amount: total,
    distance_km: distance || null, current_level: 1, created_by: actor.id,
  }, links);
  if (error) throw dbFailure(error, 'save the claim');

  const c = claim as any;
  if (items.length) {
    const { error: itErr } = await insertItemRows(items.map((i) => itemRow(c.id, actor.org_id, i)));
    if (itErr) {
      // Do not leave an empty draft behind: the person will retry, and would end up with two claims.
      await supabaseAdmin.from('expense_claims').delete().eq('id', c.id);
      throw dbFailure(itErr, 'save an expense line');
    }
  }
  return getClaim(actor, c.id);
}

// ── policy check ────────────────────────────────────────────────────────────
function detectDuplicatesAndMileage(items: any[], claimedKm: number, gpsKm: number | null, currency: string) {
  const flags: PolicyViolation[] = [];
  const flaggedItemIds: Record<string, string> = {};
  if (gpsKm != null && claimedKm > 0 && claimedKm - gpsKm > Math.max(5, gpsKm * 0.25)) {
    flags.push({ code: 'mileage_mismatch', severity: 'high', detail: `Claimed ${claimedKm.toFixed(1)} km but the GPS trail shows ${gpsKm.toFixed(1)} km.` });
  }
  const seen = new Map<string, string>();
  for (const it of items) {
    const amt = Number(it.amount || 0);
    if (amt <= 0) continue;
    const key = `${it.category}|${amt}|${String(it.item_date || '').slice(0, 10)}`;
    if (seen.has(key)) {
      const detail = `Possible duplicate: two ${it.category} lines of ${currency} ${amt.toFixed(0)} on the same day.`;
      flags.push({ code: 'duplicate', severity: 'warn', detail, item_id: it.id });
      flaggedItemIds[it.id] = detail;
    } else seen.set(key, it.id);
  }
  return { flags, flaggedItemIds };
}

async function analyze(org_id: string, claimUserId: string, claimId: string, items: any[], policy: ExpensePolicy, gpsKm: number | null) {
  const claimedKm = round2(items.filter((i) => i.category === 'mileage').reduce((s, i) => s + Number(i.distance_km || 0), 0));
  const total = round2(items.reduce((s, i) => s + Number(i.amount || 0), 0));
  let prior: Record<string, number> = {};
  const needsMonth = Object.values(policy.rules.categories).some((c) => c.per_month_limit != null);
  if (needsMonth && (await hasPolicyV2())) {
    const months = Array.from(new Set(items.map((i) => String(i.item_date || '').slice(0, 7)).filter(Boolean)));
    prior = await priorMonthSpend(org_id, claimUserId, claimId, months);
  }
  const rules = evaluateAgainstPolicy(policy, items, { priorMonthSpend: prior });
  const extra = detectDuplicatesAndMileage(items, claimedKm, gpsKm, policy.currency);
  const violations = [...rules.violations, ...extra.flags];
  const flaggedItemIds = { ...extra.flaggedItemIds, ...rules.flaggedItemIds };
  return { violations, flaggedItemIds, blocking: violations.filter((v) => v.blocking), claimedKm, total };
}

/** What would the policy say about these lines? Lets the apps warn before submitting. */
export async function checkClaim(actor: Actor, body: { items?: ClaimItemInput[]; claim_id?: string }) {
  const policy = await resolvePolicyForUserId(actor.org_id, actor.client_id ?? null, actor.id);
  // Unsaved lines are identified by their position, so a warning can point at a row.
  // (A GPS-distance line is only previewed here at the distance sent; the server measures it when the line is saved.)
  const items = priceItems(validItems(body.items), policy.rules)
    .map((i) => (isGpsDistanceLine(i, policy.rules) ? priceGpsLine(i, policy.rules.vehicle_rates!, Number(i.distance_km)) : i))
    .map((i, idx) => ({ ...i, id: String(idx) }));
  const a = await analyze(actor.org_id, actor.id, body.claim_id ?? '00000000-0000-0000-0000-000000000000', items, policy, null);
  return {
    policy: toClientShape(policy),
    total: a.total,
    violations: a.violations,
    blocking: a.blocking.length > 0,
    would_auto_approve: canAutoApprove(policy, a.total, a.violations),
  };
}

/** One-line approver brief. AI when available, deterministic fallback otherwise. */
async function buildSummary(claim: any, items: any[], flags: PolicyViolation[]): Promise<string> {
  const byCat = new Map<string, number>();
  for (const it of items) byCat.set(it.category, (byCat.get(it.category) || 0) + Number(it.amount || 0));
  const breakdown = Array.from(byCat.entries()).map(([c, a]) => `${c} ${a.toFixed(0)}`).join(', ');
  const deterministic = `${cur(claim)} ${Number(claim.total_amount).toFixed(0)} across ${items.length} line(s)${breakdown ? ` (${breakdown})` : ''}${flags.length ? ` — ${flags.length} flag(s): ${flags.map((f) => f.code).join(', ')}` : ' — no anomalies detected'}.`;
  try {
    const facts = {
      total: `${cur(claim)} ${Number(claim.total_amount).toFixed(2)}`,
      lines: items.map((it) => ({ category: it.category, amount: Number(it.amount || 0), date: it.item_date, merchant: it.merchant, from: it.from_location, to: it.to_location, distance_km: it.distance_km })),
      claimed_distance_km: claim.distance_km, gps_distance_km: claim.gps_derived_km,
      flags: flags.map((f) => `${f.severity}:${f.code} ${f.detail}`),
    };
    const text = await AIService.callKiniAI({
      model: process.env.EXPENSE_SUMMARY_MODEL || 'claude-haiku-4-5',
      max_tokens: 120,
      system: 'You brief a manager approving a field-sales expense claim. Given the claim facts as JSON, write ONE plain-text sentence (max 40 words) an approver can read at a glance: the total, what it is for, and the single most important thing to check if anything is flagged. No preamble, no markdown, no bullet points.',
      messages: [{ role: 'user', content: JSON.stringify(facts) }],
    });
    const line = (text || '').trim().replace(/\s+/g, ' ');
    return line || deterministic;
  } catch (e: any) {
    logger.warn(`[expenses] AI summary failed: ${e?.message || e}`);
    return deterministic;
  }
}

const stripFlag = (f: PolicyViolation) => ({ code: f.code, severity: f.severity, detail: f.detail, ...(f.item_id ? { item_id: f.item_id } : {}) });

async function persistFlags(items: any[], flaggedItemIds: Record<string, string>) {
  await supabaseAdmin.from('expense_claim_items').update({ flagged: false, flag_reason: null }).eq('claim_id', items[0]?.claim_id);
  for (const it of items) {
    const reason = flaggedItemIds[it.id];
    if (reason) await supabaseAdmin.from('expense_claim_items').update({ flagged: true, flag_reason: reason }).eq('id', it.id);
  }
}

/**
 * Edit a claim's title + lines while it can still change: a draft, one awaiting
 * approval, or a rejected one being fixed for resubmission. Lines that arrive
 * with their id are updated in place (keeping their receipt and history); lines
 * without one are added; lines left out are removed.
 */
export async function updateClaim(actor: Actor, id: string, body: ClaimBody) {
  const c = await loadOwnClaim(actor, id);
  if (!['draft', 'submitted', 'rejected'].includes(c.status)) {
    throw new AppError(400, 'This claim has already been approved and can no longer be edited', 'BAD_STATE');
  }
  const policy = c.policy_snapshot?.rules ? (c.policy_snapshot as ExpensePolicy) : await resolvePolicyForUserId(actor.org_id, actor.client_id ?? null, actor.id);
  const priced = await applyGpsDistance(actor, policy.rules, priceItems(validItems(body.items), policy.rules), { claimId: id });
  if (!priced.length) throw new AppError(400, 'Add at least one line', 'EMPTY');
  assertReceiptsOwned(actor, priced);
  assertOdometerOrder(priced);
  await assertOdometerStorable(priced);
  // As on create: the coordinates are dropped, not refused, where the column is not there yet.
  const items = await stripOdometerGps(priced);

  const existing = await loadItems(id);
  const byId = new Map(existing.map((i) => [i.id, i]));
  const keep = new Set<string>();
  for (const i of items) {
    const prev = i.id ? byId.get(i.id) : undefined;
    if (prev) {
      keep.add(prev.id);
      const row: any = itemRow(id, actor.org_id, i);
      // A client that never heard of receipts must not wipe the one on file.
      if (i.receipt_url === undefined) row.receipt_url = prev.receipt_url;
      if (i.ai_extracted === undefined) row.ai_extracted = prev.ai_extracted;
      // (An odometer field the client did not send is simply left out of the update, so it keeps its value.)
      const { error } = await updateItemRow(prev.id, row);
      if (error) throw dbFailure(error, 'save an expense line');
    } else {
      const { error } = await insertItemRows(itemRow(id, actor.org_id, i));
      if (error) throw dbFailure(error, 'save an expense line');
    }
  }
  // Whatever was on file and isn't kept is removed. A client that sends no ids is
  // replacing the whole set: everything old goes, the new lines (inserted above)
  // stay — they were not in `existing`.
  const toDelete = existing.filter((e) => !keep.has(e.id)).map((e) => e.id);
  if (toDelete.length) await supabaseAdmin.from('expense_claim_items').delete().in('id', toDelete);

  const fresh = await loadItems(id);
  const total = round2(fresh.reduce((s, i) => s + Number(i.amount || 0), 0));
  const claimedKm = round2(fresh.filter((i) => i.category === 'mileage').reduce((s, i) => s + Number(i.distance_km || 0), 0));
  const update: any = {
    title: body.title !== undefined ? body.title : c.title, total_amount: total, distance_km: claimedKm || null,
    updated_at: new Date().toISOString(),
    ...(await resolveLinks(actor, body)),
  };

  // A claim already with an approver is re-checked so they see current numbers.
  if (c.status === 'submitted') {
    const gpsKm: number | null = c.gps_derived_km == null ? null : Number(c.gps_derived_km);
    const a = await analyze(actor.org_id, actor.id, id, fresh, policy, gpsKm);
    if (a.blocking.length) throw new PolicyBlockedError(a.blocking);
    await persistFlags(fresh, a.flaggedItemIds);
    update.ai_flags = a.violations.map(stripFlag);
    update.ai_summary = await buildSummary({ ...c, total_amount: total, distance_km: claimedKm || null, gps_derived_km: gpsKm }, fresh, a.violations);
  }

  const { error } = await updateClaimRow(id, update);
  if (error) throw dbFailure(error, 'save the claim');
  return getClaim(actor, id);
}

export async function cancelClaim(actor: Actor, id: string) {
  const c = await loadOwnClaim(actor, id);
  if (!['draft', 'submitted', 'rejected'].includes(c.status)) throw new AppError(400, 'Only a draft, submitted or rejected claim can be cancelled', 'BAD_STATE');
  await supabaseAdmin.from('expense_claims').update({ status: 'cancelled', approver_id: null, updated_at: new Date().toISOString() }).eq('id', id);
  await supabaseAdmin.from('expense_approvals').update({ status: 'rejected', note: 'Claim cancelled by claimant', decided_at: new Date().toISOString() })
    .eq('claim_id', id).eq('status', 'pending');
  if (c.approver_id) await notify(actor.org_id, c.approver_id, 'Expense claim cancelled', `${c.claim_no || 'A claim'} was cancelled by the claimant.`, { type: 'expense_cancelled', claim_id: id });
  return { ok: true };
}

/**
 * Submit a draft (or resubmit a rejected) claim: check it against the policy,
 * auto-approve when the policy allows, otherwise route to the first approver up
 * the reporting line.
 */
export async function submitClaim(actor: Actor, id: string) {
  const c = await loadOwnClaim(actor, id);
  if (!['draft', 'rejected'].includes(c.status)) throw new AppError(400, 'Only a draft or rejected claim can be submitted', 'BAD_STATE');

  // Connected-B2B flow (Spark & Ray): a clarification (the purpose of the spend)
  // is mandatory before an expense can be submitted. Mirrors the mandatory-remark
  // machinery on reject. No effect for any other tenant.
  // (A database that never ran the link migration has no clarification column, so nothing could have been
  // stored — requiring it there would make every submit fail for good.)
  if (isB2bClient(actor.client_id) && 'clarification' in c && !String(c.clarification ?? '').trim()) {
    throw new AppError(400, 'Add a clarification (the purpose of this expense) before submitting', 'CLARIFICATION_REQUIRED');
  }

  const v2 = await hasPolicyV2();
  const policy = await resolvePolicyForUserId(actor.org_id, actor.client_id ?? null, actor.id);
  let items = await loadItems(id);
  if (!items.length) throw new AppError(400, 'Add at least one line before submitting', 'EMPTY');

  // Travel allowance by vehicle: a draft may have been saved before the rates changed, so price
  // each trip at the policy's current rate for its vehicle.
  if (vehicleFlowOn(policy.rules)) {
    for (const it of items) {
      if (it.category !== 'mileage') continue;
      if (isGpsDistanceLine(it, policy.rules)) {
        // A GPS-distance line: its distance was measured against the GPS when it was saved, so it is only
        // re-priced here (the vehicle's rate may have changed since) — never wiped like an odometer-less line.
        const vehicle = withSoleVehicle(it, policy.rules.vehicle_rates).vehicle_type;
        const rate = policy.rules.vehicle_rates!.find((r) => r.id === vehicle);
        const amount = rate ? round2(Number(it.distance_km) * rate.rate_per_km) : 0;
        if (amount !== Number(it.amount)) {
          await supabaseAdmin.from('expense_claim_items').update({ amount }).eq('id', it.id);
          it.amount = amount;
        }
        continue;
      }
      const priced = priceVehicleLine(it as any, policy.rules.vehicle_rates!) as any;
      const patch: Record<string, unknown> = {};
      if (Number(priced.amount) !== Number(it.amount) || Number(priced.distance_km ?? 0) !== Number(it.distance_km ?? 0)) {
        patch.amount = priced.amount;
        patch.distance_km = priced.distance_km;
      }
      // A line saved without a vehicle under a one-vehicle policy is stored with that vehicle. (Only when the
      // row actually has the column: a database that has not run expense_odometer.sql has no vehicle_type.)
      if (priced.vehicle_type !== it.vehicle_type && Object.prototype.hasOwnProperty.call(it, 'vehicle_type')) {
        patch.vehicle_type = priced.vehicle_type;
      }
      if (Object.keys(patch).length) {
        await supabaseAdmin.from('expense_claim_items').update(patch).eq('id', it.id);
        Object.assign(it, patch);
      }
    }
  }
  // Price any mileage line that has a distance but no amount yet.
  for (const it of items) {
    if (it.category === 'mileage' && Number(it.distance_km) > 0 && !(Number(it.amount) > 0)) {
      const amount = round2(Number(it.distance_km) * policy.rules.mileage_rate);
      await supabaseAdmin.from('expense_claim_items').update({ amount }).eq('id', it.id);
      it.amount = amount;
    }
  }
  items = items.map((i) => ({ ...i }));
  const claimedKm = round2(items.filter((i) => i.category === 'mileage').reduce((s, i) => s + Number(i.distance_km || 0), 0));

  // GPS cross-check across the span of the claim's dates.
  let gpsKm: number | null = c.gps_derived_km == null ? null : Number(c.gps_derived_km);
  if (claimedKm > 0 && gpsKm == null) {
    const dates = items.map((i) => String(i.item_date || '').slice(0, 10)).filter(Boolean).sort();
    if (dates.length) {
      try { gpsKm = (await mileageFromTrail(actor.org_id, actor.id, `${dates[0]}T00:00:00.000Z`, `${dates[dates.length - 1]}T23:59:59.999Z`)).distance_km; }
      catch (e: any) { logger.warn(`[expenses] mileage cross-check failed: ${e?.message || e}`); }
    }
  }

  const a = await analyze(actor.org_id, actor.id, id, items, policy, gpsKm);
  if (a.blocking.length) throw new PolicyBlockedError(a.blocking);
  await persistFlags(items, a.flaggedItemIds);

  const total = a.total;
  const summary = await buildSummary({ ...c, currency: policy.currency, total_amount: total, distance_km: claimedKm || null, gps_derived_km: gpsKm }, items, a.violations);
  const round = Number(c.submit_count ?? 0) + 1;
  const now = new Date().toISOString();
  const auto = canAutoApprove(policy, total, a.violations);

  // A fresh round: previous decisions are cleared (the trail keeps them).
  if (v2) await supabaseAdmin.from('expense_claim_items').update({ decision: null, decision_note: null, decided_by: null, decided_at: null }).eq('claim_id', id);

  const approver_id = auto ? null : await supervisorOf(actor.id);
  const base: any = {
    status: auto ? 'approved' : 'submitted', total_amount: total, distance_km: claimedKm || null, gps_derived_km: gpsKm,
    ai_flags: a.violations.map(stripFlag), ai_summary: summary, approver_id, current_level: 1, currency: policy.currency,
    submitted_at: now, updated_at: now,
    reviewed_by: null, reviewed_at: auto ? now : null,
    review_note: auto ? `Auto-approved by policy "${policy.name}"` : null,
  };
  if (v2) Object.assign(base, {
    policy_id: policy.id ?? null, policy_name: policy.name, policy_snapshot: policy,
    approved_amount: auto ? total : null, submit_count: round, auto_approved: auto,
  });
  const { error } = await supabaseAdmin.from('expense_claims').update(base).eq('id', id);
  if (error) throw dbFailure(error, 'submit the claim');

  const roundCol = v2 ? { round } : {};
  const { data: me } = await supabaseAdmin.from('users').select('name').eq('id', actor.id).maybeSingle();
  const claimantName = (me as any)?.name || 'A team member';

  if (auto) {
    if (v2) await supabaseAdmin.from('expense_claim_items').update({ decision: 'approved', decided_at: now }).eq('claim_id', id);
    await supabaseAdmin.from('expense_approvals').insert({
      claim_id: id, org_id: actor.org_id, level: 1, approver_id: null, status: 'approved',
      note: `Auto-approved by policy "${policy.name}"`, decided_at: now, ...roundCol,
    });
    await notify(actor.org_id, actor.id, 'Expense claim approved',
      `${c.claim_no || 'Your claim'} for ${fmt(policy, total)} was approved automatically.`, { type: 'expense_decision', claim_id: id, decision: 'approved' });
    return getClaim(actor, id);
  }

  await supabaseAdmin.from('expense_approvals').insert({ claim_id: id, org_id: actor.org_id, level: 1, approver_id, status: 'pending', ...roundCol });

  // 1) The direct supervisor, when one is set.
  if (approver_id) {
    await notify(actor.org_id, approver_id, 'Expense claim to review',
      `${claimantName} submitted ${fmt(policy, total)} — ${summary}`, { type: 'expense_submitted', claim_id: id });
  } else {
    logger.warn(`[expenses] claim ${id} submitted but claimant ${actor.id} has no supervisor — admins/managers notified instead.`);
  }
  // 2) The org's admins/managers, so a claim is never missed when no supervisor is set.
  try {
    const approvers = await resolveExpenseApprovers(actor.org_id, actor.client_id ?? null, actor.id);
    await notifyUsers(approvers.filter((x) => x !== approver_id), {
      orgId: actor.org_id, kind: 'expense_submitted', title: 'Expense claim to review',
      body: `${claimantName} submitted ${fmt(policy, total)} for approval.`, data: { claim_id: id },
    });
  } catch (e: any) { logger.warn(`[expenses] approver fan-out failed: ${e?.message || e}`); }

  return getClaim(actor, id);
}

// ── mileage helper (suggest an amount from the trail) ───────────────────────
export async function mileageSuggestion(actor: Actor, fromISO: string, toISO: string, forUserId?: string) {
  const userId = forUserId && isApprover(actor) ? forUserId : actor.id;
  const m = await mileageFromTrail(actor.org_id, userId, fromISO, toISO);
  const policy = await resolvePolicy(actor.org_id, actor.client_id ?? null, await policyUserOf(userId));
  return { ...m, mileage_rate: policy.rules.mileage_rate, currency: policy.currency, suggested_amount: round2(m.distance_km * policy.rules.mileage_rate) };
}

// ── approver ────────────────────────────────────────────────────────────────
async function filterByCity(rows: any[], city?: string) {
  if (!city || !rows.length) return rows;
  const ids = Array.from(new Set(rows.map((r) => r.user_id).filter(Boolean)));
  const { data: us } = await supabaseAdmin.from('users').select('id, city').in('id', ids);
  const cityOf = new Map((us ?? []).map((u: any) => [u.id, (u.city || '').toLowerCase()]));
  return rows.filter((r) => cityOf.get(r.user_id) === city.toLowerCase());
}

export async function pendingForApprover(actor: Actor, city?: string, limit = 200) {
  let q = supabaseAdmin.from('expense_claims').select('*').eq('org_id', actor.org_id).eq('status', 'submitted')
    .order('submitted_at', { ascending: false }).limit(limit);
  if (!isApprover(actor)) q = q.eq('approver_id', actor.id);
  const { data, error } = await q;
  if (error) throw new AppError(500, error.message, 'DB');
  return stampLinks(await stampNames(await filterByCity((data as any[]) || [], city)));
}

/** Approved claims across the org still awaiting reimbursement (admin/finance). */
export async function awaitingReimbursement(actor: Actor, city?: string, limit = 200) {
  if (!isApprover(actor)) throw new AppError(403, 'Only an admin can view reimbursements', 'FORBIDDEN');
  const { data, error } = await supabaseAdmin.from('expense_claims').select('*')
    .eq('org_id', actor.org_id).eq('status', 'approved').order('reviewed_at', { ascending: true }).limit(limit);
  if (error) throw new AppError(500, error.message, 'DB');
  return stampLinks(await stampNames(await filterByCity((data as any[]) || [], city)));
}

export interface LineDecisionInput { id: string; decision: 'approved' | 'rejected'; note?: string | null }
export interface DecisionInput { decision: 'approved' | 'rejected'; note?: string | null; items?: LineDecisionInput[] }

/**
 * Approve or reject at the current level.
 *
 *   - Rejecting needs a remark — for the whole claim, and for any single line.
 *   - Lines can be decided one by one; the claim then pays out the approved
 *     lines only (a partial approval). If every line ends up rejected the claim
 *     is rejected and needs an overall remark.
 *   - A claim over the policy's escalation limit climbs to the approver's own
 *     manager instead of finalising, up to MAX_APPROVAL_LEVELS.
 */
export async function decide(actor: Actor, id: string, input: DecisionInput) {
  const note = (input.note ?? '').toString().trim();
  const c = await loadClaim(actor.org_id, id);
  if (c.status !== 'submitted') throw new AppError(400, 'This claim is not awaiting approval', 'BAD_STATE');
  if (!isApprover(actor) && c.approver_id !== actor.id) throw new AppError(403, 'You are not the current approver for this claim', 'FORBIDDEN');

  const v2 = await hasPolicyV2();
  const items = await loadItems(id);
  const byId = new Map(items.map((i) => [i.id, i]));

  // Work out the decision on every line.
  const line = new Map<string, { decision: 'approved' | 'rejected'; note: string | null }>();
  const given = new Map((input.items ?? []).map((l) => [l.id, l]));
  if (v2) {
    for (const l of given.values()) {
      if (!byId.has(l.id)) throw new AppError(400, 'One of the lines does not belong to this claim', 'VALIDATION');
      if (l.decision === 'rejected' && !(l.note ?? '').trim()) {
        const it = byId.get(l.id);
        throw new AppError(400, `Add a remark for the rejected ${it.category} line (${fmt(c, it.amount)}).`, 'REMARK_REQUIRED');
      }
    }
    for (const it of items) {
      const g = given.get(it.id);
      if (g) line.set(it.id, { decision: g.decision, note: (g.note ?? '').trim() || null });
      else if (input.decision === 'rejected') line.set(it.id, { decision: 'rejected', note: note || null });
      else line.set(it.id, { decision: 'approved', note: null });
    }
  }

  let decision = input.decision;
  if (decision === 'rejected' && !note) throw new AppError(400, 'Add a remark explaining why this claim is rejected.', 'REMARK_REQUIRED');
  if (decision === 'approved' && v2 && items.length && items.every((i) => line.get(i.id)?.decision === 'rejected')) {
    if (!note) throw new AppError(400, 'Every line is rejected — add an overall remark for the claim.', 'REMARK_REQUIRED');
    decision = 'rejected';
  }

  const approvedItems = v2 ? items.filter((i) => line.get(i.id)?.decision !== 'rejected') : items;
  const approvedAmount = decision === 'rejected' ? 0 : round2(approvedItems.reduce((s, i) => s + Number(i.amount || 0), 0));
  const rejectedLines = v2 ? items.filter((i) => line.get(i.id)?.decision === 'rejected') : [];
  const now = new Date().toISOString();

  // Record each line's decision on the line itself and as a frozen trail snapshot.
  const snapshot = v2 ? items.map((i) => ({ item_id: i.id, category: i.category, amount: Number(i.amount || 0), decision: line.get(i.id)?.decision, note: line.get(i.id)?.note ?? null })) : null;
  if (v2) {
    for (const it of items) {
      const d = line.get(it.id)!;
      await supabaseAdmin.from('expense_claim_items').update({ decision: d.decision, decision_note: d.note, decided_by: actor.id, decided_at: now }).eq('id', it.id);
    }
  }
  // Record who actually decided (an admin may act on the assigned approver's behalf).
  const trailUpdate: any = { status: decision, note: note || null, decided_at: now, approver_id: actor.id };
  if (v2) trailUpdate.item_decisions = snapshot;
  await supabaseAdmin.from('expense_approvals').update(trailUpdate).eq('claim_id', id).eq('level', c.current_level).eq('status', 'pending');

  if (decision === 'rejected') {
    const patch: any = { status: 'rejected', reviewed_by: actor.id, reviewed_at: now, review_note: note, approver_id: null, updated_at: now };
    if (v2) patch.approved_amount = null;
    await supabaseAdmin.from('expense_claims').update(patch).eq('id', id);
    // `reason` / `claim_no` ride along in data so the apps can show the remark and open the claim for
    // editing straight from the notification (the reason is also in the body, as before).
    await notify(actor.org_id, c.user_id, 'Expense claim rejected', `${c.claim_no || 'Your claim'} was rejected: ${note}`,
      { type: 'expense_decision', claim_id: id, decision: 'rejected', claim_no: String(c.claim_no ?? ''), reason: note.slice(0, REJECT_REASON_MAX) });
    return { ok: true, status: 'rejected' };
  }

  // Approved at this level — escalate if the approved amount is over the limit.
  const policy: ExpensePolicy = c.policy_snapshot?.rules ? c.policy_snapshot : await resolvePolicy(actor.org_id, c.client_id ?? null, await policyUserOf(c.user_id));
  const limit = policy.rules.escalate_over;
  if (limit != null && approvedAmount > Number(limit) && c.current_level < MAX_APPROVAL_LEVELS) {
    const nextApprover = await supervisorOf(actor.id);
    const { data: trail } = await supabaseAdmin.from('expense_approvals').select('approver_id').eq('claim_id', id);
    const visited = new Set((trail ?? []).map((t: any) => t.approver_id).filter(Boolean));
    if (nextApprover && !visited.has(nextApprover)) {
      const nextLevel = c.current_level + 1;
      await supabaseAdmin.from('expense_claims').update({ approver_id: nextApprover, current_level: nextLevel, updated_at: now }).eq('id', id);
      await supabaseAdmin.from('expense_approvals').insert({
        claim_id: id, org_id: actor.org_id, level: nextLevel, approver_id: nextApprover, status: 'pending', ...(v2 ? { round: Number(c.submit_count ?? 1) } : {}),
      });
      await notify(actor.org_id, nextApprover, 'Expense claim to review (escalated)',
        `${c.claim_no || 'A claim'} for ${fmt(c, approvedAmount)} needs your sign-off — ${c.ai_summary || ''}`.trim(), { type: 'expense_submitted', claim_id: id });
      await notify(actor.org_id, c.user_id, 'Expense claim escalated',
        `${c.claim_no || 'Your claim'} was approved and escalated to the next manager for final sign-off.`, { type: 'expense_escalated', claim_id: id });
      return { ok: true, status: 'submitted', escalated: true, level: nextLevel, approved_amount: approvedAmount };
    }
  }

  const patch: any = { status: 'approved', reviewed_by: actor.id, reviewed_at: now, review_note: note || null, approver_id: null, updated_at: now };
  if (v2) patch.approved_amount = approvedAmount;
  await supabaseAdmin.from('expense_claims').update(patch).eq('id', id);

  const partial = rejectedLines.length > 0;
  // Every distinct remark on a rejected line, so the claimant knows what to fix (body only).
  const lineReasons = Array.from(new Set(rejectedLines.map((l) => line.get(l.id)?.note).filter((n): n is string => !!n))).join('; ');
  await notify(actor.org_id, c.user_id, partial ? 'Expense claim partly approved' : 'Expense claim approved',
    partial
      ? `${c.claim_no || 'Your claim'}: ${fmt(c, approvedAmount)} of ${fmt(c, c.total_amount)} approved. ${rejectedLines.length} line(s) rejected${lineReasons ? ` — ${lineReasons.slice(0, REJECT_REASON_MAX)}` : ''}.`
      : `${c.claim_no || 'Your claim'} for ${fmt(c, approvedAmount)} was approved.`,
    { type: 'expense_decision', claim_id: id, decision: 'approved' });
  return { ok: true, status: 'approved', approved_amount: approvedAmount, rejected_lines: rejectedLines.length };
}

/** Decide many claims at once. Each is processed on its own; failures are reported, not fatal. */
export async function bulkDecide(actor: Actor, ids: string[], decision: 'approved' | 'rejected', note?: string | null) {
  if (decision === 'rejected' && !(note ?? '').trim()) throw new AppError(400, 'Add a remark explaining why these claims are rejected.', 'REMARK_REQUIRED');
  const done: Array<{ id: string; status: string }> = [];
  const failed: Array<{ id: string; error: string }> = [];
  for (const id of Array.from(new Set(ids)).slice(0, 100)) {
    try { const r = await decide(actor, id, { decision, note }); done.push({ id, status: r.status }); }
    catch (e: any) { failed.push({ id, error: e?.message || 'Failed' }); }
  }
  return { done, failed };
}

/** Mark an approved claim reimbursed (admin/finance). Pays the approved amount. */
export async function reimburse(actor: Actor, id: string, ref?: string) {
  if (!isApprover(actor)) throw new AppError(403, 'Only an admin can mark a claim reimbursed', 'FORBIDDEN');
  const c = await loadClaim(actor.org_id, id);
  if (c.status !== 'approved') throw new AppError(400, 'Only an approved claim can be reimbursed', 'BAD_STATE');
  const now = new Date().toISOString();
  await supabaseAdmin.from('expense_claims').update({ status: 'reimbursed', reimbursed_at: now, reimbursed_ref: ref ?? null, updated_at: now }).eq('id', id);
  const paid = c.approved_amount != null ? Number(c.approved_amount) : Number(c.total_amount);
  await notify(actor.org_id, c.user_id, 'Expense reimbursed', `${c.claim_no || 'Your claim'} for ${fmt(c, paid)} was reimbursed${ref ? ` (ref ${ref})` : ''}.`,
    { type: 'expense_reimbursed', claim_id: id });
  return { ok: true, status: 'reimbursed' };
}
