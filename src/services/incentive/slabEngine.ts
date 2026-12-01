/**
 * Unit-slab incentive maths — RETROSPECTIVE (whole-day) rates.
 *
 * This is the shape of incentive where reaching a slab re-prices EVERY unit
 * sold that day, rather than paying each slab's rate only on the units inside
 * it. Allergenix Diagnostic's Allermap360 plan is the first user:
 *
 *     2 packages  ->  Rs 500/pkg  ->  Rs 1,000
 *     5 packages  ->  Rs 800/pkg  ->  Rs 4,000   (not 4x500 + 1x800)
 *    10 packages  ->  Rs 1,200/pkg -> Rs 12,000
 *
 * Contrast with the two engines already in the codebase, neither of which can
 * express that — hence this module rather than a flag on one of them:
 *
 *   - `services/distribution/incentive.service.ts` pays a flat PERCENTAGE of
 *     an order's value (`incentive_rules.rate_pct`). No units, no slabs.
 *   - the fieldpay plan (`lib/hrms/field/types.ts` -> `IncentivePlan.bands`)
 *     pays MARGINAL bands on monthly revenue ATTAINMENT %. Marginal, monthly,
 *     and revenue-based: three mismatches.
 *
 * Nothing here is client-specific. A plan is data (slab rows loaded from
 * `incentive_slab_plans`), so a second tenant with different numbers — or
 * Allergenix revising theirs — is a row change, never a code change. The
 * published rate tables live in the DB; `tests/incentiveSlabEngine.test.ts`
 * pins the maths against every row Allergenix published.
 */

/**
 * One rate row. `maxQty: null` means "and above" — the open-ended top slab.
 * Bounds are INCLUSIVE on both ends and expressed in whole units.
 */
export interface IncentiveSlab {
  minQty: number;
  maxQty: number | null;
  ratePerUnit: number;
}

export interface SlabPlan {
  /** Ordered or unordered; `rateFor` does not rely on the array's order. */
  slabs: IncentiveSlab[];
}

/** Why a quantity earned nothing, so the UI can say so instead of showing a bare 0. */
export type ZeroReason = 'no_sales' | 'below_first_slab' | 'no_plan';

export interface SlabOutcome {
  qty: number;
  /** The rate that applies to ALL `qty` units (0 when nothing is earned). */
  ratePerUnit: number;
  /** `ratePerUnit * qty`, in whole rupees. */
  amount: number;
  /** Set only when `amount` is 0, to explain which case it was. */
  zeroReason?: ZeroReason;
}

/** Integer unit count, floored at 0 — a negative or fractional count never pays. */
function normaliseQty(qty: number): number {
  if (!Number.isFinite(qty) || qty <= 0) return 0;
  return Math.floor(qty);
}

/**
 * The rate per unit that a given day's quantity earns, or 0 when the quantity
 * falls below every slab (the "incentive starts at the 2nd sale" rule is just
 * a plan whose lowest slab starts at 2).
 *
 * Slabs are matched on an inclusive range. Where a plan's rows overlap — a
 * misconfiguration rather than something we want to guess at — the HIGHEST
 * matching rate wins, so an admin's edit can never silently underpay.
 */
export function rateFor(qty: number, slabs: IncentiveSlab[]): number {
  const n = normaliseQty(qty);
  if (n === 0 || !slabs?.length) return 0;

  let rate = 0;
  for (const s of slabs) {
    const min = Number(s.minQty);
    const max = s.maxQty == null ? Infinity : Number(s.maxQty);
    if (!Number.isFinite(min) || min < 0) continue;
    if (n < min || n > max) continue;
    const r = Number(s.ratePerUnit);
    if (Number.isFinite(r) && r > rate) rate = r;
  }
  return rate > 0 ? rate : 0;
}

/**
 * What one person earns on one day for `qty` units under `plan`.
 *
 * The retrospective rule is the single multiplication below: the slab reached
 * re-prices the whole day, so there is no per-band accumulation anywhere.
 */
export function outcomeFor(qty: number, plan: SlabPlan | null | undefined): SlabOutcome {
  const n = normaliseQty(qty);
  if (!plan?.slabs?.length) {
    return { qty: n, ratePerUnit: 0, amount: 0, zeroReason: 'no_plan' };
  }
  if (n === 0) {
    return { qty: 0, ratePerUnit: 0, amount: 0, zeroReason: 'no_sales' };
  }
  const ratePerUnit = rateFor(n, plan.slabs);
  if (ratePerUnit === 0) {
    return { qty: n, ratePerUnit: 0, amount: 0, zeroReason: 'below_first_slab' };
  }
  // Rates and counts are both whole numbers in every plan we support, so this
  // is exact; Math.round guards an admin who enters a fractional rate.
  return { qty: n, ratePerUnit, amount: Math.round(ratePerUnit * n) };
}

/** One team member's contribution to a manager's referral earnings. */
export interface ReferralLine extends SlabOutcome {
  userId: string;
  name: string | null;
}

/**
 * A manager's referral earnings for one day.
 *
 * IMPORTANT, and easy to get wrong: the referral rate is decided by EACH team
 * member's own daily count, not by the team's combined total. Two reports who
 * each sell 2 packages earn the manager 2 x (2 x Rs 250) = Rs 1,000 — not the
 * 4-package rate on 4 packages. The spec's column heading is "MR's Daily
 * Package Sales", so the slab is per MR, and a manager cannot be pushed into a
 * higher slab by adding people to their team.
 */
export function referralOutcome(
  reports: Array<{ userId: string; name?: string | null; qty: number }>,
  plan: SlabPlan | null | undefined,
): { lines: ReferralLine[]; total: number } {
  const lines: ReferralLine[] = (reports ?? []).map((r) => ({
    userId: r.userId,
    name: r.name ?? null,
    ...outcomeFor(r.qty, plan),
  }));
  const total = lines.reduce((sum, l) => sum + l.amount, 0);
  return { lines, total };
}
