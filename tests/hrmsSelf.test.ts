/**
 * HRMS SELF-SERVICE — what a person may see about themselves, driven over HTTP through the real router and services
 * against the in-memory PostgREST double (tests/helpers/hrmsFakeDb.ts).
 *
 * This is the first part of HRMS an ordinary signed-in person reaches, and the surface the iOS and Android apps will
 * consume, so these are the rules worth pinning:
 *
 *   - THE PERSON COMES FROM THE TOKEN, NEVER FROM A PARAMETER. There is no employee_id anywhere in this module, and
 *     a colleague's payslip id is a 404 in the same words as a nonexistent one.
 *   - NO PLAINTEXT IDENTITY DOCUMENTS, EVEN THEIR OWN: PAN and bank come back masked, and the real values appear
 *     nowhere in any response.
 *   - ONLY A FINAL PAYSLIP: a draft or computed run is invisible, because its numbers can still be recomputed.
 *   - AN UNLINKED LOGIN GETS A SENTENCE, not a blank screen of zeroes.
 *   - IT IS NOT BEHIND THE MASTER-ADMIN GATE: an ordinary field rep can reach it, and switching logins switches
 *     whose data comes back.
 *   - Responses are no-store, so a payslip does not sit in a shared phone's cache.
 */
import express from 'express';
import request from 'supertest';
import { logger } from '../src/lib/logger';

jest.mock('../src/lib/supabase', () => {
  const { createHrmsFakeDb } = require('./helpers/hrmsFakeDb');
  const db = createHrmsFakeDb();
  return { __db: db, supabaseAdmin: db.client, supabase: db.client, getUserClient: () => db.client };
});

import hrmsSelfRouter from '../src/routes/hrmsSelf.routes';
import { errorHandler } from '../src/middleware/errorHandler';
import type { HrmsFakeDb, Row } from './helpers/hrmsFakeDb';
import { ACCOUNT, IDS, MASTER, OTHER_ORG, PANS, seedCompany, seedEmployee, uid } from './helpers/hrmsPayrollScenario';
import { maskAccountNumber, maskPan } from '../src/lib/hrmsCrypto';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fake = (require('../src/lib/supabase') as { __db: HrmsFakeDb }).__db;

/** The signed-in person. An ordinary field executive, NOT the master admin. */
const BELA_LOGIN = uid(71, 'c');
const CHITRA_LOGIN = uid(72, 'c');
let user: any = { id: BELA_LOGIN, org_id: MASTER.org_id, email: 'bela@acme.test', name: 'Bela Rao', role: 'field_executive' };

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use((req: any, _res, next) => { req.user = user; next(); });
app.use('/my/hrms', hrmsSelfRouter);
app.use(errorHandler);
const api = () => request(app);
const P = '/my/hrms';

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
const serialised = (v: unknown) => JSON.stringify(v);

const MONTH = '2026-10';
const stamp = { created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z' };

function seedLogin(id: string, name: string, email: string) {
  (fake.tables.users ??= []).push({
    id, org_id: MASTER.org_id, client_id: null, name, email, mobile: null, employee_id: null,
    role: 'field_executive', is_active: true, joined_date: null, deleted_at: null, ...stamp,
  });
}

/** A pay run plus one payslip in it, for a given employee. */
function seedRun(runId: string, status: string, employeeId: string, slipId: string, over: Row = {}) {
  (fake.tables.hrms_pay_runs ??= []).push({
    id: runId, org_id: MASTER.org_id, client_id: null, entity_id: IDS.ENT, month: MONTH, type: 'regular', status, ...stamp,
  });
  (fake.tables.hrms_payslips ??= []).push({
    id: slipId, org_id: MASTER.org_id, client_id: null, run_id: runId, employee_id: employeeId, month: MONTH,
    position: 0, days_in_month: 31, paid_days: 31, lop_days: 0, overtime_hours: 0,
    earnings: [{ code: 'basic', label: 'Basic', amount: 30000 }],
    deductions: [{ code: 'pf', label: 'Provident fund', amount: 1800 }],
    employer: [{ code: 'pf', label: 'Provident fund', amount: 1800 }], reimbursements: [],
    gross: 45000, total_deductions: 1800, net: 43200, employer_cost: 46800, wages: {}, warnings: [], ...stamp, ...over,
  });
}

let bela: Row;
let chitra: Row;
beforeAll(() => { process.env.HRMS_DATA_KEY = 'api-test-hrms-data-key-0123456789abcdef'; });
beforeEach(() => {
  fake.reset();
  user = { id: BELA_LOGIN, org_id: MASTER.org_id, email: 'bela@acme.test', name: 'Bela Rao', role: 'field_executive' };
  seedCompany(fake);
  seedLogin(BELA_LOGIN, 'Bela Rao', 'bela@acme.test');
  seedLogin(CHITRA_LOGIN, 'Chitra S', 'chitra@acme.test');

  bela = seedEmployee(fake, {
    code: 'EMP-9001', first_name: 'Bela', last_name: 'Rao', email: 'bela@acme.test', mobile: '9876500001',
    location_id: IDS.LOC_MUM, join_date: '2024-04-01', status: 'active', uan: '100200300401', pf_member: true,
    aadhaar_last4: '5678', pan: PANS.bela,
    bank: { accountHolder: 'Bela Rao', accountNumber: ACCOUNT.bela, ifsc: 'ICIC0004321', bankName: 'ICICI Bank', accountType: 'savings' as const },
  });
  bela.user_id = BELA_LOGIN;

  chitra = seedEmployee(fake, { code: 'EMP-9002', first_name: 'Chitra', last_name: 'S', email: 'chitra@acme.test', join_date: '2024-04-01' });
  chitra.user_id = CHITRA_LOGIN;

  for (const level of ['error', 'warn'] as const) jest.spyOn(logger, level).mockImplementation((() => undefined) as never);
});
afterEach(() => { jest.restoreAllMocks(); });

describe('who am I', () => {
  it('answers about the signed-in person, resolved from the token', async () => {
    const r = ok(await api().get(`${P}/profile`));
    expect(r).toMatchObject({ id: String(bela.id), code: 'EMP-9001', name: 'Bela Rao', location: 'Mumbai', status: 'active' });
  });

  it('switching logins switches whose record comes back', async () => {
    expect(ok(await api().get(`${P}/profile`)).code).toBe('EMP-9001');
    user = { id: CHITRA_LOGIN, org_id: MASTER.org_id, email: 'chitra@acme.test', name: 'Chitra S', role: 'field_executive' };
    expect(ok(await api().get(`${P}/profile`)).code).toBe('EMP-9002');
  });

  it('takes no id: there is no path or parameter that could name someone else', async () => {
    // No endpoint accepts an employee id, and passing one changes nothing.
    const r = ok(await api().get(`${P}/profile?employee_id=${chitra.id}`));
    expect(r.code).toBe('EMP-9001');
    expect((await api().get(`${P}/profile/${chitra.id}`)).status).toBe(404);
    expect((await api().get(`${P}/employees/${chitra.id}`)).status).toBe(404);
  });

  it('tells an unlinked login what to do instead of showing a blank screen', async () => {
    user = { id: uid(73, 'c'), org_id: MASTER.org_id, email: 'nobody@acme.test', name: 'Nobody', role: 'field_executive' };
    refused(await api().get(`${P}/profile`), 404, 'NOT_LINKED',
      'Your login is not linked to an employee record yet. Ask HR to link it.');
    refused(await api().get(`${P}/bootstrap`), 404, 'NOT_LINKED');
    refused(await api().get(`${P}/payslips`), 404, 'NOT_LINKED');
  });

  it('refuses a request with nobody signed in', async () => {
    user = { org_id: MASTER.org_id, email: 'x@acme.test', name: 'X', role: 'field_executive' };   // no id
    refused(await api().get(`${P}/profile`), 401, 'UNAUTHORIZED', 'Sign in to see your own records.');
  });

  it('another org\'s employee record is not mine, even on the same login id', async () => {
    const foreign = seedEmployee(fake, { code: 'EMP-9003', first_name: 'Elsewhere', email: 'e@other.test' }, OTHER_ORG);
    foreign.user_id = BELA_LOGIN;
    // Still my own org's record, not theirs.
    expect(ok(await api().get(`${P}/profile`)).code).toBe('EMP-9001');
  });
});

describe('identity documents', () => {
  it('masks my PAN and bank account, and never sends the real values', async () => {
    const r = ok(await api().get(`${P}/profile`));
    // Derived from the fixture, not hard-coded: the assertion is "masked", not "this particular string".
    expect(r.pan_masked).toBe(maskPan(PANS.bela));
    expect(r.pan_masked).toMatch(/^X{6}\w{4}$/);
    expect(r.pan_on_file).toBe(true);
    expect(r.bank_account_masked).toBe(maskAccountNumber(ACCOUNT.bela));
    expect(r.bank_account_masked).toMatch(/^•+\d{4}$/);
    expect(r.bank_on_file).toBe(true);
    expect(r.aadhaar_shown).toBe('XXXX XXXX 5678');
    expect(r.bank_ifsc).toBe('ICIC0004321');
    expect(r.masked_notice).toContain('shown masked');

    const body = serialised(r);
    expect(body).not.toContain(PANS.bela);
    expect(body).not.toContain(ACCOUNT.bela);
    // And no encrypted payload leaks either.
    expect(body).not.toContain('h1:');
  });

  it('masks them in the bootstrap too, which is the call an app actually makes', async () => {
    const r = ok(await api().get(`${P}/bootstrap`));
    const body = serialised(r);
    expect(body).not.toContain(PANS.bela);
    expect(body).not.toContain(ACCOUNT.bela);
    expect(r.profile.pan_masked).toBe(maskPan(PANS.bela));
  });

  it('has no reveal endpoint of its own', async () => {
    expect((await api().post(`${P}/profile/reveal`).send({ field: 'pan', reason: 'mine' })).status).toBe(404);
    expect((await api().get(`${P}/profile/pan`)).status).toBe(404);
  });
});

describe('my payslips', () => {
  it('shows a frozen and a paid payslip, newest month first', async () => {
    seedRun(uid(81, 'f'), 'frozen', String(bela.id), uid(91, 'f'), { month: '2026-09' });
    seedRun(uid(82, 'f'), 'paid', String(bela.id), uid(92, 'f'), { month: MONTH });
    const r = ok(await api().get(`${P}/payslips`));
    expect((r.payslips as Row[]).map((p) => p.month)).toEqual([MONTH, '2026-09']);
    expect(r.payslips[0]).toMatchObject({ gross: 45000, net: 43200, total_deductions: 1800 });
  });

  it('hides a payslip whose run is still being worked on', async () => {
    seedRun(uid(83, 'f'), 'draft', String(bela.id), uid(93, 'f'));
    seedRun(uid(84, 'f'), 'computed', String(bela.id), uid(94, 'f'), { month: '2026-09' });
    const r = ok(await api().get(`${P}/payslips`));
    expect(r.payslips).toEqual([]);
    expect(r.note).toBe('No payslip has been finalised for you yet.');
    // And fetching one directly is a 404, not a preview.
    refused(await api().get(`${P}/payslips/${uid(93, 'f')}`), 404, 'NOT_FOUND', 'That payslip was not found.');
  });

  it('a colleague\'s payslip reads exactly like one that does not exist', async () => {
    seedRun(uid(85, 'f'), 'paid', String(chitra.id), uid(95, 'f'));
    const mine = await api().get(`${P}/payslips`);
    expect(ok(mine).payslips).toEqual([]);

    const theirs = await api().get(`${P}/payslips/${uid(95, 'f')}`);
    const nonsense = await api().get(`${P}/payslips/${uid(96, 'f')}`);
    refused(theirs, 404, 'NOT_FOUND', 'That payslip was not found.');
    refused(nonsense, 404, 'NOT_FOUND', 'That payslip was not found.');
    // Identical, so neither existence nor ownership leaks.
    expect(theirs.body).toEqual(nonsense.body);
  });

  it('returns one payslip with its lines', async () => {
    seedRun(uid(86, 'f'), 'paid', String(bela.id), uid(97, 'f'));
    const r = ok(await api().get(`${P}/payslips/${uid(97, 'f')}`));
    expect(r).toMatchObject({ month: MONTH, gross: 45000, net: 43200, employer_cost: 46800 });
    expect(r.run).toMatchObject({ status: 'paid' });
    expect(r.earnings[0]).toMatchObject({ code: 'basic', amount: 30000 });
    expect(r.deductions[0]).toMatchObject({ code: 'pf', amount: 1800 });
    expect(r.employee).toMatchObject({ code: 'EMP-9001', name: 'Bela Rao' });
  });

  it('a malformed payslip id is the same 404, not a validation leak', async () => {
    refused(await api().get(`${P}/payslips/not-an-id`), 404, 'NOT_FOUND', 'That payslip was not found.');
  });
});

describe('my attendance', () => {
  it('shows the accepted payroll figures beside my own check-ins', async () => {
    (fake.tables.hrms_attendance ??= []).push({
      id: uid(101, 'f'), org_id: MASTER.org_id, client_id: null, employee_id: String(bela.id), month: MONTH,
      days_in_month: 31, present_days: 25, paid_leave_days: 1, weekly_offs: 4, holidays: 1, lop_days: 0,
      overtime_hours: 2, locked: false, ...stamp,
    });
    (fake.tables.attendance ??= []).push({
      id: uid(111, 'b'), user_id: BELA_LOGIN, org_id: MASTER.org_id, client_id: null, date: `${MONTH}-01`,
      status: 'checked_out', working_minutes: 510, checkin_at: `${MONTH}-01T04:00:00.000Z`,
      checkout_at: `${MONTH}-01T12:30:00.000Z`, is_regularised: false, leave_request_id: null,
      break_minutes: 0, total_hours: null, notes: null, zone_id: null, activity_id: null, ...stamp,
    });

    const r = ok(await api().get(`${P}/attendance?month=${MONTH}`));
    expect(r.payroll).toMatchObject({ present_days: 25, paid_leave_days: 1, overtime_hours: 2, locked: false });
    expect(r.payroll_note).toContain('can still change before payroll runs');
    expect(r.days).toHaveLength(1);
    expect(r.days[0]).toMatchObject({ date: `${MONTH}-01`, status: 'checked_out', working_minutes: 510 });
    expect(r.source).toMatchObject({ read_only: true });
  });

  it('says plainly when no payroll figure has been accepted yet', async () => {
    const r = ok(await api().get(`${P}/attendance?month=${MONTH}`));
    expect(r.payroll).toBeNull();
    expect(r.payroll_note).toContain('Nobody has accepted a payroll figure for this month yet');
  });

  it('says a locked month is the one payroll used', async () => {
    (fake.tables.hrms_attendance ??= []).push({
      id: uid(102, 'f'), org_id: MASTER.org_id, client_id: null, employee_id: String(bela.id), month: MONTH,
      days_in_month: 31, present_days: 26, paid_leave_days: 0, weekly_offs: 4, holidays: 1, lop_days: 0,
      overtime_hours: 0, locked: true, ...stamp,
    });
    const r = ok(await api().get(`${P}/attendance?month=${MONTH}`));
    expect(r.payroll.locked).toBe(true);
    expect(r.payroll_note).toBe('These are the figures payroll has used for this month.');
  });

  it('never shows a colleague\'s check-ins', async () => {
    (fake.tables.attendance ??= []).push({
      id: uid(112, 'b'), user_id: CHITRA_LOGIN, org_id: MASTER.org_id, client_id: null, date: `${MONTH}-02`,
      status: 'checked_out', working_minutes: 480, checkin_at: null, checkout_at: null, is_regularised: false,
      leave_request_id: null, break_minutes: 0, total_hours: null, notes: null, zone_id: null, activity_id: null, ...stamp,
    });
    const r = ok(await api().get(`${P}/attendance?month=${MONTH}`));
    expect(r.days).toEqual([]);
  });

  it('refuses a malformed month', async () => {
    refused(await api().get(`${P}/attendance?month=2026-13`), 400, 'VALIDATION', 'Use a month like 2026-11.');
    refused(await api().get(`${P}/attendance?month=last-month`), 400, 'VALIDATION', 'Use a month like 2026-11.');
  });
});

describe('my leave', () => {
  it('lists the org\'s leave types with my balance, and says where the figure came from', async () => {
    (fake.tables.hrms_leave_types ??= []).push(
      { id: uid(121, 'f'), org_id: MASTER.org_id, client_id: null, code: 'CL', name: 'Casual leave', paid: true, ...stamp },
      { id: uid(122, 'f'), org_id: MASTER.org_id, client_id: null, code: 'LWP', name: 'Leave without pay', paid: false, ...stamp },
    );
    (fake.tables.hrms_leave_balances ??= []).push({
      id: uid(131, 'f'), org_id: MASTER.org_id, client_id: null, employee_id: String(bela.id),
      leave_type_id: uid(121, 'f'), year: Number(new Date().toISOString().slice(0, 4)),
      opening: 6, accrued: 6, used: 2, balance: 10, ...stamp,
    });

    const r = ok(await api().get(`${P}/leave`));
    const byCode = Object.fromEntries((r.balances as Row[]).map((b) => [b.code, b]));
    expect(byCode.CL).toMatchObject({ balance: 10, used: 2, on_file: true, paid: true });
    expect(byCode.LWP).toMatchObject({ balance: 0, on_file: false, paid: false });
    expect(r.source).toBe('hrms');
  });

  it('explains a zero rather than implying the person has no leave', async () => {
    const r = ok(await api().get(`${P}/leave`));
    expect(r.balances).toEqual([]);
    expect(r.note).toContain('If you apply for leave through the field app, your balance there is the one in use.');
  });
});

describe('the app home call', () => {
  it('returns everything a home screen needs in one request', async () => {
    seedRun(uid(87, 'f'), 'paid', String(bela.id), uid(98, 'f'));
    const r = ok(await api().get(`${P}/bootstrap`));
    expect(r).toMatchObject({ linked: true, employee_id: String(bela.id) });
    expect(r.profile.code).toBe('EMP-9001');
    expect(r.attendance.month).toMatch(/^\d{4}-\d{2}$/);
    expect(r.payslips).toHaveLength(1);
    expect(r.server_time).toBeTruthy();
  });

  it('is never cached: a payslip must not sit in a shared phone\'s cache', async () => {
    for (const path of ['/bootstrap', '/profile', '/payslips', '/attendance', '/leave']) {
      const res = await api().get(`${P}${path}`);
      expect(res.headers['cache-control']).toBe('no-store');
    }
  });
});
