import { z } from 'zod';

// Request validation for the HRMS ↔ field-force attendance bridge (phase 21).
//
// NOTE WHAT IS NOT IN THE ACCEPT BODY: the figures. They are derived on the server from the field-force rows at the
// moment of accepting, so a screen that was open while a rep's check-out came in cannot write a stale month into
// payroll. The body carries the month and the one DECISION the server cannot make.

/**
 * `unaccounted` is optional in the SHAPE and required in the SERVICE whenever the month has unaccounted days — the
 * refusal then names how many there are and lists the choices, which is more useful than "field required".
 *
 * A day nobody recorded is not evidence of absence, so there is deliberately no default: each option changes
 * someone's pay, and the person choosing has their name on the log line.
 *
 *   lop         — treat as loss of pay
 *   present     — treat as present
 *   paid_leave  — treat as paid leave
 *   weekly_off  — treat as a weekly off
 *   leave_out   — leave them out of the figures, so the month's parts do not add up to its length and payroll pays
 *                 only for what is evidenced (the right answer while somebody chases the missing check-ins)
 */
export const acceptAttendance = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use a month like 2026-11.'),
  unaccounted: z.enum(['lop', 'present', 'paid_leave', 'weekly_off', 'leave_out']).optional(),
  note: z.string().trim().max(500, 'Too long').optional(),
});

// ─────────────────────── phase 25: leave, unified on HRMS ───────────────────────
// The "say why it counts as nothing" refusal lives in the service, so the sentence a person reads is the same one
// the database CHECK enforces.
export const saveLeaveMap = z.object({
  ffm_leave_type_id: z.string().uuid('Not a valid leave type id'),
  hrms_leave_type_id: z.string().uuid('Not a valid leave type id').nullish(),
  excluded_reason: z.string().trim().max(1000, 'Too long').nullish(),
});
