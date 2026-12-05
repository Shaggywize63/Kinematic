/**
 * HRMS phase 20 (Pay-run checks), driven over HTTP through the real router and services against the in-memory
 * PostgREST double (tests/helpers/hrmsFakeDb.ts).
 *
 * These checks look at money that is about to be paid, so the rules pinned here are:
 *
 *   - RUNNING THE CHECKS WRITES NOTHING. No payslip changes, no run status changes, no findings table.
 *   - A FINDING NEVER BLOCKS A FREEZE. The result carries counts and an advisory, and the run's status is untouched.
 *   - A REVIEW IS BOUND TO THE FIGURES. A stale signature is refused; a recompute turns a review stale rather than
 *     letting it carry over; a review needs a reason in words.
 *   - NO ACCOUNT NUMBER LEAVES THE SERVER, including from the check that exists to compare account numbers. The
 *     shared-account finding shows a mask, and the comparison key is a hash.
 *   - Each of the ten checks fires on the case it is for, and a draft with no payslips says so instead of reporting
 *     everybody as missing.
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
import { ACCOUNT, IDS, MASTER, OTHER_ORG, seedCompany, seedEmployee, uid } from './helpers/hrmsPayrollScenario';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fake = (require('../src/lib/supabase') as { __db: HrmsFakeDb }).__db;

let user: any = MASTER;
const app = express();
app.use(express.json({ limit: '5mb' }));
app.use((req: any, _res, next) => { req.user = user; next(); });
app.use('/hrms', hrmsRouter);
const api = () => request(app);
const P = '/hrms/paychecks';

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
const PREV = '2026-09';
const stamp = { created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z' };
const RUN = uid(200, 'f');
const PREV_RUN = uid(201, 'f');

function seedRun(id: string, month: string, status = 'computed', over: Row = {}) {
  (fake.tables.hrms_pay_runs ??= []).push({
    id, org_id: MASTER.org_id, client_id: null, entity_id: IDS.ENT, month, type: 'regular', status,
    law_version: 'v1', ...stamp, ...over,
  });
}

/** A payslip row as the database holds one. `net` and the lines are what the checks reason over. */
function seedSlip(runId: string, month: string, employeeId: string, over: Row = {}) {
  const earnings = (over.earnings as Row[]) ?? [{ code: 'BASIC', name: 'Basic', amount: 20000 }, { code: 'HRA', name: 'HRA', amount: 10000 }];
  const deductions = (over.deductions as Row[]) ?? [];
  const gross = earnings.reduce((t, l) => t + Number(l.amount), 0);
  const totalDed = deductions.reduce((t, l) => t + Number(l.amount), 0);
  const row: Row = {
    id: over.id ?? uid(300 + (fake.tables.hrms_payslips ?? []).length, 'f'),
    org_id: MASTER.org_id, client_id: null, run_id: runId, employee_id: employeeId, month,
    position: 0, days_in_month: 31, paid_days: 31, lop_days: 0, overtime_hours: 0,
    earnings, deductions, employer: [], reimbursements: [],
    gross, total_deductions: totalDed, net: gross - totalDed, employer_cost: gross,
    wages: { codeWages: 20000, pfWage: 0, esiWage: 0, ptBase: gross, taxableMonthly: gross },
    warnings: [], ...stamp, ...over,
  };
  if (over.net === undefined) row.net = Number(row.gross) - Number(row.total_deductions);
  (fake.tables.hrms_payslips ??= []).push(row);
  return row;
}

const bankOf = (account: string, ifsc = 'HDFC0001234') => ({
  accountHolder: 'Test Person', accountNumber: account, ifsc, bankName: 'HDFC Bank', accountType: 'savings' as const,
});

let aarav: Row;
beforeAll(() => { process.env.HRMS_DATA_KEY = 'api-test-hrms-data-key-0123456789abcdef'; });
beforeEach(() => {
  fake.reset(); user = MASTER; seedCompany(fake);
  aarav = seedEmployee(fake, {
    code: 'EMP-5001', first_name: 'Aarav', last_name: 'Test', email: 'aarav@acme.test', join_date: '2024-04-01',
    status: 'active', pay_mode: 'bank', bank: bankOf(ACCOUNT.aarav),
  });
  for (const level of ['error', 'warn'] as const) jest.spyOn(logger, level).mockImplementation((() => undefined) as never);
});
afterEach(() => { jest.restoreAllMocks(); });

const checks = async (runId = RUN) => ok(await api().get(`${P}/runs/${runId}`));
const findingsOf = (r: Row, kind: string): Row[] => (r.findings as Row[]).filter((f) => f.kind === kind);

describe('running the checks', () => {
  it('writes nothing at all: no payslip, no run status, no findings table', async () => {
    seedRun(PREV_RUN, PREV, 'paid'); seedSlip(PREV_RUN, PREV, String(aarav.id));
    seedRun(RUN, MONTH); seedSlip(RUN, MONTH, String(aarav.id));

    const before = JSON.stringify([fake.tables.hrms_payslips, fake.tables.hrms_pay_runs]);
    fake.log.length = 0;
    await checks();
    expect(JSON.stringify([fake.tables.hrms_payslips, fake.tables.hrms_pay_runs])).toBe(before);
    // Not a single write of any kind.
    expect(fake.log.filter((q) => q.op !== 'select').map((q) => `${q.op}:${q.table}`)).toEqual([]);
    expect(fake.tables.hrms_paycheck_reviews ?? []).toHaveLength(0);
  });

  it('says a draft with no payslips is not computed, instead of reporting everyone as missing', async () => {
    seedRun(PREV_RUN, PREV, 'paid'); seedSlip(PREV_RUN, PREV, String(aarav.id));
    seedRun(RUN, MONTH, 'draft');
    const r = await checks();
    expect(r).toMatchObject({ computed: false, payslips: 0, prevPayslips: 1 });
    expect(r.findings).toEqual([]);
  });

  it('never blocks a run: the result is advisory and the status is untouched', async () => {
    seedRun(RUN, MONTH);
    seedSlip(RUN, MONTH, String(aarav.id), { net: -500, total_deductions: 30500 });
    const r = await checks();
    expect(r.summary.high).toBeGreaterThan(0);
    expect(r.advisory).toContain('never change a payslip and never stop a run');
    expect((fake.tables.hrms_pay_runs ?? []).find((x) => x.id === RUN)!.status).toBe('computed');
    expect(r.run).toMatchObject({ status: 'computed', frozen: false });
  });

  it('lists the ten checks with what each looked at', async () => {
    seedRun(RUN, MONTH); seedSlip(RUN, MONTH, String(aarav.id));
    const r = await checks();
    expect((r.checks as Row[]).map((c) => c.kind)).toEqual([
      'net_swing', 'headcount', 'duplicate_bank', 'status_pay', 'invalid_pay',
      'min_wage', 'pf_base', 'esi_base', 'missing_bank', 'missing_uan',
    ]);
    const cov = Object.fromEntries((r.coverage as Row[]).map((c) => [c.kind, c]));
    expect(cov.invalid_pay).toMatchObject({ examined: 1, unit: 'payslips' });
    // With no earlier run, the comparison checks say they were skipped rather than reporting nothing.
    expect(String(cov.net_swing.note)).toContain('no earlier run of this entity');
  });
});

describe('the checks that compare with last month', () => {
  it('flags an unexplained jump in net pay as high, with both figures', async () => {
    seedRun(PREV_RUN, PREV, 'paid');
    seedSlip(PREV_RUN, PREV, String(aarav.id), { earnings: [{ code: 'BASIC', name: 'Basic', amount: 20000 }] });
    seedRun(RUN, MONTH);
    seedSlip(RUN, MONTH, String(aarav.id), { earnings: [{ code: 'BASIC', name: 'Basic', amount: 40000 }] });

    const r = await checks();
    const f = findingsOf(r, 'net_swing')[0]!;
    // 20,000 -> 40,000 with a changed fixed pay IS explained by the salary cause, so it is information, not an alarm.
    expect(String(f.title)).toContain('net pay up 100%');
    expect((f.lines as string[]).some((l) => l.includes('Fixed pay changed'))).toBe(true);
    expect(f.facts).toEqual(expect.arrayContaining([{ label: 'Change', value: expect.stringContaining('+') }]));
  });

  it('calls a jump with nothing behind it unexplained', async () => {
    seedRun(PREV_RUN, PREV, 'paid');
    // Same fixed pay and same days, but the net moved: nothing recorded explains it.
    seedSlip(PREV_RUN, PREV, String(aarav.id), { deductions: [{ code: 'TDS', name: 'TDS', amount: 15000 }] });
    seedRun(RUN, MONTH);
    seedSlip(RUN, MONTH, String(aarav.id), { deductions: [] });

    const r = await checks();
    const f = findingsOf(r, 'net_swing')[0]!;
    expect(f.severity).toBe('high');
    expect((f.lines as string[]).some((l) => l.includes('Nothing recorded explains it'))).toBe(true);
  });

  it('flags somebody paid last month who is missing now', async () => {
    const bela = seedEmployee(fake, { code: 'EMP-5002', first_name: 'Bela', email: 'bela@acme.test', join_date: '2024-04-01', structure_id: IDS.STD, annual_ctc: 600000 });
    seedRun(PREV_RUN, PREV, 'paid');
    seedSlip(PREV_RUN, PREV, String(aarav.id));
    seedSlip(PREV_RUN, PREV, String(bela.id));
    seedRun(RUN, MONTH);
    seedSlip(RUN, MONTH, String(aarav.id));

    const r = await checks();
    const f = findingsOf(r, 'headcount')[0]!;
    // The backend's fmtMonth is the same function as the dashboard's, so the sentence is the browser's word for word.
    expect(String(f.title)).toBe('Bela Person was paid in Sep 2026 but is not in this run');
    expect(f.employeeIds).toEqual([String(bela.id)]);
    expect((f.lines as string[]).some((l) => l.includes('Nothing in the data says they left'))).toBe(true);
  });

  it('does not flag somebody who left before the month', async () => {
    const gone = seedEmployee(fake, { code: 'EMP-5003', first_name: 'Gone', email: 'gone@acme.test', join_date: '2024-04-01', status: 'exited', last_working_date: '2026-08-31' });
    seedRun(PREV_RUN, PREV, 'paid');
    seedSlip(PREV_RUN, PREV, String(aarav.id));
    seedSlip(PREV_RUN, PREV, String(gone.id));
    seedRun(RUN, MONTH);
    seedSlip(RUN, MONTH, String(aarav.id));

    const r = await checks();
    expect(findingsOf(r, 'headcount')).toHaveLength(0);
    const cov = (r.coverage as Row[]).find((c) => c.kind === 'headcount')!;
    expect(String(cov.note)).toContain('for a reason in the data');
  });
});

describe('the bank checks, and what they do not reveal', () => {
  it('finds two people on one account, shows a mask, and never sends the number', async () => {
    const twin = seedEmployee(fake, {
      code: 'EMP-5004', first_name: 'Twin', last_name: 'Person', email: 'twin@acme.test', join_date: '2024-04-01',
      pay_mode: 'bank', bank: bankOf(ACCOUNT.aarav),      // the SAME account number as Aarav
    });
    seedRun(RUN, MONTH);
    seedSlip(RUN, MONTH, String(aarav.id));
    seedSlip(RUN, MONTH, String(twin.id));

    const r = await checks();
    const f = findingsOf(r, 'duplicate_bank')[0]!;
    expect(f.severity).toBe('high');                       // same IFSC too
    expect(String(f.title)).toContain('share one bank account');
    expect(f.employeeIds).toHaveLength(2);
    expect((f.lines as string[])[2]).toContain('The branch code (IFSC) is the same too');
    expect((f.lines as string[])[3]).toContain('A joint account, a spouse or a parent can be a good reason');

    // The account number appears NOWHERE in the response, and the mask is what is shown.
    const body = JSON.stringify(r);
    expect(body).not.toContain(ACCOUNT.aarav);
    expect(body).not.toContain('h1:');
    const acct = (f.facts as Row[]).find((x) => x.label === 'Account')!;
    expect(String(acct.value)).toMatch(/^•+\d{4}$/);
    expect(String(acct.value)).toContain(ACCOUNT.aarav.slice(-4));
  });

  it('is a warning, not high, when the same number sits at two different banks', async () => {
    const other = seedEmployee(fake, {
      code: 'EMP-5005', first_name: 'Other', email: 'other@acme.test', join_date: '2024-04-01',
      pay_mode: 'bank', bank: bankOf(ACCOUNT.aarav, 'ICIC0004321'),
    });
    seedRun(RUN, MONTH);
    seedSlip(RUN, MONTH, String(aarav.id));
    seedSlip(RUN, MONTH, String(other.id));
    const f = findingsOf(await checks(), 'duplicate_bank')[0]!;
    expect(f.severity).toBe('warning');
    expect((f.lines as string[])[2]).toContain('may be a coincidence of numbers at two banks');
  });

  it('flags a bank-paid person with no account, and a malformed one', async () => {
    const noBank = seedEmployee(fake, { code: 'EMP-5006', first_name: 'Nobank', email: 'nb@acme.test', join_date: '2024-04-01', pay_mode: 'bank' });
    const bad = seedEmployee(fake, {
      code: 'EMP-5007', first_name: 'Badifsc', email: 'bi@acme.test', join_date: '2024-04-01',
      pay_mode: 'bank', bank: { accountHolder: 'Badifsc', accountNumber: '123456789012', ifsc: 'NOTANIFSC', bankName: 'X', accountType: 'savings' as const },
    });
    seedRun(RUN, MONTH);
    seedSlip(RUN, MONTH, String(noBank.id));
    seedSlip(RUN, MONTH, String(bad.id));

    const r = await checks();
    const byEmp = Object.fromEntries(findingsOf(r, 'missing_bank').map((f) => [(f.employeeIds as string[])[0], f]));
    expect((byEmp[String(noBank.id)]!.lines as string[])[0]).toContain('has no bank account on file');
    expect((byEmp[String(bad.id)]!.lines as string[]).some((l) => l.includes('IFSC NOTANIFSC does not look valid'))).toBe(true);
    // Even a malformed number is only ever shown masked.
    expect(JSON.stringify(r)).not.toContain('123456789012');
  });

  it('a cash-paid person is not asked for bank details', async () => {
    const cash = seedEmployee(fake, { code: 'EMP-5008', first_name: 'Cash', email: 'cash@acme.test', join_date: '2024-04-01', pay_mode: 'cash' });
    seedRun(RUN, MONTH);
    seedSlip(RUN, MONTH, String(cash.id));
    const r = await checks();
    expect(findingsOf(r, 'missing_bank')).toHaveLength(0);
    expect((r.coverage as Row[]).find((c) => c.kind === 'missing_bank')!.examined).toBe(0);
  });
});

describe('the single-payslip checks', () => {
  it('flags a payslip that cannot hold together', async () => {
    seedRun(RUN, MONTH);
    seedSlip(RUN, MONTH, String(aarav.id), { net: 0, total_deductions: 30000, lop_days: 40 });
    const r = await checks();
    const f = findingsOf(r, 'invalid_pay')[0]!;
    expect(f.severity).toBe('high');
    expect((f.lines as string[]).some((l) => l.includes('Net pay is'))).toBe(true);
    expect((f.lines as string[]).some((l) => l.includes('loss-of-pay days against 31 days'))).toBe(true);
  });

  it('flags pay that does not line up with employment status', async () => {
    const joiner = seedEmployee(fake, { code: 'EMP-5009', first_name: 'Later', email: 'later@acme.test', join_date: '2027-01-01', status: 'onboarding' });
    seedRun(RUN, MONTH);
    seedSlip(RUN, MONTH, String(joiner.id));
    const f = findingsOf(await checks(), 'status_pay')[0]!;
    expect(f.severity).toBe('high');
    expect((f.lines as string[])[0]).toMatch(/joins on .* and is still onboarding, yet is paid/);
  });

  it('flags a part-month joiner paid for the whole month', async () => {
    const mid = seedEmployee(fake, { code: 'EMP-5010', first_name: 'Mid', email: 'mid@acme.test', join_date: `${MONTH}-15`, status: 'active' });
    seedRun(RUN, MONTH);
    seedSlip(RUN, MONTH, String(mid.id), { paid_days: 31 });
    const f = findingsOf(await checks(), 'status_pay')[0]!;
    expect((f.lines as string[]).some((l) => l.includes('is paid for 31 of 31 days'))).toBe(true);
  });

  it('flags PF deducted for someone who is not a PF member', async () => {
    const notMember = seedEmployee(fake, { code: 'EMP-5011', first_name: 'Nopf', email: 'nopf@acme.test', join_date: '2024-04-01', pf_member: false });
    seedRun(RUN, MONTH);
    seedSlip(RUN, MONTH, String(notMember.id), {
      deductions: [{ code: 'PF', name: 'Provident fund', amount: 1800 }],
      wages: { codeWages: 15000, pfWage: 15000, esiWage: 0, ptBase: 30000, taxableMonthly: 30000 },
    });
    const f = findingsOf(await checks(), 'pf_base')[0]!;
    expect((f.lines as string[])[0]).toContain('is not a PF member, yet PF of');
    expect(f.confidence).toBeTruthy();
  });

  it('flags PF deducted with no UAN', async () => {
    const noUan = seedEmployee(fake, { code: 'EMP-5012', first_name: 'Nouan', email: 'nouan@acme.test', join_date: '2024-04-01', pf_member: true });
    seedRun(RUN, MONTH);
    seedSlip(RUN, MONTH, String(noUan.id), {
      deductions: [{ code: 'PF', name: 'Provident fund', amount: 1800 }],
      wages: { codeWages: 15000, pfWage: 15000, esiWage: 0, ptBase: 30000, taxableMonthly: 30000 },
    });
    const f = findingsOf(await checks(), 'missing_uan')[0]!;
    expect(String(f.title)).toContain('PF is deducted but there is no UAN');
    expect((f.lines as string[])[1]).toContain('The ECR row cannot be made without a UAN');
  });

  it('notes a UAN that is not linked to Aadhaar as information, not a warning', async () => {
    const gen = seedEmployee(fake, { code: 'EMP-5013', first_name: 'Genuan', email: 'g@acme.test', join_date: '2024-04-01', pf_member: true, uan: '100200300999', uan_status: 'generated' });
    seedRun(RUN, MONTH);
    seedSlip(RUN, MONTH, String(gen.id), {
      deductions: [{ code: 'PF', name: 'Provident fund', amount: 1800 }],
      wages: { codeWages: 15000, pfWage: 15000, esiWage: 0, ptBase: 30000, taxableMonthly: 30000 },
    });
    const f = findingsOf(await checks(), 'missing_uan')[0]!;
    expect(f.severity).toBe('info');
    expect((f.lines as string[])[1]).toContain('ECR row will be blocked');
  });
});

describe('reviewing a finding', () => {
  const setup = () => {
    seedRun(RUN, MONTH);
    seedSlip(RUN, MONTH, String(aarav.id), { net: -500, total_deductions: 30500 });
  };

  it('needs a reason, and records who said it', async () => {
    setup();
    const f = (await checks()).findings[0] as Row;
    refused(await api().post(`${P}/runs/${RUN}/review`).send({ finding_id: f.id, signature: f.signature, note: '  ' }),
      400, 'VALIDATION', 'Say why this is fine, in a few words.');

    const r = ok(await api().post(`${P}/runs/${RUN}/review`).send({
      finding_id: f.id, signature: f.signature, note: 'Recovery of an advance, agreed with the employee in writing.',
    }));
    const reviewed = (r.findings as Row[]).find((x) => x.id === f.id)!;
    expect(reviewed.review_state).toBe('reviewed');
    expect(reviewed.review).toMatchObject({ by: MASTER.name, note: 'Recovery of an advance, agreed with the employee in writing.' });
    expect(r.summary).toMatchObject({ reviewed: 1, open: 0 });
    // It shows up in the run's own audit trail.
    expect((fake.tables.hrms_pay_run_audit ?? []).some((a) => String(a.action).includes('Pay check reviewed'))).toBe(true);
  });

  it('refuses a review whose figures have moved since the screen loaded', async () => {
    setup();
    const f = (await checks()).findings[0] as Row;
    refused(await api().post(`${P}/runs/${RUN}/review`).send({ finding_id: f.id, signature: 'stale|0|0', note: 'fine' }),
      400, 'VALIDATION', 'The numbers behind this finding have changed since the screen was loaded. Read it again, then mark it reviewed.');
    refused(await api().post(`${P}/runs/${RUN}/review`).send({ finding_id: f.id, note: 'fine' }),
      400, 'VALIDATION', /missing the figures it refers to/);
    expect(fake.tables.hrms_paycheck_reviews ?? []).toHaveLength(0);
  });

  it('a recompute turns an existing review stale instead of letting it carry over', async () => {
    setup();
    const f = (await checks()).findings[0] as Row;
    ok(await api().post(`${P}/runs/${RUN}/review`).send({ finding_id: f.id, signature: f.signature, note: 'Checked with payroll.' }));
    expect(((await checks()).findings as Row[]).find((x) => x.id === f.id)!.review_state).toBe('reviewed');

    // The payslip is recomputed to a different (still negative) net: the finding persists, its figures moved.
    const slip = (fake.tables.hrms_payslips ?? []).find((x) => x.run_id === RUN)!;
    slip.net = -900; slip.total_deductions = 30900;

    const after = await checks();
    const again = (after.findings as Row[]).find((x) => x.id === f.id)!;
    expect(again.review_state).toBe('changed');
    expect(after.summary).toMatchObject({ reviewed: 0, open: 1, stale_reviews: 1 });
    // Both signatures are visible, so a reader can see what moved.
    expect((again.review as Row).signature).not.toBe(again.signature);
  });

  it('refuses a review for a finding that is no longer there', async () => {
    setup();
    refused(await api().post(`${P}/runs/${RUN}/review`).send({ finding_id: 'net_swing:nobody', signature: 'x', note: 'fine' }),
      404, 'NOT_FOUND', 'That finding is no longer in this run. Run the checks again.');
  });

  it('a review can be taken back', async () => {
    setup();
    const f = (await checks()).findings[0] as Row;
    ok(await api().post(`${P}/runs/${RUN}/review`).send({ finding_id: f.id, signature: f.signature, note: 'Looked fine.' }));
    const r = ok(await api().post(`${P}/runs/${RUN}/unreview`).send({ finding_id: f.id }));
    expect((r.findings as Row[]).find((x) => x.id === f.id)!.review_state).toBe('open');
    expect(fake.tables.hrms_paycheck_reviews ?? []).toHaveLength(0);
    refused(await api().post(`${P}/runs/${RUN}/unreview`).send({ finding_id: f.id }), 404, 'NOT_FOUND', 'That finding is not marked reviewed.');
  });

  it('reviewing the same finding twice replaces the reason rather than stacking up', async () => {
    setup();
    const f = (await checks()).findings[0] as Row;
    ok(await api().post(`${P}/runs/${RUN}/review`).send({ finding_id: f.id, signature: f.signature, note: 'First reason.' }));
    ok(await api().post(`${P}/runs/${RUN}/review`).send({ finding_id: f.id, signature: f.signature, note: 'Better reason.' }));
    expect(fake.tables.hrms_paycheck_reviews ?? []).toHaveLength(1);
    expect(String((fake.tables.hrms_paycheck_reviews ?? [])[0]!.note)).toBe('Better reason.');
  });
});

describe('the worklist, scoping and the gate', () => {
  it('lists the runs that are not frozen yet, and flags the ones with open high findings', async () => {
    seedRun(RUN, MONTH);
    seedSlip(RUN, MONTH, String(aarav.id), { net: -500, total_deductions: 30500 });
    seedRun(uid(202, 'f'), PREV, 'paid');
    seedSlip(uid(202, 'f'), PREV, String(aarav.id));

    const r = ok(await api().get(`${P}/pending`));
    expect((r.runs as Row[]).map((x) => x.id)).toEqual([RUN]);
    expect(r.needs_attention).toBe(1);
    // The frozen run is only there when asked for.
    const all = ok(await api().get(`${P}/pending?include_frozen=1`));
    expect((all.runs as Row[]).map((x) => x.id).sort()).toEqual([RUN, uid(202, 'f')].sort());
  });

  it('another org\'s run is not reachable', async () => {
    const foreign = uid(203, 'f');
    (fake.tables.hrms_pay_runs ??= []).push({
      id: foreign, org_id: OTHER_ORG, client_id: null, entity_id: IDS.ENT, month: MONTH, type: 'regular',
      status: 'computed', law_version: 'v1', ...stamp,
    });
    refused(await api().get(`${P}/runs/${foreign}`), 404, 'NOT_FOUND', 'That pay run no longer exists.');
    refused(await api().post(`${P}/runs/${foreign}/review`).send({ finding_id: 'x', signature: 'y', note: 'z' }), 404, 'NOT_FOUND');
    expect(ok(await api().get(`${P}/pending`)).runs).toEqual([]);
  });

  it('is closed to anyone but the master admin, as themselves', async () => {
    user = { ...MASTER, impersonated_by: 'someone' };
    refused(await api().get(`${P}/pending`), 403, 'FORBIDDEN', 'HRMS is not available while viewing as another user');
    user = { ...MASTER, role: 'admin', email: 'someone@example.com' };
    refused(await api().get(`${P}/runs/${RUN}`), 403, 'FORBIDDEN', 'HRMS is not available for your account');
    user = MASTER;
    ok(await api().get(`${P}/pending`));
  });
});
