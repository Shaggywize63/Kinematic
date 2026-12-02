/**
 * HRMS ↔ FIELD FORCE: the identity link, driven over HTTP through the real router and services against the in-memory
 * PostgREST double (tests/helpers/hrmsFakeDb.ts).
 *
 * A wrong link shows one person another person's salary, and later pays one person's wages against another's
 * attendance, so the rules pinned here are about restraint:
 *
 *   - NOTHING LINKS ITSELF. `report` only suggests; no endpoint links in bulk; the column is not writable through
 *     the ordinary employee PATCH, so there is exactly one door.
 *   - A VALUE THAT MATCHES TWO ROWS IS NEVER SUGGESTED — it is reported as ambiguous, for a person to look at.
 *   - THE STRONGEST EVIDENCE WINS: an employee code beats an email beats a shared mobile, and a mobile match is
 *     offered as `medium` with a warning rather than as fact.
 *   - ONE LOGIN IS ONE EMPLOYEE RECORD, re-checked at the moment of linking so a stale screen cannot double-link.
 *   - UNLINKING KEEPS THE EMPLOYMENT RECORD and needs a reason; both link and unlink leave a history row.
 *   - BRINGING LOGINS ACROSS is idempotent (an already-linked login is skipped, not duplicated), refuses to invent
 *     an org structure, sets no pay, and reports the rows it could not create instead of failing the batch.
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
const P = '/hrms/identity';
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

/** A field-force login, as the live `users` table holds one (employee_id is the TEXT code hint, not a link). */
function seedLogin(over: Row = {}, org = MASTER.org_id): Row {
  const row: Row = {
    id: over.id ?? uid(900 + ((fake.tables.users ?? []).length + 1), 'c'),
    org_id: org, client_id: null, name: 'Someone', email: null, mobile: null, employee_id: null,
    role: 'field_executive', is_active: true, joined_date: null, deleted_at: null,
    created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', ...over,
  };
  (fake.tables.users ??= []).push(row);
  return row;
}

const empRow = (id: string): Row => (fake.tables.hrms_employees ?? []).find((r) => r.id === id)!;
const history = (employeeId: string): Row[] => (fake.tables.hrms_employee_history ?? []).filter((r) => r.employee_id === employeeId);

beforeAll(() => { process.env.HRMS_DATA_KEY = 'api-test-hrms-data-key-0123456789abcdef'; });
beforeEach(() => {
  fake.reset(); user = MASTER; seedCompany(fake);
  for (const level of ['error', 'warn'] as const) jest.spyOn(logger, level).mockImplementation((() => undefined) as never);
});
afterEach(() => { jest.restoreAllMocks(); });

const report = async () => ok(await api().get(`${P}/report`));

describe('suggesting matches', () => {
  it('suggests on the employee code, with its evidence and high confidence', async () => {
    const e = seedEmployee(fake, { code: 'EMP-7001', first_name: 'Bela', last_name: 'Rao', email: 'bela@acme.test' });
    const l = seedLogin({ name: 'Bela Rao', employee_id: 'emp-7001', email: 'different@acme.test' });

    const r = await report();
    expect(r.counts).toMatchObject({ employees: 1, linked: 0, suggested: 1, ambiguous: 0 });
    expect(r.suggestions[0]).toMatchObject({
      matched_on: 'employee_code', confidence: 'high',
      employee: { id: String(e.id), code: 'EMP-7001' },
      login: { id: String(l.id), name: 'Bela Rao' },
    });
    expect(r.suggestions[0].why).toBe('The login carries this employee code.');
    // Suggesting is not linking.
    expect(empRow(String(e.id)).user_id).toBeUndefined();
  });

  it('suggests on email, and treats a mobile match as medium with a warning', async () => {
    const byEmail = seedEmployee(fake, { code: 'EMP-7002', first_name: 'Chitra', email: 'chitra@acme.test' });
    seedLogin({ name: 'Chitra S', email: 'CHITRA@acme.test' });                       // case-insensitive
    const byMobile = seedEmployee(fake, { code: 'EMP-7003', first_name: 'Dev', email: 'dev@acme.test', mobile: '9876500011' });
    seedLogin({ name: 'Dev K', email: 'dev.k@personal.test', mobile: '+91 98765 00011' }); // normalised to ten digits

    const r = await report();
    const emailHit = r.suggestions.find((x: Row) => (x.employee as Row).id === String(byEmail.id))!;
    const mobileHit = r.suggestions.find((x: Row) => (x.employee as Row).id === String(byMobile.id))!;
    expect(emailHit).toMatchObject({ matched_on: 'email', confidence: 'high' });
    expect(mobileHit).toMatchObject({ matched_on: 'mobile', confidence: 'medium' });
    expect(mobileHit.why).toContain('Numbers are sometimes shared');
  });

  it('never suggests a value that matches two rows — it reports it as ambiguous', async () => {
    // One shared family mobile, two real people.
    const a = seedEmployee(fake, { code: 'EMP-7004', first_name: 'Esha', email: 'esha@acme.test', mobile: '9000000001' });
    const b = seedEmployee(fake, { code: 'EMP-7005', first_name: 'Fay', email: 'fay@acme.test', mobile: '9000000001' });
    seedLogin({ name: 'Esha or Fay', mobile: '9000000001' });

    const r = await report();
    expect(r.suggestions).toHaveLength(0);
    expect(r.ambiguous).toHaveLength(1);
    expect(r.ambiguous[0]).toMatchObject({ field: 'mobile', value: '9000000001' });
    expect(r.ambiguous[0].why).toBe('This value appears on more than one employee record.');
    expect((r.ambiguous[0].employees as Row[]).map((x) => x.id).sort()).toEqual([String(a.id), String(b.id)].sort());
    // Both stay in the "no login" pile, so neither is quietly dropped from the worklist.
    expect((r.employees_without_login as Row[]).map((x) => x.id).sort()).toEqual([String(a.id), String(b.id)].sort());
  });

  it('the stronger field wins, so a code match is not undercut by a shared mobile', async () => {
    const e = seedEmployee(fake, { code: 'EMP-7006', first_name: 'Gus', email: 'gus@acme.test', mobile: '9000000002' });
    const right = seedLogin({ name: 'Gus Right', employee_id: 'EMP-7006', mobile: '9999999999' });
    seedLogin({ name: 'Someone Else', mobile: '9000000002' });

    const r = await report();
    expect(r.suggestions).toHaveLength(1);
    expect(r.suggestions[0]).toMatchObject({ matched_on: 'employee_code', login: { id: String(right.id) } });
  });

  it('lists the logins with no employee record — the pile that matters when HRMS is new', async () => {
    const a = seedLogin({ name: 'Rep One', email: 'one@acme.test' });
    const b = seedLogin({ name: 'Rep Two', email: 'two@acme.test' });
    const r = await report();
    expect(r.counts).toMatchObject({ employees: 0, logins: 2, logins_without_employee: 2, suggested: 0 });
    expect((r.logins_without_employee as Row[]).map((x) => x.id).sort()).toEqual([String(a.id), String(b.id)].sort());
  });

  it('a deleted or other-org login is never offered', async () => {
    seedEmployee(fake, { code: 'EMP-7007', first_name: 'Hari', email: 'hari@acme.test' });
    seedLogin({ name: 'Hari Gone', email: 'hari@acme.test', deleted_at: '2026-06-01T00:00:00.000Z' });
    seedLogin({ name: 'Hari Elsewhere', email: 'hari@acme.test' }, OTHER_ORG);
    const r = await report();
    expect(r.suggestions).toHaveLength(0);
    expect(r.counts.logins).toBe(0);
  });
});

describe('confirming a link', () => {
  it('links one pair, writes a history row, and is idempotent', async () => {
    const e = seedEmployee(fake, { code: 'EMP-7010', first_name: 'Isha', email: 'isha@acme.test' });
    const l = seedLogin({ name: 'Isha M', email: 'isha@acme.test' });

    const r = ok(await api().post(`${P}/link`).send({ employee_id: String(e.id), user_id: String(l.id) }));
    expect(r).toMatchObject({ created: true, employee: { id: String(e.id), user_id: String(l.id) }, login: { id: String(l.id) } });
    expect(empRow(String(e.id)).user_id).toBe(String(l.id));
    expect(history(String(e.id)).some((h) => h.field === 'App login' && String(h.to_value).includes('isha@acme.test'))).toBe(true);

    // Linking the same pair again changes nothing and does not add a second history row.
    const before = history(String(e.id)).length;
    expect(ok(await api().post(`${P}/link`).send({ employee_id: String(e.id), user_id: String(l.id) }))).toMatchObject({ created: false });
    expect(history(String(e.id))).toHaveLength(before);

    // And it drops out of the worklist, into `linked`.
    const rep = await report();
    expect(rep.counts).toMatchObject({ linked: 1, employees_without_login: 0, logins_without_employee: 0 });
    expect(rep.linked[0]).toMatchObject({ employee: { id: String(e.id) }, login: { id: String(l.id) } });
  });

  it('refuses to give one login to two employee records', async () => {
    const a = seedEmployee(fake, { code: 'EMP-7011', first_name: 'Jai', email: 'jai@acme.test' });
    const b = seedEmployee(fake, { code: 'EMP-7012', first_name: 'Kiran', email: 'kiran@acme.test' });
    const l = seedLogin({ name: 'Jai P', email: 'jai@acme.test' });

    ok(await api().post(`${P}/link`).send({ employee_id: String(a.id), user_id: String(l.id) }));
    refused(await api().post(`${P}/link`).send({ employee_id: String(b.id), user_id: String(l.id) }), 400, 'VALIDATION',
      'That login is already linked to Jai Person (EMP-7011).');
    expect(empRow(String(b.id)).user_id).toBeUndefined();
  });

  it('refuses to give one employee record two logins', async () => {
    const e = seedEmployee(fake, { code: 'EMP-7013', first_name: 'Lata', email: 'lata@acme.test' });
    const first = seedLogin({ name: 'Lata One', email: 'lata@acme.test' });
    const second = seedLogin({ name: 'Lata Two', email: 'lata2@acme.test' });
    ok(await api().post(`${P}/link`).send({ employee_id: String(e.id), user_id: String(first.id) }));
    refused(await api().post(`${P}/link`).send({ employee_id: String(e.id), user_id: String(second.id) }), 400, 'VALIDATION',
      /is already linked to another login\. Unlink that first\./);
    expect(empRow(String(e.id)).user_id).toBe(String(first.id));
  });

  it('refuses an unknown employee, an unknown login, and another org\'s login', async () => {
    const e = seedEmployee(fake, { code: 'EMP-7014', first_name: 'Mira', email: 'mira@acme.test' });
    const foreign = seedLogin({ name: 'Mira Elsewhere', email: 'mira@other.test' }, OTHER_ORG);
    const l = seedLogin({ name: 'Mira K', email: 'mira@acme.test' });
    refused(await api().post(`${P}/link`).send({ employee_id: UNKNOWN, user_id: String(l.id) }), 404, 'NOT_FOUND', 'This person was not found.');
    refused(await api().post(`${P}/link`).send({ employee_id: String(e.id), user_id: UNKNOWN }), 404, 'NOT_FOUND', 'That login was not found.');
    refused(await api().post(`${P}/link`).send({ employee_id: String(e.id), user_id: String(foreign.id) }), 404, 'NOT_FOUND', 'That login was not found.');
    expect(empRow(String(e.id)).user_id).toBeUndefined();
  });

  it('there is no bulk-link endpoint, and the employee PATCH cannot set the link', async () => {
    const e = seedEmployee(fake, { code: 'EMP-7015', first_name: 'Nita', email: 'nita@acme.test' });
    const l = seedLogin({ name: 'Nita B', email: 'nita@acme.test' });

    // No "link everything that matched" door.
    expect((await api().post(`${P}/link-all`).send({})).status).toBe(404);
    expect((await api().post(`${P}/auto-link`).send({})).status).toBe(404);

    // And the ordinary employee update ignores user_id: the link is not a writable employee column
    // (model.PLAIN_COLUMNS), so the only door is POST /identity/link with its re-checks and its history row.
    const updated = await api().put(`/hrms/employees/${e.id}`).send({ user_id: String(l.id), first_name: 'Nita' });
    expect(updated.status).toBe(200);
    expect(empRow(String(e.id)).user_id).toBeUndefined();
    expect(history(String(e.id)).some((h) => h.field === 'App login')).toBe(false);
  });
});

describe('unlinking', () => {
  it('needs a reason, keeps the employment record, and logs it', async () => {
    const e = seedEmployee(fake, { code: 'EMP-7020', first_name: 'Omar', email: 'omar@acme.test' });
    const l = seedLogin({ name: 'Omar S', email: 'omar@acme.test' });
    ok(await api().post(`${P}/link`).send({ employee_id: String(e.id), user_id: String(l.id) }));

    refused(await api().post(`${P}/employees/${e.id}/unlink`).send({ reason: '   ' }), 400, 'VALIDATION', 'Say why the login is being unlinked.');
    const r = ok(await api().post(`${P}/employees/${e.id}/unlink`).send({ reason: 'Wrong person — same surname.' }));
    expect(r).toMatchObject({ id: String(e.id), user_id: null });

    // The employment record and its login both still exist; only the join went.
    expect(empRow(String(e.id))).toBeTruthy();
    expect((fake.tables.users ?? []).some((u) => u.id === String(l.id))).toBe(true);
    expect(history(String(e.id)).some((h) => String(h.to_value).includes('Wrong person'))).toBe(true);

    refused(await api().post(`${P}/employees/${e.id}/unlink`).send({ reason: 'again' }), 400, 'VALIDATION', 'This person has no login linked.');
  });

  it('frees the login for the right person', async () => {
    const wrong = seedEmployee(fake, { code: 'EMP-7021', first_name: 'Priya', last_name: 'Shah', email: 'p.shah@acme.test' });
    const right = seedEmployee(fake, { code: 'EMP-7022', first_name: 'Pooja', last_name: 'Shah', email: 'pooja@acme.test' });
    const l = seedLogin({ name: 'P Shah', email: 'p.shah@acme.test' });
    ok(await api().post(`${P}/link`).send({ employee_id: String(wrong.id), user_id: String(l.id) }));
    ok(await api().post(`${P}/employees/${wrong.id}/unlink`).send({ reason: 'Same surname, wrong person.' }));
    ok(await api().post(`${P}/link`).send({ employee_id: String(right.id), user_id: String(l.id) }));
    expect(empRow(String(right.id)).user_id).toBe(String(l.id));
    expect(empRow(String(wrong.id)).user_id).toBeNull();
  });
});

describe('bringing logins across as employee records', () => {
  const defaults = () => ({
    entity_id: IDS.ENT, location_id: IDS.LOC_MUM, department_id: IDS.DEP, designation_id: IDS.DSG,
  });

  it('creates a record per login, pre-linked, taking the name, email, mobile, code and joining date', async () => {
    const a = seedLogin({ name: 'Rahul Deshmukh', email: 'rahul@acme.test', mobile: '+91 90000 11111', employee_id: 'WH-014', joined_date: '2025-04-01' });
    const b = seedLogin({ name: 'Priya', email: 'priya@acme.test' });   // single name, no code, no date

    const r = ok(await api().post(`${P}/from-logins`).send({ user_ids: [String(a.id), String(b.id)], ...defaults() }));
    expect(r).toMatchObject({ created: 2, skipped: 0 });

    const made = (fake.tables.hrms_employees ?? []);
    const rahul = made.find((e) => e.user_id === String(a.id))!;
    expect(rahul).toMatchObject({
      code: 'WH-014', first_name: 'Rahul', last_name: 'Deshmukh', email: 'rahul@acme.test',
      mobile: '9000011111', join_date: '2025-04-01', location_id: IDS.LOC_MUM, entity_id: IDS.ENT,
    });
    // A single-name person keeps their one name, and gets a generated code.
    const priya = made.find((e) => e.user_id === String(b.id))!;
    expect(priya).toMatchObject({ first_name: 'Priya', last_name: '' });
    expect(String(priya.code)).not.toBe('');

    // Nothing about pay is set, so a new record cannot be paid until someone deliberately gives it a structure.
    expect(rahul.structure_id).toBeNull();
    expect(rahul.annual_ctc).toBeNull();
    // The link went through the one door, so it left a history row.
    expect(history(String(rahul.id)).some((h) => h.field === 'App login')).toBe(true);
  });

  it('is idempotent: an already-linked login is skipped, not duplicated', async () => {
    const l = seedLogin({ name: 'Sita Rao', email: 'sita@acme.test' });
    const first = ok(await api().post(`${P}/from-logins`).send({ user_ids: [String(l.id)], ...defaults() }));
    expect(first.created).toBe(1);

    const again = ok(await api().post(`${P}/from-logins`).send({ user_ids: [String(l.id)], ...defaults() }));
    expect(again).toMatchObject({ created: 0, skipped: 1 });
    expect(again.results[0].skipped).toBe('Already linked to an employee record.');
    expect((fake.tables.hrms_employees ?? []).filter((e) => e.user_id === String(l.id))).toHaveLength(1);
  });

  it('refuses to invent an org structure', async () => {
    const l = seedLogin({ name: 'Tarun Das', email: 'tarun@acme.test' });
    refused(await api().post(`${P}/from-logins`).send({ user_ids: [String(l.id)] }), 400, 'VALIDATION');
    refused(await api().post(`${P}/from-logins`).send({
      user_ids: [String(l.id)], entity_id: IDS.ENT, location_id: IDS.LOC_MUM, department_id: IDS.DEP,
    }), 400, 'VALIDATION');
    expect(fake.tables.hrms_employees ?? []).toHaveLength(0);
  });

  it('refuses a site that does not exist once, rather than reporting it per person', async () => {
    const l = seedLogin({ name: 'Uma Nair', email: 'uma@acme.test' });
    refused(await api().post(`${P}/from-logins`).send({ ...defaults(), user_ids: [String(l.id)], location_id: UNKNOWN }),
      404, 'NOT_FOUND', 'That site was not found.');
    refused(await api().post(`${P}/from-logins`).send({ ...defaults(), user_ids: [String(l.id)], entity_id: UNKNOWN }),
      404, 'NOT_FOUND', 'That legal entity was not found.');
    expect(fake.tables.hrms_employees ?? []).toHaveLength(0);
  });

  it('reports the rows it could not create instead of failing the batch', async () => {
    const good = seedLogin({ name: 'Vikram Iyer', email: 'vikram@acme.test' });
    const nameless = seedLogin({ name: '', email: 'nameless@acme.test' });
    const r = ok(await api().post(`${P}/from-logins`).send({ user_ids: [String(good.id), String(nameless.id), UNKNOWN], ...defaults() }));
    expect(r).toMatchObject({ created: 1, skipped: 2 });
    const byUser = Object.fromEntries((r.results as Row[]).map((x) => [x.user_id, x]));
    expect(byUser[String(nameless.id)]!.skipped).toBe('That login has no name.');
    expect(byUser[UNKNOWN]!.skipped).toBe('That login was not found.');
    expect((fake.tables.hrms_employees ?? [])).toHaveLength(1);
  });

  it('refuses an empty pick and an oversized batch', async () => {
    refused(await api().post(`${P}/from-logins`).send({ user_ids: [], ...defaults() }), 400, 'VALIDATION');
    refused(await api().post(`${P}/from-logins`).send({ user_ids: Array.from({ length: 501 }, () => UNKNOWN), ...defaults() }), 400, 'VALIDATION');
  });
});

describe('the gate', () => {
  it('is closed to anyone but the master admin, as themselves', async () => {
    user = { ...MASTER, impersonated_by: 'someone' };
    refused(await api().get(`${P}/report`), 403, 'FORBIDDEN', 'HRMS is not available while viewing as another user');
    user = { ...MASTER, role: 'admin', email: 'someone@example.com' };
    refused(await api().post(`${P}/link`).send({ employee_id: UNKNOWN, user_id: UNKNOWN }), 403, 'FORBIDDEN', 'HRMS is not available for your account');
    user = MASTER;
    ok(await api().get(`${P}/report`));
  });
});
