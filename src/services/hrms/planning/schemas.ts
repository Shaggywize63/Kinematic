import { z } from 'zod';

// Request validation for the Workforce planning API (phase 15). zod checks TYPES / ranges only; the plain-sentence
// rules whose words the dashboard already has ("Planned headcount is a whole number from 0 to 999.", "The plan already
// has a line for this department and location.", "Average CTC: between ₹1 lakh and ₹2 crore a year.", "The three
// starting scenarios stay. Edit their numbers instead.") are applied in the service, so the reason the screen shows is
// the dashboard's own, unprefixed.

const uuid = z.string().uuid('Must be an id');
const month = z.string().regex(/^\d{4}-\d{2}$/, 'Month is YYYY-MM');

/** The grid saves every edited cell in one call, as the dashboard's savePlanCells does. */
export const savePlanCells = z.object({
  changes: z.array(z.object({
    line_id: uuid,
    month,
    value: z.number(),
  })).min(1, 'Nothing to save').max(600, 'Too many cells at once'),
});

export const addPlanLine = z.object({ department_id: uuid, location_id: uuid });

export const setAvgCtc = z.object({ department_id: uuid, value: z.number() });

export const setOpenStartMonth = z.object({ month });

export const saveScenario = z.object({
  id: uuid.optional(),
  name: z.string().max(160, 'Too long'),
  hires_per_month: z.number(),
  attrition_pct: z.number(),
  avg_ctc: z.number(),
  note: z.string().max(2000, 'Too long').optional(),
});
