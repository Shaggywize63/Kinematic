import { z } from 'zod';

// Request validation for the Performance API (phase 14). zod checks TYPES / ranges only; every plain-sentence rule
// whose words the dashboard already has ("Write the objective.", "Weight is a number from 1 to 100.", "Add a short
// comment so the number has context.", "This review is submitted and locked.", "Ask at least 3 people, so the answers
// can be shown without pointing at anyone.", "Write the reason in a sentence (at least 10 characters)...") is applied
// in the service, so the reason the screen shows is the dashboard's own, unprefixed.

const uuid = z.string().uuid('Must be an id');
const isoDate = z.string().max(10, 'Too long');
/**
 * The role the caller is looking as. HRMS is a single master-admin console today and its performance page lets that
 * admin read a review as HR, as the manager or as the employee; engine.ts canEditForm says exactly what a declared
 * role can and cannot do (it can choose which unsubmitted form it edits; it can never unlock a submitted one).
 */
const role = z.enum(['hr', 'manager', 'employee']);
const which = z.enum(['self', 'manager']);
/** A ratings map: the competency name to a whole 1..5. Unknown keys are dropped by the mapper, not refused here. */
const ratings = z.record(z.string().max(120, 'Too long'), z.number());

export const roleQuery = z.object({ role: role.optional() });

// ── cycle ──
export const saveCycleDates = z.object({
  stages: z.array(z.object({
    key: z.enum(['goals', 'self', 'manager', 'calibration', 'results']),
    start: isoDate,
    end: isoDate,
  })).min(1, 'Send the stages').max(5, 'Too many stages'),
});

export const logReminder = z.object({ department_id: uuid.nullish() });

// ── goals ──
const keyResult = z.object({
  id: uuid.optional(),
  title: z.string().max(300, 'Too long'),
  unit: z.string().max(20, 'Too long'),
  start: z.number(),
  target: z.number(),
  current: z.number(),
  weight: z.number(),
});

export const saveGoal = z.object({
  id: uuid.optional(),
  employee_id: uuid,
  title: z.string().max(300, 'Too long'),
  weight: z.number(),
  start_date: isoDate,
  due_date: isoDate,
  note: z.string().max(4000, 'Too long').optional(),
  key_results: z.array(keyResult).max(20, 'Too many key results'),
});

export const addProgress = z.object({
  kr_id: uuid,
  value: z.number(),
  comment: z.string().max(2000, 'Too long'),
});

// ── reviews ──
export const saveReviewDraft = z.object({
  which,
  role,
  ratings: ratings.optional(),
  strengths: z.string().max(4000, 'Too long').optional(),
  development: z.string().max(4000, 'Too long').optional(),
  overall: z.number().nullish(),
});

export const submitReview = z.object({ which, role });

export const requestFeedback = z.object({
  reviewer_ids: z.array(uuid).min(1, 'Choose at least one person').max(8, 'Ask 8 people at most'),
});

export const respondFeedback = z.object({
  ratings,
  comment: z.string().max(4000, 'Too long').optional(),
});

export const moveRating = z.object({
  to: z.number(),
  reason: z.string().max(4000, 'Too long'),
});

// ── 1:1s ──
export const startThread = z.object({
  manager_id: uuid,
  report_id: uuid,
  cadence: z.enum(['weekly', 'fortnightly', 'monthly']),
});

export const addNote = z.object({
  author_role: z.enum(['manager', 'report']),
  text: z.string().max(10_000, 'Too long'),
  private: z.boolean().optional(),
});

export const addAction = z.object({
  text: z.string().max(2000, 'Too long'),
  owner: z.enum(['manager', 'report']),
  due: isoDate.nullish(),
});

export const setActionStatus = z.object({ status: z.enum(['open', 'in_progress', 'done']) });

export const setNextOn = z.object({ date: isoDate });
