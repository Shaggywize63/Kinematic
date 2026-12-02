import { z } from 'zod';
import { STEP_ORDER } from './engine';

// Request validation for the Verified onboarding API (phase 18). zod checks TYPES / shapes only; the plain-sentence
// rules ("Enter the degree and the institution first.", "PAN format is wrong: …", "Give a reason for accepting the
// mismatch.", "Four checks must pass before anyone can be cleared.") come from the engine and the service, so the
// reason a screen shows is the dashboard's own wording, unprefixed.
//
// THE AADHAAR FIELD IS THE ONE TO UNDERSTAND. `aadhaar` on `runStep` is the full 12-digit number. It is accepted for
// that one request, passed to the provider, and the only thing stored is its last four digits. There is no schema
// here that writes it to a case, because there is no column it could go in.

const uuid = z.string().uuid('Must be an id');
const step = z.enum(STEP_ORDER as [typeof STEP_ORDER[number], ...typeof STEP_ORDER[number][]]);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const optText = (max: number) => z.string().trim().max(max, 'Too long').optional();

/** The identity documents and the education / employer details a case is created with. All optional: a case is often
 *  opened with a name and a join date, and the documents arrive afterwards. */
const caseFields = {
  name: z.string().trim().min(1, 'Name is required').max(200, 'Too long'),
  role: optText(200),
  join_date: date,
  employee_id: uuid.optional(),
  pan: optText(20),
  bank_account: optText(30),
  ifsc: optText(20),
  account_holder: optText(200),
  uan: optText(20),
  degree: optText(200),
  institution: optText(200),
  grad_year: z.string().trim().regex(/^(\d{4})?$/, 'Enter a four-digit year').optional(),
  employer_name: optText(200),
  employer_from: z.union([date, z.literal('')]).optional(),
  employer_to: z.union([date, z.literal('')]).optional(),
  employer_email: optText(320),
};

export const createCase = z.object(caseFields);

/** Everything but the name and join date is optional on an edit; the name cannot be blanked. */
export const updateCase = z.object({
  ...caseFields,
  name: z.string().trim().min(1, 'Name is required').max(200, 'Too long').optional(),
  join_date: date.optional(),
}).partial();

/**
 * Run one check. `consent_by` is who accepted the consent line for this step — required the FIRST time a step runs,
 * because a check with no recorded consent is the thing this module exists to prevent. `aadhaar` is the full number,
 * used for this request only.
 */
export const runStep = z.object({
  step,
  aadhaar: z.string().trim().max(20, 'Too long').optional(),
  consent_by: optText(200),
  consent_method: z.enum(['typed', 'uploaded', 'signed']).optional(),
});

/**
 * Accept a mismatch. The reason is REQUIRED — an override with no reason is not an override, it is a gap — but the
 * refusal comes from the SERVICE, unprefixed ("Give a reason for accepting the mismatch."), rather than from zod,
 * which would prefix it with the field path. zod only bounds the length here.
 */
export const acceptStep = z.object({
  step,
  reason: z.string().trim().max(1000, 'Too long').optional(),
});

/** Same division of labour: the service refuses a blank note with "Say what needs correcting." */
export const requestCorrection = z.object({
  step,
  note: z.string().trim().max(1000, 'Too long').optional(),
});

/** Clear the person to join. Nothing about readiness is in the body: the server recomputes it from the step rows. */
export const clearCase = z.object({
  write_to_employee: z.boolean().optional(),
});
