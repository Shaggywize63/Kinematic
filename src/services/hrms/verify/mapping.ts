// HRMS phase 18: row <-> API shapes for verified onboarding, and the one place identity documents are sealed and
// unsealed.
//
// THE RULE THIS FILE ENFORCES. A PAN, a bank account and a UAN never leave this module in clear:
//   - going in,  `sealCaseFields` encrypts them with `encryptField` under a context bound to THIS case
//     (`<case id>:verify:pan` and friends), so a payload lifted from one case cannot be decrypted as another's;
//   - coming out, `caseOut` returns MASKS (`XXXXXX412K`, `••••••7890`, `XXXXXXXX5678`) — never the number;
//   - the plaintext is produced only by `openInputs`, which the service calls inside the one request that runs a
//     check, and on clearance, when the values are re-sealed into the core employee record under ITS context.
//
// THE FULL AADHAAR HAS NO MAPPING AT ALL, in either direction. It arrives in the body of a run request, is passed
// straight to the provider, and the only thing that comes back to be stored is `aadhaar_last4`. There is no column
// for the rest of it and no code here that could write one.

import { decryptField, encryptField, maskAccountNumber, maskPan } from '../../../lib/hrmsCrypto';
import type { Row } from '../payroll/common';
import {
  STEP_ORDER, aadhaarShown, readiness, type CaseResults, type Readiness, type StepKey, type StepState, type VerifyInputs,
} from './engine';
import { isLiveProvider, providerById } from './provider';

// ───────────────────────────── encryption contexts ─────────────────────────────
// Case-bound, and distinct from the employee contexts in hrms/model.ts, so a verify payload and an employee payload
// are not interchangeable even for the same person.
export const vPanContext = (caseId: string) => `${caseId}:verify:pan`;
export const vBankContext = (caseId: string) => `${caseId}:verify:bank`;
export const vUanContext = (caseId: string) => `${caseId}:verify:uan`;

export interface BankTuple { account: string; ifsc: string; holder: string }

/** The sealed columns for a case, from plaintext inputs. A blank value seals to null rather than to an empty payload. */
export function sealCaseFields(caseId: string, p: { pan?: string; bank?: BankTuple; uan?: string }): Row {
  const cols: Row = {};
  if (p.pan !== undefined) {
    const pan = p.pan.replace(/\s+/g, '').toUpperCase();
    cols.pan_enc = pan ? encryptField(pan, vPanContext(caseId)) : null;
  }
  if (p.bank !== undefined) {
    const account = p.bank.account.replace(/\s+/g, '');
    const ifsc = p.bank.ifsc.replace(/\s+/g, '').toUpperCase();
    const holder = p.bank.holder.trim();
    cols.bank_enc = account || ifsc || holder
      ? encryptField(JSON.stringify({ account, ifsc, holder } satisfies BankTuple), vBankContext(caseId))
      : null;
  }
  if (p.uan !== undefined) {
    const uan = p.uan.replace(/\s+/g, '');
    cols.uan_enc = uan ? encryptField(uan, vUanContext(caseId)) : null;
  }
  return cols;
}

export const readPan = (row: Row): string => decryptField(row.pan_enc as string | null, vPanContext(String(row.id))) ?? '';
export const readUan = (row: Row): string => decryptField(row.uan_enc as string | null, vUanContext(String(row.id))) ?? '';
export function readBank(row: Row): BankTuple {
  const json = decryptField(row.bank_enc as string | null, vBankContext(String(row.id)));
  if (!json) return { account: '', ifsc: '', holder: '' };
  try {
    const b = JSON.parse(json) as Partial<BankTuple>;
    return { account: String(b.account ?? ''), ifsc: String(b.ifsc ?? ''), holder: String(b.holder ?? '') };
  } catch {
    return { account: '', ifsc: '', holder: '' };
  }
}

/**
 * The PLAINTEXT inputs a check needs. Called only from the run path and from clearance — never from a read that
 * answers an API request. An unreadable payload (a rotated key, a corrupt row) comes back blank, so the format check
 * refuses it with its own message instead of this throwing somewhere unhelpful.
 */
export function openInputs(row: Row): VerifyInputs {
  const bank = readBank(row);
  return {
    pan: readPan(row),
    bankAccount: bank.account,
    ifsc: bank.ifsc,
    accountHolder: bank.holder || String(row.name ?? ''),
    uan: readUan(row),
    degree: String(row.degree ?? ''),
    institution: String(row.institution ?? ''),
    gradYear: String(row.grad_year ?? ''),
    employerName: String(row.employer_name ?? ''),
    employerFrom: row.employer_from ? String(row.employer_from).slice(0, 10) : '',
    employerTo: row.employer_to ? String(row.employer_to).slice(0, 10) : '',
    employerEmail: String(row.employer_email ?? ''),
  };
}

// ───────────────────────────── steps ─────────────────────────────
const UAN_MASK = (uan: string) => (uan ? `XXXXXXXX${uan.slice(-4)}` : '');

export const stepOut = (row: Row) => ({
  step: String(row.step) as StepKey,
  status: String(row.status),
  evidence: (row.evidence as string | null) ?? null,
  // Where the result came from. `simulated: true` is the honest half of every row we can produce today.
  provider: String(row.provider ?? 'simulation'),
  provider_label: providerById(String(row.provider ?? 'simulation'))?.label ?? String(row.provider ?? 'simulation'),
  simulated: !isLiveProvider(row.provider as string | null),
  provider_ref: (row.provider_ref as string | null) ?? null,
  ran_at: (row.ran_at as string | null) ?? null,
  ran_by: (row.ran_by as string | null) ?? null,
  runs: Number(row.runs ?? 0),
  consent_at: (row.consent_at as string | null) ?? null,
  compare: row.compare_label
    ? { label: String(row.compare_label), ours: String(row.compare_ours ?? ''), theirs: String(row.compare_theirs ?? '') }
    : null,
  accepted: row.accepted_by
    ? { by: String(row.accepted_by), on: String(row.accepted_on).slice(0, 10), reason: String(row.accepted_reason ?? '') }
    : null,
  correction: row.correction_note
    ? { note: String(row.correction_note), by: String(row.correction_by ?? ''), on: String(row.correction_on).slice(0, 10) }
    : null,
});

/** The readiness engine's view of a step row. */
const stepState = (row: Row): StepState => ({
  status: String(row.status) as StepState['status'],
  evidence: (row.evidence as string | null) ?? null,
  compare: row.compare_label ? { label: String(row.compare_label), ours: String(row.compare_ours ?? ''), theirs: String(row.compare_theirs ?? '') } : null,
  accepted: row.accepted_by ? { by: String(row.accepted_by), on: String(row.accepted_on).slice(0, 10), reason: String(row.accepted_reason ?? '') } : null,
  correction: row.correction_note ? { note: String(row.correction_note), by: String(row.correction_by ?? ''), on: String(row.correction_on).slice(0, 10) } : null,
});

export function stepStates(rows: Row[]): Partial<Record<StepKey, StepState>> {
  const out: Partial<Record<StepKey, StepState>> = {};
  for (const r of rows) out[String(r.step) as StepKey] = stepState(r);
  return out;
}

export const caseReadiness = (steps: Row[]): Readiness => readiness(stepStates(steps));

// ───────────────────────────── cases ─────────────────────────────
/**
 * A case as the API returns it. The identity documents are MASKS: `pan_masked`, `bank_account_masked`, `uan_masked`.
 * The Aadhaar is `aadhaar_shown` — four digits behind XXXX XXXX, which is all that was ever stored.
 *
 * `*_on_file` flags let a form say "a PAN is on file" without the mask having to be parsed, which is what made the
 * dashboard's validators special-case masked values in the first place.
 */
export function caseOut(row: Row, steps: Row[] = []) {
  const pan = readPan(row);
  const bank = readBank(row);
  const uan = readUan(row);
  const ordered = STEP_ORDER
    .map((k) => steps.find((s) => String(s.step) === k))
    .filter((s): s is Row => !!s)
    .map(stepOut);
  return {
    id: String(row.id),
    employee_id: (row.employee_id as string | null) ?? null,
    name: String(row.name ?? ''),
    role: String(row.role ?? ''),
    join_date: row.join_date ? String(row.join_date).slice(0, 10) : null,

    aadhaar_last4: (row.aadhaar_last4 as string | null) ?? null,
    aadhaar_shown: aadhaarShown(row.aadhaar_last4 as string | null),

    pan_masked: pan ? maskPan(pan) : null,
    pan_on_file: !!row.pan_enc,
    bank_account_masked: bank.account ? maskAccountNumber(bank.account) : null,
    bank_ifsc: bank.ifsc || null,          // a branch code, not a secret: shown as typed
    bank_holder: bank.holder || null,      // a name, already on the offer letter
    bank_on_file: !!row.bank_enc,
    uan_masked: uan ? UAN_MASK(uan) : null,
    uan_on_file: !!row.uan_enc,

    degree: String(row.degree ?? ''),
    institution: String(row.institution ?? ''),
    grad_year: String(row.grad_year ?? ''),
    employer_name: String(row.employer_name ?? ''),
    employer_from: row.employer_from ? String(row.employer_from).slice(0, 10) : '',
    employer_to: row.employer_to ? String(row.employer_to).slice(0, 10) : '',
    employer_email: String(row.employer_email ?? ''),

    results: {
      bankName: (row.bank_name as string | null) ?? undefined,
      uan: uan ? UAN_MASK(uan) : undefined,
      uanStatus: (row.uan_status as CaseResults['uanStatus']) ?? undefined,
    } satisfies CaseResults,

    cleared: row.cleared_by
      ? { by: String(row.cleared_by), on: String(row.cleared_on).slice(0, 10), wroteToEmployee: !!row.wrote_to_employee }
      : null,

    steps: ordered,
    readiness: caseReadiness(steps),
    created_at: (row.created_at as string | null) ?? null,
    updated_at: (row.updated_at as string | null) ?? null,
  };
}

export const consentOut = (row: Row) => ({
  id: String(row.id),
  case_id: String(row.case_id),
  step: String(row.step),
  text: String(row.text ?? ''),
  accepted_by: String(row.accepted_by ?? ''),
  accepted_at: (row.accepted_at as string | null) ?? null,
  method: String(row.method ?? 'typed'),
});

export const logOut = (row: Row) => ({
  id: String(row.id),
  case_id: (row.case_id as string | null) ?? null,
  at: (row.at as string | null) ?? null,
  by: String(row.by_name ?? ''),
  action: String(row.action ?? ''),
  detail: (row.detail as string | null) ?? null,
});
