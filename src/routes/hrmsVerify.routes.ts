/**
 * HRMS phase 18 (Verified onboarding on the server) — mounted by hrms.routes.ts at /api/v1/hrms/verify, so it sits
 * behind requireAuth + requireHrmsAccess and inherits the phase 1 rules: master admin only (never while
 * impersonating), the caller's own org with client_id NULL (X-Client-Id ignored), no-store, 1 MB bodies, 503
 * HRMS_NOT_READY while the tables are missing, and HRMS's own error handler.
 *
 *   GET    bootstrap                 { cases, log, meta, provider, simulation_notice, today, server_time }
 *   GET    cases/:id                 one case with its six steps and its readiness
 *   GET    cases/:id/consents        the consent records, text verbatim as it was shown
 *   POST   cases                     open a case -> case
 *   PATCH  cases/:id                 edit details -> case  (changing a checked value RESETS that check)
 *   POST   cases/:id/run             run one check { step, aadhaar?, consent_by?, consent_method? } -> case
 *   POST   cases/:id/accept          accept a mismatch { step, reason } -> case
 *   POST   cases/:id/correction      ask for a correction { step, note } -> case
 *   POST   cases/:id/clear           clear to join { write_to_employee? } -> case
 *   POST   cases/:id/reopen          lift a clearance { reason } -> case
 *   POST   cases/:id/forget          delete the identity documents, keep the history { reason? } -> case
 *   DELETE cases/:id                 delete the case { reason? } -> { deleted, id }
 *
 * THE EXTERNAL CHECKS ARE SIMULATED and every response says so: each step carries `provider` and `simulated`, and the
 * bootstrap carries `simulation_notice`. There is no verification vendor contracted — the format checks (PAN shape,
 * Aadhaar checksum, IFSC, account number, UAN) are real, the registry replies are not. See
 * services/hrms/verify/provider.ts for the one seam a vendor drops into; nothing else changes when one does.
 *
 * WHAT IS NOT IN ANY RESPONSE: a PAN, a bank account number or a UAN in clear. Reads return masks
 * (`pan_masked`, `bank_account_masked`, `uan_masked`) and `aadhaar_shown` ("XXXX XXXX 5678"). There is deliberately
 * no reveal endpoint here: the core employee record has one, behind the access log, and a pre-joiner's documents do
 * not need a second way out.
 *
 * WHAT IS NOT IN ANY BODY: whether the case may be cleared. `POST clear` recomputes readiness from the step rows at
 * the moment of the call, so a tab left open while the bank check failed cannot clear anyone.
 *
 * The full Aadhaar number may be sent ONCE, as `aadhaar` on a run of the aadhaar step. It is checked and discarded;
 * only its last four digits are stored. No endpoint returns it and no column holds it.
 *
 * Refusals are 400 VALIDATION carrying the DASHBOARD's own sentence, unprefixed ("Record the person's consent before
 * the PAN check.", "Only a mismatch can be accepted.", "Give a reason for accepting the mismatch.", "PAN check:
 * Mismatch (Name on PAN). Accept it with a reason or request a correction."), 404 NOT_FOUND ("That case no longer
 * exists.", "That check is not part of this case."), 503 HRMS_NOT_READY.
 */
import { Router, Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { AppError } from '../utils';
import { scopeOf, UUID_RE } from '../services/hrms/scope';
import { parse } from '../services/hrms/schemas';
import {
  acceptStep as acceptSchema, clearCase as clearSchema, createCase as createSchema,
  requestCorrection as correctionSchema, runStep as runSchema, updateCase as updateSchema,
} from '../services/hrms/verify/schemas';
import * as verify from '../services/hrms/verify/verify.service';

const router = Router();

const idParam = (req: Request, name = 'id') => {
  const id = req.params[name];
  if (!UUID_RE.test(id)) throw new AppError(400, 'Invalid id', 'VALIDATION');
  return id;
};
const body = (req: Request) => req.body ?? {};
const reasonOf = (req: Request): string => {
  const v = (body(req) as { reason?: unknown }).reason;
  const s = typeof v === 'string' ? v.trim() : '';
  if (s.length > 1000) throw new AppError(400, 'reason: Too long', 'VALIDATION');
  return s;
};

router.get('/bootstrap', asyncHandler(async (req: Request, res: Response) => {
  res.json(await verify.verifyBootstrap(scopeOf(req)));
}));

router.get('/cases/:id', asyncHandler(async (req: Request, res: Response) => {
  res.json(await verify.getCase(scopeOf(req), idParam(req)));
}));

router.get('/cases/:id/consents', asyncHandler(async (req: Request, res: Response) => {
  res.json({ consents: await verify.listConsents(scopeOf(req), idParam(req)) });
}));

router.post('/cases', asyncHandler(async (req: Request, res: Response) => {
  res.json(await verify.createCase(scopeOf(req), parse(createSchema, body(req))));
}));

router.patch('/cases/:id', asyncHandler(async (req: Request, res: Response) => {
  res.json(await verify.updateCase(scopeOf(req), idParam(req), parse(updateSchema, body(req))));
}));

router.post('/cases/:id/run', asyncHandler(async (req: Request, res: Response) => {
  res.json(await verify.runStep(scopeOf(req), idParam(req), parse(runSchema, body(req))));
}));

router.post('/cases/:id/accept', asyncHandler(async (req: Request, res: Response) => {
  res.json(await verify.acceptStep(scopeOf(req), idParam(req), parse(acceptSchema, body(req))));
}));

router.post('/cases/:id/correction', asyncHandler(async (req: Request, res: Response) => {
  res.json(await verify.requestCorrection(scopeOf(req), idParam(req), parse(correctionSchema, body(req))));
}));

router.post('/cases/:id/clear', asyncHandler(async (req: Request, res: Response) => {
  const p = parse(clearSchema, body(req));
  res.json(await verify.clearCase(scopeOf(req), idParam(req), { writeToEmployee: p.write_to_employee !== false }));
}));

router.post('/cases/:id/reopen', asyncHandler(async (req: Request, res: Response) => {
  res.json(await verify.reopenCase(scopeOf(req), idParam(req), reasonOf(req)));
}));

router.post('/cases/:id/forget', asyncHandler(async (req: Request, res: Response) => {
  res.json(await verify.forgetDocuments(scopeOf(req), idParam(req), reasonOf(req)));
}));

router.delete('/cases/:id', asyncHandler(async (req: Request, res: Response) => {
  res.json(await verify.deleteCase(scopeOf(req), idParam(req), reasonOf(req)));
}));

export default router;
