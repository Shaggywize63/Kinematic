/**
 * HRMS phase 23 (the monitoring ledger), driven over HTTP through the real router and services against the in-memory
 * PostgREST double (tests/helpers/hrmsFakeDb.ts), plus direct tests of the pure rules.
 *
 * This register governs what is done TO people, so the rules pinned here are the ethics rules, not conveniences:
 *
 *   - A BLOCKED PRACTICE CANNOT BE SWITCHED ON. Blocked means the company has decided it does not do this and does
 *     not offer it. The way back is a deliberate, recorded unblock that lands on off or considering — never on.
 *   - SWITCHING SOMETHING ON NEEDS A PURPOSE IN A FULL SENTENCE, A RETENTION PERIOD AND A NAMED REVIEWER. All three,
 *     in the same words the browser used.
 *   - STATUS MOVES ONLY THROUGH A NAMED ACT, each with its own log line. An edit cannot switch surveillance on as a
 *     side effect, and a practice is never created already running.
 *   - NOTHING RANKS OR SCORES A PERSON. There is no such field in the schema and no such key in any response, and
 *     the generated notice promises exactly that in words.
 *   - CONSENT IS READ FROM THE PRIVACY LEDGER, NEVER COPIED. A withdrawal recorded there is a gap here the same
 *     minute, and only the purposes the register relies on are read at all.
 *   - KEEPING DATA LONGER THAN THE POLICY WINDOW NEEDS A WRITTEN REASON, and the refusal names the window.
 *   - THE LOG OUTLIVES THE PRACTICE. Deleting a row must not erase the fact that it was once switched on.
 *
 * One rule is NOT provable here: the database trigger that refuses blocked -> on. The fake db has no notion of a
 * row's previous value, so the test below pins the SERVICE's refusal; the trigger is the second line of defence and
 * was proved against the live database.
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
import { IDS, MASTER, OTHER_ORG, seedCompany, seedPeople, uid } from './helpers/hrmsPayrollScenario';
import {
  canTurnOn, coveredPeople, DEFAULT_WINDOW_DAYS, monitoringCounts, MonitoringRow, noticeText, policyWindow,
  Person, retentionFlags, retentionText, validateTurnOn,
} from '../src/services/hrms/control/monitoringEngine';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fake = (require('../src/lib/supabase') as { __db: HrmsFakeDb }).__db;

let user: any = MASTER;
const app = express();
app.use(express.json({ limit: '5mb' }));
app.use((req: any, _res, next) => { req.user = user; next(); });
app.use('/hrms', hrmsRouter);
const api = () => request(app);
const P = '/hrms/monitoring';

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

const UNKNOWN = uid(999, 'd');
const DSG_FIELD = uid(21, 'd');
const stamp = { created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z' };

/** The three things switching something on needs. */
const TURN_ON = { purpose: 'We need the route to settle delivery disputes with customers.', retention_days: 30, reviewer: 'Priya, People team' };

const base = (over: Row = {}) => ({
  practice_key: 'gps_trail',
  name: 'Location while on duty',
  collects: 'Your position every fifteen minutes between your first and last check-in of the day.',
  coverage: { kind: 'all_staff', label: 'Everyone' },
  ...over,
});

async function add(over: Row = {}): Promise<Row> {
  return ok(await api().post(`${P}/practices`).send(base(over)), 201);
}
async function addOn(over: Row = {}): Promise<Row> {
  const p = await add(over);
  return ok(await api().post(`${P}/practices/${p.id}/on`).send(TURN_ON));
}

function seedRetentionRule(dataset: string, keepYears: number, id = uid(31, 'd')): string {
  (fake.tables.hrms_retention_rules ??= []).push({
    id, org_id: MASTER.org_id, client_id: null, dataset, keep_years: keepYears, basis: 'Company policy', action: 'delete', ...stamp,
  });
  return id;
}
function seedConsent(employeeId: string, purpose: string, withdrawnAt: string | null = null) {
  (fake.tables.hrms_consents ??= []).push({
    id: uid(40 + (fake.tables.hrms_consents ?? []).length, 'd'), org_id: MASTER.org_id, client_id: null,
    employee_id: employeeId, purpose, notice_version: 'v1', granted_at: '2026-02-01T00:00:00.000Z', withdrawn_at: withdrawnAt, ...stamp,
  });
}

let people: Record<string, Row>;

beforeEach(() => {
  fake.reset();
  user = MASTER;
  seedCompany(fake);
  people = seedPeople(fake);
  // A second designation, so coverage by designation can be told apart from coverage of everyone. The browser
  // prototype hard-coded three designation ids ('des_tl', 'des_ase', 'des_fe') — its own sample data; a real org's
  // are uuids, so who is covered is stated rather than guessed.
  (fake.tables.hrms_designations ??= []).push({ id: DSG_FIELD, org_id: MASTER.org_id, client_id: null, name: 'Field executive', grade: null, ...stamp });
  const bela = (fake.tables.hrms_employees ?? []).find((r) => r.id === people.bela.id)!;
  bela.designation_id = DSG_FIELD;
});

// ─────────────────────────── the pure rules ───────────────────────────
describe('the rules', () => {
  const asPerson = (r: Row): Person => ({
    id: String(r.id), name: String(r.first_name), status: String(r.status),
    designationId: r.designation_id ? String(r.designation_id) : null,
    locationId: r.location_id ? String(r.location_id) : null,
  });
  const row = (over: Partial<MonitoringRow> = {}): MonitoringRow => ({
    id: 'r1', key: 'k', name: 'Location while on duty', collects: 'Your position every fifteen minutes.',
    coverage: { kind: 'all_staff', label: 'Everyone' }, purpose: 'To settle delivery disputes with customers.',
    legalBasis: 'employment', visibleTo: ['Your manager'], retentionDays: 30, status: 'on', ...over,
  });

  it('only live staff are covered: somebody onboarding or gone is not watched', () => {
    const staff = (fake.tables.hrms_employees ?? []).map(asPerson);
    const all = coveredPeople(staff, { kind: 'all_staff', label: 'Everyone' });
    // seedPeople makes eight: seven active, Fay still onboarding.
    expect(staff).toHaveLength(8);
    expect(all).toHaveLength(7);
    expect(all.map((p) => p.name)).not.toContain('Fay');
    const left = coveredPeople(staff.map((p) => (p.name === 'Aarav' ? { ...p, status: 'exited' } : p)), { kind: 'all_staff', label: 'Everyone' });
    expect(left.map((p) => p.name)).not.toContain('Aarav');
    // 'on_notice' is still live — somebody serving notice is still at work.
    expect(coveredPeople([{ id: 'x', name: 'N', status: 'on_notice', designationId: null, locationId: null }], { kind: 'all_staff', label: 'Everyone' })).toHaveLength(1);
  });

  it('coverage by location and by designation name who they cover, instead of guessing', () => {
    const staff = (fake.tables.hrms_employees ?? []).map(asPerson);
    expect(coveredPeople(staff, { kind: 'location', locationId: IDS.LOC_MUM, label: 'Mumbai' }).map((p) => p.name)).toEqual(['Bela']);
    expect(coveredPeople(staff, { kind: 'designations', designationIds: [DSG_FIELD], label: 'Field executives' }).map((p) => p.name)).toEqual(['Bela']);
    // An empty list covers nobody rather than everybody — the safe way round.
    expect(coveredPeople(staff, { kind: 'designations', designationIds: [], label: 'None' })).toHaveLength(0);
    expect(coveredPeople(staff, { kind: 'location', locationId: null, label: 'Nowhere' })).toHaveLength(0);
  });

  it('retention reads as a person would say it', () => {
    expect(retentionText(0)).toBe('Not set');
    expect(retentionText(1)).toBe('1 day');
    expect(retentionText(90)).toBe('90 days');
    expect(retentionText(365)).toBe('1 year');
  });

  it('the policy window comes from the retention rule when there is one, and says where it came from', () => {
    expect(policyWindow([], { retentionRuleId: null })).toEqual({
      days: DEFAULT_WINDOW_DAYS, source: 'Default window of 90 days for monitoring data',
    });
    const rules = [{ id: 'rr1', dataset: 'Location trails', keepYears: 0.25 }];
    expect(policyWindow(rules, { retentionRuleId: 'rr1' })).toEqual({
      days: 92, source: 'Retention rule "Location trails" on the Privacy page',
    });
  });

  it('keeping data past the window is flagged — unless a reason is written down, or it is not running', () => {
    const over = row({ retentionDays: 400 });
    const flags = retentionFlags([], [over]);
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({ windowDays: 90, overBy: 310, action: 'Shorten to 90 days, or write down why 400 days is needed.' });
    expect(retentionFlags([], [row({ retentionDays: 400, retentionReason: 'A court case needs the trail kept.' })])).toHaveLength(0);
    expect(retentionFlags([], [row({ retentionDays: 400, status: 'off' })])).toHaveLength(0);
    expect(retentionFlags([], [row({ retentionDays: 400, status: 'blocked' })])).toHaveLength(0);
    expect(retentionFlags([], [row({ retentionDays: 400, status: 'considering' })])).toHaveLength(1);
  });

  it('switching on asks for a purpose in a full sentence, a period and a named reviewer', () => {
    expect(validateTurnOn({ purpose: 'because', retentionDays: 30, reviewer: 'Priya' })).toEqual({
      purpose: 'Say in a full sentence why this is needed (at least 15 characters).',
    });
    expect(validateTurnOn({ purpose: TURN_ON.purpose, retentionDays: 0, reviewer: 'Priya' })).toEqual({
      retentionDays: 'Enter a whole number of days from 1 to 3650.',
    });
    expect(validateTurnOn({ purpose: TURN_ON.purpose, retentionDays: 30.5, reviewer: 'Priya' })).toHaveProperty('retentionDays');
    expect(validateTurnOn({ purpose: TURN_ON.purpose, retentionDays: 4000, reviewer: 'Priya' })).toHaveProperty('retentionDays');
    expect(validateTurnOn({ purpose: TURN_ON.purpose, retentionDays: 30, reviewer: '  ' })).toEqual({
      reviewer: 'Name the person who will review this.',
    });
    expect(validateTurnOn({ purpose: TURN_ON.purpose, retentionDays: 30, reviewer: 'Priya' })).toEqual({});
  });

  it('a blocked practice is not switchable, and neither is one already on', () => {
    expect(canTurnOn({ status: 'off' })).toBe(true);
    expect(canTurnOn({ status: 'considering' })).toBe(true);
    expect(canTurnOn({ status: 'blocked' })).toBe(false);
    expect(canTurnOn({ status: 'on' })).toBe(false);
    expect(monitoringCounts([row(), row({ status: 'off' }), row({ status: 'blocked' }), row({ status: 'blocked' })]))
      .toEqual({ on: 1, off: 1, blocked: 2, considering: 0 });
  });

  it('the notice tells staff what is collected, what is not, and promises nobody is scored', () => {
    const text = noticeText([
      row({ name: 'Location while on duty', visibleTo: ['Your manager'] }),
      row({ name: 'Call recording', status: 'blocked' }),
      row({ name: 'Screen time', status: 'off' }),
      row({ name: 'Selfie check-in', status: 'considering' }),
    ], '2026-12-02');
    expect(text).toContain('Last updated: 2 Dec 2026');
    expect(text).toContain('What we collect');
    expect(text).toContain('   Who it covers: Everyone');
    expect(text).toContain('   How long we keep it: 30 days, then it is deleted');
    expect(text).toContain('   Basis: It is needed to do your job and to pay you correctly.');
    expect(text).toContain('- Call recording: we do not do this and we do not offer it.');
    expect(text).toContain('- Screen time: we do not do this.');
    expect(text).toContain('- Selfie check-in. If we decide to go ahead, we will update this notice before it starts.');
    expect(text).toContain('- We never use it to rank or score people.');
  });

  it('a consent basis says so, nobody to see it says "No one", and an empty register says nothing is collected', () => {
    const text = noticeText([row({ legalBasis: 'consent', consentPurpose: 'Location while on duty', visibleTo: [] })], '2026-12-02');
    expect(text).toContain('   Who can see it: No one');
    expect(text).toContain('   Basis: You have agreed to this, and you can take your agreement back at any time.');
    expect(noticeText([], '2026-12-02')).toContain('We do not collect anything through monitoring tools at the moment.');
  });
});

// ─────────────────────────── the register over HTTP ───────────────────────────
describe('the register', () => {
  it('a practice is added off, and cannot be added already switched on', async () => {
    const p = await add();
    expect(p).toMatchObject({ status: 'off', status_label: 'Off', retention_days: 0, retention_text: 'Not set', turned_on_at: null });
    refused(
      await api().post(`${P}/practices`).send(base({ practice_key: 'screen_time', status: 'on' })),
      400, 'VALIDATION',
      'A practice cannot be added already switched on. Add it, then switch it on with a purpose, a retention period and a reviewer.',
    );
    // The refused one was not written.
    expect((fake.tables.hrms_monitoring_practices ?? []).map((r) => r.practice_key)).toEqual(['gps_trail']);
  });

  it('a blocked practice needs a reason, a consent basis needs the purpose it relies on, and a key is used once', async () => {
    refused(await api().post(`${P}/practices`).send(base({ status: 'blocked' })), 400, 'VALIDATION', 'Say why the company does not do this.');
    refused(
      await api().post(`${P}/practices`).send(base({ legal_basis: 'consent' })),
      400, 'VALIDATION', 'Name the consent purpose this relies on, as it is written on the Privacy page.',
    );
    await add();
    refused(await api().post(`${P}/practices`).send(base()), 409, 'DUPLICATE', 'The register already has a practice with that key.');
    refused(await api().post(`${P}/practices`).send(base({ practice_key: 'Not A Key' })), 400, 'VALIDATION', /key is 2 to 60 characters/);
  });

  it('coverage has to name something real, so nobody is covered by a typo', async () => {
    refused(await api().post(`${P}/practices`).send(base({ coverage: { kind: 'location', locationId: UNKNOWN, label: 'Nowhere' } })), 404, 'NOT_FOUND', 'That location was not found.');
    refused(await api().post(`${P}/practices`).send(base({ coverage: { kind: 'location', label: 'Nowhere' } })), 400, 'VALIDATION', 'Choose the location this covers.');
    refused(await api().post(`${P}/practices`).send(base({ coverage: { kind: 'designations', designationIds: [DSG_FIELD, UNKNOWN], label: 'Field' } })), 404, 'NOT_FOUND', 'One of those designations was not found.');
    refused(await api().post(`${P}/practices`).send(base({ coverage: { kind: 'designations', designationIds: [], label: 'Field' } })), 400, 'VALIDATION', 'Choose at least one designation this covers.');
    expect(ok(await api().post(`${P}/practices`).send(base({ coverage: { kind: 'designations', designationIds: [DSG_FIELD], label: 'Field executives' } })), 201).coverage)
      .toMatchObject({ kind: 'designations', label: 'Field executives' });
  });
});

describe('switching on and off', () => {
  it('switching on needs all three, and records who did it and when', async () => {
    const p = await add();
    refused(await api().post(`${P}/practices/${p.id}/on`).send({ retention_days: 30, reviewer: 'Priya' }), 400, 'VALIDATION', 'Say in a full sentence why this is needed (at least 15 characters).');
    refused(await api().post(`${P}/practices/${p.id}/on`).send({ purpose: TURN_ON.purpose, reviewer: 'Priya' }), 400, 'VALIDATION', 'Enter a whole number of days from 1 to 3650.');
    refused(await api().post(`${P}/practices/${p.id}/on`).send({ purpose: TURN_ON.purpose, retention_days: 30 }), 400, 'VALIDATION', 'Name the person who will review this.');
    // Nothing was switched on by a refused attempt.
    expect(ok(await api().get(`${P}/practices/${p.id}`)).status).toBe('off');

    const on = ok(await api().post(`${P}/practices/${p.id}/on`).send(TURN_ON));
    expect(on).toMatchObject({
      status: 'on', purpose: TURN_ON.purpose, retention_days: 30, retention_text: '30 days',
      reviewer: TURN_ON.reviewer, turned_on_by: MASTER.name,
    });
    expect(on.turned_on_at).toBeTruthy();
    expect(on.reviewed_on).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const log = ok(await api().get(`${P}/log`));
    expect(log[0]).toMatchObject({
      action: 'Switched on', from_status: 'off', to_status: 'on', by: MASTER.name,
      purpose: TURN_ON.purpose, retention_days: 30, reviewer: TURN_ON.reviewer,
      detail: 'Kept for 30 days. Reviewed by Priya, People team.',
    });
    refused(await api().post(`${P}/practices/${p.id}/on`).send(TURN_ON), 409, 'CONFLICT', 'That practice is already on.');
  });

  it('A BLOCKED PRACTICE CANNOT BE SWITCHED ON, and unblocking lands on off, never straight on', async () => {
    const p = await add();
    ok(await api().post(`${P}/practices/${p.id}/block`).send({ reason: 'We have decided we do not record calls.' }));
    refused(
      await api().post(`${P}/practices/${p.id}/on`).send(TURN_ON),
      409, 'BLOCKED', 'A blocked practice cannot be switched on. Unblock it first, and record why.',
    );
    refused(await api().post(`${P}/practices/${p.id}/unblock`).send({}), 400, 'VALIDATION', 'Say why this is being unblocked.');
    const back = ok(await api().post(`${P}/practices/${p.id}/unblock`).send({ reason: 'The works council has asked us to look at it again.', to: 'considering' }));
    expect(back).toMatchObject({ status: 'considering', blocked_reason: null });
    // Only now, and only with all three.
    expect(ok(await api().post(`${P}/practices/${p.id}/on`).send(TURN_ON)).status).toBe('on');
    const actions = ok(await api().get(`${P}/log`)).map((l: Row) => l.action);
    expect(actions).toEqual(['Switched on', 'Unblocked', 'Blocked', 'Added to the register']);
  });

  it('blocking something that is running switches it off in the same act, and says so', async () => {
    const p = await addOn();
    const blocked = ok(await api().post(`${P}/practices/${p.id}/block`).send({ reason: 'The policy has changed: we no longer do this.' }));
    expect(blocked).toMatchObject({ status: 'blocked', blocked_reason: 'The policy has changed: we no longer do this.', turned_off_by: MASTER.name });
    expect(blocked.turned_off_at).toBeTruthy();
    expect(ok(await api().get(`${P}/log`))[0]).toMatchObject({ action: 'Switched off and blocked', from_status: 'on', to_status: 'blocked' });
    refused(await api().post(`${P}/practices/${p.id}/block`).send({ reason: 'again' }), 409, 'CONFLICT', 'That practice is already blocked.');
  });

  it('switching off needs no justification, and only a practice that is off can be taken up for consideration', async () => {
    const p = await addOn();
    expect(ok(await api().post(`${P}/practices/${p.id}/off`).send({})).status).toBe('off');
    refused(await api().post(`${P}/practices/${p.id}/off`).send({}), 409, 'CONFLICT', 'That practice is not on.');
    expect(ok(await api().post(`${P}/practices/${p.id}/consider`).send({ note: 'Asked legal to look at it.' })).status).toBe('considering');
    refused(await api().post(`${P}/practices/${p.id}/consider`).send({}), 409, 'CONFLICT', 'Only a practice that is off can be taken up for consideration.');
    refused(await api().post(`${P}/practices/${UNKNOWN}/unblock`).send({ reason: 'x' }), 404, 'NOT_FOUND', 'That monitoring practice was not found.');
  });

  it('AN EDIT CANNOT CHANGE THE STATUS: a rename never switches surveillance on', async () => {
    const p = await add();
    const edited = ok(await api().put(`${P}/practices/${p.id}`).send({
      name: 'Location on duty', status: 'on', retention_days: 900, turned_on_by: 'nobody',
    }));
    expect(edited).toMatchObject({ name: 'Location on duty', status: 'off', retention_days: 0, turned_on_by: null });
    const row = (fake.tables.hrms_monitoring_practices ?? [])[0]!;
    expect(row.status).toBe('off');
    expect(ok(await api().get(`${P}/log`)).map((l: Row) => l.action)).toEqual(['Details changed', 'Added to the register']);
  });

  it('an edit cannot leave a consent basis with nothing to check against, or strip the purpose of a running practice', async () => {
    const p = await addOn();
    refused(await api().put(`${P}/practices/${p.id}`).send({ legal_basis: 'consent' }), 400, 'VALIDATION', 'Name the consent purpose this relies on, as it is written on the Privacy page.');
    expect(ok(await api().put(`${P}/practices/${p.id}`).send({ legal_basis: 'consent', consent_purpose: 'Location while on duty' })).consent_purpose).toBe('Location while on duty');
    refused(await api().put(`${P}/practices/${p.id}`).send({ consent_purpose: '' }), 400, 'VALIDATION', 'Name the consent purpose this relies on, as it is written on the Privacy page.');
    refused(await api().put(`${P}/practices/${p.id}`).send({ purpose: 'because' }), 400, 'VALIDATION', 'Say in a full sentence why this is needed (at least 15 characters).');
  });
});

describe('retention and review', () => {
  it('a period past the policy window is refused until a reason is written down, and the refusal names the window', async () => {
    const p = await addOn();
    refused(
      await api().post(`${P}/practices/${p.id}/retention`).send({ retention_days: 400 }),
      400, 'VALIDATION', 'Default window of 90 days for monitoring data keeps this for 90 days. Shorten it, or write down why 400 days is needed.',
    );
    const kept = ok(await api().post(`${P}/practices/${p.id}/retention`).send({ retention_days: 400, retention_reason: 'A court case needs the trail kept.' }));
    expect(kept).toMatchObject({ retention_days: 400, retention_text: '400 days', retention_reason: 'A court case needs the trail kept.' });
    expect(ok(await api().get(`${P}/log`))[0]).toMatchObject({ action: 'Retention changed', retention_days: 400, detail: '30 days → 400 days. Reason: A court case needs the trail kept.' });
    refused(await api().post(`${P}/practices/${p.id}/retention`).send({ retention_days: 0 }), 400, 'VALIDATION', 'Enter a whole number of days from 1 to 3650.');
    refused(await api().post(`${P}/practices/${p.id}/retention`).send({ retention_days: 4000 }), 400, 'VALIDATION', 'Enter a whole number of days from 1 to 3650.');
  });

  it('a linked retention rule moves the window, and the rule has to exist', async () => {
    const ruleId = seedRetentionRule('Location trails', 2);
    const p = await addOn();
    refused(await api().post(`${P}/practices/${p.id}/retention`).send({ retention_days: 400, retention_rule_id: UNKNOWN }), 404, 'NOT_FOUND', 'That retention rule was not found.');
    // 2 years = 730 days, so 400 days is now inside the window and needs no reason.
    const kept = ok(await api().post(`${P}/practices/${p.id}/retention`).send({ retention_days: 400, retention_rule_id: ruleId }));
    expect(kept).toMatchObject({ retention_days: 400, retention_rule_id: ruleId, retention_reason: null });
    const led = ok(await api().get(`${P}/ledger`));
    expect(led.practices[0].window).toEqual({ days: 730, source: 'Retention rule "Location trails" on the Privacy page' });
    expect(led.retention_flags).toEqual([]);
  });

  it('the ledger flags a practice kept too long with no reason, naming what to do about it', async () => {
    const p = await add();
    // Written straight to the row, as a migration or an older client could leave it.
    (fake.tables.hrms_monitoring_practices ?? []).find((r) => r.id === p.id)!.retention_days = 400;
    ok(await api().post(`${P}/practices/${p.id}/on`).send({ ...TURN_ON, retention_days: 400, retention_reason: null }));
    const led = ok(await api().get(`${P}/ledger`));
    expect(led.retention_flags).toEqual([{
      practice_id: p.id, practice_name: 'Location while on duty', retention_days: 400, window_days: 90,
      source: 'Default window of 90 days for monitoring data', over_by: 310,
      action: 'Shorten to 90 days, or write down why 400 days is needed.',
    }]);
    expect(led.practices[0].over_window).toBe(true);
  });

  it('a review records who did it and the day they did it', async () => {
    const p = await add();
    refused(await api().post(`${P}/practices/${p.id}/review`).send({}), 400, 'VALIDATION', 'Name the person who will review this.');
    const reviewed = ok(await api().post(`${P}/practices/${p.id}/review`).send({ reviewer: 'Works council', note: 'Looked at it with legal.' }));
    expect(reviewed.reviewer).toBe('Works council');
    expect(reviewed.reviewed_on).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(ok(await api().get(`${P}/log`))[0]).toMatchObject({ action: 'Reviewed', reviewer: 'Works council', detail: 'Looked at it with legal.' });
  });
});

describe('consent', () => {
  it('consent is READ from the privacy ledger: a withdrawal there is a gap here, with the day it happened', async () => {
    const p = await add({ legal_basis: 'consent', consent_purpose: 'Location while on duty', coverage: { kind: 'designations', designationIds: [DSG_FIELD], label: 'Field executives' } });
    ok(await api().post(`${P}/practices/${p.id}/on`).send(TURN_ON));

    // Nobody has agreed yet.
    let led = ok(await api().get(`${P}/ledger`));
    expect(led.practices[0].consent).toMatchObject({ applicable: true, purpose: 'Location while on duty', covered: 1, withConsent: 0 });
    expect(led.consent_gaps).toEqual([{
      practice_id: p.id, practice_name: 'Location while on duty', employee_id: people.bela.id, employee_name: 'Bela Person', reason: 'never', since: null,
    }]);

    // Bela agrees.
    seedConsent(String(people.bela.id), 'Location while on duty');
    led = ok(await api().get(`${P}/ledger`));
    expect(led.practices[0].consent).toMatchObject({ covered: 1, withConsent: 1, missing: [] });
    expect(led.consent_gaps).toEqual([]);

    // She takes it back, on the privacy page. Nothing is written here.
    (fake.tables.hrms_consents ?? [])[0]!.withdrawn_at = '2026-11-20T09:00:00.000Z';
    led = ok(await api().get(`${P}/ledger`));
    expect(led.practices[0].consent).toMatchObject({ covered: 1, withConsent: 0 });
    expect(led.consent_gaps).toEqual([{
      practice_id: p.id, practice_name: 'Location while on duty', employee_id: people.bela.id, employee_name: 'Bela Person', reason: 'withdrawn', since: '2026-11-20',
    }]);
    expect(fake.tables.hrms_consents).toHaveLength(1);
  });

  it('a withdrawal followed by a fresh agreement counts, and consent is not asked about where it is not the basis', async () => {
    const p = await add({ legal_basis: 'consent', consent_purpose: 'Location while on duty', coverage: { kind: 'designations', designationIds: [DSG_FIELD], label: 'Field executives' } });
    seedConsent(String(people.bela.id), 'Location while on duty', '2026-10-01T00:00:00.000Z');
    seedConsent(String(people.bela.id), 'Location while on duty');
    expect(ok(await api().get(`${P}/ledger`)).practices[0].consent).toMatchObject({ covered: 1, withConsent: 1, missing: [] });

    ok(await api().put(`${P}/practices/${p.id}`).send({ legal_basis: 'employment' }));
    const led = ok(await api().get(`${P}/ledger`));
    expect(led.practices[0].consent).toMatchObject({ applicable: false, withConsent: 0, missing: [] });
    expect(led.consent_gaps).toEqual([]);
  });

  it('only the consent purposes the register relies on are read at all', async () => {
    seedConsent(String(people.aarav.id), 'Payroll processing');
    await add({ legal_basis: 'consent', consent_purpose: 'Location while on duty' });
    fake.log.length = 0;
    ok(await api().get(`${P}/ledger`));
    const reads = fake.log.filter((q) => q.table === 'hrms_consents');
    expect(reads).toHaveLength(1);
    expect(reads[0]!.filters.find((f) => f.t === 'in')).toMatchObject({ col: 'purpose', val: ['Location while on duty'] });

    // With no consent-basis practice, the consent ledger is not read at all.
    fake.reset();
    seedCompany(fake);
    seedPeople(fake);
    await add();
    fake.log.length = 0;
    ok(await api().get(`${P}/ledger`));
    expect(fake.log.filter((q) => q.table === 'hrms_consents')).toHaveLength(0);
  });
});

describe('the ledger and the notice', () => {
  it('the ledger counts the register, covers the right people, and carries the notice', async () => {
    await addOn();
    await add({ practice_key: 'call_recording', name: 'Call recording', status: 'blocked', blocked_reason: 'We have decided we do not do this.' });
    await add({ practice_key: 'screen_time', name: 'Screen time' });
    const led = ok(await api().get(`${P}/ledger`));
    expect(led.counts).toEqual({ on: 1, off: 1, blocked: 1, considering: 0 });
    expect(led.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const gps = led.practices.find((x: any) => x.practice.practice_key === 'gps_trail');
    expect(gps.covered).toBe(7);
    expect(led.notice).toContain('1. Location while on duty');
    expect(led.notice).toContain('- Call recording: we do not do this and we do not offer it.');

    const notice = ok(await api().get(`${P}/notice`));
    expect(notice.text).toBe(led.notice);
    expect(notice.today).toBe(led.today);
  });

  it('NOTHING IN THE LEDGER RANKS OR SCORES A PERSON — no such field, and the notice says so', async () => {
    await addOn({ legal_basis: 'consent', consent_purpose: 'Location while on duty' });
    const led = ok(await api().get(`${P}/ledger`));
    const text = JSON.stringify(led);
    for (const banned of ['"score"', '"rating"', '"rank"', '"ranking"', '"points"']) expect(text).not.toContain(banned);
    expect(led.notice).toContain('- We never use it to rank or score people.');
    // And the stored rows carry no such column either.
    for (const r of fake.tables.hrms_monitoring_practices ?? []) {
      expect(Object.keys(r).filter((k) => /score|rating|rank|points/i.test(k))).toEqual([]);
    }
  });

  it('the register says nothing about pay, and reads only the three facts coverage needs about a person', async () => {
    await addOn();
    fake.log.length = 0;
    ok(await api().get(`${P}/ledger`));
    const reads = fake.log.filter((q) => q.table === 'hrms_employees');
    expect(reads).toHaveLength(1);
    expect(reads[0]!.cols).toBe('id, first_name, last_name, status, designation_id, location_id');
    // Nothing sealed, nothing about money.
    for (const c of ['pan_enc', 'bank_enc', 'annual_ctc', 'aadhaar']) expect(reads[0]!.cols).not.toContain(c);
  });
});

describe('the trail, deletion and who may read any of it', () => {
  it('a practice that is on cannot be deleted, and the log outlives one that is', async () => {
    const p = await addOn();
    refused(
      await api().delete(`${P}/practices/${p.id}`),
      409, 'CONFLICT', 'That practice is switched on. Switch it off first — the register must not stop mentioning something that is still running.',
    );
    ok(await api().post(`${P}/practices/${p.id}/off`).send({}));
    expect(ok(await api().delete(`${P}/practices/${p.id}`))).toEqual({ deleted: true });
    expect(ok(await api().get(`${P}/practices`))).toEqual([]);

    // The decision trail keeps every line, with the key and the name the practice had.
    const log = ok(await api().get(`${P}/log`));
    expect(log.map((l: Row) => l.action)).toEqual(['Removed from the register', 'Switched off', 'Switched on', 'Added to the register']);
    for (const l of log) {
      expect(l.practice_id).toBeNull();
      expect(l).toMatchObject({ practice_key: 'gps_trail', practice_name: 'Location while on duty' });
    }
  });

  it("another org's register is unreachable, and its rows are untouched", async () => {
    const foreign = uid(77, 'd');
    (fake.tables.hrms_monitoring_practices ??= []).push({
      id: foreign, org_id: OTHER_ORG, client_id: null, practice_key: 'gps_trail', name: 'Theirs',
      collects: 'Their position.', coverage: { kind: 'all_staff', label: 'Everyone' }, purpose: '', visible_to: [],
      status: 'on', legal_basis: 'employment', consent_purpose: null, retention_days: 30, retention_reason: null,
      retention_rule_id: null, reviewer: 'Theirs', reviewed_on: null, blocked_reason: null,
      turned_on_by: 'Them', turned_on_at: '2026-01-01T00:00:00.000Z', turned_off_by: null, turned_off_at: null, ...stamp,
    });
    expect(ok(await api().get(`${P}/practices`))).toEqual([]);
    expect(ok(await api().get(`${P}/ledger`)).counts).toEqual({ on: 0, off: 0, blocked: 0, considering: 0 });
    refused(await api().get(`${P}/practices/${foreign}`), 404, 'NOT_FOUND', 'That monitoring practice was not found.');
    refused(await api().post(`${P}/practices/${foreign}/off`).send({}), 404, 'NOT_FOUND');
    refused(await api().post(`${P}/practices/${foreign}/on`).send(TURN_ON), 404, 'NOT_FOUND');
    refused(await api().put(`${P}/practices/${foreign}`).send({ name: 'Mine now' }), 404, 'NOT_FOUND');
    refused(await api().delete(`${P}/practices/${foreign}`), 404, 'NOT_FOUND');
    // Their key is free for us to use, because the unique is per org.
    expect(await api().post(`${P}/practices`).send(base()).then((r) => r.status)).toBe(201);
    const theirs = (fake.tables.hrms_monitoring_practices ?? []).find((r) => r.id === foreign)!;
    expect(theirs).toMatchObject({ name: 'Theirs', status: 'on', turned_on_by: 'Them' });
  });

  it('the register is closed to anyone but the master admin, as themselves', async () => {
    const p = await add();
    user = { ...MASTER, impersonated_by: 'someone' };
    refused(await api().get(`${P}/ledger`), 403, 'FORBIDDEN', 'HRMS is not available while viewing as another user');
    user = { ...MASTER, role: 'admin', email: 'someone@example.com' };
    refused(await api().get(`${P}/notice`), 403, 'FORBIDDEN', 'HRMS is not available for your account');
    refused(await api().post(`${P}/practices/${p.id}/on`).send(TURN_ON), 403, 'FORBIDDEN');
    user = MASTER;
    expect(ok(await api().get(`${P}/practices/${p.id}`)).id).toBe(String(p.id));
  });

  it('a practice that does not exist is a 404, a bad id a 400, and a missing table a 503', async () => {
    refused(await api().get(`${P}/practices/${UNKNOWN}`), 404, 'NOT_FOUND');
    refused(await api().get(`${P}/practices/not-an-id`), 400, 'VALIDATION', 'Invalid id');
    fake.missing.add('hrms_monitoring_practices');
    refused(await api().get(`${P}/ledger`), 503, 'HRMS_NOT_READY');
  });
});
