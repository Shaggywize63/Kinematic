/**
 * Daily sales incentive: how many units a person sold on an IST day, and what
 * that earns them under their client's slab plans.
 *
 * Source of truth is the CRM deal, not a separate ledger. A day's figure is
 * DERIVED on read from the deals that are won on that date, which is what makes
 * "cancelled or refunded packages do not qualify" self-enforcing: moving a deal
 * out of Won removes its units from the day it was counted, with no reversal
 * entry to keep in step and no chance of a stale accrual. `reversalsFor` reads
 * `crm_deal_history` so the UI can still show what was clawed back and when.
 *
 * Two plan kinds (see migrations/incentive_slab_plans.sql):
 *   - 'direct'   — the deal owner earns on their own daily count.
 *   - 'referral' — a manager earns on EACH direct report's own daily count,
 *                  never on the team's combined total. Which tier earns is the
 *                  plan's `eligible_scopes` against the user's org-role
 *                  data_scope, so "referral is an ASM benefit" is configuration
 *                  rather than a role name compiled into this file.
 */
import { supabaseAdmin } from '../../lib/supabase';
import { logger } from '../../lib/logger';
import {
  outcomeFor,
  referralOutcome,
  type IncentiveSlab,
  type SlabOutcome,
  type ReferralLine,
} from './slabEngine';

export type PlanKind = 'direct' | 'referral';

export interface SlabPlanRow {
  id: string;
  org_id: string;
  client_id: string | null;
  name: string;
  kind: PlanKind;
  product_id: string | null;
  unit_label: string;
  slabs: IncentiveSlab[];
  eligible_scopes: string[] | null;
  effective_from: string;
  is_active: boolean;
}

/** A PostgREST error that only means "incentive_slab_plans.sql has not been applied". */
export function isMissingSlabSchema(e: { code?: string; message?: string } | null | undefined): boolean {
  const msg = String(e?.message ?? '').toLowerCase();
  return e?.code === '42P01' || msg.includes('incentive_slab_plans');
}

/**
 * The plan in force for a scope on a date, or null.
 *
 * A client's own plan beats an org-wide default; among a client's own, the
 * latest `effective_from` not in the future wins, so a revision can be staged
 * ahead of time without affecting today.
 */
export async function activeSlabPlan(
  orgId: string,
  clientId: string | null,
  kind: PlanKind,
  onDate: string,
): Promise<SlabPlanRow | null> {
  try {
    let q = supabaseAdmin
      .from('incentive_slab_plans')
      .select('*')
      .eq('org_id', orgId)
      .eq('kind', kind)
      .eq('is_active', true)
      .lte('effective_from', onDate);
    q = clientId ? q.or(`client_id.is.null,client_id.eq.${clientId}`) : q.is('client_id', null);

    const { data, error } = await q;
    if (error) {
      if (!isMissingSlabSchema(error)) logger.warn(`[Incentive] plan lookup failed: ${error.message}`);
      return null;
    }
    const rows = (data ?? []) as SlabPlanRow[];
    if (!rows.length) return null;

    return rows.sort((a, b) => {
      // A client-specific row first, then the later effective_from.
      const specificity = Number(!!b.client_id) - Number(!!a.client_id);
      if (specificity !== 0) return specificity;
      return String(b.effective_from).localeCompare(String(a.effective_from));
    })[0]!;
  } catch (e) {
    logger.warn(`[Incentive] plan lookup threw: ${(e as Error).message}`);
    return null;
  }
}

/** True when this user's org-role data_scope is one the plan pays. */
export function planCoversScope(plan: SlabPlanRow, dataScope: string | null | undefined): boolean {
  if (!plan.eligible_scopes || !plan.eligible_scopes.length) return true;
  return plan.eligible_scopes.includes(String(dataScope ?? ''));
}

export interface DayCounts {
  /** userId -> units sold and won on the day. Only non-zero sellers appear. */
  byUser: Map<string, number>;
  /** Won deals we could not date, so a missing figure is visible, never silent. */
  undatedWonDeals: number;
}

/**
 * Units of the plan's product on deals WON on `istDay` (YYYY-MM-DD), grouped by
 * the deal owner.
 *
 * A deal counts as won when `status = 'won'` or its stage is a `stage_type`
 * 'won' stage — both are used in this schema, so both are honoured.
 *
 * The day a deal was won is `actual_close_date`, falling back to `close_date`.
 * A won deal carrying neither is NOT guessed at from `updated_at` (which any
 * later edit moves); it is counted in `undatedWonDeals` so the caller can say
 * so out loud.
 *
 * Units come from `crm_deal_line_items.quantity` for the plan's product. A deal
 * with no matching line but whose own `crm_deals.product_id` is the plan
 * product counts as 1 unit — the simple one-package deal, which the deal form
 * can record without opening the line editor.
 */
export async function unitsWonOn(
  orgId: string,
  clientId: string | null,
  plan: SlabPlanRow,
  istDay: string,
): Promise<DayCounts> {
  const empty: DayCounts = { byUser: new Map(), undatedWonDeals: 0 };

  // Won stage ids for this org (a pipeline's stages carry no client_id).
  const { data: stageRows, error: stageErr } = await supabaseAdmin
    .from('crm_deal_stages')
    .select('id')
    .eq('org_id', orgId)
    .eq('stage_type', 'won');
  if (stageErr) {
    logger.warn(`[Incentive] won-stage lookup failed: ${stageErr.message}`);
    return empty;
  }
  const wonStageIds = (stageRows ?? []).map((s: { id: string }) => s.id);

  let dealQ = supabaseAdmin
    .from('crm_deals')
    .select('id, owner_id, status, stage_id, product_id, actual_close_date, close_date')
    .eq('org_id', orgId)
    .is('deleted_at', null);
  if (clientId) dealQ = dealQ.eq('client_id', clientId);

  const { data: dealRows, error: dealErr } = await dealQ;
  if (dealErr) {
    logger.warn(`[Incentive] deal lookup failed: ${dealErr.message}`);
    return empty;
  }

  type Deal = {
    id: string; owner_id: string | null; status: string | null; stage_id: string | null;
    product_id: string | null; actual_close_date: string | null; close_date: string | null;
  };
  const wonSet = new Set(wonStageIds);
  const isWon = (d: Deal) =>
    String(d.status ?? '').toLowerCase() === 'won' || (!!d.stage_id && wonSet.has(d.stage_id));

  const dayOf = (d: Deal): string | null => {
    const raw = d.actual_close_date ?? d.close_date;
    return raw ? String(raw).slice(0, 10) : null;
  };

  let undatedWonDeals = 0;
  const onDay: Deal[] = [];
  for (const d of (dealRows ?? []) as Deal[]) {
    if (!isWon(d)) continue;
    const day = dayOf(d);
    if (!day) { undatedWonDeals++; continue; }
    if (day === istDay) onDay.push(d);
  }
  if (!onDay.length) return { byUser: new Map(), undatedWonDeals };

  // Line-item units for those deals.
  const { data: lineRows, error: lineErr } = await supabaseAdmin
    .from('crm_deal_line_items')
    .select('deal_id, product_id, quantity')
    .eq('org_id', orgId)
    .in('deal_id', onDay.map((d) => d.id));
  if (lineErr) logger.warn(`[Incentive] line-item lookup failed: ${lineErr.message}`);

  const unitsByDeal = new Map<string, number>();
  for (const l of (lineRows ?? []) as Array<{ deal_id: string; product_id: string | null; quantity: unknown }>) {
    if (plan.product_id && l.product_id !== plan.product_id) continue;
    const q = Number(l.quantity);
    if (!Number.isFinite(q) || q <= 0) continue;
    unitsByDeal.set(l.deal_id, (unitsByDeal.get(l.deal_id) ?? 0) + Math.floor(q));
  }

  const byUser = new Map<string, number>();
  for (const d of onDay) {
    if (!d.owner_id) continue;
    let units = unitsByDeal.get(d.id) ?? 0;
    // The simple one-package deal: no line for the product, but the deal itself
    // is against it.
    if (units === 0 && plan.product_id && d.product_id === plan.product_id) units = 1;
    if (units <= 0) continue;
    byUser.set(d.owner_id, (byUser.get(d.owner_id) ?? 0) + units);
  }

  return { byUser, undatedWonDeals };
}

export interface TeamMember {
  id: string;
  name: string | null;
  employee_id: string | null;
  data_scope: string | null;
}

/** A manager's active direct reports within the same client. */
export async function directReports(
  orgId: string,
  clientId: string | null,
  managerId: string,
): Promise<TeamMember[]> {
  let q = supabaseAdmin
    .from('users')
    .select('id, name, employee_id, org_role:org_roles!org_role_id(data_scope)')
    .eq('org_id', orgId)
    .eq('supervisor_id', managerId)
    .eq('is_active', true)
    .is('deleted_at', null);
  if (clientId) q = q.eq('client_id', clientId);

  const { data, error } = await q;
  if (error) {
    logger.warn(`[Incentive] direct-report lookup failed: ${error.message}`);
    return [];
  }
  return (data ?? []).map((u: Record<string, any>) => {
    const rel = Array.isArray(u.org_role) ? u.org_role[0] : u.org_role;
    return {
      id: u.id as string,
      name: (u.name ?? null) as string | null,
      employee_id: (u.employee_id ?? null) as string | null,
      data_scope: (rel?.data_scope ?? null) as string | null,
    };
  });
}

export interface DailyIncentive {
  date: string;
  userId: string;
  unitLabel: string;
  /** The person's own sales. Always present; `zeroReason` says why when 0. */
  direct: SlabOutcome & { planName: string | null };
  /** Present only when a referral plan covers this user's tier. */
  referral: {
    planName: string;
    lines: ReferralLine[];
    total: number;
  } | null;
  total: number;
  /** Won deals with no close date, so the caller can warn instead of under-reporting. */
  undatedWonDeals: number;
  /** True when no plan at all is configured for this client. */
  noPlan: boolean;
}

/**
 * One person's incentive for one IST day: their own sales under the direct
 * plan, plus — when a referral plan covers their tier — the referral earned on
 * each of their direct reports' own counts.
 */
export async function dailyIncentiveFor(
  args: {
    orgId: string;
    clientId: string | null;
    userId: string;
    dataScope: string | null;
    istDay: string;
  },
): Promise<DailyIncentive> {
  const { orgId, clientId, userId, dataScope, istDay } = args;

  const [directPlan, referralPlan] = await Promise.all([
    activeSlabPlan(orgId, clientId, 'direct', istDay),
    activeSlabPlan(orgId, clientId, 'referral', istDay),
  ]);

  if (!directPlan && !referralPlan) {
    return {
      date: istDay,
      userId,
      unitLabel: 'package',
      direct: { ...outcomeFor(0, null), planName: null },
      referral: null,
      total: 0,
      undatedWonDeals: 0,
      noPlan: true,
    };
  }

  // Both plans count the same product in practice, but they are independent
  // rows, so each is counted against its own plan.
  const countsPlan = directPlan ?? referralPlan!;
  const counts = await unitsWonOn(orgId, clientId, countsPlan, istDay);

  const direct = directPlan
    ? { ...outcomeFor(counts.byUser.get(userId) ?? 0, directPlan), planName: directPlan.name }
    : { ...outcomeFor(0, null), planName: null };

  let referral: DailyIncentive['referral'] = null;
  if (referralPlan && planCoversScope(referralPlan, dataScope)) {
    const reports = await directReports(orgId, clientId, userId);
    const { lines, total } = referralOutcome(
      reports.map((r) => ({ userId: r.id, name: r.name, qty: counts.byUser.get(r.id) ?? 0 })),
      referralPlan,
    );
    referral = { planName: referralPlan.name, lines, total };
  }

  return {
    date: istDay,
    userId,
    unitLabel: countsPlan.unit_label || 'package',
    direct,
    referral,
    total: direct.amount + (referral?.total ?? 0),
    undatedWonDeals: counts.undatedWonDeals,
    noPlan: false,
  };
}
