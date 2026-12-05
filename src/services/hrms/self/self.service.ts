import { db, fail, fetchAll, must, type HrmsScope } from '../scope';
import { invalid, notFound, type Row } from '../payroll/common';
import { maskAccountNumber, maskPan } from '../../../lib/hrmsCrypto';
import { readBank, readPan } from '../model';
import { requireOwnEmployee } from '../identity/identity.service';
import { MONTH_RE } from '../bridge/attendanceBridge.service';

// HRMS SELF-SERVICE: what a person may see about THEMSELVES.
//
// This is the surface the iOS and Android apps consume, and it is the first part of HRMS that an ordinary signed-in
// person reaches. Every other HRMS route is master-admin only (middleware/hrmsAccess), for good reason — the module
// holds PANs, bank accounts and salaries for a whole company. This one is the exception, so its rules are tighter,
// not looser.
//
// ─────────────────────────────────────────────────────────────────────────────
// FOUR RULES. Read them before adding an endpoint here.
//
// 1. THE PERSON IS RESOLVED FROM THE TOKEN, NEVER FROM A PARAMETER. There is no `employee_id` in any path or body in
//    this module. The signed-in user is mapped to their employment record through the identity link, and every query
//    is filtered on that record's id. An endpoint here that took an id would be a way to read a colleague's payslip.
//
// 2. NO PLAINTEXT IDENTITY DOCUMENTS, EVEN THEIR OWN. A person's PAN and bank account come back MASKED. They already
//    know their own numbers, so returning them in full buys nothing and adds a place for them to leak — a screenshot
//    in a support chat, a logged response body, a shared phone. The admin reveal path exists, behind the access log,
//    and that is the only way a full value leaves this system.
//
// 3. ONLY A PAYSLIP THAT IS FINAL. Payslips from a `draft` or `computed` run are still subject to recomputation
//    (hrms_store_computed_run replaces them wholesale while a run is in those states). Showing one would have people
//    arguing about a number the company has not decided yet, and would make a correction look like a cut. Only
//    `frozen` and `paid` runs are visible.
//
// 4. A PERSON WHO IS NOT LINKED GETS A CLEAR ANSWER, not an empty screen. "Your login is not linked to an employee
//    record yet. Ask HR to link it." is a sentence somebody can act on; a blank page with zeroes is not.
// ─────────────────────────────────────────────────────────────────────────────

const EMP = 'hrms_employees';
const ATT = 'hrms_attendance';
const SLIP = 'hrms_payslips';
const RUNS = 'hrms_pay_runs';
const FFM = 'attendance';

/** The run states whose payslips are final enough to show a person. See rule 3. */
const VISIBLE_RUN_STATES = ['frozen', 'paid'] as const;

const dateOnly = (v: unknown) => (v ? String(v).slice(0, 10) : '');
const istToday = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
const istMonth = () => istToday().slice(0, 7);
const monthEnd = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return `${month}-${String(new Date(Date.UTC(y!, m!, 0)).getUTCDate()).padStart(2, '0')}`;
};

/** Me, as my own record. The one lookup every endpoint here starts from. */
export const me = (s: HrmsScope) => requireOwnEmployee(s.org_id, s.user_id);

// ───────────────────────────── my profile ─────────────────────────────
/**
 * My employment record. Identity documents are MASKED (rule 2) and the salary structure is NOT here: a person's own
 * CTC belongs on their payslip, where it comes with the month it applied to, rather than as a number floating on a
 * profile screen.
 */
export async function profile(s: HrmsScope) {
  const e = await me(s);
  const pan = readPan(e);
  const bank = readBank(e);

  const [loc, dep, dsg, ent, mgr] = await Promise.all([
    lookup(s, 'hrms_locations', e.location_id),
    lookup(s, 'hrms_departments', e.department_id),
    lookup(s, 'hrms_designations', e.designation_id),
    lookup(s, 'hrms_entities', e.entity_id),
    e.reporting_to_id ? lookup(s, EMP, e.reporting_to_id, 'id,first_name,last_name,code') : null,
  ]);

  return {
    id: String(e.id),
    code: String(e.code ?? ''),
    name: `${String(e.first_name ?? '')} ${String(e.last_name ?? '')}`.trim(),
    email: String(e.email ?? ''),
    mobile: String(e.mobile ?? ''),
    status: String(e.status ?? ''),
    employment_type: String(e.employment_type ?? ''),
    join_date: dateOnly(e.join_date),
    confirmation_date: e.confirmation_date ? dateOnly(e.confirmation_date) : null,
    last_working_date: e.last_working_date ? dateOnly(e.last_working_date) : null,
    entity: ent ? String(ent.name ?? '') : null,
    location: loc ? String(loc.name ?? '') : null,
    department: dep ? String(dep.name ?? '') : null,
    designation: dsg ? String(dsg.name ?? '') : null,
    reporting_to: mgr ? { name: `${String(mgr.first_name ?? '')} ${String(mgr.last_name ?? '')}`.trim(), code: String(mgr.code ?? '') } : null,

    // Masked, deliberately — see rule 2 at the top of this file.
    pan_masked: pan ? maskPan(pan) : null,
    pan_on_file: !!e.pan_enc,
    bank_account_masked: bank?.accountNumber ? maskAccountNumber(bank.accountNumber) : null,
    bank_name: bank?.bankName || null,
    bank_ifsc: bank?.ifsc || null,
    bank_on_file: !!e.bank_enc,
    aadhaar_shown: e.aadhaar_last4 ? `XXXX XXXX ${String(e.aadhaar_last4)}` : null,
    uan: e.uan ? String(e.uan) : null,          // the core table holds the UAN in clear; it is not a secret like a PAN
    pf_member: e.pf_member === true,

    masked_notice: 'Your PAN and bank account are shown masked here. Ask HR if you need to check the full value on file.',
  };
}

async function lookup(s: HrmsScope, table: string, id: unknown, select = 'id,name'): Promise<Row | null> {
  if (!id) return null;
  return must(await db().from(table).select(select).eq('org_id', s.org_id).eq('id', String(id)).maybeSingle()) as Row | null;
}

// ───────────────────────────── my attendance ─────────────────────────────
/**
 * My month. Two things side by side, and the difference between them matters to the person reading it:
 *
 *   `payroll`  — the monthly figures HR has accepted. This is what I will be PAID on, or null when nobody has
 *                accepted a month yet (which is normal mid-month).
 *   `days`     — my own check-ins from the field-force module, day by day, as they stand right now.
 *
 * Showing only the first would leave somebody unable to see why their figure is what it is; showing only the second
 * would let them believe a day they punched is already counted. The point of the pair is that a person can see the
 * gap themselves and raise it before payday rather than after.
 */
export async function attendance(s: HrmsScope, month?: string) {
  const e = await me(s);
  const m = month ?? istMonth();
  if (!MONTH_RE.test(m)) throw invalid('Use a month like 2026-11.');

  const [acceptedRow, days] = await Promise.all([
    must(await db().from(ATT).select('*').eq('org_id', s.org_id).eq('employee_id', String(e.id)).eq('month', m).maybeSingle()) as Row | null,
    e.user_id
      ? fetchAll<Row>((from, to) => db().from(FFM)
        .select('date,status,checkin_at,checkout_at,working_minutes,is_regularised')
        .eq('org_id', s.org_id).eq('user_id', String(e.user_id))
        .gte('date', `${m}-01`).lte('date', monthEnd(m))
        .order('date', { ascending: true }).range(from, to))
      : Promise.resolve([] as Row[]),
  ]);

  return {
    month: m,
    payroll: acceptedRow
      ? {
        days_in_month: Number(acceptedRow.days_in_month),
        present_days: Number(acceptedRow.present_days),
        paid_leave_days: Number(acceptedRow.paid_leave_days),
        weekly_offs: Number(acceptedRow.weekly_offs),
        holidays: Number(acceptedRow.holidays),
        lop_days: Number(acceptedRow.lop_days),
        overtime_hours: Number(acceptedRow.overtime_hours),
        locked: acceptedRow.locked === true,
      }
      : null,
    payroll_note: acceptedRow
      ? (acceptedRow.locked === true
        ? 'These are the figures payroll has used for this month.'
        : 'These are the figures HR has accepted so far. They can still change before payroll runs.')
      : 'Nobody has accepted a payroll figure for this month yet. Your check-ins below are what it will be worked out from.',
    days: days.map((d) => ({
      date: dateOnly(d.date),
      status: String(d.status),
      checkin_at: (d.checkin_at as string | null) ?? null,
      checkout_at: (d.checkout_at as string | null) ?? null,
      working_minutes: d.working_minutes == null ? null : Number(d.working_minutes),
      regularised: d.is_regularised === true,
    })),
    source: { module: 'field-force attendance', read_only: true },
    today: istToday(),
  };
}

// ───────────────────────────── my payslips ─────────────────────────────
/** The ids of the runs whose payslips are final enough to show. Empty means nothing to show, not "show everything". */
async function visibleRunIds(s: HrmsScope): Promise<string[]> {
  const runs = (must(await db().from(RUNS).select('id,status').eq('org_id', s.org_id)
    .in('status', VISIBLE_RUN_STATES as unknown as string[])) as Row[] | null) ?? [];
  return runs.map((r) => String(r.id));
}

/** My payslips, newest month first. A run still being worked on is not here — see rule 3. */
export async function payslips(s: HrmsScope) {
  const e = await me(s);
  const runIds = await visibleRunIds(s);
  if (!runIds.length) return { payslips: [], note: 'No payslip has been finalised for you yet.' };

  const rows = await fetchAll<Row>((from, to) => db().from(SLIP)
    .select('id,month,run_id,gross,total_deductions,net,paid_days,lop_days,overtime_hours,days_in_month')
    .eq('org_id', s.org_id).eq('employee_id', String(e.id)).in('run_id', runIds)
    .order('month', { ascending: false }).range(from, to));

  return {
    payslips: rows.map((r) => ({
      id: String(r.id),
      month: String(r.month),
      gross: Number(r.gross),
      total_deductions: Number(r.total_deductions),
      net: Number(r.net),
      paid_days: Number(r.paid_days),
      lop_days: Number(r.lop_days),
      days_in_month: Number(r.days_in_month),
      overtime_hours: Number(r.overtime_hours),
    })),
    note: rows.length ? null : 'No payslip has been finalised for you yet.',
  };
}

/**
 * One payslip in full, with its lines.
 *
 * The id is checked against MY payslips and against the visible runs — both, not either. An id belonging to a
 * colleague, or to a run still being computed, is a 404 with the same sentence, so neither existence nor state leaks.
 *
 * `employer` (the company's own PF/ESI cost) is deliberately included: it is the person's own CTC story and it is on
 * the payslip format they are shown anyway.
 */
export async function payslip(s: HrmsScope, id: string) {
  const e = await me(s);
  const runIds = await visibleRunIds(s);
  const row = runIds.length
    ? must(await db().from(SLIP).select('*')
      .eq('org_id', s.org_id).eq('employee_id', String(e.id)).eq('id', id)
      .in('run_id', runIds).maybeSingle()) as Row | null
    : null;
  if (!row) throw notFound('That payslip was not found.');

  const run = must(await db().from(RUNS).select('id,status,month,type').eq('org_id', s.org_id).eq('id', String(row.run_id)).maybeSingle()) as Row | null;
  return {
    id: String(row.id),
    month: String(row.month),
    run: run ? { status: String(run.status), type: String(run.type ?? 'regular') } : null,
    days_in_month: Number(row.days_in_month),
    paid_days: Number(row.paid_days),
    lop_days: Number(row.lop_days),
    overtime_hours: Number(row.overtime_hours),
    earnings: Array.isArray(row.earnings) ? row.earnings : [],
    deductions: Array.isArray(row.deductions) ? row.deductions : [],
    employer: Array.isArray(row.employer) ? row.employer : [],
    reimbursements: Array.isArray(row.reimbursements) ? row.reimbursements : [],
    gross: Number(row.gross),
    total_deductions: Number(row.total_deductions),
    net: Number(row.net),
    employer_cost: Number(row.employer_cost),
    employee: { code: String(e.code ?? ''), name: `${String(e.first_name ?? '')} ${String(e.last_name ?? '')}`.trim() },
  };
}

// ───────────────────────────── my leave ─────────────────────────────
/**
 * My leave balances, against the org's leave types.
 *
 * Leave still lives in BOTH modules until it is unified on HRMS, and this returns the HRMS side. Rather than quietly
 * showing a possibly-empty HRMS balance as if it were the whole truth, the response says which module it came from —
 * somebody looking at a zero needs to know whether that means "no leave" or "not migrated yet".
 */
export async function leave(s: HrmsScope) {
  const e = await me(s);
  const year = Number(istToday().slice(0, 4));
  const [types, balances] = await Promise.all([
    must(await db().from('hrms_leave_types').select('*').eq('org_id', s.org_id)) as Row[] | null,
    must(await db().from('hrms_leave_balances').select('*')
      .eq('org_id', s.org_id).eq('employee_id', String(e.id)).eq('year', year)) as Row[] | null,
  ]);

  const byType = new Map((balances ?? []).map((b) => [String(b.leave_type_id), b]));
  return {
    year,
    balances: (types ?? []).map((t) => {
      const b = byType.get(String(t.id));
      return {
        leave_type_id: String(t.id),
        code: String(t.code ?? ''),
        name: String(t.name ?? ''),
        paid: t.paid !== false,
        opening: b ? Number(b.opening ?? 0) : 0,
        accrued: b ? Number(b.accrued ?? 0) : 0,
        used: b ? Number(b.used ?? 0) : 0,
        balance: b ? Number(b.balance ?? 0) : 0,
        on_file: !!b,
      };
    }),
    source: 'hrms',
    note: (balances ?? []).length
      ? null
      : 'No HRMS leave balance has been set up for you yet. If you apply for leave through the field app, your balance there is the one in use.',
  };
}

// ───────────────────────────── everything at once ─────────────────────────────
/**
 * One call for an app's home screen. An app on a phone at a gate should not have to make five round trips, and a
 * person who is not linked yet should get the one sentence that tells them what to do — which is why the link check
 * happens once, here, before anything else is read.
 */
export async function bootstrap(s: HrmsScope, month?: string) {
  const e = await me(s);
  const [prof, att, slips, lv] = await Promise.all([
    profile(s),
    attendance(s, month),
    payslips(s),
    leave(s).catch(() => null),      // leave is the least load-bearing of the four; a missing table must not blank the screen
  ]);
  return {
    linked: true,
    employee_id: String(e.id),
    profile: prof,
    attendance: att,
    payslips: slips.payslips.slice(0, 12),
    leave: lv,
    server_time: new Date().toISOString(),
  };
}
