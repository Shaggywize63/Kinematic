import { db, fail, fetchAll, HrmsScope, isUniqueViolation, must, scoped } from '../scope';
import { invalid, notFound, type Row } from '../payroll/common';
import { logger } from '../../../lib/logger';
import { resolveAttendanceRules } from '../../attendanceRules.service';
import {
  UNACCOUNTED_LABEL, acceptanceNote, applyUnaccounted, deriveMonth, diffFigures,
  type Derived, type FfmDay, type FfmStatus, type UnaccountedChoice,
} from './attendanceDerive';

// HRMS ↔ FIELD FORCE, phase 21: the monthly payroll attendance, derived from the check-ins reps already make.
//
// FIELD FORCE STAYS THE CAPTURE SURFACE. Nothing here writes to `attendance`, `attendance_sessions`,
// `attendance_regularizations` or the sweep. Reps keep checking in exactly as they do today, which is the whole point
// — 1,166 rows and 194 live logins did not ask to be migrated. This reads them and derives what payroll needs.
//
// DERIVE → REVIEW → ACCEPT, and the middle step is not decoration:
//
//   * `derive` computes the figures and returns them with every day's reasoning, the differences against whatever
//     hrms_attendance already holds, and its own warnings. It writes NOTHING.
//   * `accept` writes hrms_attendance — the row payroll actually pays on — and it REQUIRES a decision about the days
//     nobody recorded. There is no default, because a default would be a silent policy about someone's wages.
//
// A nightly job that quietly wrote payroll inputs from field data would be the easy version of this and the wrong
// one: the first time a rep's phone died for three days, it would have docked three days' pay with nobody's name
// against the decision.
//
// A LOCKED MONTH IS NEVER OVERWRITTEN. Payroll locks a month's attendance once it has been used; accepting into a
// locked month is refused with the reason, not forced.

const ATT = 'hrms_attendance';
const FFM = 'attendance';
const EMP = 'hrms_employees';
const LOG = 'hrms_bridge_log';

const nowIso = () => new Date().toISOString();
const istToday = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
const dateOnly = (v: unknown) => (v ? String(v).slice(0, 10) : '');
const monthEnd = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return `${month}-${String(new Date(Date.UTC(y!, m!, 0)).getUTCDate()).padStart(2, '0')}`;
};

export const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Append to the bridge log. The change itself is already saved, so a failed log line is reported, not thrown. */
async function log(s: HrmsScope, action: string, detail?: string): Promise<void> {
  const res = await db().from(LOG).insert({ org_id: s.org_id, client_id: null, by_name: s.actor, action, detail: detail ?? null });
  if (res.error) logger.warn(`[hrms-bridge] could not write the activity log (${action}): ${res.error.message}`);
}

// ───────────────────────────── loading what the derivation needs ─────────────────────────────
async function mustLinkedEmployee(s: HrmsScope, employeeId: string): Promise<Row> {
  const emp = must(await scoped(db().from(EMP).select('*'), s).eq('id', employeeId).is('deleted_at', null).maybeSingle()) as Row | null;
  if (!emp) throw notFound('This person was not found.');
  if (!emp.user_id) {
    throw invalid('This person has no app login linked, so there are no check-ins to derive from. Link a login first (HRMS → Identity).');
  }
  return emp;
}

const ffmIn = (r: Row): FfmDay => ({
  date: dateOnly(r.date),
  status: String(r.status) as FfmStatus,
  working_minutes: r.working_minutes == null ? null : Number(r.working_minutes),
  checkin_at: (r.checkin_at as string | null) ?? null,
  checkout_at: (r.checkout_at as string | null) ?? null,
  is_regularised: r.is_regularised === true,
  leave_request_id: (r.leave_request_id as string | null) ?? null,
});

/** The field-force days for one login in one month. Read-only, scoped by org as well as user. */
async function ffmDays(orgId: string, userId: string, month: string): Promise<FfmDay[]> {
  const rows = await fetchAll<Row>((from, to) => db().from(FFM)
    .select('date,status,working_minutes,checkin_at,checkout_at,is_regularised,leave_request_id')
    .eq('org_id', orgId).eq('user_id', userId)
    .gte('date', `${month}-01`).lte('date', monthEnd(month))
    .order('date', { ascending: true }).range(from, to));
  return rows.map(ffmIn);
}

/**
 * The calendar the derivation judges a no-row day against.
 *
 * The weekly off comes from the CLIENT's attendance rules (Client Management → Attendance rules), because that is
 * where the live module keeps it and where the rep's own lateness is judged. The rules are read from the login's
 * client, not from HRMS: a figure derived against a different weekly off than the one the rep was held to would be a
 * different month.
 *
 * Holidays come from the HRMS holiday list for the employee's STATE — holidays are regional, and a Mumbai warehouse
 * and a Delhi office do not share them. An OPTIONAL holiday is NOT counted: it is optional precisely because the
 * person chooses, so their own check-in (or absence) decides it.
 */
async function calendarFor(s: HrmsScope, emp: Row, month: string) {
  const year = Number(month.slice(0, 4));

  const [clientRow, loc] = await Promise.all([
    emp.user_id
      ? must(await db().from('users').select('client_id').eq('id', String(emp.user_id)).maybeSingle()) as Promise<Row | null> | Row | null
      : null,
    emp.location_id
      ? must(await scoped(db().from('hrms_locations').select('id,name,state'), s).eq('id', String(emp.location_id)).maybeSingle()) as Row | null
      : null,
  ]);

  const clientId = (clientRow as Row | null)?.client_id ? String((clientRow as Row).client_id) : null;
  let settings: unknown = null;
  if (clientId) {
    const client = must(await db().from('clients').select('settings').eq('id', clientId).maybeSingle()) as Row | null;
    settings = client?.settings ?? null;
  }
  const resolved = resolveAttendanceRules(settings);

  const state = loc?.state ? String(loc.state) : '';
  let holidays: string[] = [];
  if (state) {
    const lists = (must(await scoped(db().from('hrms_holiday_lists').select('state,year,holidays'), s)
      .eq('year', year).eq('state', state)) as Row[] | null) ?? [];
    holidays = lists.flatMap((l) => (Array.isArray(l.holidays) ? (l.holidays as Row[]) : []))
      // An optional holiday is the person's choice, so their own attendance decides it, not this calendar.
      .filter((h) => h && h.optional !== true)
      .map((h) => dateOnly(h.date))
      .filter((d) => d.startsWith(month));
  }

  // A full day in minutes: the employee's own HRMS shift first (it is the contractual one), then the client's
  // required_minutes, then eight hours.
  let fullDayMinutes = 480;
  if (emp.shift_id) {
    const shift = must(await scoped(db().from('hrms_shifts').select('id,full_day_hours'), s)
      .eq('id', String(emp.shift_id)).maybeSingle()) as Row | null;
    if (shift?.full_day_hours) fullDayMinutes = Math.round(Number(shift.full_day_hours) * 60);
  } else if (resolved.rules.required_minutes) {
    fullDayMinutes = Number(resolved.rules.required_minutes);
  }

  return {
    calendar: {
      weeklyOff: resolved.rules.weekly_off,
      holidays,
      fullDayMinutes,
      rulesConfigured: resolved.configured,
    },
    context: {
      client_id: clientId,
      state: state || null,
      rules_configured: resolved.configured,
      weekly_off: resolved.rules.weekly_off,
      full_day_minutes: fullDayMinutes,
      holidays_counted: holidays.length,
    },
  };
}

async function currentRow(s: HrmsScope, employeeId: string, month: string): Promise<Row | null> {
  return must(await scoped(db().from(ATT).select('*'), s)
    .eq('employee_id', employeeId).eq('month', month).maybeSingle()) as Row | null;
}

// ───────────────────────────── derive (writes nothing) ─────────────────────────────
export async function derive(s: HrmsScope, employeeId: string, month: string) {
  if (!MONTH_RE.test(month)) throw invalid('Use a month like 2026-11.');
  const emp = await mustLinkedEmployee(s, employeeId);
  const [{ calendar, context }, days, existing] = await Promise.all([
    calendarFor(s, emp, month),
    ffmDays(s.org_id, String(emp.user_id), month),
    currentRow(s, employeeId, month),
  ]);

  const d = deriveMonth(month, days, calendar, {
    joinDate: dateOnly(emp.join_date),
    lastWorkingDate: emp.last_working_date ? dateOnly(emp.last_working_date) : null,
  }, istToday());

  return {
    employee: {
      id: String(emp.id),
      code: String(emp.code ?? ''),
      name: `${String(emp.first_name ?? '')} ${String(emp.last_name ?? '')}`.trim(),
      user_id: String(emp.user_id),
      join_date: dateOnly(emp.join_date),
      last_working_date: emp.last_working_date ? dateOnly(emp.last_working_date) : null,
    },
    ...d,
    source: { rows: days.length, module: 'field-force attendance', read_only: true },
    context,
    current: existing
      ? {
        days_in_month: Number(existing.days_in_month), present_days: Number(existing.present_days),
        paid_leave_days: Number(existing.paid_leave_days), weekly_offs: Number(existing.weekly_offs),
        holidays: Number(existing.holidays), lop_days: Number(existing.lop_days),
        overtime_hours: Number(existing.overtime_hours), locked: existing.locked === true,
      }
      : null,
    diff: diffFigures(existing
      ? {
        days_in_month: Number(existing.days_in_month), present_days: Number(existing.present_days),
        paid_leave_days: Number(existing.paid_leave_days), weekly_offs: Number(existing.weekly_offs),
        holidays: Number(existing.holidays), lop_days: Number(existing.lop_days), overtime_hours: Number(existing.overtime_hours),
      }
      : null, d.figures),
    locked: existing?.locked === true,
    unaccounted_choices: UNACCOUNTED_LABEL,
  };
}

/** Everyone linked, for one month, so HR can see the whole picture before accepting any of it. */
export async function deriveAll(s: HrmsScope, month: string) {
  if (!MONTH_RE.test(month)) throw invalid('Use a month like 2026-11.');
  const emps = await fetchAll<Row>((from, to) => scoped(db().from(EMP)
    .select('id,code,first_name,last_name,user_id,join_date,last_working_date,location_id,shift_id,status'), s)
    .is('deleted_at', null).not('user_id', 'is', null)
    .in('status', ['active', 'on_notice', 'exited']).order('code', { ascending: true }).range(from, to));

  const rows: Row[] = [];
  for (const emp of emps) {
    const one = await derive(s, String(emp.id), month);
    rows.push({
      employee: one.employee,
      figures: one.figures,
      unaccounted: one.unaccounted.length,
      open_days: one.open_days.length,
      diff: one.diff,
      locked: one.locked,
      warnings: one.warnings,
    });
  }
  return {
    month,
    people: rows.length,
    needs_a_decision: rows.filter((r) => Number(r.unaccounted) > 0).length,
    locked: rows.filter((r) => r.locked).length,
    rows,
  };
}

// ───────────────────────────── accept (writes the payroll input) ─────────────────────────────
const CHOICES = new Set<UnaccountedChoice>(['lop', 'present', 'paid_leave', 'weekly_off', 'leave_out']);

/**
 * Write the derived figures into hrms_attendance, the row payroll pays on.
 *
 * `unaccounted` is REQUIRED whenever there are unaccounted days. That is the deliberate friction: a day nobody
 * recorded is not evidence of absence, so a person has to say what to do about it, and their name goes on the log
 * line next to the choice.
 *
 * A locked month is refused. An open day is never counted either way — it has no hours yet, and the fix for a
 * missing check-out lives in the field-force module, which already has a sweep and a regularisation flow for it.
 */
export async function accept(s: HrmsScope, employeeId: string, month: string, opts: { unaccounted?: string; note?: string }) {
  const d = await derive(s, employeeId, month);
  if (d.locked) throw invalid(`${month} is locked for this person because payroll has used it. Unlock the month in Payroll → Attendance before changing it.`);

  const choice = (opts.unaccounted ?? '') as UnaccountedChoice;
  if (d.unaccounted.length) {
    if (!CHOICES.has(choice)) {
      throw invalid(`${d.unaccounted.length} working ${d.unaccounted.length === 1 ? 'day has' : 'days have'} nothing recorded. Say how to treat them before accepting: loss of pay, present, paid leave, a weekly off, or leave them out.`);
    }
  }

  const derived: Derived = {
    month: d.month, days_in_month: d.days_in_month, figures: d.figures, unaccounted: d.unaccounted,
    open_days: d.open_days, regularised_days: d.regularised_days, lines: d.lines, warnings: d.warnings,
  };
  const figures = applyUnaccounted(derived, d.unaccounted.length ? choice : 'leave_out');

  // lop_days has a CHECK against days_in_month: a choice that would break it is a refusal with the arithmetic, not a
  // 500 from the database.
  if (figures.lop_days > figures.days_in_month) {
    throw invalid(`That would put ${figures.lop_days} loss-of-pay days in a ${figures.days_in_month}-day month. Check the unaccounted days first.`);
  }

  const cols = {
    days_in_month: figures.days_in_month,
    present_days: figures.present_days,
    paid_leave_days: figures.paid_leave_days,
    weekly_offs: figures.weekly_offs,
    holidays: figures.holidays,
    lop_days: figures.lop_days,
    overtime_hours: figures.overtime_hours,
    updated_at: nowIso(),
  };

  const existing = await currentRow(s, employeeId, month);
  if (existing) {
    const upd = await scoped(db().from(ATT).update(cols), s).eq('employee_id', employeeId).eq('month', month);
    if (upd.error) throw fail(upd.error);
  } else {
    const ins = await db().from(ATT).insert({ org_id: s.org_id, client_id: null, employee_id: employeeId, month, ...cols });
    if (ins.error && !isUniqueViolation(ins.error)) throw fail(ins.error);
    if (ins.error) {
      // Lost a race with another accept: the row exists now, so apply the update instead of failing.
      const upd = await scoped(db().from(ATT).update(cols), s).eq('employee_id', employeeId).eq('month', month);
      if (upd.error) throw fail(upd.error);
    }
  }

  const summary = acceptanceNote(derived, d.unaccounted.length ? choice : 'leave_out');
  await log(s, `Attendance accepted from field force — ${month}`,
    `${d.employee.name} (${d.employee.code}): ${summary}${opts.note?.trim() ? ` Note: ${opts.note.trim()}` : ''}`);

  return {
    employee: d.employee,
    month,
    figures,
    applied_to_unaccounted: d.unaccounted.length ? { choice, label: UNACCOUNTED_LABEL[choice], days: d.unaccounted } : null,
    open_days_not_counted: d.open_days,
    summary,
    warnings: d.warnings,
  };
}
