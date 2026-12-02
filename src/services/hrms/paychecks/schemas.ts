import { z } from 'zod';

// Request validation for the pay-run checks (phase 20).
//
// NOTE WHAT THE REVIEW BODY CARRIES AND WHY: the `signature` is the figures the reviewer was looking at. The service
// refuses a review whose signature does not match the finding as it stands now — a screen open while the run was
// recomputed would send a stale one, and its approval must not be accepted for numbers it never saw.

export const reviewFinding = z.object({
  finding_id: z.string().trim().min(1, 'Which finding?').max(200, 'Too long'),
  signature: z.string().trim().max(500, 'Too long').optional(),
  note: z.string().trim().max(1000, 'Too long').optional(),
});

export const unreviewFinding = z.object({
  finding_id: z.string().trim().min(1, 'Which finding?').max(200, 'Too long'),
});
