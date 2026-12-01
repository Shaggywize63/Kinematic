/**
 * HRMS phase 15 (Workforce planning on the server), driven over HTTP through the real router and services against the
 * in-memory PostgREST double (tests/helpers/hrmsFakeDb.ts).
 *
 * The rules this exists to pin:
 *   - the plan starts EMPTY (a headcount plan is a commitment a company makes) while the three starting scenarios are
 *     seeded once, and are the only rows this slice invents;
 *   - a new plan line starts from the people who are already there or joining, month by month, so it does not begin
 *     life looking like a gap;
 *   - a cell is a whole number from 0 to 999, and one bad cell in a batch saves none of them;
 *   - a built-in scenario can be edited but never deleted, so a baseline to compare against always exists;
 *   - approvedFor() — what the recruitment slice reads instead of trusting the caller, which is the point of the phase.
 * Plus tenant scoping and the activity log.
 */
import express from 'express';
import request from 'supertest';
import { logger } from '../src/lib/logger';

jest.mock('../src/lib/supabase', () => {
  const { createHrmsFakeDb } = require('./helpers/hrmsFakeDb');
  const db = createHrmsFakeDb();
  return { __db: db, supabaseAdmin: db.client, supabase: db.client, getUserClient: () => db.client };
});

import hrmsRouter from '../src/routes/hrms.routes';
import type { HrmsFakeDb, Row } from './helpers/hrmsFakeDb';
import { IDS, MASTER, OTHER_ORG, seedCompany, seedPeople } from './helpers/hrmsPayrollScenario';
import { approvedFor } from '../src/services/hrms/planning/planning.service';
import { BUILT_IN_SCENARIOS, FY_END, fiscalMonths, todayIst } from '../src/services/hrms/planning/engine';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fake = (require('../src/lib/supabase') as { __db: HrmsFakeDb }).__db;

let user: any = MASTER;
const app = express();
app.use(express.json({ limit: '5mb' }));
app.use((req: any, _res, next) => { req.user = user; next(); });
app.use('/hrms', hrmsRouter);
const api = () => request(app);
const P = '/hrms/planning';
const UNKNOWN = '99999999-9999-4999-8999-999999999999';
const MONTHS = fiscalMonths();

const ok = (res: request.Response, status = 200): any => {
  expect({ status: res.status, body: res.status === status ? undefined : res.body }).toEqual({ status, body: undefined });
  return res.body.data ?? res.body;
};
const refused = (res: request.Response, status: number, code: string, error?: string | RegExp): void => {
  expect(res.status).toBe(status);
  expect(res.body).toMatchObject({ success: false, code });
  if (typeof error === 'string') expect(res.body.error).toBe(error);
  else if (error) expect(res.body.error).toMatch(error);
};

/** The scope the service functions take, for the one rule that is read directly rather than over HTTP. */
const SCOPE = { org_id: MASTER.org_id as string, user_id: MASTER.id as string, actor: MASTER.name as string };

beforeAll(() => { process.env.HRMS_DATA_KEY = 'api-test-hrms-data-key-0123456789abcdef'; });
beforeEach(() => {
  fake.reset(); user = MASTER; seedCompany(fake); seedPeople(fake);
  for (const level of ['error', 'warn'] as const) jest.spyOn(logger, level).mockImplementation((() => undefined) as never);
});
afterEach(() => { jest.restoreAllMocks(); });

const boot = async () => ok(await api().get(`${P}/bootstrap`));

/** Six people are in Sales at Delhi HQ (one of them still onboarding, which counts: joiners count). */
const DELHI_SALES = 6;
/** Bela is the only one of them at Mumbai. */
const MUMBAI_SALES = 1;

const addLine = async (dep = IDS.DEP, loc = IDS.LOC_DEL): Promise<Row> =>
  ok(await api().post(`${P}/plan/lines`).send({ department_id: dep, location_id: loc }));
const lineIn = (plan: Row, dep = IDS.DEP, loc = IDS.LOC_DEL): Row =>
  plan.lines.find((l: Row) => l.department_id === dep && l.location_id === loc);

describe('bootstrap', () => {
  it('starts with an empty plan, the three starting scenarios and the default start month', async () => {
    const b = await boot();
    expect(b.plan).toEqual({ lines: [], avg_ctc: {} });
    expect(b.scenarios.map((s: Row) => [s.name, s.built_in])).toEqual(BUILT_IN_SCENARIOS.map((s) => [s.name, true]));
    expect(b.scenarios.map((s: Row) => s.hires_per_month)).toEqual(BUILT_IN_SCENARIOS.map((s) => s.hiresPerMonth));
    expect(b.open_start_month).toBe(MONTHS[0]);
    expect(b.log).toEqual([]);
    expect(b.today).toBe(todayIst());
  });

  it('seeds the starting scenarios once, however many times it is called', async () => {
    const first = (await boot()).scenarios.map((s: Row) => s.id);
    await boot();
    const again = (await boot()).scenarios;
    expect(again.map((s: Row) => s.id)).toEqual(first);
    expect(fake.tables.hrms_planning_scenarios).toHaveLength(BUILT_IN_SCENARIOS.length);
  });

  it('is closed to anyone but the master caller', async () => {
    user = { ...MASTER, email: 'someone@example.com', is_master_admin: false, role: 'super_admin' };
    refused(await api().get(`${P}/bootstrap`), 403, 'FORBIDDEN', 'HRMS is not available for your account');
  });
});

describe('plan lines', () => {
  it('starts a new line from the people who are there or joining, month by month', async () => {
    const plan = await addLine();
    const line = lineIn(plan);
    expect(Object.keys(line.months).sort()).toEqual([...MONTHS].sort());
    // Everyone in Sales at Delhi HQ joined before the planning year, so every month starts at the same figure.
    expect(new Set(Object.values(line.months))).toEqual(new Set([DELHI_SALES]));
  });

  it('counts a leaver out from the month after their last day', async () => {
    // Gus leaves at the end of the planning year's third month, so the figure drops from that month's end onwards.
    const leaving = MONTHS[2]!;
    const gus = fake.tables.hrms_employees!.find((e) => e.first_name === 'Gus')!;
    gus.last_working_date = `${leaving}-20`;
    gus.status = 'notice';

    const line = lineIn(await addLine());
    expect(line.months[MONTHS[1]!]).toBe(DELHI_SALES);
    expect(line.months[leaving]).toBe(DELHI_SALES - 1);   // gone before that month ended
    expect(line.months[FY_END]).toBe(DELHI_SALES - 1);
  });

  it('refuses a second line for the same department and location', async () => {
    await addLine();
    refused(
      await api().post(`${P}/plan/lines`).send({ department_id: IDS.DEP, location_id: IDS.LOC_DEL }),
      400, 'VALIDATION', 'The plan already has a line for this department and location.',
    );
  });

  it('keeps a second line for the same department in another location separate', async () => {
    await addLine();
    const plan = await addLine(IDS.DEP, IDS.LOC_MUM);
    expect(plan.lines).toHaveLength(2);
    // Mumbai holds one of the same department's people (Bela), so the two lines start from different figures.
    expect(lineIn(plan, IDS.DEP, IDS.LOC_MUM).months[FY_END]).toBe(MUMBAI_SALES);
    expect(lineIn(plan).months[FY_END]).toBe(DELHI_SALES);
  });

  it('takes the months a later line gets from the plan, not from the standard year', async () => {
    const first = lineIn(await addLine());
    // Narrow the first line to a single month, as an admin editing the grid would leave it.
    for (const row of [...fake.tables.hrms_planning_cells!]) {
      if (row.line_id === first.id && row.month !== FY_END) {
        fake.tables.hrms_planning_cells!.splice(fake.tables.hrms_planning_cells!.indexOf(row), 1);
      }
    }
    const second = lineIn(await addLine(IDS.DEP, IDS.LOC_MUM), IDS.DEP, IDS.LOC_MUM);
    expect(Object.keys(second.months)).toEqual([FY_END]);
  });

  it('rejects a body that is not two ids', async () => {
    refused(await api().post(`${P}/plan/lines`).send({ department_id: IDS.DEP }), 400, 'VALIDATION');
    refused(await api().post(`${P}/plan/lines`).send({ department_id: 'Sales', location_id: IDS.LOC_DEL }), 400, 'VALIDATION');
  });
});

describe('plan cells', () => {
  it('saves every edited cell in one call', async () => {
    const line = lineIn(await addLine());
    const plan = ok(await api().post(`${P}/plan/cells`).send({
      changes: [
        { line_id: line.id, month: MONTHS[0]!, value: 7 },
        { line_id: line.id, month: FY_END, value: 11 },
      ],
    }));
    const after = lineIn(plan);
    expect(after.months[MONTHS[0]!]).toBe(7);
    expect(after.months[FY_END]).toBe(11);
    expect(after.months[MONTHS[1]!]).toBe(DELHI_SALES);   // untouched
  });

  it('writes a cell for a month the line did not have yet', async () => {
    const line = lineIn(await addLine());
    const plan = ok(await api().post(`${P}/plan/cells`).send({ changes: [{ line_id: line.id, month: '2027-04', value: 9 }] }));
    expect(lineIn(plan).months['2027-04']).toBe(9);
  });

  it('checks a cell with the dashboard\'s words', async () => {
    const line = lineIn(await addLine());
    for (const value of [1.5, -1, 1000]) {
      refused(
        await api().post(`${P}/plan/cells`).send({ changes: [{ line_id: line.id, month: FY_END, value }] }),
        400, 'VALIDATION', 'Planned headcount is a whole number from 0 to 999.',
      );
    }
    expect(lineIn((await boot()).plan).months[FY_END]).toBe(DELHI_SALES);   // nothing was written
  });

  it('saves none of a batch when one cell is bad', async () => {
    const line = lineIn(await addLine());
    refused(
      await api().post(`${P}/plan/cells`).send({
        changes: [{ line_id: line.id, month: MONTHS[0]!, value: 4 }, { line_id: line.id, month: FY_END, value: 1001 }],
      }),
      400, 'VALIDATION', 'Planned headcount is a whole number from 0 to 999.',
    );
    const after = lineIn((await boot()).plan);
    expect(after.months[MONTHS[0]!]).toBe(DELHI_SALES);
    expect(after.months[FY_END]).toBe(DELHI_SALES);
  });

  it('saves none of a batch when one line id is not ours', async () => {
    const line = lineIn(await addLine());
    refused(
      await api().post(`${P}/plan/cells`).send({
        changes: [{ line_id: line.id, month: MONTHS[0]!, value: 4 }, { line_id: UNKNOWN, month: FY_END, value: 2 }],
      }),
      404, 'NOT_FOUND', 'That plan line no longer exists.',
    );
    expect(lineIn((await boot()).plan).months[MONTHS[0]!]).toBe(DELHI_SALES);
  });

  it('rejects an empty batch and a month that is not YYYY-MM', async () => {
    const line = lineIn(await addLine());
    refused(await api().post(`${P}/plan/cells`).send({ changes: [] }), 400, 'VALIDATION');
    refused(await api().post(`${P}/plan/cells`).send({ changes: [{ line_id: line.id, month: 'March', value: 1 }] }), 400, 'VALIDATION');
  });
});

describe('average CTC', () => {
  it('sets it per department and overwrites on the second call', async () => {
    expect(ok(await api().post(`${P}/plan/avg-ctc`).send({ department_id: IDS.DEP, value: 710_000 })).avg_ctc)
      .toEqual({ [IDS.DEP]: 710_000 });
    expect(ok(await api().post(`${P}/plan/avg-ctc`).send({ department_id: IDS.DEP, value: 800_000 })).avg_ctc)
      .toEqual({ [IDS.DEP]: 800_000 });
    expect(fake.tables.hrms_planning_avg_ctc).toHaveLength(1);
  });

  it('checks the range with the dashboard\'s words', async () => {
    for (const value of [99_999, 20_000_001]) {
      refused(
        await api().post(`${P}/plan/avg-ctc`).send({ department_id: IDS.DEP, value }),
        400, 'VALIDATION', 'Average CTC: between ₹1 lakh and ₹2 crore a year.',
      );
    }
    expect((await boot()).plan.avg_ctc).toEqual({});
  });
});

describe('the open-positions start month', () => {
  it('saves it and gives it back, and overwrites rather than adding a second row', async () => {
    expect(ok(await api().post(`${P}/plan/open-start`).send({ month: '2026-07' }))).toEqual({ open_start_month: '2026-07' });
    expect((await boot()).open_start_month).toBe('2026-07');
    ok(await api().post(`${P}/plan/open-start`).send({ month: '2026-09' }));
    expect((await boot()).open_start_month).toBe('2026-09');
    expect(fake.tables.hrms_planning_settings).toHaveLength(1);
  });

  it('rejects anything that is not a month', async () => {
    refused(await api().post(`${P}/plan/open-start`).send({ month: 'July' }), 400, 'VALIDATION');
    refused(await api().post(`${P}/plan/open-start`).send({}), 400, 'VALIDATION');
  });
});

describe('scenarios', () => {
  const SCN = { name: 'Two per month from July', hires_per_month: 2, attrition_pct: 12, avg_ctc: 820_000, note: 'If the Delhi beat lands.' };

  it('adds one the company wrote, after the starting three', async () => {
    const added = ok(await api().post(`${P}/scenarios`).send(SCN));
    expect(added).toMatchObject({ name: SCN.name, built_in: false, hires_per_month: 2, attrition_pct: 12, avg_ctc: 820_000, note: SCN.note });
    const all = (await boot()).scenarios;
    expect(all).toHaveLength(BUILT_IN_SCENARIOS.length + 1);
    expect(all[all.length - 1].id).toBe(added.id);   // sorted after the built-ins
  });

  it('edits a built-in one\'s numbers, keeping it built in', async () => {
    const base = (await boot()).scenarios[0];
    const edited = ok(await api().post(`${P}/scenarios`).send({
      id: base.id, name: base.name, hires_per_month: 3, attrition_pct: 9, avg_ctc: 900_000,
    }));
    expect(edited).toMatchObject({ id: base.id, built_in: true, hires_per_month: 3, avg_ctc: 900_000 });
  });

  it('checks a scenario with the dashboard\'s words, first problem only', async () => {
    const cases: Array<[Row, string]> = [
      [{ name: '  ' }, 'Give the scenario a name.'],
      [{ hires_per_month: 21 }, 'Hires per month: a number from 0 to 20.'],
      [{ attrition_pct: 101 }, 'Attrition: a percentage from 0 to 100.'],
      [{ avg_ctc: 50_000 }, 'Average CTC: between ₹1 lakh and ₹2 crore a year.'],
    ];
    for (const [over, message] of cases) {
      refused(await api().post(`${P}/scenarios`).send({ ...SCN, ...over }), 400, 'VALIDATION', message);
    }
  });

  it('deletes one the company added', async () => {
    const added = ok(await api().post(`${P}/scenarios`).send(SCN));
    expect(ok(await api().post(`${P}/scenarios/${added.id}/delete`))).toEqual({ id: added.id, deleted: true });
    expect((await boot()).scenarios).toHaveLength(BUILT_IN_SCENARIOS.length);
  });

  it('never deletes one of the starting three', async () => {
    const base = (await boot()).scenarios[0];
    refused(
      await api().post(`${P}/scenarios/${base.id}/delete`),
      400, 'VALIDATION', 'The three starting scenarios stay. Edit their numbers instead.',
    );
    expect((await boot()).scenarios).toHaveLength(BUILT_IN_SCENARIOS.length);
  });

  it('404s an unknown scenario, on edit and on delete', async () => {
    refused(await api().post(`${P}/scenarios`).send({ ...SCN, id: UNKNOWN }), 404, 'NOT_FOUND', 'That scenario no longer exists.');
    refused(await api().post(`${P}/scenarios/${UNKNOWN}/delete`), 404, 'NOT_FOUND', 'That scenario no longer exists.');
  });
});

describe('what recruitment reads (approvedFor)', () => {
  it('says there is no line when the plan has none for that pair', async () => {
    await boot();
    expect(await approvedFor(SCOPE, IDS.DEP, IDS.LOC_DEL)).toEqual({ hasLine: false, approved: 0 });
  });

  it('gives the year-end figure once a line exists', async () => {
    const line = lineIn(await addLine());
    expect(await approvedFor(SCOPE, IDS.DEP, IDS.LOC_DEL)).toEqual({ hasLine: true, approved: DELHI_SALES });
    ok(await api().post(`${P}/plan/cells`).send({ changes: [{ line_id: line.id, month: FY_END, value: 9 }] }));
    expect(await approvedFor(SCOPE, IDS.DEP, IDS.LOC_DEL)).toEqual({ hasLine: true, approved: 9 });
  });

  it('reads the year end, not whatever a middle month says', async () => {
    const line = lineIn(await addLine());
    ok(await api().post(`${P}/plan/cells`).send({
      changes: [{ line_id: line.id, month: MONTHS[0]!, value: 20 }, { line_id: line.id, month: FY_END, value: 8 }],
    }));
    expect(await approvedFor(SCOPE, IDS.DEP, IDS.LOC_DEL)).toEqual({ hasLine: true, approved: 8 });
  });

  it('distinguishes a line that approves none from no line at all', async () => {
    // A line set to zero approves none; a pair with no line at all is a different answer, and the dashboard says so in
    // different words ("The plan has no line for ..." rather than "The plan approves 0 for ...").
    const line = lineIn(await addLine());
    ok(await api().post(`${P}/plan/cells`).send({ changes: [{ line_id: line.id, month: FY_END, value: 0 }] }));
    expect(await approvedFor(SCOPE, IDS.DEP, IDS.LOC_DEL)).toEqual({ hasLine: true, approved: 0 });
    expect(await approvedFor(SCOPE, IDS.DEP, IDS.LOC_MUM)).toEqual({ hasLine: false, approved: 0 });
  });

  it('says there is no line when either side is missing', async () => {
    await addLine();
    expect(await approvedFor(SCOPE, null, IDS.LOC_DEL)).toEqual({ hasLine: false, approved: 0 });
    expect(await approvedFor(SCOPE, IDS.DEP, null)).toEqual({ hasLine: false, approved: 0 });
  });

  it('never reads another org\'s plan line', async () => {
    await addLine();
    expect(await approvedFor({ ...SCOPE, org_id: OTHER_ORG }, IDS.DEP, IDS.LOC_DEL)).toEqual({ hasLine: false, approved: 0 });
  });
});

describe('tenant scoping', () => {
  it('ignores another org\'s rows entirely', async () => {
    fake.tables.hrms_planning_lines = [{
      id: 'cc000000-0000-4000-8000-000000000001', org_id: OTHER_ORG, client_id: null,
      department_id: IDS.DEP, location_id: IDS.LOC_DEL, created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    }];
    fake.tables.hrms_planning_scenarios = [{
      id: 'cc000000-0000-4000-8000-000000000002', org_id: OTHER_ORG, client_id: null, key: null, name: 'Theirs',
      built_in: false, hires_per_month: 1, attrition_pct: 1, avg_ctc: 500_000, note: '', sort: 0,
      created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    }];
    const b = await boot();
    expect(b.plan.lines).toEqual([]);
    expect(b.scenarios.map((s: Row) => s.name)).toEqual(BUILT_IN_SCENARIOS.map((s) => s.name));

    refused(
      await api().post(`${P}/scenarios/cc000000-0000-4000-8000-000000000002/delete`),
      404, 'NOT_FOUND', 'That scenario no longer exists.',
    );
    // Their line is not addressable either: adding ours succeeds instead of colliding with theirs.
    expect(lineIn(await addLine())).toBeTruthy();
  });

  it('writes every row in the caller\'s own org with no client id', async () => {
    user = { ...MASTER, client_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' };
    const line = lineIn(await addLine());
    ok(await api().post(`${P}/plan/cells`).send({ changes: [{ line_id: line.id, month: FY_END, value: 8 }] }));
    ok(await api().post(`${P}/plan/avg-ctc`).send({ department_id: IDS.DEP, value: 710_000 }));
    ok(await api().post(`${P}/plan/open-start`).send({ month: '2026-08' }));
    ok(await api().post(`${P}/scenarios`).send({ name: 'Ours', hires_per_month: 1, attrition_pct: 5, avg_ctc: 600_000 }));

    for (const table of [
      'hrms_planning_lines', 'hrms_planning_cells', 'hrms_planning_avg_ctc', 'hrms_planning_settings',
      'hrms_planning_scenarios', 'hrms_planning_log',
    ]) {
      const rows = fake.tables[table] ?? [];
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) expect({ table, org: r.org_id, client: r.client_id }).toEqual({ table, org: MASTER.org_id, client: null });
    }
  });
});

describe('the activity log', () => {
  it('records each change, newest first, naming who did it', async () => {
    const line = lineIn(await addLine());
    ok(await api().post(`${P}/plan/cells`).send({ changes: [{ line_id: line.id, month: FY_END, value: 8 }] }));
    ok(await api().post(`${P}/plan/avg-ctc`).send({ department_id: IDS.DEP, value: 710_000 }));
    ok(await api().post(`${P}/plan/open-start`).send({ month: '2026-08' }));
    const scn = ok(await api().post(`${P}/scenarios`).send({ name: 'Ours', hires_per_month: 1, attrition_pct: 5, avg_ctc: 600_000 }));
    ok(await api().post(`${P}/scenarios/${scn.id}/delete`));

    const entries = (await boot()).log;
    expect(entries.map((e: Row) => e.action)).toEqual([
      'Scenario deleted', 'Scenario added', 'Open-positions start month set', 'Average CTC set', 'Plan updated', 'Plan line added',
    ]);
    expect(entries.every((e: Row) => e.by === MASTER.name)).toBe(true);
    expect(entries.find((e: Row) => e.action === 'Plan line added').detail).toBe('Sales at Delhi HQ');
    expect(entries.find((e: Row) => e.action === 'Plan updated').detail).toBe('1 cell');
    expect(entries.find((e: Row) => e.action === 'Average CTC set').detail).toBe('Sales: 710000');
  });

  it('does not fail a change because the log line could not be written', async () => {
    fake.fails.push({ table: 'hrms_planning_log', op: 'insert', error: { message: 'log is down' }, times: 1 });
    expect(lineIn(await addLine())).toBeTruthy();
  });
});
