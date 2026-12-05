// HRMS phase 18: VERIFIED ONBOARDING — the pure rules, ported from the dashboard's lib/hrms/workforce/verifyEngine.ts
// with the same words, so a case decided here reads exactly as a case decided in the browser did.
//
// READ THIS FIRST. The FORMAT checks below are real: a PAN shape, an Aadhaar Verhoeff checksum, an IFSC, an account
// number, a UAN. Everything after the format check — "the registry says the name on this PAN is X", "the bank
// confirmed the holder", "EPFO has a UAN for this person", "the university confirmed the degree" — is a SIMULATION
// answered from the small canned books at the bottom of this file. Nothing is sent to the income-tax department,
// UIDAI, a bank, EPFO, a university or a past employer.
//
// That is why `runCheck` is reached through a PROVIDER (see provider.ts) rather than called directly by the service,
// and why every result records which provider produced it. When a verification vendor is contracted, a second
// provider implements the same interface and the record, the consents, the readiness rules and the audit trail do not
// change. A result produced here is stamped `provider: 'simulation'` for the life of the row; it is never relabelled.
//
// Pure functions: no database, no network, no clock beyond what the caller passes in.

export type StepKey = 'pan' | 'aadhaar' | 'bank' | 'uan' | 'education' | 'employer';
export type StepStatus = 'not_started' | 'in_progress' | 'verified' | 'mismatch' | 'failed';

export const SIMULATION_LABEL = 'Simulated response. Nothing was sent to an external registry.';

export const STEP_ORDER: StepKey[] = ['pan', 'aadhaar', 'bank', 'uan', 'education', 'employer'];
/** These four must be verified (or accepted with a reason) before a person is cleared to join. */
export const MANDATORY: StepKey[] = ['pan', 'aadhaar', 'bank', 'uan'];

const STEP_SET = new Set<string>(STEP_ORDER);
export const isStepKey = (v: unknown): v is StepKey => typeof v === 'string' && STEP_SET.has(v);

export interface StepMeta { label: string; short: string; check: string; why: string; keep: string }
export const STEP_META: Record<StepKey, StepMeta> = {
  pan: { label: 'PAN check', short: 'PAN', check: 'that the PAN is well formed and that the name on it matches your offer letter', why: 'to deduct income tax at the right rate', keep: 'with your employee file while you work here; deleted within 30 days if you do not join' },
  aadhaar: { label: 'Aadhaar check', short: 'Aadhaar', check: 'that the Aadhaar number is well formed and active', why: 'to link your UAN and to confirm who you are', keep: 'as its last four digits only, with your employee file. The full number is never stored' },
  bank: { label: 'Bank account check', short: 'Bank', check: 'that the account number and IFSC are valid and the account holder name matches yours', why: 'to pay your salary into the right account', keep: 'with your employee file while you work here; deleted within 30 days if you do not join' },
  uan: { label: 'UAN lookup or generation', short: 'UAN', check: 'whether you already have a provident fund UAN, or to create one', why: 'to deposit your provident fund', keep: 'with your employee file for the statutory period' },
  education: { label: 'Education check', short: 'Education', check: 'that the institution confirms your degree and year', why: 'because the role asks for it', keep: 'for one year if you do not join, or with your file if you do (indicative)' },
  employer: { label: 'Previous employer check', short: 'Employer', check: 'that your last employer confirms your role and dates of service', why: 'because the role asks for experience', keep: 'for one year if you do not join, or with your file if you do (indicative)' },
};

/**
 * The sentence a joiner is shown and agrees to, per step. The service stores it VERBATIM on the consent row, because
 * this wording will be reworded and the record must keep saying what a particular person agreed to.
 */
export const consentLine = (k: StepKey): string => {
  const m = STEP_META[k];
  return `We check ${m.check}, ${m.why}. We keep the result ${m.keep}.`;
};

// ───────────────────────────── format checks ─────────────────────────────
// Ported from the dashboard's lib/hrms/validators.ts. These are the real ones.
export interface Check { ok: boolean; message?: string }
const OK: Check = { ok: true };
const bad = (message: string): Check => ({ ok: false, message });
const clean = (v: string) => v.replace(/\s+/g, '').toUpperCase();

export function checkPan(v: string): Check {
  const s = clean(v);
  if (!s) return bad('PAN is required');
  return /^[A-Z]{3}[ABCFGHLJPTK][A-Z][0-9]{4}[A-Z]$/.test(s) ? OK : bad('PAN looks like ABCDE1234F');
}

// Verhoeff checksum, which every Aadhaar number carries in its last digit.
const D = [[0,1,2,3,4,5,6,7,8,9],[1,2,3,4,0,6,7,8,9,5],[2,3,4,0,1,7,8,9,5,6],[3,4,0,1,2,8,9,5,6,7],[4,0,1,2,3,9,5,6,7,8],[5,9,8,7,6,0,4,3,2,1],[6,5,9,8,7,1,0,4,3,2],[7,6,5,9,8,2,1,0,4,3],[8,7,6,5,9,3,2,1,0,4],[9,8,7,6,5,4,3,2,1,0]];
const P = [[0,1,2,3,4,5,6,7,8,9],[1,5,7,6,2,8,3,0,9,4],[5,8,0,3,7,9,6,1,4,2],[8,9,1,6,0,4,3,5,2,7],[9,4,5,3,1,2,6,8,7,0],[4,2,8,6,5,7,3,9,0,1],[2,7,9,3,8,0,6,4,1,5],[7,0,4,6,9,1,3,2,5,8]];
export function verhoeff(num: string): boolean {
  let c = 0;
  const rev = num.split('').reverse().map(Number);
  for (let i = 0; i < rev.length; i++) c = D[c]![P[i % 8]![rev[i]!]!]!;
  return c === 0;
}
export function checkAadhaar(v: string): Check {
  const s = v.replace(/\s+/g, '');
  if (!s) return bad('Aadhaar number is required');
  if (!/^[2-9][0-9]{11}$/.test(s)) return bad('Aadhaar is 12 digits and does not start with 0 or 1');
  return verhoeff(s) ? OK : bad('This Aadhaar number fails its checksum');
}
/** A checksum-valid 12 digit number, for the canned "deactivated" case and for tests. */
export function sampleAadhaar(seed: number): string {
  const body = String((seed * 2654435761) % 10000000000).padStart(10, '0');
  const base = String(2 + (seed % 8)) + body;
  for (let d = 0; d <= 9; d++) { if (verhoeff(base + d)) return base + d; }
  return `${base}0`;
}
export function checkUan(v: string): Check {
  const s = v.replace(/\s+/g, '');
  if (!s) return bad('UAN is required');
  return /^[0-9]{12}$/.test(s) ? OK : bad('UAN is 12 digits');
}
export function checkIfsc(v: string): Check {
  const s = clean(v);
  if (!s) return bad('IFSC is required');
  return /^[A-Z]{4}0[A-Z0-9]{6}$/.test(s) ? OK : bad('IFSC looks like HDFC0001234');
}
export function checkAccount(v: string): Check {
  const s = v.replace(/\s+/g, '');
  if (!s) return bad('Account number is required');
  return /^[0-9]{9,18}$/.test(s) ? OK : bad('Account number is 9 to 18 digits');
}

// ───────────────────────────── dates ─────────────────────────────
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** `2026-10-31` -> `31 Oct 2026`, the dashboard's own fmtDate, so the evidence sentences read identically. */
export function fmtDate(iso?: string | null): string {
  if (!iso) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) return String(iso);
  const month = MONTHS[Number(m[2]) - 1] ?? m[2];
  return `${Number(m[3])} ${month} ${m[1]}`;
}

// ───────────────────────────── name matching ─────────────────────────────
const HONORIFICS = new Set(['MR', 'MRS', 'MS', 'MISS', 'DR', 'SHRI', 'SMT', 'SRI', 'KUMARI']);
export function nameTokens(s: string): string[] {
  return s.toUpperCase().replace(/[.,'()]/g, ' ').split(/\s+/).filter((t) => t && !HONORIFICS.has(t));
}
export function levenshtein(a: string, b: string): number {
  const dp: number[] = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j]!;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length]!;
}

export type NameMatch = 'match' | 'close' | 'different';
/**
 * Same words in any order is a match. Spelling a letter or two apart, or initials in place of first names, is close.
 * Anything else is different. The caller shows both names either way, and a person decides — the engine never
 * silently accepts a near-miss, because the near-miss is exactly where a wrong bank account hides.
 */
export function compareNames(a: string, b: string): NameMatch {
  const ta = nameTokens(a);
  const tb = nameTokens(b);
  if (!ta.length || !tb.length) return 'different';
  const key = (t: string[]) => [...t].sort().join(' ');
  if (key(ta) === key(tb)) return 'match';
  if (levenshtein(key(ta).replace(/ /g, ''), key(tb).replace(/ /g, '')) <= 2) return 'close';
  const full = (t: string[]) => t.filter((x) => x.length > 1);
  const initials = (t: string[]) => t.filter((x) => x.length === 1);
  const fa = full(ta);
  const fb = full(tb);
  if (fa.some((t) => fb.includes(t))) {
    const restA = fa.filter((t) => !fb.includes(t));
    const restB = fb.filter((t) => !fa.includes(t));
    const coveredB = restB.every((t) => initials(ta).some((i) => t.startsWith(i)));
    const coveredA = restA.every((t) => initials(tb).some((i) => t.startsWith(i)));
    if (coveredA && coveredB) return 'close';
  }
  return 'different';
}

// ───────────────────────────── the canned registries ─────────────────────────────
// These live in CODE, not in the database: a verified case in the database must always be a real check someone ran,
// never a fixture. They exist so the simulation is repeatable — the same input always gives the same answer — and so
// the planted cases (a different spelling on a PAN, an account in initials) can be demonstrated.
export const PAN_BOOK: Record<string, string> = {
  AJRPB4412K: 'ADITYA BHAT',
  BQMPB7781L: 'SHREYA BANERJI',
  CKTPD3390H: 'RAHUL DESHMUKH',
};
export const AADHAAR_DEACTIVATED: string[] = [sampleAadhaar(99)];
export const BANK_NAMES: Record<string, string> = { HDFC: 'HDFC Bank', ICIC: 'ICICI Bank', SBIN: 'State Bank of India', UTIB: 'Axis Bank', KKBK: 'Kotak Mahindra Bank' };
export const BANK_BOOK: Record<string, string> = { '50100234567890': 'R S DESHMUKH' };
export const UAN_BOOK: Record<string, { name: string; seeded: boolean; employer: string }> = {
  '100412345678': { name: 'RAHUL DESHMUKH', seeded: true, employer: 'Sahyadri Auto Components' },
  '100987654321': { name: 'ADITYA BHAT', seeded: false, employer: 'Lumen Software Pvt Ltd' },
};
export const INSTITUTIONS = ['VISVESVARAYA TECHNOLOGICAL UNIVERSITY', 'UNIVERSITY OF CALCUTTA', 'SAVITRIBAI PHULE PUNE UNIVERSITY', 'UNIVERSITY OF DELHI', 'UNIVERSITY OF MUMBAI'];
export const EMPLOYER_BOOK: Record<string, { from: string; to: string }> = {
  'LUMEN SOFTWARE PVT LTD': { from: '2022-07-01', to: '2026-10-31' },
  'KAPOOR AND ASSOCIATES': { from: '2023-02-01', to: '2026-09-30' },
  'SAHYADRI AUTO COMPONENTS': { from: '2020-06-01', to: '2026-10-15' },
};
const normOrg = (s: string) => s.toUpperCase().replace(/&/g, ' AND ').replace(/[.,]/g, ' ').replace(/\s+/g, ' ').trim();

/** A repeatable, made-up UAN for the "generate" path: the same person always gets the same one. */
export function generateUan(seed: string): string {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) { h ^= seed.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  const body = String(h).padStart(10, '0').slice(-10);
  return `10${body}`;
}

// ───────────────────────────── running a check ─────────────────────────────
export interface VerifyInputs {
  pan: string;
  bankAccount: string;
  ifsc: string;
  accountHolder: string;
  uan: string;                  // blank means "generate one"
  degree: string;
  institution: string;
  gradYear: string;
  employerName: string;
  employerFrom: string;
  employerTo: string;
  employerEmail: string;
}

export interface Compare { label: string; ours: string; theirs: string }
export interface CaseResults { bankName?: string; uan?: string; uanStatus?: 'generated' | 'activated' | 'aadhaar_seeded' }

export interface RunRequest {
  key: StepKey;
  name: string;               // the name on the offer letter
  inputs: VerifyInputs;
  aadhaar?: string;           // the full number: used for this one check, NEVER stored
  runsSoFar: number;
}
export interface RunResult {
  status: StepStatus;
  evidence: string;
  compare?: Compare;
  aadhaarLast4?: string;
  results?: CaseResults;
}

const failed = (evidence: string): RunResult => ({ status: 'failed', evidence });
const nameResult = (label: string, ours: string, theirs: string, okText: string): RunResult => {
  const m = compareNames(ours, theirs);
  if (m === 'match') return { status: 'verified', evidence: okText };
  return {
    status: 'mismatch',
    evidence: m === 'close' ? `${label} is close but not the same: "${theirs}" against "${ours}".` : `${label} is different: "${theirs}" against "${ours}".`,
    compare: { label, ours, theirs },
  };
};

/**
 * The SIMULATED check. Called only through the simulation provider (provider.ts) — the service never calls it
 * directly, so the provider is the one seam a vendor replaces.
 */
export function runCheck(r: RunRequest): RunResult {
  const i = r.inputs;
  switch (r.key) {
    case 'pan': {
      const pan = i.pan.replace(/\s+/g, '').toUpperCase();
      const v = checkPan(pan);
      if (!v.ok) return failed(`PAN format is wrong: ${v.message}`);
      if (pan[3] !== 'P') return failed(`${pan} is not an individual's PAN (the fourth letter is ${pan[3]}).`);
      const holder = PAN_BOOK[pan];
      if (!holder) return failed(`${pan} was not found in the simulated registry.`);
      return nameResult('Name on PAN', r.name, holder, `PAN ${pan} is active. Name on PAN, ${holder}, matches the offer letter.`);
    }
    case 'aadhaar': {
      const full = (r.aadhaar ?? '').replace(/\s+/g, '');
      const v = checkAadhaar(full);
      if (!v.ok) return failed(`Aadhaar number not accepted: ${v.message}`);
      const last4 = full.slice(-4);
      if (AADHAAR_DEACTIVATED.includes(full)) return { status: 'failed', evidence: `The number ending ${last4} is reported as deactivated.`, aadhaarLast4: last4 };
      return { status: 'verified', evidence: `The number passes its checksum and is active. Only the last four digits (${last4}) are kept.`, aadhaarLast4: last4 };
    }
    case 'bank': {
      const ifsc = i.ifsc.replace(/\s+/g, '').toUpperCase();
      const acct = i.bankAccount.replace(/\s+/g, '');
      const a = checkAccount(acct);
      if (!a.ok) return failed(`Account number not accepted: ${a.message}`);
      const f = checkIfsc(ifsc);
      if (!f.ok) return failed(`IFSC not accepted: ${f.message}`);
      const bankName = BANK_NAMES[ifsc.slice(0, 4)];
      if (!bankName) return failed(`IFSC ${ifsc} was not found in the simulated bank list.`);
      if (acct.endsWith('0000')) return failed(`The account ending ${acct.slice(-4)} is reported as closed.`);
      const holder = BANK_BOOK[acct] ?? i.accountHolder.toUpperCase();
      const res = nameResult('Account holder', r.name, holder, `Penny-drop (simulated) reached ${bankName}, account ending ${acct.slice(-4)}. Holder, ${holder}, matches.`);
      return { ...res, results: { bankName } };
    }
    case 'uan': {
      const uan = i.uan.replace(/\s+/g, '');
      if (!uan) {
        const made = generateUan(`${r.name}|${i.pan}`);
        return { status: 'verified', evidence: `No earlier UAN. A sample UAN, ${made}, was generated. A real UAN is issued by EPFO when the person is registered.`, results: { uan: made, uanStatus: 'generated' } };
      }
      const v = checkUan(uan);
      if (!v.ok) return failed(`UAN not accepted: ${v.message}`);
      const hit = UAN_BOOK[uan];
      if (!hit) return failed(`UAN ${uan} was not found in the simulated registry. Check the number or leave it blank to generate one.`);
      const m = compareNames(r.name, hit.name);
      if (m !== 'match') return { status: 'mismatch', evidence: `The name on the UAN, ${hit.name}, differs from the offer letter.`, compare: { label: 'Name on UAN', ours: r.name, theirs: hit.name }, results: { uan, uanStatus: hit.seeded ? 'aadhaar_seeded' : 'activated' } };
      return { status: 'verified', evidence: `UAN ${uan} is active, last employer ${hit.employer}. ${hit.seeded ? 'It is linked to Aadhaar.' : 'It is not yet linked to Aadhaar: seed it before the first PF return.'}`, results: { uan, uanStatus: hit.seeded ? 'aadhaar_seeded' : 'activated' } };
    }
    case 'education': {
      const inst = i.institution.trim();
      const year = Number(i.gradYear);
      if (!i.degree.trim() || !inst) return failed('Enter the degree and the institution first.');
      if (!Number.isInteger(year) || year < 1980 || year > 2026) return failed('Enter a graduation year between 1980 and 2026.');
      if (r.runsSoFar < 1) return { status: 'in_progress', evidence: `Request sent to ${inst} (simulated). Real replies take days; check again to see this one.` };
      if (!INSTITUTIONS.includes(inst.toUpperCase())) return failed(`${inst} is not in the simulated list, so the degree could not be confirmed.`);
      return { status: 'verified', evidence: `${inst} confirmed ${i.degree.trim()}, ${year} (simulated).` };
    }
    case 'employer': {
      const org = normOrg(i.employerName);
      if (!org) return failed('Enter the previous employer first.');
      if (!i.employerFrom || !i.employerTo) return failed('Enter the dates of service first.');
      if (r.runsSoFar < 1) return { status: 'in_progress', evidence: `Request sent to ${i.employerName.trim()} (simulated). Real replies take days; check again to see this one.` };
      const hit = EMPLOYER_BOOK[org];
      if (!hit) return failed(`${i.employerName.trim()} did not reply in the simulation, so the service could not be confirmed.`);
      const off = (a: string, b: string) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000;
      if (off(hit.from, i.employerFrom) > 31 || off(hit.to, i.employerTo) > 31) {
        return {
          status: 'mismatch',
          evidence: `Service dates differ. The person says ${fmtDate(i.employerFrom)} to ${fmtDate(i.employerTo)}; the employer says ${fmtDate(hit.from)} to ${fmtDate(hit.to)}.`,
          compare: { label: 'Service dates', ours: `${fmtDate(i.employerFrom)} to ${fmtDate(i.employerTo)}`, theirs: `${fmtDate(hit.from)} to ${fmtDate(hit.to)}` },
        };
      }
      return { status: 'verified', evidence: `${i.employerName.trim()} confirmed service from ${fmtDate(hit.from)} to ${fmtDate(hit.to)} (simulated).` };
    }
  }
}

// ───────────────────────────── readiness ─────────────────────────────
/** The step shape readiness reasons over — the API's own, not a database row. */
export interface StepState {
  status: StepStatus;
  evidence?: string | null;
  compare?: Compare | null;
  accepted?: { by: string; on: string; reason: string } | null;
  correction?: { note: string; by: string; on: string } | null;
}

/** A step counts as done when it is verified, or a mismatch that HR accepted with a reason. */
export const stepDone = (s?: StepState | null): boolean =>
  !!s && (s.status === 'verified' || (s.status === 'mismatch' && !!s.accepted));

export interface Blocker { key: StepKey; label: string; why: string }
export interface Readiness {
  pct: number;
  mandatoryDone: number;
  mandatoryTotal: number;
  doneCount: number;
  blocking: Blocker[];
  optionalPending: Blocker[];
  canClear: boolean;
}

function blockerFor(key: StepKey, s?: StepState | null): Blocker {
  const label = STEP_META[key].label;
  switch (s?.status) {
    case 'in_progress': return { key, label, why: 'Waiting for the reply. Check again.' };
    case 'mismatch': return { key, label, why: s.correction ? `Mismatch. Correction requested on ${fmtDate(s.correction.on)}; re-run once it arrives.` : `Mismatch (${s.compare?.label ?? 'a detail'}). Accept it with a reason or request a correction.` };
    case 'failed': return { key, label, why: `Failed. ${s.evidence ?? ''}`.trim() };
    default: return { key, label, why: 'Not started.' };
  }
}

/**
 * Whether this case may be cleared. THE SERVER'S ANSWER, not the browser's: the clear endpoint recomputes this from
 * the step rows at the moment of clearing, so a tab that was open while a bank check failed cannot clear anyone.
 */
export function readiness(steps: Partial<Record<StepKey, StepState>>): Readiness {
  const mandatoryDone = MANDATORY.filter((k) => stepDone(steps[k])).length;
  const blocking = MANDATORY.filter((k) => !stepDone(steps[k])).map((k) => blockerFor(k, steps[k]));
  const optionalPending = STEP_ORDER.filter((k) => !MANDATORY.includes(k) && !stepDone(steps[k])).map((k) => blockerFor(k, steps[k]));
  return {
    pct: Math.round((mandatoryDone / MANDATORY.length) * 100),
    mandatoryDone,
    mandatoryTotal: MANDATORY.length,
    doneCount: STEP_ORDER.filter((k) => stepDone(steps[k])).length,
    blocking,
    optionalPending,
    canClear: blocking.length === 0,
  };
}

/** Show an Aadhaar as the last four only. */
export const aadhaarShown = (last4?: string | null): string => (last4 ? `XXXX XXXX ${last4}` : 'Not collected');

export const STATUS_LABEL: Record<StepStatus, string> = { not_started: 'Not started', in_progress: 'In progress', verified: 'Verified', mismatch: 'Mismatch', failed: 'Failed' };
