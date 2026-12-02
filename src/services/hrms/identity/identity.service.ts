import { db, fail, fetchAll, HrmsScope, isUniqueViolation, must, scoped } from '../scope';
import { invalid, notFound, refuse, type Row } from '../payroll/common';
import { logger } from '../../../lib/logger';
import { createEmployee } from '../employees.service';
import { historyRow } from '../model';

// HRMS ↔ FIELD FORCE: the identity link.
//
// WHY THIS IS THE KEYSTONE. HRMS keys everything on `hrms_employees.id`; the field-force module, the mobile apps and
// every login key on `users.id`. Until these are joined, four things are impossible:
//
//   1. deriving payroll attendance from the check-ins field reps already make — they would read as absent in HRMS
//      while being present in the field;
//   2. one leave balance per person instead of two;
//   3. any self-service screen at all ("my payslip" cannot be answered without knowing which employee the login IS);
//   4. paying an incentive earned in the field through the payroll that pays the person.
//
// WHAT WAS ALREADY THERE, AND WHY IT IS NOT ENOUGH. `users.employee_id` exists as TEXT — a human-typed employee code
// ("EMP-0001"). It is a label, not a link: nothing constrains it, two logins can carry the same code, a typo breaks
// it silently and a renamed code orphans it. It is the best MATCHING HINT we have and this module uses it as such,
// but the join is on `hrms_employees.user_id`.
//
// ─────────────────────────────────────────────────────────────────────────────
// NOTHING IS LINKED AUTOMATICALLY. This is the rule to keep.
//
// Matching people is a judgement call: shared family mobile numbers, a personal address on one side and a work
// address on the other, two genuine people with the same name, a code typed into the wrong row. A WRONG LINK SHOWS
// ONE PERSON ANOTHER PERSON'S SALARY, and later pays one person's wages against another's attendance. So this module
// SUGGESTS and a human confirms:
//
//   - a suggestion carries its evidence (which field matched) and a confidence;
//   - a value that matches MORE THAN ONE row on either side is never suggested as a match — it is reported as
//     ambiguous, for a person to look at;
//   - `confirmLink` re-checks everything at the moment of linking, so a stale screen cannot link someone who was
//     linked in between.
// ─────────────────────────────────────────────────────────────────────────────

const EMP = 'hrms_employees';
const USR = 'users';
const HIST = 'hrms_employee_history';

const nowIso = () => new Date().toISOString();
const lower = (v: unknown) => String(v ?? '').trim().toLowerCase();
/** Indian mobile numbers arrive as +91…, 0…, with spaces and dashes. Compare the last ten digits only. */
const digits10 = (v: unknown) => {
  const d = String(v ?? '').replace(/\D/g, '');
  return d.length >= 10 ? d.slice(-10) : '';
};
const code = (v: unknown) => String(v ?? '').trim().toUpperCase();

// ───────────────────────────── reads ─────────────────────────────
interface LoginRow {
  id: string; name: string; email: string; mobile: string; employee_code: string;
  role: string; is_active: boolean; client_id: string | null; joined_date: string | null;
}

const loginOf = (r: Row): LoginRow => ({
  id: String(r.id),
  name: String(r.name ?? ''),
  email: String(r.email ?? ''),
  mobile: String(r.mobile ?? ''),
  employee_code: String(r.employee_id ?? ''),     // the TEXT hint, not a link
  role: String(r.role ?? ''),
  is_active: r.is_active !== false,
  client_id: (r.client_id as string | null) ?? null,
  joined_date: r.joined_date ? String(r.joined_date).slice(0, 10) : null,
});

/** Every login in the caller's org that could belong to an employee. Deleted logins are not offered. */
async function logins(s: HrmsScope): Promise<LoginRow[]> {
  const rows = await fetchAll<Row>((from, to) => db().from(USR)
    .select('id,name,email,mobile,employee_id,role,is_active,client_id,joined_date,deleted_at')
    .eq('org_id', s.org_id).is('deleted_at', null)
    .order('name', { ascending: true }).range(from, to));
  return rows.map(loginOf);
}

async function employees(s: HrmsScope): Promise<Row[]> {
  return fetchAll<Row>((from, to) => scoped(db().from(EMP)
    .select('id,code,first_name,last_name,email,mobile,status,user_id,join_date,location_id,deleted_at'), s)
    .is('deleted_at', null).order('code', { ascending: true }).range(from, to));
}

const empName = (e: Row) => `${String(e.first_name ?? '')} ${String(e.last_name ?? '')}`.trim();

const employeeBrief = (e: Row) => ({
  id: String(e.id),
  code: String(e.code ?? ''),
  name: empName(e),
  email: String(e.email ?? ''),
  mobile: String(e.mobile ?? ''),
  status: String(e.status ?? ''),
  user_id: (e.user_id as string | null) ?? null,
});

// ───────────────────────────── matching ─────────────────────────────
export type MatchField = 'employee_code' | 'email' | 'mobile';
export type Confidence = 'high' | 'medium';

export interface Suggestion {
  employee: ReturnType<typeof employeeBrief>;
  login: LoginRow;
  matched_on: MatchField;
  confidence: Confidence;
  why: string;
}

export interface Ambiguity {
  field: MatchField;
  value: string;
  why: string;
  employees: ReturnType<typeof employeeBrief>[];
  logins: LoginRow[];
}

/**
 * Build a value → rows index, and keep only the values that appear EXACTLY ONCE on each side. A value on either side
 * that points at two rows is not a match, it is a question for a person — that is what `ambiguous` collects.
 *
 * The employee code is the strongest hint (somebody typed it deliberately, per person), an email next (unique per
 * login in practice), a mobile weakest: families and shops share numbers, so a mobile match is offered as MEDIUM and
 * never on its own authority.
 */
const RANK: Record<MatchField, { confidence: Confidence; why: string }> = {
  employee_code: { confidence: 'high', why: 'The login carries this employee code.' },
  email: { confidence: 'high', why: 'The email on the login and on the employee record are the same.' },
  mobile: { confidence: 'medium', why: 'The mobile numbers match. Numbers are sometimes shared, so check the name before linking.' },
};

function indexBy<T>(rows: T[], key: (r: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    if (!k) continue;
    const arr = m.get(k);
    if (arr) arr.push(r);
    else m.set(k, [r]);
  }
  return m;
}

export interface MatchReport {
  suggestions: Suggestion[];
  ambiguous: Ambiguity[];
  employees_without_login: ReturnType<typeof employeeBrief>[];
  logins_without_employee: LoginRow[];
  linked: { employee: ReturnType<typeof employeeBrief>; login: LoginRow | null }[];
  counts: {
    employees: number; logins: number; linked: number;
    employees_without_login: number; logins_without_employee: number;
    suggested: number; ambiguous: number;
  };
}

/**
 * What could be linked, what is already linked, and what nobody can decide automatically.
 *
 * Read this as a worklist, not an answer: `suggestions` still have to be confirmed one by one, and `ambiguous` is the
 * pile that needs a human eye. `logins_without_employee` is the one that matters on a tenant where HRMS is new — 194
 * people sign in and no employee record exists for any of them, so the useful action there is `createFromLogins`,
 * not matching.
 */
export async function matchReport(s: HrmsScope): Promise<MatchReport> {
  const [emps, lgs] = await Promise.all([employees(s), logins(s)]);

  const linkedEmps = emps.filter((e) => e.user_id);
  const freeEmps = emps.filter((e) => !e.user_id);
  const takenUserIds = new Set(linkedEmps.map((e) => String(e.user_id)));
  const freeLogins = lgs.filter((l) => !takenUserIds.has(l.id));
  const loginById = new Map(lgs.map((l) => [l.id, l]));

  const suggestions: Suggestion[] = [];
  const ambiguous: Ambiguity[] = [];
  const pairedEmp = new Set<string>();
  const pairedLogin = new Set<string>();

  const keyers: Record<MatchField, { emp: (e: Row) => string; log: (l: LoginRow) => string }> = {
    employee_code: { emp: (e) => code(e.code), log: (l) => code(l.employee_code) },
    email: { emp: (e) => lower(e.email), log: (l) => lower(l.email) },
    mobile: { emp: (e) => digits10(e.mobile), log: (l) => digits10(l.mobile) },
  };

  // Strongest field first, so a code match wins over a shared mobile.
  for (const field of ['employee_code', 'email', 'mobile'] as MatchField[]) {
    const k = keyers[field];
    const empIx = indexBy(freeEmps.filter((e) => !pairedEmp.has(String(e.id))), k.emp);
    const logIx = indexBy(freeLogins.filter((l) => !pairedLogin.has(l.id)), k.log);
    for (const [value, es] of empIx) {
      const ls = logIx.get(value);
      if (!ls?.length) continue;
      if (es.length > 1 || ls.length > 1) {
        // One value, several rows: offering either would be a coin toss with someone's salary.
        ambiguous.push({
          field, value,
          why: es.length > 1 && ls.length > 1
            ? 'This value appears on more than one employee record AND more than one login.'
            : es.length > 1
              ? 'This value appears on more than one employee record.'
              : 'This value appears on more than one login.',
          employees: es.map(employeeBrief),
          logins: ls,
        });
        continue;
      }
      const e = es[0]!;
      const l = ls[0]!;
      suggestions.push({ employee: employeeBrief(e), login: l, matched_on: field, ...RANK[field] });
      pairedEmp.add(String(e.id));
      pairedLogin.add(l.id);
    }
  }

  const suggestedEmpIds = new Set(suggestions.map((x) => x.employee.id));
  const suggestedLoginIds = new Set(suggestions.map((x) => x.login.id));

  return {
    suggestions,
    ambiguous,
    employees_without_login: freeEmps.filter((e) => !suggestedEmpIds.has(String(e.id))).map(employeeBrief),
    logins_without_employee: freeLogins.filter((l) => !suggestedLoginIds.has(l.id)),
    linked: linkedEmps.map((e) => ({ employee: employeeBrief(e), login: loginById.get(String(e.user_id)) ?? null })),
    counts: {
      employees: emps.length,
      logins: lgs.length,
      linked: linkedEmps.length,
      employees_without_login: freeEmps.length,
      logins_without_employee: freeLogins.length,
      suggested: suggestions.length,
      ambiguous: ambiguous.length,
    },
  };
}

// ───────────────────────────── linking ─────────────────────────────
async function logLink(s: HrmsScope, employeeId: string, from: string | null, to: string | null): Promise<void> {
  const res = await db().from(HIST).insert(historyRow(s, {
    employee_id: employeeId, field: 'App login', from_value: from, to_value: to,
  }, nowIso()));
  if (res.error) logger.warn(`[hrms-identity] could not write the employee history for ${employeeId}: ${res.error.message}`);
}

/**
 * Confirm a link. EVERYTHING is re-checked here, at the moment of linking, because a suggestion may have been on
 * screen for a while:
 *   - both rows still exist, in the caller's org;
 *   - the employee is not already linked to a different login;
 *   - the login is not already claimed by a different employee (the unique index also refuses this, and that
 *     refusal is turned into a sentence rather than a 500).
 */
export async function confirmLink(s: HrmsScope, employeeId: string, userId: string) {
  const emp = must(await scoped(db().from(EMP).select('*'), s).eq('id', employeeId).is('deleted_at', null).maybeSingle()) as Row | null;
  if (!emp) throw notFound('This person was not found.');
  const login = must(await db().from(USR).select('id,name,email,employee_id,is_active,deleted_at')
    .eq('org_id', s.org_id).eq('id', userId).is('deleted_at', null).maybeSingle()) as Row | null;
  if (!login) throw notFound('That login was not found.');

  if (emp.user_id && String(emp.user_id) !== userId) {
    throw invalid(`${empName(emp)} is already linked to another login. Unlink that first.`);
  }
  if (emp.user_id === userId) return { employee: employeeBrief(emp), login: loginOf(login), created: false };

  const claimed = must(await scoped(db().from(EMP).select('id,code,first_name,last_name'), s)
    .eq('user_id', userId).is('deleted_at', null).maybeSingle()) as Row | null;
  if (claimed) throw invalid(`That login is already linked to ${empName(claimed)} (${String(claimed.code ?? '')}).`);

  const upd = await scoped(db().from(EMP).update({ user_id: userId, updated_at: nowIso() }), s).eq('id', employeeId);
  if (upd.error) {
    // The unique index is the real guard; say what happened in words.
    if (isUniqueViolation(upd.error)) throw invalid('That login was linked to someone else a moment ago. Reload and try again.');
    throw fail(upd.error);
  }
  await logLink(s, employeeId, null, `${String(login.name ?? '')} <${String(login.email ?? '')}>`);
  const fresh = must(await scoped(db().from(EMP).select('*'), s).eq('id', employeeId).maybeSingle()) as Row;
  return { employee: employeeBrief(fresh), login: loginOf(login), created: true };
}

/**
 * Break a link. The employment record stays, the login stays; only the join goes — which is what you want when a
 * link turns out to be wrong, or when a person hands their phone and their login to someone else.
 */
export async function unlink(s: HrmsScope, employeeId: string, reason: string) {
  const emp = must(await scoped(db().from(EMP).select('*'), s).eq('id', employeeId).is('deleted_at', null).maybeSingle()) as Row | null;
  if (!emp) throw notFound('This person was not found.');
  if (!emp.user_id) throw invalid('This person has no login linked.');
  const note = reason.trim();
  if (!note) throw invalid('Say why the login is being unlinked.');

  const upd = await scoped(db().from(EMP).update({ user_id: null, updated_at: nowIso() }), s).eq('id', employeeId);
  if (upd.error) throw fail(upd.error);
  await logLink(s, employeeId, String(emp.user_id), `Unlinked — ${note}`);
  const fresh = must(await scoped(db().from(EMP).select('*'), s).eq('id', employeeId).maybeSingle()) as Row;
  return employeeBrief(fresh);
}

/** Which employee a signed-in login IS. The one question the whole self-service surface rests on. */
export async function employeeForUser(orgId: string, userId: string): Promise<Row | null> {
  return must(await db().from(EMP).select('*')
    .eq('org_id', orgId).eq('user_id', userId).is('deleted_at', null).maybeSingle()) as Row | null;
}

// ───────────────────────────── the population path ─────────────────────────────
export interface CreateDefaults {
  entity_id: string;
  location_id: string;
  department_id: string;
  designation_id: string;
  employment_type?: string;
  status?: string;
  join_date?: string;
}

export interface CreatedFromLogin {
  user_id: string;
  login_name: string;
  employee_id?: string;
  code?: string;
  skipped?: string;
}

/**
 * Create employee records FROM existing logins, already linked.
 *
 * This is the path that actually matters when HRMS is switched on for a tenant that has been running the field-force
 * module for a while: there are 194 people signing in every day and no employee record for any of them. Matching two
 * lists is useless when one list is empty — the work is to bring the people across.
 *
 * What it takes from the login: the name (split on the last space, because "lastName" is optional for single-name
 * people), the email, the mobile, the employee code when the login carries one, and the joining date when it has one.
 * What it CANNOT take from the login, and so must be given: the legal entity, the site, the department and the
 * designation. Those are an org structure, not a user profile, and inventing them would put invented reporting lines
 * into payroll. A caller that omits them is refused.
 *
 * What it will NOT do: overwrite. A login already linked to an employee is skipped and reported, never duplicated —
 * so running this twice over the same list is safe, and running it over a longer list only adds the new people.
 *
 * Nothing about pay is set here. A new record has no structure and no CTC, so it cannot be paid until someone
 * deliberately gives it one; that is the point.
 */
export async function createFromLogins(s: HrmsScope, userIds: string[], d: CreateDefaults) {
  if (!userIds.length) throw invalid('Pick at least one login.');
  if (userIds.length > 500) throw invalid('Bring across at most 500 logins at a time.');
  for (const [k, v] of Object.entries({ entity_id: d.entity_id, location_id: d.location_id, department_id: d.department_id, designation_id: d.designation_id })) {
    if (!v) throw invalid(`Choose a ${k.replace('_id', '').replace('_', ' ')} for the new records.`);
  }

  // Check the four defaults ONCE, here. createEmployee would catch a bad reference per row, but a wrong site applied
  // to 194 people would come back as the same sentence 194 times with nothing created — a refusal is clearer than a
  // report, and it costs one query.
  const refs: [string, string, string][] = [
    ['hrms_entities', d.entity_id, 'That legal entity was not found.'],
    ['hrms_locations', d.location_id, 'That site was not found.'],
    ['hrms_departments', d.department_id, 'That department was not found.'],
    ['hrms_designations', d.designation_id, 'That designation was not found.'],
  ];
  for (const [table, id, message] of refs) {
    const hit = must(await scoped(db().from(table).select('id'), s).eq('id', id).maybeSingle()) as Row | null;
    if (!hit) throw notFound(message);
  }

  const wanted = [...new Set(userIds)];
  const rows = must(await db().from(USR)
    .select('id,name,email,mobile,employee_id,is_active,joined_date,deleted_at')
    .eq('org_id', s.org_id).in('id', wanted).is('deleted_at', null)) as Row[] | null;
  const found = new Map((rows ?? []).map((r) => [String(r.id), loginOf(r)]));

  // Who is already linked: skipped, not duplicated.
  const already = must(await scoped(db().from(EMP).select('id,code,user_id'), s)
    .in('user_id', wanted).is('deleted_at', null)) as Row[] | null;
  const claimed = new Map((already ?? []).map((r) => [String(r.user_id), r]));

  const results: CreatedFromLogin[] = [];
  for (const userId of wanted) {
    const login = found.get(userId);
    if (!login) { results.push({ user_id: userId, login_name: '', skipped: 'That login was not found.' }); continue; }
    const taken = claimed.get(userId);
    if (taken) {
      results.push({ user_id: userId, login_name: login.name, employee_id: String(taken.id), code: String(taken.code ?? ''), skipped: 'Already linked to an employee record.' });
      continue;
    }
    if (!login.name.trim()) { results.push({ user_id: userId, login_name: '', skipped: 'That login has no name.' }); continue; }

    const parts = login.name.trim().split(/\s+/);
    const firstName = parts.length > 1 ? parts.slice(0, -1).join(' ') : parts[0]!;
    const lastName = parts.length > 1 ? parts[parts.length - 1]! : '';

    try {
      const { employee } = await createEmployee(s, {
        ...(code(login.employee_code) ? { code: code(login.employee_code) } : {}),
        first_name: firstName,
        last_name: lastName,
        email: login.email || `${userId}@no-email.invalid`,
        mobile: digits10(login.mobile) || null,
        entity_id: d.entity_id,
        location_id: d.location_id,
        department_id: d.department_id,
        designation_id: d.designation_id,
        employment_type: d.employment_type ?? 'permanent',
        status: d.status ?? 'active',
        join_date: login.joined_date ?? d.join_date ?? new Date().toISOString().slice(0, 10),
      });
      // The link goes through confirmLink, NOT through the insert: `user_id` is deliberately not a writable employee
      // column (see model.PLAIN_COLUMNS), so there is exactly one door to it, with its re-checks and its history row.
      // A create that then fails to link leaves a real, usable employee record and says so, rather than a silent
      // half-state — the caller can link it by hand from the report.
      const newId = String(employee.id);
      const newCode = String(employee.code ?? '');
      try {
        await confirmLink(s, newId, userId);
        results.push({ user_id: userId, login_name: login.name, employee_id: newId, code: newCode });
      } catch (linkErr) {
        const why = linkErr instanceof Error ? linkErr.message : 'could not be linked';
        results.push({
          user_id: userId, login_name: login.name, employee_id: newId, code: newCode,
          skipped: `Record created, but not linked to the login: ${why}`,
        });
      }
    } catch (e) {
      // One bad row must not stop the rest: report it and carry on, exactly as the product import does.
      const msg = e instanceof Error ? e.message : 'Could not create this record.';
      results.push({ user_id: userId, login_name: login.name, skipped: msg });
    }
  }

  const created = results.filter((r) => !r.skipped).length;
  return {
    created,
    skipped: results.length - created,
    results,
  };
}

/** Guard for the self-service surface: a signed-in user may only ever be answered about their OWN record. */
export async function requireOwnEmployee(orgId: string, userId: string | null): Promise<Row> {
  if (!userId) throw refuse(401, 'Sign in to see your own records.', 'UNAUTHORIZED');
  const emp = await employeeForUser(orgId, userId);
  if (!emp) throw refuse(404, 'Your login is not linked to an employee record yet. Ask HR to link it.', 'NOT_LINKED');
  return emp;
}
