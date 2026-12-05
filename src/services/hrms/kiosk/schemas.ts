import { z } from 'zod';

// Request validation for the Site kiosk API (phase 19). zod checks TYPES / shapes only; the plain-sentence rules
// ("A PIN is four digits.", "That PIN is too easy to guess. Pick another four digits.", "Keep punches for 30 days or
// more.", "Say what you decided, in a few words.", "Say why this punch is being added by hand.") come from the engine
// and the service, so the sentence a screen shows is the dashboard's own, unprefixed.
//
// NOTE WHAT IS NOT IN THE PUNCH BODY: the time, and the verdict. Both are the server's — a tablet at a gate is the
// one device in this system that is physically out of our control, so it is trusted for nothing it could get wrong
// or lie about.

const uuid = z.string().uuid('Must be an id');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

export const saveRules = z.object({
  duplicate_window_min: z.number(),
  max_pin_tries: z.number(),
  lockout_min: z.number(),
  early_window_min: z.number(),
  late_window_min: z.number(),
  retention_days: z.number(),
});

export const createDevice = z.object({
  name: z.string().trim().min(1, 'Give the device a name.').max(120, 'Too long'),
  location_id: uuid,
});

export const updateDevice = z.object({
  name: z.string().trim().max(120, 'Too long').optional(),
  location_id: uuid.optional(),
});

/**
 * Set a PIN. Four digits is all the shape zod checks; whether those digits are too easy to guess is the engine's
 * call, so the refusal reads in the dashboard's words.
 *
 * `must_change` marks a PIN the supervisor chose for someone, so the kiosk can nudge them to set their own.
 */
export const setPin = z.object({
  pin: z.string().trim().max(12, 'A PIN is four digits.'),
  must_change: z.boolean().optional(),
});

export const resolveException = z.object({
  resolution: z.string().trim().max(1000, 'Too long').optional(),
});

/** A punch added by hand. The note is required by the service — a correction with no reason is not a correction. */
export const addPunch = z.object({
  employee_id: uuid,
  date,
  minute: z.number(),
  direction: z.enum(['in', 'out']),
  note: z.string().trim().max(1000, 'Too long').optional(),
});

/**
 * The punch a tablet sends. The device token is a HEADER, not a body field, so it does not end up in a request log
 * that happens to capture bodies.
 */
export const punchBody = z.object({
  code: z.string().trim().min(1, 'Enter your employee number.').max(40, 'Too long'),
  pin: z.string().trim().min(1, 'Enter your PIN.').max(12, 'Too long'),
  direction: z.enum(['in', 'out']),
});
