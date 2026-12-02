// HRMS phase 24: THE WHAT-IF SIMULATOR — the pure rules.
//
// Ported from the dashboard's lib/hrms/control/simulate.ts. Give it the HRMS database and a scenario, get the before
// and after back.
//
// WHY THIS ONE PORTS HONESTLY, where the Assist module does not: its numbers come from the REAL payroll engine
// (`computePayRunPayslips`, `buildBreakup`), not from a second formula written for a demo. Nothing here invents a
// figure. What it adds is the comparison.
//
// HOW IT STAYS SAFE:
//
//   * IT NEVER TOUCHES THE REAL DATA. It works on a deep copy with attendance, one-time pay, loans and pay runs taken
//     out, so the only thing that moves between "before" and "after" is the change being tested.
//   * IT NEVER WRITES TO THE RULES TABLES. This is the one real change from the browser version, and it matters.
//     The prototype tested a statutory ceiling by PUSHING a dated row onto the module-level `PF.ceiling` table and
//     splicing it out again in a `finally`. In one browser tab that is harmless. In this shared Node process those
//     tables are globals that every payslip reads, so a real payroll run computing at the same moment would have
//     read the hypothetical ceiling and produced WRONG PAY. A hypothetical is therefore passed down the engine as a
//     value (`Ceilings`), and the notified tables are never modified. A statutory file builder (ECR) deliberately
//     has no such parameter: a hypothetical must never reach a filing.
//   * IT IS A PLANNING TOOL AND SAYS SO. Every rule it leans on is listed in the result with the rules tables' own
//     confidence tag, and the assumptions are returned with the numbers rather than left to a screen to remember.
//
// Pure functions: no database, no clock, no network. The caller passes today's date and the loaded database.

import type { Ceilings } from '../payroll/engine/engine';
import { buildBreakup, computePayRunPayslips } from '../payroll/engine/engine';
import type { Employee, HrmsDb, Month, Payslip, SalaryStructure } from '../payroll/engine/types';
import {
  ESI, LABOUR_CODES, LWF_RULES, PF, PT_RULES, TDS, monthEnd, monthStart, rowOn, valueOn,
} from '../payroll/engine/rules';
import type { Confidence } from '../payroll/engine/rules';
import { addMonths, fmtMonth, fullName, inr, inrShort } from '../payroll/engine/format';

export const SIM_WINDOW_MONTHS = 12;
const r0 = (n: number) => Math.round(n);

export type ScenarioType = 'increment' | 'hiring' | 'structure' | 'statutory';
export type IncrementScope = 'all' | 'department' | 'location' | 'grade';

export interface IncrementInput { type: 'increment'; percent: number; scope: IncrementScope; scopeValue: string; fromMonth: Month }
export interface HiringInput { type: 'hiring'; count: number; designationId: string; annualCtc: number; locationId: string; structureId: string; fromMonth: Month }
export interface StructureInput { type: 'structure'; structureId: string; basicPct: number; pfOnActual: boolean; fromMonth: Month }
export interface StatutoryInput { type: 'statutory'; rule: 'pf_ceiling' | 'esi_ceiling'; value: number; fromMonth: Month }
export type ScenarioInput = IncrementInput | HiringInput | StructureInput | StatutoryInput;

export const SCENARIO_TYPES: { type: ScenarioType; label: string; blurb: string }[] = [
  { type: 'increment', label: 'Increment', blurb: 'Give a team a percentage rise from a month.' },
  { type: 'hiring', label: 'Hiring', blurb: 'Add people at a CTC in a location.' },
  { type: 'structure', label: 'Salary structure', blurb: 'Change how much of the CTC is basic.' },
  { type: 'statutory', label: 'Statutory change', blurb: 'Test a PF or ESI ceiling that is not in force.' },
];

/** The months a scenario can start from: the given month and the next five. */
export function simFromMonths(today: string): Month[] {
  const first = today.slice(0, 7);
  return Array.from({ length: 6 }, (_, i) => addMonths(first, i));
}

// ───────────────────────────── building blocks ─────────────────────────────
/**
 * A deep copy of the database with the things that would blur a comparison taken out. The original is NEVER changed —
 * this is what keeps a simulation from touching live data.
 */
export function cleanCopy(db: HrmsDb): HrmsDb {
  return structuredClone({ ...db, payRuns: [], attendance: [], adjustments: [], loans: [] }) as HrmsDb;
}

/** Payslips of every entity for a month, standard month (full attendance, no one-time pay, no loans). */
export function slipsForMonth(db: HrmsDb, month: Month, ceilings?: Ceilings): Payslip[] {
  return db.entities.flatMap((ent) => computePayRunPayslips(db, month, ent.id, 'sim', ceilings));
}

export interface Totals {
  headcount: number;
  gross: number;
  employerCost: number;
  /** Employee PF plus the employer's EPF and EPS share. */
  pf: number;
  pfEmployee: number;
  pfEmployer: number;
  /** EDLI and PF admin charges, paid by the employer on top. */
  pfOther: number;
  /** Employee plus employer ESI. */
  esi: number;
  esiCovered: number;
  pt: number;
  lwf: number;
  tds: number;
  net: number;
}

const code = (lines: { code: string; amount: number }[], c: string) => lines.find((l) => l.code === c)?.amount ?? 0;
export const hasEsi = (s: Payslip): boolean => code(s.deductions, 'ESI') > 0 || code(s.employer, 'ESI_ER') > 0;

export function totalsOf(slips: Payslip[]): Totals {
  const sum = (f: (s: Payslip) => number) => slips.reduce((t, s) => t + f(s), 0);
  const pfEmployee = sum((s) => code(s.deductions, 'PF'));
  const pfEmployer = sum((s) => code(s.employer, 'EPF_ER') + code(s.employer, 'EPS_ER'));
  return {
    headcount: slips.length,
    gross: sum((s) => s.gross),
    employerCost: sum((s) => s.employerCost),
    pf: pfEmployee + pfEmployer,
    pfEmployee,
    pfEmployer,
    pfOther: sum((s) => code(s.employer, 'EDLI') + code(s.employer, 'PF_ADM')),
    esi: sum((s) => code(s.deductions, 'ESI') + code(s.employer, 'ESI_ER')),
    esiCovered: slips.filter(hasEsi).length,
    pt: sum((s) => code(s.deductions, 'PT')),
    lwf: sum((s) => code(s.deductions, 'LWF') + code(s.employer, 'LWF_ER')),
    tds: sum((s) => code(s.deductions, 'TDS')),
    net: sum((s) => s.net),
  };
}

/** How many people fail the Labour Codes 50% wages rule in a month, and the monthly add-back that causes. */
export function wageRuleStats(db: HrmsDb, slips: Payslip[], month: Month, ceilings?: Ceilings): { fail: number; addBack: number; failing: string[] } {
  const byId = new Map(db.employees.map((e) => [e.id, e]));
  const failing: string[] = [];
  let addBack = 0;
  for (const s of slips) {
    const e = byId.get(s.employeeId);
    const st = db.structures.find((x) => x.id === e?.structureId);
    if (!e || !st || !e.annualCtc) continue;
    const b = buildBreakup(st, e.annualCtc, {
      asOn: monthEnd(month), pfMember: e.pfMember, pfOnActual: e.pfOnActualWage, overrides: e.structureOverrides, ceilings,
    });
    if (!b.wageTest.passes) { failing.push(e.id); addBack += b.wageTest.addBack; }
  }
  return { fail: failing.length, addBack: r0(addBack), failing };
}

/**
 * The hypothetical ceilings a scenario implies, as a VALUE to pass down the engine.
 *
 * This replaces the browser version's `withCeilingOverride`, which pushed a row onto the shared rules table. See the
 * file header: on a server that would let a concurrent payroll run read a hypothetical. Nothing is mutated here.
 */
export function ceilingsFor(input: ScenarioInput): Ceilings | undefined {
  if (input.type !== 'statutory') return undefined;
  return input.rule === 'pf_ceiling' ? { pf: input.value } : { esi: input.value };
}

// ───────────────────────────── scenario inputs ─────────────────────────────
export function scopeOptions(db: HrmsDb, scope: IncrementScope): { value: string; label: string }[] {
  if (scope === 'department') return db.departments.map((d) => ({ value: d.id, label: d.name }));
  if (scope === 'location') return db.locations.map((l) => ({ value: l.id, label: l.name }));
  if (scope === 'grade') {
    const grades = Array.from(new Set(db.designations.map((d) => d.grade).filter((g): g is string => !!g)));
    return grades.map((g) => ({
      value: g,
      label: `Grade ${g} (${db.designations.filter((d) => d.grade === g).map((d) => d.name).join(', ')})`,
    }));
  }
  return [];
}

const isLive = (e: Employee): boolean => e.status === 'active' && !!e.annualCtc && !!e.structureId;

export function inIncrementScope(db: HrmsDb, e: Employee, i: Pick<IncrementInput, 'scope' | 'scopeValue'>): boolean {
  if (!isLive(e)) return false;
  if (i.scope === 'all') return true;
  if (i.scope === 'department') return e.departmentId === i.scopeValue;
  if (i.scope === 'location') return e.locationId === i.scopeValue;
  return db.designations.find((d) => d.id === e.designationId)?.grade === i.scopeValue;
}

export function currentBasicPct(db: HrmsDb, structureId: string): number | null {
  const st = db.structures.find((s) => s.id === structureId);
  const basic = st?.components.find((c) => c.code === 'BASIC');
  return basic && basic.calc.type === 'pct_ctc' ? basic.calc.value : null;
}

export function currentCeiling(rule: StatutoryInput['rule'], fromMonth: Month): number {
  return rowOn(rule === 'pf_ceiling' ? PF.ceiling : ESI.ceiling, monthEnd(fromMonth)).value;
}

/** The salary structure most people with this designation are on. */
export function usualStructure(db: HrmsDb, designationId: string): string {
  const count = new Map<string, number>();
  for (const e of db.employees) if (e.designationId === designationId && e.structureId) count.set(e.structureId, (count.get(e.structureId) ?? 0) + 1);
  const best = [...count.entries()].sort((a, b) => b[1] - a[1])[0];
  return best?.[0] ?? db.structures[0]?.id ?? '';
}

export function validateInput(db: HrmsDb, input: ScenarioInput, today: string): Record<string, string> {
  const err: Record<string, string> = {};
  if (!simFromMonths(today).includes(input.fromMonth)) err.fromMonth = 'Choose a month from the list.';
  if (input.type === 'increment') {
    if (!Number.isFinite(input.percent) || input.percent <= 0 || input.percent > 100) err.percent = 'Enter a percentage above 0 and up to 100.';
    if (input.scope !== 'all') {
      if (!scopeOptions(db, input.scope).some((o) => o.value === input.scopeValue)) err.scopeValue = 'Choose who gets the increment.';
      else if (!db.employees.some((e) => inIncrementScope(db, e, input))) err.scopeValue = 'Nobody with a salary is in this group.';
    }
  } else if (input.type === 'hiring') {
    if (!Number.isInteger(input.count) || input.count < 1 || input.count > 100) err.count = 'Enter a whole number from 1 to 100.';
    if (!Number.isFinite(input.annualCtc) || input.annualCtc < 100000 || input.annualCtc > 50000000) err.annualCtc = 'Enter an annual CTC between ₹1,00,000 and ₹5,00,00,000.';
    if (!db.designations.some((d) => d.id === input.designationId)) err.designationId = 'Choose a designation.';
    if (!db.locations.some((l) => l.id === input.locationId)) err.locationId = 'Choose a location.';
    if (!db.structures.some((s) => s.id === input.structureId)) err.structureId = 'Choose a salary structure.';
  } else if (input.type === 'structure') {
    if (!db.structures.some((s) => s.id === input.structureId)) err.structureId = 'Choose a salary structure.';
    else if (currentBasicPct(db, input.structureId) == null) err.structureId = 'This structure does not set basic as a percentage of CTC, so it cannot be tested here.';
    if (!Number.isFinite(input.basicPct) || input.basicPct < 10 || input.basicPct > 90) err.basicPct = 'Enter a share between 10 and 90.';
  } else {
    if (!Number.isFinite(input.value) || input.value < 1000 || input.value > 1000000) err.value = 'Enter a monthly amount between ₹1,000 and ₹10,00,000.';
  }
  return err;
}

const RULE_NAME: Record<StatutoryInput['rule'], string> = { pf_ceiling: 'PF wage ceiling', esi_ceiling: 'ESI wage ceiling' };

export function describeInput(db: HrmsDb, input: ScenarioInput): string {
  const from = `from ${fmtMonth(input.fromMonth)}`;
  if (input.type === 'increment') {
    const who = input.scope === 'all' ? 'everyone'
      : scopeOptions(db, input.scope).find((o) => o.value === input.scopeValue)?.label.replace(/ \(.*\)$/, '') ?? 'a group';
    return `${input.percent}% increment for ${who}, ${from}`;
  }
  if (input.type === 'hiring') {
    const des = db.designations.find((d) => d.id === input.designationId)?.name ?? 'staff';
    const loc = db.locations.find((l) => l.id === input.locationId)?.name ?? 'a location';
    return `${input.count} ${des}${input.count === 1 ? '' : 's'} at ${inrShort(input.annualCtc)} in ${loc}, ${from}`;
  }
  if (input.type === 'structure') {
    const st = db.structures.find((s) => s.id === input.structureId);
    const cur = currentBasicPct(db, input.structureId);
    return `${st?.name ?? 'Structure'}: basic ${cur ?? '?'}% to ${input.basicPct}% of CTC${input.pfOnActual ? ', PF on full wages' : ''}, ${from}`;
  }
  return `${RULE_NAME[input.rule]} ${inr(currentCeiling(input.rule, input.fromMonth))} to ${inr(input.value)}, ${from}`;
}

// ───────────────────────────── applying a scenario to the copy ─────────────────────────────
function addHires(db: HrmsDb, i: HiringInput): string[] {
  const loc = db.locations.find((l) => l.id === i.locationId)!;
  const dep = db.employees.find((e) => e.designationId === i.designationId)?.departmentId ?? db.departments[0]?.id ?? '';
  const ids: string[] = [];
  for (let n = 1; n <= i.count; n++) {
    const id = `sim_hire_${n}`;
    ids.push(id);
    db.employees.push({
      id,
      code: `NEW-${String(n).padStart(3, '0')}`,
      firstName: 'New hire',
      lastName: String(n),
      email: `new.hire${n}@example.invalid`,
      mobile: '9000000000',
      gender: 'male',
      dob: '1998-01-01',
      address: { city: loc.city, state: loc.state },
      entityId: loc.entityId,
      locationId: loc.id,
      departmentId: dep,
      designationId: i.designationId,
      employmentType: 'permanent',
      status: 'active',
      joinDate: monthStart(i.fromMonth),
      probationMonths: 6,
      noticeDays: 30,
      uanStatus: 'aadhaar_seeded',
      pfMember: true,
      pfOnActualWage: false,
      ptApplicable: true,
      lwfApplicable: loc.state === 'Maharashtra' || loc.state === 'Karnataka',
      taxRegime: 'new',
      declaration: { sec80C: 0, sec80D: 0, nps80CCD1B: 0, homeLoanInterest: 0, rentPaidAnnual: 0, other: 0, status: 'not_submitted' },
      payMode: 'bank',
      structureId: i.structureId,
      annualCtc: i.annualCtc,
      documents: [],
      history: [],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
  }
  return ids;
}

/** Change the copy as the scenario says. The copy only — see `cleanCopy`. */
function applyInput(db: HrmsDb, input: ScenarioInput): void {
  if (input.type === 'increment') {
    for (const e of db.employees) {
      if (inIncrementScope(db, e, input)) e.annualCtc = r0((e.annualCtc ?? 0) * (1 + input.percent / 100));
    }
    return;
  }
  if (input.type === 'hiring') { addHires(db, input); return; }
  if (input.type === 'structure') {
    const st: SalaryStructure | undefined = db.structures.find((s) => s.id === input.structureId);
    const basic = st?.components.find((c) => c.code === 'BASIC');
    if (basic) basic.calc.value = input.basicPct;
    if (input.pfOnActual) for (const e of db.employees) if (e.structureId === input.structureId && isLive(e)) e.pfOnActualWage = true;
  }
  // 'statutory' changes no data at all: it is a ceiling passed to the engine (see ceilingsFor).
}

// ───────────────────────────── result ─────────────────────────────
export interface RuleUsed { key: string; label: string; value: string; confidence?: Confidence; hypothetical?: boolean; note?: string }
export interface SimPerson { employeeId: string; name: string; code: string; beforeNet: number | null; afterNet: number | null; delta: number; flags: string[] }

export interface SimResult {
  input: ScenarioInput;
  title: string;
  month: Month;
  months: Month[];
  before: Totals;
  after: Totals;
  /** Existing people whose net pay changes. */
  affected: number;
  newPeople: number;
  avgTakeHomeChange: number;
  avgTakeHomeChangePct: number;
  esiMovedOut: SimPerson[];
  esiMovedIn: SimPerson[];
  wageRule: { failBefore: number; failAfter: number; addBackBefore: number; addBackAfter: number };
  /** People whose fixed components add up to more than their CTC, before and after. */
  misfit: { before: number; after: number };
  twelve: { month: Month; before: number; after: number; netBefore: number; netAfter: number }[];
  /** Change in employer cost over the 12 months. */
  twelveDelta: number;
  /** Change in staff net pay over the 12 months. */
  twelveNetDelta: number;
  /** Plain sentences worked out from the result. Only statements the numbers support are made. */
  insights: string[];
  people: SimPerson[];
  peopleTotal: number;
  rules: RuleUsed[];
  assumptions: string[];
}

function rulesUsed(db: HrmsDb, input: ScenarioInput, month: Month): RuleUsed[] {
  const end = monthEnd(month);
  const out: RuleUsed[] = [];
  const pfRow = rowOn(PF.ceiling, end);
  out.push({ key: 'pf_ceiling', label: 'PF wage ceiling', value: inr(pfRow.value), confidence: pfRow.confidence, note: pfRow.source });
  if (input.type === 'statutory' && input.rule === 'pf_ceiling') {
    out.push({ key: 'pf_ceiling_what_if', label: 'PF wage ceiling in this scenario', value: inr(input.value), confidence: 'indicative', hypothetical: true, note: 'A value you typed in. It is not a notified rule.' });
  }
  const esiRow = rowOn(ESI.ceiling, end);
  out.push({ key: 'esi_ceiling', label: 'ESI wage ceiling', value: inr(esiRow.value), confidence: esiRow.confidence, note: esiRow.source });
  if (input.type === 'statutory' && input.rule === 'esi_ceiling') {
    out.push({ key: 'esi_ceiling_what_if', label: 'ESI wage ceiling in this scenario', value: inr(input.value), confidence: 'indicative', hypothetical: true, note: 'A value you typed in. It is not a notified rule.' });
  }
  const states = Array.from(new Set(db.employees
    .filter((e) => e.status === 'active')
    .map((e) => db.locations.find((l) => l.id === e.locationId)?.state)
    .filter((s): s is string => !!s)));
  for (const st of states) {
    const pt = PT_RULES.find((r) => r.state === st);
    if (pt) out.push({ key: `pt_${st}`, label: `Professional tax, ${st}`, value: 'From the rules tables', confidence: pt.confidence, note: pt.note });
    const lwf = LWF_RULES.find((r) => r.state === st);
    if (lwf) out.push({ key: `lwf_${st}`, label: `Labour welfare fund, ${st}`, value: `Months ${lwf.months.join(', ')}`, confidence: lwf.confidence });
  }
  out.push({ key: 'wages_50', label: 'Labour Codes 50% wages rule', value: `${LABOUR_CODES.minWagePercent}% of remuneration`, note: `In force from ${LABOUR_CODES.inForceFrom} (as reported)` });
  out.push({ key: 'tds_new', label: 'Income-tax slabs, new regime', value: 'From the rules tables', confidence: TDS.newRegime.confidence });
  out.push({ key: 'pf_rates', label: 'PF rates', value: `${PF.employeeRate}% employee, ${PF.employerRate}% employer` });
  return out;
}

function assumptionsFor(input: ScenarioInput): string[] {
  const base = [
    'Each month is a standard month: full attendance, no overtime, no arrears, bonuses, loans or advances. Only the change you entered moves the numbers.',
    `The 12 months start at ${fmtMonth(input.fromMonth)}. People who leave inside the window drop out of both sides.`,
    'Income tax (TDS) assumes a full financial year of the same pay. The engine does not model ESIC contribution periods.',
  ];
  if (input.type === 'increment') base.push('People on notice and joiners without a salary are left out of the increment.');
  if (input.type === 'hiring') base.push('New hires join on the first of the month, are PF members on the new tax regime, and pay professional tax at the standard slab (not the women-only slab).');
  if (input.type === 'structure') base.push('Fixed allowances keep their amounts and the balancing allowance absorbs the change. Gross pay moves only where a component is a percentage of basic.');
  if (input.type === 'statutory') base.push('The new ceiling is a hypothetical. Nothing has been notified, nothing in your configuration changes, and the notified rules tables are not touched.');
  return base;
}

/** The engine sets the balancing allowance to zero and says so when the fixed components add up to more than the CTC. */
export const structureMisfit = (s: Payslip): boolean => s.warnings.some((w) => w.includes('balancing allowance was set to zero'));

function personLine(db: HrmsDb, id: string, before?: Payslip, after?: Payslip, wage?: { b: Set<string>; a: Set<string> }): SimPerson {
  const e = db.employees.find((x) => x.id === id);
  const flags: string[] = [];
  if (!before && after) flags.push('New hire');
  if (before && after) {
    if (hasEsi(before) && !hasEsi(after)) flags.push('Leaves ESI');
    if (!hasEsi(before) && hasEsi(after)) flags.push('Joins ESI');
    if (!structureMisfit(before) && structureMisfit(after)) flags.push('Structure no longer fits the CTC');
    if (wage) {
      if (wage.b.has(id) && !wage.a.has(id)) flags.push('Now passes the 50% rule');
      if (!wage.b.has(id) && wage.a.has(id)) flags.push('Now fails the 50% rule');
    }
  }
  return {
    employeeId: id,
    name: e ? fullName(e) : id,
    code: e?.code ?? '',
    beforeNet: before ? before.net : null,
    afterNet: after ? after.net : null,
    delta: (after?.net ?? 0) - (before?.net ?? 0),
    flags,
  };
}

export function runScenario(db: HrmsDb, input: ScenarioInput): SimResult {
  const months = Array.from({ length: SIM_WINDOW_MONTHS }, (_, i) => addMonths(input.fromMonth, i));
  const baseDb = cleanCopy(db);
  const scnDb = cleanCopy(db);
  applyInput(scnDb, input);
  // The hypothetical travels as a value. Nothing is written to the rules tables — see the file header.
  const ceilings = ceilingsFor(input);

  const twelve: SimResult['twelve'] = [];
  let beforeHead: Payslip[] = [];
  let afterHead: Payslip[] = [];
  for (const [i, m] of months.entries()) {
    const b = slipsForMonth(baseDb, m);
    const a = slipsForMonth(scnDb, m, ceilings);
    twelve.push({
      month: m,
      before: b.reduce((t, s) => t + s.employerCost, 0),
      after: a.reduce((t, s) => t + s.employerCost, 0),
      netBefore: b.reduce((t, s) => t + s.net, 0),
      netAfter: a.reduce((t, s) => t + s.net, 0),
    });
    if (i === 0) { beforeHead = b; afterHead = a; }
  }
  const month = months[0]!;
  const beforeBy = new Map(beforeHead.map((s) => [s.employeeId, s]));
  const afterBy = new Map(afterHead.map((s) => [s.employeeId, s]));
  const wb = wageRuleStats(baseDb, beforeHead, month);
  const wa = wageRuleStats(scnDb, afterHead, month, ceilings);
  const wage = { b: new Set(wb.failing), a: new Set(wa.failing) };

  const ids = Array.from(new Set([...beforeBy.keys(), ...afterBy.keys()]));
  const lines = ids.map((id) => personLine(scnDb, id, beforeBy.get(id), afterBy.get(id), wage));
  const existing = lines.filter((l) => l.beforeNet != null && l.afterNet != null);
  const changed = existing.filter((l) => l.delta !== 0);
  const hires = lines.filter((l) => l.beforeNet == null);
  const avg = changed.length ? changed.reduce((t, l) => t + l.delta, 0) / changed.length : 0;
  const avgPct = changed.length ? changed.reduce((t, l) => t + (l.delta / (l.beforeNet || 1)) * 100, 0) / changed.length : 0;
  const people = [...hires, ...changed, ...existing.filter((l) => l.delta === 0 && l.flags.length)]
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta) || a.name.localeCompare(b.name));

  const result: SimResult = {
    input,
    title: describeInput(db, input),
    month,
    months,
    before: totalsOf(beforeHead),
    after: totalsOf(afterHead),
    affected: changed.length,
    newPeople: hires.length,
    avgTakeHomeChange: avg,
    avgTakeHomeChangePct: avgPct,
    esiMovedOut: existing.filter((l) => l.flags.includes('Leaves ESI')),
    esiMovedIn: existing.filter((l) => l.flags.includes('Joins ESI')),
    wageRule: { failBefore: wb.fail, failAfter: wa.fail, addBackBefore: wb.addBack, addBackAfter: wa.addBack },
    misfit: { before: beforeHead.filter(structureMisfit).length, after: afterHead.filter(structureMisfit).length },
    twelve,
    twelveDelta: twelve.reduce((t, x) => t + (x.after - x.before), 0),
    twelveNetDelta: twelve.reduce((t, x) => t + (x.netAfter - x.netBefore), 0),
    insights: [],
    people: people.slice(0, 10),
    peopleTotal: people.length,
    rules: rulesUsed(db, input, month),
    assumptions: assumptionsFor(input),
  };
  result.insights = insightsFor(result);
  return result;
}

/** Plain sentences that say what the numbers mean. Only statements the numbers support are made. */
function insightsFor(r: SimResult): string[] {
  const out: string[] = [];
  const dCost = r.after.employerCost - r.before.employerCost;
  const dNet = r.after.net - r.before.net;
  const dPf = r.after.pf - r.before.pf;
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const w = r.wageRule;
  if (r.misfit.after > r.misfit.before) {
    out.push(`${plural(r.misfit.after - r.misfit.before, 'person has', 'people have')} fixed components that add up to more than the CTC under this structure. Their gross pay would be above CTC, so their numbers are not meaningful until the structure is fixed.`);
  }
  if (r.input.type === 'structure' && w.failAfter < w.failBefore && Math.abs(dPf) < 1 && Math.abs(dNet) < 1) {
    out.push('PF and take-home do not move. Payroll already adds wages back up to 50% of remuneration before it works out PF, gratuity and bonus, so this changes who is flagged, not the PF bill.');
  } else if (w.failAfter < w.failBefore) {
    out.push(`${plural(w.failBefore - w.failAfter, 'person stops', 'people stop')} failing the 50% wages rule. Their add-back is no longer needed (${inr(w.addBackBefore)} a month before, ${inr(w.addBackAfter)} after).`);
  } else if (w.failAfter > w.failBefore) {
    out.push(`${plural(w.failAfter - w.failBefore, 'more person fails', 'more people fail')} the 50% wages rule. Payroll adds ${inr(w.addBackAfter)} a month back to wages (${inr(w.addBackBefore)} before), so PF, gratuity and bonus are still worked out on at least half of pay.`);
  }
  if (r.input.type === 'hiring' && r.newPeople && w.failAfter - w.failBefore >= r.newPeople) {
    out.push('Every new hire fails the 50% wages rule on this structure. A structure with a higher basic share avoids the add-back.');
  }
  if (r.esiMovedOut.length) out.push(`${plural(r.esiMovedOut.length, 'person moves', 'people move')} out of ESI because gross pay is now above the ceiling.`);
  if (r.esiMovedIn.length) out.push(`${plural(r.esiMovedIn.length, 'person comes', 'people come')} under ESI because gross pay is within the ceiling.`);
  if (r.input.type === 'statutory' && dNet < 0 && Math.abs(dCost) <= Math.abs(dNet) * 0.1) {
    out.push('Salaries here are fixed as CTC, so a higher employer contribution comes out of the balancing allowance. Employer cost barely moves and take-home falls. Check your offer letters before relying on this.');
  }
  if (r.input.type === 'increment' && dCost > 0 && r.before.employerCost > 0) {
    out.push(`Employer cost for the month rises ${((dCost / r.before.employerCost) * 100).toFixed(1)}% across the company.`);
  }
  if (!out.length && Math.abs(dCost) < 1 && Math.abs(dNet) < 1) out.push('This change does not move any of the numbers for the month you chose.');
  return out;
}

// ───────────────────────────── text summary ─────────────────────────────
const signed = (n: number) => `${n > 0 ? '+' : n < 0 ? '-' : ''}${inr(Math.abs(n))}`;
const CONF_TEXT: Record<Confidence, string> = { verified: 'verified', reported: 'reported, confirm', indicative: 'from the rules tables, confirm' };

/**
 * The downloadable summary.
 *
 * NOTE THE ONE SENTENCE THAT HAD TO CHANGE from the browser version. It said "This is a simulation on sample data" —
 * true in a preview seeded with fixtures, and FALSE here, where it runs on the company's own people. Copying it would
 * have told somebody their real figures were made up. It now says what is actually true: real data, a hypothetical
 * change, not a payroll run.
 */
export function summaryText(r: SimResult, name?: string): string {
  const row = (label: string, b: number, a: number) => `  ${label.padEnd(26)} ${inr(b).padStart(14)} ${inr(a).padStart(14)} ${signed(a - b).padStart(14)}`;
  const out: string[] = [
    `What-if scenario: ${name || r.title}`,
    `Change: ${r.title}`,
    `Month compared: ${fmtMonth(r.month)}`,
    '',
    'PLANNING ONLY. This runs your real people through the payroll engine with a change that has NOT been made. It is',
    'not a payroll run, it is not a statutory filing, and nothing in your configuration has been altered.',
    '',
    `  ${'Per month'.padEnd(26)} ${'Before'.padStart(14)} ${'After'.padStart(14)} ${'Change'.padStart(14)}`,
    row('Gross pay', r.before.gross, r.after.gross),
    row('Employer cost', r.before.employerCost, r.after.employerCost),
    row('PF (employee + employer)', r.before.pf, r.after.pf),
    row('ESI (employee + employer)', r.before.esi, r.after.esi),
    row('Professional tax', r.before.pt, r.after.pt),
    row('Income tax (TDS)', r.before.tds, r.after.tds),
    row('Net pay', r.before.net, r.after.net),
    '',
    `Average take-home change: ${signed(r.avgTakeHomeChange)} a month across ${r.affected} affected ${r.affected === 1 ? 'person' : 'people'}${r.newPeople ? `; ${r.newPeople} new ${r.newPeople === 1 ? 'hire' : 'hires'}` : ''}`,
    `People who leave ESI: ${r.esiMovedOut.length}. People who join ESI: ${r.esiMovedIn.length}.`,
    `People failing the 50% wages rule: ${r.wageRule.failBefore} before, ${r.wageRule.failAfter} after.`,
    `Employer cost over 12 months from ${fmtMonth(r.month)}: ${signed(r.twelveDelta)}`,
    `Staff net pay over the same 12 months: ${signed(r.twelveNetDelta)}`,
    ...(r.insights.length ? ['', 'What it means', ...r.insights.map((x) => `  - ${x}`)] : []),
    '',
    'Most affected people (net pay a month)',
    ...r.people.map((p) => `  ${p.name} (${p.code}): ${p.beforeNet == null ? 'new' : inr(p.beforeNet)} to ${p.afterNet == null ? 'gone' : inr(p.afterNet)}${p.flags.length ? ` [${p.flags.join('; ')}]` : ''}`),
    '',
    'Rules this relies on',
    ...r.rules.map((x) => `  ${x.label}: ${x.value}${x.hypothetical ? ' (hypothetical)' : ''} [${x.confidence ? CONF_TEXT[x.confidence] : 'not tagged'}]`),
    '',
    'Assumptions',
    ...r.assumptions.map((x) => `  - ${x}`),
    '',
    'Confirm every statutory figure with your advisor before acting on it.',
  ];
  return out.join('\n');
}

export { valueOn };
