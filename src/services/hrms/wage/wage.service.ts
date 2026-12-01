import { db, fail, fetchAll, HrmsScope, isUniqueViolation, must, scopeCols, scoped } from '../scope';
import type { Row } from '../payroll/common';
import { invalid, notFound } from '../payroll/common';
import { logger } from '../../../lib/logger';
import { loadPayrollDb } from '../payroll/inputs.service';
import { createLoan } from '../payroll/loans.service';
import type { HrmsDb } from '../payroll/engine';
import { logOut, policyCols, policyIn, policyOut, requestIn, requestOut, standingOut, summaryOut } from './mapping';
import {
  DEFAULT_POLICY, firstPolicyProblem, recoveryMonth, todayIst, validateAmount, validateDeclineReason, wageStanding,
  wageSummary, type WagePolicy,
} from './engine';

// HRMS phase 17: WAGE ACCESS on the server — the workforce area's second slice, and the first one that MOVES MONEY.
// Mirrors the wage half of the dashboard's lib/hrms/workforce/store.ts with the same rules and the same words.
//
// What it is: a person draws part of the salary they have already earned this month, before payday. An approval
// creates a real ADVANCE in hrms_loans and the next payroll run recovers it in one deduction.
//
// THE AVAILABLE FIGURE IS THE SERVER'S, AND IT IS RE-WORKED AT APPROVAL. How much someone may draw depends on their
// net pay for the month, the days they have actually been paid for so far, the loan recoveries already due in that
// month's payroll, the policy share and what they have drawn already — all of it in the core tables. The request
// carries an amount and nothing else; the server works out whether that amount is available, both when the request is
// raised AND again when it is approved, because a request that was fine when raised can stop being fine (a new loan,
// lost pay, another approval in between). An approval that trusted the requester's arithmetic would be an approval the
// requester had really made.
//
// ONE WAY INTO THE LOANS TABLE. The advance is created through payroll's own createLoan, which validates it the way
// every other loan is validated, so wage access cannot write a loan shape the payroll engine would refuse.
//
// Blank start for the REQUESTS: nothing is seeded, because a request is a real person asking for their own money. The
// POLICY is created once with the product's own defaults, because a policy has to exist before anyone can ask.

const PO = 'hrms_wage_policy';
const RQ = 'hrms_wage_requests';
const LG = 'hrms_wage_log';

// ───────────────────────────── reads ─────────────────────────────
const listRequests = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(RQ).select('*'), s).order('requested_on', { ascending: false }).order('id', { ascending: true }).range(from, to));

async function listLog(s: HrmsScope, limit = 100): Promise<Row[]> {
  return must(await scoped(db().from(LG).select('*'), s).order('at', { ascending: false }).limit(limit)) as Row[];
}

/** Append to the activity log. The change itself is already saved, so a failed log line is reported, not thrown. */
async function log(s: HrmsScope, action: string, detail?: string): Promise<void> {
  const res = await db().from(LG).insert({ ...scopeCols(s), by_name: s.actor, action, detail: detail ?? null });
  if (res.error) logger.warn(`[hrms-wage] could not write the activity log (${action}): ${res.error.message}`);
}

/** The org's policy, creating it once from the product defaults if it has never been saved. */
export async function ensurePolicy(s: HrmsScope): Promise<WagePolicy> {
  const existing = must(await scoped(db().from(PO).select('*'), s).maybeSingle()) as Row | null;
  if (existing) return policyIn(existing);
  const ins = await db().from(PO).insert({ ...scopeCols(s), ...policyCols(DEFAULT_POLICY) });
  if (ins.error && !isUniqueViolation(ins.error)) throw fail(ins.error);
  const again = must(await scoped(db().from(PO).select('*'), s).maybeSingle()) as Row | null;
  return policyIn(again);
}

/**
 * The payroll-shaped view of the core tables that the arithmetic needs: employees, structures, locations, attendance,
 * loans and the pay runs (for whether this month is already frozen). Loaded fresh on every call that decides
 * something, so the figure is the one that is true now.
 */
const loadDb = (s: HrmsScope, month: string): Promise<HrmsDb> => loadPayrollDb(s, { months: [month], withRuns: true });

async function mustRequest(s: HrmsScope, id: string): Promise<Row> {
  const r = must(await scoped(db().from(RQ).select('*'), s).eq('id', id).maybeSingle()) as Row | null;
  if (!r) throw notFound('That request no longer exists.');
  return r;
}

// ───────────────────────────── the policy ─────────────────────────────
export async function savePolicy(s: HrmsScope, p: WagePolicy): Promise<Row> {
  const problem = firstPolicyProblem(p);
  if (problem) throw invalid(problem);
  await ensurePolicy(s);
  const upd = await scoped(db().from(PO).update({ ...policyCols(p), updated_at: new Date().toISOString() }), s).select('*').single();
  if (upd.error) throw fail(upd.error);
  await log(s, 'Policy saved', `${p.maxSharePct}% share, ${p.monthlyRequestLimit} requests a month`);
  return policyOut(policyIn(upd.data as Row));
}

// ───────────────────────────── standings (what a person may draw) ─────────────────────────────
/** One person's standing: the whole arithmetic, so a screen can show the figures rather than just the answer. */
export async function standing(s: HrmsScope, employeeId: string): Promise<Row> {
  const today = todayIst();
  const [policy, requests, model] = await Promise.all([ensurePolicy(s), listRequests(s), loadDb(s, today.slice(0, 7))]);
  const st = wageStanding(model, policy, requests.map(requestIn), employeeId, today);
  if (!st) throw notFound('This person was not found.');
  return standingOut(st as unknown as Record<string, unknown>);
}

// ───────────────────────────── requests ─────────────────────────────
/** A person asks to draw `amount`. It waits in the inbox as pending. The month is the server's, not the caller's. */
export async function submitRequest(s: HrmsScope, employeeId: string, amount: number, note?: string): Promise<Row> {
  const today = todayIst();
  const [policy, requests, model] = await Promise.all([ensurePolicy(s), listRequests(s), loadDb(s, today.slice(0, 7))]);
  const st = wageStanding(model, policy, requests.map(requestIn), employeeId, today);
  if (!st) throw notFound('This person was not found.');
  const errs = validateAmount(st, policy, amount);
  if (errs.length) throw invalid(errs[0]!);

  const ins = await db().from(RQ).insert({
    ...scopeCols(s), employee_id: employeeId, month: st.month, amount: Math.round(amount), fee: policy.fee,
    status: 'pending', requested_on: today, note: note?.trim() || null,
  }).select('*').single();
  if (ins.error) throw fail(ins.error);
  await log(s, 'Request raised', `${Math.round(amount)} for ${st.month}`);
  return requestOut(ins.data as Row);
}

/** The person takes their own waiting request back. */
export async function cancelRequest(s: HrmsScope, id: string): Promise<Row> {
  const r = await mustRequest(s, id);
  if (String(r.status) !== 'pending') throw invalid('Only a waiting request can be cancelled.');
  const upd = await scoped(db().from(RQ).update({
    status: 'cancelled', decided_by: 'The employee', decided_on: todayIst(), updated_at: new Date().toISOString(),
  }), s).eq('id', id).select('*').single();
  if (upd.error) throw fail(upd.error);
  await log(s, 'Request cancelled', `${Math.round(Number(r.amount ?? 0))} for ${String(r.month)}`);
  return requestOut(upd.data as Row);
}

export async function declineRequest(s: HrmsScope, id: string, reason: string): Promise<Row> {
  const problem = validateDeclineReason(reason);
  if (problem) throw invalid(problem);
  const r = await mustRequest(s, id);
  if (String(r.status) !== 'pending') throw invalid('Only a waiting request can be declined.');
  const upd = await scoped(db().from(RQ).update({
    status: 'declined', decided_by: s.actor, decided_on: todayIst(), reason: reason.trim(), updated_at: new Date().toISOString(),
  }), s).eq('id', id).select('*').single();
  if (upd.error) throw fail(upd.error);
  await log(s, 'Request declined', `${Math.round(Number(r.amount ?? 0))} for ${String(r.month)}`);
  return requestOut(upd.data as Row);
}

/**
 * Approve a waiting request. THE ARITHMETIC RUNS AGAIN HERE, on the data as it is now, so a request can never be
 * approved for more than is available or for someone who is no longer eligible. Approving creates an advance in the
 * core loans through payroll's own createLoan; the next payroll run recovers it in one deduction.
 *
 * The request's own pending row is left OUT of the check: it must not count against itself as a used request or as an
 * amount already drawn.
 */
export async function approveRequest(s: HrmsScope, id: string, remark?: string): Promise<{ request: Row; loan_id: string | null }> {
  const r = await mustRequest(s, id);
  if (String(r.status) !== 'pending') throw invalid('Only a waiting request can be approved.');
  const today = todayIst();
  const employeeId = String(r.employee_id);
  const amount = Math.round(Number(r.amount ?? 0));
  const fee = Math.round(Number(r.fee ?? 0));

  const [policy, requests, model] = await Promise.all([ensurePolicy(s), listRequests(s), loadDb(s, today.slice(0, 7))]);
  const others = requests.map(requestIn).filter((x) => x.id !== id);
  const st = wageStanding(model, policy, others, employeeId, today);
  if (!st) throw notFound('This person was not found.');
  const errs = validateAmount(st, policy, amount);
  if (errs.length) throw invalid(errs[0]!);

  const recoverIn = recoveryMonth(model, employeeId, today);
  const principal = amount + fee;
  // Through payroll's own path, so the advance is validated exactly as any other loan is.
  const created = await createLoan(s, {
    employee_id: employeeId, kind: 'advance', principal, emi: principal, start_month: recoverIn,
    note: `Wage access ${id}: ${amount}${fee ? ` plus fee ${fee}` : ''}`,
  });
  const loanId = String((created.row as Row).id ?? '') || null;

  const upd = await scoped(db().from(RQ).update({
    status: 'approved', decided_by: s.actor, decided_on: today, loan_id: loanId, recover_in: recoverIn,
    reason: remark?.trim() || null, updated_at: new Date().toISOString(),
  }), s).eq('id', id).select('*').single();
  if (upd.error) throw fail(upd.error);
  await log(s, 'Request approved', `${amount}${fee ? ` plus fee ${fee}` : ''}, recovered in ${recoverIn}`);
  return { request: requestOut(upd.data as Row), loan_id: loanId };
}

// ───────────────────────────── bootstrap ─────────────────────────────
/**
 * Everything Wage access needs for the org in one call: the policy, every request, the summary, and a standing for
 * each person who could be asked about. `today` is the server's date in India.
 */
export async function wageBootstrap(s: HrmsScope) {
  const today = todayIst();
  const [policy, requests, entries, model] = await Promise.all([
    ensurePolicy(s), listRequests(s), listLog(s), loadDb(s, today.slice(0, 7)),
  ]);
  const asked = requests.map(requestIn);
  const people = model.employees.filter((e) => e.status === 'active' || e.status === 'on_notice');
  const standings = people
    .map((e) => wageStanding(model, policy, asked, e.id, today))
    .filter((x): x is NonNullable<typeof x> => !!x);

  return {
    policy: policyOut(policy),
    requests: requests.map(requestOut),
    standings: standings.map((x) => standingOut(x as unknown as Record<string, unknown>)),
    summary: summaryOut(wageSummary(model, policy, asked, today) as unknown as Record<string, unknown>),
    log: entries.map(logOut),
    today,
    server_time: new Date().toISOString(),
  };
}
