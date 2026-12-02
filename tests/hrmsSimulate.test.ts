/**
 * HRMS phase 24 (what-if scenarios) — the engine's safety properties proved directly against the REAL payroll
 * engine and a real 25-employee company from the golden fixture, plus the saved-scenario routes driven over HTTP.
 *
 * THE RULE THIS FILE EXISTS FOR, above every other assertion here:
 *
 *   A HYPOTHETICAL MUST NEVER REACH REAL PAY.
 *
 * The browser prototype answered "what if the PF ceiling were ₹25,000?" by PUSHING A ROW onto the module-level
 * `PF.ceiling` rules table, computing, and splicing the row out again in a `finally`. In a browser, with one user
 * and one tab, that is merely ugly. On a shared Node process it is a payroll defect waiting to happen: for as long
 * as the row is in place, EVERY other request in the process reads the hypothetical ceiling — so a real payroll run
 * finalised in that window would pay somebody the wrong amount, and nothing in the output would say why.
 *
 * So the ceiling now travels as a VALUE into one computation (`ceilingsFor` → `computePayRunPayslips`'s `ceilings`
 * argument). The tests below pin that:
 *
 *   - running a statutory scenario leaves the PF and ESI rules tables byte-identical;
 *   - a real payroll computation returns byte-identical payslips before and after one, AND while a hypothetical
 *     result is still being held;
 *   - `buildEcr` — the statutory filing — takes no ceiling parameter at all, so even a deliberate caller cannot
 *     route a hypothetical into a return filed with the authorities;
 *   - a scenario never mutates the db it was given (`cleanCopy`), so the caller's loaded data is intact afterwards.
 *
 * And the ceiling must actually BITE, or the parameter would be a no-op that these tests would happily bless: an
 * ESI-ceiling scenario has to change the ESI numbers.
 *
 * THE OTHER HALF is the saved scenarios: only the QUESTION is stored, the figures are derived on read, and a
 * scenario whose location was deleted since it was saved must say so rather than quietly answer a different
 * question.
 */
import express from 'express';
import request from 'supertest';

jest.mock('../src/lib/supabase', () => {
  const { createHrmsFakeDb } = require('./helpers/hrmsFakeDb');
  const db = createHrmsFakeDb();
  return { __db: db, supabaseAdmin: db.client, supabase: db.client, getUserClient: () => db.client };
});

import hrmsRouter from '../src/routes/hrms.routes';
import type { HrmsFakeDb } from './helpers/hrmsFakeDb';
import { golden, IDS, MASTER, OTHER_ORG, seedCompany, seedEmployee } from './helpers/hrmsPayrollScenario';
import { buildEcr, computePayRunPayslips } from '../src/services/hrms/payroll/engine';
import type { HrmsDb } from '../src/services/hrms/payroll/engine';
import { ESI, PF } from '../src/services/hrms/payroll/engine/rules';
import {
  ceilingsFor, cleanCopy, runScenario, ScenarioInput, scopeOptions, simFromMonths, slipsForMonth, summaryText,
  validateInput,
} from '../src/services/hrms/control/simulateEngine';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fake = (require('../src/lib/supabase') as { __db: HrmsFakeDb }).__db;

let user: any = MASTER;
const app = express();
app.use(express.json({ limit: '5mb' }));
app.use((req: any, _res, next) => { req.user = user; next(); });
app.use('/hrms', hrmsRouter);
const api = () => request(app);
const P = '/hrms/simulate';

const ok = (res: request.Response, status = 200): any => {
  expect({ status: res.status, body: res.status === status ? undefined : res.body }).toEqual({ status, body: undefined });
  return res.body.data ?? res.body;
};

// ─────────────────────────── a real company for the engine tests ───────────────────────────
/**
 * The golden fixture's first pay-run case: 25 real employees on 3 real structures across 2 entities and 3
 * locations. The fixture has no `departments` / `designations` collections (payroll never reads them) so they are
 * built from the ids the employees already carry — which is exactly what loadSimDb does against the database.
 */
const engineDb = (): HrmsDb => {
  const input = golden.cases[0].input;
  const ids = <T>(xs: T[]) => Array.from(new Set(xs));
  return {
    shifts: [], overtimeRules: [], payRuns: [], fnfCases: [], attendance: [], adjustments: [], loans: [],
    ...JSON.parse(JSON.stringify(input)),
    departments: ids(input.employees.map((e: any) => e.departmentId).filter(Boolean))
      .map((id: any) => ({ id, name: `Dept ${id}` })),
    designations: ids(input.employees.map((e: any) => e.designationId).filter(Boolean))
      .map((id: any, i: number) => ({ id, name: `Role ${id}`, grade: i % 2 === 0 ? 'G1' : 'G2' })),
  } as unknown as HrmsDb;
};

const MONTH = '2026-09';
const rulesSnapshot = () => JSON.stringify({ pf: PF.ceiling, esi: ESI.ceiling });
const IDS_ENT = (db: HrmsDb) => db.entities[0]!.id;
/**
 * Real payslips for one entity, through the ordinary payroll path — no ceilings argument.
 *
 * The `id` of each payslip is minted fresh per computation (`slip_<random>`), so it is dropped before comparing:
 * leaving it in would make every comparison fail for a reason that has nothing to do with a ceiling, and the test
 * would be red whether or not the product was right. Every FIGURE is compared.
 */
const realPayslips = (db: HrmsDb) =>
  JSON.stringify(computePayRunPayslips(db, MONTH, IDS_ENT(db), 'run_real').map(({ id: _id, ...rest }) => rest));

const statutory = (value: number, rule: 'pf_ceiling' | 'esi_ceiling' = 'pf_ceiling'): ScenarioInput =>
  ({ type: 'statutory', rule, value, fromMonth: MONTH });

describe('a hypothetical never reaches real pay', () => {
  it('a statutory scenario leaves the PF and ESI rules tables byte-identical', () => {
    const before = rulesSnapshot();
    const r = runScenario(engineDb(), statutory(25000, 'pf_ceiling'));
    expect(r.after.pf).toBeGreaterThan(0); // it really computed something
    expect(rulesSnapshot()).toBe(before);

    runScenario(engineDb(), statutory(40000, 'esi_ceiling'));
    expect(rulesSnapshot()).toBe(before);
  });

  it('real payroll returns byte-identical payslips before, during and after a statutory scenario', () => {
    const db = engineDb();
    const baseline = realPayslips(db);

    // The hypothetical is computed and its result HELD — this is the window in which the prototype's
    // push-onto-the-rules-table approach would have poisoned every concurrent reader.
    //
    // A LOWER ceiling, deliberately. Everybody in this fixture already has a PF wage of 13,500, below the statutory
    // 15,000 ceiling, so RAISING it correctly moves nothing — and a hypothetical that changes nothing could not
    // prove that a real computation was left alone. 5,000 binds on every employee, so `after` must differ from
    // `before`; that is what makes the byte-identical real payslips below mean something.
    const held = runScenario(engineDb(), statutory(5000, 'pf_ceiling'));
    expect(realPayslips(db)).toBe(baseline);

    // And again after, with the hypothetical result still referenced, so nothing was deferred into a cleanup.
    expect(held.after.pf).toBeLessThan(held.before.pf);
    expect(realPayslips(db)).toBe(baseline);
    expect(realPayslips(engineDb())).toBe(baseline);
  });

  it('buildEcr — the statutory filing — takes no ceiling parameter, so a hypothetical cannot be filed', () => {
    // Arity, not source text: a `ceilings` argument added to the filing would change this number, and that change
    // is exactly the one that must be argued for rather than slipped in.
    expect(buildEcr).toHaveLength(2);
    // And it is the real function, reading the real ceiling.
    const db = engineDb();
    const run = { id: 'r1', entityId: IDS_ENT(db), month: MONTH, type: 'regular', status: 'draft', payslips: computePayRunPayslips(db, MONTH, IDS_ENT(db), 'r1'), audit: [] };
    expect(typeof buildEcr(db, run as any).text).toBe('string');
  });

  it('a scenario never changes the db it was given', () => {
    const db = engineDb();
    const snapshot = JSON.stringify(db);
    runScenario(db, { type: 'increment', percent: 25, scope: 'all', scopeValue: '', fromMonth: MONTH });
    runScenario(db, statutory(25000));
    const st = db.structures[0]!.id;
    runScenario(db, { type: 'structure', structureId: st, basicPct: 60, pfOnActual: true, fromMonth: MONTH });
    expect(JSON.stringify(db)).toBe(snapshot);
  });

  it('cleanCopy drops what would blur a comparison, and copies rather than aliases', () => {
    const db = engineDb();
    const copy = cleanCopy(db);
    expect(copy.attendance).toEqual([]);
    expect(copy.adjustments).toEqual([]);
    expect(copy.loans).toEqual([]);
    expect(copy.payRuns).toEqual([]);
    // Deep copy: changing the copy's employee must not reach the original.
    copy.employees[0]!.annualCtc = 1;
    expect(db.employees[0]!.annualCtc).not.toBe(1);
    expect(copy.employees).toHaveLength(db.employees.length);
  });
});

describe('the ceiling parameter actually bites (or the safety tests above would bless a no-op)', () => {
  it('a higher ESI ceiling brings people in and changes the ESI bill', () => {
    const db = engineDb();
    const base = slipsForMonth(db, MONTH);
    const raised = slipsForMonth(db, MONTH, { esi: 1000000 });
    const esiOf = (ss: typeof base) => ss.reduce((t, s) => t + (s.deductions.find((l) => l.code === 'ESI')?.amount ?? 0), 0);
    expect(esiOf(raised)).toBeGreaterThan(esiOf(base));
  });

  it('a lower PF ceiling lowers the PF bill', () => {
    const db = engineDb();
    const base = slipsForMonth(db, MONTH);
    const cut = slipsForMonth(db, MONTH, { pf: 5000 });
    const pfOf = (ss: typeof base) => ss.reduce((t, s) => t + (s.deductions.find((l) => l.code === 'PF')?.amount ?? 0), 0);
    expect(pfOf(cut)).toBeLessThan(pfOf(base));
  });

  it('ceilingsFor maps each statutory rule to its own ceiling, and nothing for the other three types', () => {
    expect(ceilingsFor(statutory(25000, 'pf_ceiling'))).toEqual({ pf: 25000 });
    expect(ceilingsFor(statutory(30000, 'esi_ceiling'))).toEqual({ esi: 30000 });
    expect(ceilingsFor({ type: 'increment', percent: 10, scope: 'all', scopeValue: '', fromMonth: MONTH })).toBeUndefined();
    expect(ceilingsFor({ type: 'structure', structureId: 'x', basicPct: 50, pfOnActual: false, fromMonth: MONTH })).toBeUndefined();
    expect(ceilingsFor({ type: 'hiring', count: 1, designationId: 'd', annualCtc: 500000, locationId: 'l', structureId: 's', fromMonth: MONTH })).toBeUndefined();
  });
});

describe('what the result says about itself', () => {
  it('an increment reports who is affected, the 12-month cost and sentences the numbers support', () => {
    const r = runScenario(engineDb(), { type: 'increment', percent: 10, scope: 'all', scopeValue: '', fromMonth: MONTH });
    expect(r.affected).toBeGreaterThan(0);
    expect(r.newPeople).toBe(0);
    expect(r.twelve).toHaveLength(12);
    expect(r.twelveDelta).toBeGreaterThan(0);
    expect(r.after.employerCost).toBeGreaterThan(r.before.employerCost);
    expect(r.insights.join(' ')).toMatch(/Employer cost for the month rises/);
    // At most ten named people leave the server, however big the company.
    expect(r.people.length).toBeLessThanOrEqual(10);
    expect(r.peopleTotal).toBeGreaterThanOrEqual(r.people.length);
  });

  it('a hiring scenario adds people who had no pay before, and names no real employee as new', () => {
    const db = engineDb();
    const r = runScenario(db, {
      type: 'hiring', count: 3, designationId: db.designations[0]!.id, annualCtc: 600000,
      locationId: db.locations[0]!.id, structureId: db.structures[0]!.id, fromMonth: MONTH,
    });
    expect(r.newPeople).toBe(3);
    const real = new Set(db.employees.map((e) => e.id));
    for (const p of r.people.filter((x) => x.beforeNet == null)) expect(real.has(p.employeeId)).toBe(false);
  });

  it('the summary says it ran on real data — never that it ran on sample data', () => {
    const r = runScenario(engineDb(), statutory(25000));
    const text = summaryText(r, 'PF ceiling test');
    expect(text).toContain('PF ceiling test');
    // The browser's sentence was "This is a simulation on sample data". Repeating it on a company's own figures
    // would tell somebody their real numbers were made up.
    expect(text.toLowerCase()).not.toContain('sample data');
    expect(text).toMatch(/not a payroll run/i);
  });
});

describe('a scenario the company cannot answer is refused in the browser form’s own words', () => {
  const db = engineDb();
  const now = '2026-09-15';

  it('refuses a percentage outside 0 to 100, a group nobody is in, and an unknown structure', () => {
    expect(validateInput(db, { type: 'increment', percent: 0, scope: 'all', scopeValue: '', fromMonth: MONTH }, now))
      .toEqual({ percent: 'Enter a percentage above 0 and up to 100.' });
    expect(validateInput(db, { type: 'increment', percent: 5, scope: 'department', scopeValue: 'nope', fromMonth: MONTH }, now))
      .toEqual({ scopeValue: 'Choose who gets the increment.' });
    expect(validateInput(db, { type: 'structure', structureId: 'nope', basicPct: 50, pfOnActual: false, fromMonth: MONTH }, now))
      .toEqual({ structureId: 'Choose a salary structure.' });
  });

  it('refuses a month outside the six on offer', () => {
    expect(simFromMonths(now)).toEqual(['2026-09', '2026-10', '2026-11', '2026-12', '2027-01', '2027-02']);
    expect(validateInput(db, statutory(25000) as any, now)).toEqual({});
    expect(validateInput(db, { ...statutory(25000), fromMonth: '2025-01' } as any, now))
      .toEqual({ fromMonth: 'Choose a month from the list.' });
  });

  it('offers grades only where designations carry one', () => {
    expect(scopeOptions(db, 'grade').map((o) => o.value).sort()).toEqual(['G1', 'G2']);
    expect(scopeOptions(db, 'location').length).toBe(db.locations.length);
  });
});

// ─────────────────────────── saved scenarios, over HTTP ───────────────────────────
const MONTH_NOW = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 7);

const seedLive = () => {
  seedCompany(fake);
  seedEmployee(fake, { structure_id: IDS.STD, annual_ctc: 900000, status: 'active' });
  seedEmployee(fake, { structure_id: IDS.STD, annual_ctc: 420000, status: 'active' });
};

const increment = (over: Record<string, unknown> = {}) =>
  ({ type: 'increment', percent: 8, scope: 'all', scopeValue: '', fromMonth: MONTH_NOW, ...over });

describe('saved scenarios store the question, never the answer', () => {
  beforeEach(() => {
    fake.reset();
    user = MASTER;
    seedLive();
  });

  it('saving stores the input and nothing computed — there is no figure column to go stale', async () => {
    const saved = ok(await api().post(`${P}/scenarios`).send({ name: 'Q3 increment', note: 'For the budget', input: increment() }), 201);
    expect(saved.name).toBe('Q3 increment');
    expect(saved.input).toMatchObject({ type: 'increment', percent: 8 });

    const row = fake.tables.hrms_sim_scenarios![0]!;
    // Everything the row holds. No totals, no employer cost, no payslips — the numbers are derived on read.
    expect(Object.keys(row).sort()).toEqual(
      ['client_id', 'created_at', 'created_by', 'id', 'input', 'name', 'note', 'org_id', 'updated_at'],
    );
    expect(JSON.stringify(row)).not.toMatch(/employerCost|twelveDelta|net/i);
  });

  it('opening a saved scenario works the figures out now, from live data', async () => {
    const saved = ok(await api().post(`${P}/scenarios`).send({ name: 'Q3', input: increment() }), 201);
    const got = ok(await api().get(`${P}/scenarios/${saved.id}`));
    expect(got.scenario.problems).toEqual({});
    expect(got.result.affected).toBeGreaterThan(0);
    expect(got.result.twelve).toHaveLength(12);

    // Raise somebody's CTC in the database; the same saved scenario now answers a bigger number.
    const first = ok(await api().get(`${P}/scenarios/${saved.id}`)).result.before.employerCost;
    fake.tables.hrms_employees!.forEach((e: any) => { e.annual_ctc = (e.annual_ctc ?? 0) * 2; });
    const second = ok(await api().get(`${P}/scenarios/${saved.id}`)).result.before.employerCost;
    expect(second).toBeGreaterThan(first);
  });

  it('a scenario whose location was deleted says so, and does NOT answer a different question', async () => {
    const saved = ok(await api().post(`${P}/scenarios`).send({
      name: 'Pune hires',
      input: { type: 'hiring', count: 2, designationId: IDS.DSG, annualCtc: 500000, locationId: IDS.LOC_2, structureId: IDS.STD, fromMonth: MONTH_NOW },
    }), 201);

    fake.tables.hrms_locations = fake.tables.hrms_locations!.filter((l: any) => l.id !== IDS.LOC_2);

    const got = ok(await api().get(`${P}/scenarios/${saved.id}`));
    expect(got.scenario.problems).toEqual({ locationId: 'Choose a location.' });
    expect(got.result).toBeNull();
    // It still appears in the list, with the same problem, so somebody can fix or remove it.
    const list = ok(await api().get(`${P}/scenarios`));
    expect(list).toHaveLength(1);
    expect(list[0].problems).toEqual({ locationId: 'Choose a location.' });
  });

  it('a start month now in the past still computes, flagged stale rather than refused', async () => {
    const saved = ok(await api().post(`${P}/scenarios`).send({ name: 'Last year', input: increment() }), 201);
    // Rewrite the stored month to one long past, as the passage of time would.
    fake.tables.hrms_sim_scenarios![0]!.input = { ...increment(), fromMonth: '2024-01' };

    const got = ok(await api().get(`${P}/scenarios/${saved.id}`));
    expect(got.scenario.stale_month).toBe(true);
    expect(got.scenario.problems).toEqual({});
    expect(got.result).not.toBeNull();
    expect(got.result.month).toBe('2024-01');
  });

  it('a scenario that cannot be worked out is refused with a field-by-field reason, and not saved', async () => {
    const res = await api().post(`${P}/scenarios`).send({ name: 'Nonsense', input: increment({ percent: 0 }) });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 'VALIDATION', problems: { percent: 'Enter a percentage above 0 and up to 100.' } });
    expect(fake.tables.hrms_sim_scenarios ?? []).toHaveLength(0);
  });

  it('two scenarios may not share a name', async () => {
    ok(await api().post(`${P}/scenarios`).send({ name: 'Q3', input: increment() }), 201);
    const res = await api().post(`${P}/scenarios`).send({ name: 'Q3', input: increment({ percent: 9 }) });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'DUPLICATE' });
  });

  it('renaming a stale scenario stays possible, so it can be fixed or tidied up', async () => {
    const saved = ok(await api().post(`${P}/scenarios`).send({
      name: 'Pune hires',
      input: { type: 'hiring', count: 2, designationId: IDS.DSG, annualCtc: 500000, locationId: IDS.LOC_2, structureId: IDS.STD, fromMonth: MONTH_NOW },
    }), 201);
    fake.tables.hrms_locations = fake.tables.hrms_locations!.filter((l: any) => l.id !== IDS.LOC_2);

    const renamed = ok(await api().put(`${P}/scenarios/${saved.id}`).send({ name: 'Pune hires (stale)' }));
    expect(renamed.name).toBe('Pune hires (stale)');
    expect(renamed.problems).toEqual({ locationId: 'Choose a location.' });
    ok(await api().delete(`${P}/scenarios/${saved.id}`));
    expect(ok(await api().get(`${P}/scenarios`))).toHaveLength(0);
  });

  it('replacing the question IS re-validated', async () => {
    const saved = ok(await api().post(`${P}/scenarios`).send({ name: 'Q3', input: increment() }), 201);
    const res = await api().put(`${P}/scenarios/${saved.id}`).send({ input: increment({ percent: 500 }) });
    expect(res.status).toBe(400);
    expect(res.body.problems).toEqual({ percent: 'Enter a percentage above 0 and up to 100.' });
  });

  it('another org cannot read, change or delete a scenario', async () => {
    const saved = ok(await api().post(`${P}/scenarios`).send({ name: 'Q3', input: increment() }), 201);
    user = { ...MASTER, org_id: OTHER_ORG };
    expect((await api().get(`${P}/scenarios/${saved.id}`)).status).toBe(404);
    expect((await api().put(`${P}/scenarios/${saved.id}`).send({ name: 'Theirs' })).status).toBe(404);
    expect((await api().delete(`${P}/scenarios/${saved.id}`)).status).toBe(404);
    expect(ok(await api().get(`${P}/scenarios`))).toEqual([]);
  });

  it('an unknown id is a 404, not an empty answer', async () => {
    const res = await api().get(`${P}/scenarios/00000000-0000-4000-8000-000000000999`);
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'NOT_FOUND', error: 'That scenario was not found.' });
  });
});

describe('the form options come from the company, not from a fixture', () => {
  beforeEach(() => { fake.reset(); user = MASTER; });

  it('lists this org’s locations, structures and designations, with the live ceilings', async () => {
    seedLive();
    const o = ok(await api().get(`${P}/options`));
    expect(o.months).toHaveLength(6);
    expect(o.months[0]).toBe(MONTH_NOW);
    expect(o.locations.map((l: any) => l.name).sort()).toEqual(['Delhi HQ', 'Mumbai', 'Pune depot']);
    expect(o.structures).toHaveLength(3);
    expect(o.ceilings.pf).toBeGreaterThan(0);
    expect(o.ceilings.esi).toBeGreaterThan(0);
    expect(o.headcount).toBe(2);
    expect(o.empty).toBe(false);
    expect(o.types.map((t: any) => t.type)).toEqual(['increment', 'hiring', 'structure', 'statutory']);
  });

  it('says plainly when there is nothing to simulate, rather than showing zeroes', async () => {
    seedCompany(fake);
    const o = ok(await api().get(`${P}/options`));
    expect(o.empty).toBe(true);
    expect(o.headcount).toBe(0);
  });

  it('marks a structure that does not set basic as a percentage of CTC as untestable', async () => {
    seedLive();
    const o = ok(await api().get(`${P}/options`));
    // Every structure reports a basicPct or an explicit null — never a guess.
    for (const s of o.structures) expect(s.basicPct === null || typeof s.basicPct === 'number').toBe(true);
  });
});

describe('running a scenario without saving it', () => {
  beforeEach(() => { fake.reset(); user = MASTER; seedLive(); });

  it('answers from live data and writes nothing', async () => {
    const r = ok(await api().post(`${P}/run`).send({ input: increment() }));
    expect(r.twelve).toHaveLength(12);
    expect(r.after.employerCost).toBeGreaterThan(r.before.employerCost);
    expect(fake.tables.hrms_sim_scenarios ?? []).toHaveLength(0);
  });

  it('a statutory run writes nothing anywhere — no scenario row, no rules row, no payslip', async () => {
    // Compare the ROWS, not the table map: the fake db materialises an empty array for any table that is merely
    // READ, so comparing `fake.tables` wholesale would report a read as a write.
    const rows = () => JSON.stringify(
      Object.fromEntries(Object.entries(fake.tables).filter(([, v]) => (v as unknown[]).length).sort()),
    );
    const before = rows();
    const r = ok(await api().post(`${P}/run`).send({ input: { type: 'statutory', rule: 'esi_ceiling', value: 40000, fromMonth: MONTH_NOW } }));
    expect(r.rules.some((x: any) => x.hypothetical)).toBe(true);
    expect(rows()).toBe(before);
    expect(fake.tables.hrms_sim_scenarios ?? []).toHaveLength(0);
    expect(fake.tables.hrms_payslips ?? []).toHaveLength(0);
    expect(fake.tables.hrms_pay_runs ?? []).toHaveLength(0);
  });

  it('the downloadable summary is plain text', async () => {
    const res = await api().post(`${P}/summary`).send({ input: increment(), name: 'Q3 increment' });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/plain/);
    expect(res.text).toContain('Q3 increment');
  });

  it('a bad shape is a 400 before anything is loaded', async () => {
    expect((await api().post(`${P}/run`).send({ input: { type: 'nope' } })).status).toBe(400);
    expect((await api().post(`${P}/run`).send({ input: { type: 'statutory', rule: 'pf_ceiling', value: 25000, fromMonth: 'later' } })).status).toBe(400);
  });
});
