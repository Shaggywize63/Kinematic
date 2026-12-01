import { z } from 'zod';

// Request validation for the Recruitment API (phase 13). zod checks TYPES / ranges only; every plain-sentence rule whose
// words the dashboard already has ("Give the opening a title.", "Headcount is a whole number from 1 to 50.", "Enter the
// first and last name, letters only.", "Choose a reason code before rejecting...", "Mark the offer accepted first...")
// is applied in the service, so the reason the screen shows is the dashboard's own, unprefixed. That is why the text
// fields below are generous and mostly optional here.

const uuid = z.string().uuid('Must be an id');
const stage = z.enum(['applied', 'screen', 'interview', 'offer', 'hired', 'rejected']);
const source = z.enum(['referral', 'job_board', 'agency', 'campus', 'linkedin']);
const rejectCode = z.enum([
  'skills_gap', 'experience_gap', 'compensation', 'notice_period', 'withdrew', 'no_response', 'role_closed', 'failed_checks',
]);

// NO `plan` FIELD ANY MORE. Phase 13 took the approved-seats figure from the request, because workforce planning lived
// only in the browser. Phase 15 put the plan on the server, so the approved-seats check reads it from
// hrms_planning_lines itself (planning.service → approvedFor) and a caller cannot declare it. A browser still running
// the old build keeps sending `plan`; zod strips unknown keys, so it is ignored rather than rejected and there is no
// flag day — the server's own figure is used from the moment this ships.

export const saveOpening = z.object({
  id: uuid.optional(),
  title: z.string().max(160, 'Too long'),
  department_id: uuid.nullish(),
  location_id: uuid.nullish(),
  designation_id: uuid.nullish(),
  hiring_manager_id: uuid.nullish(),
  headcount: z.number(),
  band_min: z.number(),
  band_max: z.number(),
});

export const submitOpening = z.object({ note: z.string().max(1000, 'Too long').optional() });

export const decideOpening = z.object({
  decision: z.enum(['approve', 'reject']),
  note: z.string().max(1000, 'Too long').optional(),
});

export const holdOpening = z.object({ reason: z.string().max(1000, 'Too long').optional() });

export const resumeOpening = z.object({});

export const addCandidate = z.object({
  opening_id: uuid,
  name: z.string().max(160, 'Too long'),
  email: z.string().max(254, 'Too long'),
  mobile: z.string().max(20, 'Too long'),
  source,
  experience_years: z.number(),
  expected_ctc: z.number(),
  notice_days: z.number(),
});

export const moveCandidate = z.object({
  to: stage,
  reason: rejectCode.optional(),
  note: z.string().max(1000, 'Too long').optional(),
});

export const setNotes = z.object({ notes: z.string().max(10_000, 'Too long') });

export const addScorecard = z.object({
  round: z.string().max(120, 'Too long'),
  interviewer_id: uuid.nullish(),
  ratings: z.array(z.object({
    competency: z.string().min(1, 'Name the competency').max(120, 'Too long'),
    rating: z.number(),
    comment: z.string().max(2000, 'Too long').optional(),
  })).max(40, 'Too many ratings'),
  summary: z.string().max(4000, 'Too long').optional(),
});

export const saveOffer = z.object({
  ctc: z.number(),
  joining_date: z.string().max(10, 'Too long'),
  structure_id: uuid.nullish(),
});

export const decideOffer = z.object({ decision: z.enum(['accepted', 'declined']) });

/**
 * Conversion. The EMPLOYEE is created by the existing lifecycle path (the dashboard's startOnboarding, already
 * server-wired), so this call records the conversion against the candidate and fills the seat; `employee_id` is the
 * employee that path produced. dob / gender are NOT stored here — they belong to the employee record.
 */
export const convertCandidate = z.object({
  employee_id: uuid,
  dob: z.string().max(10, 'Too long'),
  gender: z.enum(['male', 'female', 'other']),
});
