/**
 * HRMS SELF-SERVICE — what a person may see about THEMSELVES. Mounted at /api/v1/my/hrms behind requireAuth ONLY.
 *
 *   GET bootstrap?month=YYYY-MM   everything an app's home screen needs, in one call
 *   GET profile                   my employment record, PAN and bank MASKED
 *   GET attendance?month=YYYY-MM  the payroll figures accepted for me, beside my own check-ins day by day
 *   GET payslips                  my finalised payslips, newest first
 *   GET payslips/:id              one payslip with its lines
 *   GET leave                     my HRMS leave balances
 *
 * ── Why this is NOT under /api/v1/hrms ───────────────────────────────────────
 *
 * Everything under /api/v1/hrms is master-admin only (middleware/hrmsAccess), because that surface holds PANs, bank
 * accounts and salaries for a whole company. A field rep is not an admin, and must never be made one to see their
 * own payslip. So this is a separate mount with its own, tighter rule.
 *
 * ── The four rules ───────────────────────────────────────────────────────────
 *
 * 1. THE PERSON IS RESOLVED FROM THE TOKEN, NEVER FROM A PARAMETER. There is no `employee_id` anywhere in this
 *    module's paths or bodies. The signed-in user is mapped to their employment record through the identity link
 *    (hrms_employees.user_id, unique per org), and every query is filtered on that record. An endpoint here that
 *    accepted an id would be a way to read a colleague's payslip.
 *
 * 2. NO PLAINTEXT IDENTITY DOCUMENTS, EVEN THEIR OWN. PAN and bank account come back masked. The person already
 *    knows their own numbers, so sending them in full buys nothing and adds a place to leak them — a screenshot in a
 *    support chat, a logged response body, a shared phone. The admin reveal path, behind the access log, stays the
 *    only way a full value leaves this system.
 *
 * 3. ONLY A FINAL PAYSLIP. A payslip from a `draft` or `computed` run is still subject to wholesale recomputation.
 *    Showing one would have people arguing about a number the company has not decided, and would make a later
 *    correction look like a cut. Only `frozen` and `paid` runs are visible, and a payslip id from any other run is a
 *    404 in the same words as a colleague's id, so neither existence nor state leaks.
 *
 * 4. AN UNLINKED LOGIN GETS A SENTENCE, NOT A BLANK SCREEN: 404 NOT_LINKED, "Your login is not linked to an employee
 *    record yet. Ask HR to link it." A blank page of zeroes would read as "you have no attendance and no pay".
 *
 * Responses are no-store: a payslip must not sit in a shared phone's HTTP cache.
 */
import { Router, Request, Response } from 'express';
import { perRouteLimit } from '../middleware/security';
import { asyncHandler } from '../utils/asyncHandler';
import { AppError } from '../utils';
import { scopeOf } from '../services/hrms/scope';
import * as self from '../services/hrms/self/self.service';

const router = Router();

// This is a person's own data on their own phone: generous enough for an app that refreshes, bounded all the same.
router.use(perRouteLimit({ windowMs: 60_000, max: 120, skip: () => process.env.NODE_ENV === 'test' }));

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

const monthOf = (req: Request): string | undefined => {
  const raw = String((req.query.month ?? '') || '').trim();
  if (!raw) return undefined;
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(raw)) throw new AppError(400, 'Use a month like 2026-11.', 'VALIDATION');
  return raw;
};

router.get('/bootstrap', asyncHandler(async (req: Request, res: Response) => {
  res.json(await self.bootstrap(scopeOf(req), monthOf(req)));
}));

router.get('/profile', asyncHandler(async (req: Request, res: Response) => {
  res.json(await self.profile(scopeOf(req)));
}));

router.get('/attendance', asyncHandler(async (req: Request, res: Response) => {
  res.json(await self.attendance(scopeOf(req), monthOf(req)));
}));

router.get('/payslips', asyncHandler(async (req: Request, res: Response) => {
  res.json(await self.payslips(scopeOf(req)));
}));

router.get('/payslips/:id', asyncHandler(async (req: Request, res: Response) => {
  // No UUID guard that answers differently from a wrong-owner id: both are "that payslip was not found".
  res.json(await self.payslip(scopeOf(req), String(req.params.id)));
}));

router.get('/leave', asyncHandler(async (req: Request, res: Response) => {
  res.json(await self.leave(scopeOf(req)));
}));

export default router;
