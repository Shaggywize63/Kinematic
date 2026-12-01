import { db, fail, fetchAll, HrmsScope, isUniqueViolation, must, scopeCols, scoped } from '../scope';
import type { Row } from '../payroll/common';
import { invalid, notFound } from '../payroll/common';
import { logger } from '../../../lib/logger';
import { assignmentOut, contractorOut, decisionOut, groupBy, invoiceOut, logOut, proofOut, workerOut } from './mapping';
import {
  adviseInvoice, assessRisk, attendanceHeadcount, coreWorkerLine, PROOF_SPECS, runChecks, testWage, todayIst,
  validateContractor, validateDecision, validateHeadcount, validateProofFile, validateRejectReason, validateWorkerMonth,
  type Advice, type ProofKind, type ProofLike, type Skill, type WorkerLine,
} from './engine';

// HRMS phase 16: CONTRACT LABOUR on the server — the first slice of the workforce area. Mirrors the contract half of
// the dashboard's lib/hrms/workforce/store.ts with the same rules and the same words.
//
// Why this slice matters: when a contractor does not pay the minimum wage, or does not deposit PF and ESI, the
// PRINCIPAL EMPLOYER can be asked to cover it. So this module is about proof — the licence, the wages actually paid,
// the challans, the registers — and about the one human act that follows: clearing or holding an invoice for a month.
// Those are records a company must be able to produce later. A browser's localStorage was never the place for them.
//
// BLANK START, not a populated demo. Nothing is seeded: a contractor is a real company with a real licence number, a
// worker is a real person and a proof is a real document someone verified. Live mode starts empty and the page says so.
//
// THE ADVISORY IS THE SERVER'S. A decision row stores what the checks advised at the time, and the rule "say why you
// are clearing it" fires only when that advisory was not `clear`. So the advisory is computed HERE (engine.ts, from
// these rows plus the core employee / attendance / payslip rows and the same MIN_WAGES the payroll engine uses) and
// never taken from the request. A caller who could declare it could make a clearance against advice look routine.
//
// What this slice does NOT own: the people and their pay. An employee assigned to a contractor contributes a worker
// line built from the CORE attendance and payslip rows, never from a figure typed in here, so one person has one set
// of numbers.

const CO = 'hrms_contract_contractors';
const WK = 'hrms_contract_workers';
const WM = 'hrms_contract_worker_months';
const AS = 'hrms_contract_assignments';
const IN = 'hrms_contract_invoices';
const PR = 'hrms_contract_proofs';
const DE = 'hrms_contract_decisions';
const LG = 'hrms_contract_log';

// ───────────────────────────── reads ─────────────────────────────
const listContractors = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(CO).select('*'), s).order('name', { ascending: true }).range(from, to));
const listWorkers = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(WK).select('*'), s).order('created_at', { ascending: true }).range(from, to));
const listWorkerMonths = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(WM).select('*'), s).order('month', { ascending: true }).range(from, to));
const listAssignments = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(AS).select('*'), s).range(from, to));
const listInvoices = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(IN).select('*'), s).order('month', { ascending: true }).range(from, to));
const listProofs = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(PR).select('*'), s).order('month', { ascending: true }).range(from, to));
const listDecisions = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(DE).select('*'), s).order('month', { ascending: true }).range(from, to));

async function listLog(s: HrmsScope, limit = 100): Promise<Row[]> {
  return must(await scoped(db().from(LG).select('*'), s).order('at', { ascending: false }).limit(limit)) as Row[];
}

/** Append to the activity log. The change itself is already saved, so a failed log line is reported, not thrown. */
async function log(s: HrmsScope, action: string, detail?: string): Promise<void> {
  const res = await db().from(LG).insert({ ...scopeCols(s), by_name: s.actor, action, detail: detail ?? null });
  if (res.error) logger.warn(`[hrms-contract] could not write the activity log (${action}): ${res.error.message}`);
}

async function mustContractor(s: HrmsScope, id: string): Promise<Row> {
  const r = must(await scoped(db().from(CO).select('*'), s).eq('id', id).maybeSingle()) as Row | null;
  if (!r) throw notFound('That contractor no longer exists.');
  return r;
}
async function mustWorker(s: HrmsScope, id: string): Promise<Row> {
  const r = must(await scoped(db().from(WK).select('*'), s).eq('id', id).maybeSingle()) as Row | null;
  if (!r) throw notFound('That worker is no longer on the list.');
  return r;
}
async function mustProof(s: HrmsScope, id: string): Promise<Row> {
  const r = must(await scoped(db().from(PR).select('*'), s).eq('id', id).maybeSingle()) as Row | null;
  if (!r) throw notFound('That proof no longer exists.');
  return r;
}

/** One worker in the wire shape, with its months. */
async function workerWire(s: HrmsScope, worker: Row): Promise<Row> {
  const months = must(await scoped(db().from(WM).select('*'), s).eq('worker_id', worker.id).order('month', { ascending: true })) as Row[];
  return workerOut(worker, months);
}

// ───────────────────────────── the assessment (the server's own) ─────────────────────────────
export interface Assessment {
  contractor_id: string;
  month: string;
  workers: Row[];
  attendance: number;
  proofs_held: number;
  checks: Row[];
  risk: Row;
  advice: Row;
}

/**
 * Everything the checks need for one contractor in one month, gathered from this slice's rows AND the core records:
 * the contractor's own workers with the days and wages their proof shows, plus every assigned employee whose days
 * come from attendance and whose wage comes from the payslip.
 */
async function workerLinesFor(s: HrmsScope, contractorId: string, month: string): Promise<WorkerLine[]> {
  const own = must(await scoped(db().from(WK).select('*'), s).eq('contractor_id', contractorId)) as Row[];
  const lines: WorkerLine[] = [];
  if (own.length) {
    const ids = own.map((w) => String(w.id));
    const months = must(await scoped(db().from(WM).select('*'), s).in('worker_id', ids).eq('month', month)) as Row[];
    const byWorker = new Map(months.map((m) => [String(m.worker_id), m]));
    for (const w of own) {
      const m = byWorker.get(String(w.id));
      lines.push({
        key: String(w.id),
        name: String(w.name ?? ''),
        skill: (String(w.skill ?? 'unskilled') as Skill),
        source: 'contractor',
        days: Math.round(Number(m?.days ?? 0)) || 0,
        wagePaid: Math.round(Number(m?.wage_paid ?? 0)) || 0,
      });
    }
  }

  const assigned = must(await scoped(db().from(AS).select('*'), s).eq('contractor_id', contractorId)) as Row[];
  if (assigned.length) {
    const empIds = assigned.map((a) => String(a.employee_id));
    const [emps, att, slips] = await Promise.all([
      scoped(db().from('hrms_employees').select('id, first_name, last_name, employment_type'), s).in('id', empIds).is('deleted_at', null),
      scoped(db().from('hrms_attendance').select('employee_id, present_days'), s).in('employee_id', empIds).eq('month', month),
      scoped(db().from('hrms_payslips').select('employee_id, gross'), s).in('employee_id', empIds).eq('month', month),
    ]);
    const employees = must(emps) as Row[];
    const attBy = new Map((must(att) as Row[]).map((r) => [String(r.employee_id), Number(r.present_days ?? 0)]));
    const grossBy = new Map((must(slips) as Row[]).map((r) => [String(r.employee_id), Number(r.gross ?? 0)]));
    const skillBy = new Map(assigned.map((a) => [String(a.employee_id), String(a.skill ?? 'unskilled') as Skill]));
    for (const e of employees) {
      const id = String(e.id);
      const line = coreWorkerLine({
        id,
        firstName: String(e.first_name ?? ''),
        lastName: String(e.last_name ?? ''),
        employmentType: String(e.employment_type ?? ''),
        presentDays: Math.round(attBy.get(id) ?? 0),
        gross: Math.round(grossBy.get(id) ?? 0),
      }, skillBy.get(id) ?? 'unskilled');
      if (line) lines.push(line);
    }
  }
  return lines;
}

const proofsAsLike = (rows: Row[]): ProofLike[] => rows.map((p) => ({
  kind: String(p.kind) as ProofKind,
  status: String(p.status ?? 'missing') as ProofLike['status'],
  fileName: p.file_name ? String(p.file_name) : null,
  verifiedBy: p.verified_by ? String(p.verified_by) : null,
  rejectReason: p.reject_reason ? String(p.reject_reason) : null,
}));

/** The checks, the risk level and the advice for one contractor-month. This is what a decision records. */
export async function assessment(s: HrmsScope, contractorId: string, month: string): Promise<Assessment> {
  const c = await mustContractor(s, contractorId);
  const [lines, proofRows, invoiceRow] = await Promise.all([
    workerLinesFor(s, contractorId, month),
    scoped(db().from(PR).select('*'), s).eq('contractor_id', contractorId).eq('month', month),
    scoped(db().from(IN).select('*'), s).eq('contractor_id', contractorId).eq('month', month).maybeSingle(),
  ]);
  const proofs = must(proofRows) as Row[];
  const invoice = must(invoiceRow) as Row | null;
  const like = proofsAsLike(proofs);

  const checks = runChecks({
    contractor: {
      name: String(c.name ?? ''),
      licenceNo: String(c.licence_no ?? ''),
      licenceFrom: c.licence_from ? String(c.licence_from) : null,
      licenceTo: c.licence_to ? String(c.licence_to) : null,
      state: String(c.state ?? ''),
      pfCode: String(c.pf_code ?? ''),
      esiCode: String(c.esi_code ?? ''),
    },
    month,
    today: todayIst(),
    workers: lines,
    invoice: invoice ? { headcount: Math.round(Number(invoice.headcount ?? 0)), amount: Math.round(Number(invoice.amount ?? 0)) } : undefined,
    proofs: like,
  });
  const advice = adviseInvoice(checks, like, month);

  return {
    contractor_id: contractorId,
    month,
    workers: lines.map((w) => testWage(w, String(c.state ?? '')) as unknown as Row),
    attendance: attendanceHeadcount(lines),
    proofs_held: PROOF_SPECS.filter((spec) => like.some((p) => p.kind === spec.kind && p.status === 'received')).length,
    checks: checks as unknown as Row[],
    risk: assessRisk(checks) as unknown as Row,
    advice: advice as unknown as Row,
  };
}

/** The advisory alone, which is what a decision has to be measured against. */
const adviceFor = async (s: HrmsScope, contractorId: string, month: string): Promise<Advice['advice']> =>
  String((await assessment(s, contractorId, month)).advice.advice ?? 'hold') as Advice['advice'];

// ───────────────────────────── contractors ─────────────────────────────
export interface ContractorInput {
  id?: string;
  name: string;
  licence_no?: string;
  licence_from?: string | null;
  licence_to?: string | null;
  site?: string;
  location_id?: string | null;
  state?: string;
  pf_code?: string;
  esi_code?: string;
  monthly_invoice: number;
  contact?: string;
}

export async function saveContractor(s: HrmsScope, input: ContractorInput): Promise<Row> {
  const problem = validateContractor({
    name: input.name,
    licenceFrom: input.licence_from ?? null,
    licenceTo: input.licence_to ?? null,
    monthlyInvoice: input.monthly_invoice,
  });
  if (problem) throw invalid(problem);

  const cols = {
    name: input.name.trim(),
    licence_no: (input.licence_no ?? '').trim(),
    licence_from: input.licence_from ?? null,
    licence_to: input.licence_to ?? null,
    site: (input.site ?? '').trim(),
    location_id: input.location_id ?? null,
    state: (input.state ?? '').trim(),
    pf_code: (input.pf_code ?? '').trim(),
    esi_code: (input.esi_code ?? '').trim(),
    monthly_invoice: Math.round(input.monthly_invoice),
    contact: (input.contact ?? '').trim(),
  };

  if (input.id) {
    await mustContractor(s, input.id);
    const upd = await scoped(db().from(CO).update({ ...cols, updated_at: new Date().toISOString() }), s).eq('id', input.id).select('*').single();
    if (upd.error) throw fail(upd.error);
    await log(s, 'Contractor updated', cols.name);
    return contractorOut(upd.data as Row);
  }
  const ins = await db().from(CO).insert({ ...scopeCols(s), ...cols }).select('*').single();
  if (ins.error) throw fail(ins.error);
  await log(s, 'Contractor added', cols.name);
  return contractorOut(ins.data as Row);
}

/**
 * Deleting a contractor takes its workers, invoices, proofs and DECISIONS with it (the database cascades). That is a
 * compliance history, so it is refused once any decision has been recorded: a cleared or held invoice is a record of
 * what a person decided, and it should not disappear because a row was tidied up.
 */
export async function deleteContractor(s: HrmsScope, id: string): Promise<{ id: string; deleted: true }> {
  const c = await mustContractor(s, id);
  const decided = must(await scoped(db().from(DE).select('id'), s).eq('contractor_id', id).limit(1)) as Row[];
  if (decided.length) throw invalid('This contractor has invoice decisions on record, so it cannot be deleted. The history has to stay.');
  const del = await scoped(db().from(CO).delete(), s).eq('id', id);
  if (del.error) throw fail(del.error);
  await log(s, 'Contractor deleted', String(c.name ?? ''));
  return { id, deleted: true };
}

// ───────────────────────────── workers ─────────────────────────────
export async function saveWorker(s: HrmsScope, input: { id?: string; contractor_id: string; name: string; skill: Skill }): Promise<Row> {
  await mustContractor(s, input.contractor_id);
  const name = input.name.trim();
  if (!name) throw invalid("Give the worker's name.");
  if (name.length > 160) throw invalid('Keep the name under 160 characters.');

  if (input.id) {
    await mustWorker(s, input.id);
    const upd = await scoped(db().from(WK).update({ name, skill: input.skill, contractor_id: input.contractor_id, updated_at: new Date().toISOString() }), s)
      .eq('id', input.id).select('*').single();
    if (upd.error) throw fail(upd.error);
    await log(s, 'Worker updated', name);
    return workerWire(s, upd.data as Row);
  }
  const ins = await db().from(WK).insert({ ...scopeCols(s), contractor_id: input.contractor_id, name, skill: input.skill }).select('*').single();
  if (ins.error) throw fail(ins.error);
  await log(s, 'Worker added', name);
  return workerWire(s, ins.data as Row);
}

export async function deleteWorker(s: HrmsScope, id: string): Promise<{ id: string; deleted: true }> {
  const w = await mustWorker(s, id);
  const del = await scoped(db().from(WK).delete(), s).eq('id', id);
  if (del.error) throw fail(del.error);
  await log(s, 'Worker removed', String(w.name ?? ''));
  return { id, deleted: true };
}

/** Days present and the wage the proof shows, for one worker in one month. */
export async function setWorkerMonth(s: HrmsScope, workerId: string, month: string, days: number, wagePaid: number): Promise<Row> {
  const w = await mustWorker(s, workerId);
  const problem = validateWorkerMonth(days, wagePaid);
  if (problem) throw invalid(problem);

  const existing = must(await scoped(db().from(WM).select('id'), s).eq('worker_id', workerId).eq('month', month).maybeSingle()) as Row | null;
  const cols = { days: Math.round(days), wage_paid: Math.round(wagePaid) };
  if (existing) {
    const upd = await scoped(db().from(WM).update({ ...cols, updated_at: new Date().toISOString() }), s).eq('id', existing.id);
    if (upd.error) throw fail(upd.error);
  } else {
    const ins = await db().from(WM).insert({ ...scopeCols(s), worker_id: workerId, month, ...cols });
    if (ins.error && !isUniqueViolation(ins.error)) throw fail(ins.error);
  }
  await log(s, 'Worker month saved', `${String(w.name ?? '')}, ${month}`);
  return workerWire(s, w);
}

// ───────────────────────────── core assignments ─────────────────────────────
/**
 * Links an employee in the core records to a contractor. Their days and wage then come from attendance and the
 * payslip, so this row carries only the skill the minimum wage is tested against.
 */
export async function saveAssignment(s: HrmsScope, input: { employee_id: string; contractor_id: string; skill: Skill }): Promise<Row> {
  await mustContractor(s, input.contractor_id);
  const emp = must(await scoped(db().from('hrms_employees').select('id, employment_type'), s)
    .eq('id', input.employee_id).is('deleted_at', null).maybeSingle()) as Row | null;
  if (!emp) throw notFound('That employee no longer exists.');
  if (String(emp.employment_type ?? '') !== 'contract') {
    throw invalid('Only an employee on a contract employment type can be assigned to a contractor.');
  }

  const existing = must(await scoped(db().from(AS).select('id'), s).eq('employee_id', input.employee_id).maybeSingle()) as Row | null;
  if (existing) {
    const upd = await scoped(db().from(AS).update({ contractor_id: input.contractor_id, skill: input.skill, updated_at: new Date().toISOString() }), s)
      .eq('id', existing.id).select('*').single();
    if (upd.error) throw fail(upd.error);
    await log(s, 'Assignment updated');
    return assignmentOut(upd.data as Row);
  }
  const ins = await db().from(AS).insert({ ...scopeCols(s), employee_id: input.employee_id, contractor_id: input.contractor_id, skill: input.skill }).select('*').single();
  if (ins.error) {
    if (isUniqueViolation(ins.error)) throw invalid('That employee is already assigned to a contractor.');
    throw fail(ins.error);
  }
  await log(s, 'Assignment added');
  return assignmentOut(ins.data as Row);
}

export async function deleteAssignment(s: HrmsScope, id: string): Promise<{ id: string; deleted: true }> {
  const row = must(await scoped(db().from(AS).select('id'), s).eq('id', id).maybeSingle()) as Row | null;
  if (!row) throw notFound('That assignment no longer exists.');
  const del = await scoped(db().from(AS).delete(), s).eq('id', id);
  if (del.error) throw fail(del.error);
  await log(s, 'Assignment removed');
  return { id, deleted: true };
}

// ───────────────────────────── invoices ─────────────────────────────
export async function saveInvoice(s: HrmsScope, input: { id?: string; contractor_id: string; month: string; amount: number; headcount: number; reference?: string }): Promise<Row> {
  await mustContractor(s, input.contractor_id);
  const headProblem = validateHeadcount(input.headcount);
  if (headProblem) throw invalid(headProblem);
  if (!Number.isFinite(input.amount) || input.amount < 0 || input.amount > 1_000_000_000) throw invalid('The invoice amount is in rupees, 0 or more.');

  const cols = {
    contractor_id: input.contractor_id,
    month: input.month,
    amount: Math.round(input.amount),
    headcount: Math.round(input.headcount),
    reference: (input.reference ?? '').trim(),
  };

  const existing = input.id
    ? must(await scoped(db().from(IN).select('id'), s).eq('id', input.id).maybeSingle()) as Row | null
    : must(await scoped(db().from(IN).select('id'), s).eq('contractor_id', input.contractor_id).eq('month', input.month).maybeSingle()) as Row | null;
  if (input.id && !existing) throw notFound('That invoice no longer exists.');

  if (existing) {
    const upd = await scoped(db().from(IN).update({ ...cols, updated_at: new Date().toISOString() }), s).eq('id', existing.id).select('*').single();
    if (upd.error) throw fail(upd.error);
    await log(s, 'Invoice saved', `${cols.month}, ${cols.reference || 'no reference'}`);
    return invoiceOut(upd.data as Row);
  }
  const ins = await db().from(IN).insert({ ...scopeCols(s), ...cols }).select('*').single();
  if (ins.error) throw fail(ins.error);
  await log(s, 'Invoice added', `${cols.month}, ${cols.reference || 'no reference'}`);
  return invoiceOut(ins.data as Row);
}

export async function setInvoiceHeadcount(s: HrmsScope, id: string, headcount: number): Promise<Row> {
  const problem = validateHeadcount(headcount);
  if (problem) throw invalid(problem);
  const row = must(await scoped(db().from(IN).select('*'), s).eq('id', id).maybeSingle()) as Row | null;
  if (!row) throw notFound('That invoice no longer exists.');
  const upd = await scoped(db().from(IN).update({ headcount: Math.round(headcount), updated_at: new Date().toISOString() }), s)
    .eq('id', id).select('*').single();
  if (upd.error) throw fail(upd.error);
  await log(s, 'Invoice headcount corrected', `${String(row.month ?? '')}: ${Math.round(headcount)}`);
  return invoiceOut(upd.data as Row);
}

// ───────────────────────────── proofs ─────────────────────────────
/**
 * A proof arrives. One row per contractor, month and kind: a second submission replaces the file and clears the
 * verification, because a new document has not been checked by anybody yet.
 */
export async function submitProof(s: HrmsScope, input: { contractor_id: string; month: string; kind: ProofKind; file_name: string }): Promise<Row> {
  await mustContractor(s, input.contractor_id);
  const problem = validateProofFile(input.file_name, input.kind);
  if (problem) throw invalid(problem);
  const name = input.file_name.trim();
  const today = todayIst();

  const existing = must(await scoped(db().from(PR).select('id'), s)
    .eq('contractor_id', input.contractor_id).eq('month', input.month).eq('kind', input.kind).maybeSingle()) as Row | null;
  const cols = {
    status: 'received', file_name: name, uploaded_on: today,
    verified_by: null, verified_on: null, reject_reason: null,
  };

  let row: Row;
  if (existing) {
    const upd = await scoped(db().from(PR).update({ ...cols, updated_at: new Date().toISOString() }), s).eq('id', existing.id).select('*').single();
    if (upd.error) throw fail(upd.error);
    row = upd.data as Row;
  } else {
    const ins = await db().from(PR).insert({ ...scopeCols(s), contractor_id: input.contractor_id, month: input.month, kind: input.kind, ...cols }).select('*').single();
    if (ins.error) throw fail(ins.error);
    row = ins.data as Row;
  }
  await log(s, 'Proof received', `${input.kind}, ${input.month}`);
  return proofOut(row);
}

export async function verifyProof(s: HrmsScope, id: string): Promise<Row> {
  const p = await mustProof(s, id);
  if (String(p.status) !== 'received') throw invalid('Only a received proof can be verified.');
  const upd = await scoped(db().from(PR).update({ verified_by: s.actor, verified_on: todayIst(), updated_at: new Date().toISOString() }), s)
    .eq('id', id).select('*').single();
  if (upd.error) throw fail(upd.error);
  await log(s, 'Proof verified', `${String(p.kind)}, ${String(p.month)}`);
  return proofOut(upd.data as Row);
}

export async function rejectProof(s: HrmsScope, id: string, reason: string): Promise<Row> {
  const problem = validateRejectReason(reason);
  if (problem) throw invalid(problem);
  const p = await mustProof(s, id);
  if (String(p.status) === 'missing') throw invalid('There is no file to reject.');
  const upd = await scoped(db().from(PR).update({
    status: 'rejected', reject_reason: reason.trim(), verified_by: null, verified_on: null, updated_at: new Date().toISOString(),
  }), s).eq('id', id).select('*').single();
  if (upd.error) throw fail(upd.error);
  await log(s, 'Proof rejected', `${String(p.kind)}, ${String(p.month)}`);
  return proofOut(upd.data as Row);
}

/**
 * Takes the file away again. The ROW STAYS, set back to 'missing': that a proof was received and then withdrawn is
 * itself part of the month's story, and the activity log keeps the sequence.
 */
export async function removeProof(s: HrmsScope, id: string): Promise<Row> {
  const p = await mustProof(s, id);
  const upd = await scoped(db().from(PR).update({
    status: 'missing', file_name: null, uploaded_on: null, verified_by: null, verified_on: null, reject_reason: null,
    updated_at: new Date().toISOString(),
  }), s).eq('id', id).select('*').single();
  if (upd.error) throw fail(upd.error);
  await log(s, 'Proof removed', `${String(p.kind)}, ${String(p.month)}`);
  return proofOut(upd.data as Row);
}

// ───────────────────────────── the invoice decision ─────────────────────────────
/**
 * A person clears or holds the month's invoice. The reason rules are the dashboard's own words, and the advisory they
 * are measured against is the SERVER's (assessment above), so clearing against advice always costs a sentence.
 */
export async function decideInvoice(s: HrmsScope, input: {
  contractor_id: string; month: string; decision: 'cleared' | 'hold'; reason?: string; contractor_reply?: string;
}): Promise<Row> {
  await mustContractor(s, input.contractor_id);
  const advisory = await adviceFor(s, input.contractor_id, input.month);
  const reason = (input.reason ?? '').trim();
  const problem = validateDecision(input.decision, reason, advisory);
  if (problem) throw invalid(problem);

  const cols = {
    contractor_id: input.contractor_id,
    month: input.month,
    decision: input.decision,
    reason: reason || 'All proofs held and every check passes.',
    contractor_reply: input.contractor_reply?.trim() || null,
    by_name: s.actor,
    on_date: todayIst(),
    advisory,
  };

  const existing = must(await scoped(db().from(DE).select('id'), s)
    .eq('contractor_id', input.contractor_id).eq('month', input.month).maybeSingle()) as Row | null;

  let row: Row;
  if (existing) {
    const upd = await scoped(db().from(DE).update({ ...cols, updated_at: new Date().toISOString() }), s).eq('id', existing.id).select('*').single();
    if (upd.error) throw fail(upd.error);
    row = upd.data as Row;
  } else {
    const ins = await db().from(DE).insert({ ...scopeCols(s), ...cols }).select('*').single();
    if (ins.error) throw fail(ins.error);
    row = ins.data as Row;
  }
  await log(s, input.decision === 'hold' ? 'Invoice held' : 'Invoice cleared', `${input.month}${advisory !== 'clear' && input.decision === 'cleared' ? ' (against advice)' : ''}`);
  return decisionOut(row);
}

/** Takes the decision off the month so it can be decided again. The log keeps that it was reopened. */
export async function reopenDecision(s: HrmsScope, contractorId: string, month: string): Promise<{ contractor_id: string; month: string; reopened: true }> {
  await mustContractor(s, contractorId);
  const existing = must(await scoped(db().from(DE).select('id'), s).eq('contractor_id', contractorId).eq('month', month).maybeSingle()) as Row | null;
  if (!existing) throw notFound('There is no decision for that month.');
  const del = await scoped(db().from(DE).delete(), s).eq('id', existing.id);
  if (del.error) throw fail(del.error);
  await log(s, 'Decision reopened', month);
  return { contractor_id: contractorId, month, reopened: true };
}

// ───────────────────────────── bootstrap ─────────────────────────────
/** Everything Contract labour needs for the org in one call. `today` is the server's date in India. */
export async function contractBootstrap(s: HrmsScope) {
  const [contractors, workers, months, assignments, invoices, proofs, decisions, entries] = await Promise.all([
    listContractors(s), listWorkers(s), listWorkerMonths(s), listAssignments(s),
    listInvoices(s), listProofs(s), listDecisions(s), listLog(s),
  ]);
  const monthsBy = groupBy(months, 'worker_id');
  return {
    contractors: contractors.map(contractorOut),
    workers: workers.map((w) => workerOut(w, monthsBy.get(String(w.id)) ?? [])),
    assignments: assignments.map(assignmentOut),
    invoices: invoices.map(invoiceOut),
    proofs: proofs.map(proofOut),
    decisions: decisions.map(decisionOut),
    log: entries.map(logOut),
    today: todayIst(),
    server_time: new Date().toISOString(),
  };
}
