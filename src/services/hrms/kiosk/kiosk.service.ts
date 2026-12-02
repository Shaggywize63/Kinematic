import { db, fail, fetchAll, HrmsScope, isUniqueViolation, must, scopeCols, scoped } from '../scope';
import { invalid, notFound, refuse, type Row } from '../payroll/common';
import { logger } from '../../../lib/logger';
import { hashDeviceToken, hashPin, issueDeviceToken, pinMatches } from './credentials';
import {
  BOARD_LABEL, DEFAULT_RULES, EXCEPTION_LABEL, FLAG_LABEL, buildBoard, checkPin, counted, deviceOnline,
  evaluatePunch, exceptionFromPunch, findMissingOuts, firstPinProblem, firstRulesProblem, fmtHm, istNow, lockRemaining,
  planFor, toAbs, type KioskRules, type PinLock, type PunchDirection, type PunchFlag, type PunchLike, type RosterRow,
  type ShiftTimes,
} from './engine';

// HRMS phase 19: SITE KIOSK on the server — the workforce area's fourth slice.
// Mirrors the kiosk half of the dashboard's lib/hrms/workforce/store.ts with the same rules and the same words.
//
// What it is: a shared tablet at a gate. A person types their employee number and a PIN and punches IN or OUT.
//
// ─────────────────────────────────────────────────────────────────────────────
// THE PUNCH ENDPOINT IS THE ONLY PART OF HRMS A NON-ADMIN DEVICE REACHES, so read these four rules before changing it.
//
// 1. THE DEVICE AUTHENTICATES, THE PERSON AUTHORISES. A punch needs a registered device's token AND the worker's own
//    PIN. Neither alone is enough: a stolen tablet cannot punch for someone whose PIN it does not know, and a known
//    PIN is useless away from an enrolled device.
// 2. THE TABLET IS NEVER TRUSTED FOR ANYTHING IT COULD GET WRONG OR LIE ABOUT. It sends an employee number, a PIN and
//    a direction. The TIME comes from this server (a gate tablet's clock is out of our control), and the verdict —
//    accepted, flagged, or ignored as a double tap — is computed here from the person's roster, shift window, grace
//    minutes and their own last counted punch. A kiosk that could declare its own punch accepted could declare an
//    absent person present.
// 3. A DEVICE MAY ONLY PUNCH ITS OWN SITE'S PEOPLE. The device's location decides whose punches it can take, so a
//    tablet taken from one gate to another stops working rather than quietly recording attendance at the wrong site.
// 4. NOBODY IS TURNED AWAY FOR A DOUBTFUL PUNCH. A punch that breaks a rule is RECORDED and FLAGGED for HR, because
//    attendance is what people are paid on and a refused punch is a wage dispute. The only refusals are "we do not
//    know who you are" (unknown number, wrong PIN, locked out) and "this device is not allowed to do that".
// ─────────────────────────────────────────────────────────────────────────────
//
// NEITHER SECRET IS STORED. PINs are salted scrypt hashes and device tokens are SHA-256 hashes (credentials.ts); a
// token is shown once at enrolment and never again. No endpoint returns either.
//
// THE LOCKOUT IS SERVER STATE. Wrong-PIN tries and the lockout clock live on the pins row, so a worker cannot get
// more tries by restarting the app and a stolen tablet cannot loop through 10,000 PINs.
//
// NO BIOMETRICS. The browser prototype had a simulated face-match screen; nothing here captures or compares one.
//
// Blank start: only the RULES row is created, once, from the product's own defaults — a punch cannot be judged
// without them. No device, PIN or punch is seeded: a punch is a claim about where a real person was at a real time.

const RU = 'hrms_kiosk_rules';
const DV = 'hrms_kiosk_devices';
const PN = 'hrms_kiosk_pins';
const PU = 'hrms_kiosk_punches';
const EX = 'hrms_kiosk_exceptions';
const LG = 'hrms_kiosk_log';

const nowIso = () => new Date().toISOString();
const dateOnly = (v: unknown) => (v ? String(v).slice(0, 10) : '');

// ───────────────────────────── rules ─────────────────────────────
const rulesIn = (row: Row | null): KioskRules => (row ? {
  duplicateWindowMin: Number(row.duplicate_window_min),
  maxPinTries: Number(row.max_pin_tries),
  lockoutMin: Number(row.lockout_min),
  earlyWindowMin: Number(row.early_window_min),
  lateWindowMin: Number(row.late_window_min),
  retentionDays: Number(row.retention_days),
} : { ...DEFAULT_RULES });

const rulesCols = (r: KioskRules) => ({
  duplicate_window_min: r.duplicateWindowMin, max_pin_tries: r.maxPinTries, lockout_min: r.lockoutMin,
  early_window_min: r.earlyWindowMin, late_window_min: r.lateWindowMin, retention_days: r.retentionDays,
});

/** The org's rules, created once from the product defaults if they have never been saved. */
export async function ensureRules(s: HrmsScope): Promise<KioskRules> {
  const existing = must(await scoped(db().from(RU).select('*'), s).maybeSingle()) as Row | null;
  if (existing) return rulesIn(existing);
  const ins = await db().from(RU).insert({ ...scopeCols(s), ...rulesCols(DEFAULT_RULES) });
  if (ins.error && !isUniqueViolation(ins.error)) throw fail(ins.error);
  return rulesIn(must(await scoped(db().from(RU).select('*'), s).maybeSingle()) as Row | null);
}

export async function saveRules(s: HrmsScope, next: KioskRules): Promise<KioskRules> {
  const problem = firstRulesProblem(next);
  if (problem) throw invalid(problem);
  await ensureRules(s);
  const upd = await scoped(db().from(RU).update({ ...rulesCols(next), updated_at: nowIso() }), s);
  if (upd.error) throw fail(upd.error);
  await log(s, 'Rules saved', `double tap ${next.duplicateWindowMin} min, ${next.maxPinTries} PIN tries, lockout ${next.lockoutMin} min, retention ${next.retentionDays} days`);
  return next;
}

/** Append to the activity log. The change itself is already saved, so a failed log line is reported, not thrown. */
async function log(s: HrmsScope, action: string, detail?: string): Promise<void> {
  const res = await db().from(LG).insert({ ...scopeCols(s), by_name: s.actor, action, detail: detail ?? null });
  if (res.error) logger.warn(`[hrms-kiosk] could not write the activity log (${action}): ${res.error.message}`);
}

/** The same, for the punch path, where there is no signed-in admin. */
async function logAs(orgId: string, by: string, action: string, detail?: string): Promise<void> {
  const res = await db().from(LG).insert({ org_id: orgId, client_id: null, by_name: by, action, detail: detail ?? null });
  if (res.error) logger.warn(`[hrms-kiosk] could not write the activity log (${action}): ${res.error.message}`);
}

// ───────────────────────────── the people a kiosk serves ─────────────────────────────
const NAME = (e: Row) => `${String(e.first_name ?? '')} ${String(e.last_name ?? '')}`.trim();

interface Person { id: string; name: string; code: string; shiftId?: string | null }

const personOf = (e: Row): Person => ({ id: String(e.id), name: NAME(e), code: String(e.code ?? ''), shiftId: e.shift_id ? String(e.shift_id) : null });

/**
 * Who may punch at a site: people posted there who are working. Somebody who has exited cannot punch, and somebody
 * on notice still can — they are still turning up.
 */
async function sitePeople(orgId: string, locationId: string | null): Promise<Person[]> {
  if (!locationId) return [];
  const rows = await fetchAll<Row>((from, to) => db().from('hrms_employees').select('id,code,first_name,last_name,shift_id,location_id,status')
    .eq('org_id', orgId).is('deleted_at', null).eq('location_id', locationId)
    .in('status', ['active', 'on_notice']).order('code', { ascending: true }).range(from, to));
  return rows.map(personOf);
}

async function shiftsOf(orgId: string): Promise<(ShiftTimes & { id: string })[]> {
  const rows = (must(await db().from('hrms_shifts').select('*').eq('org_id', orgId)) as Row[]) ?? [];
  return rows.map((r) => ({ id: String(r.id), start: String(r.start), end: String(r.end), graceMinutes: Number(r.grace_minutes ?? 0) }));
}

async function rosterOf(orgId: string, employeeIds?: string[]): Promise<RosterRow[]> {
  let q = db().from('hrms_roster').select('employee_id,week_start,days').eq('org_id', orgId);
  if (employeeIds?.length) q = q.in('employee_id', employeeIds);
  const rows = (must(await q) as Row[]) ?? [];
  return rows.map((r) => ({
    employeeId: String(r.employee_id),
    weekStart: dateOnly(r.week_start),
    days: Array.isArray(r.days) ? (r.days as (string | null)[]) : [],
  }));
}

const punchIn = (row: Row): PunchLike & { deviceId: string | null; source: string; note: string | null; shiftDate: string | null; lateBy: number | null; at: string | null } => ({
  id: String(row.id),
  employeeId: String(row.employee_id),
  date: dateOnly(row.punch_date),
  minute: Number(row.minute),
  direction: String(row.direction) as PunchDirection,
  result: String(row.result) as PunchLike['result'],
  flags: (Array.isArray(row.flags) ? row.flags : []) as PunchFlag[],
  deviceId: (row.device_id as string | null) ?? null,
  source: String(row.source ?? 'kiosk'),
  note: (row.note as string | null) ?? null,
  shiftDate: row.shift_date ? dateOnly(row.shift_date) : null,
  lateBy: row.late_by == null ? null : Number(row.late_by),
  at: (row.at as string | null) ?? null,
});

async function punchesOf(orgId: string, opts: { employeeId?: string; sinceDate?: string } = {}): Promise<Row[]> {
  return fetchAll<Row>((from, to) => {
    let q = db().from(PU).select('*').eq('org_id', orgId);
    if (opts.employeeId) q = q.eq('employee_id', opts.employeeId);
    if (opts.sinceDate) q = q.gte('punch_date', opts.sinceDate);
    return q.order('punch_date', { ascending: true }).order('minute', { ascending: true }).range(from, to);
  });
}

// ───────────────────────────── devices ─────────────────────────────
/** A device as the API returns it: the token hint, never the token, and never the hash. */
const deviceOut = (row: Row) => ({
  id: String(row.id),
  name: String(row.name ?? ''),
  location_id: (row.location_id as string | null) ?? null,
  status: String(row.status ?? 'active'),
  enrolled: !!row.token_hash,
  token_hint: (row.token_hint as string | null) ?? null,
  token_issued_at: (row.token_issued_at as string | null) ?? null,
  token_issued_by: (row.token_issued_by as string | null) ?? null,
  last_seen_at: (row.last_seen_at as string | null) ?? null,
  online: deviceOnline(row.last_seen_at as string | null, String(row.status ?? '')),
  revoked_at: (row.revoked_at as string | null) ?? null,
  revoked_by: (row.revoked_by as string | null) ?? null,
  created_at: (row.created_at as string | null) ?? null,
});

async function mustDevice(s: HrmsScope, id: string): Promise<Row> {
  const row = must(await scoped(db().from(DV).select('*'), s).eq('id', id).maybeSingle()) as Row | null;
  if (!row) throw notFound('That device no longer exists.');
  return row;
}

/**
 * Enrol a tablet. The token is returned ONCE, in this response, and is not recoverable afterwards — only its hash
 * and last four characters are stored.
 */
export async function createDevice(s: HrmsScope, b: { name: string; location_id: string }) {
  const name = b.name.trim();
  if (!name) throw invalid('Give the device a name.');
  const loc = must(await scoped(db().from('hrms_locations').select('id,name'), s).eq('id', b.location_id).maybeSingle()) as Row | null;
  if (!loc) throw notFound('That site was not found.');

  const id = crypto.randomUUID();
  const t = issueDeviceToken();
  const ins = await db().from(DV).insert({
    id, ...scopeCols(s), name, location_id: b.location_id, status: 'active',
    token_hash: t.hash, token_hint: t.hint, token_issued_at: nowIso(), token_issued_by: s.actor,
  });
  if (ins.error) throw fail(ins.error);
  await log(s, 'Device enrolled', `${name} at ${String(loc.name ?? '')} (token ends ${t.hint})`);
  const row = await mustDevice(s, id);
  return { device: deviceOut(row), token: t.token, token_shown_once: true };
}

/** A new token for a tablet that was lost, reinstalled or handed over. The old one stops working immediately. */
export async function rotateDeviceToken(s: HrmsScope, id: string) {
  const row = await mustDevice(s, id);
  if (String(row.status) === 'revoked') throw invalid('That device is revoked. Enrol it again instead.');
  const t = issueDeviceToken();
  const upd = await scoped(db().from(DV).update({
    token_hash: t.hash, token_hint: t.hint, token_issued_at: nowIso(), token_issued_by: s.actor, updated_at: nowIso(),
  }), s).eq('id', id);
  if (upd.error) throw fail(upd.error);
  await log(s, 'Device token rotated', `${String(row.name ?? '')} (new token ends ${t.hint}); the previous token no longer works`);
  return { device: deviceOut(await mustDevice(s, id)), token: t.token, token_shown_once: true };
}

/**
 * Revoke a tablet. The token is CLEARED, not just the status: a revoked row keeps no usable credential, so
 * re-activating it by hand cannot bring a leaked token back to life.
 */
export async function revokeDevice(s: HrmsScope, id: string, reason: string) {
  const row = await mustDevice(s, id);
  const upd = await scoped(db().from(DV).update({
    status: 'revoked', token_hash: null, token_hint: null, revoked_at: nowIso(), revoked_by: s.actor, updated_at: nowIso(),
  }), s).eq('id', id);
  if (upd.error) throw fail(upd.error);
  await log(s, 'Device revoked', `${String(row.name ?? '')}${reason.trim() ? ` — ${reason.trim()}` : ''}; its token was cleared`);
  return deviceOut(await mustDevice(s, id));
}

export async function renameDevice(s: HrmsScope, id: string, b: { name?: string; location_id?: string }) {
  const row = await mustDevice(s, id);
  const cols: Row = { updated_at: nowIso() };
  if (b.name !== undefined) {
    if (!b.name.trim()) throw invalid('Give the device a name.');
    cols.name = b.name.trim();
  }
  if (b.location_id !== undefined) {
    const loc = must(await scoped(db().from('hrms_locations').select('id,name'), s).eq('id', b.location_id).maybeSingle()) as Row | null;
    if (!loc) throw notFound('That site was not found.');
    cols.location_id = b.location_id;
  }
  const upd = await scoped(db().from(DV).update(cols), s).eq('id', id);
  if (upd.error) throw fail(upd.error);
  await log(s, 'Device changed', String(row.name ?? ''));
  return deviceOut(await mustDevice(s, id));
}

// ───────────────────────────── PINs ─────────────────────────────
/** A PIN row as the API returns it: whether one is set, and the lock — never the hash, never the digits. */
function pinOut(row: Row, rules: KioskRules, nowAbs: number) {
  const lock = lockOf(row);
  const left = lockRemaining(lock, nowAbs);
  return {
    employee_id: String(row.employee_id),
    set: true,
    set_by: String(row.set_by ?? ''),
    set_at: (row.set_at as string | null) ?? null,
    must_change: !!row.must_change,
    tries: Number(row.tries ?? 0),
    tries_left: Math.max(0, rules.maxPinTries - Number(row.tries ?? 0)),
    locked: left > 0,
    locked_for_min: left,
    last_used_at: (row.last_used_at as string | null) ?? null,
  };
}

const lockOf = (row: Row | null): PinLock | undefined => {
  if (!row) return undefined;
  const until = row.locked_until ? Date.parse(String(row.locked_until)) : NaN;
  if (!Number.isFinite(until)) return { tries: Number(row.tries ?? 0) };
  const ist = new Date(until + 5.5 * 3600 * 1000);
  return { tries: Number(row.tries ?? 0), lockedUntil: toAbs(ist.toISOString().slice(0, 10), ist.getUTCHours() * 60 + ist.getUTCMinutes()) };
};

/** An absolute IST minute back to an instant, for storing a lockout. */
function absToIso(abs: number): string {
  const days = Math.floor(abs / 1440);
  const minute = abs - days * 1440;
  const base = Date.parse('2000-01-01T00:00:00Z') + days * 86400000 + minute * 60000 - 5.5 * 3600 * 1000;
  return new Date(base).toISOString();
}

/**
 * Set or replace a person's PIN. The digits are hashed here and discarded; nothing else in the system sees them
 * again. Setting a PIN also clears any lockout, because the point of setting one is to let the person back in.
 */
export async function setPin(s: HrmsScope, employeeId: string, pin: string, mustChange = false) {
  const problem = firstPinProblem(pin);
  if (problem) throw invalid(problem);
  const emp = must(await scoped(db().from('hrms_employees').select('id,code,first_name,last_name'), s).eq('id', employeeId).is('deleted_at', null).maybeSingle()) as Row | null;
  if (!emp) throw notFound('This person was not found.');

  const existing = must(await scoped(db().from(PN).select('*'), s).eq('employee_id', employeeId).maybeSingle()) as Row | null;
  const cols = { pin_hash: hashPin(pin), set_by: s.actor, set_at: nowIso(), must_change: mustChange, tries: 0, locked_until: null, updated_at: nowIso() };
  if (existing) {
    const upd = await scoped(db().from(PN).update(cols), s).eq('employee_id', employeeId);
    if (upd.error) throw fail(upd.error);
  } else {
    const ins = await db().from(PN).insert({ ...scopeCols(s), employee_id: employeeId, ...cols });
    if (ins.error) throw fail(ins.error);
  }
  await log(s, existing ? 'PIN replaced' : 'PIN set', `${NAME(emp)} (${String(emp.code ?? '')})`);
  const rules = await ensureRules(s);
  const row = must(await scoped(db().from(PN).select('*'), s).eq('employee_id', employeeId).maybeSingle()) as Row;
  return pinOut(row, rules, toAbs(istNow().date, istNow().minute));
}

/** Clear a PIN. The person cannot punch until a new one is set — which is the point when somebody leaves. */
export async function clearPin(s: HrmsScope, employeeId: string) {
  const row = must(await scoped(db().from(PN).select('*'), s).eq('employee_id', employeeId).maybeSingle()) as Row | null;
  if (!row) throw notFound('No PIN is set for this person.');
  const del = await scoped(db().from(PN).delete(), s).eq('employee_id', employeeId);
  if (del.error) throw fail(del.error);
  await log(s, 'PIN cleared', `employee ${employeeId}`);
  return { employee_id: employeeId, set: false };
}

/** Lift a lockout without changing the PIN — the supervisor's answer to "I mistyped it three times". */
export async function unlockPin(s: HrmsScope, employeeId: string) {
  const row = must(await scoped(db().from(PN).select('*'), s).eq('employee_id', employeeId).maybeSingle()) as Row | null;
  if (!row) throw notFound('No PIN is set for this person.');
  const upd = await scoped(db().from(PN).update({ tries: 0, locked_until: null, updated_at: nowIso() }), s).eq('employee_id', employeeId);
  if (upd.error) throw fail(upd.error);
  await log(s, 'PIN unlocked', `employee ${employeeId}`);
  const rules = await ensureRules(s);
  const fresh = must(await scoped(db().from(PN).select('*'), s).eq('employee_id', employeeId).maybeSingle()) as Row;
  return pinOut(fresh, rules, toAbs(istNow().date, istNow().minute));
}

// ───────────────────────────── the punch ─────────────────────────────
export interface PunchRequest { token: string; code: string; pin: string; direction: PunchDirection }

/**
 * A punch from a tablet. The ONLY endpoint in HRMS that a device rather than the master admin can reach, so every
 * refusal here is deliberate:
 *
 *   - an unknown or revoked token          -> 401. Nothing about the org is revealed.
 *   - a device with no site                -> 409. It cannot know whose punches it may take.
 *   - an unknown employee number           -> 401, in the same words as a wrong PIN, so the response cannot be used
 *                                             to enumerate who works at a site.
 *   - a wrong PIN                          -> 401, with the tries left; the Nth locks the person out.
 *   - a locked-out person                  -> 423, with the minutes left.
 *
 * Everything else is RECORDED. A punch that breaks a rule is flagged for HR and raises an exception, and the person
 * is told so plainly at the gate.
 */
export async function punch(b: PunchRequest) {
  const token = String(b.token ?? '').trim();
  if (!token) throw refuse(401, 'This device is not recognised.', 'KIOSK_DEVICE_UNKNOWN');

  // The device is found by its token HASH, so an unknown token simply matches no row.
  const device = must(await db().from(DV).select('*').eq('token_hash', hashDeviceToken(token)).eq('status', 'active').maybeSingle()) as Row | null;
  if (!device) throw refuse(401, 'This device is not recognised.', 'KIOSK_DEVICE_UNKNOWN');

  const orgId = String(device.org_id);
  const locationId = (device.location_id as string | null) ?? null;
  if (!locationId) throw refuse(409, 'This device has no site set. Ask HR to set one.', 'KIOSK_DEVICE_NO_SITE');

  // Seen now, whatever happens next: a tablet that is being used but keeps failing is worth seeing in the list.
  await db().from(DV).update({ last_seen_at: nowIso(), updated_at: nowIso() }).eq('id', device.id);

  const rulesRow = must(await db().from(RU).select('*').eq('org_id', orgId).maybeSingle()) as Row | null;
  const rules = rulesIn(rulesRow);

  const people = await sitePeople(orgId, locationId);
  const code = String(b.code ?? '').trim().toUpperCase();
  const person = people.find((p) => p.code.toUpperCase() === code);

  // Same message for an unknown number and a wrong PIN: a kiosk must not be a way to find out who works here.
  const UNKNOWN = 'Employee number or PIN is wrong.';
  if (!person) throw refuse(401, UNKNOWN, 'KIOSK_BAD_CREDENTIALS');

  const pinRow = must(await db().from(PN).select('*').eq('org_id', orgId).eq('employee_id', person.id).maybeSingle()) as Row | null;
  const now = istNow();
  const nowAbs = toAbs(now.date, now.minute);
  const verdict = checkPin(lockOf(pinRow), rules, nowAbs, !!pinRow, pinMatches(pinRow?.pin_hash as string | undefined, String(b.pin ?? '')));

  if (!verdict.ok) {
    if (pinRow) {
      await db().from(PN).update({
        tries: verdict.lock.tries,
        locked_until: verdict.lock.lockedUntil != null ? absToIso(verdict.lock.lockedUntil) : null,
        updated_at: nowIso(),
      }).eq('org_id', orgId).eq('employee_id', person.id);
    }
    if (verdict.locked) {
      await logAs(orgId, String(device.name ?? 'Kiosk'), 'PIN lockout', `${person.name} (${person.code}) locked for ${rules.lockoutMin} minutes`);
      throw refuse(423, verdict.message, 'KIOSK_LOCKED');
    }
    // A wrong PIN says how many tries are left; "no PIN set" tells the person who to ask.
    throw refuse(401, verdict.message, 'KIOSK_BAD_CREDENTIALS');
  }

  // The PIN was right: the try count goes back to zero.
  await db().from(PN).update({ tries: 0, locked_until: null, last_used_at: nowIso(), updated_at: nowIso() })
    .eq('org_id', orgId).eq('employee_id', person.id);

  const direction: PunchDirection = b.direction === 'out' ? 'out' : 'in';
  const [shifts, roster, mineRows] = await Promise.all([
    shiftsOf(orgId),
    rosterOf(orgId, [person.id]),
    punchesOf(orgId, { employeeId: person.id }),
  ]);
  const mine = counted(mineRows.map(punchIn));
  const last = mine[mine.length - 1];
  const plan = planFor(roster, shifts, person, now.date);

  const outcome = evaluatePunch({
    rules,
    now,
    direction,
    shift: plan.shift,
    rosterOff: plan.off,
    last: last ? { date: last.date, minute: last.minute, direction: last.direction } : undefined,
  });

  // A double tap is told to the person and NOT recorded — that is the one case where nothing is written.
  if (outcome.result === 'ignored') {
    return {
      recorded: false,
      result: outcome.result,
      direction,
      employee: { id: person.id, name: person.name, code: person.code },
      at: fmtHm(now.minute),
      headline: outcome.headline,
      message: outcome.message,
      flags: outcome.flags,
      must_change_pin: !!pinRow?.must_change,
    };
  }

  const punchId = crypto.randomUUID();
  const ins = await db().from(PU).insert({
    id: punchId, org_id: orgId, client_id: null, employee_id: person.id, device_id: String(device.id),
    punch_date: now.date, minute: now.minute, at: nowIso(), direction,
    result: outcome.result, flags: outcome.flags, source: 'kiosk',
    shift_date: outcome.shiftDate ?? null, late_by: outcome.lateBy ?? null,
  });
  if (ins.error) throw fail(ins.error);

  // A flagged punch is HR's to look at, so it raises an exception — keyed, so a repeat cannot double-raise it.
  const exc = exceptionFromPunch(
    { id: punchId, employeeId: person.id, date: now.date, minute: now.minute, direction, result: outcome.result, flags: outcome.flags },
    person.name,
  );
  if (exc) await raiseException(orgId, exc);

  return {
    recorded: true,
    punch_id: punchId,
    result: outcome.result,
    direction,
    employee: { id: person.id, name: person.name, code: person.code },
    at: fmtHm(now.minute),
    headline: outcome.headline,
    message: outcome.message,
    flags: outcome.flags,
    late_by: outcome.lateBy ?? null,
    must_change_pin: !!pinRow?.must_change,
  };
}

/** Insert an exception unless its key is already there. Idempotent by the unique (org, key) index. */
async function raiseException(orgId: string, e: { key: string; kind: string; employeeId: string; date: string; detail: string; punchId?: string }): Promise<boolean> {
  const ins = await db().from(EX).insert({
    org_id: orgId, client_id: null, key: e.key, kind: e.kind, employee_id: e.employeeId,
    exc_date: e.date, detail: e.detail, punch_id: e.punchId ?? null, status: 'open',
  });
  if (ins.error) {
    if (isUniqueViolation(ins.error)) return false;
    throw fail(ins.error);
  }
  return true;
}

// ───────────────────────────── the admin side ─────────────────────────────
const exceptionOut = (row: Row) => ({
  id: String(row.id),
  key: String(row.key),
  kind: String(row.kind),
  kind_label: EXCEPTION_LABEL[String(row.kind) as keyof typeof EXCEPTION_LABEL] ?? String(row.kind),
  employee_id: String(row.employee_id),
  date: dateOnly(row.exc_date),
  detail: String(row.detail ?? ''),
  punch_id: (row.punch_id as string | null) ?? null,
  status: String(row.status ?? 'open'),
  resolved_by: (row.resolved_by as string | null) ?? null,
  resolved_on: row.resolved_on ? dateOnly(row.resolved_on) : null,
  resolution: (row.resolution as string | null) ?? null,
});

const punchOut = (row: Row) => {
  const p = punchIn(row);
  return {
    id: p.id, employee_id: p.employeeId, device_id: p.deviceId, date: p.date, minute: p.minute,
    at_hm: fmtHm(p.minute), at: p.at, direction: p.direction, result: p.result,
    flags: p.flags, flag_labels: p.flags.map((f) => FLAG_LABEL[f] ?? f),
    source: p.source, shift_date: p.shiftDate, late_by: p.lateBy, note: p.note,
    by_name: (row.by_name as string | null) ?? null,
  };
};

/**
 * Everything a kiosk admin screen needs in one call: the rules, the devices, who has a PIN (not what it is), today's
 * board per site, the open exceptions, recent punches and the log.
 */
export async function kioskBootstrap(s: HrmsScope) {
  const rules = await ensureRules(s);
  const now = istNow();
  const [devices, pins, exceptions, log_, locations] = await Promise.all([
    fetchAll<Row>((from, to) => scoped(db().from(DV).select('*'), s).order('name', { ascending: true }).range(from, to)),
    fetchAll<Row>((from, to) => scoped(db().from(PN).select('*'), s).range(from, to)),
    fetchAll<Row>((from, to) => scoped(db().from(EX).select('*'), s).order('exc_date', { ascending: false }).range(from, to)),
    must(await scoped(db().from(LG).select('*'), s).order('at', { ascending: false }).limit(200)) as Row[] | null,
    must(await scoped(db().from('hrms_locations').select('id,name'), s)) as Row[] | null,
  ]);

  // Recent punches only: the board needs a few days, and the whole history is not a bootstrap's business.
  const since = new Date(Date.parse(`${now.date}T00:00:00Z`) - 7 * 86400000).toISOString().slice(0, 10);
  const punches = await punchesOf(s.org_id, { sinceDate: since });

  const nowAbs = toAbs(now.date, now.minute);
  const boards = [];
  for (const d of devices) {
    if (String(d.status) !== 'active' || !d.location_id) continue;
    const people = await sitePeople(s.org_id, String(d.location_id));
    if (!people.length) continue;
    const [shifts, roster] = await Promise.all([shiftsOf(s.org_id), rosterOf(s.org_id, people.map((p) => p.id))]);
    boards.push({
      device_id: String(d.id),
      location_id: String(d.location_id),
      location_name: String((locations ?? []).find((l) => String(l.id) === String(d.location_id))?.name ?? ''),
      rows: buildBoard(people, punches.map(punchIn), roster, shifts, rules, now.date, now.minute),
    });
  }

  return {
    rules,
    devices: devices.map(deviceOut),
    pins: pins.map((p) => pinOut(p, rules, nowAbs)),
    boards,
    board_labels: BOARD_LABEL,
    exceptions: exceptions.map(exceptionOut),
    punches: punches.slice(-500).map(punchOut),
    log: (log_ ?? []).map((l) => ({
      id: String(l.id), at: (l.at as string | null) ?? null, by: String(l.by_name ?? ''),
      action: String(l.action ?? ''), detail: (l.detail as string | null) ?? null,
    })),
    today: now.date,
    now_minute: now.minute,
    server_time: nowIso(),
    biometrics: false,
    notice: 'A kiosk identifies a person by their employee number and a PIN. No biometrics are captured, stored or compared anywhere in this module.',
  };
}

/** One site's board, for a screen that polls the gate. */
export async function board(s: HrmsScope, locationId: string) {
  const rules = await ensureRules(s);
  const now = istNow();
  const people = await sitePeople(s.org_id, locationId);
  const since = new Date(Date.parse(`${now.date}T00:00:00Z`) - 3 * 86400000).toISOString().slice(0, 10);
  const [shifts, roster, punches] = await Promise.all([
    shiftsOf(s.org_id), rosterOf(s.org_id, people.map((p) => p.id)), punchesOf(s.org_id, { sinceDate: since }),
  ]);
  return {
    location_id: locationId,
    rows: buildBoard(people, punches.map(punchIn), roster, shifts, rules, now.date, now.minute),
    today: now.date,
    now_minute: now.minute,
  };
}

/**
 * Find the people whose last punch is an IN whose shift ended long ago, and raise one exception each.
 *
 * This is the only exception nobody's punch can raise: it is the ABSENCE of a punch. Run on demand or from a cron;
 * it is idempotent, because each exception's key names the person and the day.
 */
export async function sweepMissingOuts(s: HrmsScope) {
  const rules = await ensureRules(s);
  const now = istNow();
  const nowAbs = toAbs(now.date, now.minute);
  const devices = (must(await scoped(db().from(DV).select('location_id,status'), s).eq('status', 'active')) as Row[]) ?? [];
  const sites = [...new Set(devices.map((d) => d.location_id).filter(Boolean).map(String))];

  let raised = 0;
  const seen: string[] = [];
  for (const loc of sites) {
    const people = await sitePeople(s.org_id, loc);
    if (!people.length) continue;
    const [shifts, roster] = await Promise.all([shiftsOf(s.org_id), rosterOf(s.org_id, people.map((p) => p.id))]);
    const punches = (await punchesOf(s.org_id)).map(punchIn);
    for (const m of findMissingOuts(people, punches, roster, shifts, rules, nowAbs)) {
      seen.push(m.key);
      if (await raiseException(s.org_id, { ...m, kind: 'missing_out', employeeId: m.employeeId })) raised += 1;
    }
  }
  if (raised) await log(s, 'Missing-OUT sweep', `${raised} ${raised === 1 ? 'exception' : 'exceptions'} raised`);
  return { raised, found: seen.length, sites: sites.length };
}

/** Resolve an exception, with what was decided. The row is kept: a resolved exception is the record that somebody looked. */
export async function resolveException(s: HrmsScope, id: string, resolution: string) {
  const note = resolution.trim();
  if (!note) throw invalid('Say what you decided, in a few words.');
  const row = must(await scoped(db().from(EX).select('*'), s).eq('id', id).maybeSingle()) as Row | null;
  if (!row) throw notFound('That exception no longer exists.');
  if (String(row.status) === 'resolved') throw invalid('That exception is already resolved.');
  const upd = await scoped(db().from(EX).update({
    status: 'resolved', resolved_by: s.actor, resolved_on: istNow().date, resolution: note, updated_at: nowIso(),
  }), s).eq('id', id);
  if (upd.error) throw fail(upd.error);
  await log(s, 'Exception resolved', `${EXCEPTION_LABEL[String(row.kind) as keyof typeof EXCEPTION_LABEL] ?? String(row.kind)} — ${note}`);
  return exceptionOut(must(await scoped(db().from(EX).select('*'), s).eq('id', id).maybeSingle()) as Row);
}

/**
 * Add a punch by hand, for the person whose tablet was down or who genuinely forgot. It is stored with
 * `source: 'correction'` and the admin's name, so a corrected attendance record is never mistaken for a punch
 * somebody actually made at a gate. The rules still judge it: a correction that breaks the sequence is still flagged.
 */
export async function correctPunch(s: HrmsScope, b: { employee_id: string; date: string; minute: number; direction: PunchDirection; note?: string }) {
  const emp = must(await scoped(db().from('hrms_employees').select('id,code,first_name,last_name,shift_id'), s).eq('id', b.employee_id).is('deleted_at', null).maybeSingle()) as Row | null;
  if (!emp) throw notFound('This person was not found.');
  const note = (b.note ?? '').trim();
  if (!note) throw invalid('Say why this punch is being added by hand.');
  if (!Number.isInteger(b.minute) || b.minute < 0 || b.minute > 1439) throw invalid('Enter a time of day.');
  const today = istNow().date;
  if (b.date > today) throw invalid('A punch cannot be in the future.');

  const rules = await ensureRules(s);
  const person = personOf(emp);
  const [shifts, roster, mineRows] = await Promise.all([
    shiftsOf(s.org_id), rosterOf(s.org_id, [person.id]), punchesOf(s.org_id, { employeeId: person.id }),
  ]);
  // The "last" punch for a correction is the last one BEFORE the moment being corrected, not the newest overall.
  const atAbs = toAbs(b.date, b.minute);
  const prior = counted(mineRows.map(punchIn)).filter((p) => toAbs(p.date, p.minute) < atAbs);
  const last = prior[prior.length - 1];
  const plan = planFor(roster, shifts, person, b.date);
  const outcome = evaluatePunch({
    rules, now: { date: b.date, minute: b.minute }, direction: b.direction,
    shift: plan.shift, rosterOff: plan.off,
    last: last ? { date: last.date, minute: last.minute, direction: last.direction } : undefined,
  });
  // A hand-made punch is never dropped as a double tap: the admin meant it.
  const result = outcome.result === 'ignored' ? 'accepted' : outcome.result;

  const id = crypto.randomUUID();
  const ins = await db().from(PU).insert({
    id, ...scopeCols(s), employee_id: person.id, device_id: null,
    punch_date: b.date, minute: b.minute, at: nowIso(), direction: b.direction,
    result, flags: outcome.flags.filter((f) => f !== 'duplicate'), source: 'correction',
    shift_date: outcome.shiftDate ?? null, late_by: outcome.lateBy ?? null, note, by_name: s.actor,
  });
  if (ins.error) throw fail(ins.error);
  await log(s, 'Punch added by hand', `${person.name} (${person.code}) ${b.direction.toUpperCase()} at ${fmtHm(b.minute)} on ${b.date} — ${note}`);
  const row = must(await scoped(db().from(PU).select('*'), s).eq('id', id).maybeSingle()) as Row;
  return punchOut(row);
}

/**
 * Delete punches older than the retention window.
 *
 * `retention_days` is not decoration: this is what makes it true. Plain, idempotent, and it reports what it removed.
 * Exceptions are kept — a resolved review of a punch outlives the punch, and `punch_id` is ON DELETE SET NULL — so a
 * purge cannot erase the record that somebody looked at a problem.
 */
export async function purgeOldPunches(s: HrmsScope) {
  const rules = await ensureRules(s);
  const cutoff = new Date(Date.parse(`${istNow().date}T00:00:00Z`) - rules.retentionDays * 86400000).toISOString().slice(0, 10);
  const doomed = (must(await scoped(db().from(PU).select('id'), s).lt('punch_date', cutoff)) as Row[]) ?? [];
  if (!doomed.length) return { removed: 0, cutoff, retention_days: rules.retentionDays };
  const del = await scoped(db().from(PU).delete(), s).lt('punch_date', cutoff);
  if (del.error) throw fail(del.error);
  await log(s, 'Old punches purged', `${doomed.length} punches before ${cutoff} (retention ${rules.retentionDays} days)`);
  return { removed: doomed.length, cutoff, retention_days: rules.retentionDays };
}
