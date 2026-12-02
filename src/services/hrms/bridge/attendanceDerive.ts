// HRMS ↔ FIELD FORCE, phase 21: deriving a month of PAYROLL attendance from the check-ins field reps already make.
//
// Field force stays the capture surface. Reps keep checking in exactly as they do today — geo, selfie, the auto-
// checkout sweep, regularisations — and nothing in this file writes to any of it. HRMS DERIVES the monthly figures
// payroll pays on, HR looks at them, and HR accepts them. Nobody types a month of attendance twice.
//
// ─────────────────────────────────────────────────────────────────────────────
// THE ONE RULE THAT MATTERS: A DAY NOBODY RECORDED IS NOT EVIDENCE OF ABSENCE.
//
// A working day with no attendance row at all means nothing was captured. The rep's phone was dead, the app was
// offline, the sweep never ran, they were at a wedding, they were at a customer site and forgot. Calling that LOP
// docks a person's pay on no evidence; calling it present pays for a day nobody can show.
//
// So the derivation REFUSES TO CHOOSE. Those days come back as `unaccounted`, listed by date, and the accept step
// makes HR say how to treat them — once, deliberately, recorded with their name. That is the whole reason this is a
// "derive, review, accept" flow and not a nightly job that silently writes payroll inputs.
// ─────────────────────────────────────────────────────────────────────────────
//
// Pure functions: no database, no clock. The caller passes the month, the rows and the calendar in, which is what
// makes a month-boundary, a mid-month joiner and a missing-rules client all testable.

export type FfmStatus = 'checked_in' | 'on_break' | 'checked_out' | 'half_day' | 'on_leave' | 'absent';

/** One field-force attendance row, reduced to what the derivation reads. */
export interface FfmDay {
  date: string;                       // IST calendar day, YYYY-MM-DD
  status: FfmStatus;
  working_minutes: number | null;
  checkin_at: string | null;
  checkout_at: string | null;
  is_regularised: boolean;
  leave_request_id: string | null;
}

export interface DeriveCalendar {
  /** Weekday numbers (0 = Sunday … 6 = Saturday) the client treats as a weekly off. */
  weeklyOff: number[];
  /** Dates in `YYYY-MM-DD` that are company holidays. Optional holidays are the caller's choice to include. */
  holidays: string[];
  /** Minutes that make a full day. Beyond it is overtime; short of it is NOT docked here (see below). */
  fullDayMinutes: number;
  /** Set when the client has attendance rules at all. With no rules there is no weekly off to claim. */
  rulesConfigured: boolean;
}

export interface DeriveWindow {
  /** The person's joining date: days before it are not theirs. */
  joinDate: string;
  /** Their last working day, when they have left: days after it are not theirs either. */
  lastWorkingDate?: string | null;
}

export type DayKind =
  | 'present' | 'half_day' | 'paid_leave' | 'absent'
  | 'weekly_off' | 'holiday'
  | 'unaccounted'                     // a working day with nothing recorded — the honest gap
  | 'outside_employment'              // before joining or after leaving
  | 'open';                           // still checked in: the day is not finished yet

export interface DayLine {
  date: string;
  weekday: number;
  kind: DayKind;
  status: FfmStatus | null;
  working_minutes: number | null;
  regularised: boolean;
  note: string;
}

export interface Derived {
  month: string;
  days_in_month: number;
  /** The payroll shape: exactly the columns hrms_attendance holds. */
  figures: {
    days_in_month: number;
    present_days: number;
    paid_leave_days: number;
    weekly_offs: number;
    holidays: number;
    lop_days: number;
    overtime_hours: number;
  };
  /** Working days with nothing recorded. The accept step cannot proceed without a decision on these. */
  unaccounted: string[];
  /** Days still open (checked in, never checked out). Also undecided — an open day has no hours yet. */
  open_days: string[];
  /** Days a human had already corrected in the field-force module, carried through for transparency. */
  regularised_days: string[];
  lines: DayLine[];
  /** What the caller should know before trusting the figures. */
  warnings: string[];
}

const pad = (n: number) => String(n).padStart(2, '0');
const dayOf = (iso: string) => new Date(`${iso}T00:00:00Z`).getUTCDay();

export function daysInMonth(month: string): number {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y!, m!, 0)).getUTCDate();
}

export function monthDates(month: string): string[] {
  const n = daysInMonth(month);
  return Array.from({ length: n }, (_, i) => `${month}-${pad(i + 1)}`);
}

/**
 * Turn a month of field-force rows into the monthly figures payroll pays on.
 *
 * What each field-force status becomes, and why:
 *
 *   checked_out            -> a present day. The shift was opened and closed; that is a day worked.
 *   half_day               -> 0.5 present. The field-force rules (a late punch-in past the cutoff, or short hours)
 *                             already made that call at capture time; re-deciding it here would overrule the
 *                             supervisor who was there.
 *   checked_in / on_break  -> OPEN, not present. The person has not finished the day, so there are no hours to pay
 *                             yet. Counting an open day as present would pay for work that may not happen; counting
 *                             it absent would dock someone who is at work right now. For TODAY that is normal and
 *                             harmless; for an older day it means a check-out went missing, which is a thing to fix
 *                             in the field-force module (it has a sweep and a regularisation flow for exactly this),
 *                             not to paper over here.
 *   on_leave               -> paid leave. Whether a particular leave is PAID is a property of the leave type, which
 *                             still lives in the field-force module until leave is unified; see the warning below.
 *   absent                 -> loss of pay. Somebody recorded an absence, so there is evidence.
 *   (no row)               -> UNACCOUNTED on a working day; weekly off or holiday otherwise.
 *
 * Overtime is counted only from minutes ABOVE a full day, and only on days that were actually closed. Short hours
 * are deliberately NOT turned into a deduction here: the field-force module already flags a short day, half-day
 * rules are a client policy, and silently converting "worked 6 hours" into part-LOP would cut pay by a rule nobody
 * agreed to.
 */
export function deriveMonth(
  month: string,
  rows: FfmDay[],
  cal: DeriveCalendar,
  win: DeriveWindow,
  today: string,
): Derived {
  const n = daysInMonth(month);
  const byDate = new Map<string, FfmDay>();
  for (const r of rows) {
    // More than one row for a day should not happen (the live table is unique on user + date), but if it ever does,
    // the one that got furthest wins rather than an arbitrary first.
    const rank: Record<FfmStatus, number> = { checked_out: 5, half_day: 4, on_leave: 3, checked_in: 2, on_break: 2, absent: 1 };
    const seen = byDate.get(r.date);
    if (!seen || rank[r.status] > rank[seen.status]) byDate.set(r.date, r);
  }

  const holidays = new Set(cal.holidays);
  const weeklyOff = new Set(cal.weeklyOff);

  let present = 0;
  let paidLeave = 0;
  let weekly = 0;
  let holiday = 0;
  let lop = 0;
  let overtimeMinutes = 0;
  const unaccounted: string[] = [];
  const openDays: string[] = [];
  const regularised: string[] = [];
  const lines: DayLine[] = [];

  for (const date of monthDates(month)) {
    const weekday = dayOf(date);
    const row = byDate.get(date);
    if (row?.is_regularised) regularised.push(date);

    // Outside employment: not this person's day at all, whatever the calendar says.
    if (date < win.joinDate || (win.lastWorkingDate && date > win.lastWorkingDate)) {
      lines.push({ date, weekday, kind: 'outside_employment', status: row?.status ?? null, working_minutes: row?.working_minutes ?? null, regularised: !!row?.is_regularised, note: date < win.joinDate ? 'Before joining.' : 'After the last working day.' });
      continue;
    }

    if (row) {
      switch (row.status) {
        case 'checked_out': {
          present += 1;
          const mins = Number(row.working_minutes ?? 0);
          if (mins > cal.fullDayMinutes) overtimeMinutes += mins - cal.fullDayMinutes;
          lines.push({ date, weekday, kind: 'present', status: row.status, working_minutes: row.working_minutes, regularised: !!row.is_regularised, note: mins > cal.fullDayMinutes ? `Worked ${mins} minutes, ${mins - cal.fullDayMinutes} over a full day.` : `Worked ${mins} minutes.` });
          continue;
        }
        case 'half_day':
          present += 0.5;
          lines.push({ date, weekday, kind: 'half_day', status: row.status, working_minutes: row.working_minutes, regularised: !!row.is_regularised, note: 'Half day, as the field-force rules recorded it.' });
          continue;
        case 'on_leave':
          paidLeave += 1;
          lines.push({ date, weekday, kind: 'paid_leave', status: row.status, working_minutes: row.working_minutes, regularised: !!row.is_regularised, note: row.leave_request_id ? 'On approved leave.' : 'Marked on leave, with no leave request linked.' });
          continue;
        case 'absent':
          lop += 1;
          lines.push({ date, weekday, kind: 'absent', status: row.status, working_minutes: row.working_minutes, regularised: !!row.is_regularised, note: 'Recorded as absent.' });
          continue;
        case 'checked_in':
        case 'on_break':
          openDays.push(date);
          lines.push({ date, weekday, kind: 'open', status: row.status, working_minutes: row.working_minutes, regularised: !!row.is_regularised, note: date === today ? 'Checked in, still at work.' : 'Checked in and never checked out. Fix the check-out in field force, then derive again.' });
          continue;
      }
    }

    // No row. The calendar decides whether that is expected.
    if (holidays.has(date)) {
      holiday += 1;
      lines.push({ date, weekday, kind: 'holiday', status: null, working_minutes: null, regularised: false, note: 'Company holiday.' });
      continue;
    }
    if (cal.rulesConfigured && weeklyOff.has(weekday)) {
      weekly += 1;
      lines.push({ date, weekday, kind: 'weekly_off', status: null, working_minutes: null, regularised: false, note: 'Weekly off.' });
      continue;
    }
    if (date > today) {
      lines.push({ date, weekday, kind: 'outside_employment', status: null, working_minutes: null, regularised: false, note: 'Still to come.' });
      continue;
    }
    // A working day in the past with nothing recorded. THE DERIVATION DOES NOT GUESS.
    unaccounted.push(date);
    lines.push({ date, weekday, kind: 'unaccounted', status: null, working_minutes: null, regularised: false, note: 'Nothing was recorded. Not evidence of absence — somebody has to decide.' });
  }

  const warnings: string[] = [];
  if (!cal.rulesConfigured) {
    warnings.push('This client has no attendance rules configured, so no day can be claimed as a weekly off. Set the shift and weekly off in Client Management → Attendance rules, then derive again.');
  }
  if (unaccounted.length) {
    warnings.push(`${unaccounted.length} working ${unaccounted.length === 1 ? 'day has' : 'days have'} nothing recorded. A day nobody recorded is not evidence of absence, so these are not counted either way until you say how to treat them.`);
  }
  const staleOpen = openDays.filter((d) => d !== today);
  if (staleOpen.length) {
    warnings.push(`${staleOpen.length} ${staleOpen.length === 1 ? 'day was' : 'days were'} checked in and never checked out, so ${staleOpen.length === 1 ? 'it has' : 'they have'} no hours. Fix the check-out in field force and derive again.`);
  }
  if (paidLeave && rows.some((r) => r.status === 'on_leave' && !r.leave_request_id)) {
    warnings.push('Some leave days have no leave request linked, so whether they are paid cannot be checked against a leave type. They are counted as PAID leave here.');
  }
  if (paidLeave) {
    warnings.push('Leave still lives in the field-force module, so "paid" here means "recorded as leave". Once leave is unified on HRMS, a leave type decides paid or unpaid.');
  }

  return {
    month,
    days_in_month: n,
    figures: {
      days_in_month: n,
      present_days: round2(present),
      paid_leave_days: round2(paidLeave),
      weekly_offs: weekly,
      holidays: holiday,
      lop_days: round2(lop),
      overtime_hours: round2(overtimeMinutes / 60),
    },
    unaccounted,
    open_days: openDays,
    regularised_days: regularised,
    lines,
    warnings,
  };
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

// ───────────────────────────── accepting ─────────────────────────────
/** What HR decided to do with the days nobody recorded. There is no default: see the rule at the top of this file. */
export type UnaccountedChoice = 'lop' | 'present' | 'paid_leave' | 'weekly_off' | 'leave_out';

export const UNACCOUNTED_LABEL: Record<UnaccountedChoice, string> = {
  lop: 'Treat as loss of pay',
  present: 'Treat as present',
  paid_leave: 'Treat as paid leave',
  weekly_off: 'Treat as a weekly off',
  leave_out: 'Leave them out of the figures',
};

/**
 * Apply HR's decision about the unaccounted days to the derived figures.
 *
 * `leave_out` is the honest middle: the days are simply not counted, so the month's parts do not add up to its
 * length, and payroll pays for what is evidenced. That is the right answer while somebody chases the missing
 * check-ins, and it is why the choice is explicit rather than defaulted.
 */
export function applyUnaccounted(d: Derived, choice: UnaccountedChoice): Derived['figures'] {
  const count = d.unaccounted.length;
  const f = { ...d.figures };
  if (!count || choice === 'leave_out') return f;
  if (choice === 'lop') f.lop_days = round2(f.lop_days + count);
  if (choice === 'present') f.present_days = round2(f.present_days + count);
  if (choice === 'paid_leave') f.paid_leave_days = round2(f.paid_leave_days + count);
  if (choice === 'weekly_off') f.weekly_offs += count;
  return f;
}

/** A one-line account of what the figures do and do not cover, stored with the acceptance. */
export function acceptanceNote(d: Derived, choice: UnaccountedChoice): string {
  const parts = [`Derived from ${d.lines.filter((l) => l.status).length} field-force days`];
  if (d.unaccounted.length) parts.push(`${d.unaccounted.length} unaccounted ${d.unaccounted.length === 1 ? 'day' : 'days'}: ${UNACCOUNTED_LABEL[choice].toLowerCase()}`);
  if (d.open_days.length) parts.push(`${d.open_days.length} open ${d.open_days.length === 1 ? 'day' : 'days'} not counted`);
  if (d.regularised_days.length) parts.push(`${d.regularised_days.length} already regularised in field force`);
  return `${parts.join('; ')}.`;
}

/** How far the derived figures are from what hrms_attendance already holds, so a reviewer sees the change. */
export interface FigureDiff { field: keyof Derived['figures']; from: number; to: number }

export function diffFigures(current: Partial<Derived['figures']> | null, next: Derived['figures']): FigureDiff[] {
  const out: FigureDiff[] = [];
  for (const key of ['days_in_month', 'present_days', 'paid_leave_days', 'weekly_offs', 'holidays', 'lop_days', 'overtime_hours'] as const) {
    const from = Number(current?.[key] ?? 0);
    const to = Number(next[key]);
    if (round2(from) !== round2(to)) out.push({ field: key, from: round2(from), to: round2(to) });
  }
  return out;
}
