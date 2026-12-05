/**
 * HRMS phase 22 (Fieldpay), driven over HTTP through the real router and services against the in-memory PostgREST
 * double (tests/helpers/hrmsFakeDb.ts).
 *
 * This decides what a field rep is paid on top of salary, so the rules pinned here are:
 *
 *   - VERSIONS ARE HISTORY. A version already in effect is not edited; a rate change is a new version dated from when
 *     it starts, and a past month keeps resolving to the version in force then. The override is deliberate and says so.
 *   - EVERY DEAL EARNS THE MONTH'S AVERAGE RATE, so the order deals closed in cannot decide who got the better rate.
 *   - A CLAWBACK NEEDS AN ACKNOWLEDGEMENT OF THE VERSION IN FORCE. No acknowledgement, or one for an older version,
 *     means no contractual basis — refused, with the reason.
 *   - WHAT THE SERVER DOES NOT KNOW IS HELD, NOT GUESSED. With no per-deal collection figure, a plan with a
 *     collection threshold holds the line and says why; a plan that pays on booking (0%) is unaffected.
 *   - BANDS MUST TILE. A gap or an overlap is refused, because either makes a payable figure arguable.
 *   - NOTHING IS PUSHED INTO PAYROLL.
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
import { MASTER, OTHER_ORG, seedCompany, seedEmployee, uid } from './helpers/hrmsPayrollScenario';
import { computeIncentive, firstBandProblem } from '../src/services/hrms/fieldpay/engine';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fake = (require('../src/lib/supabase') as { __db: HrmsFakeDb }).__db;

let user: any = MASTER;
const app = express();
app.use(express.json({ limit: '5mb' }));
app.use((req: any, _res, next) => { req.user = user; next(); });
app.use('/hrms', hrmsRouter);
const api = () => request(app);
const P = '/hrms/fieldpay';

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

const MONTH = '2026-10';
const LOGIN = uid(61, 'c');
const stamp = { created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z' };
const BANDS = [{ from: 0, to: 100, rate: 0.02 }, { from: 100, to: null, rate: 0.05 }];

function seedLogin() {
  (fake.tables.users ??= []).push({
    id: LOGIN, org_id: MASTER.org_id, client_id: null, name: 'Rep One', email: 'rep@acme.test', mobile: null,
    employee_id: null, role: 'field_executive', is_active: true, joined_date: null, deleted_at: null, ...stamp,
  });
}
function seedTarget(value: number, month = MONTH) {
  (fake.tables.crm_targets ??= []).push({
    id: uid(400 + (fake.tables.crm_targets ?? []).length, 'f'), org_id: MASTER.org_id, user_id: LOGIN,
    metric: 'revenue', period: month, target_value: value, ...stamp,
  });
}
function seedDeal(over: Row = {}) {
  (fake.tables.crm_deals ??= []).push({
    id: over.id ?? uid(500 + (fake.tables.crm_deals ?? []).length, 'f'),
    org_id: MASTER.org_id, client_id: null, owner_id: LOGIN, title: over.title ?? 'A customer',
    status: 'won', value: 100000, actual_close_date: `${MONTH}-10`, close_date: null,
    deleted_at: null, ...stamp, ...over,
  });
}

let rep: Row;
beforeAll(() => { process.env.HRMS_DATA_KEY = 'api-test-hrms-data-key-0123456789abcdef'; });
beforeEach(() => {
  fake.reset(); user = MASTER; seedCompany(fake); seedLogin();
  rep = seedEmployee(fake, { code: 'EMP-6001', first_name: 'Rep', last_name: 'One', email: 'rep@acme.test', join_date: '2024-04-01' });
  rep.user_id = LOGIN;
  for (const level of ['error', 'warn'] as const) jest.spyOn(logger, level).mockImplementation((() => undefined) as never);
});
afterEach(() => { jest.restoreAllMocks(); });

const savePlan = (over: Row = {}) => api().post(`${P}/plans`).send({
  name: 'Field incentive', bands: BANDS, min_collection_pct: 0, clawback_window_days: 90,
  effective_from: '2026-01-01', ...over,
});
const figureFor = async (month = MONTH) => ok(await api().get(`${P}/employees/${rep.id}?month=${month}`));

describe('plan versions', () => {
  it('creates a version and says which one is in force', async () => {
    const r = ok(await savePlan());
    expect(r).toMatchObject({ created: true });
    expect(r.plan).toMatchObject({ name: 'Field incentive', effectiveFrom: '2026-01-01', minCollectionPct: 0, in_effect: true });
    const list = ok(await api().get(`${P}/plans`));
    expect(list.in_force).toMatchObject({ id: r.plan.id });
    expect(list.versioning).toContain('a version that is already in effect is not edited');
  });

  it('refuses to edit a version that is already in effect, and names the fix', async () => {
    ok(await savePlan());
    refused(await savePlan({ bands: [{ from: 0, to: null, rate: 0.9 }] }), 400, 'VALIDATION',
      /is already in effect, and editing it would re-price months reps have already been shown\. Date a new version/);
    // The stored rates are untouched.
    expect((fake.tables.hrms_fieldpay_plans ?? [])[0]!.bands).toEqual(BANDS);
  });

  it('a rate change is a new version, and a past month keeps the old rates', async () => {
    ok(await savePlan({ effective_from: '2026-01-01' }));
    const v2 = ok(await savePlan({ effective_from: '2026-11-01', bands: [{ from: 0, to: null, rate: 0.10 }] }));
    expect(v2.created).toBe(true);
    expect(fake.tables.hrms_fieldpay_plans ?? []).toHaveLength(2);

    seedTarget(1000000);
    seedDeal({ value: 500000 });
    // October resolves to the January version (2%), not the November one.
    const oct = await figureFor('2026-10');
    expect(oct.planEffectiveFrom).toBe('2026-01-01');
    expect(oct.gross).toBe(10000);                     // 500,000 at 2%
  });

  it('a future version can be staged without touching today', async () => {
    ok(await savePlan({ effective_from: '2026-01-01' }));
    ok(await savePlan({ effective_from: '2099-01-01', bands: [{ from: 0, to: null, rate: 0.5 }] }));
    seedTarget(1000000); seedDeal({ value: 500000 });
    expect((await figureFor()).planEffectiveFrom).toBe('2026-01-01');
  });

  it('refuses bands with a gap or an overlap, because either makes the figure arguable', async () => {
    refused(await savePlan({ bands: [{ from: 0, to: 80, rate: 0.02 }, { from: 100, to: null, rate: 0.05 }] }),
      400, 'VALIDATION', 'There is a gap between 80% and 100% that no band covers.');
    refused(await savePlan({ bands: [{ from: 0, to: 120, rate: 0.02 }, { from: 100, to: null, rate: 0.05 }] }),
      400, 'VALIDATION', 'The 0%–120% and 100%–∞% bands overlap.');
    refused(await savePlan({ bands: [] }), 400, 'VALIDATION', 'Add at least one band.');
    refused(await savePlan({ bands: [{ from: 0, to: null, rate: 0.02 }, { from: 100, to: null, rate: 0.05 }] }),
      400, 'VALIDATION', 'Only the last band can be open-ended.');
    expect(fake.tables.hrms_fieldpay_plans ?? []).toHaveLength(0);
  });

  it('refuses a future version to be retired only when it is in effect', async () => {
    const future = ok(await savePlan({ effective_from: '2099-06-01' }));
    expect(ok(await api().delete(`${P}/plans/${future.plan.id}`))).toMatchObject({ retired: true });
    const live = ok(await savePlan({ effective_from: '2026-02-01' }));
    refused(await api().delete(`${P}/plans/${live.plan.id}`), 400, 'VALIDATION',
      /already in effect, so the months it priced are history\. Add a new version from today instead/);
  });
});

describe('the figure', () => {
  it('applies the bands marginally and pays every deal the month\'s average rate', async () => {
    ok(await savePlan());
    seedTarget(1000000);
    seedDeal({ id: uid(501, 'f'), title: 'First', value: 800000, actual_close_date: `${MONTH}-05` });
    seedDeal({ id: uid(502, 'f'), title: 'Second', value: 400000, actual_close_date: `${MONTH}-25` });

    const r = await figureFor();
    expect(r.achieved).toBe(1200000);
    expect(Math.round(r.attainmentPct)).toBe(120);
    // 1,000,000 in the 0-100% band at 2% = 20,000; 200,000 in the 100%+ band at 5% = 10,000.
    expect(r.bandRows[0]).toMatchObject({ revenueInBand: 1000000, amount: 20000 });
    expect(r.bandRows[1]).toMatchObject({ revenueInBand: 200000, amount: 10000 });
    expect(r.gross).toBe(30000);

    // Both deals earn the SAME rate, so closing order did not decide who got the better band.
    const rates = (r.lines as Row[]).map((l) => Number(l.rate));
    expect(new Set(rates).size).toBe(1);
    expect((r.lines as Row[]).map((l) => Number(l.amount))).toEqual([20000, 10000]);   // pro rata on value
    expect(String(r.explanation[0])).toContain('120% attainment');
  });

  it('pays nothing and says why when no plan covers the month', async () => {
    seedTarget(1000000); seedDeal();
    const r = await figureFor();
    expect(r).toMatchObject({ gross: 0, net: 0, planId: null });
    expect(r.explanation[0]).toBe('No incentive plan was in force for this month, so nothing is payable.');
    expect(String(r.blockers[0])).toContain('No fieldpay plan version covers this month');
  });

  it('says plainly when there is no target to measure against', async () => {
    ok(await savePlan());
    seedDeal();
    const r = await figureFor();
    expect(r.gross).toBe(0);
    expect(String(r.blockers.join(' '))).toContain('No revenue target is set for this person this month');
  });

  it('holds a deal when the plan needs collection and the server does not know it', async () => {
    ok(await savePlan({ min_collection_pct: 80 }));
    seedTarget(1000000); seedDeal({ value: 500000 });
    const r = await figureFor();
    const line = (r.lines as Row[])[0]!;
    expect(line.status).toBe('held_collection_unknown');
    expect(String(line.why)).toContain('collection against this deal is not recorded in the system yet');
    // Held, not paid and not dropped: the safe direction, and the blocker says what to do.
    expect(r.gross).toBe(0);
    expect(r.heldTotal).toBeGreaterThan(0);
    expect(String(r.blockers.join(' '))).toContain("set the plan's minimum collection to 0 if it pays on booking");
  });

  it('a plan that pays on booking never consults collection', async () => {
    ok(await savePlan({ min_collection_pct: 0 }));
    seedTarget(1000000); seedDeal({ value: 500000 });
    const r = await figureFor();
    expect((r.lines as Row[])[0]!.status).toBe('paid_now');
    expect(String((r.lines as Row[])[0]!.why)).toContain('pays on booking, so collection is not checked');
    expect(r.gross).toBe(10000);
    expect(r.blockers).toEqual([]);
  });

  it('leaves out an open deal and a deal cancelled before the month ended', async () => {
    ok(await savePlan());
    seedTarget(1000000);
    seedDeal({ id: uid(503, 'f'), value: 300000, status: 'open' });
    seedDeal({ id: uid(504, 'f'), value: 300000, status: 'cancelled', actual_close_date: `${MONTH}-02`, updated_at: `${MONTH}-20T00:00:00.000Z` });
    seedDeal({ id: uid(505, 'f'), value: 400000, status: 'won' });
    const r = await figureFor();
    expect(r.achieved).toBe(400000);
    expect(r.lines).toHaveLength(1);
  });

  it('says when the person has no login, because their deals cannot be found', async () => {
    const unlinked = seedEmployee(fake, { code: 'EMP-6002', first_name: 'Nolink', email: 'nl@acme.test', join_date: '2024-04-01' });
    ok(await savePlan());
    const r = ok(await api().get(`${P}/employees/${unlinked.id}?month=${MONTH}`));
    expect(String(r.blockers.join(' '))).toContain('no app login linked');
  });

  it('refuses a malformed month and an unknown person', async () => {
    refused(await api().get(`${P}/employees/${rep.id}?month=2026-13`), 400, 'VALIDATION', 'Use a month like 2026-11.');
    refused(await api().get(`${P}/employees/99999999-9999-4999-8999-999999999999?month=${MONTH}`), 404, 'NOT_FOUND', 'This person was not found.');
  });
});

describe('clawbacks need a contractual basis', () => {
  const setupClawback = async (plan: Row = {}) => {
    ok(await savePlan(plan));
    seedTarget(1000000, '2026-09');
    seedTarget(1000000, MONTH);
    // Closed and paid in September, cancelled in October.
    seedDeal({ id: uid(510, 'f'), title: 'Gone Away', value: 500000, status: 'cancelled', actual_close_date: '2026-09-10', updated_at: `${MONTH}-05T00:00:00.000Z` });
  };

  it('refuses a clawback with no acknowledgement on file, and says why', async () => {
    await setupClawback();
    const r = await figureFor();
    const c = (r.clawbacks as Row[])[0]!;
    expect(c.allowed).toBe(false);
    expect(String(c.why)).toBe('No signed acknowledgement of the incentive plan is on file, so there is no contractual basis to recover it.');
    expect(r.clawbackTotal).toBe(0);
  });

  it('allows it once the version in force is acknowledged', async () => {
    await setupClawback();
    const planId = String((fake.tables.hrms_fieldpay_plans ?? [])[0]!.id);
    const a = ok(await api().post(`${P}/acknowledge`).send({
      employee_id: String(rep.id), plan_id: planId, text: 'I have read and accept the field incentive plan.',
    }));
    expect(a).toMatchObject({ acknowledged: true, plan_effective_from: '2026-01-01' });

    const r = await figureFor();
    const c = (r.clawbacks as Row[])[0]!;
    expect(c.allowed).toBe(true);
    expect(String(c.why)).toContain('inside the 90-day window, and the plan is acknowledged');
    expect(r.clawbackTotal).toBeGreaterThan(0);
    expect(r.net).toBe(r.gross - r.clawbackTotal);
  });

  it('an acknowledgement of an OLDER version does not authorise a clawback under the new one', async () => {
    ok(await savePlan({ effective_from: '2026-01-01' }));
    const oldPlanId = String((fake.tables.hrms_fieldpay_plans ?? [])[0]!.id);
    ok(await api().post(`${P}/acknowledge`).send({ employee_id: String(rep.id), plan_id: oldPlanId, text: 'Accepted the old plan.' }));
    // A new version takes effect before the month being computed.
    ok(await savePlan({ effective_from: '2026-09-01', bands: [{ from: 0, to: null, rate: 0.03 }] }));
    seedTarget(1000000, '2026-09'); seedTarget(1000000, MONTH);
    seedDeal({ id: uid(511, 'f'), title: 'Gone Away', value: 500000, status: 'cancelled', actual_close_date: '2026-09-10', updated_at: `${MONTH}-05T00:00:00.000Z` });

    const r = await figureFor();
    const c = (r.clawbacks as Row[])[0]!;
    expect(c.allowed).toBe(false);
    expect(String(c.why)).toContain('The acknowledgement on file is for the plan version dated 2026-01-01, not the one in force (2026-09-01)');
  });

  it('refuses a clawback outside the window, and one where nothing was paid', async () => {
    await setupClawback({ clawback_window_days: 5 });
    const planId = String((fake.tables.hrms_fieldpay_plans ?? [])[0]!.id);
    ok(await api().post(`${P}/acknowledge`).send({ employee_id: String(rep.id), plan_id: planId, text: 'Accepted.' }));
    const r = await figureFor();
    expect(String((r.clawbacks as Row[])[0]!.why)).toContain("the plan's clawback window is 5 days");
    expect(r.clawbackTotal).toBe(0);
  });

  it('acknowledging twice is idempotent', async () => {
    ok(await savePlan());
    const planId = String((fake.tables.hrms_fieldpay_plans ?? [])[0]!.id);
    ok(await api().post(`${P}/acknowledge`).send({ employee_id: String(rep.id), plan_id: planId, text: 'Accepted.' }));
    const again = ok(await api().post(`${P}/acknowledge`).send({ employee_id: String(rep.id), plan_id: planId, text: 'Accepted.' }));
    expect(again).toMatchObject({ acknowledged: true, already: true });
    expect(fake.tables.hrms_fieldpay_acks ?? []).toHaveLength(1);
  });

  it('needs the wording that was agreed to', async () => {
    ok(await savePlan());
    const planId = String((fake.tables.hrms_fieldpay_plans ?? [])[0]!.id);
    refused(await api().post(`${P}/acknowledge`).send({ employee_id: String(rep.id), plan_id: planId, text: '  ' }),
      400, 'VALIDATION', 'Store the wording the person agreed to.');
  });
});

describe('the month, the engine on its own, and the gate', () => {
  it('lists everyone linked, totals what is payable, and pushes nothing into payroll', async () => {
    ok(await savePlan());
    seedTarget(1000000); seedDeal({ value: 500000 });
    const r = ok(await api().get(`${P}/month?month=${MONTH}`));
    expect(r).toMatchObject({ month: MONTH, people: 1, payable: 10000 });
    expect(r.note).toContain('Nothing here is pushed into payroll automatically');
    // No adjustment was created anywhere.
    expect(fake.tables.hrms_adjustments ?? []).toHaveLength(0);
  });

  it('the band validator catches each bad shape on its own', () => {
    expect(firstBandProblem([])).toBe('Add at least one band.');
    expect(firstBandProblem([{ from: 0, to: 50, rate: 2 }])).toBe('A rate is between 0 and 1 (0.05 is 5%).');
    expect(firstBandProblem([{ from: 50, to: 20, rate: 0.1 }])).toBe('A band must end above where it starts.');
    expect(firstBandProblem(BANDS)).toBeNull();
  });

  it('the engine holds nothing back when there is no plan', () => {
    const r = computeIncentive({ employeeId: 'e1', month: MONTH, plan: null, target: 100, deals: [], planAcknowledged: true });
    expect(r).toMatchObject({ gross: 0, net: 0, planId: null });
    expect(r.blockers).toHaveLength(1);
  });

  it('another org\'s plan is not visible or usable', async () => {
    const foreign = uid(600, 'f');
    (fake.tables.hrms_fieldpay_plans ??= []).push({
      id: foreign, org_id: OTHER_ORG, client_id: null, name: 'Theirs', bands: BANDS, min_collection_pct: 0,
      clawback_window_days: 90, note: '', effective_from: '2026-01-01', is_active: true,
      created_by: null, updated_by: null, ...stamp,
    });
    expect(ok(await api().get(`${P}/plans`)).plans).toEqual([]);
    refused(await api().delete(`${P}/plans/${foreign}`), 404, 'NOT_FOUND', 'That plan version was not found.');
    refused(await api().post(`${P}/acknowledge`).send({ employee_id: String(rep.id), plan_id: foreign, text: 'x' }), 404, 'NOT_FOUND');
  });

  it('is closed to anyone but the master admin, as themselves', async () => {
    user = { ...MASTER, impersonated_by: 'someone' };
    refused(await api().get(`${P}/plans`), 403, 'FORBIDDEN', 'HRMS is not available while viewing as another user');
    user = { ...MASTER, role: 'admin', email: 'someone@example.com' };
    refused(await savePlan(), 403, 'FORBIDDEN', 'HRMS is not available for your account');
    user = MASTER;
    ok(await api().get(`${P}/plans`));
  });
});
