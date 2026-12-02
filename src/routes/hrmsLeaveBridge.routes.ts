/**
 * HRMS phase 25 (Leave, unified on HRMS) — mounted by hrms.routes.ts at /api/v1/hrms/leave-bridge, behind
 * requireAuth + requireHrmsAccess.
 *
 *   GET  map                           every field-force leave type, what it counts as, and a SUGGESTED match
 *   PUT  map                           record what one type counts as (or, with a reason, that it counts as nothing)
 *   GET  leave?year=                   the review list: everyone with a linked login
 *   GET  leave/:employeeId?year=       one person's year, derived, with what could not be attributed
 *   POST leave/:employeeId/accept      write hrms_leave_balances.taken from the approved requests
 *   GET  log                           the trail (?limit=, max 500)
 *
 * FIELD FORCE STAYS THE CAPTURE SURFACE. Nothing here writes to `leave_requests`, `leave_types`, `leave_balances` or
 * `holidays` — reps keep applying in the app and supervisors keep approving. This reads those requests and derives
 * what payroll's paid-leave figure rests on (`hrms_leave_balances.taken`), and a human accepts it.
 *
 * ACCEPT IS REFUSED (400 UNMAPPED_LEAVE) while any field-force leave type has no HRMS entitlement set. Those are
 * approved days of leave nobody has decided the meaning of; writing the rest and leaving them out would understate
 * somebody's leave in the one place that is invisible until the payslip.
 *
 * THE MAP IS NEVER GUESSED. GET map SUGGESTS a match by code then name, and flags where the two systems disagree
 * about whether the leave is paid — exactly the case where an obvious code match is the wrong answer. Only PUT map
 * writes.
 *
 * Refusals: 400 VALIDATION, 400 UNMAPPED_LEAVE, 404 NOT_FOUND, 503 HRMS_NOT_READY.
 */
import { Router, Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { AppError } from '../utils';
import { scopeOf, UUID_RE } from '../services/hrms/scope';
import { parse } from '../services/hrms/schemas';
import { saveLeaveMap } from '../services/hrms/bridge/schemas';
import * as bridge from '../services/hrms/bridge/leaveBridge.service';

const router = Router();

const idParam = (req: Request, name = 'employeeId'): string => {
  const id = req.params[name];
  if (!UUID_RE.test(id)) throw new AppError(400, 'Invalid id', 'VALIDATION');
  return id;
};
const yearOf = (req: Request): number =>
  (req.query.year === undefined ? bridge.defaultYear() : bridge.checkYear(req.query.year));
const body = (req: Request) => req.body ?? {};

// ── the type map ─────────────────────────────────────────────────────────────
router.get('/map', asyncHandler(async (req: Request, res: Response) => {
  res.json(await bridge.suggestions(scopeOf(req)));
}));

router.put('/map', asyncHandler(async (req: Request, res: Response) => {
  const b = parse(saveLeaveMap, body(req));
  res.json(await bridge.saveMap(scopeOf(req), b));
}));

// ── derive ───────────────────────────────────────────────────────────────────
router.get('/leave', asyncHandler(async (req: Request, res: Response) => {
  res.json(await bridge.deriveAll(scopeOf(req), yearOf(req)));
}));

router.get('/leave/:employeeId', asyncHandler(async (req: Request, res: Response) => {
  res.json(await bridge.derive(scopeOf(req), idParam(req), yearOf(req)));
}));

// ── accept ───────────────────────────────────────────────────────────────────
router.post('/leave/:employeeId/accept', asyncHandler(async (req: Request, res: Response) => {
  const year = body(req).year === undefined ? yearOf(req) : bridge.checkYear(body(req).year);
  res.json(await bridge.accept(scopeOf(req), idParam(req), year));
}));

router.get('/log', asyncHandler(async (req: Request, res: Response) => {
  res.json({ log: await bridge.listLog(scopeOf(req), Number(req.query.limit ?? 200)) });
}));

export default router;
