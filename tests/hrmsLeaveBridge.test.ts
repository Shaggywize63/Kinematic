/**
 * HRMS phase 25 (leave, unified on HRMS), over HTTP against the in-memory PostgREST double, plus direct tests of
 * the pure derivation.
 *
 * THE RULE THIS FILE EXISTS FOR: leave that cannot be attributed is never dropped.
 *
 * Leave lived in two systems. Field force owns the apply/approve flow (`leave_requests`, keyed by `users.id`, with
 * its own `leave_types`); HRMS owns the entitlement (`hrms_leave_balances.taken`, which is what payroll's paid-leave
 * figure rests on). The two type lists are independent, so the dangerous failure is not a crash — it is a quiet one:
 *
 *   - an UNMAPPED field-force leave type whose approved days are silently left out of the balance;
 *   - a PAID type mapped onto an UNPAID HRMS type, which docks somebody's wages;
 *   - two field-force types merged into one entitlement without anybody noticing.
 *
 * So the tests below pin that an unmapped type BLOCKS acceptance rather than being skipped, that a deliberate
 * exclusion needs a recorded reason, that a paid/unpaid disagreement is surfaced instead of resolved, and that
 * nothing in this module ever writes to the field-force tables.
 */
import express from 'express';
import request from 'supertest';

jest.mock('../src/lib/supabase', () => {
  const { createHrmsFakeDb } = require('./helpers/hrmsFakeDb');
  const db = createHrmsFakeDb();
  return { __db: db, supabaseAdmin: db.client, supabase: db.client, getUserClient: () => db.client };
});

import hrmsRouter from '../src/routes/hrms.routes';
import type { HrmsFakeDb, Row } from './helpers/hrmsFakeDb';
import { IDS, MASTER, OTHER_ORG, seedCompany, seedEmployee, uid } from './helpers/hrmsPayrollScenario';
import { deriveLeave, requestsInYear, suggestMap } from '../src/services/hrms/bridge/leaveDerive';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fake = (require('../src/lib/supabase') as { __db: HrmsFakeDb }).__db;

let user: any = MASTER;
const app = express();
app.use(express.json({ limit: '5mb' }));
app.use((req: any, _res, next) => { req.user = user; next(); });
app.use('/hrms', hrmsRouter);
const api = () => request(app);
const P = '/hrms/leave-bridge';
const YEAR = 2026;

const ok = (res: request.Response, status = 200): any => {
  expect({ status: res.status, body: res.status === status ? undefined : res.body }).toEqual({ status, body: undefined });
  return res.body.data ?? res.body;
};

// ── ids ──────────────────────────────────────────────────────────────────────
const LOGIN = uid(1, 'b');          // the app login behind the employee
const FFM_CL = uid(11, 'c');        // field-force "Casual Leave (CL)", paid
const FFM_SL = uid(12, 'c');        // field-force "Sick Leave (SL)", paid
const FFM_LWP = uid(13, 'c');       // field-force "Leave Without Pay (LWP)", unpaid
const HRMS_CL = uid(21, 'c');
const HRMS_SL = uid(22, 'c');
const stamp = { created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z' };

function seedLeaveWorld(opts: { paidMismatch?: boolean } = {}): Row {
  seedCompany(fake);
  const emp = seedEmployee(fake, { user_id: LOGIN, annual_ctc: 600000, status: 'active' });

  // The OTHER module's tables. HRMS must read them and never write them.
  (fake.tables.leave_types ??= []).push(
    { id: FFM_CL, org_id: MASTER.org_id, name: 'Casual Leave', code: 'CL', is_paid: true, is_active: true, annual_quota: 12, ...stamp },
    { id: FFM_SL, org_id: MASTER.org_id, name: 'Sick Leave', code: 'SL', is_paid: true, is_active: true, annual_quota: 6, ...stamp },
    { id: FFM_LWP, org_id: MASTER.org_id, name: 'Leave Without Pay', code: 'LWP', is_paid: false, is_active: true, annual_quota: 0, ...stamp },
  );
  (fake.tables.hrms_leave_types ??= []).push(
    { id: HRMS_CL, org_id: MASTER.org_id, client_id: null, name: 'Casual Leave', code: 'CL', paid: true, ...stamp },
    { id: HRMS_SL, org_id: MASTER.org_id, client_id: null, name: 'Sick Leave', code: 'SL', paid: opts.paidMismatch ? false : true, ...stamp },
  );
  return emp;
}

const req = (typeId: string, from: string, to: string, days: number, status = 'approved') =>
  ({ id: uid(Math.floor(Math.random() * 100000), 'f'), org_id: MASTER.org_id, client_id: null, user_id: LOGIN, leave_type_id: typeId, from_date: from, to_date: to, days, status, ...stamp });

const seedRequests = (...rows: Row[]) => { (fake.tables.leave_requests ??= []).push(...rows); };

// ═════════════════════════════ the pure derivation ═════════════════════════════
const FFM = [
  { id: FFM_CL, name: 'Casual Leave', code: 'CL', is_paid: true },
  { id: FFM_SL, name: 'Sick Leave', code: 'SL', is_paid: true },
  { id: FFM_LWP, name: 'Leave Without Pay', code: 'LWP', is_paid: false },
];
const HRMS = [
  { id: HRMS_CL, name: 'Casual Leave', code: 'CL', paid: true },
  { id: HRMS_SL, name: 'Sick Leave', code: 'SL', paid: true },
];

describe('leave that cannot be attributed is never dropped', () => {
  const base = {
    year: YEAR,
    ffmTypes: FFM,
    hrmsTypes: HRMS,
    balances: [],
  };

  it('an UNMAPPED type blocks acceptance and its days are reported, not skipped', () => {
    const d = deriveLeave({
      ...base,
      requests: [
        { id: 'r1', leave_type_id: FFM_CL, from_date: '2026-03-02', to_date: '2026-03-03', days: 2, status: 'approved' },
        { id: 'r2', leave_type_id: FFM_LWP, from_date: '2026-04-06', to_date: '2026-04-08', days: 3, status: 'approved' },
      ],
      map: [{ ffmLeaveTypeId: FFM_CL, hrmsLeaveTypeId: HRMS_CL, excludedReason: null }],
    });
    expect(d.canAccept).toBe(false);
    expect(d.unmapped).toHaveLength(1);
    expect(d.unmapped[0]).toMatchObject({ ffmName: 'Leave Without Pay (LWP)', approvedDays: 3 });
    // The days exist in the totals — they are NOT counted, and they are NOT invisible.
    expect(d.totals.unmappedDays).toBe(3);
    expect(d.totals.countedDays).toBe(2);
    expect(d.totals.approvedDays).toBe(5);
    expect(d.blockedReason).toMatch(/Leave Without Pay \(LWP\)/);
    expect(d.blockedReason).toMatch(/3 approved days/);
  });

  it('a type deliberately mapped to NOTHING is excluded with its reason, and does not block', () => {
    const d = deriveLeave({
      ...base,
      requests: [
        { id: 'r1', leave_type_id: FFM_CL, from_date: '2026-03-02', to_date: '2026-03-03', days: 2, status: 'approved' },
        { id: 'r2', leave_type_id: FFM_LWP, from_date: '2026-04-06', to_date: '2026-04-08', days: 3, status: 'approved' },
      ],
      map: [
        { ffmLeaveTypeId: FFM_CL, hrmsLeaveTypeId: HRMS_CL, excludedReason: null },
        { ffmLeaveTypeId: FFM_LWP, hrmsLeaveTypeId: null, excludedReason: 'Unpaid leave is handled as loss of pay in attendance, not as an entitlement.' },
      ],
    });
    expect(d.canAccept).toBe(true);
    expect(d.unmapped).toEqual([]);
    expect(d.excluded).toHaveLength(1);
    expect(d.excluded[0]!.reason).toMatch(/loss of pay/);
    expect(d.totals.excludedDays).toBe(3);
    expect(d.totals.countedDays).toBe(2);
    // Said once, at the top, so "not counted" is visible rather than inferred from a missing number.
    expect(d.warnings.join(' ')).toMatch(/counts towards no HRMS entitlement, by an earlier decision/);
  });

  it('a map row pointing at an HRMS type that has since gone is UNMAPPED, not a silent zero', () => {
    const d = deriveLeave({
      ...base,
      requests: [{ id: 'r1', leave_type_id: FFM_CL, from_date: '2026-03-02', to_date: '2026-03-03', days: 2, status: 'approved' }],
      map: [{ ffmLeaveTypeId: FFM_CL, hrmsLeaveTypeId: uid(99, 'c'), excludedReason: null }],
    });
    expect(d.canAccept).toBe(false);
    expect(d.unmapped).toHaveLength(1);
    expect(d.totals.countedDays).toBe(0);
  });

  it('a PAID/UNPAID disagreement is surfaced, not resolved', () => {
    const d = deriveLeave({
      ...base,
      hrmsTypes: [{ id: HRMS_SL, name: 'Sick Leave', code: 'SL', paid: false }],
      requests: [{ id: 'r1', leave_type_id: FFM_SL, from_date: '2026-05-04', to_date: '2026-05-05', days: 2, status: 'approved' }],
      map: [{ ffmLeaveTypeId: FFM_SL, hrmsLeaveTypeId: HRMS_SL, excludedReason: null }],
    });
    const w = d.lines[0]!.warnings.join(' ');
    expect(w).toMatch(/paid in the field-force app but Sick Leave is unpaid in HRMS/);
    expect(w).toMatch(/payroll will follow the HRMS type/);
    // It still computes — the warning is for a person, not a refusal.
    expect(d.lines[0]!.takenDerived).toBe(2);
    expect(d.canAccept).toBe(true);
  });

  it('two field-force types feeding one entitlement is reported, with both sources', () => {
    const d = deriveLeave({
      ...base,
      requests: [
        { id: 'r1', leave_type_id: FFM_CL, from_date: '2026-03-02', to_date: '2026-03-03', days: 2, status: 'approved' },
        { id: 'r2', leave_type_id: FFM_SL, from_date: '2026-05-04', to_date: '2026-05-04', days: 1, status: 'approved' },
      ],
      map: [
        { ffmLeaveTypeId: FFM_CL, hrmsLeaveTypeId: HRMS_CL, excludedReason: null },
        { ffmLeaveTypeId: FFM_SL, hrmsLeaveTypeId: HRMS_CL, excludedReason: null },
      ],
    });
    expect(d.lines).toHaveLength(1);
    expect(d.lines[0]!.takenDerived).toBe(3);
    expect(d.lines[0]!.sources).toHaveLength(2);
    expect(d.lines[0]!.warnings.join(' ')).toMatch(/2 field-force leave types count towards Casual Leave/);
  });

  it('PENDING is never taken, and rejected or cancelled leave did not happen', () => {
    const d = deriveLeave({
      ...base,
      requests: [
        { id: 'r1', leave_type_id: FFM_CL, from_date: '2026-03-02', to_date: '2026-03-03', days: 2, status: 'approved' },
        { id: 'r2', leave_type_id: FFM_CL, from_date: '2026-06-01', to_date: '2026-06-02', days: 2, status: 'pending' },
        { id: 'r3', leave_type_id: FFM_CL, from_date: '2026-07-01', to_date: '2026-07-05', days: 5, status: 'rejected' },
        { id: 'r4', leave_type_id: FFM_CL, from_date: '2026-08-01', to_date: '2026-08-09', days: 9, status: 'cancelled' },
      ],
      map: [{ ffmLeaveTypeId: FFM_CL, hrmsLeaveTypeId: HRMS_CL, excludedReason: null }],
    });
    expect(d.lines[0]!.takenDerived).toBe(2);
    expect(d.lines[0]!.pendingDays).toBe(2);
    expect(d.totals.approvedDays).toBe(2);
  });

  it('half days count as halves, and a disagreement with what HRMS holds is named', () => {
    const d = deriveLeave({
      ...base,
      requests: [{ id: 'r1', leave_type_id: FFM_CL, from_date: '2026-03-02', to_date: '2026-03-03', days: 1.5, status: 'approved' }],
      map: [{ ffmLeaveTypeId: FFM_CL, hrmsLeaveTypeId: HRMS_CL, excludedReason: null }],
      balances: [{ leaveTypeId: HRMS_CL, opening: 12, accrued: 0, taken: 4, encashed: 0, lapsed: 0 }],
    });
    expect(d.lines[0]!.takenDerived).toBe(1.5);
    expect(d.lines[0]!.takenOnFile).toBe(4);
    expect(d.lines[0]!.warnings.join(' ')).toMatch(/HRMS currently holds 4 day\(s\) taken; the app's approved requests come to 1.5/);
  });

  it('a year is decided by from_date, the same way the field-force service decides its own balances', () => {
    const rows = [
      { id: 'r1', leave_type_id: FFM_CL, from_date: '2025-12-30', to_date: '2026-01-02', days: 4, status: 'approved' as const },
      { id: 'r2', leave_type_id: FFM_CL, from_date: '2026-01-05', to_date: '2026-01-06', days: 2, status: 'approved' as const },
    ];
    expect(requestsInYear(rows, 2026).map((r) => r.id)).toEqual(['r2']);
    expect(requestsInYear(rows, 2025).map((r) => r.id)).toEqual(['r1']);
  });

  it('nothing at all is a clean, acceptable zero rather than an error', () => {
    const d = deriveLeave({ ...base, requests: [], map: [] });
    expect(d.lines).toEqual([]);
    expect(d.canAccept).toBe(true);
    expect(d.totals).toEqual({ approvedDays: 0, pendingDays: 0, countedDays: 0, unmappedDays: 0, excludedDays: 0 });
  });
});

describe('the map is suggested, never applied', () => {
  it('matches on code, then name, and flags where the two systems disagree about pay', () => {
    const out = suggestMap(FFM, [{ id: HRMS_CL, name: 'Casual Leave', code: 'CL', paid: false }], []);
    const cl = out.find((x) => x.ffmLeaveTypeId === FFM_CL)!;
    expect(cl.mapped).toBe(false);
    expect(cl.suggestion).toMatchObject({ hrmsLeaveTypeId: HRMS_CL, basis: 'code', paidDiffers: true });
    // Nothing for a type with no counterpart: a guess here is what pays the wrong leave.
    expect(out.find((x) => x.ffmLeaveTypeId === FFM_LWP)!.suggestion).toBeNull();
  });

  it('a name match is used when no code matches', () => {
    const out = suggestMap(
      [{ id: FFM_SL, name: 'Sick Leave', code: 'XYZ', is_paid: true }],
      [{ id: HRMS_SL, name: 'Sick leave', code: 'SL', paid: true }],
      [],
    );
    expect(out[0]!.suggestion).toMatchObject({ basis: 'name', hrmsLeaveTypeId: HRMS_SL });
  });

  it('an existing map row is reported as mapped, so a suggestion never looks like the current state', () => {
    const out = suggestMap(FFM, HRMS, [{ ffmLeaveTypeId: FFM_CL, hrmsLeaveTypeId: HRMS_SL, excludedReason: null }]);
    const cl = out.find((x) => x.ffmLeaveTypeId === FFM_CL)!;
    expect(cl.mapped).toBe(true);
    expect(cl.mappedTo).toBe(HRMS_SL);
  });
});

// ═════════════════════════════ over HTTP ═════════════════════════════
describe('the type map, over HTTP', () => {
  beforeEach(() => { fake.reset(); user = MASTER; seedLeaveWorld(); });

  it('lists every field-force type with a suggestion and how many are unset', async () => {
    const m = ok(await api().get(`${P}/map`));
    expect(m.suggestions).toHaveLength(3);
    expect(m.unmappedCount).toBe(3);
    const cl = m.suggestions.find((x: any) => x.ffmCode === 'CL');
    expect(cl.suggestion).toMatchObject({ code: 'CL', basis: 'code', paidDiffers: false });
    expect(m.hrmsTypes).toHaveLength(2);
  });

  it('records a mapping, and mapping to nothing needs a reason', async () => {
    ok(await api().put(`${P}/map`).send({ ffm_leave_type_id: FFM_CL, hrms_leave_type_id: HRMS_CL }));
    expect(fake.tables.hrms_leave_type_map!).toHaveLength(1);
    expect(fake.tables.hrms_leave_type_map![0]).toMatchObject({ ffm_leave_type_id: FFM_CL, hrms_leave_type_id: HRMS_CL, mapped_by: MASTER.id });

    const refused = await api().put(`${P}/map`).send({ ffm_leave_type_id: FFM_LWP });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe('Say why this leave counts towards no HRMS entitlement. It is kept on the record.');
    expect(fake.tables.hrms_leave_type_map!).toHaveLength(1);

    ok(await api().put(`${P}/map`).send({ ffm_leave_type_id: FFM_LWP, excluded_reason: 'Handled as loss of pay in attendance.' }));
    expect(fake.tables.hrms_leave_type_map!).toHaveLength(2);
  });

  it('re-mapping replaces the one row rather than adding a second answer', async () => {
    ok(await api().put(`${P}/map`).send({ ffm_leave_type_id: FFM_CL, hrms_leave_type_id: HRMS_CL }));
    ok(await api().put(`${P}/map`).send({ ffm_leave_type_id: FFM_CL, hrms_leave_type_id: HRMS_SL }));
    expect(fake.tables.hrms_leave_type_map!).toHaveLength(1);
    expect(fake.tables.hrms_leave_type_map![0]!.hrms_leave_type_id).toBe(HRMS_SL);
  });

  it('an unknown field-force or HRMS type is a 404', async () => {
    expect((await api().put(`${P}/map`).send({ ffm_leave_type_id: uid(777, 'c'), hrms_leave_type_id: HRMS_CL })).status).toBe(404);
    expect((await api().put(`${P}/map`).send({ ffm_leave_type_id: FFM_CL, hrms_leave_type_id: uid(778, 'c') })).status).toBe(404);
  });
});

describe('deriving and accepting, over HTTP', () => {
  let emp: Row;
  beforeEach(() => {
    fake.reset(); user = MASTER;
    emp = seedLeaveWorld();
    seedRequests(
      req(FFM_CL, '2026-03-02', '2026-03-03', 2),
      req(FFM_SL, '2026-05-04', '2026-05-04', 1),
      req(FFM_CL, '2026-06-01', '2026-06-02', 2, 'pending'),
    );
  });

  const mapBoth = async () => {
    ok(await api().put(`${P}/map`).send({ ffm_leave_type_id: FFM_CL, hrms_leave_type_id: HRMS_CL }));
    ok(await api().put(`${P}/map`).send({ ffm_leave_type_id: FFM_SL, hrms_leave_type_id: HRMS_SL }));
    ok(await api().put(`${P}/map`).send({ ffm_leave_type_id: FFM_LWP, excluded_reason: 'Handled as loss of pay in attendance.' }));
  };

  it('derives one person’s year from the app’s requests and writes nothing', async () => {
    await mapBoth();
    const before = JSON.stringify(fake.tables.hrms_leave_balances ?? []);
    const d = ok(await api().get(`${P}/leave/${emp.id}?year=${YEAR}`));
    expect(d.employee.id).toBe(emp.id);
    expect(d.canAccept).toBe(true);
    expect(d.totals.countedDays).toBe(3);
    expect(d.totals.pendingDays).toBe(2);
    const cl = d.lines.find((l: any) => l.code === 'CL');
    expect(cl).toMatchObject({ takenDerived: 2, takenOnFile: null, balanceMissing: true, pendingDays: 2 });
    expect(JSON.stringify(fake.tables.hrms_leave_balances ?? [])).toBe(before);
  });

  it('accept writes taken, creating the balance row when there is none', async () => {
    await mapBoth();
    const out = ok(await api().post(`${P}/leave/${emp.id}/accept`).send({ year: YEAR }));
    expect(out.written).toHaveLength(2);
    expect(out.written.find((w: any) => w.code === 'CL')).toMatchObject({ from: 0, to: 2, created: true });

    const bals = fake.tables.hrms_leave_balances!;
    expect(bals).toHaveLength(2);
    const cl = bals.find((b: any) => b.leave_type_id === HRMS_CL)!;
    expect(Number(cl.taken)).toBe(2);
    // Only `taken` is the bridge's business: the entitlement arithmetic is HRMS's own.
    expect(Number(cl.opening)).toBe(0);
    expect(Number(cl.accrued)).toBe(0);
    expect(Number(cl.encashed)).toBe(0);
  });

  it('accept updates an existing balance and leaves the other four numbers alone', async () => {
    await mapBoth();
    (fake.tables.hrms_leave_balances ??= []).push({
      id: uid(31, 'c'), org_id: MASTER.org_id, client_id: null, employee_id: emp.id, leave_type_id: HRMS_CL,
      opening: 12, accrued: 3, taken: 9, encashed: 1, lapsed: 2, ...stamp,
    });
    const out = ok(await api().post(`${P}/leave/${emp.id}/accept`).send({ year: YEAR }));
    expect(out.written.find((w: any) => w.code === 'CL')).toMatchObject({ from: 9, to: 2, created: false });
    const cl = fake.tables.hrms_leave_balances!.find((b: any) => b.leave_type_id === HRMS_CL)!;
    expect(Number(cl.taken)).toBe(2);
    expect({ opening: Number(cl.opening), accrued: Number(cl.accrued), encashed: Number(cl.encashed), lapsed: Number(cl.lapsed) })
      .toEqual({ opening: 12, accrued: 3, encashed: 1, lapsed: 2 });
  });

  it('ACCEPT IS REFUSED while a leave type is unmapped, and writes nothing at all', async () => {
    // CL and SL mapped, LWP left unset — and the person has LWP days.
    ok(await api().put(`${P}/map`).send({ ffm_leave_type_id: FFM_CL, hrms_leave_type_id: HRMS_CL }));
    ok(await api().put(`${P}/map`).send({ ffm_leave_type_id: FFM_SL, hrms_leave_type_id: HRMS_SL }));
    seedRequests(req(FFM_LWP, '2026-07-06', '2026-07-08', 3));

    const res = await api().post(`${P}/leave/${emp.id}/accept`).send({ year: YEAR });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'UNMAPPED_LEAVE' });
    expect(res.body.error).toMatch(/Leave Without Pay \(LWP\)/);
    expect(res.body.error).toMatch(/nobody has decided the meaning of/);
    // Not a partial write: the CL and SL balances that COULD have been written were not.
    expect(fake.tables.hrms_leave_balances ?? []).toHaveLength(0);
  });

  it('nothing in this module writes to the field-force tables', async () => {
    await mapBoth();
    const ffmBefore = JSON.stringify({
      types: fake.tables.leave_types, requests: fake.tables.leave_requests,
      balances: fake.tables.leave_balances ?? [], holidays: fake.tables.holidays ?? [],
    });
    ok(await api().post(`${P}/leave/${emp.id}/accept`).send({ year: YEAR }));
    ok(await api().get(`${P}/leave/${emp.id}?year=${YEAR}`));
    ok(await api().get(`${P}/leave?year=${YEAR}`));
    expect(JSON.stringify({
      types: fake.tables.leave_types, requests: fake.tables.leave_requests,
      balances: fake.tables.leave_balances ?? [], holidays: fake.tables.holidays ?? [],
    })).toBe(ffmBefore);
  });

  it('accepting twice is a no-op the second time: the figures already match', async () => {
    await mapBoth();
    ok(await api().post(`${P}/leave/${emp.id}/accept`).send({ year: YEAR }));
    const again = ok(await api().post(`${P}/leave/${emp.id}/accept`).send({ year: YEAR }));
    expect(again.written).toEqual([]);
    expect(fake.tables.hrms_leave_balances!).toHaveLength(2);
  });

  it('the review list covers everyone with a linked login and says what is blocking', async () => {
    const all = ok(await api().get(`${P}/leave?year=${YEAR}`));
    expect(all.year).toBe(YEAR);
    expect(all.people).toHaveLength(1);
    expect(all.people[0]).toMatchObject({ employeeId: emp.id, canAccept: false });
    expect(all.unmappedTypes).toBe(3);
    expect(all.note).toMatch(/no HRMS entitlement set, so nobody's leave can be accepted yet/);

    await mapBoth();
    const after = ok(await api().get(`${P}/leave?year=${YEAR}`));
    expect(after.unmappedTypes).toBe(0);
    expect(after.note).toBeNull();
    expect(after.people[0].canAccept).toBe(true);
    expect(after.people[0].countedDays).toBe(3);
  });

  it('a person with no app login says so rather than deriving zero', async () => {
    const solo = seedEmployee(fake, { user_id: null, annual_ctc: 300000, status: 'active' });
    const res = await api().get(`${P}/leave/${solo.id}?year=${YEAR}`);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/no app login linked/);
  });

  it('the trail records the mapping and the acceptance, with the figures', async () => {
    await mapBoth();
    ok(await api().post(`${P}/leave/${emp.id}/accept`).send({ year: YEAR }));
    const { log } = ok(await api().get(`${P}/log`));
    const actions = log.map((l: any) => l.action);
    expect(actions).toContain('accept');
    expect(actions.filter((a: string) => a === 'map')).toHaveLength(3);
    const accepted = log.find((l: any) => l.action === 'accept');
    expect(accepted.year).toBe(YEAR);
    expect(accepted.detail).toMatch(/CL 0 → 2/);
    expect(accepted.by).toBe(MASTER.name);
  });

  it('a bad year is refused', async () => {
    expect((await api().get(`${P}/leave?year=1999`)).status).toBe(400);
    expect((await api().get(`${P}/leave?year=abc`)).status).toBe(400);
  });

  it('another org cannot read or accept this one’s leave', async () => {
    await mapBoth();
    user = { ...MASTER, org_id: OTHER_ORG };
    expect((await api().get(`${P}/leave/${emp.id}?year=${YEAR}`)).status).toBe(404);
    expect((await api().post(`${P}/leave/${emp.id}/accept`).send({ year: YEAR })).status).toBe(404);
    const all = ok(await api().get(`${P}/leave?year=${YEAR}`));
    expect(all.people).toEqual([]);
  });
});

describe('a paid/unpaid disagreement reaches the screen', () => {
  it('is reported on the line, and still computes', async () => {
    fake.reset(); user = MASTER;
    const emp = seedLeaveWorld({ paidMismatch: true });   // HRMS "SL" is unpaid, field-force "SL" is paid
    seedRequests(req(FFM_SL, '2026-05-04', '2026-05-05', 2));
    ok(await api().put(`${P}/map`).send({ ffm_leave_type_id: FFM_SL, hrms_leave_type_id: HRMS_SL }));
    ok(await api().put(`${P}/map`).send({ ffm_leave_type_id: FFM_CL, hrms_leave_type_id: HRMS_CL }));
    ok(await api().put(`${P}/map`).send({ ffm_leave_type_id: FFM_LWP, excluded_reason: 'Loss of pay.' }));

    const d = ok(await api().get(`${P}/leave/${emp.id}?year=${YEAR}`));
    const sl = d.lines.find((l: any) => l.code === 'SL');
    expect(sl.warnings.join(' ')).toMatch(/paid in the field-force app but Sick Leave is unpaid in HRMS/);
    expect(sl.takenDerived).toBe(2);
    expect(d.canAccept).toBe(true);
  });
});
