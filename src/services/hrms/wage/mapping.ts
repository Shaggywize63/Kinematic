import type { Row } from '../payroll/common';
import { ALL_TYPES, DEFAULT_POLICY, type EmploymentType, type WagePolicy, type WageStatus } from './engine';

// Rows -> the wire for Wage access (phase 17). Pure functions, no database access. Top-level keys snake_case,
// exactly as the dashboard's live/wageWire.ts reads them.

const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
const int = (v: unknown): number => { const n = Number(v); return Number.isFinite(n) ? Math.round(n) : 0; };
const nullable = (v: unknown): string | null => { const s = str(v).trim(); return s || null; };

const TYPES = new Set<string>(ALL_TYPES);

/** The policy row as the engine wants it. A stored list with nothing usable in it falls back to the product default. */
export function policyIn(r: Row | null): WagePolicy {
  if (!r) return { ...DEFAULT_POLICY, eligibleTypes: [...DEFAULT_POLICY.eligibleTypes] };
  const raw = Array.isArray(r.eligible_types) ? r.eligible_types : [];
  const types = raw.map((t) => String(t)).filter((t): t is EmploymentType => TYPES.has(t));
  return {
    maxSharePct: int(r.max_share_pct),
    monthlyRequestLimit: int(r.monthly_request_limit),
    fee: int(r.fee),
    minTenureMonths: int(r.min_tenure_months),
    eligibleTypes: types.length ? types : [...DEFAULT_POLICY.eligibleTypes],
    minAmount: int(r.min_amount),
  };
}

export const policyOut = (p: WagePolicy): Row => ({
  max_share_pct: p.maxSharePct,
  monthly_request_limit: p.monthlyRequestLimit,
  fee: p.fee,
  min_tenure_months: p.minTenureMonths,
  eligible_types: [...p.eligibleTypes],
  min_amount: p.minAmount,
});

/** The columns a policy row carries, from the engine shape. */
export const policyCols = (p: WagePolicy): Row => ({
  max_share_pct: p.maxSharePct,
  monthly_request_limit: p.monthlyRequestLimit,
  fee: p.fee,
  min_tenure_months: p.minTenureMonths,
  eligible_types: [...p.eligibleTypes],
  min_amount: p.minAmount,
});

export const requestOut = (r: Row): Row => ({
  id: r.id,
  employee_id: r.employee_id,
  month: str(r.month),
  amount: int(r.amount),
  fee: int(r.fee),
  status: str(r.status) || 'pending',
  requested_on: str(r.requested_on),
  note: nullable(r.note),
  decided_by: nullable(r.decided_by),
  decided_on: nullable(r.decided_on),
  reason: nullable(r.reason),
  loan_id: r.loan_id ?? null,
  recover_in: nullable(r.recover_in),
});

/** Just what the arithmetic needs from a stored request. */
export const requestIn = (r: Row) => ({
  id: String(r.id ?? ''),
  employeeId: String(r.employee_id ?? ''),
  month: str(r.month),
  amount: int(r.amount),
  status: (str(r.status) || 'pending') as WageStatus,
  loanId: r.loan_id ? String(r.loan_id) : null,
});

export const logOut = (r: Row): Row => ({ id: r.id, at: r.at ?? null, by: str(r.by_name), action: str(r.action), detail: r.detail ?? null });

/** A standing, for the wire. The dashboard reads these keys as they are. */
export const standingOut = (s: Record<string, unknown>): Row => ({
  employee_id: s.employeeId,
  month: s.month,
  eligible: s.eligible,
  reasons: s.reasons,
  net: s.net,
  days_elapsed: s.daysElapsed,
  days_in_month: s.daysInMonth,
  unpaid_days: s.unpaidDays,
  paid_days: s.paidDays,
  earned: s.earned,
  recoveries_due: s.recoveriesDue,
  after_recoveries: s.afterRecoveries,
  cap: s.cap,
  drawn: s.drawn,
  available: s.available,
  requests_used: s.requestsUsed,
  request_limit: s.requestLimit,
  fee: s.fee,
});

export const summaryOut = (s: Record<string, unknown>): Row => ({
  pending: s.pending,
  approved_this_month: s.approvedThisMonth,
  outstanding: s.outstanding,
  eligible: s.eligible,
  eligible_total: s.eligibleTotal,
  available_total: s.availableTotal,
  requests_this_month: s.requestsThisMonth,
});
