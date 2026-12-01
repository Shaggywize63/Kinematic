// Contract-labour rules that run on the server with the same words as the dashboard's
// lib/hrms/workforce/contractEngine.ts and store.ts. Pure functions, no database access.
//
// WHY THESE LIVE HERE AND NOT ONLY IN THE BROWSER. The invoice decision stores `advisory` — what the checks said at
// the time — and the rule "say why you are clearing it" fires only when the advisory was not `clear`. If the browser
// declared the advisory, a clearance against advice could be made to look routine, and the reason the record exists
// would be gone. So the server runs the whole check suite itself, from its own rows and the same MIN_WAGES reference
// the payroll engine uses, and stores what IT computed.
//
// The legal references are `indicative`, exactly as the dashboard says: they are for an advisor to confirm.

export { todayIst } from '../timesheets/engine';
import { MIN_WAGES, monthEnd, monthStart, type Confidence, type MinWage } from '../payroll/engine/rules';
import { diffDays, fmtDate, fmtMonth, inr } from '../payroll/engine/format';

export type Skill = 'unskilled' | 'semi_skilled' | 'skilled';
export const SKILLS: Skill[] = ['unskilled', 'semi_skilled', 'skilled'];
export const SKILL_LABEL: Record<Skill, string> = { unskilled: 'Unskilled', semi_skilled: 'Semi-skilled', skilled: 'Skilled' };

export type ProofKind = 'wage_payment' | 'pf_challan' | 'esi_challan' | 'wage_register' | 'attendance_register' | 'licence_copy';
export type ProofStatus = 'received' | 'missing' | 'rejected';

/** Monthly minimum wages are monthly figures; a worker who came fewer days is held to a pro-rated figure over these. */
export const WORKING_DAYS = 26;
export const LICENCE_WARN_DAYS = 60;

export interface ProofSpec { kind: ProofKind; label: string; plain: string; legal: string; serious: boolean }
/** The six proofs a principal employer should hold for each contractor, each month. The dashboard's PROOF_SPECS. */
export const PROOF_SPECS: ProofSpec[] = [
  { kind: 'wage_payment', label: 'Wage payment proof', plain: 'Bank transfer statement showing what each worker was paid for the month.', legal: 'If the contractor does not pay wages, the principal employer can be asked to pay them (Code on Wages, contract labour provisions).', serious: false },
  { kind: 'pf_challan', label: 'PF challan and return', plain: 'Proof that the contractor deposited provident fund for these workers.', legal: 'Contractors register and deposit PF for their workers. The principal employer can be asked to cover a default (EPF law).', serious: true },
  { kind: 'esi_challan', label: 'ESI challan', plain: 'Proof that the contractor paid the ESI contribution for the covered workers.', legal: 'Contractors pay ESI for covered workers. The principal employer can be asked to cover a default (ESI law).', serious: true },
  { kind: 'wage_register', label: 'Wage register', plain: "The contractor's register of wages paid, for the month.", legal: 'A wage register is a record the contract labour rules ask for (confirm the exact record with your advisor).', serious: false },
  { kind: 'attendance_register', label: 'Attendance register', plain: 'The register of days each worker came to site.', legal: 'An attendance record is expected for contract workers (confirm the exact record with your advisor).', serious: false },
  { kind: 'licence_copy', label: 'Licence copy', plain: "A copy of the contractor's licence that covers the month.", legal: 'A contractor needs a licence to supply contract labour. The principal employer checks it (contract labour law).', serious: false },
];
export const PROOF_KINDS: ProofKind[] = PROOF_SPECS.map((p) => p.kind);
export const proofSpec = (k: ProofKind): ProofSpec => PROOF_SPECS.find((p) => p.kind === k)!;

// ───────────────────────────── plain-sentence rules (the dashboard's own words) ─────────────────────────────
/** submitProof. */
export function validateProofFile(fileName: string, kind: string): string | null {
  const name = fileName.trim();
  if (name.length < 3) return 'Enter a file name, for example wage-statement-oct.pdf.';
  if (name.length > 120) return 'Keep the file name under 120 characters.';
  if (!PROOF_KINDS.includes(kind as ProofKind)) return 'Unknown proof.';
  return null;
}
/** rejectProof. */
export function validateRejectReason(reason: string): string | null {
  return reason.trim().length < 5 ? 'Say why it is rejected, in a few words.' : null;
}
/** setInvoiceHeadcount. */
export function validateHeadcount(headcount: number): string | null {
  return !Number.isInteger(headcount) || headcount < 0 || headcount > 500 ? 'Enter a whole number of people, 0 to 500.' : null;
}
/** A contractor row, as the dashboard's form checks it before saving. */
export interface ContractorIn { name: string; licenceFrom: string | null; licenceTo: string | null; monthlyInvoice: number }
export function validateContractor(c: ContractorIn): string | null {
  if (!c.name.trim()) return 'Give the contractor a name.';
  if (c.name.trim().length > 160) return 'Keep the name under 160 characters.';
  if (c.licenceFrom && c.licenceTo && c.licenceTo < c.licenceFrom) return 'The licence end date cannot be before the start date.';
  if (!Number.isFinite(c.monthlyInvoice) || c.monthlyInvoice < 0 || c.monthlyInvoice > 1_000_000_000) return 'The usual monthly invoice is an amount in rupees, 0 or more.';
  return null;
}
export function validateWorkerMonth(days: number, wagePaid: number): string | null {
  if (!Number.isInteger(days) || days < 0 || days > 31) return 'Days present is a whole number from 0 to 31.';
  if (!Number.isFinite(wagePaid) || wagePaid < 0 || wagePaid > 100_000_000) return 'The wage paid is an amount in rupees, 0 or more.';
  return null;
}

/**
 * decideInvoice. A hold always needs a reason; so does clearing when the checks did NOT advise clearing, so an
 * override stays visible. `advisory` here is the SERVER's own, never the caller's — that is the point of this phase.
 */
export function validateDecision(decision: 'cleared' | 'hold', reason: string, advisory: Advice['advice']): string | null {
  const needsReason = decision === 'hold' || advisory !== 'clear';
  if (needsReason && reason.trim().length < 8) {
    return decision === 'hold'
      ? 'Say why the invoice is on hold, in a few words.'
      : 'The checks advised against this. Say why you are clearing it, in a few words.';
  }
  return null;
}

// ───────────────────────────── licence ─────────────────────────────
export interface LicenceDates { licenceFrom: string | null; licenceTo: string | null }

export function licenceCoverage(c: LicenceDates, month: string): { covered: number; total: number } {
  const start = monthStart(month);
  const end = monthEnd(month);
  const total = diffDays(start, end) + 1;
  if (!c.licenceFrom || !c.licenceTo) return { covered: 0, total };
  const from = c.licenceFrom > start ? c.licenceFrom : start;
  const to = c.licenceTo < end ? c.licenceTo : end;
  const covered = to < from ? 0 : diffDays(from, to) + 1;
  return { covered, total };
}

export type LicenceState = 'valid' | 'expiring' | 'expired' | 'not_started' | 'none';
export function licenceToday(c: LicenceDates, today: string): { state: LicenceState; days: number } {
  if (!c.licenceFrom || !c.licenceTo) return { state: 'none', days: 0 };
  if (today < c.licenceFrom) return { state: 'not_started', days: diffDays(today, c.licenceFrom) };
  if (today > c.licenceTo) return { state: 'expired', days: diffDays(c.licenceTo, today) };
  const left = diffDays(today, c.licenceTo);
  return { state: left <= LICENCE_WARN_DAYS ? 'expiring' : 'valid', days: left };
}

// ───────────────────────────── minimum wage ─────────────────────────────
export function minWageEntry(state: string, skill: Skill): MinWage | undefined {
  return MIN_WAGES.find((m) => m.state === state && m.skill === skill);
}
/** Monthly minimum scaled to the days worked (capped at a full month). */
export function requiredWage(monthly: number, days: number): number {
  return Math.round(monthly * Math.min(1, Math.max(0, days) / WORKING_DAYS));
}

export interface WorkerLine {
  key: string;
  name: string;
  skill: Skill;
  source: 'contractor' | 'hr';       // the contractor's own list, or an employee in the core HR records
  employeeId?: string;
  days: number;
  wagePaid: number;
}
export interface WorkerResult extends WorkerLine {
  minMonthly: number | null;
  required: number | null;
  confidence?: Confidence;
  shortfall: number;
  status: 'ok' | 'below' | 'unknown' | 'absent';
}

export function testWage(w: WorkerLine, state: string): WorkerResult {
  const entry = minWageEntry(state, w.skill);
  if (w.days <= 0) return { ...w, minMonthly: entry?.monthly ?? null, required: null, confidence: entry?.confidence, shortfall: 0, status: 'absent' };
  if (!entry) return { ...w, minMonthly: null, required: null, shortfall: 0, status: 'unknown' };
  const required = requiredWage(entry.monthly, w.days);
  const shortfall = Math.max(0, required - w.wagePaid);
  return { ...w, minMonthly: entry.monthly, required, confidence: entry.confidence, shortfall, status: shortfall > 0 ? 'below' : 'ok' };
}

export const attendanceHeadcount = (workers: WorkerLine[]): number => workers.filter((w) => w.days > 0).length;

// ───────────────────────────── the eight checks ─────────────────────────────
export type CheckId = 'licence' | 'licence_today' | 'min_wage' | 'headcount' | 'pf_proof' | 'esi_proof' | 'other_proofs' | 'codes';
export interface CheckResult {
  id: CheckId;
  label: string;
  status: 'pass' | 'warn' | 'fail';
  severity: 'serious' | 'moderate';
  detail: string;
  confidence?: Confidence;
}

export interface ProofLike { kind: ProofKind; status: ProofStatus; fileName?: string | null; verifiedBy?: string | null; rejectReason?: string | null }
export interface ContractorLike extends LicenceDates { name: string; licenceNo: string; state: string; pfCode: string; esiCode: string }
export interface CheckInput {
  contractor: ContractorLike;
  month: string;
  today: string;
  workers: WorkerLine[];
  invoice?: { headcount: number; amount: number };
  proofs: ProofLike[];            // this contractor's proofs for this month
}

const held = (p?: ProofLike) => p?.status === 'received';
const proofFor = (proofs: ProofLike[], kind: ProofKind) => proofs.find((p) => p.kind === kind);
const names = (list: string[], max = 3) => (list.length <= max ? list.join(', ') : `${list.slice(0, max).join(', ')} and ${list.length - max} more`);

export function runChecks(i: CheckInput): CheckResult[] {
  const { contractor: c, month, today } = i;
  const out: CheckResult[] = [];

  // 1. Licence covers the month.
  const cov = licenceCoverage(c, month);
  out.push(cov.covered === cov.total && cov.total > 0
    ? { id: 'licence', label: 'Licence covers the month', status: 'pass', severity: 'serious', detail: `Licence ${c.licenceNo} is valid for all ${cov.total} days of ${fmtMonth(month)} (${fmtDate(c.licenceFrom)} to ${fmtDate(c.licenceTo)}).` }
    : { id: 'licence', label: 'Licence covers the month', status: 'fail', severity: 'serious', detail: c.licenceFrom && c.licenceTo
      ? `Licence ${c.licenceNo} covers ${cov.covered} of ${cov.total} days of ${fmtMonth(month)} (valid ${fmtDate(c.licenceFrom)} to ${fmtDate(c.licenceTo)}).`
      : `No licence dates are on file, so ${fmtMonth(month)} cannot be shown as covered.` });

  // 2. Licence today (the contractor is still on site).
  const lt = licenceToday(c, today);
  if (lt.state === 'none') out.push({ id: 'licence_today', label: 'Licence valid today', status: 'fail', severity: 'serious', detail: 'No licence dates are on file.' });
  else if (lt.state === 'expired') out.push({ id: 'licence_today', label: 'Licence valid today', status: 'fail', severity: 'serious', detail: `The licence expired on ${fmtDate(c.licenceTo)}, ${lt.days} ${lt.days === 1 ? 'day' : 'days'} ago, and workers are still deployed.` });
  else if (lt.state === 'not_started') out.push({ id: 'licence_today', label: 'Licence valid today', status: 'fail', severity: 'serious', detail: `The licence starts on ${fmtDate(c.licenceFrom)}, in ${lt.days} days.` });
  else if (lt.state === 'expiring') out.push({ id: 'licence_today', label: 'Licence valid today', status: 'warn', severity: 'moderate', detail: `The licence runs out on ${fmtDate(c.licenceTo)}, in ${lt.days} days. Ask for the renewal.` });
  else out.push({ id: 'licence_today', label: 'Licence valid today', status: 'pass', severity: 'moderate', detail: `Valid until ${fmtDate(c.licenceTo)} (${lt.days} days left).` });

  // 3. Minimum wage.
  const results = i.workers.map((w) => testWage(w, c.state));
  const below = results.filter((r) => r.status === 'below');
  const unknown = results.filter((r) => r.status === 'unknown');
  const tested = results.filter((r) => r.status === 'ok' || r.status === 'below');
  const conf: Confidence | undefined = results.find((r) => r.confidence)?.confidence;
  if (below.length) {
    out.push({
      id: 'min_wage', label: 'Wages at or above the minimum', status: 'fail', severity: 'serious', confidence: conf,
      detail: `${below.length} of ${tested.length} ${tested.length === 1 ? 'worker was' : 'workers were'} paid under the sample minimum: ${names(below.map((r) => `${r.name} (${inr(r.wagePaid)} paid, ${inr(r.required)} needed)`))}.`,
    });
  } else if (unknown.length) {
    out.push({ id: 'min_wage', label: 'Wages at or above the minimum', status: 'warn', severity: 'moderate', confidence: conf, detail: `There is no sample minimum for ${names(unknown.map((r) => `${r.name} (${SKILL_LABEL[r.skill].toLowerCase()}, ${c.state})`))}, so those wages could not be tested.` });
  } else if (!tested.length) {
    out.push({ id: 'min_wage', label: 'Wages at or above the minimum', status: 'warn', severity: 'moderate', detail: 'No worker has attendance this month, so there is nothing to test.' });
  } else {
    out.push({ id: 'min_wage', label: 'Wages at or above the minimum', status: 'pass', severity: 'serious', confidence: conf, detail: `All ${tested.length} ${tested.length === 1 ? 'worker was' : 'workers were'} paid at or above the sample minimum for ${c.state}.` });
  }

  // 4. Headcount billed vs headcount on attendance.
  const onAtt = attendanceHeadcount(i.workers);
  if (!i.invoice) out.push({ id: 'headcount', label: 'Invoice headcount matches attendance', status: 'warn', severity: 'moderate', detail: `No invoice is recorded for ${fmtMonth(month)}. Attendance shows ${onAtt} ${onAtt === 1 ? 'person' : 'people'}.` });
  else if (i.invoice.headcount === onAtt) out.push({ id: 'headcount', label: 'Invoice headcount matches attendance', status: 'pass', severity: 'moderate', detail: `The invoice bills ${i.invoice.headcount} ${i.invoice.headcount === 1 ? 'person' : 'people'} and attendance shows the same.` });
  else if (i.invoice.headcount > onAtt) out.push({ id: 'headcount', label: 'Invoice headcount matches attendance', status: 'fail', severity: 'moderate', detail: `The invoice bills ${i.invoice.headcount} people but attendance shows ${onAtt}. That is ${i.invoice.headcount - onAtt} more than came to site.` });
  else out.push({ id: 'headcount', label: 'Invoice headcount matches attendance', status: 'warn', severity: 'moderate', detail: `Attendance shows ${onAtt} people but the invoice bills ${i.invoice.headcount}. ${onAtt - i.invoice.headcount} on site may not be on the invoice (or on the PF and ESI returns).` });

  // 5 and 6. PF and ESI proof present for the month.
  for (const [kind, id, label] of [['pf_challan', 'pf_proof', 'PF proof for the month'], ['esi_challan', 'esi_proof', 'ESI proof for the month']] as const) {
    const p = proofFor(i.proofs, kind);
    const spec = proofSpec(kind);
    if (held(p)) out.push({ id, label, status: 'pass', severity: 'serious', detail: `${spec.label} received${p?.fileName ? ` (${p.fileName})` : ''}${p?.verifiedBy ? `, verified by ${p.verifiedBy}` : ', not yet verified'}.` });
    else if (p?.status === 'rejected') out.push({ id, label, status: 'fail', severity: 'serious', detail: `${spec.label} was rejected${p.rejectReason ? `: ${p.rejectReason}` : ''}. Ask the contractor for a correct copy.` });
    else out.push({ id, label, status: 'fail', severity: 'serious', detail: `${spec.label} for ${fmtMonth(month)} has not been received.` });
  }

  // 7. The other four proofs.
  const others = PROOF_SPECS.filter((s) => s.kind !== 'pf_challan' && s.kind !== 'esi_challan');
  const lacking = others.filter((s) => !held(proofFor(i.proofs, s.kind)));
  out.push(lacking.length
    ? { id: 'other_proofs', label: 'Other proofs held', status: 'fail', severity: 'moderate', detail: `${lacking.length} of ${others.length} other proofs are not held: ${lacking.map((s) => s.label.toLowerCase()).join(', ')}.` }
    : { id: 'other_proofs', label: 'Other proofs held', status: 'pass', severity: 'moderate', detail: `All ${others.length} other proofs are held.` });

  // 8. PF and ESI codes known.
  const noCode = [!c.pfCode.trim() && 'PF code', !c.esiCode.trim() && 'ESI code'].filter(Boolean) as string[];
  out.push(noCode.length
    ? { id: 'codes', label: 'PF and ESI codes on file', status: 'fail', severity: 'moderate', detail: `Missing: ${noCode.join(' and ')}. Without them the challans cannot be matched to the contractor.` }
    : { id: 'codes', label: 'PF and ESI codes on file', status: 'pass', severity: 'moderate', detail: `PF ${c.pfCode}, ESI ${c.esiCode}.` });

  return out;
}

// ───────────────────────────── risk and advice ─────────────────────────────
export type RiskLevel = 'low' | 'medium' | 'high';
export interface RiskReason { id: CheckId; severity: 'serious' | 'moderate'; text: string }
export interface Risk { level: RiskLevel; reasons: RiskReason[]; serious: number; moderate: number }

/**
 * The rule, in words: HIGH when two or more serious findings exist, or one serious finding together with two or more
 * moderate ones. MEDIUM when there is one serious finding or any moderate finding. LOW when everything passes.
 * Serious means a finding that can put the principal employer on the hook: licence, minimum wage, PF or ESI proof.
 */
export function assessRisk(checks: CheckResult[]): Risk {
  const bad = checks.filter((c) => c.status !== 'pass');
  const serious = bad.filter((c) => c.severity === 'serious');
  const moderate = bad.filter((c) => c.severity === 'moderate');
  const level: RiskLevel = serious.length >= 2 || (serious.length >= 1 && moderate.length >= 2) ? 'high' : serious.length === 1 || moderate.length >= 1 ? 'medium' : 'low';
  return { level, serious: serious.length, moderate: moderate.length, reasons: [...serious, ...moderate].map((c) => ({ id: c.id, severity: c.severity, text: c.detail })) };
}

export interface Advice { advice: 'hold' | 'review' | 'clear'; missing: ProofSpec[]; headline: string; detail: string }
/** Advisory only. A person decides; the decision and the reason are stored with what was advised. */
export function adviseInvoice(checks: CheckResult[], proofs: ProofLike[], month: string): Advice {
  const missing = PROOF_SPECS.filter((s) => !held(proofFor(proofs, s.kind)));
  const seriousFails = checks.filter((c) => c.status !== 'pass' && c.severity === 'serious');
  if (missing.length || seriousFails.length) {
    const parts: string[] = [];
    if (missing.length) parts.push(`${missing.length} ${missing.length === 1 ? 'proof is' : 'proofs are'} missing or rejected (${missing.map((m) => m.label.toLowerCase()).join(', ')})`);
    for (const f of seriousFails) if (f.id === 'min_wage' || f.id === 'licence' || f.id === 'licence_today') parts.push(`${f.label.toLowerCase()} failed`);
    return { advice: 'hold', missing, headline: 'Hold recommended', detail: `For ${fmtMonth(month)}: ${parts.join('; ')}. Pay once they are sorted out. This is advice, you decide.` };
  }
  const moderate = checks.filter((c) => c.status !== 'pass');
  if (moderate.length) return { advice: 'review', missing, headline: 'Review before paying', detail: `All proofs are held, but ${moderate.length} ${moderate.length === 1 ? 'check needs' : 'checks need'} a look: ${moderate.map((m) => m.label.toLowerCase()).join(', ')}.` };
  return { advice: 'clear', missing, headline: 'Looks clear to pay', detail: `All proofs for ${fmtMonth(month)} are held and every check passes.` };
}

// ───────────────────────────── core worker lines ─────────────────────────────
export interface EmployeeForLine {
  id: string;
  firstName: string;
  lastName: string;
  employmentType: string;
  presentDays: number;     // from the core attendance row for the month
  gross: number;           // from the core payslip for the month
}

/**
 * An employee assigned to a contractor becomes a worker line from the CORE records: their days come from attendance
 * and their wage from the payslip, never from a figure typed into this module. One person, one set of numbers.
 * Only an employee whose employment type is 'contract' counts, as the dashboard has it.
 */
export function coreWorkerLine(e: EmployeeForLine, skill: Skill): WorkerLine | null {
  if (e.employmentType !== 'contract') return null;
  const name = `${e.firstName} ${e.lastName}`.trim() || e.firstName;
  return { key: e.id, name, skill, source: 'hr', employeeId: e.id, days: e.presentDays, wagePaid: e.gross };
}
