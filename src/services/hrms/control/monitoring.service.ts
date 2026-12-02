import { AppError } from '../../../utils';
import { db, fail, fetchAll, HrmsScope, must, scopeCols, scoped } from '../scope';
import { istNow } from '../kiosk/engine';
import {
  ConsentCoverage, ConsentRecord, consentCoverage, canTurnOn, Coverage, monitoringCounts, MonitoringRow,
  MonitoringStatus, noticeText, Person, policyWindow, RetentionFlag, retentionFlags, RetentionRule, retentionText,
  STATUS_LABEL, validateTurnOn,
} from './monitoringEngine';

/**
 * HRMS phase 23: THE MONITORING LEDGER — the database half.
 *
 * WHY THIS IS ON THE SERVER. The register of what the company does to watch how work is done is the record an
 * employee is entitled to read and a regulator may ask for. In the browser prototype it lived in localStorage: the
 * answer to "what do you collect about me, and why" was whatever the last laptop to open the page had, and could be
 * changed with no trace. Here it is rows with a decision trail.
 *
 * THE RULES THIS FILE KEEPS, beyond what the schema already refuses:
 *
 *   * STATUS MOVES ONLY THROUGH A NAMED ACT. There is no "set status" call. A practice is switched on, switched off,
 *     blocked, unblocked or taken up for consideration — each with its own refusals and its own log line. An edit
 *     (name, coverage, who can see it) cannot change the status as a side effect, so a rename can never switch
 *     surveillance on.
 *   * A PRACTICE IS NEVER CREATED ALREADY ON. Switching on is its own act, so the trail always holds the line that
 *     says when watching started and on whose authority.
 *   * A BLOCKED PRACTICE CANNOT BE SWITCHED ON, here and in the schema's trigger. Unblocking needs a reason.
 *   * SWITCHING ON NEEDS A PURPOSE IN A FULL SENTENCE, A RETENTION PERIOD AND A NAMED REVIEWER (the engine's
 *     validateTurnOn, the same three sentences the browser showed).
 *   * DELETING A PRACTICE THAT IS ON IS REFUSED. Switch it off first — otherwise the register stops mentioning
 *     something that is still running. The log outlives the row either way.
 *
 * CONSENT IS READ, NEVER COPIED. Whether somebody agreed comes from hrms_consents (the privacy module), so a
 * withdrawal recorded on the Privacy page is a withdrawal here the same minute. This file stores no consent of its own.
 *
 * NOTHING HERE RANKS OR SCORES A PERSON, and the notice it generates says so.
 */

const T = 'hrms_monitoring_practices';
const LOG = 'hrms_monitoring_log';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>;

const iso = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
const nul = (v: unknown): string | null => {
  const t = typeof v === 'string' ? v.trim() : v;
  return t === '' || t === null || t === undefined ? null : String(t);
};

/** The repo's one IST clock lives in the kiosk engine; a second copy of the same arithmetic would be free to drift. */
export const istToday = (): string => istNow().date;

// ── mapping ──────────────────────────────────────────────────────────────────
export const practiceOut = (r: Row): Row => ({
  id: r.id,
  practice_key: str(r.practice_key),
  name: str(r.name),
  collects: str(r.collects),
  coverage: r.coverage ?? { kind: 'all_staff', label: 'Everyone' },
  purpose: str(r.purpose),
  visible_to: Array.isArray(r.visible_to) ? r.visible_to : [],
  status: str(r.status),
  status_label: STATUS_LABEL[str(r.status) as MonitoringStatus] ?? str(r.status),
  legal_basis: str(r.legal_basis),
  consent_purpose: iso(r.consent_purpose),
  retention_days: Number(r.retention_days ?? 0),
  retention_text: retentionText(Number(r.retention_days ?? 0)),
  retention_reason: iso(r.retention_reason),
  retention_rule_id: iso(r.retention_rule_id),
  reviewer: iso(r.reviewer),
  reviewed_on: iso(r.reviewed_on),
  blocked_reason: iso(r.blocked_reason),
  turned_on_by: iso(r.turned_on_by),
  turned_on_at: iso(r.turned_on_at),
  turned_off_by: iso(r.turned_off_by),
  turned_off_at: iso(r.turned_off_at),
  created_at: iso(r.created_at),
  updated_at: iso(r.updated_at),
});

export const logOut = (r: Row): Row => ({
  id: r.id,
  practice_id: iso(r.practice_id),
  practice_key: str(r.practice_key),
  practice_name: str(r.practice_name),
  at: iso(r.at),
  by: str(r.by_name),
  action: str(r.action),
  from_status: iso(r.from_status),
  to_status: iso(r.to_status),
  purpose: iso(r.purpose),
  retention_days: r.retention_days === null || r.retention_days === undefined ? null : Number(r.retention_days),
  reviewer: iso(r.reviewer),
  detail: iso(r.detail),
});

/** A database row as the pure rules want it. */
const toEngineRow = (r: Row): MonitoringRow => ({
  id: String(r.id),
  key: str(r.practice_key),
  name: str(r.name),
  collects: str(r.collects),
  coverage: (r.coverage ?? { kind: 'all_staff', label: 'Everyone' }) as Coverage,
  purpose: str(r.purpose),
  legalBasis: (str(r.legal_basis) || 'employment') as MonitoringRow['legalBasis'],
  consentPurpose: iso(r.consent_purpose),
  visibleTo: Array.isArray(r.visible_to) ? r.visible_to.map(String) : [],
  retentionDays: Number(r.retention_days ?? 0),
  retentionRuleId: iso(r.retention_rule_id),
  retentionReason: iso(r.retention_reason),
  status: (str(r.status) || 'off') as MonitoringStatus,
  reviewer: iso(r.reviewer),
  reviewedOn: iso(r.reviewed_on),
  blockedReason: iso(r.blocked_reason),
});

// ── reads ────────────────────────────────────────────────────────────────────
async function practiceRow(s: HrmsScope, id: string): Promise<Row> {
  const rows = must(await scoped(db().from(T).select('*'), s).eq('id', id).limit(1)) as Row[] | null;
  const row = (rows ?? [])[0];
  if (!row) throw new AppError(404, 'That monitoring practice was not found.', 'NOT_FOUND');
  return row;
}

async function allPractices(s: HrmsScope): Promise<Row[]> {
  return fetchAll<Row>((from, to) => scoped(db().from(T).select('*'), s)
    .order('name', { ascending: true }).order('id', { ascending: true }).range(from, to));
}

/** Live staff, with only the three facts the coverage rules need. No pay, no identifiers. */
async function people(s: HrmsScope): Promise<Person[]> {
  const rows = await fetchAll<Row>((from, to) => scoped(
    db().from('hrms_employees').select('id, first_name, last_name, status, designation_id, location_id'), s,
  ).is('deleted_at', null).order('id', { ascending: true }).range(from, to));
  return rows.map((r) => ({
    id: String(r.id),
    name: `${str(r.first_name)} ${str(r.last_name)}`.trim(),
    status: str(r.status),
    designationId: iso(r.designation_id),
    locationId: iso(r.location_id),
  }));
}

/** Only the consent records the register actually relies on — the purposes named by its consent-basis practices. */
async function consentsFor(s: HrmsScope, purposes: string[]): Promise<ConsentRecord[]> {
  const want = Array.from(new Set(purposes.filter(Boolean)));
  if (!want.length) return [];
  const rows = await fetchAll<Row>((from, to) => scoped(
    db().from('hrms_consents').select('employee_id, purpose, withdrawn_at'), s,
  ).in('purpose', want).order('id', { ascending: true }).range(from, to));
  return rows.map((r) => ({ employeeId: String(r.employee_id), purpose: str(r.purpose), withdrawnAt: iso(r.withdrawn_at) }));
}

async function retentionRules(s: HrmsScope): Promise<RetentionRule[]> {
  const rows = await fetchAll<Row>((from, to) => scoped(
    db().from('hrms_retention_rules').select('id, dataset, keep_years'), s,
  ).order('id', { ascending: true }).range(from, to));
  return rows.map((r) => ({ id: String(r.id), dataset: str(r.dataset), keepYears: Number(r.keep_years ?? 0) }));
}

// ── the log ──────────────────────────────────────────────────────────────────
interface LogInput {
  action: string;
  from?: string | null;
  to?: string | null;
  purpose?: string | null;
  retentionDays?: number | null;
  reviewer?: string | null;
  detail?: string | null;
}

/**
 * The decision trail. A failed log write FAILS THE CALL: a practice switched on with nothing recording who did it
 * would be the exact state this register exists to prevent, so the write is not best-effort.
 */
async function writeLog(s: HrmsScope, row: Row, i: LogInput): Promise<void> {
  const { error } = await db().from(LOG).insert({
    ...scopeCols(s),
    practice_id: row.id ?? null,
    practice_key: str(row.practice_key),
    practice_name: str(row.name),
    // `at` is DELIBERATELY NOT SET: the column defaults to now() on the database, so the trail is stamped by the
    // server's clock rather than by whichever API process happened to serve the request — and two acts a moment
    // apart stay in the order they happened, which `at DESC` then reads back faithfully. Every other HRMS activity
    // log (kiosk, bridge, verify, …) omits it for the same reason; passing one here made two rows written in the
    // same millisecond tie, so the trail could read back in the wrong order.
    by_name: s.actor,
    action: i.action,
    from_status: i.from ?? null,
    to_status: i.to ?? null,
    purpose: i.purpose ?? null,
    retention_days: i.retentionDays ?? null,
    reviewer: i.reviewer ?? null,
    detail: i.detail ?? null,
  });
  if (error) throw fail(error);
}

// ── the ledger ───────────────────────────────────────────────────────────────
export interface LedgerPractice {
  practice: Row;
  covered: number;
  consent: ConsentCoverage;
  window: { days: number; source: string };
  over_window: boolean;
}

export interface Ledger {
  today: string;
  counts: Record<MonitoringStatus, number>;
  practices: LedgerPractice[];
  retention_flags: Row[];
  /** Covered staff with no live consent, for the practices whose basis IS consent. Named, because somebody has to ask them. */
  consent_gaps: Row[];
  notice: string;
}

export async function ledger(s: HrmsScope): Promise<Ledger> {
  const rows = await allPractices(s);
  const engineRows = rows.map(toEngineRow);
  const [staff, rules] = await Promise.all([people(s), retentionRules(s)]);
  const consents = await consentsFor(s, engineRows.filter((r) => r.legalBasis === 'consent').map((r) => String(r.consentPurpose ?? '')));

  const practices: LedgerPractice[] = [];
  const gaps: Row[] = [];
  for (let i = 0; i < rows.length; i++) {
    const er = engineRows[i];
    const cov = consentCoverage(staff, consents, er);
    const win = policyWindow(rules, er);
    practices.push({
      practice: practiceOut(rows[i]),
      covered: cov.covered,
      consent: cov,
      window: win,
      over_window: er.retentionDays > win.days,
    });
    if (cov.applicable) {
      for (const m of cov.missing) {
        gaps.push({
          practice_id: er.id,
          practice_name: er.name,
          employee_id: m.employee.id,
          employee_name: m.employee.name,
          reason: m.reason,
          since: m.since ?? null,
        });
      }
    }
  }

  const flags: RetentionFlag[] = retentionFlags(rules, engineRows);
  return {
    today: istToday(),
    counts: monitoringCounts(engineRows),
    practices,
    retention_flags: flags.map((f) => ({
      practice_id: f.row.id,
      practice_name: f.row.name,
      retention_days: f.row.retentionDays,
      window_days: f.windowDays,
      source: f.source,
      over_by: f.overBy,
      action: f.action,
    })),
    consent_gaps: gaps,
    notice: noticeText(engineRows, istToday()),
  };
}

/** Just the employee-facing notice, generated from the register as it stands. Never stored. */
export async function notice(s: HrmsScope): Promise<{ today: string; text: string }> {
  const rows = await allPractices(s);
  const today = istToday();
  return { today, text: noticeText(rows.map(toEngineRow), today) };
}

export async function listPractices(s: HrmsScope): Promise<Row[]> {
  return (await allPractices(s)).map(practiceOut);
}

export async function getPractice(s: HrmsScope, id: string): Promise<Row> {
  return practiceOut(await practiceRow(s, id));
}

export async function listLog(s: HrmsScope, limit = 200): Promise<Row[]> {
  const rows = must(await scoped(db().from(LOG).select('*'), s)
    .order('at', { ascending: false })
    .limit(Math.min(500, Math.max(1, limit)))) as Row[] | null;
  return (rows ?? []).map(logOut);
}

// ── writes ───────────────────────────────────────────────────────────────────
export interface CreateInput {
  practice_key: string;
  name: string;
  collects: string;
  coverage: Coverage;
  status?: MonitoringStatus;
  legal_basis?: 'consent' | 'employment';
  consent_purpose?: string | null;
  visible_to?: string[];
  purpose?: string | null;
  retention_days?: number | null;
  retention_rule_id?: string | null;
  blocked_reason?: string | null;
}

/**
 * Add a practice to the register. It may start off, considering or blocked — NEVER on: switching on is its own act,
 * so the trail always carries the line that says when watching started.
 */
export async function createPractice(s: HrmsScope, i: CreateInput): Promise<Row> {
  const status = (i.status ?? 'off') as MonitoringStatus;
  if (status === 'on') {
    throw new AppError(400, 'A practice cannot be added already switched on. Add it, then switch it on with a purpose, a retention period and a reviewer.', 'VALIDATION');
  }
  if (status === 'blocked' && !nul(i.blocked_reason)) {
    throw new AppError(400, 'Say why the company does not do this.', 'VALIDATION');
  }
  if ((i.legal_basis ?? 'employment') === 'consent' && !nul(i.consent_purpose)) {
    throw new AppError(400, 'Name the consent purpose this relies on, as it is written on the Privacy page.', 'VALIDATION');
  }
  await assertCoverage(s, i.coverage);

  const existing = must(await scoped(db().from(T).select('id'), s).eq('practice_key', i.practice_key).limit(1)) as Row[] | null;
  if ((existing ?? []).length) throw new AppError(409, 'The register already has a practice with that key.', 'DUPLICATE');

  const insert = {
    ...scopeCols(s),
    practice_key: i.practice_key,
    name: i.name,
    collects: i.collects,
    coverage: i.coverage,
    purpose: str(i.purpose),
    visible_to: i.visible_to ?? [],
    status,
    legal_basis: i.legal_basis ?? 'employment',
    consent_purpose: nul(i.consent_purpose),
    retention_days: Math.max(0, Math.min(3650, Math.trunc(Number(i.retention_days ?? 0)) || 0)),
    retention_rule_id: nul(i.retention_rule_id),
    blocked_reason: nul(i.blocked_reason),
  };
  const row = must(await db().from(T).insert(insert).select('*').single()) as Row;
  await writeLog(s, row, { action: 'Added to the register', to: status, detail: `Added as ${STATUS_LABEL[status]}.` });
  return practiceOut(row);
}

export interface UpdateInput {
  name?: string;
  collects?: string;
  coverage?: Coverage;
  legal_basis?: 'consent' | 'employment';
  consent_purpose?: string | null;
  visible_to?: string[];
  purpose?: string;
  retention_rule_id?: string | null;
}

/**
 * Edit the description of a practice. DELIBERATELY CANNOT CHANGE THE STATUS or the retention period: those move
 * through turnOn / turnOff / block / unblock / consider and setRetention, each of which has its own refusals and
 * writes its own log line. A rename must never be able to switch surveillance on as a side effect.
 */
export async function updatePractice(s: HrmsScope, id: string, i: UpdateInput): Promise<Row> {
  const row = await practiceRow(s, id);
  const patch: Row = {};
  if (i.name !== undefined) patch.name = i.name;
  if (i.collects !== undefined) patch.collects = i.collects;
  if (i.visible_to !== undefined) patch.visible_to = i.visible_to;
  if (i.purpose !== undefined) patch.purpose = i.purpose;
  if (i.retention_rule_id !== undefined) patch.retention_rule_id = nul(i.retention_rule_id);
  if (i.coverage !== undefined) {
    await assertCoverage(s, i.coverage);
    patch.coverage = i.coverage;
  }
  const basis = i.legal_basis ?? str(row.legal_basis);
  if (i.legal_basis !== undefined) patch.legal_basis = i.legal_basis;
  if (i.consent_purpose !== undefined) patch.consent_purpose = nul(i.consent_purpose);
  const purposeAfter = i.consent_purpose !== undefined ? nul(i.consent_purpose) : nul(row.consent_purpose);
  if (basis === 'consent' && !purposeAfter) {
    throw new AppError(400, 'Name the consent purpose this relies on, as it is written on the Privacy page.', 'VALIDATION');
  }
  // A practice already ON keeps the three things that let it be on: the CHECK would refuse a blank purpose anyway,
  // and this gives the person the sentence instead of a database error.
  if (str(row.status) === 'on' && i.purpose !== undefined && String(i.purpose).trim().length < 15) {
    throw new AppError(400, 'Say in a full sentence why this is needed (at least 15 characters).', 'VALIDATION');
  }
  if (!Object.keys(patch).length) return practiceOut(row);

  const next = must(await scoped(db().from(T).update(patch), s).eq('id', id).select('*').single()) as Row;
  await writeLog(s, next, {
    action: 'Details changed',
    from: str(row.status),
    to: str(next.status),
    detail: `Changed: ${Object.keys(patch).join(', ')}.`,
  });
  return practiceOut(next);
}

export interface TurnOnBody { purpose: string; retention_days: number; reviewer: string; retention_reason?: string | null }

/** Switch a practice on. The three things the engine insists on, and the refusal for a blocked one. */
export async function turnOn(s: HrmsScope, id: string, b: TurnOnBody): Promise<Row> {
  const row = await practiceRow(s, id);
  if (str(row.status) === 'on') throw new AppError(409, 'That practice is already on.', 'CONFLICT');
  if (!canTurnOn({ status: str(row.status) as MonitoringStatus })) {
    throw new AppError(409, 'A blocked practice cannot be switched on. Unblock it first, and record why.', 'BLOCKED');
  }
  const errs = validateTurnOn({ purpose: b.purpose, retentionDays: Number(b.retention_days), reviewer: b.reviewer });
  const first = Object.keys(errs)[0];
  if (first) throw new AppError(400, errs[first], 'VALIDATION');
  if (str(row.legal_basis) === 'consent' && !nul(row.consent_purpose)) {
    throw new AppError(400, 'Name the consent purpose this relies on before switching it on.', 'VALIDATION');
  }

  const today = istToday();
  const patch = {
    status: 'on',
    purpose: String(b.purpose).trim(),
    retention_days: Math.trunc(Number(b.retention_days)),
    reviewer: String(b.reviewer).trim(),
    reviewed_on: today,
    retention_reason: nul(b.retention_reason),
    turned_on_by: s.actor,
    turned_on_at: new Date().toISOString(),
    turned_off_by: null as string | null,
    turned_off_at: null as string | null,
  };
  const next = must(await scoped(db().from(T).update(patch), s).eq('id', id).select('*').single()) as Row;
  await writeLog(s, next, {
    action: 'Switched on',
    from: str(row.status),
    to: 'on',
    purpose: patch.purpose,
    retentionDays: patch.retention_days,
    reviewer: patch.reviewer,
    detail: `Kept for ${retentionText(patch.retention_days)}. Reviewed by ${patch.reviewer}.`,
  });
  return practiceOut(next);
}

/** Switch a practice off. A reason is not demanded — stopping watching people needs no justification. */
export async function turnOff(s: HrmsScope, id: string, note?: string | null): Promise<Row> {
  const row = await practiceRow(s, id);
  if (str(row.status) !== 'on') throw new AppError(409, 'That practice is not on.', 'CONFLICT');
  const next = must(await scoped(db().from(T).update({
    status: 'off', turned_off_by: s.actor, turned_off_at: new Date().toISOString(),
  }), s).eq('id', id).select('*').single()) as Row;
  await writeLog(s, next, { action: 'Switched off', from: 'on', to: 'off', detail: nul(note) });
  return practiceOut(next);
}

/** Block a practice: the company has decided it does not do this and does not offer it. */
export async function block(s: HrmsScope, id: string, reason: string): Promise<Row> {
  const row = await practiceRow(s, id);
  if (!nul(reason)) throw new AppError(400, 'Say why the company does not do this.', 'VALIDATION');
  if (str(row.status) === 'blocked') throw new AppError(409, 'That practice is already blocked.', 'CONFLICT');
  const next = must(await scoped(db().from(T).update({
    status: 'blocked',
    blocked_reason: String(reason).trim(),
    turned_off_by: str(row.status) === 'on' ? s.actor : row.turned_off_by ?? null,
    turned_off_at: str(row.status) === 'on' ? new Date().toISOString() : row.turned_off_at ?? null,
  }), s).eq('id', id).select('*').single()) as Row;
  await writeLog(s, next, {
    action: str(row.status) === 'on' ? 'Switched off and blocked' : 'Blocked',
    from: str(row.status),
    to: 'blocked',
    detail: String(reason).trim(),
  });
  return practiceOut(next);
}

/**
 * Unblock: the deliberate act the schema's trigger forces. It lands on off or considering — never straight on, so
 * switching on stays a separate decision with its own purpose, retention period and reviewer.
 */
export async function unblock(s: HrmsScope, id: string, reason: string, to: 'off' | 'considering' = 'off'): Promise<Row> {
  const row = await practiceRow(s, id);
  if (str(row.status) !== 'blocked') throw new AppError(409, 'That practice is not blocked.', 'CONFLICT');
  if (!nul(reason)) throw new AppError(400, 'Say why this is being unblocked.', 'VALIDATION');
  const next = must(await scoped(db().from(T).update({ status: to, blocked_reason: null }), s).eq('id', id).select('*').single()) as Row;
  await writeLog(s, next, { action: 'Unblocked', from: 'blocked', to, detail: String(reason).trim() });
  return practiceOut(next);
}

/** Take a practice up for consideration. The notice then tells staff it is being thought about, before it starts. */
export async function consider(s: HrmsScope, id: string, note?: string | null): Promise<Row> {
  const row = await practiceRow(s, id);
  if (str(row.status) !== 'off') throw new AppError(409, 'Only a practice that is off can be taken up for consideration.', 'CONFLICT');
  const next = must(await scoped(db().from(T).update({ status: 'considering' }), s).eq('id', id).select('*').single()) as Row;
  await writeLog(s, next, { action: 'Being considered', from: 'off', to: 'considering', detail: nul(note) });
  return practiceOut(next);
}

export interface RetentionBody { retention_days: number; retention_rule_id?: string | null; retention_reason?: string | null }

/**
 * Change how long a practice keeps what it collects. A period longer than the policy window needs a written reason —
 * the refusal names the window and where it comes from, rather than silently flagging it later.
 */
export async function setRetention(s: HrmsScope, id: string, b: RetentionBody): Promise<Row> {
  const row = await practiceRow(s, id);
  const days = Math.trunc(Number(b.retention_days));
  if (!Number.isInteger(days) || days < 1 || days > 3650) {
    throw new AppError(400, 'Enter a whole number of days from 1 to 3650.', 'VALIDATION');
  }
  const ruleId = b.retention_rule_id !== undefined ? nul(b.retention_rule_id) : iso(row.retention_rule_id);
  if (ruleId) await assertRetentionRule(s, ruleId);
  const reason = nul(b.retention_reason);
  const rules = await retentionRules(s);
  const win = policyWindow(rules, { retentionRuleId: ruleId });
  if (days > win.days && !reason) {
    throw new AppError(400, `${win.source} keeps this for ${retentionText(win.days)}. Shorten it, or write down why ${retentionText(days)} is needed.`, 'VALIDATION');
  }
  const next = must(await scoped(db().from(T).update({
    retention_days: days, retention_rule_id: ruleId, retention_reason: reason,
  }), s).eq('id', id).select('*').single()) as Row;
  await writeLog(s, next, {
    action: 'Retention changed',
    from: str(row.status),
    to: str(next.status),
    retentionDays: days,
    detail: `${retentionText(Number(row.retention_days ?? 0))} → ${retentionText(days)}.${reason ? ` Reason: ${reason}` : ''}`,
  });
  return practiceOut(next);
}

/** Record that a person has reviewed a practice: who, and the date they did it. */
export async function review(s: HrmsScope, id: string, reviewer: string, note?: string | null): Promise<Row> {
  const row = await practiceRow(s, id);
  if (!nul(reviewer)) throw new AppError(400, 'Name the person who will review this.', 'VALIDATION');
  const today = istToday();
  const next = must(await scoped(db().from(T).update({ reviewer: String(reviewer).trim(), reviewed_on: today }), s)
    .eq('id', id).select('*').single()) as Row;
  await writeLog(s, next, {
    action: 'Reviewed', from: str(row.status), to: str(next.status), reviewer: String(reviewer).trim(), detail: nul(note),
  });
  return practiceOut(next);
}

/** Remove a practice from the register. Refused while it is on; the log keeps the row's history either way. */
export async function deletePractice(s: HrmsScope, id: string): Promise<{ deleted: true }> {
  const row = await practiceRow(s, id);
  if (str(row.status) === 'on') {
    throw new AppError(409, 'That practice is switched on. Switch it off first — the register must not stop mentioning something that is still running.', 'CONFLICT');
  }
  await writeLog(s, row, { action: 'Removed from the register', from: str(row.status), to: null });
  must(await scoped(db().from(T).delete(), s).eq('id', id).select('id')) as Row[] | null;
  return { deleted: true };
}

// ── reference checks ─────────────────────────────────────────────────────────
/** Coverage names a real location or real designations in this org, so nobody is covered by a typo. */
async function assertCoverage(s: HrmsScope, c: Coverage): Promise<void> {
  if (c.kind === 'location') {
    const id = nul(c.locationId);
    if (!id) throw new AppError(400, 'Choose the location this covers.', 'VALIDATION');
    const rows = must(await scoped(db().from('hrms_locations').select('id'), s).eq('id', id).limit(1)) as Row[] | null;
    if (!(rows ?? []).length) throw new AppError(404, 'That location was not found.', 'NOT_FOUND');
    return;
  }
  if (c.kind === 'designations') {
    const ids = Array.from(new Set((c.designationIds ?? []).map(String).filter(Boolean)));
    if (!ids.length) throw new AppError(400, 'Choose at least one designation this covers.', 'VALIDATION');
    const rows = must(await scoped(db().from('hrms_designations').select('id'), s).in('id', ids)) as Row[] | null;
    if ((rows ?? []).length !== ids.length) throw new AppError(404, 'One of those designations was not found.', 'NOT_FOUND');
  }
}

async function assertRetentionRule(s: HrmsScope, id: string): Promise<void> {
  const rows = must(await scoped(db().from('hrms_retention_rules').select('id'), s).eq('id', id).limit(1)) as Row[] | null;
  if (!(rows ?? []).length) throw new AppError(404, 'That retention rule was not found.', 'NOT_FOUND');
}
