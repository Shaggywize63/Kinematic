import { z } from 'zod';

// Request validation for Fieldpay (phase 22). The plain sentences ("A band must end above where it starts.", "There
// is a gap between 100% and 120% that no band covers.", "The version dated 2026-11-01 is already in effect…") come
// from the engine and the service, so a screen shows the dashboard's own words, unprefixed.

const uuid = z.string().uuid('Must be an id');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

const band = z.object({
  from: z.number(),
  to: z.number().nullable(),
  rate: z.number(),
});

/**
 * A plan VERSION. `effective_from` is the day it starts, and the service refuses to edit a version already in
 * effect: a figure is derived on read, so editing live rates would re-price months reps were already shown.
 */
export const savePlan = z.object({
  name: z.string().trim().max(120, 'Too long'),
  bands: z.array(band).max(10, 'At most ten bands'),
  min_collection_pct: z.number().optional(),
  clawback_window_days: z.number().optional(),
  note: z.string().trim().max(1000, 'Too long').optional(),
  effective_from: date,
  client_id: uuid.nullable().optional(),
  /** The deliberate override for changing a version that is already in effect. Logged as one. */
  allow_retroactive: z.boolean().optional(),
});

export const acknowledgePlan = z.object({
  employee_id: uuid,
  plan_id: uuid,
  text: z.string().trim().max(4000, 'Too long').optional(),
  method: z.enum(['typed', 'signed', 'uploaded']).optional(),
});
