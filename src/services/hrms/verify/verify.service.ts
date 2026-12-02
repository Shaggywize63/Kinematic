import { db, fail, fetchAll, HrmsScope, must, scopeCols, scoped } from '../scope';
import { invalid, notFound, type Row } from '../payroll/common';
import { logger } from '../../../lib/logger';
import { sealBank, sealPan } from '../model';
import {
  MANDATORY, STEP_META, STEP_ORDER, consentLine, readiness, stepDone, type StepKey,
} from './engine';
import { resolveProvider } from './provider';
import {
  caseOut, consentOut, logOut, openInputs, readBank, readPan, readUan, sealCaseFields, stepStates,
} from './mapping';

// HRMS phase 18: VERIFIED ONBOARDING on the server — the workforce area's third slice.
// Mirrors the verify half of the dashboard's lib/hrms/workforce/store.ts with the same rules and the same words.
//
// ─────────────────────────────────────────────────────────────────────────────
// WHAT IS REAL HERE AND WHAT IS NOT. Read this before trusting a "verified" row.
//
// REAL: the case, the six steps, the consent each one was run under (kept verbatim), the evidence sentence a check
// returned, the run count, who accepted a mismatch and why, the corrections asked for, the audit trail, and the rule
// that decides whether a person may be cleared to join. Those are records a company must be able to produce later.
//
// SIMULATED: the external check itself. There is no verification vendor contracted, so PAN, Aadhaar, bank, EPFO,
// university and employer lookups are answered from canned books in engine.ts. The format checks are real; the
// registry response is not. Every step row records `provider` ('simulation' today) and the API returns
// `simulated: true` with it. A simulated result is NEVER relabelled as a real one — see provider.ts for the seam a
// vendor drops into.
// ─────────────────────────────────────────────────────────────────────────────
//
// THE READINESS RULE IS THE SERVER'S. `clearCase` recomputes readiness from the step ROWS at the moment of clearing,
// so a browser tab that was open while the bank check failed cannot clear anyone. Nothing about readiness is read
// from the request body.
//
// IDENTITY DOCUMENTS ARE SEALED, AND THE API NEVER UNSEALS THEM FOR A READER. PAN, the bank tuple and the UAN are
// encrypted per case (mapping.ts); every read returns masks. The plaintext is produced in exactly two places: inside
// the request that runs a check, and on clearance, when it is re-sealed into the core employee record under that
// employee's own context. There is deliberately no "reveal" endpoint here — the core record has one, behind the
// access log, and a pre-joiner's documents do not need a second way out.
//
// THE FULL AADHAAR IS NEVER STORED. It arrives in the body of a run, is checked, and only its last four digits are
// written. No column exists for the rest of it.
//
// EDITING AN INPUT RESETS ITS CHECK. If the PAN is edited after the PAN check passed, the pass refers to a number
// that is no longer on file, so the step goes back to not started and the audit log says why. A verified step must
// always be a check of the value the case actually holds.
//
// Blank start: nothing is seeded. A case is a real person's identity documents; inventing one would put an invented
// identity check in front of an administrator.

const CA = 'hrms_verify_cases';
const ST = 'hrms_verify_steps';
const CN = 'hrms_verify_consents';
const LG = 'hrms_verify_log';

const todayIst = (now = Date.now()): string => new Date(now + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
const nowIso = () => new Date().toISOString();

// ───────────────────────────── reads ─────────────────────────────
const listCases = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(CA).select('*'), s)
    .order('join_date', { ascending: false }).order('id', { ascending: true }).range(from, to));

const listSteps = (s: HrmsScope, caseIds?: string[]): Promise<Row[]> =>
  fetchAll<Row>((from, to) => {
    let q = scoped(db().from(ST).select('*'), s);
    if (caseIds) q = q.in('case_id', caseIds);
    return q.order('case_id', { ascending: true }).order('step', { ascending: true }).range(from, to);
  });

async function listLog(s: HrmsScope, limit = 200): Promise<Row[]> {
  return (must(await scoped(db().from(LG).select('*'), s).order('at', { ascending: false }).limit(limit)) as Row[]) ?? [];
}

/** Append to the activity log. The change itself is already saved, so a failed log line is reported, not thrown. */
async function log(s: HrmsScope, caseId: string | null, action: string, detail?: string): Promise<void> {
  const res = await db().from(LG).insert({ ...scopeCols(s), case_id: caseId, by_name: s.actor, action, detail: detail ?? null });
  if (res.error) logger.warn(`[hrms-verify] could not write the activity log (${action}): ${res.error.message}`);
}

async function mustCase(s: HrmsScope, id: string): Promise<Row> {
  const row = must(await scoped(db().from(CA).select('*'), s).eq('id', id).maybeSingle()) as Row | null;
  if (!row) throw notFound('That case no longer exists.');
  return row;
}

async function stepsOf(s: HrmsScope, caseId: string): Promise<Row[]> {
  return (must(await scoped(db().from(ST).select('*'), s).eq('case_id', caseId)) as Row[]) ?? [];
}

/** One case with its steps, as the API returns it. Masks only — see mapping.ts. */
async function caseWithSteps(s: HrmsScope, id: string) {
  const row = await mustCase(s, id);
  return caseOut(row, await stepsOf(s, id));
}

export const getCase = (s: HrmsScope, id: string) => caseWithSteps(s, id);

/**
 * Everything a verified-onboarding screen needs in one call. `provider` and `simulation_notice` are part of the
 * payload on purpose: a screen that shows a green "Verified" tick must be able to say, in the same breath, that no
 * external registry was contacted.
 */
export async function verifyBootstrap(s: HrmsScope) {
  const [cases, log_] = await Promise.all([listCases(s), listLog(s)]);
  const steps = cases.length ? await listSteps(s, cases.map((c) => String(c.id))) : [];
  const byCase = new Map<string, Row[]>();
  for (const st of steps) {
    const k = String(st.case_id);
    const arr = byCase.get(k);
    if (arr) arr.push(st);
    else byCase.set(k, [st]);
  }
  const provider = resolveProvider(s.org_id);
  return {
    cases: cases.map((c) => caseOut(c, byCase.get(String(c.id)) ?? [])),
    log: log_.map(logOut),
    meta: {
      step_order: STEP_ORDER,
      mandatory: MANDATORY,
      steps: STEP_META,
      consent_lines: Object.fromEntries(STEP_ORDER.map((k) => [k, consentLine(k)])) as Record<StepKey, string>,
    },
    provider: { id: provider.id, label: provider.label, live: provider.live },
    simulation_notice: provider.live
      ? null
      : 'The external checks are simulated. The format checks are real; the registry replies are not, and nothing is sent to the income-tax department, UIDAI, a bank, EPFO, a university or a past employer. Every result is stored and shown as simulated.',
    today: todayIst(),
    server_time: nowIso(),
  };
}

export async function listConsents(s: HrmsScope, caseId: string) {
  await mustCase(s, caseId);
  const rows = (must(await scoped(db().from(CN).select('*'), s).eq('case_id', caseId).order('accepted_at', { ascending: false })) as Row[]) ?? [];
  return rows.map(consentOut);
}

// ───────────────────────────── writing a case ─────────────────────────────
interface CaseBody {
  name?: string; role?: string; join_date?: string; employee_id?: string;
  pan?: string; bank_account?: string; ifsc?: string; account_holder?: string; uan?: string;
  degree?: string; institution?: string; grad_year?: string;
  employer_name?: string; employer_from?: string; employer_to?: string; employer_email?: string;
}

/** The plain columns a body sets. Keys the body omits are left alone. */
function plainCols(b: CaseBody): Row {
  const cols: Row = {};
  if (b.name !== undefined) cols.name = b.name.trim();
  if (b.role !== undefined) cols.role = b.role.trim();
  if (b.join_date !== undefined) cols.join_date = b.join_date;
  if (b.employee_id !== undefined) cols.employee_id = b.employee_id;
  if (b.degree !== undefined) cols.degree = b.degree.trim();
  if (b.institution !== undefined) cols.institution = b.institution.trim();
  if (b.grad_year !== undefined) cols.grad_year = b.grad_year.trim();
  if (b.employer_name !== undefined) cols.employer_name = b.employer_name.trim();
  if (b.employer_from !== undefined) cols.employer_from = b.employer_from || null;
  if (b.employer_to !== undefined) cols.employer_to = b.employer_to || null;
  if (b.employer_email !== undefined) cols.employer_email = b.employer_email.trim();
  return cols;
}

/** Which steps an edit invalidates: a check of a value that is no longer the value on file is not a check. */
function stepsInvalidatedBy(b: CaseBody, current: { pan: string; bank: { account: string; ifsc: string; holder: string }; uan: string }): StepKey[] {
  const out: StepKey[] = [];
  const norm = (v?: string) => (v ?? '').replace(/\s+/g, '').toUpperCase();
  if (b.pan !== undefined && norm(b.pan) !== norm(current.pan)) out.push('pan');
  if (
    (b.bank_account !== undefined && norm(b.bank_account) !== norm(current.bank.account))
    || (b.ifsc !== undefined && norm(b.ifsc) !== norm(current.bank.ifsc))
    || (b.account_holder !== undefined && (b.account_holder ?? '').trim().toUpperCase() !== current.bank.holder.toUpperCase())
  ) out.push('bank');
  if (b.uan !== undefined && norm(b.uan) !== norm(current.uan)) out.push('uan');
  if (
    (b.degree !== undefined || b.institution !== undefined || b.grad_year !== undefined)
  ) out.push('education');
  if (
    (b.employer_name !== undefined || b.employer_from !== undefined || b.employer_to !== undefined)
  ) out.push('employer');
  return out;
}

const emptyStepCols = () => ({
  status: 'not_started', evidence: null, provider: 'simulation', provider_ref: null,
  ran_at: null, ran_by: null, runs: 0,
  compare_label: null, compare_ours: null, compare_theirs: null,
  accepted_by: null, accepted_on: null, accepted_reason: null,
  correction_note: null, correction_by: null, correction_on: null,
  updated_at: nowIso(),
});

/**
 * Open a case. The six step rows are created with it, so readiness never has to guess what a missing row means, and
 * the identity documents are sealed before the row is written — there is no moment at which a PAN sits in clear in
 * this table.
 */
export async function createCase(s: HrmsScope, b: CaseBody) {
  if (!b.name?.trim()) throw invalid('Name is required');
  if (!b.join_date) throw invalid('Enter the joining date.');

  const id = crypto.randomUUID();
  const sealed = sealCaseFields(id, {
    pan: b.pan ?? '',
    bank: { account: b.bank_account ?? '', ifsc: b.ifsc ?? '', holder: b.account_holder ?? '' },
    uan: b.uan ?? '',
  });

  const ins = await db().from(CA).insert({ id, ...scopeCols(s), ...plainCols(b), ...sealed });
  if (ins.error) throw fail(ins.error);

  const stepRows = STEP_ORDER.map((step) => ({ id: crypto.randomUUID(), ...scopeCols(s), case_id: id, step, ...emptyStepCols() }));
  const insSteps = await db().from(ST).insert(stepRows);
  if (insSteps.error) {
    // The case without its steps would be unusable, so undo it rather than leave half a case behind.
    await db().from(CA).delete().eq('id', id).eq('org_id', s.org_id);
    throw fail(insSteps.error);
  }

  await log(s, id, 'Case opened', `${b.name.trim()} — joining ${b.join_date}`);
  return caseWithSteps(s, id);
}

/** Edit a case. Changing a checked input resets that check, and the log says so. */
export async function updateCase(s: HrmsScope, id: string, b: CaseBody) {
  const row = await mustCase(s, id);
  if (row.cleared_by) throw invalid('This person has been cleared. Re-open the case before changing their details.');

  const current = { pan: readPan(row), bank: readBank(row), uan: readUan(row) };
  const sealed = sealCaseFields(id, {
    ...(b.pan !== undefined ? { pan: b.pan } : {}),
    ...(b.bank_account !== undefined || b.ifsc !== undefined || b.account_holder !== undefined
      ? {
        bank: {
          account: b.bank_account ?? current.bank.account,
          ifsc: b.ifsc ?? current.bank.ifsc,
          holder: b.account_holder ?? current.bank.holder,
        },
      }
      : {}),
    ...(b.uan !== undefined ? { uan: b.uan } : {}),
  });

  const upd = await scoped(db().from(CA).update({ ...plainCols(b), ...sealed, updated_at: nowIso() }), s).eq('id', id);
  if (upd.error) throw fail(upd.error);

  const invalidated = stepsInvalidatedBy(b, current);
  const steps = await stepsOf(s, id);
  const touched: StepKey[] = [];
  for (const key of invalidated) {
    const st = steps.find((x) => String(x.step) === key);
    // Only a step that had actually run needs resetting; an untouched one is already empty.
    if (!st || (Number(st.runs ?? 0) === 0 && String(st.status) === 'not_started')) continue;
    const res = await scoped(db().from(ST).update(emptyStepCols()), s).eq('case_id', id).eq('step', key);
    if (res.error) throw fail(res.error);
    touched.push(key);
  }
  if (touched.length) {
    await log(s, id, 'Details changed, checks reset', `${touched.map((k) => STEP_META[k].short).join(', ')} must be run again: the value on file changed.`);
  } else {
    await log(s, id, 'Details changed');
  }
  return caseWithSteps(s, id);
}

// ───────────────────────────── running a check ─────────────────────────────
interface RunBody { step: StepKey; aadhaar?: string; consent_by?: string; consent_method?: 'typed' | 'uploaded' | 'signed' }

/**
 * Run one check.
 *
 * CONSENT FIRST, ALWAYS. The first run of a step needs `consent_by` — who accepted the consent line — and the line
 * itself is stored verbatim on a consent row before the check runs. A check with no recorded consent is exactly what
 * this module exists to prevent, so the absence of it is a refusal, not a warning.
 *
 * The full Aadhaar given here is used for this one request and discarded; only its last four digits are written.
 */
export async function runStep(s: HrmsScope, id: string, b: RunBody) {
  const row = await mustCase(s, id);
  if (row.cleared_by) throw invalid('This person has been cleared. Re-open the case to run a check again.');

  const steps = await stepsOf(s, id);
  const st = steps.find((x) => String(x.step) === b.step);
  if (!st) throw notFound('That check is not part of this case.');

  const firstRun = !st.consent_at;
  const who = (b.consent_by ?? '').trim();
  if (firstRun && !who) throw invalid(`Record the person's consent before the ${STEP_META[b.step].short} check.`);

  const text = consentLine(b.step);
  if (firstRun) {
    const insC = await db().from(CN).insert({
      ...scopeCols(s), case_id: id, step: b.step, text, accepted_by: who,
      accepted_at: nowIso(), method: b.consent_method ?? 'typed',
    });
    if (insC.error) throw fail(insC.error);
  }

  const provider = resolveProvider(s.org_id);
  const result = await provider.run({
    key: b.step,
    name: String(row.name ?? ''),
    inputs: openInputs(row),
    aadhaar: b.aadhaar,                    // used here, never stored
    runsSoFar: Number(st.runs ?? 0),
  });

  const cols: Row = {
    status: result.status,
    evidence: result.evidence,
    provider: provider.id,
    provider_ref: result.providerRef ?? null,
    ran_at: nowIso(),
    ran_by: s.actor,
    runs: Number(st.runs ?? 0) + 1,
    compare_label: result.compare?.label ?? null,
    compare_ours: result.compare?.ours ?? null,
    compare_theirs: result.compare?.theirs ?? null,
    // A fresh run supersedes an earlier acceptance: accepting a mismatch and then re-running must not leave the
    // acceptance attached to a different answer.
    accepted_by: null,
    accepted_on: null,
    accepted_reason: null,
    updated_at: nowIso(),
  };
  if (firstRun) cols.consent_at = nowIso();

  const updS = await scoped(db().from(ST).update(cols), s).eq('case_id', id).eq('step', b.step);
  if (updS.error) throw fail(updS.error);

  // What the registries returned that the core employee record will need on clearance.
  const caseCols: Row = { updated_at: nowIso() };
  if (result.aadhaarLast4) caseCols.aadhaar_last4 = result.aadhaarLast4;
  if (result.results?.bankName) caseCols.bank_name = result.results.bankName;
  if (result.results?.uanStatus) caseCols.uan_status = result.results.uanStatus;
  // A generated or looked-up UAN is sealed like any other, never written in clear.
  if (result.results?.uan) Object.assign(caseCols, sealCaseFields(id, { uan: result.results.uan }));
  const updC = await scoped(db().from(CA).update(caseCols), s).eq('id', id);
  if (updC.error) throw fail(updC.error);

  await log(s, id, `${STEP_META[b.step].label}: ${result.status}`, `${result.evidence}${provider.live ? '' : ' [simulated]'}`);
  return caseWithSteps(s, id);
}

/** Accept a mismatch, with a reason. Only a mismatch can be accepted — a failure must be fixed and re-run. */
export async function acceptStep(s: HrmsScope, id: string, b: { step: StepKey; reason?: string }) {
  const row = await mustCase(s, id);
  if (row.cleared_by) throw invalid('This person has been cleared.');
  const steps = await stepsOf(s, id);
  const st = steps.find((x) => String(x.step) === b.step);
  if (!st) throw notFound('That check is not part of this case.');
  if (String(st.status) !== 'mismatch') throw invalid('Only a mismatch can be accepted.');
  const reason = (b.reason ?? '').trim();
  if (!reason) throw invalid('Give a reason for accepting the mismatch.');

  const upd = await scoped(db().from(ST).update({
    accepted_by: s.actor, accepted_on: todayIst(), accepted_reason: reason, updated_at: nowIso(),
  }), s).eq('case_id', id).eq('step', b.step);
  if (upd.error) throw fail(upd.error);

  await log(s, id, `${STEP_META[b.step].label}: mismatch accepted`, reason);
  return caseWithSteps(s, id);
}

/** Ask the person to correct a detail. The step stays a mismatch; readiness says a correction is pending. */
export async function requestCorrection(s: HrmsScope, id: string, b: { step: StepKey; note?: string }) {
  const row = await mustCase(s, id);
  if (row.cleared_by) throw invalid('This person has been cleared.');
  const steps = await stepsOf(s, id);
  const st = steps.find((x) => String(x.step) === b.step);
  if (!st) throw notFound('That check is not part of this case.');
  const note = (b.note ?? '').trim();
  if (!note) throw invalid('Say what needs correcting.');

  const upd = await scoped(db().from(ST).update({
    correction_note: note, correction_by: s.actor, correction_on: todayIst(), updated_at: nowIso(),
  }), s).eq('case_id', id).eq('step', b.step);
  if (upd.error) throw fail(upd.error);

  await log(s, id, `${STEP_META[b.step].label}: correction requested`, note);
  return caseWithSteps(s, id);
}

// ───────────────────────────── clearance ─────────────────────────────
/**
 * Clear the person to join.
 *
 * READINESS IS RECOMPUTED HERE from the step rows, by the same rule the dashboard shows: the four mandatory checks
 * verified, or a mismatch accepted with a reason by a named person. A request cannot assert it is ready; a stale tab
 * cannot clear someone whose bank check has since failed. The refusal names the first blocker in the dashboard's own
 * words.
 *
 * `write_to_employee` carries the checked values into the linked core employee record — PAN and bank RE-SEALED under
 * that employee's own context (never copied as ciphertext, which would be undecryptable there), the Aadhaar as its
 * last four digits, the UAN and its status as the core table holds them. It is skipped silently when no employee is
 * linked yet, and the case says `wroteToEmployee: false` so it is clear that it did not happen.
 */
export async function clearCase(s: HrmsScope, id: string, opts: { writeToEmployee?: boolean } = {}) {
  const row = await mustCase(s, id);
  if (row.cleared_by) throw invalid('This person has already been cleared.');

  const steps = await stepsOf(s, id);
  const r = readiness(stepStates(steps));
  if (!r.canClear) {
    const first = r.blocking[0];
    throw invalid(first ? `${first.label}: ${first.why}` : 'The mandatory checks are not complete yet.');
  }

  let wrote = false;
  const employeeId = row.employee_id ? String(row.employee_id) : null;
  if (opts.writeToEmployee && employeeId) {
    const pan = readPan(row);
    const bank = readBank(row);
    const uan = readUan(row);
    const cols: Row = { updated_at: nowIso() };
    if (pan) cols.pan_enc = sealPan(employeeId, pan);
    if (bank.account) {
      cols.bank_enc = sealBank(employeeId, {
        accountHolder: bank.holder || String(row.name ?? ''),
        accountNumber: bank.account,
        ifsc: bank.ifsc,
        bankName: String(row.bank_name ?? ''),
        accountType: 'savings',
      });
    }
    if (row.aadhaar_last4) { cols.aadhaar_last4 = row.aadhaar_last4; cols.aadhaar_verified = true; }
    if (uan) cols.uan = uan;                                   // the core table holds the UAN in clear
    if (row.uan_status) cols.uan_status = row.uan_status;
    const upd = await scoped(db().from('hrms_employees').update(cols), s).eq('id', employeeId);
    if (upd.error) throw fail(upd.error);
    wrote = true;
  }

  const updC = await scoped(db().from(CA).update({
    cleared_by: s.actor, cleared_on: todayIst(), wrote_to_employee: wrote, updated_at: nowIso(),
  }), s).eq('id', id);
  if (updC.error) throw fail(updC.error);

  const accepted = steps.filter((x) => x.accepted_by).map((x) => STEP_META[String(x.step) as StepKey].short);
  const simulated = steps.some((x) => stepDone(stepStates([x])[String(x.step) as StepKey]) && String(x.provider ?? 'simulation') === 'simulation');
  await log(s, id, 'Cleared to join', [
    `${r.doneCount} of ${STEP_ORDER.length} checks done`,
    accepted.length ? `accepted with a reason: ${accepted.join(', ')}` : null,
    wrote ? 'written to the employee record' : 'not written to an employee record',
    simulated ? 'some results came from the simulation, not a registry' : null,
  ].filter(Boolean).join('; '));
  return caseWithSteps(s, id);
}

/** Re-open a cleared case, so a detail can be corrected. The clearance is lifted; nothing else is touched. */
export async function reopenCase(s: HrmsScope, id: string, reason: string) {
  const row = await mustCase(s, id);
  if (!row.cleared_by) throw invalid('This case is not cleared.');
  const note = reason.trim();
  if (!note) throw invalid('Say why the case is being re-opened.');
  const upd = await scoped(db().from(CA).update({
    cleared_by: null, cleared_on: null, wrote_to_employee: false, updated_at: nowIso(),
  }), s).eq('id', id);
  if (upd.error) throw fail(upd.error);
  await log(s, id, 'Clearance re-opened', note);
  return caseWithSteps(s, id);
}

// ───────────────────────────── keeping the promise ─────────────────────────────
/**
 * Forget the identity documents, keeping the case and its history.
 *
 * The consent line says the PAN and bank details are "deleted within 30 days if you do not join". This is how that
 * promise is kept: the sealed columns are nulled, the evidence sentences and the audit trail stay, and the case
 * still shows what was checked and when. The last four Aadhaar digits go too — they are the only part ever stored.
 */
export async function forgetDocuments(s: HrmsScope, id: string, reason: string) {
  const row = await mustCase(s, id);
  const note = reason.trim() || 'Not joining';
  const upd = await scoped(db().from(CA).update({
    pan_enc: null, bank_enc: null, uan_enc: null, aadhaar_last4: null, updated_at: nowIso(),
  }), s).eq('id', id);
  if (upd.error) throw fail(upd.error);
  await log(s, id, 'Identity documents deleted', `${String(row.name ?? '')} — ${note}`);
  return caseWithSteps(s, id);
}

/**
 * Delete the case outright, with its steps and consents. The LOG LINES SURVIVE (case_id goes null), carrying the
 * person's name and why, because the record that a company checked someone's documents and then deleted them is
 * itself the thing an auditor asks for.
 */
export async function deleteCase(s: HrmsScope, id: string, reason: string) {
  const row = await mustCase(s, id);
  await log(s, id, 'Case deleted', `${String(row.name ?? '')} — ${reason.trim() || 'no reason given'}`);
  const del = await scoped(db().from(CA).delete(), s).eq('id', id);
  if (del.error) throw fail(del.error);
  return { deleted: true, id };
}
