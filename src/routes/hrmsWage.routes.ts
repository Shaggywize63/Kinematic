/**
 * HRMS phase 17 (Wage access on the server) — mounted by hrms.routes.ts at /api/v1/hrms/wage, so it sits behind
 * requireAuth + requireHrmsAccess and inherits the phase 1 rules: master admin only (never while impersonating), the
 * caller's own org with client_id NULL (X-Client-Id ignored), no-store, 1 MB bodies, 503 HRMS_NOT_READY while the
 * tables are missing, and HRMS's own error handler.
 *
 *   GET    bootstrap                { policy, requests, standings, summary, log, today, server_time }
 *   GET    standing/:employeeId     one person's whole arithmetic, so a screen can show the figures
 *   POST   policy                   save the policy -> policy
 *   POST   requests                 a person asks to draw { employee_id, amount, note? } -> request
 *   POST   requests/:id/cancel      the person takes their own waiting request back -> request
 *   POST   requests/:id/decline     { reason } -> request
 *   POST   requests/:id/approve     { remark? } -> { request, loan_id }
 *
 * WHAT IS NOT IN ANY BODY: how much is available, and which month is being drawn from. Both are worked out here from
 * the core payslip, attendance, loan and pay-run rows — and the approval RE-WORKS them, because a request that was
 * fine when it was raised can stop being fine (a new loan, days lost, another approval in between). An approval that
 * took the available figure from the request would be an approval the requester had really made.
 *
 * An approval creates a real ADVANCE in hrms_loans through payroll's own createLoan, so it is validated exactly as
 * any other loan is, and the next payroll run recovers it in one deduction.
 *
 * Nothing is seeded but the POLICY, once, from the product's own defaults: a policy has to exist before anyone can
 * ask. The requests start empty, because a request is a real person asking for their own money.
 *
 * Refusals are 400 VALIDATION carrying the DASHBOARD's own sentence, unprefixed ("Enter a share from 1 to 100.", "The
 * smallest request is ₹500.", "Use multiples of ₹100.", "₹6,000 is more than the ₹4,300 available now.", "Nothing is
 * available to draw right now.", "On notice. Wage access is for people who are staying.", "Give the person a reason,
 * in a few words.", "Only a waiting request can be approved."), 404 NOT_FOUND ("That request no longer exists.",
 * "This person was not found."), 503 HRMS_NOT_READY.
 */
import { Router, Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { AppError } from '../utils';
import { scopeOf, UUID_RE } from '../services/hrms/scope';
import { parse } from '../services/hrms/schemas';
import {
  approveRequest as approveSchema, declineRequest as declineSchema, savePolicy as savePolicySchema,
  submitRequest as submitSchema,
} from '../services/hrms/wage/schemas';
import * as wage from '../services/hrms/wage/wage.service';

const router = Router();

const idParam = (req: Request, name = 'id') => {
  const id = req.params[name];
  if (!UUID_RE.test(id)) throw new AppError(400, 'Invalid id', 'VALIDATION');
  return id;
};
const body = (req: Request) => req.body ?? {};

router.get('/bootstrap', asyncHandler(async (req: Request, res: Response) => {
  res.json(await wage.wageBootstrap(scopeOf(req)));
}));

router.get('/standing/:employeeId', asyncHandler(async (req: Request, res: Response) => {
  res.json(await wage.standing(scopeOf(req), idParam(req, 'employeeId')));
}));

router.post('/policy', asyncHandler(async (req: Request, res: Response) => {
  const p = parse(savePolicySchema, body(req));
  res.json(await wage.savePolicy(scopeOf(req), {
    maxSharePct: p.max_share_pct,
    monthlyRequestLimit: p.monthly_request_limit,
    fee: p.fee,
    minTenureMonths: p.min_tenure_months,
    eligibleTypes: p.eligible_types,
    minAmount: p.min_amount,
  }));
}));

router.post('/requests', asyncHandler(async (req: Request, res: Response) => {
  const { employee_id, amount, note } = parse(submitSchema, body(req));
  res.json(await wage.submitRequest(scopeOf(req), employee_id, amount, note));
}));

router.post('/requests/:id/cancel', asyncHandler(async (req: Request, res: Response) => {
  res.json(await wage.cancelRequest(scopeOf(req), idParam(req)));
}));

router.post('/requests/:id/decline', asyncHandler(async (req: Request, res: Response) => {
  const { reason } = parse(declineSchema, body(req));
  res.json(await wage.declineRequest(scopeOf(req), idParam(req), reason));
}));

router.post('/requests/:id/approve', asyncHandler(async (req: Request, res: Response) => {
  const { remark } = parse(approveSchema, body(req));
  res.json(await wage.approveRequest(scopeOf(req), idParam(req), remark));
}));

export default router;
