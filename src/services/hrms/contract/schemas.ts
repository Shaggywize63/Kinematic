import { z } from 'zod';

// Request validation for the Contract labour API (phase 16). zod checks TYPES / ranges only; the plain-sentence rules
// whose words the dashboard already has ("Enter a file name, for example wage-statement-oct.pdf.", "Say why it is
// rejected, in a few words.", "Enter a whole number of people, 0 to 500.", "Say why the invoice is on hold, in a few
// words.", "The checks advised against this. Say why you are clearing it, in a few words.") are applied in the
// service, so the reason the screen shows is the dashboard's own, unprefixed.
//
// NOTE what is NOT in a body here: `advisory`. The server computes what the checks advised and stores that. A caller
// who could declare it could skip the reason that clearing against advice demands — see contract/engine.ts.

const uuid = z.string().uuid('Must be an id');
const month = z.string().regex(/^\d{4}-\d{2}$/, 'Month is YYYY-MM');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date is YYYY-MM-DD');
const skill = z.enum(['unskilled', 'semi_skilled', 'skilled']);
const proofKind = z.enum(['wage_payment', 'pf_challan', 'esi_challan', 'wage_register', 'attendance_register', 'licence_copy']);

export const saveContractor = z.object({
  id: uuid.optional(),
  name: z.string().max(200, 'Too long'),
  licence_no: z.string().max(80, 'Too long').optional(),
  licence_from: date.nullish(),
  licence_to: date.nullish(),
  site: z.string().max(160, 'Too long').optional(),
  location_id: uuid.nullish(),
  state: z.string().max(80, 'Too long').optional(),
  pf_code: z.string().max(60, 'Too long').optional(),
  esi_code: z.string().max(60, 'Too long').optional(),
  monthly_invoice: z.number(),
  contact: z.string().max(160, 'Too long').optional(),
});

export const saveWorker = z.object({
  id: uuid.optional(),
  contractor_id: uuid,
  name: z.string().max(200, 'Too long'),
  skill,
});

/** Days present and the wage the proof shows, for one worker in one month. */
export const setWorkerMonth = z.object({
  month,
  days: z.number(),
  wage_paid: z.number(),
});

export const saveAssignment = z.object({
  employee_id: uuid,
  contractor_id: uuid,
  skill,
});

export const saveInvoice = z.object({
  id: uuid.optional(),
  contractor_id: uuid,
  month,
  amount: z.number(),
  headcount: z.number(),
  reference: z.string().max(120, 'Too long').optional(),
});

export const setHeadcount = z.object({ headcount: z.number() });

export const submitProof = z.object({
  contractor_id: uuid,
  month,
  kind: proofKind,
  file_name: z.string().max(200, 'Too long'),
});

export const rejectProof = z.object({ reason: z.string().max(1000, 'Too long') });

export const decideInvoice = z.object({
  contractor_id: uuid,
  month,
  decision: z.enum(['cleared', 'hold']),
  reason: z.string().max(2000, 'Too long').optional(),
  contractor_reply: z.string().max(2000, 'Too long').optional(),
});
