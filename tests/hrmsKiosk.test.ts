/**
 * HRMS phase 19 (Site kiosk on the server), driven over HTTP through the real routers and services against the
 * in-memory PostgREST double (tests/helpers/hrmsFakeDb.ts).
 *
 * The punch endpoint is the only part of HRMS a non-admin device reaches, so these are the rules worth pinning:
 *
 *   - NEITHER SECRET IS STORED. A device token is shown ONCE and kept as a `t1:` SHA-256 hash; a PIN is kept as an
 *     `s1:` salted scrypt hash. No response anywhere contains either, and the digits do not appear in any table.
 *   - TWO CREDENTIALS, BOTH NEEDED: the device token AND the worker's PIN.
 *   - THE TOKEN CARRIES THE TENANT AND THE SITE. There is no org or site field in the punch body, so no header can
 *     punch into another company's attendance, and a tablet cannot punch a person posted at another site.
 *   - THE TABLET IS TRUSTED FOR NOTHING IT COULD LIE ABOUT: the time is the server's, and so is the verdict. A body
 *     that tries to assert a time, a result or "late: false" changes nothing.
 *   - BRUTE FORCE IS BOUNDED BY SERVER STATE: wrong PINs count in the database, the Nth locks the person out, and the
 *     counter survives anything the tablet does.
 *   - NO REAL PERSON IS TURNED AWAY. A doubtful punch is RECORDED, FLAGGED and raises an exception; only a double tap
 *     inside the window is unrecorded.
 *   - AN UNKNOWN EMPLOYEE NUMBER AND A WRONG PIN READ THE SAME, so the gate cannot be used to enumerate staff.
 *   - NO BIOMETRICS: no column, anywhere.
 * Plus the missing-OUT sweep, corrections, retention and tenant scoping.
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
import kioskPublicRouter from '../src/routes/kiosk-public.routes';
import { errorHandler } from '../src/middleware/errorHandler';
import type { HrmsFakeDb, Row } from './helpers/hrmsFakeDb';
import { IDS, MASTER, OTHER_ORG, seedCompany, seedPeople, uid } from './helpers/hrmsPayrollScenario';
import { DEFAULT_RULES, fmtHm, istNow, toAbs } from '../src/services/hrms/kiosk/engine';
import { hashDeviceToken, pinMatches } from '../src/services/hrms/kiosk/credentials';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fake = (require('../src/lib/supabase') as { __db: HrmsFakeDb }).__db;

let user: any = MASTER;
const app = express();
app.use(express.json({ limit: '5mb' }));
// The punch route is mounted BEFORE any auth, exactly as app.ts mounts it.
app.use('/kiosk', kioskPublicRouter);
app.use((req: any, _res, next) => { req.user = user; next(); });
app.use('/hrms', hrmsRouter);
// The punch router has no error handler of its own (HRMS's router carries one), so mount the app's, exactly as
// app.ts does — otherwise a refusal here would arrive as a bare status with an empty body.
app.use(errorHandler);

const api = () => request(app);
const P = '/hrms/kiosk';
const UNKNOWN_ID = '99999999-9999-4999-8999-999999999999';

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

/**
 * Serialise WITHOUT the random-hex values — hashes, tokens and uuids.
 *
 * Use this, not `serialised`, when asserting that a short secret like a four-digit PIN is not stored. The old
 * assertion checked the whole blob, which includes `pin_hash`: a 32-hex salt plus a 64-hex digest. Hex digits
 * include 0-9, so any given four-digit PIN turns up inside that 96-character string by pure coincidence about
 * once in 714 runs (measured) — and it duly did, failing CI on main with a hash that happened to read
 * `...9faf160` + `8341` + `305fd...`. That failure said nothing about whether the PIN was stored; the test was
 * simply asking a question it could not ask that way. Random uuids carry the same hazard, more rarely.
 *
 * What still guarantees the real property: the `pin_hash` format regex, `pinMatches` proving the hash verifies the
 * right PIN and rejects a wrong one, and this check over every OTHER field. A long secret (a device token) has no
 * meaningful coincidence rate, so those assertions keep using `serialised`.
 */
const withoutRandomHex = (v: unknown) =>
  JSON.stringify(v, (k, val) => ((k === 'pin_hash' || k === 'token_hash' || k === 'token' || /(^|_)id$/.test(k)) ? undefined : val));

// ── the clock, pinned ────────────────────────────────────────────────────────
//
// Every shift below is expressed as an offset from "now", and `hm()` wraps past midnight. That made the suite
// fail for ~11 hours of every day: before 11:20 IST, SHIFT_OVER's "started 680 minutes ago, ended 200 minutes
// ago" wrapped to 23:03 → 07:03 — a MIDNIGHT-SPANNING window still flagged `is_night: false`, which the board
// and the sweep rightly refuse to read as a finished day shift. The fixture was wrong, not the engine: there is
// no day shift that ended 200 minutes ago when the time is 02:00. So the clock is pinned to an afternoon, where
// every offset this file uses (-680 .. +480) stays inside the same day and means what it says at any hour.
//
// Only `Date` is faked. The timers stay real, because supertest and the express stack need them.
jest.useFakeTimers({
  doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'requestAnimationFrame', 'cancelAnimationFrame',
    'requestIdleCallback', 'cancelIdleCallback', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval',
    'setTimeout', 'clearTimeout'],
});
jest.setSystemTime(new Date('2026-06-15T09:30:00.000Z'));   // 15:00 IST
afterAll(() => { jest.useRealTimers(); });

// ── a shift built around the moment the suite runs, so lateness is deterministic ──
const NOW = istNow();
/** A time-of-day `offset` minutes from now, wrapping midnight. */
const hm = (offset: number) => fmtHm(NOW.minute + offset);

const SHIFT_ON_TIME = uid(21, 'f');    // starts now: an IN right now is on time
const SHIFT_LATE = uid(22, 'f');       // started 90 minutes ago, 10 minutes grace
const SHIFT_OVER = uid(23, 'f');       // ended well before now: an IN now is outside the window

function seedShifts(org = MASTER.org_id) {
  const stamp = { org_id: org, client_id: null, created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z' };
  (fake.tables.hrms_shifts ??= []).push(
    { id: SHIFT_ON_TIME, name: 'General', start: hm(0), end: hm(480), break_minutes: 30, grace_minutes: 10, full_day_hours: 8, half_day_hours: 4, is_night: false, color: '#3E9EFF', ...stamp },
    { id: SHIFT_LATE, name: 'Early', start: hm(-90), end: hm(390), break_minutes: 30, grace_minutes: 10, full_day_hours: 8, half_day_hours: 4, is_night: false, color: '#3E9EFF', ...stamp },
    // Ended 200 minutes ago; with a 120-minute late window, a punch now is outside it.
    { id: SHIFT_OVER, name: 'Done', start: hm(-680), end: hm(-200), break_minutes: 30, grace_minutes: 10, full_day_hours: 8, half_day_hours: 4, is_night: false, color: '#3E9EFF', ...stamp },
  );
}

let people: Record<string, Row>;
beforeAll(() => { process.env.HRMS_DATA_KEY = 'api-test-hrms-data-key-0123456789abcdef'; });
beforeEach(() => {
  fake.reset(); user = MASTER; seedCompany(fake); people = seedPeople(fake); seedShifts();
  for (const level of ['error', 'warn'] as const) jest.spyOn(logger, level).mockImplementation((() => undefined) as never);
});
afterEach(() => { jest.restoreAllMocks(); });

// ── shorthands ───────────────────────────────────────────────────────────────
/** Bela is posted at Mumbai (IDS.LOC_MUM); Aarav is at Delhi HQ. */
const BELA = () => String(people.bela!.id);
const BELA_CODE = () => String(people.bela!.code);
const AARAV = () => String(people.aarav!.id);

const setShift = (employeeId: string, shiftId: string | null) => {
  const e = (fake.tables.hrms_employees ?? []).find((r) => r.id === employeeId)!;
  e.shift_id = shiftId;
};

const enrol = async (over: Record<string, unknown> = {}): Promise<{ device: Row; token: string }> => {
  const r = ok(await api().post(`${P}/devices`).send({ name: 'Mumbai gate', location_id: IDS.LOC_MUM, ...over }));
  return { device: r.device, token: r.token };
};

const setPin = (employeeId: string, pin = '8341') => api().post(`${P}/pins/${employeeId}`).send({ pin });

const punch = (token: string, body: Record<string, unknown>) =>
  api().post('/kiosk/punch').set('X-Kiosk-Token', token).send(body);

const deviceRow = (id: string): Row => (fake.tables.hrms_kiosk_devices ?? []).find((r) => r.id === id)!;
const pinRow = (employeeId: string): Row | undefined => (fake.tables.hrms_kiosk_pins ?? []).find((r) => r.employee_id === employeeId);
const punchRows = (): Row[] => fake.tables.hrms_kiosk_punches ?? [];
const excRows = (): Row[] => fake.tables.hrms_kiosk_exceptions ?? [];

describe('device enrolment', () => {
  it('shows the token once, stores only its hash and hint, and never returns either again', async () => {
    const { device, token } = await enrol();
    expect(token).toMatch(/^[\w-]{20,}$/);
    expect(device).toMatchObject({ enrolled: true, status: 'active', token_hint: token.slice(-4) });

    // Stored hashed, and the token itself is nowhere in the row.
    const row = deviceRow(String(device.id));
    expect(String(row.token_hash)).toMatch(/^t1:[0-9a-f]{64}$/);
    expect(String(row.token_hash)).toBe(hashDeviceToken(token));
    expect(serialised(row)).not.toContain(token);

    // No later read hands the token or its hash back.
    const boot = ok(await api().get(`${P}/bootstrap`));
    expect(serialised(boot)).not.toContain(token);
    expect(serialised(boot)).not.toContain(String(row.token_hash));
    expect(boot.devices[0]).toMatchObject({ enrolled: true, token_hint: token.slice(-4) });
    expect(boot.devices[0].token_hash).toBeUndefined();
  });

  it('rotating issues a new token and kills the old one immediately', async () => {
    const { device, token: first } = await enrol();
    await setPin(BELA());
    setShift(BELA(), SHIFT_ON_TIME);
    ok(await punch(first, { code: BELA_CODE(), pin: '8341', direction: 'in' }));

    const r = ok(await api().post(`${P}/devices/${device.id}/rotate`).send({}));
    expect(r.token).not.toBe(first);
    expect(r.device.token_hint).toBe(r.token.slice(-4));
    refused(await punch(first, { code: BELA_CODE(), pin: '8341', direction: 'out' }), 401, 'KIOSK_DEVICE_UNKNOWN', 'This device is not recognised.');
    ok(await punch(r.token, { code: BELA_CODE(), pin: '8341', direction: 'out' }));
  });

  it('revoking clears the token outright, so flipping the status back cannot revive it', async () => {
    const { device, token } = await enrol();
    await setPin(BELA());
    const r = ok(await api().post(`${P}/devices/${device.id}/revoke`).send({ reason: 'Tablet lost on site' }));
    expect(r).toMatchObject({ status: 'revoked', enrolled: false, token_hint: null });
    expect(deviceRow(String(device.id)).token_hash).toBeNull();
    refused(await punch(token, { code: BELA_CODE(), pin: '8341', direction: 'in' }), 401, 'KIOSK_DEVICE_UNKNOWN');

    // Hand-reactivating the row leaves no usable credential behind.
    deviceRow(String(device.id)).status = 'active';
    refused(await punch(token, { code: BELA_CODE(), pin: '8341', direction: 'in' }), 401, 'KIOSK_DEVICE_UNKNOWN');
  });

  it('refuses a device for a site that does not exist', async () => {
    refused(await api().post(`${P}/devices`).send({ name: 'Nowhere', location_id: UNKNOWN_ID }), 404, 'NOT_FOUND', 'That site was not found.');
  });
});

describe('PINs', () => {
  it('stores a salted scrypt hash, never the digits, and returns neither', async () => {
    const res = ok(await setPin(BELA(), '8341'));
    expect(res).toMatchObject({ employee_id: BELA(), set: true, locked: false, tries: 0 });
    const row = pinRow(BELA())!;
    expect(String(row.pin_hash)).toMatch(/^s1:[0-9a-f]{32}:[0-9a-f]{64}$/);
    // Every field except the hash itself — see `withoutRandomHex`. The hash is covered by the regex above and by
    // pinMatches below, which is what actually proves it is a hash of this PIN and not the PIN.
    expect(withoutRandomHex(row)).not.toContain('8341');
    expect(pinMatches(String(row.pin_hash), '8341')).toBe(true);
    expect(pinMatches(String(row.pin_hash), '8342')).toBe(false);

    const boot = ok(await api().get(`${P}/bootstrap`));
    expect(withoutRandomHex(boot)).not.toContain('8341');
    // The hash is a long string, so this one has no coincidence rate worth worrying about.
    expect(serialised(boot)).not.toContain(String(row.pin_hash));
    expect(boot.pins[0]).toMatchObject({ employee_id: BELA(), set: true });
    expect(boot.pins[0].pin_hash).toBeUndefined();
  });

  it('refuses a PIN that is not four digits, and one everybody guesses', async () => {
    refused(await setPin(BELA(), '12'), 400, 'VALIDATION', 'A PIN is four digits.');
    refused(await setPin(BELA(), 'abcd'), 400, 'VALIDATION', 'A PIN is four digits.');
    refused(await setPin(BELA(), '1234'), 400, 'VALIDATION', 'That PIN is too easy to guess. Pick another four digits.');
    refused(await setPin(BELA(), '0000'), 400, 'VALIDATION', 'That PIN is too easy to guess. Pick another four digits.');
    expect(pinRow(BELA())).toBeUndefined();
  });

  it('a plaintext PIN sitting in the column cannot authenticate', async () => {
    const { token } = await enrol();
    await setPin(BELA(), '8341');
    // Simulate the mistake the schema's CHECK also forbids: digits where a hash belongs.
    pinRow(BELA())!.pin_hash = '8341';
    refused(await punch(token, { code: BELA_CODE(), pin: '8341', direction: 'in' }), 401, 'KIOSK_BAD_CREDENTIALS');
  });
});

describe('the punch: credentials', () => {
  it('needs both the device token and the PIN', async () => {
    const { token } = await enrol();
    await setPin(BELA(), '8341');
    setShift(BELA(), SHIFT_ON_TIME);

    // No token at all.
    refused(await api().post('/kiosk/punch').send({ code: BELA_CODE(), pin: '8341', direction: 'in' }), 401, 'KIOSK_DEVICE_UNKNOWN');
    // A made-up token.
    refused(await punch('not-a-real-token', { code: BELA_CODE(), pin: '8341', direction: 'in' }), 401, 'KIOSK_DEVICE_UNKNOWN');
    // The right token, the wrong PIN.
    refused(await punch(token, { code: BELA_CODE(), pin: '8342', direction: 'in' }), 401, 'KIOSK_BAD_CREDENTIALS', /Wrong PIN\. 2 tries left\./);
    // Both right.
    expect(ok(await punch(token, { code: BELA_CODE(), pin: '8341', direction: 'in' }))).toMatchObject({ recorded: true, result: 'accepted' });
  });

  it('an unknown employee number reads exactly like a wrong PIN', async () => {
    const { token } = await enrol();
    await setPin(BELA(), '8341');
    const res = await punch(token, { code: 'EMP-9999', pin: '8341', direction: 'in' });
    refused(res, 401, 'KIOSK_BAD_CREDENTIALS', 'Employee number or PIN is wrong.');
    // Nothing is recorded, and nothing about the site leaks.
    expect(punchRows()).toHaveLength(0);
    expect(serialised(res.body)).not.toContain('Bela');
  });

  it('a person with no PIN is told who to ask, not that they do not exist', async () => {
    const { token } = await enrol();
    refused(await punch(token, { code: BELA_CODE(), pin: '8341', direction: 'in' }), 401, 'KIOSK_BAD_CREDENTIALS',
      'No PIN is set for you yet. Ask your supervisor or HR.');
  });

  it('locks the person out after the allowed tries, in server state the tablet cannot reset', async () => {
    const { token } = await enrol();
    await setPin(BELA(), '8341');
    refused(await punch(token, { code: BELA_CODE(), pin: '0001', direction: 'in' }), 401, 'KIOSK_BAD_CREDENTIALS', /2 tries left/);
    expect(Number(pinRow(BELA())!.tries)).toBe(1);
    refused(await punch(token, { code: BELA_CODE(), pin: '0002', direction: 'in' }), 401, 'KIOSK_BAD_CREDENTIALS', /1 try left/);
    const third = await punch(token, { code: BELA_CODE(), pin: '0003', direction: 'in' });
    refused(third, 423, 'KIOSK_LOCKED', new RegExp(`locked for ${DEFAULT_RULES.lockoutMin} minutes`));

    // The lockout is in the database, so a fresh "app start" (and even the right PIN) is still locked out.
    expect(pinRow(BELA())!.locked_until).not.toBeNull();
    refused(await punch(token, { code: BELA_CODE(), pin: '8341', direction: 'in' }), 423, 'KIOSK_LOCKED', /Try again in/);
    expect(punchRows()).toHaveLength(0);

    // A supervisor can lift it without knowing or changing the PIN.
    const after = ok(await api().post(`${P}/pins/${BELA()}/unlock`).send({}));
    expect(after).toMatchObject({ locked: false, tries: 0 });
    setShift(BELA(), SHIFT_ON_TIME);
    expect(ok(await punch(token, { code: BELA_CODE(), pin: '8341', direction: 'in' }))).toMatchObject({ recorded: true });
  });

  it('a correct PIN resets the try count', async () => {
    const { token } = await enrol();
    await setPin(BELA(), '8341');
    setShift(BELA(), SHIFT_ON_TIME);
    refused(await punch(token, { code: BELA_CODE(), pin: '0001', direction: 'in' }), 401, 'KIOSK_BAD_CREDENTIALS');
    expect(Number(pinRow(BELA())!.tries)).toBe(1);
    ok(await punch(token, { code: BELA_CODE(), pin: '8341', direction: 'in' }));
    expect(Number(pinRow(BELA())!.tries)).toBe(0);
    expect(pinRow(BELA())!.last_used_at).not.toBeNull();
  });
});

describe('the punch: what the tablet is NOT trusted for', () => {
  it('takes the tenant and the site from the token, so a body cannot reach another org or site', async () => {
    const { token } = await enrol();                       // Mumbai
    await setPin(BELA(), '8341');
    await setPin(AARAV(), '7625');                         // Aarav is posted at Delhi HQ
    setShift(BELA(), SHIFT_ON_TIME);

    // Aarav is not at this device's site: same refusal as an unknown number.
    refused(await punch(token, { code: String(people.aarav!.code), pin: '7625', direction: 'in' }), 401, 'KIOSK_BAD_CREDENTIALS',
      'Employee number or PIN is wrong.');

    // An org or site in the body changes nothing.
    const res = ok(await punch(token, { code: BELA_CODE(), pin: '8341', direction: 'in', org_id: OTHER_ORG, location_id: IDS.LOC_DEL }));
    expect(res.recorded).toBe(true);
    expect(punchRows()).toHaveLength(1);
    expect(punchRows()[0]!.org_id).toBe(MASTER.org_id);
  });

  it('times the punch itself and ignores any time or verdict the body asserts', async () => {
    const { token } = await enrol();
    await setPin(BELA(), '8341');
    setShift(BELA(), SHIFT_ON_TIME);
    const res = ok(await punch(token, {
      code: BELA_CODE(), pin: '8341', direction: 'in',
      minute: 1, punch_date: '2020-01-01', result: 'accepted', flags: [], late_by: 0,
    }));
    const row = punchRows()[0]!;
    expect(row.punch_date).toBe(NOW.date);
    expect(Number(row.minute)).toBeGreaterThanOrEqual(NOW.minute);
    expect(row.minute).not.toBe(1);
    expect(res.at).toBe(fmtHm(Number(row.minute)));
  });

  it('a device with no site cannot punch at all', async () => {
    const { device, token } = await enrol();
    await setPin(BELA(), '8341');
    deviceRow(String(device.id)).location_id = null;
    refused(await punch(token, { code: BELA_CODE(), pin: '8341', direction: 'in' }), 409, 'KIOSK_DEVICE_NO_SITE',
      'This device has no site set. Ask HR to set one.');
  });

  it('records the attempt against the device, so a tablet that keeps failing is still visible', async () => {
    const { device, token } = await enrol();
    expect(deviceRow(String(device.id)).last_seen_at).toBeNull();
    refused(await punch(token, { code: 'EMP-9999', pin: '1111', direction: 'in' }), 401, 'KIOSK_BAD_CREDENTIALS');
    expect(deviceRow(String(device.id)).last_seen_at).not.toBeNull();
  });
});

describe('the punch rules', () => {
  const ready = async () => {
    const { token } = await enrol();
    await setPin(BELA(), '8341');
    setShift(BELA(), SHIFT_ON_TIME);
    return token;
  };

  it('accepts an on-time IN and says so in the dashboard\'s words', async () => {
    const token = await ready();
    const res = ok(await punch(token, { code: BELA_CODE(), pin: '8341', direction: 'in' }));
    expect(res).toMatchObject({ recorded: true, result: 'accepted', flags: [], late_by: null });
    expect(res.headline).toMatch(/^Punched IN at \d{2}:\d{2}$/);
    expect(res.message).toBe('Recorded. Have a good shift.');
  });

  it('ignores a double tap without recording it, and tells the person it is already in', async () => {
    const token = await ready();
    ok(await punch(token, { code: BELA_CODE(), pin: '8341', direction: 'in' }));
    const res = ok(await punch(token, { code: BELA_CODE(), pin: '8341', direction: 'in' }));
    expect(res).toMatchObject({ recorded: false, result: 'ignored', flags: ['duplicate'], headline: 'Already recorded' });
    expect(punchRows()).toHaveLength(1);
    expect(excRows()).toHaveLength(0);
  });

  it('flags an OUT with no IN, records it, and raises one exception', async () => {
    const token = await ready();
    const res = ok(await punch(token, { code: BELA_CODE(), pin: '8341', direction: 'out' }));
    expect(res).toMatchObject({ recorded: true, result: 'flagged', headline: 'OUT recorded, HR will review' });
    expect(res.flags).toContain('out_without_in');
    expect(punchRows()).toHaveLength(1);
    const exc = excRows();
    expect(exc).toHaveLength(1);
    expect(exc[0]).toMatchObject({ kind: 'out_without_in', status: 'open', employee_id: BELA() });
    expect(String(exc[0]!.detail)).toContain('OUT');
  });

  it('flags a punch on a rostered weekly off', async () => {
    const token = await ready();
    const dow = new Date(`${NOW.date}T00:00:00Z`).getUTCDay();
    const offset = (dow + 6) % 7;
    const weekStart = new Date(Date.parse(`${NOW.date}T00:00:00Z`) - offset * 86400000).toISOString().slice(0, 10);
    const days: (string | null)[] = Array.from({ length: 7 }, () => null);
    days[offset] = 'off';
    (fake.tables.hrms_roster ??= []).push({
      id: uid(31, 'r'), org_id: MASTER.org_id, client_id: null, employee_id: BELA(), week_start: weekStart, days,
      created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    });
    const res = ok(await punch(token, { code: BELA_CODE(), pin: '8341', direction: 'in' }));
    expect(res.flags).toContain('weekly_off');
    expect(res.result).toBe('flagged');
    expect(res.message).toContain('The roster has you off today.');
    expect(excRows()[0]).toMatchObject({ kind: 'weekly_off' });
  });

  it('a late IN is accepted, not flagged — lateness is a fact, not a review', async () => {
    const { token } = await enrol();
    await setPin(BELA(), '8341');
    setShift(BELA(), SHIFT_LATE);
    const res = ok(await punch(token, { code: BELA_CODE(), pin: '8341', direction: 'in' }));
    expect(res).toMatchObject({ recorded: true, result: 'accepted' });
    expect(res.flags).toEqual(['late']);
    expect(res.late_by).toBeGreaterThanOrEqual(89);
    expect(res.message).toContain('after the shift start');
    expect(excRows()).toHaveLength(0);   // late alone raises nothing for HR
  });

  it('flags a punch outside the shift window', async () => {
    const { token } = await enrol();
    await setPin(BELA(), '8341');
    setShift(BELA(), SHIFT_OVER);
    const res = ok(await punch(token, { code: BELA_CODE(), pin: '8341', direction: 'in' }));
    expect(res.flags).toContain('outside_shift');
    expect(res.result).toBe('flagged');
    expect(excRows()[0]).toMatchObject({ kind: 'outside_shift' });
  });

  it('raises the same exception only once, however many times the sweep or a repeat runs', async () => {
    const token = await ready();
    ok(await punch(token, { code: BELA_CODE(), pin: '8341', direction: 'out' }));
    expect(excRows()).toHaveLength(1);
    const key = String(excRows()[0]!.key);
    // A second identical punch at the same minute would carry the same key.
    ok(await api().post(`${P}/sweep`).send({}));
    ok(await api().post(`${P}/sweep`).send({}));
    expect(excRows().filter((e) => e.key === key)).toHaveLength(1);
  });
});

describe('the board, the sweep and exceptions', () => {
  it('shows who is in, and who is late and not in', async () => {
    const { token, device } = await enrol();
    await setPin(BELA(), '8341');
    setShift(BELA(), SHIFT_ON_TIME);
    // Chitra is at Delhi, so she is not on this site's board at all.
    ok(await punch(token, { code: BELA_CODE(), pin: '8341', direction: 'in' }));

    const b = ok(await api().get(`${P}/board/${IDS.LOC_MUM}`));
    const bela = (b.rows as Row[]).find((r) => r.employeeId === BELA())!;
    expect(bela).toMatchObject({ status: 'in' });
    expect(String(bela.detail)).toMatch(/^In since \d{2}:\d{2}/);
    expect((b.rows as Row[]).some((r) => r.employeeId === AARAV())).toBe(false);

    const boot = ok(await api().get(`${P}/bootstrap`));
    expect(boot.boards).toHaveLength(1);
    expect(boot.boards[0]).toMatchObject({ device_id: String(device.id), location_id: IDS.LOC_MUM, location_name: 'Mumbai' });
  });

  it('the sweep finds a missing OUT and raises it once; resolving keeps the row', async () => {
    const { token } = await enrol();
    await setPin(BELA(), '8341');
    setShift(BELA(), SHIFT_OVER);      // the shift ended long ago, so an IN with no OUT is overdue
    ok(await punch(token, { code: BELA_CODE(), pin: '8341', direction: 'in' }));

    const first = ok(await api().post(`${P}/sweep`).send({}));
    expect(first.raised).toBeGreaterThanOrEqual(1);
    const missing = excRows().find((e) => e.kind === 'missing_out')!;
    expect(missing).toMatchObject({ status: 'open', employee_id: BELA() });
    expect(String(missing.detail)).toContain('no OUT');

    // Idempotent.
    expect(ok(await api().post(`${P}/sweep`).send({})).raised).toBe(0);

    refused(await api().post(`${P}/exceptions/${missing.id}/resolve`).send({ resolution: '   ' }), 400, 'VALIDATION',
      'Say what you decided, in a few words.');
    const resolved = ok(await api().post(`${P}/exceptions/${missing.id}/resolve`).send({ resolution: 'Left by the back gate; OUT added by hand.' }));
    expect(resolved).toMatchObject({ status: 'resolved', resolved_by: MASTER.name, resolution: 'Left by the back gate; OUT added by hand.' });
    refused(await api().post(`${P}/exceptions/${missing.id}/resolve`).send({ resolution: 'again' }), 400, 'VALIDATION', 'That exception is already resolved.');
    // The record that somebody looked survives.
    expect(excRows().find((e) => e.id === missing.id)).toBeTruthy();
  });

  it('the board flags the person whose shift ended with no OUT', async () => {
    const { token } = await enrol();
    await setPin(BELA(), '8341');
    setShift(BELA(), SHIFT_OVER);
    ok(await punch(token, { code: BELA_CODE(), pin: '8341', direction: 'in' }));
    const b = ok(await api().get(`${P}/board/${IDS.LOC_MUM}`));
    expect((b.rows as Row[]).find((r) => r.employeeId === BELA())!.status).toBe('missing_out');
  });
});

describe('corrections and retention', () => {
  it('a hand-made punch needs a reason and is marked as a correction, not a gate punch', async () => {
    setShift(BELA(), SHIFT_ON_TIME);
    refused(await api().post(`${P}/punches`).send({ employee_id: BELA(), date: NOW.date, minute: 540, direction: 'in' }),
      400, 'VALIDATION', 'Say why this punch is being added by hand.');
    const res = ok(await api().post(`${P}/punches`).send({
      employee_id: BELA(), date: NOW.date, minute: 540, direction: 'in', note: 'Tablet was down at shift change.',
    }));
    expect(res).toMatchObject({ source: 'correction', by_name: MASTER.name, direction: 'in', minute: 540, device_id: null });
    expect(res.note).toBe('Tablet was down at shift change.');
    expect(res.at_hm).toBe('09:00');
  });

  it('refuses a correction in the future and an impossible time', async () => {
    refused(await api().post(`${P}/punches`).send({ employee_id: BELA(), date: '2099-01-01', minute: 540, direction: 'in', note: 'x' }),
      400, 'VALIDATION', 'A punch cannot be in the future.');
    refused(await api().post(`${P}/punches`).send({ employee_id: BELA(), date: NOW.date, minute: 9999, direction: 'in', note: 'x' }),
      400, 'VALIDATION', 'Enter a time of day.');
  });

  it('a correction is never dropped as a double tap', async () => {
    const { token } = await enrol();
    await setPin(BELA(), '8341');
    setShift(BELA(), SHIFT_ON_TIME);
    ok(await punch(token, { code: BELA_CODE(), pin: '8341', direction: 'in' }));
    // The same minute as the punch just made: a tablet would call this a double tap; an admin meant it.
    const res = ok(await api().post(`${P}/punches`).send({
      employee_id: BELA(), date: NOW.date, minute: NOW.minute, direction: 'in', note: 'Duplicate entry on purpose.',
    }));
    expect(res.result).not.toBe('ignored');
    expect(res.flags).not.toContain('duplicate');
    expect(punchRows()).toHaveLength(2);
  });

  it('purge deletes punches past the retention window and keeps the exceptions', async () => {
    const { token } = await enrol();
    await setPin(BELA(), '8341');
    setShift(BELA(), SHIFT_ON_TIME);
    ok(await punch(token, { code: BELA_CODE(), pin: '8341', direction: 'out' }));   // flagged -> one exception
    expect(excRows()).toHaveLength(1);

    // Age that punch past the window.
    const old = new Date(Date.parse(`${NOW.date}T00:00:00Z`) - 400 * 86400000).toISOString().slice(0, 10);
    punchRows()[0]!.punch_date = old;

    const res = ok(await api().post(`${P}/purge`).send({}));
    expect(res).toMatchObject({ removed: 1, retention_days: DEFAULT_RULES.retentionDays });
    expect(punchRows()).toHaveLength(0);
    // The review outlives the punch, with its link cleared.
    expect(excRows()).toHaveLength(1);
    expect(excRows()[0]!.punch_id).toBeNull();
  });

  it('refuses a retention window shorter than a month', async () => {
    const base = { duplicate_window_min: 2, max_pin_tries: 3, lockout_min: 15, early_window_min: 60, late_window_min: 120 };
    refused(await api().post(`${P}/rules`).send({ ...base, retention_days: 7 }), 400, 'VALIDATION', 'Keep punches for 30 days or more.');
    refused(await api().post(`${P}/rules`).send({ ...base, retention_days: 30, max_pin_tries: 1 }), 400, 'VALIDATION', 'Allow between 3 and 10 PIN tries.');
    const saved = ok(await api().post(`${P}/rules`).send({ ...base, retention_days: 90 }));
    expect(saved).toMatchObject({ retentionDays: 90, maxPinTries: 3 });
  });
});

describe('honesty, scoping and the admin gate', () => {
  it('says plainly that no biometrics are involved, and has no column for one', async () => {
    await enrol();
    const boot = ok(await api().get(`${P}/bootstrap`));
    expect(boot.biometrics).toBe(false);
    expect(boot.notice).toContain('No biometrics are captured, stored or compared');
    for (const t of ['hrms_kiosk_devices', 'hrms_kiosk_pins', 'hrms_kiosk_punches']) {
      const cols = Object.keys((fake.tables[t] ?? [{}])[0] ?? {});
      expect(cols.filter((c) => /face|finger|biometric|photo|selfie/i.test(c))).toEqual([]);
    }
  });

  it('another org\'s device, PIN and punches are invisible and unreachable', async () => {
    const foreignDevice = uid(41, 'd');
    (fake.tables.hrms_kiosk_devices ??= []).push({
      id: foreignDevice, org_id: OTHER_ORG, client_id: null, name: 'Their gate', location_id: IDS.LOC_MUM,
      status: 'active', token_hash: hashDeviceToken('their-token'), token_hint: 'oken', token_issued_at: null,
      token_issued_by: null, last_seen_at: null, revoked_at: null, revoked_by: null,
      created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    });
    await enrol();
    const boot = ok(await api().get(`${P}/bootstrap`));
    expect((boot.devices as Row[]).map((d) => d.name)).toEqual(['Mumbai gate']);
    refused(await api().post(`${P}/devices/${foreignDevice}/revoke`).send({ reason: 'x' }), 404, 'NOT_FOUND', 'That device no longer exists.');
    refused(await api().post(`${P}/devices/${foreignDevice}/rotate`).send({}), 404, 'NOT_FOUND');
    expect(deviceRow(foreignDevice).token_hash).not.toBeNull();
  });

  it('a foreign device token cannot punch this org\'s people', async () => {
    // The device belongs to another org; the PIN belongs to this one.
    (fake.tables.hrms_kiosk_devices ??= []).push({
      id: uid(42, 'd'), org_id: OTHER_ORG, client_id: null, name: 'Their gate', location_id: IDS.LOC_MUM,
      status: 'active', token_hash: hashDeviceToken('their-token'), token_hint: 'oken', token_issued_at: null,
      token_issued_by: null, last_seen_at: null, revoked_at: null, revoked_by: null,
      created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    });
    await setPin(BELA(), '8341');
    // The other org has no employees in this fixture, so the number resolves to nobody there.
    refused(await punch('their-token', { code: BELA_CODE(), pin: '8341', direction: 'in' }), 401, 'KIOSK_BAD_CREDENTIALS');
    expect(punchRows()).toHaveLength(0);
  });

  it('the admin side is closed to anyone but the master admin, as themselves', async () => {
    user = { ...MASTER, impersonated_by: 'someone' };
    refused(await api().get(`${P}/bootstrap`), 403, 'FORBIDDEN', 'HRMS is not available while viewing as another user');
    user = { ...MASTER, role: 'admin', email: 'someone@example.com' };
    refused(await api().post(`${P}/devices`).send({ name: 'x', location_id: IDS.LOC_MUM }), 403, 'FORBIDDEN', 'HRMS is not available for your account');
    user = MASTER;
    ok(await api().get(`${P}/bootstrap`));
  });

  it('the punch route needs no signed-in user at all', async () => {
    const { token } = await enrol();
    await setPin(BELA(), '8341');
    setShift(BELA(), SHIFT_ON_TIME);
    user = undefined;   // nobody is signed in; the device token is the credential
    expect(ok(await punch(token, { code: BELA_CODE(), pin: '8341', direction: 'in' }))).toMatchObject({ recorded: true });
  });

  it('logs the administrative acts on credentials and attendance', async () => {
    const { device } = await enrol();
    await setPin(BELA(), '8341');
    ok(await api().post(`${P}/devices/${device.id}/rotate`).send({}));
    ok(await api().post(`${P}/devices/${device.id}/revoke`).send({ reason: 'Replaced' }));
    const log = ok(await api().get(`${P}/bootstrap`)).log as Row[];
    const actions = log.map((l) => String(l.action));
    expect(actions).toContain('Device enrolled');
    expect(actions).toContain('Device token rotated');
    expect(actions).toContain('Device revoked');
    expect(actions).toContain('PIN set');
    // The log says what happened without ever carrying the secret. Hashes and ids stripped first — see
    // `withoutRandomHex`; a four-digit PIN appears inside random hex by coincidence often enough to matter.
    expect(withoutRandomHex(log)).not.toContain('8341');
  });
});
