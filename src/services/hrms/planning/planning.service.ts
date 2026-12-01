import { db, fail, fetchAll, HrmsScope, isUniqueViolation, must, scopeCols, scoped } from '../scope';
import type { Row } from '../payroll/common';
import { invalid, notFound } from '../payroll/common';
import { logger } from '../../../lib/logger';
import { avgCtcOut, groupBy, lineOut, logOut, scenarioOut } from './mapping';
import {
  BUILT_IN_SCENARIOS, FY_END, fiscalMonths, OPEN_START_MONTH_KEY, startingCells, todayIst, validateAvgCtc,
  validateCellValue, validateScenario, type EmployeeForCount,
} from './engine';

// HRMS phase 15: Workforce planning on the server — the last slice of the Talent area. Mirrors the planning half of
// the dashboard's lib/hrms/hiring/store.ts with the same rules and the same words.
//
// WHY THIS SLICE IS MORE THAN ITS OWN SCREEN. Phase 13 could only half enforce the approved-seats rule on an opening:
// the server counted the people already in a department and the seats other live openings held, but what the PLAN
// approved lived in the browser, so the caller declared it. `approvedFor()` below is what the recruitment service now
// reads instead, and the rule stops being partly declarable.
//
// Seeded: the THREE STARTING SCENARIOS only. They are the product's own reference points (Base, Hire freeze,
// Aggressive growth), not invented data, and the dashboard refuses to delete them for the same reason — a company
// should always keep a baseline to compare against. The plan itself starts empty: a headcount plan is a commitment a
// company makes, and inventing one would put invented hiring approval in front of an administrator.

const LN = 'hrms_planning_lines';
const CE = 'hrms_planning_cells';
const AC = 'hrms_planning_avg_ctc';
const SE = 'hrms_planning_settings';
const SC = 'hrms_planning_scenarios';
const LG = 'hrms_planning_log';

// ───────────────────────────── reads ─────────────────────────────
const listLines = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(LN).select('*'), s).order('created_at', { ascending: true }).range(from, to));
const listCells = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(CE).select('*'), s).order('month', { ascending: true }).range(from, to));
const listAvgCtc = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(AC).select('*'), s).range(from, to));
const listScenarios = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(SC).select('*'), s).order('sort', { ascending: true }).order('created_at', { ascending: true }).range(from, to));

async function listLog(s: HrmsScope, limit = 100): Promise<Row[]> {
  return must(await scoped(db().from(LG).select('*'), s).order('at', { ascending: false }).limit(limit)) as Row[];
}

async function getSetting(s: HrmsScope, key: string): Promise<string | null> {
  const r = must(await scoped(db().from(SE).select('value'), s).eq('key', key).maybeSingle()) as Row | null;
  return r ? String(r.value) : null;
}

/** Append to the activity log. The change itself is already saved, so a failed log line is reported, not thrown. */
async function log(s: HrmsScope, action: string, detail?: string): Promise<void> {
  const res = await db().from(LG).insert({ ...scopeCols(s), by_name: s.actor, action, detail: detail ?? null });
  if (res.error) logger.warn(`[hrms-planning] could not write the activity log (${action}): ${res.error.message}`);
}

async function departmentName(s: HrmsScope, id: string): Promise<string> {
  const r = must(await scoped(db().from('hrms_departments').select('name'), s).eq('id', id).maybeSingle()) as Row | null;
  return r ? String(r.name ?? '') || 'this department' : 'this department';
}
async function locationName(s: HrmsScope, id: string): Promise<string> {
  const r = must(await scoped(db().from('hrms_locations').select('name'), s).eq('id', id).maybeSingle()) as Row | null;
  return r ? String(r.name ?? '') || 'this location' : 'this location';
}

// ───────────────────────────── the three starting scenarios ─────────────────────────────
/** Create them once, keyed so a second call (or a concurrent one) adds nothing. */
async function ensureScenarios(s: HrmsScope): Promise<Row[]> {
  const have = await listScenarios(s);
  if (have.length) return have;
  const rows = BUILT_IN_SCENARIOS.map((x, i) => ({
    ...scopeCols(s), key: x.key, name: x.name, built_in: true, hires_per_month: x.hiresPerMonth,
    attrition_pct: x.attritionPct, avg_ctc: x.avgCtc, note: x.note, sort: i,
  }));
  const res = await db().from(SC).insert(rows);
  if (res.error && !isUniqueViolation(res.error)) throw fail(res.error);
  return listScenarios(s);
}

// ───────────────────────────── the plan ─────────────────────────────
async function planWire(s: HrmsScope): Promise<Row> {
  const [lines, cells, avg] = await Promise.all([listLines(s), listCells(s), listAvgCtc(s)]);
  const cellsBy = groupBy(cells, 'line_id');
  return {
    lines: lines.map((l) => lineOut(l, cellsBy.get(String(l.id)) ?? [])),
    avg_ctc: avgCtcOut(avg),
  };
}

/** Save every edited cell in one call. The dashboard's savePlanCells. */
export async function savePlanCells(s: HrmsScope, changes: { line_id: string; month: string; value: number }[]): Promise<Row> {
  for (const c of changes) {
    const problem = validateCellValue(c.value);
    if (problem) throw invalid(problem);
  }
  // Every line must be one of ours before anything is written, so a bad id cannot leave half the grid saved.
  const lineIds = Array.from(new Set(changes.map((c) => c.line_id)));
  const mine = must(await scoped(db().from(LN).select('id'), s).in('id', lineIds)) as Row[];
  if (mine.length !== lineIds.length) throw notFound('That plan line no longer exists.');

  for (const c of changes) {
    const existing = must(await scoped(db().from(CE).select('id'), s).eq('line_id', c.line_id).eq('month', c.month).maybeSingle()) as Row | null;
    if (existing) {
      const upd = await scoped(db().from(CE).update({ value: c.value, updated_at: new Date().toISOString() }), s).eq('id', existing.id);
      if (upd.error) throw fail(upd.error);
    } else {
      const ins = await db().from(CE).insert({ ...scopeCols(s), line_id: c.line_id, month: c.month, value: c.value });
      if (ins.error && !isUniqueViolation(ins.error)) throw fail(ins.error);
    }
  }
  await log(s, 'Plan updated', `${changes.length} ${changes.length === 1 ? 'cell' : 'cells'}`);
  return planWire(s);
}

/**
 * Add a line for a department and location. The dashboard's addPlanLine: a new line starts from the people who are
 * there or joining, so it does not begin life looking like a gap.
 */
export async function addPlanLine(s: HrmsScope, departmentId: string, locationId: string): Promise<Row> {
  const existing = must(await scoped(db().from(LN).select('id'), s)
    .eq('department_id', departmentId).eq('location_id', locationId).maybeSingle()) as Row | null;
  if (existing) throw invalid('The plan already has a line for this department and location.');

  const ins = await db().from(LN).insert({ ...scopeCols(s), department_id: departmentId, location_id: locationId }).select('*').single();
  if (ins.error) {
    if (isUniqueViolation(ins.error)) throw invalid('The plan already has a line for this department and location.');
    throw fail(ins.error);
  }
  const line = ins.data as Row;

  // The months the plan already covers, or the standard year when this is the first line.
  const cells = await listCells(s);
  const known = Array.from(new Set(cells.map((c) => String(c.month)))).sort();
  const months = known.length ? known : fiscalMonths();

  const employees = await fetchAll<Row>((from, to) => scoped(
    db().from('hrms_employees').select('join_date, last_working_date, status'), s,
  ).eq('department_id', departmentId).eq('location_id', locationId).is('deleted_at', null).range(from, to));
  const starting = startingCells(
    employees.map((e): EmployeeForCount => ({
      join_date: e.join_date ? String(e.join_date) : null,
      last_working_date: e.last_working_date ? String(e.last_working_date) : null,
      status: String(e.status ?? ''),
    })),
    months,
  );

  const rows = months.map((m) => ({ ...scopeCols(s), line_id: line.id, month: m, value: starting[m] ?? 0 }));
  if (rows.length) {
    const res = await db().from(CE).insert(rows);
    if (res.error && !isUniqueViolation(res.error)) throw fail(res.error);
  }
  await log(s, 'Plan line added', `${await departmentName(s, departmentId)} at ${await locationName(s, locationId)}`);
  return planWire(s);
}

/** The planned average CTC per head for a department. The dashboard's setAvgCtc. */
export async function setAvgCtc(s: HrmsScope, departmentId: string, value: number): Promise<Row> {
  const problem = validateAvgCtc(value);
  if (problem) throw invalid(problem);
  const rounded = Math.round(value);

  const existing = must(await scoped(db().from(AC).select('id'), s).eq('department_id', departmentId).maybeSingle()) as Row | null;
  if (existing) {
    const upd = await scoped(db().from(AC).update({ value: rounded, updated_at: new Date().toISOString() }), s).eq('id', existing.id);
    if (upd.error) throw fail(upd.error);
  } else {
    const ins = await db().from(AC).insert({ ...scopeCols(s), department_id: departmentId, value: rounded });
    if (ins.error) {
      if (isUniqueViolation(ins.error)) {
        const upd = await scoped(db().from(AC).update({ value: rounded, updated_at: new Date().toISOString() }), s).eq('department_id', departmentId);
        if (upd.error) throw fail(upd.error);
      } else throw fail(ins.error);
    }
  }
  await log(s, 'Average CTC set', `${await departmentName(s, departmentId)}: ${rounded}`);
  return planWire(s);
}

/** The month in which open positions start to cost money. The dashboard's setOpenStartMonth. */
export async function setOpenStartMonth(s: HrmsScope, month: string): Promise<{ open_start_month: string }> {
  const existing = must(await scoped(db().from(SE).select('id'), s).eq('key', OPEN_START_MONTH_KEY).maybeSingle()) as Row | null;
  if (existing) {
    const upd = await scoped(db().from(SE).update({ value: month, updated_at: new Date().toISOString() }), s).eq('id', existing.id);
    if (upd.error) throw fail(upd.error);
  } else {
    const ins = await db().from(SE).insert({ ...scopeCols(s), key: OPEN_START_MONTH_KEY, value: month });
    if (ins.error && !isUniqueViolation(ins.error)) throw fail(ins.error);
  }
  await log(s, 'Open-positions start month set', month);
  return { open_start_month: month };
}

// ───────────────────────────── scenarios ─────────────────────────────
export interface ScenarioInput {
  id?: string;
  name: string;
  hires_per_month: number;
  attrition_pct: number;
  avg_ctc: number;
  note?: string;
}

/** Create or edit a scenario. The dashboard's saveScenario; a built-in one can be edited, never deleted. */
export async function saveScenario(s: HrmsScope, input: ScenarioInput): Promise<Row> {
  const problem = validateScenario({
    name: input.name, hiresPerMonth: input.hires_per_month, attritionPct: input.attrition_pct, avgCtc: input.avg_ctc,
  });
  if (problem) throw invalid(problem);
  await ensureScenarios(s);

  const existing = input.id
    ? must(await scoped(db().from(SC).select('*'), s).eq('id', input.id).maybeSingle()) as Row | null
    : null;
  if (input.id && !existing) throw notFound('That scenario no longer exists.');

  const cols = {
    name: input.name.trim(), hires_per_month: input.hires_per_month, attrition_pct: input.attrition_pct,
    avg_ctc: Math.round(input.avg_ctc), note: input.note?.trim() ?? '',
  };

  let row: Row;
  if (existing) {
    const upd = await scoped(db().from(SC).update({ ...cols, updated_at: new Date().toISOString() }), s).eq('id', existing.id).select('*').single();
    if (upd.error) throw fail(upd.error);
    row = upd.data as Row;
  } else {
    const ins = await db().from(SC).insert({ ...scopeCols(s), ...cols, built_in: false, sort: 100 }).select('*').single();
    if (ins.error) throw fail(ins.error);
    row = ins.data as Row;
  }
  await log(s, existing ? 'Scenario updated' : 'Scenario added', cols.name);
  return scenarioOut(row);
}

/** Delete a scenario the company added. The three starting ones stay, with the dashboard's own sentence. */
export async function deleteScenario(s: HrmsScope, id: string): Promise<{ id: string; deleted: true }> {
  const row = must(await scoped(db().from(SC).select('*'), s).eq('id', id).maybeSingle()) as Row | null;
  if (!row) throw notFound('That scenario no longer exists.');
  if (row.built_in) throw invalid('The three starting scenarios stay. Edit their numbers instead.');
  const del = await scoped(db().from(SC).delete(), s).eq('id', id);
  if (del.error) throw fail(del.error);
  await log(s, 'Scenario deleted', String(row.name ?? ''));
  return { id, deleted: true };
}

// ───────────────────────────── what recruitment reads ─────────────────────────────
export interface ApprovedSeats { hasLine: boolean; approved: number }

/**
 * What the plan approves for a department and location by the end of the financial year — the figure the recruitment
 * service used to take from the request. THIS is the point of phase 15: with the plan on the server, the
 * approved-seats rule is no longer partly declarable by the caller.
 *
 * `hasLine` is false when the plan has no line for that pair at all, which is a different answer from "approves zero"
 * and the dashboard says so in different words.
 */
export async function approvedFor(s: HrmsScope, departmentId: string | null, locationId: string | null): Promise<ApprovedSeats> {
  if (!departmentId || !locationId) return { hasLine: false, approved: 0 };
  const line = must(await scoped(db().from(LN).select('id'), s)
    .eq('department_id', departmentId).eq('location_id', locationId).maybeSingle()) as Row | null;
  if (!line) return { hasLine: false, approved: 0 };
  const cell = must(await scoped(db().from(CE).select('value'), s).eq('line_id', line.id).eq('month', FY_END).maybeSingle()) as Row | null;
  return { hasLine: true, approved: cell ? Math.round(Number(cell.value) || 0) : 0 };
}

// ───────────────────────────── bootstrap ─────────────────────────────
/** Everything Workforce planning needs for the org in one call. */
export async function planningBootstrap(s: HrmsScope) {
  const scenarios = await ensureScenarios(s);
  const [plan, openStart, entries] = await Promise.all([
    planWire(s), getSetting(s, OPEN_START_MONTH_KEY), listLog(s),
  ]);
  return {
    plan,
    // The dashboard's own default when nothing has been set: the first month of the planning year.
    open_start_month: openStart || fiscalMonths()[0],
    scenarios: scenarios.map(scenarioOut),
    log: entries.map(logOut),
    today: todayIst(),
    server_time: new Date().toISOString(),
  };
}
