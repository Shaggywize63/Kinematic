/**
 * HRMS ↔ FIELD FORCE, phase 21: deriving payroll attendance from field-force check-ins, driven over HTTP through the
 * real router and services against the in-memory PostgREST double (tests/helpers/hrmsFakeDb.ts).
 *
 * This decides what people are PAID, from data captured in another module, so the rules pinned here are:
 *
 *   - A DAY NOBODY RECORDED IS NOT EVIDENCE OF ABSENCE. A working day with no row comes back as `unaccounted`,
 *     counted neither way, and accepting is REFUSED until a human says how to treat it. No default anywhere.
 *   - FIELD FORCE IS NEVER WRITTEN TO. Deriving and accepting leave `attendance` byte-for-byte alone.
 *   - A DERIVE WRITES NOTHING AT ALL, including hrms_attendance.
 *   - AN OPEN DAY IS NOT PRESENT AND NOT ABSENT — it has no hours yet.
 *   - THE FIGURES ARE THE SERVER'S: the accept body carries no figures, so a stale screen cannot write a month.
 *   - A LOCKED MONTH IS REFUSED.
 *   - Status mapping, half days, overtime above a full day, holidays by state (optional ones excluded), the weekly
 *     off from the client's own rules, and the employment window (before joining / after leaving).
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
import { IDS, MASTER, OTHER_ORG, seedCompany, seedEmployee, uid } from './helpers/hrmsPayrollScenario';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fake = (require('../src/lib/supabase') as { __db: HrmsFakeDb }).__db;

let user: any = MASTER;
const app = express();
app.use(express.json({ limit: '5mb' }));
app.use((req: any, _res, next) => { req.user = user; next(); });
app.use('/hrms', hrmsRouter);
const api = () => request(app);
const P = '/hrms/bridge';
const UNKNOWN = '99999999-9999-4999-8999-999999999999';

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

// ── a month safely in the past, so "today" never truncates it ──
const MONTH = '2026-10';                 // October 2026: 31 days, the 1st is a Thursday
const CLIENT = uid(50, 'c');
const LOGIN = uid(51, 'c');

const d = (day: number) => `${MONTH}-${String(day).padStart(2, '0')}`;
/** October 2026: the 4th is a Sunday, so Sundays are 4, 11, 18, 25. */
const SUNDAYS = [4, 11, 18, 25];

function seedClient(weeklyOff: number[] | null = [0], extra: Row = {}) {
  (fake.tables.clients ??= []).push({
    id: CLIENT, org_id: MASTER.org_id, name: 'Meridian Retail',
    settings: weeklyOff === null ? {} : { attendance_rules: { shift_start: '09:30', shift_end: '18:30', grace_minutes: 15, weekly_off: weeklyOff, ...extra } },
    created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
  });
}

function seedLogin(over: Row = {}) {
  (fake.tables.users ??= []).push({
    id: LOGIN, org_id: MASTER.org_id, client_id: CLIENT, name: 'Bela Rao', email: 'bela@acme.test',
    mobile: '9876500001', employee_id: null, role: 'field_executive', is_active: true, joined_date: null,
    deleted_at: null, created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', ...over,
  });
}

/** An employee linked to that login. The link is set directly here; the identity suite covers the link itself. */
function seedLinked(over: Row = {}): Row {
  const e = seedEmployee(fake, {
    code: 'EMP-8001', first_name: 'Bela', last_name: 'Rao', email: 'bela@acme.test',
    location_id: IDS.LOC_MUM, join_date: '2024-04-01', status: 'active', ...over,
  });
  e.user_id = LOGIN;
  return e;
}

/** A field-force attendance row, as the live table holds one. */
function punch(day: number, status: string, over: Row = {}) {
  (fake.tables.attendance ??= []).push({
    id: uid(600 + day + (status.length * 40), 'b'), user_id: LOGIN, org_id: MASTER.org_id, client_id: CLIENT,
    date: d(day), status, working_minutes: status === 'checked_out' ? 480 : null,
    checkin_at: `${d(day)}T04:00:00.000Z`, checkout_at: status === 'checked_out' ? `${d(day)}T12:30:00.000Z` : null,
    is_regularised: false, leave_request_id: null, break_minutes: 0, total_hours: null, notes: null,
    zone_id: null, activity_id: null,
    created_at: `${d(day)}T04:00:00.000Z`, updated_at: `${d(day)}T12:30:00.000Z`, ...over,
  });
}

/** Fill every working day of the month so a test can study one day without 20 unaccounted ones. */
function fillWorkingDays(status = 'checked_out', skip: number[] = []) {
  for (let day = 1; day <= 31; day++) {
    if (SUNDAYS.includes(day) || skip.includes(day)) continue;
    punch(day, status);
  }
}

const attRow = (employeeId: string): Row | undefined =>
  (fake.tables.hrms_attendance ?? []).find((r) => r.employee_id === employeeId && r.month === MONTH);
const ffmSnapshot = () => JSON.stringify(fake.tables.attendance ?? []);

let emp: Row;
beforeAll(() => { process.env.HRMS_DATA_KEY = 'api-test-hrms-data-key-0123456789abcdef'; });
beforeEach(() => {
  fake.reset(); user = MASTER; seedCompany(fake); seedClient(); seedLogin();
  emp = seedLinked();
  for (const level of ['error', 'warn'] as const) jest.spyOn(logger, level).mockImplementation((() => undefined) as never);
});
afterEach(() => { jest.restoreAllMocks(); });

const derive = async (employeeId = String(emp.id), month = MONTH) =>
  ok(await api().get(`${P}/attendance/${employeeId}?month=${month}`));
const accept = (body: Row, employeeId = String(emp.id)) =>
  api().post(`${P}/attendance/${employeeId}/accept`).send({ month: MONTH, ...body });

describe('deriving a month', () => {
  it('maps every field-force status onto the payroll figures', async () => {
    fillWorkingDays('checked_out', [6, 7, 8]);
    punch(6, 'half_day');
    punch(7, 'on_leave', { leave_request_id: uid(99, 'f') });
    punch(8, 'absent');

    const r = await derive();
    // 27 working days: 24 full + one half + one leave + one absent.
    expect(r.figures).toMatchObject({
      days_in_month: 31, present_days: 24.5, paid_leave_days: 1, lop_days: 1, weekly_offs: 4, holidays: 0,
    });
    expect(r.unaccounted).toEqual([]);
    const byDate = Object.fromEntries((r.lines as Row[]).map((l) => [l.date, l]));
    expect(byDate[d(6)]).toMatchObject({ kind: 'half_day' });
    expect(byDate[d(7)]).toMatchObject({ kind: 'paid_leave' });
    expect(byDate[d(8)]).toMatchObject({ kind: 'absent' });
    expect(byDate[d(4)]).toMatchObject({ kind: 'weekly_off' });
  });

  it('writes nothing — not the field-force rows, not hrms_attendance', async () => {
    fillWorkingDays();
    const before = ffmSnapshot();
    await derive();
    expect(ffmSnapshot()).toBe(before);
    expect(attRow(String(emp.id))).toBeUndefined();
    expect(fake.tables.hrms_bridge_log ?? []).toHaveLength(0);
  });

  it('reports a working day with nothing recorded as unaccounted, counted neither way', async () => {
    fillWorkingDays('checked_out', [9, 10]);
    const r = await derive();
    expect(r.unaccounted).toEqual([d(9), d(10)]);
    // Not present, not LOP: 25 full days of the 27 working days.
    expect(r.figures).toMatchObject({ present_days: 25, lop_days: 0 });
    const line = (r.lines as Row[]).find((l) => l.date === d(9))!;
    expect(line).toMatchObject({ kind: 'unaccounted' });
    expect(line.note).toBe('Nothing was recorded. Not evidence of absence — somebody has to decide.');
    expect((r.warnings as string[]).some((w) => w.includes('not evidence of absence'))).toBe(true);
  });

  it('an open day has no hours, so it is neither present nor absent', async () => {
    fillWorkingDays('checked_out', [9]);
    punch(9, 'checked_in');
    const r = await derive();
    expect(r.open_days).toEqual([d(9)]);
    expect(r.figures).toMatchObject({ present_days: 26, lop_days: 0 });
    expect(r.unaccounted).toEqual([]);
    const line = (r.lines as Row[]).find((l) => l.date === d(9))!;
    expect(line.kind).toBe('open');
    expect(line.note).toContain('Fix the check-out in field force');
    expect((r.warnings as string[]).some((w) => w.includes('never checked out'))).toBe(true);
  });

  it('counts overtime only above a full day, and never docks a short one', async () => {
    punch(1, 'checked_out', { working_minutes: 600 });   // 2 h over
    punch(2, 'checked_out', { working_minutes: 480 });   // exactly a full day
    punch(5, 'checked_out', { working_minutes: 300 });   // 3 h short
    const r = await derive();
    expect(r.figures.overtime_hours).toBe(2);
    // Three present days; the short one is still a present day, not part-LOP.
    expect(r.figures.present_days).toBe(3);
    expect(r.figures.lop_days).toBe(0);
  });

  it('counts a state holiday and ignores an optional one', async () => {
    (fake.tables.hrms_holiday_lists ??= []).push({
      id: uid(70, 'f'), org_id: MASTER.org_id, client_id: null, name: 'Maharashtra 2026', state: 'Maharashtra', year: 2026,
      holidays: [
        { date: d(2), name: 'Gandhi Jayanti', optional: false },
        { date: d(5), name: 'A choice', optional: true },
      ],
      created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    });
    fillWorkingDays('checked_out', [2, 5]);
    const r = await derive();
    expect(r.figures.holidays).toBe(1);
    expect(r.context.holidays_counted).toBe(1);
    // The optional day had no row, so it is an honest gap — the person's own attendance decides it.
    expect(r.unaccounted).toEqual([d(5)]);
  });

  it('claims no weekly off when the client has no attendance rules, and says why', async () => {
    (fake.tables.clients ?? []).length = 0;
    seedClient(null);
    fillWorkingDays();
    const r = await derive();
    expect(r.figures.weekly_offs).toBe(0);
    expect(r.context.rules_configured).toBe(false);
    expect((r.warnings as string[]).some((w) => w.includes('no attendance rules configured'))).toBe(true);
    // With no weekly off to claim, the Sundays are gaps rather than silently absent days.
    expect(r.unaccounted).toEqual(SUNDAYS.map(d));
  });

  it('uses the client\'s own weekly off, not an assumption about Sunday', async () => {
    (fake.tables.clients ?? []).length = 0;
    seedClient([5]);                                      // this client is off on Fridays, not Sundays
    const fridays = [2, 9, 16, 23, 30];
    // Punch every day except the Fridays; the Sundays now have check-ins because they are working days here.
    for (let day = 1; day <= 31; day++) if (!fridays.includes(day)) punch(day, 'checked_out');

    const r = await derive();
    expect(r.context.weekly_off).toEqual([5]);
    expect(r.figures.weekly_offs).toBe(fridays.length);
    expect(r.figures.present_days).toBe(31 - fridays.length);
    // The Sundays are ordinary working days for this client, so they are present, not weekly offs.
    const kinds = Object.fromEntries((r.lines as Row[]).map((l) => [l.date, l.kind]));
    expect(kinds[d(4)]).toBe('present');
    expect(kinds[d(2)]).toBe('weekly_off');
    expect(r.unaccounted).toEqual([]);
  });

  it('a day somebody actually worked is a present day, even on their weekly off', async () => {
    // Sunday the 11th: the roster says off, the rep checked in and closed the day anyway.
    punch(11, 'checked_out');
    const r = await derive();
    const kinds = Object.fromEntries((r.lines as Row[]).map((l) => [l.date, l.kind]));
    expect(kinds[d(11)]).toBe('present');
    expect(r.figures.present_days).toBe(1);
    // The other three Sundays, which nobody worked, are still weekly offs.
    expect(r.figures.weekly_offs).toBe(3);
  });

  it('leaves out days before joining and after the last working day', async () => {
    (fake.tables.hrms_employees ?? []).length = 0;
    emp = seedLinked({ join_date: d(15), last_working_date: d(20) });
    fillWorkingDays();
    const r = await derive();
    const kinds = Object.fromEntries((r.lines as Row[]).map((l) => [l.date, l.kind]));
    expect(kinds[d(14)]).toBe('outside_employment');
    expect(kinds[d(21)]).toBe('outside_employment');
    expect(kinds[d(15)]).toBe('present');
    // Only the working days inside the window count: 15-20 minus Sunday the 18th.
    expect(r.figures.present_days).toBe(5);
    expect(r.unaccounted).toEqual([]);
  });

  it('refuses a person with no login linked, and a bad month', async () => {
    const unlinked = seedEmployee(fake, { code: 'EMP-8002', first_name: 'Dev', email: 'dev@acme.test' });
    refused(await api().get(`${P}/attendance/${unlinked.id}?month=${MONTH}`), 400, 'VALIDATION',
      /no app login linked, so there are no check-ins to derive from/);
    refused(await api().get(`${P}/attendance/${emp.id}?month=2026-13`), 400, 'VALIDATION', 'Use a month like 2026-11.');
    refused(await api().get(`${P}/attendance/${UNKNOWN}?month=${MONTH}`), 404, 'NOT_FOUND', 'This person was not found.');
  });

  it('shows the difference against what hrms_attendance already holds', async () => {
    fillWorkingDays();
    (fake.tables.hrms_attendance ??= []).push({
      id: uid(80, 'f'), org_id: MASTER.org_id, client_id: null, employee_id: String(emp.id), month: MONTH,
      days_in_month: 31, present_days: 20, paid_leave_days: 0, weekly_offs: 4, holidays: 0, lop_days: 7,
      overtime_hours: 0, locked: false, created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    });
    const r = await derive();
    expect(r.current).toMatchObject({ present_days: 20, lop_days: 7 });
    const diff = Object.fromEntries((r.diff as Row[]).map((x) => [x.field, x]));
    expect(diff.present_days).toMatchObject({ from: 20, to: 27 });
    expect(diff.lop_days).toMatchObject({ from: 7, to: 0 });
  });
});

describe('accepting into payroll', () => {
  it('writes hrms_attendance and logs who did it', async () => {
    fillWorkingDays();
    const r = ok(await accept({}));
    expect(r.figures).toMatchObject({ present_days: 27, weekly_offs: 4, lop_days: 0 });
    const row = attRow(String(emp.id))!;
    expect(row).toMatchObject({ month: MONTH, present_days: 27, days_in_month: 31, locked: false });
    const log = ok(await api().get(`${P}/log`)).log as Row[];
    expect(log[0]).toMatchObject({ by: MASTER.name });
    expect(String(log[0]!.action)).toContain(MONTH);
    expect(String(log[0]!.detail)).toContain('EMP-8001');
  });

  it('refuses to accept while a day nobody recorded is undecided', async () => {
    fillWorkingDays('checked_out', [9, 10, 13]);
    refused(await accept({}), 400, 'VALIDATION', /3 working days have nothing recorded\. Say how to treat them/);
    expect(attRow(String(emp.id))).toBeUndefined();
    // A nonsense choice is refused by the schema, so there is no way past it.
    refused(await accept({ unaccounted: 'whatever' }), 400, 'VALIDATION');
    expect(attRow(String(emp.id))).toBeUndefined();
  });

  it('applies the decision the person made, and records which one', async () => {
    fillWorkingDays('checked_out', [9, 10]);

    const asLop = ok(await accept({ unaccounted: 'lop' }));
    expect(asLop.figures).toMatchObject({ present_days: 25, lop_days: 2 });
    expect(asLop.applied_to_unaccounted).toMatchObject({ choice: 'lop', label: 'Treat as loss of pay', days: [d(9), d(10)] });
    expect(String(asLop.summary)).toContain('2 unaccounted days: treat as loss of pay');

    // The same month can be re-accepted with a different decision; it overwrites the row, not appends.
    const asPresent = ok(await accept({ unaccounted: 'present' }));
    expect(asPresent.figures).toMatchObject({ present_days: 27, lop_days: 0 });
    expect((fake.tables.hrms_attendance ?? []).filter((x) => x.employee_id === String(emp.id))).toHaveLength(1);

    const leftOut = ok(await accept({ unaccounted: 'leave_out' }));
    expect(leftOut.figures).toMatchObject({ present_days: 25, lop_days: 0 });
    // Deliberately short of the month: payroll pays only for what is evidenced.
    const f = leftOut.figures;
    expect(f.present_days + f.paid_leave_days + f.weekly_offs + f.holidays + f.lop_days).toBeLessThan(f.days_in_month);
  });

  it('takes no figures from the body: a stale screen cannot write a month', async () => {
    fillWorkingDays();
    const r = ok(await accept({ present_days: 1, lop_days: 30, days_in_month: 31, overtime_hours: 99, figures: { present_days: 1 } }));
    expect(r.figures).toMatchObject({ present_days: 27, lop_days: 0, overtime_hours: 0 });
    expect(attRow(String(emp.id))).toMatchObject({ present_days: 27, lop_days: 0 });
  });

  it('refuses a locked month instead of overwriting payroll\'s input', async () => {
    fillWorkingDays();
    (fake.tables.hrms_attendance ??= []).push({
      id: uid(81, 'f'), org_id: MASTER.org_id, client_id: null, employee_id: String(emp.id), month: MONTH,
      days_in_month: 31, present_days: 20, paid_leave_days: 0, weekly_offs: 4, holidays: 0, lop_days: 7,
      overtime_hours: 0, locked: true, created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    });
    refused(await accept({}), 400, 'VALIDATION', /is locked for this person because payroll has used it/);
    expect(attRow(String(emp.id))).toMatchObject({ present_days: 20, locked: true });
  });

  it('never writes to the field-force module', async () => {
    fillWorkingDays('checked_out', [9]);
    const before = ffmSnapshot();
    ok(await accept({ unaccounted: 'lop' }));
    expect(ffmSnapshot()).toBe(before);
  });

  it('an open day stays out of the accepted figures', async () => {
    fillWorkingDays('checked_out', [9]);
    punch(9, 'checked_in');
    const r = ok(await accept({}));
    expect(r.open_days_not_counted).toEqual([d(9)]);
    expect(r.figures.present_days).toBe(26);
    expect(String(r.summary)).toContain('1 open day not counted');
  });
});

describe('the whole-month review and the gate', () => {
  it('lists everyone linked and counts who needs a decision', async () => {
    fillWorkingDays('checked_out', [9]);
    // A second person, linked to their own login, with a complete month.
    const otherLogin = uid(52, 'c');
    (fake.tables.users ??= []).push({
      id: otherLogin, org_id: MASTER.org_id, client_id: CLIENT, name: 'Chitra S', email: 'chitra@acme.test',
      mobile: null, employee_id: null, role: 'field_executive', is_active: true, joined_date: null, deleted_at: null,
      created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    });
    const other = seedEmployee(fake, { code: 'EMP-8003', first_name: 'Chitra', email: 'chitra@acme.test', location_id: IDS.LOC_MUM, join_date: '2024-04-01' });
    other.user_id = otherLogin;
    // An unlinked person is simply not in the list — there is nothing to derive for them.
    seedEmployee(fake, { code: 'EMP-8004', first_name: 'Nobody', email: 'nobody@acme.test' });

    const r = ok(await api().get(`${P}/attendance?month=${MONTH}`));
    expect(r.people).toBe(2);
    expect(r.needs_a_decision).toBe(2);   // Bela has one gap; Chitra has no rows at all
    expect((r.rows as Row[]).map((x) => (x.employee as Row).code).sort()).toEqual(['EMP-8001', 'EMP-8003']);
  });

  it('another org\'s check-ins are never read', async () => {
    fillWorkingDays();
    // The same login id under another org: must not leak into this org's derivation.
    (fake.tables.attendance ?? []).push({
      id: uid(700, 'b'), user_id: LOGIN, org_id: OTHER_ORG, client_id: null, date: d(4), status: 'checked_out',
      working_minutes: 480, checkin_at: null, checkout_at: null, is_regularised: false, leave_request_id: null,
      break_minutes: 0, total_hours: null, notes: null, zone_id: null, activity_id: null,
      created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    });
    const r = await derive();
    // The 4th is a Sunday and stays a weekly off: the other org's row was not seen.
    expect((r.lines as Row[]).find((l) => l.date === d(4))!.kind).toBe('weekly_off');
    expect(r.source.rows).toBe(27);
  });

  it('is closed to anyone but the master admin, as themselves', async () => {
    user = { ...MASTER, impersonated_by: 'someone' };
    refused(await api().get(`${P}/attendance?month=${MONTH}`), 403, 'FORBIDDEN', 'HRMS is not available while viewing as another user');
    user = { ...MASTER, role: 'admin', email: 'someone@example.com' };
    refused(await accept({}), 403, 'FORBIDDEN', 'HRMS is not available for your account');
    user = MASTER;
    ok(await api().get(`${P}/attendance?month=${MONTH}`));
  });
});
