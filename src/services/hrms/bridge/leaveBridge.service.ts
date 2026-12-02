/**
 * HRMS phase 25 — LEAVE, UNIFIED ON HRMS. The database half of leaveDerive.ts.
 *
 * Leave existed twice: field force owns the FLOW (`leave_types`, `leave_requests`, keyed by `users.id`), HRMS owns
 * the ENTITLEMENT (`hrms_leave_types`, `hrms_leave_balances`, keyed by `hrms_employees.id`) — and
 * `hrms_leave_balances.taken` is the figure payroll's paid-leave number rests on. So an approved leave in the app
 * never moved the number that pays people.
 *
 * This resolves it the same way phase 21 resolved attendance, and for the same reason:
 *
 *   FIELD FORCE STAYS THE CAPTURE SURFACE. NOTHING HERE WRITES TO `leave_requests`, `leave_types`, `leave_balances`
 *   OR `holidays`. Reps keep applying in the app and supervisors keep approving exactly as they do today. Moving the
 *   request flow into HRMS would mean migrating a working approval chain and 194 live logins that did not ask to be
 *   migrated.
 *
 * DERIVE → REVIEW → ACCEPT, and the middle step is the point:
 *
 *   * `derive` reads the requests and the map and returns what each entitlement's `taken` SHOULD be, what it holds
 *     today, what is still pending, and what could not be attributed. It writes nothing.
 *   * `accept` writes `hrms_leave_balances.taken` — and REFUSES while any field-force leave type is unmapped,
 *     because those days are leave nobody has decided the meaning of.
 *
 * A nightly job that quietly wrote leave balances from the app would be the easy version and the wrong one: the
 * first time a client added a leave type nobody mapped, it would have silently understated somebody's leave, and the
 * only place that shows is a payslip.
 *
 * THE MAP IS NEVER GUESSED. `suggestions` matches by code then name and hands a human the result to confirm; only
 * `saveMap` writes. See migration_hrms_leave_bridge.sql on why a wrong map docks wages.
 */
import { AppError } from '../../../utils';
import { db, fail, fetchAll, HrmsScope, must, scoped } from '../scope';
import { invalid, notFound, type Row } from '../payroll/common';
import { logger } from '../../../lib/logger';
import {
  acceptanceNote, deriveLeave, suggestMap,
  type BalanceRow, type DerivedLeave, type FfmLeaveRequest, type FfmLeaveType, type HrmsLeaveType,
  type MapSuggestion, type TypeMapRow,
} from './leaveDerive';

const MAP = 'hrms_leave_type_map';
const LOG = 'hrms_leave_bridge_log';
const BAL = 'hrms_leave_balances';
const HLT = 'hrms_leave_types';
const EMP = 'hrms_employees';
const FFM_TYPES = 'leave_types';
const FFM_REQS = 'leave_requests';

export const YEAR_MIN = 2000;
export const YEAR_MAX = 2100;

const istYear = (): number => Number(new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 4));

export function checkYear(v: unknown): number {
  const y = Math.trunc(Number(v));
  if (!Number.isFinite(y) || y < YEAR_MIN || y > YEAR_MAX) throw invalid(`Year must be between ${YEAR_MIN} and ${YEAR_MAX}.`);
  return y;
}

export const defaultYear = istYear;

/** Append to the log. The change itself is already saved, so a failed log line is reported, not thrown. */
async function log(s: HrmsScope, action: string, employeeId: string | null, year: number | null, detail?: string): Promise<void> {
  const res = await db().from(LOG).insert({
    org_id: s.org_id, client_id: null, employee_id: employeeId, by_name: s.actor, action, year, detail: detail ?? null,
  });
  if (res.error) logger.warn(`[hrms-leave-bridge] could not write the activity log (${action}): ${res.error.message}`);
}

// ───────────────────────────── loading ─────────────────────────────
async function mustLinkedEmployee(s: HrmsScope, employeeId: string): Promise<Row> {
  const emp = must(await scoped(db().from(EMP).select('id,user_id,code,first_name,last_name'), s)
    .eq('id', employeeId).is('deleted_at', null).maybeSingle()) as Row | null;
  if (!emp) throw notFound('This person was not found.');
  if (!emp.user_id) {
    throw invalid('This person has no app login linked, so there are no leave requests to derive from. Link a login first (HRMS → Identity).');
  }
  return emp;
}

/**
 * The field-force leave types for this org. `leave_types` is the OTHER module's table, so it is read with
 * `org_id` directly rather than through `scoped` — HRMS's client scoping (`client_id: null`) does not describe it.
 */
async function ffmTypes(s: HrmsScope): Promise<FfmLeaveType[]> {
  const rows = await fetchAll<Row>((from, to) =>
    db().from(FFM_TYPES).select('id,name,code,is_paid').eq('org_id', s.org_id).order('name', { ascending: true }).range(from, to));
  return rows.map((r) => ({ id: String(r.id), name: String(r.name ?? ''), code: r.code == null ? null : String(r.code), is_paid: r.is_paid !== false }));
}

async function hrmsTypes(s: HrmsScope): Promise<HrmsLeaveType[]> {
  const rows = await fetchAll<Row>((from, to) =>
    scoped(db().from(HLT).select('id,name,code,paid'), s).order('code', { ascending: true }).range(from, to));
  return rows.map((r) => ({ id: String(r.id), name: String(r.name ?? ''), code: String(r.code ?? ''), paid: r.paid !== false }));
}

async function typeMap(s: HrmsScope): Promise<TypeMapRow[]> {
  const rows = await fetchAll<Row>((from, to) => scoped(db().from(MAP).select('*'), s).range(from, to));
  return rows.map((r) => ({
    ffmLeaveTypeId: String(r.ffm_leave_type_id),
    hrmsLeaveTypeId: r.hrms_leave_type_id == null ? null : String(r.hrms_leave_type_id),
    excludedReason: r.excluded_reason == null ? null : String(r.excluded_reason),
  }));
}

async function requestsFor(s: HrmsScope, userId: string, year: number): Promise<FfmLeaveRequest[]> {
  const rows = await fetchAll<Row>((from, to) =>
    db().from(FFM_REQS).select('id,leave_type_id,from_date,to_date,days,status')
      .eq('org_id', s.org_id).eq('user_id', userId)
      .gte('from_date', `${year}-01-01`).lte('from_date', `${year}-12-31`)
      .order('from_date', { ascending: true }).range(from, to));
  return rows.map((r) => ({
    id: String(r.id),
    leave_type_id: String(r.leave_type_id),
    from_date: String(r.from_date ?? '').slice(0, 10),
    to_date: String(r.to_date ?? '').slice(0, 10),
    days: Number(r.days ?? 0),
    status: String(r.status ?? 'pending') as FfmLeaveRequest['status'],
  }));
}

async function balancesFor(s: HrmsScope, employeeId: string): Promise<BalanceRow[]> {
  const rows = await fetchAll<Row>((from, to) =>
    scoped(db().from(BAL).select('*'), s).eq('employee_id', employeeId).range(from, to));
  return rows.map((r) => ({
    leaveTypeId: String(r.leave_type_id),
    opening: Number(r.opening ?? 0),
    accrued: Number(r.accrued ?? 0),
    taken: Number(r.taken ?? 0),
    encashed: Number(r.encashed ?? 0),
    lapsed: Number(r.lapsed ?? 0),
  }));
}

// ───────────────────────────── the map ─────────────────────────────
export async function suggestions(s: HrmsScope): Promise<{ suggestions: MapSuggestion[]; hrmsTypes: HrmsLeaveType[]; unmappedCount: number }> {
  const [ffm, hrms, map] = await Promise.all([ffmTypes(s), hrmsTypes(s), typeMap(s)]);
  const out = suggestMap(ffm, hrms, map);
  return { suggestions: out, hrmsTypes: hrms, unmappedCount: out.filter((x) => !x.mapped).length };
}

export interface SaveMapInput { ffm_leave_type_id: string; hrms_leave_type_id?: string | null; excluded_reason?: string | null }

/**
 * Record what one field-force leave type counts as. Passing no HRMS type means "counts as nothing", which needs a
 * reason — the same sentence the database CHECK enforces, so the person reads one answer rather than two.
 */
export async function saveMap(s: HrmsScope, i: SaveMapInput): Promise<Row> {
  const ffm = await ffmTypes(s);
  const target = ffm.find((t) => t.id === i.ffm_leave_type_id);
  if (!target) throw notFound('That field-force leave type was not found in this organisation.');

  const hrmsId = i.hrms_leave_type_id ?? null;
  const reason = (i.excluded_reason ?? '').trim();
  if (!hrmsId && reason.length < 3) {
    throw invalid('Say why this leave counts towards no HRMS entitlement. It is kept on the record.');
  }
  if (hrmsId) {
    const exists = must(await scoped(db().from(HLT).select('id'), s).eq('id', hrmsId).maybeSingle()) as Row | null;
    if (!exists) throw notFound('That HRMS leave type was not found.');
  }

  const patch = {
    hrms_leave_type_id: hrmsId,
    excluded_reason: hrmsId ? null : reason,
    mapped_by: s.user_id ?? null,
    mapped_at: new Date().toISOString(),
  };
  const existing = must(await scoped(db().from(MAP).select('id'), s).eq('ffm_leave_type_id', i.ffm_leave_type_id).limit(1)) as Row[] | null;

  let row: Row;
  if ((existing ?? []).length) {
    const res = await scoped(db().from(MAP).update(patch), s).eq('id', existing![0]!.id).select('*').single();
    if (res.error) throw fail(res.error);
    row = res.data as Row;
  } else {
    const res = await db().from(MAP)
      .insert({ org_id: s.org_id, client_id: null, ffm_leave_type_id: i.ffm_leave_type_id, ...patch })
      .select('*').single();
    if (res.error) throw fail(res.error);
    row = res.data as Row;
  }

  const hrmsName = hrmsId ? (await hrmsTypes(s)).find((t) => t.id === hrmsId)?.code ?? hrmsId : 'nothing';
  await log(s, 'map', null, null, `${target.name}${target.code ? ` (${target.code})` : ''} → ${hrmsName}${hrmsId ? '' : ` — ${reason}`}`);
  return row;
}

// ───────────────────────────── derive ─────────────────────────────
export async function derive(s: HrmsScope, employeeId: string, year: number): Promise<DerivedLeave & { employee: { id: string; code: string; name: string } }> {
  const emp = await mustLinkedEmployee(s, employeeId);
  const [requests, ffm, hrms, map, bals] = await Promise.all([
    requestsFor(s, String(emp.user_id), year),
    ffmTypes(s), hrmsTypes(s), typeMap(s), balancesFor(s, employeeId),
  ]);
  const d = deriveLeave({ year, requests, ffmTypes: ffm, hrmsTypes: hrms, map, balances: bals });
  return {
    ...d,
    employee: { id: String(emp.id), code: String(emp.code ?? ''), name: `${emp.first_name ?? ''} ${emp.last_name ?? ''}`.trim() },
  };
}

/** Everybody with a linked login, for the year — the review list. */
export async function deriveAll(s: HrmsScope, year: number): Promise<{
  year: number;
  people: { employeeId: string; code: string; name: string; countedDays: number; pendingDays: number; unmappedDays: number; canAccept: boolean; linesChanged: number }[];
  unmappedTypes: number;
  note: string | null;
}> {
  const emps = await fetchAll<Row>((from, to) =>
    scoped(db().from(EMP).select('id,user_id,code,first_name,last_name'), s)
      .is('deleted_at', null).not('user_id', 'is', null).order('code', { ascending: true }).range(from, to));
  const [ffm, hrms, map] = await Promise.all([ffmTypes(s), hrmsTypes(s), typeMap(s)]);
  const mapped = new Set(map.map((m) => m.ffmLeaveTypeId));
  const unmappedTypes = ffm.filter((t) => !mapped.has(t.id)).length;

  const people = await Promise.all(emps.map(async (e) => {
    const [requests, bals] = await Promise.all([requestsFor(s, String(e.user_id), year), balancesFor(s, String(e.id))]);
    const d = deriveLeave({ year, requests, ffmTypes: ffm, hrmsTypes: hrms, map, balances: bals });
    return {
      employeeId: String(e.id),
      code: String(e.code ?? ''),
      name: `${e.first_name ?? ''} ${e.last_name ?? ''}`.trim(),
      countedDays: d.totals.countedDays,
      pendingDays: d.totals.pendingDays,
      unmappedDays: d.totals.unmappedDays,
      canAccept: d.canAccept,
      linesChanged: d.lines.filter((l) => l.takenOnFile == null || l.takenOnFile !== l.takenDerived).length,
    };
  }));

  return {
    year,
    people,
    unmappedTypes,
    note: unmappedTypes
      ? `${unmappedTypes} field-force leave type${unmappedTypes === 1 ? '' : 's'} ${unmappedTypes === 1 ? 'has' : 'have'} no HRMS entitlement set, so nobody's leave can be accepted yet. Set them under the leave type map.`
      : null,
  };
}

// ───────────────────────────── accept ─────────────────────────────
/**
 * Write `taken` on the HRMS balances from the year's approved field-force requests.
 *
 * REFUSED while any field-force leave type is unmapped. Those are approved days of leave nobody has decided the
 * meaning of: writing the rest and leaving them out would understate somebody's leave invisibly.
 *
 * Only `taken` is touched. `opening`, `accrued`, `encashed` and `lapsed` are HRMS's own entitlement arithmetic and
 * have nothing to do with what the app recorded.
 */
export async function accept(s: HrmsScope, employeeId: string, year: number): Promise<{
  employeeId: string;
  year: number;
  written: { hrmsLeaveTypeId: string; code: string; from: number; to: number; created: boolean }[];
  derived: DerivedLeave;
}> {
  const d = await derive(s, employeeId, year);
  if (!d.canAccept) throw new AppError(400, d.blockedReason ?? 'This leave cannot be accepted yet.', 'UNMAPPED_LEAVE');

  const written: { hrmsLeaveTypeId: string; code: string; from: number; to: number; created: boolean }[] = [];
  for (const line of d.lines) {
    if (line.takenOnFile != null && line.takenOnFile === line.takenDerived) continue;   // already right
    if (line.balanceMissing) {
      const res = await db().from(BAL).insert({
        org_id: s.org_id, client_id: null, employee_id: employeeId, leave_type_id: line.hrmsLeaveTypeId,
        opening: 0, accrued: 0, taken: line.takenDerived, encashed: 0, lapsed: 0,
      }).select('id').single();
      if (res.error) throw fail(res.error);
      written.push({ hrmsLeaveTypeId: line.hrmsLeaveTypeId, code: line.code, from: 0, to: line.takenDerived, created: true });
    } else {
      const res = await scoped(db().from(BAL).update({ taken: line.takenDerived }), s)
        .eq('employee_id', employeeId).eq('leave_type_id', line.hrmsLeaveTypeId).select('id').single();
      if (res.error) throw fail(res.error);
      written.push({ hrmsLeaveTypeId: line.hrmsLeaveTypeId, code: line.code, from: line.takenOnFile ?? 0, to: line.takenDerived, created: false });
    }
  }

  await log(s, 'accept', employeeId, year, acceptanceNote(d));
  return { employeeId, year, written, derived: d };
}

// ───────────────────────────── the trail ─────────────────────────────
export async function listLog(s: HrmsScope, limit = 200): Promise<Row[]> {
  const n = Math.max(1, Math.min(500, Math.trunc(Number(limit)) || 200));
  const rows = must(await scoped(db().from(LOG).select('*'), s).order('at', { ascending: false }).limit(n)) as Row[] | null;
  return (rows ?? []).map((r) => ({
    id: String(r.id),
    employee_id: r.employee_id == null ? null : String(r.employee_id),
    at: r.at == null ? null : String(r.at),
    by: String(r.by_name ?? ''),
    action: String(r.action ?? ''),
    year: r.year == null ? null : Number(r.year),
    detail: r.detail == null ? null : String(r.detail),
  }));
}
