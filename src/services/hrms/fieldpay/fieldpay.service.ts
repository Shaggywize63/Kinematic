import { db, fail, fetchAll, HrmsScope, isUniqueViolation, must, scoped } from '../scope';
import { invalid, notFound, type Row } from '../payroll/common';
import { logger } from '../../../lib/logger';
import {
  computeIncentive, firstPlanProblem, lastDayOf,
  type DealFact, type FieldpayPlan, type IncentiveResult,
} from './engine';

// HRMS phase 22: FIELDPAY on the server — the field rep's monthly incentive.
//
// ─────────────────────────────────────────────────────────────────────────────
// WHAT THIS PHASE BUILT, AND WHAT IT DELIBERATELY DID NOT.
//
// The browser prototype (dashboard lib/hrms/field/) carried four engines. Three of them already exist on this server,
// done better, against real data — so this phase REUSES them rather than shipping a second implementation:
//
//   travel / mileage      -> services/expenses/mileage.service.ts + trail.ts. Sums the real GPS trail from
//                            `work_activity` with spoof, gap, hop and speed guards, and its own comment is the right
//                            principle: "we've lost the trail and honestly skip the leg rather than fabricate
//                            distance across a gap". The prototype's odometer-versus-trail dispute is that service's
//                            `segments_skipped` signal, already reported.
//   integrity flags       -> the expenses approval flow already runs duplicate-receipt and GPS-mileage checks on
//                            submit, and `attendance` already carries mock-location and accuracy columns.
//   regularisation        -> `attendance_regularizations` + services/attendanceRegularization.service.ts.
//
// The one that did NOT exist is the incentive: marginal bands on monthly revenue attainment. That is what this file
// serves. Re-porting the other three would have produced two answers to the same question about somebody's pay,
// which is worse than having one.
// ─────────────────────────────────────────────────────────────────────────────
//
// VERSIONING IS THE SLAB ENGINE'S, to the letter: a figure is derived on read from the version in force on that date,
// so a rate change is a NEW row dated from when it starts, and the resolver takes the newest row not in the future
// with a client's own row beating an org-wide default. `activePlan` below is the same shape as
// services/incentive/salesIncentive.service.ts `activeSlabPlan`, on purpose.
//
// A LIVE VERSION IS NOT EDITED. `savePlan` refuses to change a version whose `effective_from` has arrived, because
// editing it would re-price months reps were already shown. The answer is a new version, and the refusal says so.

const PLANS = 'hrms_fieldpay_plans';
const ACKS = 'hrms_fieldpay_acks';
const EMP = 'hrms_employees';

const nowIso = () => new Date().toISOString();
const istToday = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
const dateOnly = (v: unknown) => (v ? String(v).slice(0, 10) : '');
export const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

const planIn = (r: Row): FieldpayPlan => ({
  id: String(r.id),
  name: String(r.name ?? ''),
  effectiveFrom: dateOnly(r.effective_from),
  bands: Array.isArray(r.bands) ? (r.bands as FieldpayPlan['bands']) : [],
  minCollectionPct: Number(r.min_collection_pct ?? 0),
  clawbackWindowDays: Number(r.clawback_window_days ?? 0),
  note: String(r.note ?? ''),
});

export const planOut = (r: Row) => ({
  ...planIn(r),
  client_id: (r.client_id as string | null) ?? null,
  is_active: r.is_active !== false,
  in_effect: dateOnly(r.effective_from) <= istToday(),
  created_by: (r.created_by as string | null) ?? null,
  updated_by: (r.updated_by as string | null) ?? null,
  created_at: (r.created_at as string | null) ?? null,
  updated_at: (r.updated_at as string | null) ?? null,
});

// ───────────────────────────── resolving a version ─────────────────────────────
/**
 * The plan version in force on a date, or null.
 *
 * The same rule as the slab plans: a client's own plan beats an org-wide default, and among those the latest
 * `effective_from` not in the future wins — so a revision can be staged ahead of time without touching today, and a
 * past month still resolves to the version that was in force then.
 */
export async function activePlan(s: HrmsScope, onDate: string, clientId: string | null = null): Promise<Row | null> {
  let q = scoped(db().from(PLANS).select('*'), s).eq('is_active', true).lte('effective_from', onDate);
  q = clientId ? q.or(`client_id.is.null,client_id.eq.${clientId}`) : q.is('client_id', null);
  const rows = (must(await q) as Row[] | null) ?? [];
  if (!rows.length) return null;
  return rows.sort((a, b) => {
    const specificity = Number(!!b.client_id) - Number(!!a.client_id);
    if (specificity !== 0) return specificity;
    return dateOnly(b.effective_from).localeCompare(dateOnly(a.effective_from));
  })[0]!;
}

export async function listPlans(s: HrmsScope) {
  const rows = await fetchAll<Row>((from, to) => scoped(db().from(PLANS).select('*'), s)
    .order('effective_from', { ascending: false }).range(from, to));
  const today = istToday();
  return {
    plans: rows.map(planOut),
    in_force: rows.length ? planOut(rows.filter((r) => r.is_active !== false && dateOnly(r.effective_from) <= today)[0] ?? rows[0]!) : null,
    today,
    versioning: 'A rate change is a new version dated from the day it starts. Past months keep the rates they were paid at, so a version that is already in effect is not edited.',
  };
}

// ───────────────────────────── saving a version ─────────────────────────────
export interface PlanInput {
  name: string;
  bands: FieldpayPlan['bands'];
  min_collection_pct?: number;
  clawback_window_days?: number;
  note?: string;
  effective_from: string;
  client_id?: string | null;
}

/**
 * Create a plan version. Refuses to overwrite one that is already in effect — see the note at the top of this file.
 * `allowRetroactive` is the deliberate override, and it is logged as one.
 */
export async function savePlan(s: HrmsScope, input: PlanInput, opts: { allowRetroactive?: boolean } = {}) {
  const problem = firstPlanProblem({
    name: input.name, bands: input.bands, minCollectionPct: input.min_collection_pct,
    clawbackWindowDays: input.clawback_window_days, effectiveFrom: input.effective_from,
  });
  if (problem) throw invalid(problem);

  const today = istToday();
  const clientId = input.client_id ?? null;

  // An existing version starting the same day is the one case the unique index forbids, so it is an UPDATE of that
  // version — subject to the "already in effect" rule.
  const existing = must(await scoped(db().from(PLANS).select('*'), s)
    .eq('effective_from', input.effective_from).eq('is_active', true)
    .is('client_id', clientId === null ? null : undefined)
    .maybeSingle()) as Row | null;

  const cols = {
    name: input.name.trim(),
    bands: input.bands,
    min_collection_pct: Number(input.min_collection_pct ?? 0),
    clawback_window_days: Number(input.clawback_window_days ?? 90),
    note: (input.note ?? '').trim(),
    effective_from: input.effective_from,
    client_id: clientId,
    updated_by: s.user_id,
    updated_at: nowIso(),
  };

  if (existing) {
    if (dateOnly(existing.effective_from) <= today && !opts.allowRetroactive) {
      throw invalid(`The version dated ${dateOnly(existing.effective_from)} is already in effect, and editing it would re-price months reps have already been shown. Date a new version from the day the new rates start.`);
    }
    const upd = await scoped(db().from(PLANS).update(cols), s).eq('id', String(existing.id));
    if (upd.error) throw fail(upd.error);
    const fresh = must(await scoped(db().from(PLANS).select('*'), s).eq('id', String(existing.id)).maybeSingle()) as Row;
    return { plan: planOut(fresh), created: false, retroactive: dateOnly(existing.effective_from) <= today };
  }

  const id = crypto.randomUUID();
  const ins = await db().from(PLANS).insert({ id, org_id: s.org_id, ...cols, created_by: s.user_id, is_active: true });
  if (ins.error) {
    if (isUniqueViolation(ins.error)) throw invalid('A version already starts on that day. Pick another date, or edit that version.');
    throw fail(ins.error);
  }
  const fresh = must(await scoped(db().from(PLANS).select('*'), s).eq('id', id).maybeSingle()) as Row;
  return { plan: planOut(fresh), created: true, retroactive: input.effective_from < today };
}

/**
 * Retire a version. A version that is already in effect is NOT removed — the months it priced are history. The
 * answer is a new version with the rates you want (a zero-rate one, if the plan should stop paying), exactly as the
 * slab plans do it.
 */
export async function retirePlan(s: HrmsScope, id: string) {
  const row = must(await scoped(db().from(PLANS).select('*'), s).eq('id', id).maybeSingle()) as Row | null;
  if (!row) throw notFound('That plan version was not found.');
  if (dateOnly(row.effective_from) <= istToday()) {
    throw invalid('That version is already in effect, so the months it priced are history. Add a new version from today instead — with zero rates if the plan should stop paying.');
  }
  const upd = await scoped(db().from(PLANS).update({ is_active: false, updated_by: s.user_id, updated_at: nowIso() }), s).eq('id', id);
  if (upd.error) throw fail(upd.error);
  return { retired: true, id };
}

// ───────────────────────────── acknowledgements ─────────────────────────────
export async function acknowledge(s: HrmsScope, employeeId: string, planId: string, text: string, method = 'typed') {
  const body = text.trim();
  if (!body) throw invalid('Store the wording the person agreed to.');
  const emp = must(await scoped(db().from(EMP).select('id,code,first_name,last_name'), s).eq('id', employeeId).is('deleted_at', null).maybeSingle()) as Row | null;
  if (!emp) throw notFound('This person was not found.');
  const plan = must(await scoped(db().from(PLANS).select('*'), s).eq('id', planId).maybeSingle()) as Row | null;
  if (!plan) throw notFound('That plan version was not found.');

  const ins = await db().from(ACKS).insert({
    org_id: s.org_id, client_id: (plan.client_id as string | null) ?? null, employee_id: employeeId, plan_id: planId,
    plan_effective_from: dateOnly(plan.effective_from), method, acknowledged_by: s.actor, acknowledged_at: nowIso(), text: body,
  });
  if (ins.error && !isUniqueViolation(ins.error)) throw fail(ins.error);
  return {
    acknowledged: true, employee_id: employeeId, plan_id: planId,
    plan_effective_from: dateOnly(plan.effective_from),
    already: !!ins.error,
  };
}

async function ackFor(s: HrmsScope, employeeId: string): Promise<Row[]> {
  return (must(await scoped(db().from(ACKS).select('*'), s).eq('employee_id', employeeId)) as Row[] | null) ?? [];
}

// ───────────────────────────── the figure ─────────────────────────────
/** The revenue target for one person in a month, from the CRM's own targets. */
async function targetFor(s: HrmsScope, userId: string | null, month: string): Promise<number> {
  if (!userId) return 0;
  const rows = (must(await db().from('crm_targets')
    .select('user_id, metric, period, target_value')
    .eq('org_id', s.org_id).eq('user_id', userId).eq('period', month)) as Row[] | null) ?? [];
  const revenue = rows.find((r) => String(r.metric ?? '').toLowerCase().includes('revenue'))
    ?? rows.find((r) => String(r.metric ?? '').toLowerCase().includes('value'));
  return Number(revenue?.target_value ?? 0);
}

/**
 * The deals one person closed, as facts the engine can reason over.
 *
 * `collectedPct` comes back NULL because there is no per-deal collected figure on this server yet. The engine HOLDS
 * on a null rather than guessing — see the comment on DealFact. A plan that pays on booking sets its minimum
 * collection to 0 and never consults it.
 */
async function dealsFor(s: HrmsScope, userId: string | null, months: string[]): Promise<DealFact[]> {
  if (!userId || !months.length) return [];
  const rows = await fetchAll<Row>((from, to) => db().from('crm_deals')
    .select('id, title, owner_id, status, value, actual_close_date, close_date, updated_at, deleted_at')
    .eq('org_id', s.org_id).eq('owner_id', userId).is('deleted_at', null)
    .order('id', { ascending: true }).range(from, to));

  const facts: DealFact[] = [];
  for (const r of rows) {
    const closedOn = dateOnly(r.actual_close_date) || dateOnly(r.close_date);
    if (!closedOn) continue;                       // an undated deal cannot be put in a month
    const status = String(r.status ?? '').toLowerCase();
    const isWon = status === 'won';
    const isCancelled = status === 'cancelled' || status === 'lost' || status === 'returned';
    if (!isWon && !isCancelled) continue;          // an open deal has earned nothing
    facts.push({
      id: String(r.id),
      customer: String(r.title ?? '').trim() || String(r.id).slice(0, 8),
      value: Number(r.value ?? 0),
      closedOn,
      status: isWon ? 'won' : (status === 'returned' ? 'returned' : 'cancelled'),
      // The cancellation date is not modelled on crm_deals, so the last update is the best evidence of when it
      // happened. Stated here rather than hidden: a clawback window measured off it is approximate.
      cancelledOn: isCancelled ? dateOnly(r.updated_at) : null,
      collectedPct: null,
    });
  }
  return facts.filter((d) => months.some((m) => d.closedOn.startsWith(m) || (d.cancelledOn ?? '').startsWith(m)));
}

export async function incentiveFor(s: HrmsScope, employeeId: string, month: string): Promise<IncentiveResult & { employee: Row; sources: Row }> {
  if (!MONTH_RE.test(month)) throw invalid('Use a month like 2026-11.');
  const emp = must(await scoped(db().from(EMP).select('*'), s).eq('id', employeeId).is('deleted_at', null).maybeSingle()) as Row | null;
  if (!emp) throw notFound('This person was not found.');

  const userId = emp.user_id ? String(emp.user_id) : null;
  const clientId = userId
    ? ((must(await db().from('users').select('client_id').eq('id', userId).maybeSingle()) as Row | null)?.client_id as string | null ?? null)
    : null;

  // The month being computed, plus the previous one, so a clawback can be priced at the rate its own month paid.
  const [y, m] = month.split('-').map(Number);
  const prev = new Date(Date.UTC(y!, m! - 2, 1));
  const prevMonth = `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, '0')}`;

  const [planRow, target, deals, acks] = await Promise.all([
    activePlan(s, lastDayOf(month), clientId),
    targetFor(s, userId, month),
    dealsFor(s, userId, [month, prevMonth]),
    ackFor(s, employeeId),
  ]);

  const plan = planRow ? planIn(planRow) : null;
  const ack = plan ? acks.find((a) => String(a.plan_id) === plan.id) : undefined;
  const latestAck = acks.sort((a, b) => dateOnly(b.plan_effective_from).localeCompare(dateOnly(a.plan_effective_from)))[0];

  const result = computeIncentive({
    employeeId, month, plan, target, deals,
    planAcknowledged: !!ack,
    acknowledgedVersion: ack ? null : (latestAck ? dateOnly(latestAck.plan_effective_from) : null),
  });

  const blockers = [...result.blockers];
  if (!userId) blockers.push('This person has no app login linked, so their deals and target cannot be found. Link a login first (HRMS → Identity).');

  return {
    ...result,
    blockers,
    employee: {
      id: String(emp.id), code: String(emp.code ?? ''),
      name: `${String(emp.first_name ?? '')} ${String(emp.last_name ?? '')}`.trim(),
      user_id: userId,
    },
    sources: {
      deals: 'crm_deals (won and cancelled, dated by actual close date, else close date)',
      target: 'crm_targets (revenue metric for the month)',
      collection: 'not recorded per deal on this server yet',
      travel: 'services/expenses/mileage.service.ts — the real GPS trail, not re-implemented here',
      acknowledged: !!ack,
    },
  };
}

/** Everyone linked, for one month. The list a payroll person needs before pushing incentives into a run. */
export async function monthlyRun(s: HrmsScope, month: string) {
  if (!MONTH_RE.test(month)) throw invalid('Use a month like 2026-11.');
  const emps = await fetchAll<Row>((from, to) => scoped(db().from(EMP).select('id,code,first_name,last_name,user_id,status'), s)
    .is('deleted_at', null).not('user_id', 'is', null)
    .in('status', ['active', 'on_notice']).order('code', { ascending: true }).range(from, to));

  const rows = [];
  for (const e of emps) {
    const r = await incentiveFor(s, String(e.id), month);
    rows.push({
      employee: r.employee, plan: { id: r.planId, name: r.planName, effective_from: r.planEffectiveFrom },
      target: r.target, achieved: r.achieved, attainment_pct: r.attainmentPct,
      gross: r.gross, held: r.heldTotal, clawback: r.clawbackTotal, net: r.net,
      blockers: r.blockers,
    });
  }
  const payable = rows.reduce((t, r) => t + r.net, 0);
  if (!rows.length) logger.info(`[hrms-fieldpay] no linked employees to compute for ${month}`);
  return {
    month,
    people: rows.length,
    payable,
    held: rows.reduce((t, r) => t + r.held, 0),
    blocked: rows.filter((r) => r.blockers.length).length,
    rows,
    note: 'Nothing here is pushed into payroll automatically. A figure becomes pay when somebody adds it as an adjustment to a run.',
  };
}
