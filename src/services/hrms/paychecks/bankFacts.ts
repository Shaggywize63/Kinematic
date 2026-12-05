import crypto from 'crypto';
import { db, fetchAll, must, scoped, type HrmsScope } from '../scope';
import type { Row } from '../payroll/common';
import { readBank } from '../model';
import { maskAccountNumber } from '../../../lib/hrmsCrypto';
import type { BankFact, BankFacts } from './engine';

// HRMS phase 20: the ONE place in the pay-check path that reads real bank details, and the narrowest one I could make.
//
// WHY AN EXCEPTION IS NEEDED AT ALL. The payroll loader is deliberate about this: "Nothing is decrypted: payroll
// needs to know whether a PAN / bank account is on file, never its value" (payroll/inputs.service.ts). It maps
// `bank: r.bank_enc ? BANK_ON_FILE : undefined` — a placeholder. That is right for computing pay, and it stays right.
//
// But two of the ten pay-run checks cannot be done on a placeholder:
//
//   * "the same bank account on two employees" — the single most useful fraud and typo check in a payroll run, and
//     it is a comparison between two people's account numbers;
//   * "the account number or IFSC does not look valid" — a format check on the value itself, which is what stops a
//     bank file failing on payday.
//
// WHAT THIS MODULE DOES ABOUT IT. It decrypts in memory, derives the two facts the checks need, and returns neither
// the number nor anything that can be turned back into it:
//
//   * `accountKey` — HMAC-SHA256 of the normalised account number under a per-process random key. It is only ever
//     compared with another key from the SAME call, which is all the duplicate check needs. The key is generated per
//     process and never stored, so a hash from one run cannot be matched against a hash from another, a log, or a
//     rainbow table of account numbers.
//   * `accountMasked` — what a finding may show (••••••7890).
//   * `accountValid` / `ifscValid` — the format verdicts, as booleans.
//
// The plaintext exists only inside the loop below and is never returned, logged, or put in the HrmsDb the rest of the
// engine sees. The IFSC is a public branch code, not a secret, so it comes through as it is.
//
// An account that cannot be decrypted (a rotated key, a corrupt row) is reported as `unreadable` rather than silently
// dropped: a bank account nobody can read is itself a finding on payday.

/**
 * Per-process, per-start random key. Deliberately NOT derived from HRMS_DATA_KEY and deliberately not stable: these
 * hashes are for one comparison inside one call, and a stable key would turn them into a lookup table for account
 * numbers.
 */
const COMPARE_KEY = crypto.randomBytes(32);

const ACCOUNT_RE = /^[0-9]{9,18}$/;
const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;

const hashAccount = (account: string): string =>
  crypto.createHmac('sha256', COMPARE_KEY).update(account, 'utf8').digest('hex');

/**
 * The bank facts for a set of employees, for the two checks that need them.
 *
 * `employeeIds` is the people in the run being checked — never "everyone", so a check of one run does not touch
 * every bank record in the company.
 */
export async function loadBankFacts(s: HrmsScope, employeeIds: string[]): Promise<BankFacts> {
  const facts: BankFacts = new Map();
  const wanted = [...new Set(employeeIds)].filter(Boolean);
  if (!wanted.length) return facts;

  // Only the two columns needed. `id` is required because readBank binds the payload to the employee's own context.
  const rows = await fetchAll<Row>((from, to) => scoped(db().from('hrms_employees').select('id,bank_enc'), s)
    .in('id', wanted).is('deleted_at', null).order('id', { ascending: true }).range(from, to));

  for (const row of rows) {
    const id = String(row.id);
    if (!row.bank_enc) {
      facts.set(id, { present: false, accountKey: null, accountMasked: null, ifsc: '', accountValid: false, ifscValid: false });
      continue;
    }
    const bank = readBank(row);
    if (!bank) {
      // On file, but not readable with the current key. Say so; do not pretend it is absent.
      facts.set(id, { present: true, accountKey: null, accountMasked: null, ifsc: '', accountValid: false, ifscValid: false, unreadable: true });
      continue;
    }
    const account = String(bank.accountNumber ?? '').replace(/\s+/g, '');
    const ifsc = String(bank.ifsc ?? '').replace(/\s+/g, '').toUpperCase();
    facts.set(id, {
      present: !!account || !!ifsc,
      accountKey: account ? hashAccount(account) : null,
      accountMasked: account ? maskAccountNumber(account) : null,
      ifsc,
      accountValid: ACCOUNT_RE.test(account),
      ifscValid: IFSC_RE.test(ifsc),
    });
    // `account` goes out of scope here. It is not returned, stored or logged.
  }

  // An employee with no row at all (deleted between the run and the check) is simply absent from the map; the engine
  // treats a missing fact as "no bank on file", which is the safe reading for a payment check.
  return facts;
}

/** For tests and for a single-employee check: the same derivation from an already-decrypted tuple. */
export function factFrom(bank: { accountNumber?: string; ifsc?: string } | null): BankFact {
  if (!bank) return { present: false, accountKey: null, accountMasked: null, ifsc: '', accountValid: false, ifscValid: false };
  const account = String(bank.accountNumber ?? '').replace(/\s+/g, '');
  const ifsc = String(bank.ifsc ?? '').replace(/\s+/g, '').toUpperCase();
  return {
    present: !!account || !!ifsc,
    accountKey: account ? hashAccount(account) : null,
    accountMasked: account ? maskAccountNumber(account) : null,
    ifsc,
    accountValid: ACCOUNT_RE.test(account),
    ifscValid: IFSC_RE.test(ifsc),
  };
}
