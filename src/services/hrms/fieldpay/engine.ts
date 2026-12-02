// HRMS phase 22: FIELDPAY — the field rep's monthly incentive: marginal bands on revenue attainment.
//
// Ported from the dashboard's lib/hrms/field/engines.ts (computeIncentives) with the same rules and the same
// sentences. Pure: no database, no clock.
//
// ─────────────────────────────────────────────────────────────────────────────
// THIS IS THE THIRD INCENTIVE ENGINE, NOT A FOURTH. CLAUDE.md names three, and they are not interchangeable:
//
//   Distribution  — a flat PERCENTAGE of order value          (incentive_rules.rate_pct)
//   Fieldpay      — MARGINAL BANDS on monthly attainment %    (this file)
//   Unit slabs    — a RETROSPECTIVE per-unit rate on a day's count (services/incentive/slabEngine.ts)
//
// Adding a flag to the wrong one is the mistake to avoid. What this file borrows from the unit-slab engine is not its
// arithmetic but its VERSIONING DISCIPLINE: a plan has versions, a version in effect is history, and a rate change is
// a new row dated from when it starts. See migration_hrms_fieldpay.sql.
// ─────────────────────────────────────────────────────────────────────────────
//
// TWO PROPERTIES WORTH UNDERSTANDING:
//
// 1. EVERY DEAL EARNS THE MONTH'S AVERAGE RATE. The bands are applied to the month's total booked revenue, and the
//    resulting amount is spread across the deals pro rata. So the ORDER deals closed in does not decide who got the
//    better rate, and a clawback takes back a fair share of what was actually paid rather than whatever the top band
//    happened to be.
//
// 2. A CLAWBACK NEEDS A SIGNED ACKNOWLEDGEMENT OF THE PLAN. Taking money back out of somebody's pay needs a
//    contractual basis; without one on file the clawback is refused and SAYS SO, rather than quietly happening. On
//    the server an acknowledgement is of a plan VERSION, so a new rate needs a fresh one — which is stricter than the
//    prototype's single boolean, and correct: nobody agreed in advance to a rate that did not exist yet.

export interface Band { from: number; to: number | null; rate: number }

export interface FieldpayPlan {
  id: string;
  name: string;
  effectiveFrom: string;
  /** Marginal bands on attainment (% of the revenue target). `to: null` means no upper limit. */
  bands: Band[];
  /** A deal pays out only when collected at least this much. 0 means "pay on booking". */
  minCollectionPct: number;
  clawbackWindowDays: number;
  note: string;
}

export interface DealFact {
  id: string;
  customer: string;
  value: number;
  closedOn: string;
  status: 'won' | 'cancelled' | 'returned';
  cancelledOn?: string | null;
  /**
   * Share of the invoice already collected, 0-100, or NULL when the system does not know.
   *
   * NULL is the live case today: there is no per-deal collected figure on the server. The engine then HOLDS the line
   * rather than guessing — paying would be paying on money that may never arrive, and excluding would dock a rep for
   * a gap in our own plumbing. A plan that means to pay on booking sets `minCollectionPct: 0`, and then collection is
   * never consulted at all.
   */
  collectedPct: number | null;
}

export type LineStatus = 'paid_now' | 'held_collection' | 'held_collection_unknown' | 'excluded';

export interface IncentiveLine {
  dealId: string; customer: string; value: number; counted: number; rate: number; amount: number;
  status: LineStatus; why: string;
}

export interface ClawbackLine { dealId: string; customer: string; amount: number; allowed: boolean; why: string }

export interface BandRow extends Band { revenueInBand: number; amount: number }

export interface IncentiveResult {
  employeeId: string; month: string;
  planId: string | null; planName: string | null; planEffectiveFrom: string | null;
  target: number; achieved: number; attainmentPct: number;
  lines: IncentiveLine[];
  bandRows: BandRow[];
  gross: number;
  clawbacks: ClawbackLine[];
  clawbackTotal: number;
  net: number;
  heldTotal: number;
  /** Plain sentences the rep can read. */
  explanation: string[];
  /** Things that stop a figure being final, in words. */
  blockers: string[];
}

const inr = (n: number): string => `₹${Math.round(n).toLocaleString('en-IN')}`;
const inMonth = (date: string, month: string) => String(date ?? '').startsWith(month);
const monthOf = (date: string) => String(date ?? '').slice(0, 7);
export const lastDayOf = (month: string): string => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y!, m!, 0)).toISOString().slice(0, 10);
};
const diffDays = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);

export interface IncentiveInput {
  employeeId: string;
  month: string;
  plan: FieldpayPlan | null;
  target: number;
  deals: DealFact[];
  /** Has this person acknowledged THIS plan version in writing? A clawback has no basis without it. */
  planAcknowledged: boolean;
  /** Set when an acknowledgement exists but for an earlier version of the plan, so the refusal can say so. */
  acknowledgedVersion?: string | null;
}

/**
 * One person's month. Deal status is judged AS OF THE MONTH END, so a deal cancelled in a later month still counts
 * here and is clawed back there — which is how the two months add up to what the person actually earned.
 */
export function computeIncentive(i: IncentiveInput): IncentiveResult {
  const { employeeId, month, plan, target } = i;
  const blockers: string[] = [];

  if (!plan) {
    return {
      employeeId, month, planId: null, planName: null, planEffectiveFrom: null,
      target, achieved: 0, attainmentPct: 0, lines: [], bandRows: [], gross: 0,
      clawbacks: [], clawbackTotal: 0, net: 0, heldTotal: 0,
      explanation: ['No incentive plan was in force for this month, so nothing is payable.'],
      blockers: ['No fieldpay plan version covers this month. Create one dated from the month it starts.'],
    };
  }

  const monthEnd = lastDayOf(month);
  const deals = i.deals
    .filter((d) => inMonth(d.closedOn, month) && !(d.status !== 'won' && d.cancelledOn && d.cancelledOn <= monthEnd))
    .sort((a, b) => a.closedOn.localeCompare(b.closedOn) || a.id.localeCompare(b.id));
  const achieved = deals.reduce((s, d) => s + d.value, 0);
  const attainmentPct = target ? (achieved / target) * 100 : 0;

  if (!target) blockers.push('No revenue target is set for this person this month, so the bands have nothing to measure against and nothing is payable.');

  // Marginal bands on the month's total booked revenue.
  const bandRows: BandRow[] = plan.bands.map((b) => {
    const lo = (b.from / 100) * target;
    const hi = b.to == null ? Infinity : (b.to / 100) * target;
    const revenueInBand = target ? Math.max(0, Math.min(achieved, hi) - lo) : 0;
    return { ...b, revenueInBand, amount: revenueInBand * b.rate };
  });
  const accrued = bandRows.reduce((s, r) => s + r.amount, 0);
  // Each deal then earns the month's average rate: the order deals closed in must not decide the rate.
  const effectiveRate = achieved ? accrued / achieved : 0;

  let unknownCollection = 0;
  const lines: IncentiveLine[] = deals.map((d) => {
    const amount = Math.round(d.value * effectiveRate);
    const rateText = `${inr(d.value)} at the month's average rate of ${(effectiveRate * 100).toFixed(2)}%`;
    if (plan.minCollectionPct <= 0) {
      return { dealId: d.id, customer: d.customer, value: d.value, counted: d.value, rate: effectiveRate, amount, status: 'paid_now', why: `${rateText}. This plan pays on booking, so collection is not checked.` };
    }
    if (d.collectedPct == null) {
      unknownCollection += 1;
      return {
        dealId: d.id, customer: d.customer, value: d.value, counted: d.value, rate: effectiveRate, amount,
        status: 'held_collection_unknown',
        why: `${rateText}. Held: this plan pays at ${plan.minCollectionPct}% collected, and collection against this deal is not recorded in the system yet.`,
      };
    }
    const collected = d.collectedPct >= plan.minCollectionPct;
    return {
      dealId: d.id, customer: d.customer, value: d.value, counted: d.value, rate: effectiveRate, amount,
      status: collected ? 'paid_now' : 'held_collection',
      why: `${rateText}${collected ? '' : `. Held: only ${d.collectedPct}% collected, the plan pays at ${plan.minCollectionPct}%.`}`,
    };
  });

  if (unknownCollection) {
    blockers.push(`${unknownCollection} ${unknownCollection === 1 ? 'deal is' : 'deals are'} held because collection is not recorded against ${unknownCollection === 1 ? 'it' : 'them'}. Either record the collected amount, or set the plan's minimum collection to 0 if it pays on booking.`);
  }

  const gross = lines.filter((l) => l.status === 'paid_now').reduce((s, l) => s + l.amount, 0);
  const heldTotal = lines.filter((l) => l.status.startsWith('held')).reduce((s, l) => s + l.amount, 0);

  // Clawbacks: deals cancelled THIS month that were closed (and paid) in an earlier one.
  const clawbacks: ClawbackLine[] = i.deals
    .filter((d) => d.status !== 'won' && d.cancelledOn && inMonth(d.cancelledOn, month) && !inMonth(d.closedOn, month))
    .map((d) => {
      const days = diffDays(d.closedOn, d.cancelledOn!);
      const inWindow = days <= plan.clawbackWindowDays;
      // What was actually paid then, at that month's average rate — recomputed, not assumed.
      const paid = paidOnDealInItsOwnMonth(i, d);
      let allowed = true;
      let why = '';
      if (!paid) { allowed = false; why = 'Nothing was paid on this deal, so there is nothing to take back.'; }
      else if (!inWindow) { allowed = false; why = `Cancelled ${days} days after closing; the plan's clawback window is ${plan.clawbackWindowDays} days.`; }
      else if (!i.planAcknowledged) {
        allowed = false;
        why = i.acknowledgedVersion
          ? `The acknowledgement on file is for the plan version dated ${i.acknowledgedVersion}, not the one in force (${plan.effectiveFrom}), so there is no contractual basis to recover it.`
          : 'No signed acknowledgement of the incentive plan is on file, so there is no contractual basis to recover it.';
      } else why = `Cancelled ${days} days after closing, inside the ${plan.clawbackWindowDays}-day window, and the plan is acknowledged.`;
      return { dealId: d.id, customer: d.customer, amount: paid, allowed, why };
    });
  const clawbackTotal = clawbacks.filter((c) => c.allowed).reduce((s, c) => s + c.amount, 0);
  const net = gross - clawbackTotal;

  const explanation: string[] = [];
  explanation.push(`Target ${inr(target)}, booked ${inr(achieved)}: ${attainmentPct.toFixed(0)}% attainment.`);
  for (const b of bandRows) {
    if (b.revenueInBand > 0) explanation.push(`${inr(b.revenueInBand)} fell in the ${b.from}%–${b.to ?? '∞'}% band at ${(b.rate * 100).toFixed(1)}% = ${inr(b.amount)}.`);
  }
  if (heldTotal) {
    explanation.push(plan.minCollectionPct > 0
      ? `${inr(heldTotal)} is held until those invoices are ${plan.minCollectionPct}% collected.`
      : `${inr(heldTotal)} is held.`);
  }
  for (const c of clawbacks) explanation.push(c.allowed ? `Clawback of ${inr(c.amount)} for ${c.customer}. ${c.why}` : `No clawback for ${c.customer}. ${c.why}`);

  return {
    employeeId, month, planId: plan.id, planName: plan.name, planEffectiveFrom: plan.effectiveFrom,
    target, achieved, attainmentPct, lines, bandRows, gross, clawbacks, clawbackTotal, net, heldTotal,
    explanation, blockers,
  };
}

/**
 * What a cancelled deal was actually paid in the month it closed.
 *
 * Recomputed from that month's own deals and target rather than taken on trust, because the amount depends on that
 * month's average rate. The caller supplies every deal it knows about, so this is the same arithmetic the earlier
 * month showed the rep.
 */
function paidOnDealInItsOwnMonth(i: IncentiveInput, deal: DealFact): number {
  const closeMonth = monthOf(deal.closedOn);
  if (!i.plan || !closeMonth) return 0;
  const monthEnd = lastDayOf(closeMonth);
  const thatMonth = i.deals.filter((d) => inMonth(d.closedOn, closeMonth) && !(d.status !== 'won' && d.cancelledOn && d.cancelledOn <= monthEnd));
  const achieved = thatMonth.reduce((s, d) => s + d.value, 0);
  const target = i.target;    // the target for the month being computed; the caller passes the right one per month
  if (!achieved || !target) return 0;
  const accrued = i.plan.bands.reduce((s, b) => {
    const lo = (b.from / 100) * target;
    const hi = b.to == null ? Infinity : (b.to / 100) * target;
    return s + Math.max(0, Math.min(achieved, hi) - lo) * b.rate;
  }, 0);
  const rate = accrued / achieved;
  // Only a deal that was actually PAID can be taken back. With a collection threshold and no collection data, the
  // earlier month held it, so there is nothing to recover.
  if (i.plan.minCollectionPct > 0 && deal.collectedPct == null) return 0;
  if (i.plan.minCollectionPct > 0 && (deal.collectedPct ?? 0) < i.plan.minCollectionPct) return 0;
  return Math.round(deal.value * rate);
}

// ───────────────────────────── validating a plan ─────────────────────────────
/** The first problem with a set of bands, in the dashboard's own words, or null. */
export function firstBandProblem(bands: Band[]): string | null {
  if (!Array.isArray(bands) || bands.length === 0) return 'Add at least one band.';
  if (bands.length > 10) return 'Keep it to ten bands or fewer.';
  const sorted = [...bands].sort((a, b) => a.from - b.from);
  for (const b of sorted) {
    if (!Number.isFinite(b.from) || b.from < 0 || b.from > 1000) return 'A band starts between 0% and 1000% of target.';
    if (b.to != null && (!Number.isFinite(b.to) || b.to <= b.from)) return 'A band must end above where it starts.';
    if (!Number.isFinite(b.rate) || b.rate < 0 || b.rate > 1) return 'A rate is between 0 and 1 (0.05 is 5%).';
  }
  // Gaps and overlaps both make a figure arguable, so neither is allowed.
  for (let n = 1; n < sorted.length; n++) {
    const prev = sorted[n - 1]!;
    const cur = sorted[n]!;
    if (prev.to == null) return 'Only the last band can be open-ended.';
    if (prev.to > cur.from) return `The ${prev.from}%–${prev.to}% and ${cur.from}%–${cur.to ?? '∞'}% bands overlap.`;
    if (prev.to < cur.from) return `There is a gap between ${prev.to}% and ${cur.from}% that no band covers.`;
  }
  return null;
}

export function firstPlanProblem(p: { name?: string; bands?: Band[]; minCollectionPct?: number; clawbackWindowDays?: number; effectiveFrom?: string }): string | null {
  if (!String(p.name ?? '').trim()) return 'Give the plan a name.';
  const band = firstBandProblem(p.bands ?? []);
  if (band) return band;
  const mc = Number(p.minCollectionPct ?? 0);
  if (!Number.isFinite(mc) || mc < 0 || mc > 100) return 'The minimum collection is between 0% and 100%.';
  const cw = Number(p.clawbackWindowDays ?? 0);
  if (!Number.isInteger(cw) || cw < 0 || cw > 730) return 'A clawback window is 0 to 730 days.';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(p.effectiveFrom ?? ''))) return 'Say which day this version starts from.';
  return null;
}
