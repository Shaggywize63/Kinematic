import { db, fail, fetchAll, HrmsScope, isUniqueViolation, must, scoped } from '../scope';
import { invalid, notFound, type Row } from '../payroll/common';
import { logger } from '../../../lib/logger';
import { loadPayrollDb } from '../payroll/inputs.service';
import { payslipOut, toEngineFnf } from '../payroll/mapping';
import type { HrmsDb, PayRun } from '../payroll/engine/types';
import { loadBankFacts } from './bankFacts';
import {
  CHECK_INFO, checkLabel, reviewStateFor, runPayChecks, summarise,
  type CheckKind, type Finding, type PayCheckResult, type ReviewState,
} from './engine';

// HRMS phase 20: PAY-RUN CHECKS on the server.
//
// What this is for: the moment before somebody freezes a pay run is the last point at which a mistake is cheap. After
// the freeze it is a wrong payslip in somebody's hands, a bank file that failed, or a PF return that was rejected. So
// this takes the run, compares it with the previous month's regular run of the same entity, and asks the ten
// questions in engine.ts.
//
// IT NEVER CHANGES A PAYSLIP AND NEVER BLOCKS A RUN. That is the design:
//   - a check that silently "corrected" a payslip would be a payroll engine nobody audited;
//   - a check that blocked a freeze would turn a false positive into a payday that did not happen.
// A finding is a question for a person, carrying the numbers it rests on so they can disagree with it.
//
// WHAT RUNNING THE CHECKS WRITES: nothing. `check` is a read. The only thing stored here is a REVIEW — "I looked at
// this one, and here is why it is fine" — and a review is bound to the finding's SIGNATURE, so it stops counting the
// moment the numbers behind it move. Without that, a recompute would quietly inherit "somebody looked at this" for a
// figure nobody looked at.
//
// BANK DETAILS: two of the ten checks need real account numbers, which the payroll loader deliberately never
// decrypts. That exception lives in bankFacts.ts, which derives a per-process hash to compare and a mask to show, and
// never returns a number. See the comment at the top of that file.

const REV = 'hrms_paycheck_reviews';
const RUNS = 'hrms_pay_runs';
const SLIPS = 'hrms_payslips';
const FNF = 'hrms_fnf_cases';

const nowIso = () => new Date().toISOString();
const istToday = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

/** Months of history the checks need: this run's month and the previous one. Two months, not the whole ledger. */
const previousMonthOf = (month: string): string => {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y!, m! - 2, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};

// ───────────────────────────── loading ─────────────────────────────
/**
 * The engine's HrmsDb for one run: the people and places it reads, plus the run itself and the previous regular run
 * of the same entity WITH their payslips, plus the F&F cases the status check asks about.
 *
 * Only two months of runs are loaded. A pay-check of November has no use for March, and reading every payslip a
 * company ever issued to check one month would get slower every month it ran.
 */
async function loadForRun(s: HrmsScope, run: Row): Promise<{ db: HrmsDb; engineRun: PayRun }> {
  const month = String(run.month);
  const base = await loadPayrollDb(s, { months: [month, previousMonthOf(month)] });

  // Every earlier regular run of this entity, so the engine can pick the latest one that has payslips. Ids and months
  // only at this point; payslips are fetched for the two that matter.
  const runRows = await fetchAll<Row>((from, to) => scoped(db().from(RUNS).select('*'), s)
    .eq('entity_id', String(run.entity_id)).lte('month', month)
    .order('month', { ascending: false }).range(from, to));

  const prevCandidate = runRows
    .filter((r) => String(r.id) !== String(run.id) && r.type === 'regular' && String(r.month) < month)
    .sort((a, b) => String(b.month).localeCompare(String(a.month)));

  const wanted = [String(run.id), ...prevCandidate.slice(0, 6).map((r) => String(r.id))];
  const slipRows = await fetchAll<Row>((from, to) => scoped(db().from(SLIPS).select('*'), s)
    .in('run_id', wanted).order('position', { ascending: true }).range(from, to));
  const byRun = new Map<string, Row[]>();
  for (const r of slipRows) {
    const k = String(r.run_id);
    const arr = byRun.get(k);
    if (arr) arr.push(r);
    else byRun.set(k, [r]);
  }

  const fnfRows = (must(await scoped(db().from(FNF).select('*'), s)) as Row[] | null) ?? [];

  base.payRuns = runRows.map((r) => ({
    id: String(r.id),
    month: String(r.month),
    entityId: String(r.entity_id),
    type: (r.type === 'offcycle' ? 'offcycle' : 'regular'),
    status: String(r.status),
    lawVersion: String(r.law_version ?? ''),
    createdAt: String(r.created_at ?? ''),
    payslips: (byRun.get(String(r.id)) ?? []).map(payslipOut),
    audit: [],
  })) as unknown as HrmsDb['payRuns'];
  base.fnfCases = fnfRows.map(toEngineFnf);

  const engineRun = base.payRuns.find((r) => r.id === String(run.id));
  if (!engineRun) throw notFound('That pay run no longer exists.');
  return { db: base, engineRun };
}

async function mustRun(s: HrmsScope, id: string): Promise<Row> {
  const row = must(await scoped(db().from(RUNS).select('*'), s).eq('id', id).maybeSingle()) as Row | null;
  if (!row) throw notFound('That pay run no longer exists.');
  return row;
}

// ───────────────────────────── reviews ─────────────────────────────
interface ReviewRow { finding_id: string; signature: string; state: string; by_name: string; at: string; note: string | null }

async function reviewsFor(s: HrmsScope, runId: string): Promise<Map<string, ReviewRow>> {
  const rows = (must(await scoped(db().from(REV).select('*'), s).eq('run_id', runId)) as Row[] | null) ?? [];
  return new Map(rows.map((r) => [String(r.finding_id), {
    finding_id: String(r.finding_id), signature: String(r.signature), state: String(r.state ?? 'reviewed'),
    by_name: String(r.by_name ?? ''), at: String(r.at ?? ''), note: (r.note as string | null) ?? null,
  }]));
}

/** Append to the activity log the payroll module already keeps for a run, so a review shows up in the run's history. */
async function logOnRun(s: HrmsScope, runId: string, action: string, detail?: string): Promise<void> {
  const res = await db().from('hrms_pay_run_audit').insert({
    org_id: s.org_id, client_id: null, run_id: runId, at: nowIso(), by_name: s.actor,
    action: detail ? `${action} — ${detail}` : action,
  });
  if (res.error) logger.warn(`[hrms-paychecks] could not write the run audit line (${action}): ${res.error.message}`);
}

// ───────────────────────────── the read ─────────────────────────────
export interface CheckedRun extends PayCheckResult {
  run: { id: string; month: string; entity_id: string; type: string; status: string; frozen: boolean };
  findings: (Finding & { review_state: ReviewState; review?: { by: string; at: string; note: string | null; signature: string } })[];
  summary: ReturnType<typeof summarise>;
  checks: typeof CHECK_INFO;
  advisory: string;
}

/**
 * Run the checks on one pay run. A READ: nothing is written, nothing is changed, and the result is safe to ask for
 * as often as a screen likes.
 */
export async function check(s: HrmsScope, runId: string): Promise<CheckedRun> {
  const runRow = await mustRun(s, runId);
  const { db: hrmsDb, engineRun } = await loadForRun(s, runRow);

  // Only the people actually in this run, so checking one month never touches every bank record in the company.
  const bankFacts = await loadBankFacts(s, engineRun.payslips.map((p) => p.employeeId));
  const result = runPayChecks(hrmsDb, engineRun, bankFacts);

  const stored = await reviewsFor(s, runId);
  const states = new Map<string, ReviewState>();
  const findings = result.findings.map((f) => {
    const r = stored.get(f.id);
    const state = reviewStateFor(f, r);
    states.set(f.id, state);
    return {
      ...f,
      review_state: state,
      review: r ? { by: r.by_name, at: r.at, note: r.note, signature: r.signature } : undefined,
    };
  });

  return {
    ...result,
    findings,
    run: {
      id: String(runRow.id), month: String(runRow.month), entity_id: String(runRow.entity_id),
      type: String(runRow.type ?? 'regular'), status: String(runRow.status),
      frozen: ['frozen', 'paid'].includes(String(runRow.status)),
    },
    summary: summarise(result.findings, states),
    checks: CHECK_INFO,
    advisory: 'These checks never change a payslip and never stop a run. Each finding is a question, with the numbers behind it, for a person to answer.',
  };
}

/** The one-line summary a freeze screen wants, without the findings themselves. */
export async function summary(s: HrmsScope, runId: string) {
  const r = await check(s, runId);
  return { run: r.run, computed: r.computed, summary: r.summary, advisory: r.advisory };
}

// ───────────────────────────── the write ─────────────────────────────
/**
 * Mark one finding reviewed.
 *
 * The SIGNATURE sent by the caller must match the finding as it stands now. That is not ceremony: it is what makes
 * "reviewed" mean "somebody looked at these numbers". A screen that was open while the run was recomputed would send
 * a stale signature, and is told to look again rather than having its approval accepted for figures it never saw.
 *
 * A note is required. "Reviewed" with no reason is indistinguishable from a click, and the point of the record is
 * that a later reader can see WHY a finding was accepted.
 */
export async function review(s: HrmsScope, runId: string, findingId: string, signature: string, note: string) {
  const reason = note.trim();
  if (!reason) throw invalid('Say why this is fine, in a few words.');

  const current = await check(s, runId);
  const finding = current.findings.find((f) => f.id === findingId);
  if (!finding) throw notFound('That finding is no longer in this run. Run the checks again.');
  if (!signature.trim()) throw invalid('Reload the checks and try again: this review is missing the figures it refers to.');
  if (finding.signature !== signature) {
    throw invalid('The numbers behind this finding have changed since the screen was loaded. Read it again, then mark it reviewed.');
  }

  const cols = {
    signature: finding.signature, state: 'reviewed', by_name: s.actor, at: nowIso(),
    note: reason, kind: finding.kind, severity: finding.severity, updated_at: nowIso(),
  };
  const existing = must(await scoped(db().from(REV).select('id'), s).eq('run_id', runId).eq('finding_id', findingId).maybeSingle()) as Row | null;
  if (existing) {
    const upd = await scoped(db().from(REV).update(cols), s).eq('run_id', runId).eq('finding_id', findingId);
    if (upd.error) throw fail(upd.error);
  } else {
    const ins = await db().from(REV).insert({ org_id: s.org_id, client_id: null, run_id: runId, finding_id: findingId, ...cols });
    if (ins.error) {
      if (!isUniqueViolation(ins.error)) throw fail(ins.error);
      const upd = await scoped(db().from(REV).update(cols), s).eq('run_id', runId).eq('finding_id', findingId);
      if (upd.error) throw fail(upd.error);
    }
  }

  await logOnRun(s, runId, `Pay check reviewed: ${checkLabel(finding.kind as CheckKind)}`, `${finding.title} — ${reason}`);
  return check(s, runId);
}

/** Undo a review, for when somebody marked the wrong one or changed their mind. */
export async function unreview(s: HrmsScope, runId: string, findingId: string) {
  const existing = must(await scoped(db().from(REV).select('*'), s).eq('run_id', runId).eq('finding_id', findingId).maybeSingle()) as Row | null;
  if (!existing) throw notFound('That finding is not marked reviewed.');
  const del = await scoped(db().from(REV).delete(), s).eq('run_id', runId).eq('finding_id', findingId);
  if (del.error) throw fail(del.error);
  await logOnRun(s, runId, 'Pay check review removed', String(existing.finding_id));
  return check(s, runId);
}

/**
 * Every run worth checking right now: the ones not yet frozen, newest first, with their counts.
 *
 * A frozen or paid run is left out by default — the checks are for the moment BEFORE a freeze, and a list that mixed
 * them in would bury the run somebody is about to close.
 */
export async function pending(s: HrmsScope, opts: { includeFrozen?: boolean } = {}) {
  const states = opts.includeFrozen ? ['draft', 'computed', 'frozen', 'paid'] : ['draft', 'computed'];
  const runs = await fetchAll<Row>((from, to) => scoped(db().from(RUNS).select('*'), s)
    .in('status', states).order('month', { ascending: false }).range(from, to));

  const rows = [];
  for (const r of runs) {
    const one = await summary(s, String(r.id));
    rows.push({ ...one.run, computed: one.computed, summary: one.summary });
  }
  return {
    runs: rows,
    needs_attention: rows.filter((r) => r.summary.open_high > 0).length,
    today: istToday(),
    advisory: 'These checks never change a payslip and never stop a run.',
  };
}
