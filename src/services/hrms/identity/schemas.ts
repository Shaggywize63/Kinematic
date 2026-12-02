import { z } from 'zod';

// Request validation for the HRMS ↔ field-force identity link. zod checks shapes; the sentences a screen shows
// ("That login is already linked to …", "Say why the login is being unlinked.", "Choose a location for the new
// records.") come from the service, unprefixed.

const uuid = z.string().uuid('Must be an id');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

/** Confirm one link. Both ids are required: there is no "link by email" endpoint, because that is the guess. */
export const confirmLink = z.object({
  employee_id: uuid,
  user_id: uuid,
});

export const unlink = z.object({
  reason: z.string().trim().max(500, 'Too long').optional(),
});

/**
 * Bring logins across as employee records.
 *
 * The four org-structure ids are REQUIRED. They cannot be taken from a user profile — a legal entity, a site, a
 * department and a designation are an org structure, and inventing them would put invented reporting lines into
 * payroll. `employment_type` and `status` default in the service; `join_date` falls back to the login's own joining
 * date when it has one.
 */
export const createFromLogins = z.object({
  user_ids: z.array(uuid).min(1, 'Pick at least one login.').max(500, 'At most 500 at a time.'),
  entity_id: uuid,
  location_id: uuid,
  department_id: uuid,
  designation_id: uuid,
  employment_type: z.enum(['permanent', 'fixed_term', 'contract', 'intern', 'daily_wage']).optional(),
  status: z.enum(['onboarding', 'active']).optional(),
  join_date: date.optional(),
});
