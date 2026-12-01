/**
 * HRMS phase 16 (Contract labour on the server), driven over HTTP through the real router and services against the
 * in-memory PostgREST double (tests/helpers/hrmsFakeDb.ts).
 *
 * The rules this exists to pin are the ones a company would be hurt by if they broke:
 *   - THE ADVISORY IS THE SERVER'S. Clearing an invoice when the checks did not advise it costs a written reason, and
 *     the advisory stored on the record is the one the server computed — a caller cannot declare it away;
 *   - a worker's minimum wage is tested against the days actually worked, pro-rated, from the same MIN_WAGES the
 *     payroll engine uses;
 *   - an assigned EMPLOYEE's days and wage come from the core attendance and payslip rows, never from this module;
 *   - a proof that is re-submitted loses its verification, because the new document has not been checked by anybody;
 *   - a contractor with decisions on record cannot be deleted, so a compliance history cannot be tidied away.
 * Plus the ordinary shape of the slice: the blank start, licence coverage, headcount against attendance, tenant
 * scoping and the activity log.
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
import { PROOF_KINDS, PROOF_SPECS, todayIst, WORKING_DAYS } from '../src/services/hrms/contract/engine';
import { MIN_WAGES } from '../src/services/hrms/payroll/engine/rules';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fake = (require('../src/lib/supabase') as { __db: HrmsFakeDb }).__db;

let user: any = MASTER;
const app = express();
app.use(express.json({ limit: '5mb' }));
app.use((req: any, _res, next) => { req.user = user; next(); });
app.use('/hrms', hrmsRouter);
const api = () => request(app);
const P = '/hrms/contract';
const UNKNOWN = '99999999-9999-4999-8999-999999999999';
const TODAY = todayIst();
const MONTH = '2026-10';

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

let people: Record<string, Row>;
beforeAll(() => { process.env.HRMS_DATA_KEY = 'api-test-hrms-data-key-0123456789abcdef'; });
beforeEach(() => {
  fake.reset(); user = MASTER; seedCompany(fake); people = seedPeople(fake);
  for (const level of ['error', 'warn'] as const) jest.spyOn(logger, level).mockImplementation((() => undefined) as never);
});
afterEach(() => { jest.restoreAllMocks(); });

const boot = async () => ok(await api().get(`${P}/bootstrap`));

/** Delhi's indicative minimums, which the server reads from the payroll engine's own reference table. */
const DELHI_UNSKILLED = MIN_WAGES.find((m) => m.state === 'Delhi' && m.skill === 'unskilled')!.monthly;

/** A licence that covers the whole of MONTH and is valid today. */
const CONTRACTOR = {
  name: 'Sharma Manpower Services',
  licence_no: 'CLRA/DL/2026/0042',
  licence_from: '2026-04-01',
  licence_to: '2027-03-31',
  site: 'Delhi HQ gate 2',
  location_id: IDS.LOC_DEL,
  state: 'Delhi',
  pf_code: 'DL/12345',
  esi_code: '11000123450000001',
  monthly_invoice: 450_000,
  contact: '9876500099',
};
const makeContractor = async (over: Row = {}): Promise<Row> => ok(await api().post(`${P}/contractors`).send({ ...CONTRACTOR, ...over }));

const makeWorker = async (contractorId: string, over: Row = {}): Promise<Row> =>
  ok(await api().post(`${P}/workers`).send({ contractor_id: contractorId, name: 'Ramesh Kumar', skill: 'unskilled', ...over }));

const setMonth = async (workerId: string, days: number, wagePaid: number, month = MONTH): Promise<Row> =>
  ok(await api().post(`${P}/workers/${workerId}/months`).send({ month, days, wage_paid: wagePaid }));

const submitProof = async (contractorId: string, kind: string, month = MONTH, fileName = `${kind}-oct.pdf`): Promise<Row> =>
  ok(await api().post(`${P}/proofs`).send({ contractor_id: contractorId, month, kind, file_name: fileName }));

/** Every one of the six proofs received, which is what the advice needs before it can say "clear". */
async function allProofs(contractorId: string, month = MONTH): Promise<void> {
  for (const kind of PROOF_KINDS) await submitProof(contractorId, kind, month);
}

const assess = async (contractorId: string, month = MONTH): Promise<Row> =>
  ok(await api().get(`${P}/assessment?contractor_id=${contractorId}&month=${month}`));

describe('bootstrap', () => {
  it('starts completely empty: nothing about real contractors is invented', async () => {
    const b = await boot();
    expect(b).toMatchObject({ contractors: [], workers: [], assignments: [], invoices: [], proofs: [], decisions: [], log: [] });
    expect(b.today).toBe(TODAY);
  });

  it('is closed to anyone but the master caller', async () => {
    user = { ...MASTER, email: 'someone@example.com', is_master_admin: false, role: 'super_admin' };
    refused(await api().get(`${P}/bootstrap`), 403, 'FORBIDDEN', 'HRMS is not available for your account');
  });
});

describe('contractors', () => {
  it('saves one and reads it back', async () => {
    const c = await makeContractor();
    expect(c).toMatchObject({ name: CONTRACTOR.name, licence_no: CONTRACTOR.licence_no, state: 'Delhi', monthly_invoice: 450_000 });
    expect((await boot()).contractors).toHaveLength(1);
  });

  it('checks the row with plain sentences', async () => {
    refused(await api().post(`${P}/contractors`).send({ ...CONTRACTOR, name: '  ' }), 400, 'VALIDATION', 'Give the contractor a name.');
    refused(
      await api().post(`${P}/contractors`).send({ ...CONTRACTOR, licence_from: '2026-06-01', licence_to: '2026-05-01' }),
      400, 'VALIDATION', 'The licence end date cannot be before the start date.',
    );
    refused(
      await api().post(`${P}/contractors`).send({ ...CONTRACTOR, monthly_invoice: -1 }),
      400, 'VALIDATION', 'The usual monthly invoice is an amount in rupees, 0 or more.',
    );
  });

  it('edits one', async () => {
    const c = await makeContractor();
    const edited = ok(await api().post(`${P}/contractors`).send({ ...CONTRACTOR, id: c.id, pf_code: 'DL/99999' }));
    expect(edited).toMatchObject({ id: c.id, pf_code: 'DL/99999' });
    expect((await boot()).contractors).toHaveLength(1);
  });

  it('deletes one that has no decisions, and refuses one that has', async () => {
    const c = await makeContractor();
    const other = await makeContractor({ name: 'Verma Labour Supply' });
    await allProofs(other.id);
    ok(await api().post(`${P}/decisions`).send({ contractor_id: other.id, month: MONTH, decision: 'hold', reason: 'Waiting on the renewed licence copy.' }));

    expect(ok(await api().post(`${P}/contractors/${c.id}/delete`))).toEqual({ id: c.id, deleted: true });
    refused(
      await api().post(`${P}/contractors/${other.id}/delete`),
      400, 'VALIDATION', 'This contractor has invoice decisions on record, so it cannot be deleted. The history has to stay.',
    );
    expect((await boot()).contractors.map((x: Row) => x.id)).toEqual([other.id]);
  });

  it('404s an unknown contractor', async () => {
    refused(await api().post(`${P}/contractors/${UNKNOWN}/delete`), 404, 'NOT_FOUND', 'That contractor no longer exists.');
  });
});

describe('workers and their months', () => {
  it('adds a worker and keeps days and wages per month', async () => {
    const c = await makeContractor();
    const w = await makeWorker(c.id);
    expect(w).toMatchObject({ contractor_id: c.id, name: 'Ramesh Kumar', skill: 'unskilled', days: {}, wage_paid: {} });

    const saved = await setMonth(w.id, 24, 17_000);
    expect(saved.days).toEqual({ [MONTH]: 24 });
    expect(saved.wage_paid).toEqual({ [MONTH]: 17_000 });

    // A second save for the same month replaces it rather than adding a row.
    const again = await setMonth(w.id, 26, 18_500);
    expect(again.days).toEqual({ [MONTH]: 26 });
    expect(fake.tables.hrms_contract_worker_months).toHaveLength(1);
  });

  it('keeps each month separate', async () => {
    const c = await makeContractor();
    const w = await makeWorker(c.id);
    await setMonth(w.id, 20, 14_000, '2026-09');
    const saved = await setMonth(w.id, 26, 18_500, MONTH);
    expect(saved.days).toEqual({ '2026-09': 20, [MONTH]: 26 });
  });

  it('checks days and the wage with plain sentences', async () => {
    const c = await makeContractor();
    const w = await makeWorker(c.id);
    refused(await api().post(`${P}/workers/${w.id}/months`).send({ month: MONTH, days: 32, wage_paid: 100 }), 400, 'VALIDATION', 'Days present is a whole number from 0 to 31.');
    refused(await api().post(`${P}/workers/${w.id}/months`).send({ month: MONTH, days: 2.5, wage_paid: 100 }), 400, 'VALIDATION', 'Days present is a whole number from 0 to 31.');
    refused(await api().post(`${P}/workers/${w.id}/months`).send({ month: MONTH, days: 20, wage_paid: -5 }), 400, 'VALIDATION', 'The wage paid is an amount in rupees, 0 or more.');
  });

  it('removes a worker and the months with them', async () => {
    const c = await makeContractor();
    const w = await makeWorker(c.id);
    await setMonth(w.id, 26, 18_500);
    expect(ok(await api().post(`${P}/workers/${w.id}/delete`))).toEqual({ id: w.id, deleted: true });
    expect((await boot()).workers).toEqual([]);
  });

  it('404s an unknown worker', async () => {
    refused(await api().post(`${P}/workers/${UNKNOWN}/delete`), 404, 'NOT_FOUND', 'That worker is no longer on the list.');
  });
});

describe('core employees assigned to a contractor', () => {
  it('assigns only an employee on a contract employment type', async () => {
    const c = await makeContractor();
    refused(
      await api().post(`${P}/assignments`).send({ employee_id: people.aarav!.id, contractor_id: c.id, skill: 'skilled' }),
      400, 'VALIDATION', 'Only an employee on a contract employment type can be assigned to a contractor.',
    );

    // Chitra is the daily-wage person in the seeded company; make her a contract employee for this test.
    const chitra = fake.tables.hrms_employees!.find((e) => e.first_name === 'Chitra')!;
    chitra.employment_type = 'contract';
    const a = ok(await api().post(`${P}/assignments`).send({ employee_id: chitra.id, contractor_id: c.id, skill: 'semi_skilled' }));
    expect(a).toMatchObject({ employee_id: chitra.id, contractor_id: c.id, skill: 'semi_skilled' });
  });

  it('keeps one assignment per person, and moves them rather than duplicating', async () => {
    const first = await makeContractor();
    const second = await makeContractor({ name: 'Verma Labour Supply' });
    const chitra = fake.tables.hrms_employees!.find((e) => e.first_name === 'Chitra')!;
    chitra.employment_type = 'contract';

    ok(await api().post(`${P}/assignments`).send({ employee_id: chitra.id, contractor_id: first.id, skill: 'unskilled' }));
    const moved = ok(await api().post(`${P}/assignments`).send({ employee_id: chitra.id, contractor_id: second.id, skill: 'skilled' }));
    expect(moved).toMatchObject({ contractor_id: second.id, skill: 'skilled' });
    expect(fake.tables.hrms_contract_assignments).toHaveLength(1);
  });

  it('404s an unknown employee and an unknown assignment', async () => {
    const c = await makeContractor();
    refused(await api().post(`${P}/assignments`).send({ employee_id: UNKNOWN, contractor_id: c.id, skill: 'unskilled' }), 404, 'NOT_FOUND', 'That employee no longer exists.');
    refused(await api().post(`${P}/assignments/${UNKNOWN}/delete`), 404, 'NOT_FOUND', 'That assignment no longer exists.');
  });

  /**
   * The point of an assignment: the figures are the CORE records', not this module's. The attendance row says 22 days
   * and the payslip says what was paid, and that is what the minimum-wage check tests.
   */
  it('takes an assigned employee\'s days and wage from attendance and the payslip', async () => {
    const c = await makeContractor();
    const chitra = fake.tables.hrms_employees!.find((e) => e.first_name === 'Chitra')!;
    chitra.employment_type = 'contract';
    ok(await api().post(`${P}/assignments`).send({ employee_id: chitra.id, contractor_id: c.id, skill: 'unskilled' }));

    (fake.tables.hrms_attendance ??= []).push({
      id: 'aa000000-0000-4000-8000-000000000001', org_id: MASTER.org_id, client_id: null,
      employee_id: chitra.id, month: MONTH, days_in_month: 31, present_days: 22, paid_leave_days: 0, weekly_offs: 0, holidays: 0, lop_days: 0,
    });
    (fake.tables.hrms_payslips ??= []).push({
      id: 'bb000000-0000-4000-8000-000000000001', org_id: MASTER.org_id, client_id: null,
      run_id: 'cc000000-0000-4000-8000-000000000001', employee_id: chitra.id, month: MONTH,
      days_in_month: 31, paid_days: 22, lop_days: 0, gross: 9_000, total_deductions: 0, net: 9_000, employer_cost: 9_000,
    });

    const a = await assess(c.id);
    const line = a.workers.find((w: Row) => w.employeeId === chitra.id);
    expect(line).toMatchObject({ source: 'hr', days: 22, wagePaid: 9_000 });
    // 22 of 26 days of the Delhi unskilled minimum, which 9,000 does not reach.
    expect(line.required).toBe(Math.round(DELHI_UNSKILLED * (22 / WORKING_DAYS)));
    expect(line.status).toBe('below');
  });
});

describe('the checks', () => {
  it('pro-rates the minimum wage over the days worked', async () => {
    const c = await makeContractor();
    const w = await makeWorker(c.id);
    const full = Math.round(DELHI_UNSKILLED * (13 / WORKING_DAYS));
    await setMonth(w.id, 13, full);

    const a = await assess(c.id);
    const line = a.workers[0];
    expect(line).toMatchObject({ days: 13, required: full, shortfall: 0, status: 'ok' });
    expect(a.checks.find((x: Row) => x.id === 'min_wage')).toMatchObject({ status: 'pass' });
  });

  it('names the worker who was underpaid, with both figures', async () => {
    const c = await makeContractor();
    const w = await makeWorker(c.id, { name: 'Sunil Yadav' });
    await setMonth(w.id, 26, 12_000);

    const check = (await assess(c.id)).checks.find((x: Row) => x.id === 'min_wage');
    expect(check).toMatchObject({ status: 'fail', severity: 'serious' });
    expect(check.detail).toContain('Sunil Yadav');
    expect(check.detail).toContain('₹12,000 paid');
  });

  it('says it could not test a wage when there is no minimum for that state', async () => {
    const c = await makeContractor({ state: 'Tripura' });
    const w = await makeWorker(c.id);
    await setMonth(w.id, 26, 1_000);

    const check = (await assess(c.id)).checks.find((x: Row) => x.id === 'min_wage');
    expect(check).toMatchObject({ status: 'warn' });
    expect(check.detail).toContain('no sample minimum');
  });

  it('reports licence coverage and the days left today', async () => {
    const c = await makeContractor({ licence_from: '2026-10-10', licence_to: '2027-03-31' });
    const a = await assess(c.id);
    const cov = a.checks.find((x: Row) => x.id === 'licence');
    expect(cov).toMatchObject({ status: 'fail', severity: 'serious' });
    expect(cov.detail).toMatch(/covers 22 of 31 days of Oct 2026/);
  });

  it('calls out an expired licence with workers still on site', async () => {
    const c = await makeContractor({ licence_from: '2025-04-01', licence_to: '2026-03-31' });
    const today = (await assess(c.id)).checks.find((x: Row) => x.id === 'licence_today');
    expect(today).toMatchObject({ status: 'fail', severity: 'serious' });
    expect(today.detail).toMatch(/expired on 31 Mar 2026/);
  });

  it('compares the billed headcount with attendance', async () => {
    const c = await makeContractor();
    const one = await makeWorker(c.id);
    await setMonth(one.id, 26, 20_000);
    ok(await api().post(`${P}/invoices`).send({ contractor_id: c.id, month: MONTH, amount: 450_000, headcount: 4, reference: 'INV-108' }));

    const check = (await assess(c.id)).checks.find((x: Row) => x.id === 'headcount');
    expect(check).toMatchObject({ status: 'fail' });
    expect(check.detail).toMatch(/bills 4 people but attendance shows 1. That is 3 more than came to site/);
  });

  it('counts the proofs that are missing, and the risk follows', async () => {
    const c = await makeContractor();
    const a = await assess(c.id);
    expect(a.proofs_held).toBe(0);
    expect(a.advice.advice).toBe('hold');
    expect(a.advice.missing).toHaveLength(PROOF_SPECS.length);
    expect(a.risk.level).toBe('high');
  });

  it('advises clearing only when every proof is held and every check passes', async () => {
    const c = await makeContractor();
    const w = await makeWorker(c.id);
    await setMonth(w.id, 26, DELHI_UNSKILLED);
    ok(await api().post(`${P}/invoices`).send({ contractor_id: c.id, month: MONTH, amount: 450_000, headcount: 1, reference: 'INV-108' }));
    await allProofs(c.id);

    const a = await assess(c.id);
    expect(a.advice.advice).toBe('clear');
    expect(a.risk.level).toBe('low');
    expect(a.proofs_held).toBe(PROOF_SPECS.length);
  });

  it('rejects an assessment request without a proper id or month', async () => {
    const c = await makeContractor();
    refused(await api().get(`${P}/assessment?contractor_id=nope&month=${MONTH}`), 400, 'VALIDATION');
    refused(await api().get(`${P}/assessment?contractor_id=${c.id}&month=October`), 400, 'VALIDATION');
  });
});

describe('proofs', () => {
  it('records a proof, verifies it, and names who verified it', async () => {
    const c = await makeContractor();
    const p = await submitProof(c.id, 'pf_challan');
    expect(p).toMatchObject({ kind: 'pf_challan', status: 'received', file_name: 'pf_challan-oct.pdf', uploaded_on: TODAY, verified_by: null });

    const verified = ok(await api().post(`${P}/proofs/${p.id}/verify`));
    expect(verified).toMatchObject({ verified_by: MASTER.name, verified_on: TODAY });
    // Verifying again re-stamps it rather than refusing, exactly as the dashboard's verifyProof does: the rule is
    // about the proof being RECEIVED, not about it being untouched.
    expect(ok(await api().post(`${P}/proofs/${p.id}/verify`))).toMatchObject({ verified_by: MASTER.name });
  });

  it('will not verify a proof with no file on it', async () => {
    const c = await makeContractor();
    const p = await submitProof(c.id, 'wage_payment');
    ok(await api().post(`${P}/proofs/${p.id}/remove`));
    refused(await api().post(`${P}/proofs/${p.id}/verify`), 400, 'VALIDATION', 'Only a received proof can be verified.');

    const rejected = await submitProof(c.id, 'attendance_register');
    ok(await api().post(`${P}/proofs/${rejected.id}/reject`).send({ reason: 'The register is for the wrong site.' }));
    refused(await api().post(`${P}/proofs/${rejected.id}/verify`), 400, 'VALIDATION', 'Only a received proof can be verified.');
  });

  it('checks the file name with the dashboard\'s words', async () => {
    const c = await makeContractor();
    refused(
      await api().post(`${P}/proofs`).send({ contractor_id: c.id, month: MONTH, kind: 'pf_challan', file_name: 'a' }),
      400, 'VALIDATION', 'Enter a file name, for example wage-statement-oct.pdf.',
    );
    refused(
      await api().post(`${P}/proofs`).send({ contractor_id: c.id, month: MONTH, kind: 'pf_challan', file_name: 'x'.repeat(121) }),
      400, 'VALIDATION', 'Keep the file name under 120 characters.',
    );
  });

  /** A new document has not been checked by anybody, so the verification does not carry over. */
  it('clears the verification when a proof is submitted again', async () => {
    const c = await makeContractor();
    const p = await submitProof(c.id, 'esi_challan');
    ok(await api().post(`${P}/proofs/${p.id}/verify`));

    const again = await submitProof(c.id, 'esi_challan', MONTH, 'esi-challan-corrected.pdf');
    expect(again).toMatchObject({ id: p.id, status: 'received', file_name: 'esi-challan-corrected.pdf', verified_by: null, verified_on: null });
    expect(fake.tables.hrms_contract_proofs).toHaveLength(1);
  });

  it('rejects a proof with a reason, and insists on one', async () => {
    const c = await makeContractor();
    const p = await submitProof(c.id, 'wage_register');
    refused(await api().post(`${P}/proofs/${p.id}/reject`).send({ reason: 'no' }), 400, 'VALIDATION', 'Say why it is rejected, in a few words.');

    const rejected = ok(await api().post(`${P}/proofs/${p.id}/reject`).send({ reason: 'The register covers September, not October.' }));
    expect(rejected).toMatchObject({ status: 'rejected', reject_reason: 'The register covers September, not October.', verified_by: null });

    // A rejected PF or ESI proof reads as a serious failure, in the check's own words.
    const pf = await submitProof(c.id, 'pf_challan');
    ok(await api().post(`${P}/proofs/${pf.id}/reject`).send({ reason: 'The challan is for another establishment code.' }));
    const check = (await assess(c.id)).checks.find((x: Row) => x.id === 'pf_proof');
    expect(check).toMatchObject({ status: 'fail', severity: 'serious' });
    expect(check.detail).toContain('The challan is for another establishment code.');
  });

  it('keeps the row when a file is taken away, set back to missing', async () => {
    const c = await makeContractor();
    const p = await submitProof(c.id, 'licence_copy');
    const removed = ok(await api().post(`${P}/proofs/${p.id}/remove`));
    expect(removed).toMatchObject({ id: p.id, status: 'missing', file_name: null, uploaded_on: null });
    expect(fake.tables.hrms_contract_proofs).toHaveLength(1);
  });

  it('404s an unknown proof', async () => {
    refused(await api().post(`${P}/proofs/${UNKNOWN}/verify`), 404, 'NOT_FOUND', 'That proof no longer exists.');
  });
});

describe('invoices', () => {
  it('saves the month\'s invoice once and edits it after', async () => {
    const c = await makeContractor();
    const inv = ok(await api().post(`${P}/invoices`).send({ contractor_id: c.id, month: MONTH, amount: 450_000, headcount: 12, reference: 'INV-108' }));
    expect(inv).toMatchObject({ month: MONTH, amount: 450_000, headcount: 12, reference: 'INV-108' });

    const again = ok(await api().post(`${P}/invoices`).send({ contractor_id: c.id, month: MONTH, amount: 460_000, headcount: 12, reference: 'INV-108A' }));
    expect(again).toMatchObject({ id: inv.id, amount: 460_000, reference: 'INV-108A' });
    expect(fake.tables.hrms_contract_invoices).toHaveLength(1);
  });

  it('corrects the billed headcount, and checks the range', async () => {
    const c = await makeContractor();
    const inv = ok(await api().post(`${P}/invoices`).send({ contractor_id: c.id, month: MONTH, amount: 450_000, headcount: 12 }));
    expect(ok(await api().post(`${P}/invoices/${inv.id}/headcount`).send({ headcount: 9 }))).toMatchObject({ headcount: 9 });
    refused(await api().post(`${P}/invoices/${inv.id}/headcount`).send({ headcount: 501 }), 400, 'VALIDATION', 'Enter a whole number of people, 0 to 500.');
    refused(await api().post(`${P}/invoices/${inv.id}/headcount`).send({ headcount: 1.5 }), 400, 'VALIDATION', 'Enter a whole number of people, 0 to 500.');
  });

  it('404s an unknown invoice', async () => {
    refused(await api().post(`${P}/invoices/${UNKNOWN}/headcount`).send({ headcount: 1 }), 404, 'NOT_FOUND', 'That invoice no longer exists.');
  });
});

describe('the invoice decision — the advisory is the server\'s', () => {
  it('holds an invoice with a reason, and refuses a hold without one', async () => {
    const c = await makeContractor();
    refused(
      await api().post(`${P}/decisions`).send({ contractor_id: c.id, month: MONTH, decision: 'hold', reason: 'later' }),
      400, 'VALIDATION', 'Say why the invoice is on hold, in a few words.',
    );
    const d = ok(await api().post(`${P}/decisions`).send({
      contractor_id: c.id, month: MONTH, decision: 'hold', reason: 'No PF or ESI challan for October yet.',
    }));
    expect(d).toMatchObject({ decision: 'hold', advisory: 'hold', by: MASTER.name, on: TODAY, reason: 'No PF or ESI challan for October yet.' });
  });

  /** The rule this phase exists for: clearing against the server's own advice costs a sentence. */
  it('refuses to clear without a reason while the checks advise against it', async () => {
    const c = await makeContractor();        // no proofs at all, so the advice is hold
    refused(
      await api().post(`${P}/decisions`).send({ contractor_id: c.id, month: MONTH, decision: 'cleared' }),
      400, 'VALIDATION', 'The checks advised against this. Say why you are clearing it, in a few words.',
    );
    const d = ok(await api().post(`${P}/decisions`).send({
      contractor_id: c.id, month: MONTH, decision: 'cleared', reason: 'Paid under a board-approved exception, proofs due by Friday.',
    }));
    expect(d).toMatchObject({ decision: 'cleared', advisory: 'hold' });
  });

  it('ignores an advisory the caller sends: the stored one is the server\'s', async () => {
    const c = await makeContractor();
    // A caller declaring "the checks advised clear" would otherwise skip the reason entirely.
    refused(
      await api().post(`${P}/decisions`).send({ contractor_id: c.id, month: MONTH, decision: 'cleared', advisory: 'clear' }),
      400, 'VALIDATION', 'The checks advised against this. Say why you are clearing it, in a few words.',
    );
    const d = ok(await api().post(`${P}/decisions`).send({
      contractor_id: c.id, month: MONTH, decision: 'cleared', reason: 'Cleared on the finance head\'s instruction.', advisory: 'clear',
    }));
    expect(d.advisory).toBe('hold');
  });

  it('clears with no reason only when the checks really do advise it', async () => {
    const c = await makeContractor();
    const w = await makeWorker(c.id);
    await setMonth(w.id, 26, DELHI_UNSKILLED);
    ok(await api().post(`${P}/invoices`).send({ contractor_id: c.id, month: MONTH, amount: 450_000, headcount: 1 }));
    await allProofs(c.id);

    const d = ok(await api().post(`${P}/decisions`).send({ contractor_id: c.id, month: MONTH, decision: 'cleared' }));
    expect(d).toMatchObject({ decision: 'cleared', advisory: 'clear', reason: 'All proofs held and every check passes.' });
  });

  it('keeps one decision per month and records the contractor\'s reply', async () => {
    const c = await makeContractor();
    ok(await api().post(`${P}/decisions`).send({ contractor_id: c.id, month: MONTH, decision: 'hold', reason: 'Challans missing for October.' }));
    const again = ok(await api().post(`${P}/decisions`).send({
      contractor_id: c.id, month: MONTH, decision: 'hold', reason: 'Challans missing for October.',
      contractor_reply: 'Filing on the 15th, will send the receipt.',
    }));
    expect(again.contractor_reply).toBe('Filing on the 15th, will send the receipt.');
    expect(fake.tables.hrms_contract_decisions).toHaveLength(1);
  });

  it('reopens a month so it can be decided again', async () => {
    const c = await makeContractor();
    ok(await api().post(`${P}/decisions`).send({ contractor_id: c.id, month: MONTH, decision: 'hold', reason: 'Challans missing for October.' }));
    expect(ok(await api().post(`${P}/decisions/reopen`).send({ contractor_id: c.id, month: MONTH })))
      .toEqual({ contractor_id: c.id, month: MONTH, reopened: true });
    expect((await boot()).decisions).toEqual([]);
    refused(await api().post(`${P}/decisions/reopen`).send({ contractor_id: c.id, month: MONTH }), 404, 'NOT_FOUND', 'There is no decision for that month.');
  });
});

describe('tenant scoping', () => {
  it('ignores another org\'s rows entirely', async () => {
    fake.tables.hrms_contract_contractors = [{
      id: 'dd000000-0000-4000-8000-000000000001', org_id: OTHER_ORG, client_id: null, name: 'Theirs',
      licence_no: '', licence_from: null, licence_to: null, site: '', location_id: null, state: '', pf_code: '', esi_code: '',
      monthly_invoice: 0, contact: '', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    }];
    expect((await boot()).contractors).toEqual([]);
    refused(await api().post(`${P}/contractors/dd000000-0000-4000-8000-000000000001/delete`), 404, 'NOT_FOUND', 'That contractor no longer exists.');
    refused(
      await api().get(`${P}/assessment?contractor_id=dd000000-0000-4000-8000-000000000001&month=${MONTH}`),
      404, 'NOT_FOUND', 'That contractor no longer exists.',
    );
  });

  it('writes every row in the caller\'s own org with no client id', async () => {
    user = { ...MASTER, client_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' };
    const c = await makeContractor();
    const w = await makeWorker(c.id);
    await setMonth(w.id, 26, DELHI_UNSKILLED);
    ok(await api().post(`${P}/invoices`).send({ contractor_id: c.id, month: MONTH, amount: 450_000, headcount: 1 }));
    await submitProof(c.id, 'pf_challan');
    ok(await api().post(`${P}/decisions`).send({ contractor_id: c.id, month: MONTH, decision: 'hold', reason: 'Only the PF challan is in.' }));

    for (const table of [
      'hrms_contract_contractors', 'hrms_contract_workers', 'hrms_contract_worker_months',
      'hrms_contract_invoices', 'hrms_contract_proofs', 'hrms_contract_decisions', 'hrms_contract_log',
    ]) {
      const rows = fake.tables[table] ?? [];
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) expect({ table, org: r.org_id, client: r.client_id }).toEqual({ table, org: MASTER.org_id, client: null });
    }
  });
});

describe('the activity log', () => {
  it('records each change, newest first, naming who did it', async () => {
    const c = await makeContractor();
    const w = await makeWorker(c.id);
    await setMonth(w.id, 26, DELHI_UNSKILLED);
    const p = await submitProof(c.id, 'pf_challan');
    ok(await api().post(`${P}/proofs/${p.id}/verify`));
    ok(await api().post(`${P}/decisions`).send({ contractor_id: c.id, month: MONTH, decision: 'hold', reason: 'Only the PF challan is in.' }));

    const entries = (await boot()).log;
    expect(entries.map((e: Row) => e.action)).toEqual([
      'Invoice held', 'Proof verified', 'Proof received', 'Worker month saved', 'Worker added', 'Contractor added',
    ]);
    expect(entries.every((e: Row) => e.by === MASTER.name)).toBe(true);
    expect(entries.find((e: Row) => e.action === 'Contractor added').detail).toBe(CONTRACTOR.name);
    expect(entries.find((e: Row) => e.action === 'Worker month saved').detail).toBe(`Ramesh Kumar, ${MONTH}`);
  });

  it('marks a clearance that went against the advice', async () => {
    const c = await makeContractor();
    ok(await api().post(`${P}/decisions`).send({ contractor_id: c.id, month: MONTH, decision: 'cleared', reason: 'Board-approved exception this month.' }));
    expect((await boot()).log[0]).toMatchObject({ action: 'Invoice cleared', detail: `${MONTH} (against advice)` });
  });

  it('does not fail a change because the log line could not be written', async () => {
    fake.fails.push({ table: 'hrms_contract_log', op: 'insert', error: { message: 'log is down' }, times: 1 });
    expect(await makeContractor()).toMatchObject({ name: CONTRACTOR.name });
  });
});
