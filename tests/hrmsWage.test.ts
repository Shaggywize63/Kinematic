/**
 * HRMS phase 17 (Wage access on the server), driven over HTTP through the real router and services against the
 * in-memory PostgREST double (tests/helpers/hrmsFakeDb.ts).
 *
 * This is the first workforce slice that MOVES MONEY: an approval creates a real advance in hrms_loans and the next
 * payroll run recovers it. So the rules this exists to pin are the ones that would cost someone money if they broke:
 *   - the available figure is the SERVER's, worked out from the payslip, the days actually paid for, the recoveries
 *     already due and the policy share — and it is RE-WORKED AT APPROVAL, so a request that stopped being affordable
 *     between asking and approving is refused;
 *   - a request cannot count against itself at approval (its own pending row is left out of the check);
 *   - approving creates exactly one advance, for the amount plus the fee, recovered in the right payroll month, and
 *     the next month's instead when this month's run is already frozen;
 *   - someone on notice, outside the eligible group, too new, without a structure or without a bank account is
 *     refused in the dashboard's own words;
 *   - the monthly request limit counts pending and approved requests, and a cancelled one gives the slot back.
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
import { DEFAULT_POLICY, ROUND_TO, todayIst } from '../src/services/hrms/wage/engine';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fake = (require('../src/lib/supabase') as { __db: HrmsFakeDb }).__db;

let user: any = MASTER;
const app = express();
app.use(express.json({ limit: '5mb' }));
app.use((req: any, _res, next) => { req.user = user; next(); });
app.use('/hrms', hrmsRouter);
const api = () => request(app);
const P = '/hrms/wage';
const UNKNOWN = '99999999-9999-4999-8999-999999999999';
const TODAY = todayIst();
const MONTH = TODAY.slice(0, 7);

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
const standing = async (employeeId: string): Promise<Row> => ok(await api().get(`${P}/standing/${employeeId}`));
const ask = async (employeeId: string, amount: number, note?: string): Promise<Row> =>
  ok(await api().post(`${P}/requests`).send({ employee_id: employeeId, amount, ...(note ? { note } : {}) }));

/** Aarav: permanent, joined 2024, ₹12L CTC with a structure and a bank account — the straightforward case. */
const AARAV = () => String(people.aarav!.id);

/**
 * A request size that always fits, twice over, however far into the month the suite runs: earned-to-date grows with
 * the days paid for, so a hard-coded figure would pass on the 20th and fail on the 1st.
 */
async function unit(employeeId = AARAV()): Promise<number> {
  const avail = Number((await standing(employeeId)).available);
  return Math.max(DEFAULT_POLICY.minAmount, Math.floor(avail / 3 / ROUND_TO) * ROUND_TO);
}

/** An ordinary loan already being recovered from this month's payroll, which lowers what is available. */
function plantLoan(employeeId: string, principal: number, emi: number, startMonth = MONTH, recovered = 0): string {
  const id = `11110000-0000-4000-8000-${String(principal).padStart(12, '0')}`;
  (fake.tables.hrms_loans ??= []).push({
    id, org_id: MASTER.org_id, client_id: null, employee_id: employeeId, kind: 'loan',
    principal, emi, start_month: startMonth, recovered, note: null,
    created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
  });
  return id;
}

/** Days of lost pay in this month's attendance, which lowers the earned-to-date figure. */
function plantLop(employeeId: string, lopDays: number): void {
  (fake.tables.hrms_attendance ??= []).push({
    id: `22220000-0000-4000-8000-${employeeId.slice(-12)}`, org_id: MASTER.org_id, client_id: null,
    employee_id: employeeId, month: MONTH, days_in_month: 30, present_days: 30 - lopDays,
    paid_leave_days: 0, weekly_offs: 0, holidays: 0, lop_days: lopDays, overtime_hours: 0, locked: false,
  });
}

/** A frozen regular run for the entity this month, which pushes recovery to next month. */
function plantFrozenRun(month = MONTH): void {
  (fake.tables.hrms_pay_runs ??= []).push({
    id: `33330000-0000-4000-8000-00000000000${month.slice(-1)}`, org_id: MASTER.org_id, client_id: null,
    entity_id: IDS.ENT, month, type: 'regular', status: 'frozen',
    created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
  });
}

const loansOf = (employeeId: string): Row[] => (fake.tables.hrms_loans ?? []).filter((l) => l.employee_id === employeeId);

describe('bootstrap', () => {
  it('creates the policy once from the product defaults and starts with no requests', async () => {
    const b = await boot();
    expect(b.policy).toEqual({
      max_share_pct: DEFAULT_POLICY.maxSharePct,
      monthly_request_limit: DEFAULT_POLICY.monthlyRequestLimit,
      fee: DEFAULT_POLICY.fee,
      min_tenure_months: DEFAULT_POLICY.minTenureMonths,
      eligible_types: DEFAULT_POLICY.eligibleTypes,
      min_amount: DEFAULT_POLICY.minAmount,
    });
    expect(b.requests).toEqual([]);
    expect(b.today).toBe(TODAY);

    await boot();
    expect(fake.tables.hrms_wage_policy).toHaveLength(1);
  });

  it('gives a standing for each person who could be asked about, and a summary', async () => {
    const b = await boot();
    expect(b.standings.length).toBeGreaterThan(0);
    const mine = b.standings.find((s: Row) => s.employee_id === AARAV());
    expect(mine).toMatchObject({ month: MONTH, eligible: true });
    expect(Number(mine.available)).toBeGreaterThan(0);
    expect(b.summary).toMatchObject({ pending: 0, approved_this_month: 0, outstanding: 0 });
  });

  it('is closed to anyone but the master caller', async () => {
    user = { ...MASTER, email: 'someone@example.com', is_master_admin: false, role: 'super_admin' };
    refused(await api().get(`${P}/bootstrap`), 403, 'FORBIDDEN', 'HRMS is not available for your account');
  });
});

describe('the policy', () => {
  it('saves one and checks every field with the dashboard\'s words', async () => {
    const good = { max_share_pct: 40, monthly_request_limit: 3, fee: 50, min_tenure_months: 6, eligible_types: ['permanent'], min_amount: 1000 };
    expect(ok(await api().post(`${P}/policy`).send(good))).toEqual(good);
    expect((await boot()).policy).toEqual(good);

    const cases: Array<[Row, string]> = [
      [{ max_share_pct: 0 }, 'Enter a share from 1 to 100.'],
      [{ max_share_pct: 101 }, 'Enter a share from 1 to 100.'],
      [{ monthly_request_limit: 0 }, 'Enter a whole number from 1 to 10.'],
      [{ fee: 1001 }, 'Enter a fee from 0 to 1,000 rupees.'],
      [{ min_tenure_months: 61 }, 'Enter whole months from 0 to 60.'],
      [{ eligible_types: [] }, 'Pick at least one group.'],
      [{ min_amount: 150 }, `Enter a multiple of ${ROUND_TO}, at least ${ROUND_TO}.`],
    ];
    for (const [over, message] of cases) {
      refused(await api().post(`${P}/policy`).send({ ...good, ...over }), 400, 'VALIDATION', message);
    }
    expect((await boot()).policy).toEqual(good);   // nothing was written by a refused save
  });
});

describe('what a person may draw', () => {
  it('works the figure out from the payslip, the days paid for and the policy share', async () => {
    const s = await standing(AARAV());
    const dim = Number(s.days_in_month);
    const elapsed = Number(s.days_elapsed);
    expect(elapsed).toBe(Math.min(dim, Number(TODAY.slice(8, 10))));
    expect(Number(s.net)).toBeGreaterThan(0);
    // earned = net x paid days / days in month, and the cap is the policy share rounded down to 100.
    expect(Number(s.earned)).toBe(Math.round((Number(s.net) * Number(s.paid_days)) / dim));
    expect(Number(s.cap)).toBe(Math.floor((Number(s.after_recoveries) * DEFAULT_POLICY.maxSharePct) / 100 / ROUND_TO) * ROUND_TO);
    expect(Number(s.available)).toBe(Number(s.cap));
  });

  it('takes days of lost pay out of what has been earned', async () => {
    const before = await standing(AARAV());
    plantLop(AARAV(), 5);
    const after = await standing(AARAV());
    expect(Number(after.unpaid_days)).toBe(Math.min(Number(before.days_elapsed), 5));
    expect(Number(after.earned)).toBeLessThan(Number(before.earned));
    expect(Number(after.available)).toBeLessThanOrEqual(Number(before.available));
  });

  it('takes off the loan recoveries this month\'s payroll will already make', async () => {
    const before = await standing(AARAV());
    plantLoan(AARAV(), 60_000, 5_000);
    const after = await standing(AARAV());
    expect(Number(after.recoveries_due)).toBe(5_000);
    expect(Number(after.after_recoveries)).toBe(Math.max(0, Number(after.earned) - 5_000));
    expect(Number(after.available)).toBeLessThan(Number(before.available));
  });

  it('says plainly why someone is not eligible', async () => {
    // On notice.
    const onNotice = fake.tables.hrms_employees!.find((e) => e.first_name === 'Esha')!;
    onNotice.status = 'on_notice';
    expect((await standing(String(onNotice.id))).reasons).toContain('On notice. Wage access is for people who are staying.');

    // Outside the eligible group (Chitra is daily wage).
    const chitra = fake.tables.hrms_employees!.find((e) => e.first_name === 'Chitra')!;
    expect((await standing(String(chitra.id))).reasons).toContain('Daily wage employees are not in the eligible group.');

    // No bank account on file (Dev is paid in cash).
    const dev = fake.tables.hrms_employees!.find((e) => e.first_name === 'Dev')!;
    expect((await standing(String(dev.id))).reasons).toContain('No bank account on file to pay into.');

    // Too new.
    const newJoiner = fake.tables.hrms_employees!.find((e) => e.first_name === 'Gus')!;
    newJoiner.join_date = TODAY;
    newJoiner.status = 'active';
    expect((await standing(String(newJoiner.id))).reasons.join(' ')).toMatch(/Joined 0 months ago\. The policy asks for 3\./);

    // All of them have nothing available.
    for (const id of [onNotice.id, chitra.id, dev.id, newJoiner.id]) {
      expect(Number((await standing(String(id))).available)).toBe(0);
    }
  });

  it('404s an unknown person', async () => {
    refused(await api().get(`${P}/standing/${UNKNOWN}`), 404, 'NOT_FOUND', 'This person was not found.');
  });
});

describe('raising a request', () => {
  it('records one as pending, for the server\'s month', async () => {
    const s = await standing(AARAV());
    const r = await ask(AARAV(), Number(s.available), 'School fees');
    expect(r).toMatchObject({
      employee_id: AARAV(), month: MONTH, amount: Number(s.available), status: 'pending',
      requested_on: TODAY, note: 'School fees', loan_id: null, recover_in: null, decided_by: null,
    });
  });

  it('refuses an amount above what is available, naming both figures', async () => {
    const s = await standing(AARAV());
    const over = Number(s.available) + ROUND_TO;
    refused(
      await api().post(`${P}/requests`).send({ employee_id: AARAV(), amount: over }),
      400, 'VALIDATION', new RegExp(`is more than the .* available now`),
    );
    expect((await boot()).requests).toEqual([]);
  });

  it('refuses an amount under the minimum, or off the step', async () => {
    refused(await api().post(`${P}/requests`).send({ employee_id: AARAV(), amount: 400 }), 400, 'VALIDATION', 'The smallest request is ₹500.');
    refused(await api().post(`${P}/requests`).send({ employee_id: AARAV(), amount: 1_550 }), 400, 'VALIDATION', 'Use multiples of ₹100.');
  });

  it('refuses someone who is not eligible, with their own reason', async () => {
    const chitra = fake.tables.hrms_employees!.find((e) => e.first_name === 'Chitra')!;
    refused(
      await api().post(`${P}/requests`).send({ employee_id: String(chitra.id), amount: 1_000 }),
      400, 'VALIDATION', 'Daily wage employees are not in the eligible group.',
    );
  });

  it('counts pending requests against the monthly limit, and a cancellation gives the slot back', async () => {
    const amount = await unit();
    const first = await ask(AARAV(), amount);
    const second = await ask(AARAV(), amount);
    refused(
      await api().post(`${P}/requests`).send({ employee_id: AARAV(), amount }),
      400, 'VALIDATION', new RegExp(`Already used 2 of ${DEFAULT_POLICY.monthlyRequestLimit} requests`),
    );

    expect(ok(await api().post(`${P}/requests/${second.id}/cancel`))).toMatchObject({ status: 'cancelled', decided_by: 'The employee', decided_on: TODAY });
    expect(await ask(AARAV(), amount)).toMatchObject({ status: 'pending' });
    expect(first.id).toBeTruthy();
  });
});

describe('deciding a request', () => {
  it('declines with a reason the person can read, and insists on one', async () => {
    const r = await ask(AARAV(), 1_000);
    refused(await api().post(`${P}/requests/${r.id}/decline`).send({ reason: 'no' }), 400, 'VALIDATION', 'Give the person a reason, in a few words.');
    const d = ok(await api().post(`${P}/requests/${r.id}/decline`).send({ reason: 'Already drawn twice this quarter.' }));
    expect(d).toMatchObject({ status: 'declined', reason: 'Already drawn twice this quarter.', decided_by: MASTER.name, decided_on: TODAY });
    refused(await api().post(`${P}/requests/${r.id}/decline`).send({ reason: 'Already drawn twice this quarter.' }), 400, 'VALIDATION', 'Only a waiting request can be declined.');
  });

  it('approves, creating one advance for the amount plus the fee, recovered this month', async () => {
    ok(await api().post(`${P}/policy`).send({
      max_share_pct: 50, monthly_request_limit: 2, fee: 100, min_tenure_months: 3, eligible_types: ['permanent', 'fixed_term'], min_amount: 500,
    }));
    const amount = await unit();
    const r = await ask(AARAV(), amount);
    expect(r.fee).toBe(100);
    const before = loansOf(AARAV()).length;

    const res = ok(await api().post(`${P}/requests/${r.id}/approve`).send({ remark: 'Approved on the usual terms.' }));
    expect(res.request).toMatchObject({ status: 'approved', decided_by: MASTER.name, decided_on: TODAY, recover_in: MONTH, reason: 'Approved on the usual terms.' });
    expect(res.loan_id).toBeTruthy();

    const loans = loansOf(AARAV());
    expect(loans).toHaveLength(before + 1);
    const loan = loans.find((l) => String(l.id) === String(res.loan_id))!;
    // The advance is the amount plus the fee, recovered in ONE deduction.
    expect(loan).toMatchObject({ kind: 'advance', principal: amount + 100, emi: amount + 100, start_month: MONTH, recovered: 0 });
    expect(String(loan.note)).toContain('Wage access');

    refused(await api().post(`${P}/requests/${r.id}/approve`).send({}), 400, 'VALIDATION', 'Only a waiting request can be approved.');
  });

  it('recovers from next month when this month\'s run is already frozen', async () => {
    plantFrozenRun();
    const r = await ask(AARAV(), 1_000);
    const res = ok(await api().post(`${P}/requests/${r.id}/approve`).send({}));
    const next = `${MONTH.slice(0, 4)}-${String(Number(MONTH.slice(5, 7)) + 1).padStart(2, '0')}`;
    const expected = Number(MONTH.slice(5, 7)) === 12 ? `${Number(MONTH.slice(0, 4)) + 1}-01` : next;
    expect(res.request.recover_in).toBe(expected);
    expect(loansOf(AARAV()).find((l) => String(l.id) === String(res.loan_id))!.start_month).toBe(expected);
  });

  /**
   * The rule this phase exists for. The request was affordable when it was raised; by the time it is approved a loan
   * has appeared that eats the available figure. The approval must refuse — and no advance may be created.
   */
  it('re-works the arithmetic at approval and refuses what is no longer affordable', async () => {
    const s = await standing(AARAV());
    const r = await ask(AARAV(), Number(s.available));

    // A big loan lands in between: this month's payroll will now recover far more than was earned.
    plantLoan(AARAV(), 2_000_000, 1_000_000);

    const before = loansOf(AARAV()).length;
    refused(
      await api().post(`${P}/requests/${r.id}/approve`).send({}),
      400, 'VALIDATION', /Nothing is available to draw right now\.|is more than the/,
    );
    expect(loansOf(AARAV())).toHaveLength(before);                       // no advance was created
    expect((await boot()).requests[0]).toMatchObject({ status: 'pending' });  // still waiting
  });

  it('refuses at approval someone who has since gone on notice', async () => {
    const r = await ask(AARAV(), 1_000);
    const aarav = fake.tables.hrms_employees!.find((e) => String(e.id) === AARAV())!;
    aarav.status = 'on_notice';
    refused(
      await api().post(`${P}/requests/${r.id}/approve`).send({}),
      400, 'VALIDATION', 'On notice. Wage access is for people who are staying.',
    );
    expect(loansOf(AARAV())).toHaveLength(0);
  });

  /** A request must not count against itself: its own pending row is left out of the approval check. */
  it('does not let a request block its own approval through the monthly limit', async () => {
    ok(await api().post(`${P}/policy`).send({
      max_share_pct: 50, monthly_request_limit: 1, fee: 0, min_tenure_months: 3, eligible_types: ['permanent', 'fixed_term'], min_amount: 500,
    }));
    const r = await ask(AARAV(), 1_000);
    // With a limit of one, the pending request itself uses the only slot. Approving it must still work.
    const res = ok(await api().post(`${P}/requests/${r.id}/approve`).send({}));
    expect(res.request.status).toBe('approved');
    expect(res.loan_id).toBeTruthy();
  });

  it('counts an approved draw against what is left, so a second one cannot exceed the cap', async () => {
    const s = await standing(AARAV());
    const half = Math.floor(Number(s.available) / 2 / ROUND_TO) * ROUND_TO;
    const r = await ask(AARAV(), half);
    ok(await api().post(`${P}/requests/${r.id}/approve`).send({}));

    const after = await standing(AARAV());
    expect(Number(after.drawn)).toBe(half);
    // The advance itself is a wage-access loan, so it must NOT also be counted as a recovery due.
    expect(Number(after.recoveries_due)).toBe(0);
    expect(Number(after.available)).toBe(Math.max(0, Number(after.cap) - half));
  });

  it('404s an unknown request', async () => {
    refused(await api().post(`${P}/requests/${UNKNOWN}/approve`).send({}), 404, 'NOT_FOUND', 'That request no longer exists.');
    refused(await api().post(`${P}/requests/${UNKNOWN}/cancel`), 404, 'NOT_FOUND', 'That request no longer exists.');
  });
});

describe('the summary', () => {
  it('counts what is waiting, what was approved this month and what is still to be recovered', async () => {
    const amount = await unit();
    const a = await ask(AARAV(), amount);
    const res = ok(await api().post(`${P}/requests/${a.id}/approve`).send({}));
    const b = await ask(AARAV(), amount);

    const boots = await boot();
    expect(boots.summary).toMatchObject({ pending: 1, approved_this_month: amount, outstanding: amount, requests_this_month: 2 });
    expect(b.status).toBe('pending');
    expect(res.loan_id).toBeTruthy();
  });
});

describe('tenant scoping', () => {
  it('ignores another org\'s rows entirely', async () => {
    fake.tables.hrms_wage_requests = [{
      id: 'ee000000-0000-4000-8000-000000000001', org_id: OTHER_ORG, client_id: null, employee_id: AARAV(),
      month: MONTH, amount: 9_999, fee: 0, status: 'pending', requested_on: TODAY,
      note: null, decided_by: null, decided_on: null, reason: null, loan_id: null, recover_in: null,
      created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    }];
    expect((await boot()).requests).toEqual([]);
    refused(await api().post(`${P}/requests/ee000000-0000-4000-8000-000000000001/approve`).send({}), 404, 'NOT_FOUND', 'That request no longer exists.');
  });

  it('writes every row in the caller\'s own org with no client id', async () => {
    user = { ...MASTER, client_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' };
    const r = await ask(AARAV(), 1_000);
    ok(await api().post(`${P}/requests/${r.id}/approve`).send({}));
    ok(await api().post(`${P}/policy`).send({
      max_share_pct: 40, monthly_request_limit: 2, fee: 0, min_tenure_months: 3, eligible_types: ['permanent'], min_amount: 500,
    }));

    for (const table of ['hrms_wage_policy', 'hrms_wage_requests', 'hrms_wage_log']) {
      const rows = fake.tables[table] ?? [];
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) expect({ table, org: row.org_id, client: row.client_id }).toEqual({ table, org: MASTER.org_id, client: null });
    }
    // The advance it created is the caller's org too.
    for (const l of loansOf(AARAV())) expect({ org: l.org_id, client: l.client_id }).toEqual({ org: MASTER.org_id, client: null });
  });
});

describe('the activity log', () => {
  it('records each change, newest first, naming who did it', async () => {
    const amount = await unit();
    const a = await ask(AARAV(), amount);
    ok(await api().post(`${P}/requests/${a.id}/approve`).send({}));
    const b = await ask(AARAV(), amount);
    ok(await api().post(`${P}/requests/${b.id}/decline`).send({ reason: 'Enough drawn for this month.' }));

    const entries = (await boot()).log;
    expect(entries.map((e: Row) => e.action)).toEqual([
      'Request declined', 'Request raised', 'Request approved', 'Request raised',
    ]);
    expect(entries.every((e: Row) => e.by === MASTER.name)).toBe(true);
    expect(entries.find((e: Row) => e.action === 'Request approved').detail).toBe(`${amount}, recovered in ${MONTH}`);
  });

  it('does not fail a change because the log line could not be written', async () => {
    fake.fails.push({ table: 'hrms_wage_log', op: 'insert', error: { message: 'log is down' }, times: 1 });
    expect(await ask(AARAV(), 1_000)).toMatchObject({ status: 'pending' });
  });
});
