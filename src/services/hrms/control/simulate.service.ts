/**
 * HRMS phase 24 — SAVED WHAT-IF SCENARIOS, computed on the real payroll engine.
 *
 * WHAT MAKES THIS WORTH PORTING AT ALL. The browser prototype's simulate screen ran on fixture data: it answered
 * "what would a 12% increment cost?" for eight invented employees. That is a demo. This runs the SAME engine the
 * company's actual payroll runs on, over the company's own people, structures, locations and statutory tables — so
 * the answer is one somebody can take to a budget meeting.
 *
 * THE FOUR RULES THIS SERVICE KEEPS, each of which is load-bearing:
 *
 *   1. NOTHING IS EVER STORED EXCEPT THE QUESTION. `hrms_sim_scenarios` holds the scenario INPUT and nothing else.
 *      Every figure is derived on read. A number computed in March and read in June would describe a company that
 *      no longer exists while looking exactly as authoritative as a fresh one — so there is no such number to read.
 *      This is the same discipline as the incentive module, which derives a day's figure from won deals rather than
 *      accruing it.
 *
 *   2. A SIMULATION CANNOT TOUCH LIVE DATA. `runScenario` works on `cleanCopy(db)` — a structuredClone with
 *      attendance, adjustments, loans and pay runs stripped, so the comparison is a standard month and the original
 *      object is never mutated. The loaded db is a plain JS object built fresh per request; there is no write path
 *      from here to any table but `hrms_sim_scenarios`.
 *
 *   3. A HYPOTHETICAL STATUTORY CEILING IS A PARAMETER, NEVER A WRITE. "What if the PF ceiling were ₹25,000?" is
 *      answered by passing `{ pf: 25000 }` into the engine for that one computation (`ceilingsFor` →
 *      `computePayRunPayslips`'s `ceilings` argument). The prototype did this by pushing a row onto the module-level
 *      `PF.ceiling` table and splicing it out in a `finally` — which on a shared Node process would have let a
 *      concurrent REAL payroll run read the hypothetical ceiling and pay somebody the wrong amount. And `buildEcr`,
 *      which produces the statutory filing, deliberately takes no ceiling parameter at all, so a hypothetical cannot
 *      reach a return filed with the authorities.
 *
 *   4. A SAVED SCENARIO IS RE-VALIDATED AGAINST LIVE DATA EVERY TIME IT IS OPENED. A scenario saved in March can
 *      name a location, structure or designation that has since been deleted, or a department nobody is in any more.
 *      Rather than compute nonsense or throw, `runSaved` returns the scenario with `problems` and no result, so the
 *      screen can say which part no longer exists.
 *
 * ONE DELIBERATE DIFFERENCE FROM THE BROWSER on a saved scenario's month. `validateInput` requires `fromMonth` to be
 * one of the six selectable months (this month and the next five) — right for a form, wrong for a scenario saved
 * last quarter, whose start month is simply in the past now. So a saved scenario whose ONLY problem is an
 * out-of-window month still computes, and carries `stale_month: true`. Anything else still blocks.
 */
import { AppError } from '../../../utils';
import { db, fail, fetchAll, HrmsScope, must, scopeCols, scoped } from '../scope';
import { istNow } from '../kiosk/engine';
import { loadPayrollDb } from '../payroll/inputs.service';
import type { HrmsDb } from '../payroll/engine';
import type { Row } from '../payroll/common';
import {
  currentBasicPct, currentCeiling, describeInput, runScenario, SCENARIO_TYPES, ScenarioInput, scopeOptions,
  simFromMonths, SimResult, summaryText, usualStructure, validateInput,
} from './simulateEngine';

const T = 'hrms_sim_scenarios';

const today = (): string => istNow().date;
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const nul = (v: unknown): string | null => {
  const s = str(v);
  return s ? s : null;
};

// ── loading the engine's view of the company ───────────────────────────────────
/**
 * `loadPayrollDb` fills what payroll reads, but not `departments` / `designations` — payroll never needs them, while
 * a scenario does: an increment is scoped by department or by grade, and a hiring scenario names a designation.
 *
 * The `months` argument asks for ONE month of attendance rather than every month. That is deliberate and not a
 * mistake: `cleanCopy` throws attendance away (a scenario is compared on a standard month, full attendance, no
 * one-time pay, no loans), so loading every month would read the whole history to discard it. One month keeps the
 * read bounded and the discard honest.
 */
export async function loadSimDb(s: HrmsScope, month: string): Promise<HrmsDb> {
  const lookup = (table: string, cols: string) =>
    fetchAll<Row>((from, to) => scoped(db().from(table).select(cols), s).order('name', { ascending: true }).range(from, to));

  const [base, departments, designations] = await Promise.all([
    loadPayrollDb(s, { months: [month] }),
    lookup('hrms_departments', 'id,name'),
    lookup('hrms_designations', 'id,name,grade'),
  ]);
  base.departments = departments.map((d) => ({ id: String(d.id), name: String(d.name ?? '') }));
  base.designations = designations.map((d) => ({
    id: String(d.id),
    name: String(d.name ?? ''),
    grade: d.grade == null || d.grade === '' ? undefined : String(d.grade),
  }));
  return base;
}

// ── what the form needs ────────────────────────────────────────────────────────
export interface SimOptions {
  today: string;
  months: string[];
  types: typeof SCENARIO_TYPES;
  scopes: { scope: string; label: string; options: { value: string; label: string }[] }[];
  designations: { id: string; name: string; grade: string | null; usualStructureId: string }[];
  locations: { id: string; name: string; state: string | null }[];
  /** `basicPct` is null when the structure does not set basic as a percentage of CTC — such a structure cannot be tested. */
  structures: { id: string; name: string; basicPct: number | null }[];
  ceilings: { pf: number; esi: number };
  headcount: number;
  /** True when there is nothing to simulate — no live salaries — so the screen says that rather than showing zeroes. */
  empty: boolean;
}

export async function options(s: HrmsScope): Promise<SimOptions> {
  const now = today();
  const months = simFromMonths(now);
  const d = await loadSimDb(s, months[0]!);
  const live = d.employees.filter((e) => e.status === 'active' && !!e.annualCtc && !!e.structureId);

  return {
    today: now,
    months,
    types: SCENARIO_TYPES,
    scopes: (['department', 'location', 'grade'] as const).map((scope) => ({
      scope,
      label: scope === 'grade' ? 'Grade' : scope === 'department' ? 'Department' : 'Location',
      options: scopeOptions(d, scope),
    })),
    designations: d.designations.map((x) => ({
      id: x.id,
      name: x.name,
      grade: x.grade ?? null,
      usualStructureId: usualStructure(d, x.id),
    })),
    locations: d.locations.map((l) => ({ id: l.id, name: l.name, state: l.state ?? null })),
    structures: d.structures.map((x) => ({ id: x.id, name: x.name, basicPct: currentBasicPct(d, x.id) })),
    ceilings: { pf: currentCeiling('pf_ceiling', months[0]!), esi: currentCeiling('esi_ceiling', months[0]!) },
    headcount: live.length,
    empty: live.length === 0,
  };
}

// ── running one ────────────────────────────────────────────────────────────────
/** `problems` is a field → sentence map, exactly as the browser's form showed them. */
export interface SimProblems { [field: string]: string }

/**
 * Why a refusal is RETURNED rather than thrown. The engine's `validateInput` produces a field → sentence map, and
 * those sentences are the point of porting it: the server refuses a scenario in the same words the browser form
 * does. A thrown `AppError` carries a single message, and the global error handler drops anything else, so the map
 * would be flattened to one line and the form would have nothing to attach to a field. The route therefore puts
 * `problems` in the 400 body itself.
 *
 * A discriminated union would read better, but this repo compiles with `strict: false`, and without strictNullChecks
 * TypeScript does not narrow a union on a boolean-literal discriminant — so `value` and `problems` are both optional
 * on one interface instead, and each caller checks `ok` itself.
 */
export interface Refusable<T> {
  ok: boolean;
  /** Present when `ok`. */
  value?: T;
  /** Present when not `ok`: field → sentence, as the browser form shows them. */
  problems?: SimProblems;
}

const refuse = <T>(problems: SimProblems): Refusable<T> => ({ ok: false, problems });

export async function run(s: HrmsScope, input: ScenarioInput): Promise<Refusable<SimResult>> {
  const now = today();
  const d = await loadSimDb(s, input.fromMonth);
  const problems = validateInput(d, input, now);
  if (Object.keys(problems).length) return refuse(problems);
  return { ok: true, value: runScenario(d, input) };
}

/** The downloadable text summary of a scenario, derived the same way as the figures. */
export async function runText(s: HrmsScope, input: ScenarioInput, name?: string): Promise<Refusable<string>> {
  const out = await run(s, input);
  if (!out.ok) return refuse(out.problems ?? {});
  return { ok: true, value: summaryText(out.value as SimResult, name) };
}

// ── saved scenarios ────────────────────────────────────────────────────────────
export interface SavedScenario {
  id: string;
  name: string;
  note: string | null;
  input: ScenarioInput;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  /** Worked out from live data on read — the scenario in a sentence ("12% increment for everyone, from Apr 2026"). */
  title: string;
  /** Non-empty when part of the scenario no longer exists. The figures are then not computed. */
  problems: SimProblems;
  /** The start month is in the past. The figures still compute; the screen should say the month has passed. */
  stale_month: boolean;
}

const asInput = (v: unknown): ScenarioInput => v as ScenarioInput;

/**
 * Re-validate against live data. An out-of-window `fromMonth` on a SAVED scenario is not a problem — see the file
 * header — so it is lifted out and reported as `stale_month` instead.
 */
function recheck(d: HrmsDb, input: ScenarioInput, now: string): { problems: SimProblems; staleMonth: boolean } {
  const all = validateInput(d, input, now);
  const staleMonth = !!all.fromMonth;
  const { fromMonth: _ignored, ...rest } = all;
  return { problems: rest, staleMonth };
}

function describeSafely(d: HrmsDb, input: ScenarioInput): string {
  try {
    return describeInput(d, input);
  } catch {
    // describeInput reads names out of the db; a scenario naming a deleted row should still list by its own name.
    return 'This scenario names something that no longer exists.';
  }
}

export async function list(s: HrmsScope): Promise<SavedScenario[]> {
  const rows = (must(await scoped(db().from(T).select('*'), s).order('created_at', { ascending: false }).limit(200)) as Row[] | null) ?? [];
  if (!rows.length) return [];
  const now = today();
  // One load for the whole list: every row is re-checked against the same live snapshot.
  const d = await loadSimDb(s, now.slice(0, 7));
  return rows.map((r) => {
    const input = asInput(r.input);
    const { problems, staleMonth } = recheck(d, input, now);
    return {
      id: String(r.id),
      name: String(r.name ?? ''),
      note: r.note == null ? null : String(r.note),
      input,
      created_by: r.created_by == null ? null : String(r.created_by),
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
      title: describeSafely(d, input),
      problems,
      stale_month: staleMonth,
    };
  });
}

async function row(s: HrmsScope, id: string): Promise<Row> {
  const rows = must(await scoped(db().from(T).select('*'), s).eq('id', id).limit(1)) as Row[] | null;
  const r = (rows ?? [])[0];
  if (!r) throw new AppError(404, 'That scenario was not found.', 'NOT_FOUND');
  return r;
}

/**
 * A saved scenario and its figures, worked out now. When part of the scenario no longer exists the figures are NOT
 * computed — `result` is null and `scenario.problems` says what is missing — because a scenario whose location was
 * deleted would otherwise quietly answer a different question than the one that was saved.
 */
export async function getOne(s: HrmsScope, id: string): Promise<{ scenario: SavedScenario; result: SimResult | null }> {
  const r = await row(s, id);
  const input = asInput(r.input);
  const now = today();
  const d = await loadSimDb(s, input.fromMonth);
  const { problems, staleMonth } = recheck(d, input, now);
  const scenario: SavedScenario = {
    id: String(r.id),
    name: String(r.name ?? ''),
    note: r.note == null ? null : String(r.note),
    input,
    created_by: r.created_by == null ? null : String(r.created_by),
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
    title: describeSafely(d, input),
    problems,
    stale_month: staleMonth,
  };
  return { scenario, result: Object.keys(problems).length ? null : runScenario(d, input) };
}

export interface SaveInput { name: string; note?: string | null; input: ScenarioInput }

export async function create(s: HrmsScope, i: SaveInput): Promise<Refusable<SavedScenario>> {
  const now = today();
  const d = await loadSimDb(s, i.input.fromMonth);
  // A scenario is only saved if it can be worked out as described: a saved question nobody can answer is worse than
  // a refusal, because it looks like an answer in the list.
  const problems = validateInput(d, i.input, now);
  if (Object.keys(problems).length) return refuse(problems);

  const insert = { ...scopeCols(s), name: str(i.name), note: nul(i.note), input: i.input, created_by: s.user_id ?? null };
  const res = await db().from(T).insert(insert).select('*').single();
  if (res.error) {
    if (res.error.code === '23505' || res.error.code === '23000' || /duplicate key/i.test(res.error.message ?? '')) {
      throw new AppError(409, 'A scenario with that name is already saved.', 'DUPLICATE');
    }
    throw fail(res.error);
  }
  const r = res.data as Row;
  return {
    ok: true,
    value: {
      id: String(r.id),
      name: String(r.name ?? ''),
      note: r.note == null ? null : String(r.note),
      input: asInput(r.input),
      created_by: r.created_by == null ? null : String(r.created_by),
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
      title: describeInput(d, i.input),
      problems: {},
      stale_month: false,
    },
  };
}

export async function update(s: HrmsScope, id: string, i: Partial<SaveInput>): Promise<Refusable<SavedScenario>> {
  const existing = await row(s, id);
  const input = i.input ?? asInput(existing.input);
  const now = today();
  const d = await loadSimDb(s, input.fromMonth);
  // Only a NEW scenario input is re-validated. Renaming a scenario whose location has since been deleted must stay
  // possible — otherwise a stale row can neither be fixed nor tidied up.
  if (i.input) {
    const problems = validateInput(d, i.input, now);
    if (Object.keys(problems).length) return refuse(problems);
  }

  const patch: Record<string, unknown> = {};
  if (i.name !== undefined) patch.name = str(i.name);
  if (i.note !== undefined) patch.note = nul(i.note);
  if (i.input !== undefined) patch.input = i.input;
  if (!Object.keys(patch).length) return { ok: true, value: (await getOne(s, id)).scenario };

  const res = await scoped(db().from(T).update(patch), s).eq('id', id).select('*').single();
  if (res.error) {
    if (res.error.code === '23505' || /duplicate key/i.test(res.error.message ?? '')) {
      throw new AppError(409, 'A scenario with that name is already saved.', 'DUPLICATE');
    }
    throw fail(res.error);
  }
  return { ok: true, value: (await getOne(s, id)).scenario };
}

export async function remove(s: HrmsScope, id: string): Promise<{ ok: true }> {
  await row(s, id);
  const res = await scoped(db().from(T).delete(), s).eq('id', id);
  if (res.error) throw fail(res.error);
  return { ok: true };
}
