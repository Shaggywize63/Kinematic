// HRMS phase 19: SITE KIOSK — the punch rules, ported from the dashboard's lib/hrms/workforce/kioskEngine.ts with
// the same rules and the same words, so a punch judged here reads exactly as a punch judged in the browser did.
//
// What a kiosk is: a shared tablet at a gate. A person types their employee number and a PIN and punches IN or OUT.
//
// THE RULES NEVER TURN A REAL PERSON AWAY. Attendance is what people are paid on, so a refused punch is a wage
// dispute waiting to happen. A doubtful punch is RECORDED and FLAGGED for HR; only an accidental double tap inside
// the duplicate window is ignored, and even that is told to the person.
//
// NO BIOMETRICS. The browser prototype had a simulated "face match" screen. Nothing here captures, stores or
// compares a face or a fingerprint, and the schema has no column for one.
//
// Pure functions: no database, no network, no clock. The caller passes the moment in, which is what makes a night
// shift crossing midnight testable.

import { addDays, diffDays, fmtDate } from '../payroll/engine/format';

export type PunchDirection = 'in' | 'out';
export type PunchResult = 'accepted' | 'flagged' | 'ignored';
export type PunchFlag = 'double_in' | 'out_without_in' | 'outside_shift' | 'weekly_off' | 'late' | 'duplicate';
export type ExceptionKind = 'double_in' | 'out_without_in' | 'outside_shift' | 'weekly_off' | 'missing_out';

export interface KioskRules {
  duplicateWindowMin: number;   // a second punch inside this many minutes is ignored
  maxPinTries: number;
  lockoutMin: number;
  earlyWindowMin: number;       // punching this long before the shift starts is normal
  lateWindowMin: number;        // and this long after it ends
  retentionDays: number;
}

export const DEFAULT_RULES: KioskRules = {
  duplicateWindowMin: 2, maxPinTries: 3, lockoutMin: 15, earlyWindowMin: 60, lateWindowMin: 120, retentionDays: 30,
};

/** The dashboard's own wording for each bound, so a refusal reads the same on both sides. */
export function firstRulesProblem(r: KioskRules): string | null {
  if (!Number.isInteger(r.duplicateWindowMin) || r.duplicateWindowMin < 1 || r.duplicateWindowMin > 60) return 'A double tap window is 1 to 60 minutes.';
  if (!Number.isInteger(r.maxPinTries) || r.maxPinTries < 3 || r.maxPinTries > 10) return 'Allow between 3 and 10 PIN tries.';
  if (!Number.isInteger(r.lockoutMin) || r.lockoutMin < 1 || r.lockoutMin > 240) return 'A lockout is 1 to 240 minutes.';
  if (!Number.isInteger(r.earlyWindowMin) || r.earlyWindowMin < 0 || r.earlyWindowMin > 720) return 'An early window is 0 to 720 minutes.';
  if (!Number.isInteger(r.lateWindowMin) || r.lateWindowMin < 0 || r.lateWindowMin > 720) return 'A late window is 0 to 720 minutes.';
  // Attendance supports a payslip that can be questioned for a while; a month is the floor.
  if (!Number.isInteger(r.retentionDays) || r.retentionDays < 30 || r.retentionDays > 3650) return 'Keep punches for 30 days or more.';
  return null;
}

// ───────────────────────────── time helpers ─────────────────────────────
/** Minutes since a fixed origin: one number that orders any two moments, across midnight. */
export const toAbs = (date: string, minute: number): number => diffDays('2000-01-01', date) * 1440 + minute;
export const parseHm = (hm: string): number => {
  const [h, m] = String(hm).split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};
export const fmtHm = (minute: number): string => {
  const m = ((Math.round(minute) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};
export function fromAbs(abs: number): { date: string; minute: number } {
  const days = Math.floor(abs / 1440);
  return { date: addDays('2000-01-01', days), minute: abs - days * 1440 };
}

/** The IST day and minute-of-day of an instant. A punch is judged in the time the gate is standing in. */
export function istNow(now = Date.now()): { date: string; minute: number } {
  const ist = new Date(now + 5.5 * 3600 * 1000);
  return { date: ist.toISOString().slice(0, 10), minute: ist.getUTCHours() * 60 + ist.getUTCMinutes() };
}

export interface ShiftTimes { start: string; end: string; graceMinutes: number }

/** A shift that starts on `date`. A night shift ends the next morning. */
export function shiftSpan(s: Pick<ShiftTimes, 'start' | 'end'>, date: string): { startAbs: number; endAbs: number } {
  const st = parseHm(s.start);
  const en = parseHm(s.end);
  return { startAbs: toAbs(date, st), endAbs: toAbs(date, en) + (en <= st ? 1440 : 0) };
}

/** Which day's shift a moment belongs to, if any: the one whose window (early margin to late margin) holds it. */
export function matchShiftDate(s: ShiftTimes, rules: KioskRules, abs: number, nearDate: string): string | null {
  const candidates = [addDays(nearDate, -1), nearDate, addDays(nearDate, 1)];
  const hits = candidates.filter((d) => {
    const { startAbs, endAbs } = shiftSpan(s, d);
    return abs >= startAbs - rules.earlyWindowMin && abs <= endAbs + rules.lateWindowMin;
  });
  if (!hits.length) return null;
  // Two windows can overlap for a short gap; the nearer start wins.
  return hits.sort((a, b) => Math.abs(shiftSpan(s, a).startAbs - abs) - Math.abs(shiftSpan(s, b).startAbs - abs))[0]!;
}

// ───────────────────────────── the punch rules ─────────────────────────────
export interface PunchContext {
  rules: KioskRules;
  now: { date: string; minute: number };
  direction: PunchDirection;
  shift?: ShiftTimes;
  rosterOff?: boolean;
  last?: { date: string; minute: number; direction: PunchDirection };   // the person's last COUNTED punch
}
export interface PunchOutcome {
  result: PunchResult;
  flags: PunchFlag[];
  headline: string;
  message: string;
  shiftDate?: string;
  lateBy?: number;              // minutes after the shift start, only when beyond grace
}

const dirWord = (d: PunchDirection) => (d === 'in' ? 'IN' : 'OUT');

/**
 * The verdict on one punch. THE SERVER'S, never the tablet's: a kiosk that could declare its own punch accepted
 * could declare an absent person present.
 */
export function evaluatePunch(c: PunchContext): PunchOutcome {
  const nowAbs = toAbs(c.now.date, c.now.minute);
  const word = dirWord(c.direction);
  const at = fmtHm(c.now.minute);

  // 1. Double tap: ignored, with a message — the one case where nothing is recorded.
  if (c.last) {
    const gap = nowAbs - toAbs(c.last.date, c.last.minute);
    if (gap >= 0 && gap < c.rules.duplicateWindowMin) {
      return {
        result: 'ignored', flags: ['duplicate'], headline: 'Already recorded',
        message: `Your ${dirWord(c.last.direction)} at ${fmtHm(c.last.minute)} is already recorded. A second punch within ${c.rules.duplicateWindowMin} minutes is ignored.`,
      };
    }
  }

  const flags: PunchFlag[] = [];
  const notes: string[] = [];

  // 2. Sequence: IN twice, or OUT with no IN.
  if (c.direction === 'in' && c.last?.direction === 'in') {
    flags.push('double_in');
    notes.push(`Your last punch was an IN at ${fmtHm(c.last.minute)}${c.last.date !== c.now.date ? ` on ${fmtDate(c.last.date)}` : ''} with no OUT after it.`);
  }
  if (c.direction === 'out' && (!c.last || c.last.direction === 'out')) {
    flags.push('out_without_in');
    notes.push(c.last ? `Your last punch was an OUT at ${fmtHm(c.last.minute)}, so there is no IN to close.` : 'There is no IN before this OUT.');
  }

  // 3. Shift window, weekly off and lateness.
  let shiftDate: string | undefined;
  let lateBy: number | undefined;
  if (c.rosterOff) {
    flags.push('weekly_off');
    notes.push('The roster has you off today.');
  } else if (c.shift) {
    const d = matchShiftDate(c.shift, c.rules, nowAbs, c.now.date);
    if (!d) {
      flags.push('outside_shift');
      notes.push(`${at} is outside your shift (${c.shift.start} to ${c.shift.end}).`);
    } else {
      shiftDate = d;
      if (c.direction === 'in' && !flags.includes('double_in')) {
        const startAbs = shiftSpan(c.shift, d).startAbs;
        const late = nowAbs - startAbs;
        if (late > c.shift.graceMinutes) { flags.push('late'); lateBy = late; }
      }
    }
  }

  // Late alone is not a review: it is a fact about the shift, and the payroll engine already prices it.
  const needsReview = flags.some((f) => f !== 'late');
  const lateNote = lateBy ? `You are ${lateBy} minutes after the shift start (grace is ${c.shift?.graceMinutes} minutes).` : '';
  if (needsReview) {
    return {
      result: 'flagged', flags, shiftDate, lateBy,
      headline: `${word} recorded, HR will review`,
      message: `${word} recorded at ${at}. ${notes.join(' ')} Your supervisor or HR will look at it.`,
    };
  }
  return {
    result: 'accepted', flags, shiftDate, lateBy,
    headline: `Punched ${word} at ${at}`,
    message: lateNote ? `Recorded. ${lateNote}` : c.direction === 'in' ? 'Recorded. Have a good shift.' : 'Recorded. Thank you, travel safe.',
  };
}

// ───────────────────────────── PIN and lockout ─────────────────────────────
export interface PinLock { tries: number; lockedUntil?: number }   // lockedUntil is an absolute minute, see toAbs
export interface PinVerdict { ok: boolean; locked: boolean; lock: PinLock; message: string }

/**
 * One PIN attempt. Wrong PINs count; the Nth in a row locks the person for the lockout time.
 *
 * NOTE WHAT THIS FUNCTION DOES NOT TAKE: the PIN, or its hash. It takes `matches` — the result of comparing the
 * entered PIN against the stored scrypt hash, which the service does. Keeping the comparison out of here means no
 * pure function in this module has ever seen a PIN, and the engine stays testable without a key.
 */
export function checkPin(lock: PinLock | undefined, rules: KioskRules, nowAbs: number, hasPin: boolean, matches: boolean): PinVerdict {
  let l: PinLock = { tries: lock?.tries ?? 0, lockedUntil: lock?.lockedUntil };
  if (l.lockedUntil != null) {
    if (nowAbs < l.lockedUntil) {
      const left = l.lockedUntil - nowAbs;
      return { ok: false, locked: true, lock: l, message: `Too many wrong PINs. Try again in ${left} ${left === 1 ? 'minute' : 'minutes'}, or ask your supervisor.` };
    }
    l = { tries: 0 };   // the lockout has run out
  }
  if (!hasPin) return { ok: false, locked: false, lock: l, message: 'No PIN is set for you yet. Ask your supervisor or HR.' };
  if (matches) return { ok: true, locked: false, lock: { tries: 0 }, message: 'PIN accepted.' };
  const tries = l.tries + 1;
  if (tries >= rules.maxPinTries) {
    return {
      ok: false, locked: true, lock: { tries, lockedUntil: nowAbs + rules.lockoutMin },
      message: `Wrong PIN. That was try ${tries} of ${rules.maxPinTries}. You are locked for ${rules.lockoutMin} minutes. Ask your supervisor.`,
    };
  }
  const left = rules.maxPinTries - tries;
  return { ok: false, locked: false, lock: { tries }, message: `Wrong PIN. ${left} ${left === 1 ? 'try' : 'tries'} left.` };
}

/** Minutes left on a lockout, or 0 when the person is not locked. */
export const lockRemaining = (lock: PinLock | undefined, nowAbs: number): number =>
  (lock?.lockedUntil != null && nowAbs < lock.lockedUntil ? lock.lockedUntil - nowAbs : 0);

/** A PIN must be four digits and not one of the handful everybody picks. */
const WEAK_PINS = new Set(['0000', '1111', '2222', '3333', '4444', '5555', '6666', '7777', '8888', '9999', '1234', '4321', '1212', '2580', '0123']);
export function firstPinProblem(pin: string): string | null {
  const s = String(pin ?? '').trim();
  if (!/^\d{4}$/.test(s)) return 'A PIN is four digits.';
  if (WEAK_PINS.has(s)) return 'That PIN is too easy to guess. Pick another four digits.';
  return null;
}

// ───────────────────────────── punches that count ─────────────────────────────
export interface PunchLike {
  id: string;
  employeeId: string;
  date: string;
  minute: number;
  direction: PunchDirection;
  result: PunchResult;
  flags: PunchFlag[];
}

/** Punches that count towards a person's sequence: everything except ignored double taps, oldest first. */
export function counted<T extends PunchLike>(punches: T[]): T[] {
  return punches
    .filter((p) => p.result !== 'ignored')
    .sort((a, b) => toAbs(a.date, a.minute) - toAbs(b.date, b.minute) || a.id.localeCompare(b.id));
}

// ───────────────────────────── the roster ─────────────────────────────
export interface DayPlan { shift?: ShiftTimes & { id: string }; off: boolean; rostered: boolean }
export interface RosterRow { employeeId: string; weekStart: string; days: (string | null)[] }

/** The shift a person works on a date: from the weekly roster when there is a row for that week, else their default. */
export function planFor(
  rows: RosterRow[],
  shifts: (ShiftTimes & { id: string })[],
  e: { id: string; shiftId?: string | null },
  date: string,
): DayPlan {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
  const offset = (dow + 6) % 7;                       // Monday = 0
  const weekStart = addDays(date, -offset);
  const row = rows.find((r) => r.employeeId === e.id && r.weekStart === weekStart);
  const cell = row?.days[offset];
  if (row && cell === 'off') return { off: true, rostered: true };
  const shiftId = (row && cell) || e.shiftId || '';
  return { shift: shifts.find((s) => s.id === shiftId), off: false, rostered: !!row };
}

// ───────────────────────────── missing OUT sweep ─────────────────────────────
export interface MissingOut { employeeId: string; date: string; punchId: string; detail: string; key: string }

/**
 * People whose last punch is an IN and whose shift ended long enough ago that an OUT should exist. This is the one
 * exception nobody's punch raises: it is the ABSENCE of a punch, so only a sweep can find it.
 */
export function findMissingOuts(
  people: { id: string; name: string; shiftId?: string | null }[],
  punches: PunchLike[],
  roster: RosterRow[],
  shifts: (ShiftTimes & { id: string })[],
  rules: KioskRules,
  nowAbs: number,
): MissingOut[] {
  const out: MissingOut[] = [];
  for (const e of people) {
    const mine = counted(punches.filter((p) => p.employeeId === e.id));
    const last = mine[mine.length - 1];
    if (!last || last.direction !== 'in') continue;
    const inAbs = toAbs(last.date, last.minute);
    const plan = planFor(roster, shifts, e, last.date);
    const shift = plan.shift ?? shifts.find((s) => s.id === (e.shiftId ?? ''));
    let endAbs: number;
    let endText: string;
    if (shift) {
      const d = matchShiftDate(shift, rules, inAbs, last.date) ?? last.date;
      endAbs = shiftSpan(shift, d).endAbs;
      endText = `${fmtHm(parseHm(shift.end))} on ${fmtDate(fromAbs(endAbs).date)}`;
    } else {
      endAbs = inAbs + 12 * 60;
      endText = 'twelve hours later';
    }
    if (nowAbs > endAbs + rules.lateWindowMin) {
      out.push({
        employeeId: e.id, date: last.date, punchId: last.id, key: `missing_out:${e.id}:${last.date}`,
        detail: `${e.name}: IN at ${fmtHm(last.minute)} on ${fmtDate(last.date)} and no OUT by the shift end (${endText}).`,
      });
    }
  }
  return out;
}

// ───────────────────────────── exceptions from a punch ─────────────────────────────
export interface NewException { key: string; kind: ExceptionKind; employeeId: string; date: string; detail: string; punchId?: string }

export function exceptionFromPunch(p: PunchLike, name: string): NewException | null {
  const flag = (['double_in', 'out_without_in', 'outside_shift', 'weekly_off'] as const).find((f) => p.flags.includes(f));
  if (!flag) return null;
  const word = p.direction === 'in' ? 'IN' : 'OUT';
  const detail = {
    double_in: `${name}: IN at ${fmtHm(p.minute)} with no OUT after the earlier IN.`,
    out_without_in: `${name}: OUT at ${fmtHm(p.minute)} with no IN before it.`,
    outside_shift: `${name}: ${word} at ${fmtHm(p.minute)} is outside the shift window.`,
    weekly_off: `${name}: ${word} at ${fmtHm(p.minute)} on a rostered weekly off.`,
  }[flag];
  return { key: `${flag}:${p.employeeId}:${p.date}:${p.minute}`, kind: flag, employeeId: p.employeeId, date: p.date, detail, punchId: p.id };
}

// ───────────────────────────── today's board ─────────────────────────────
export type BoardStatus = 'in' | 'done' | 'expected' | 'late_not_in' | 'off' | 'missing_out';
export interface BoardRow {
  employeeId: string;
  name: string;
  status: BoardStatus;
  off: boolean;
  rostered: boolean;
  shift?: { id: string; start: string; end: string };
  firstIn?: { minute: number; id: string };
  lastOut?: { minute: number; id: string };
  lateBy?: number;
  detail: string;
}

const STATUS_ORDER: Record<BoardStatus, number> = { missing_out: 0, late_not_in: 1, in: 2, expected: 3, done: 4, off: 5 };

/** Who is in, who is late, who never punched out — the gate's own view of today. */
export function buildBoard(
  people: { id: string; name: string; shiftId?: string | null }[],
  punches: PunchLike[],
  roster: RosterRow[],
  shifts: (ShiftTimes & { id: string })[],
  rules: KioskRules,
  today: string,
  nowMin: number,
): BoardRow[] {
  const nowAbs = toAbs(today, nowMin);
  const missing = new Set(findMissingOuts(people, punches, roster, shifts, rules, nowAbs).map((m) => m.employeeId));
  const rows: BoardRow[] = people.map((e) => {
    const plan = planFor(roster, shifts, e, today);
    const mine = counted(punches.filter((p) => p.employeeId === e.id));
    const last = mine[mine.length - 1];
    const shift = plan.shift;
    const todays = shift ? mine.filter((p) => matchShiftDate(shift, rules, toAbs(p.date, p.minute), p.date) === today) : [];
    const firstInP = todays.find((p) => p.direction === 'in');
    const lastOutP = [...todays].reverse().find((p) => p.direction === 'out');
    const base = {
      employeeId: e.id, name: e.name, off: plan.off, rostered: plan.rostered,
      shift: shift ? { id: shift.id, start: shift.start, end: shift.end } : undefined,
      firstIn: firstInP ? { minute: firstInP.minute, id: firstInP.id } : undefined,
      lastOut: lastOutP ? { minute: lastOutP.minute, id: lastOutP.id } : undefined,
    };

    if (last?.direction === 'in') {
      if (missing.has(e.id)) {
        return { ...base, status: 'missing_out' as const, detail: `IN at ${fmtHm(last.minute)} on ${fmtDate(last.date)}, no OUT yet` };
      }
      const late = last.flags.includes('late') ? lateMinutes(shift, last, rules) : undefined;
      return { ...base, status: 'in' as const, lateBy: late, detail: `In since ${fmtHm(last.minute)}${late ? `, ${late} min after start` : ''}` };
    }
    if (plan.off) return { ...base, status: 'off' as const, detail: 'Weekly off' };
    if (!shift) return { ...base, status: 'expected' as const, detail: 'No shift set' };
    const { startAbs } = shiftSpan(shift, today);
    if (firstInP && lastOutP) return { ...base, status: 'done' as const, detail: `${fmtHm(firstInP.minute)} to ${fmtHm(lastOutP.minute)}` };
    if (nowAbs > startAbs + shift.graceMinutes) {
      const late = nowAbs - startAbs;
      return { ...base, status: 'late_not_in' as const, lateBy: late, detail: `Due at ${shift.start}, not punched in (${late} min after start)` };
    }
    return { ...base, status: 'expected' as const, detail: `Due at ${shift.start}` };
  });
  return rows.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.name.localeCompare(b.name));
}

function lateMinutes(shift: ShiftTimes | undefined, p: PunchLike, rules: KioskRules): number | undefined {
  if (!shift) return undefined;
  const d = matchShiftDate(shift, rules, toAbs(p.date, p.minute), p.date);
  if (!d) return undefined;
  const late = toAbs(p.date, p.minute) - shiftSpan(shift, d).startAbs;
  return late > shift.graceMinutes ? late : undefined;
}

// ───────────────────────────── labels ─────────────────────────────
export const EXCEPTION_LABEL: Record<ExceptionKind, string> = {
  double_in: 'IN twice without OUT', out_without_in: 'OUT without IN', outside_shift: 'Outside shift window',
  weekly_off: 'Punch on a weekly off', missing_out: 'Missing OUT',
};
export const FLAG_LABEL: Record<PunchFlag, string> = {
  double_in: 'IN twice', out_without_in: 'OUT without IN', outside_shift: 'Outside shift',
  weekly_off: 'Weekly off', late: 'Late', duplicate: 'Double tap',
};
export const BOARD_LABEL: Record<BoardStatus, string> = {
  in: 'In', done: 'Done', expected: 'Expected', late_not_in: 'Late, not in', off: 'Weekly off', missing_out: 'Missing OUT',
};

/** A device counts as online when it was seen within the last quarter of an hour. */
export const deviceOnline = (lastSeenAt: string | null | undefined, status: string, now = Date.now()): boolean =>
  status === 'active' && !!lastSeenAt && now - Date.parse(lastSeenAt) <= 15 * 60 * 1000;
