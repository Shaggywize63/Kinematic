/**
 * HRMS phase 16 (Contract labour on the server) — mounted by hrms.routes.ts at /api/v1/hrms/contract, so it sits
 * behind requireAuth + requireHrmsAccess and inherits the phase 1 rules: master admin only (never while
 * impersonating), the caller's own org with client_id NULL (X-Client-Id ignored), no-store, 1 MB bodies, 503
 * HRMS_NOT_READY while the tables are missing, and HRMS's own error handler.
 *
 *   GET    bootstrap                      { contractors, workers, assignments, invoices, proofs, decisions, log, today }
 *   GET    assessment?contractor_id=&month=   the SERVER's checks, risk level and advice for one contractor-month
 *
 *   POST   contractors                    create or edit -> contractor
 *   POST   contractors/:id/delete         delete one that has no decisions on record -> { id, deleted }
 *   POST   workers                        create or edit a worker the contractor deployed -> worker
 *   POST   workers/:id/delete             take one off the list -> { id, deleted }
 *   POST   workers/:id/months             days present and the wage the proof shows { month, days, wage_paid } -> worker
 *   POST   assignments                    link a core contract employee to a contractor -> assignment
 *   POST   assignments/:id/delete         unlink -> { id, deleted }
 *   POST   invoices                       create or edit the month's invoice -> invoice
 *   POST   invoices/:id/headcount         correct the billed headcount { headcount } -> invoice
 *   POST   proofs                         a proof arrives { contractor_id, month, kind, file_name } -> proof
 *   POST   proofs/:id/verify              a person checked it -> proof
 *   POST   proofs/:id/reject              { reason } -> proof
 *   POST   proofs/:id/remove              take the file away; the row stays as 'missing' -> proof
 *   POST   decisions                      clear or hold the month { contractor_id, month, decision, reason? } -> decision
 *   POST   decisions/reopen               { contractor_id, month } -> { contractor_id, month, reopened }
 *
 * WHY THE ADVISORY IS NOT IN ANY BODY. A decision records what the checks advised at the time, and the rule "say why
 * you are clearing it" fires only when that advisory was not `clear`. The server computes it (services/hrms/contract/
 * engine.ts, from its own rows plus the core attendance and payslip rows), so a caller cannot make a clearance against
 * advice look like a routine one. GET assessment is there so a screen can show the same figure the record will store.
 *
 * Nothing is seeded: this slice starts blank in live mode. A contractor is a real company with a real licence number
 * and a proof is a real document someone verified.
 *
 * Refusals are 400 VALIDATION carrying the DASHBOARD's own sentence, unprefixed ("Enter a file name, for example
 * wage-statement-oct.pdf.", "Say why it is rejected, in a few words.", "Only a received proof can be verified.",
 * "Enter a whole number of people, 0 to 500.", "Say why the invoice is on hold, in a few words.", "The checks advised
 * against this. Say why you are clearing it, in a few words."), 404 NOT_FOUND ("That contractor no longer exists.",
 * "That proof no longer exists."), 503 HRMS_NOT_READY.
 */
import { Router, Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { AppError } from '../utils';
import { scopeOf, UUID_RE } from '../services/hrms/scope';
import { parse } from '../services/hrms/schemas';
import {
  decideInvoice as decideInvoiceSchema, rejectProof as rejectProofSchema, saveAssignment as saveAssignmentSchema,
  saveContractor as saveContractorSchema, saveInvoice as saveInvoiceSchema, saveWorker as saveWorkerSchema,
  setHeadcount as setHeadcountSchema, setWorkerMonth as setWorkerMonthSchema, submitProof as submitProofSchema,
} from '../services/hrms/contract/schemas';
import * as contract from '../services/hrms/contract/contract.service';

const router = Router();

const MONTH_RE = /^\d{4}-\d{2}$/;

const idParam = (req: Request, name = 'id') => {
  const id = req.params[name];
  if (!UUID_RE.test(id)) throw new AppError(400, 'Invalid id', 'VALIDATION');
  return id;
};
const body = (req: Request) => req.body ?? {};

router.get('/bootstrap', asyncHandler(async (req: Request, res: Response) => {
  res.json(await contract.contractBootstrap(scopeOf(req)));
}));

router.get('/assessment', asyncHandler(async (req: Request, res: Response) => {
  const contractorId = String(req.query.contractor_id ?? '');
  const month = String(req.query.month ?? '');
  if (!UUID_RE.test(contractorId)) throw new AppError(400, 'Invalid id', 'VALIDATION');
  if (!MONTH_RE.test(month)) throw new AppError(400, 'Month is YYYY-MM', 'VALIDATION');
  res.json(await contract.assessment(scopeOf(req), contractorId, month));
}));

// ── contractors ────────────────────────────────────────────────────────────────
router.post('/contractors', asyncHandler(async (req: Request, res: Response) => {
  res.json(await contract.saveContractor(scopeOf(req), parse(saveContractorSchema, body(req))));
}));
router.post('/contractors/:id/delete', asyncHandler(async (req: Request, res: Response) => {
  res.json(await contract.deleteContractor(scopeOf(req), idParam(req)));
}));

// ── workers the contractor deployed ───────────────────────────────────────────
router.post('/workers', asyncHandler(async (req: Request, res: Response) => {
  res.json(await contract.saveWorker(scopeOf(req), parse(saveWorkerSchema, body(req))));
}));
router.post('/workers/:id/delete', asyncHandler(async (req: Request, res: Response) => {
  res.json(await contract.deleteWorker(scopeOf(req), idParam(req)));
}));
router.post('/workers/:id/months', asyncHandler(async (req: Request, res: Response) => {
  const { month, days, wage_paid } = parse(setWorkerMonthSchema, body(req));
  res.json(await contract.setWorkerMonth(scopeOf(req), idParam(req), month, days, wage_paid));
}));

// ── core employees assigned to a contractor ───────────────────────────────────
router.post('/assignments', asyncHandler(async (req: Request, res: Response) => {
  res.json(await contract.saveAssignment(scopeOf(req), parse(saveAssignmentSchema, body(req))));
}));
router.post('/assignments/:id/delete', asyncHandler(async (req: Request, res: Response) => {
  res.json(await contract.deleteAssignment(scopeOf(req), idParam(req)));
}));

// ── invoices ──────────────────────────────────────────────────────────────────
router.post('/invoices', asyncHandler(async (req: Request, res: Response) => {
  res.json(await contract.saveInvoice(scopeOf(req), parse(saveInvoiceSchema, body(req))));
}));
router.post('/invoices/:id/headcount', asyncHandler(async (req: Request, res: Response) => {
  const { headcount } = parse(setHeadcountSchema, body(req));
  res.json(await contract.setInvoiceHeadcount(scopeOf(req), idParam(req), headcount));
}));

// ── proofs ────────────────────────────────────────────────────────────────────
router.post('/proofs', asyncHandler(async (req: Request, res: Response) => {
  res.json(await contract.submitProof(scopeOf(req), parse(submitProofSchema, body(req))));
}));
router.post('/proofs/:id/verify', asyncHandler(async (req: Request, res: Response) => {
  res.json(await contract.verifyProof(scopeOf(req), idParam(req)));
}));
router.post('/proofs/:id/reject', asyncHandler(async (req: Request, res: Response) => {
  const { reason } = parse(rejectProofSchema, body(req));
  res.json(await contract.rejectProof(scopeOf(req), idParam(req), reason));
}));
router.post('/proofs/:id/remove', asyncHandler(async (req: Request, res: Response) => {
  res.json(await contract.removeProof(scopeOf(req), idParam(req)));
}));

// ── the invoice decision ──────────────────────────────────────────────────────
router.post('/decisions', asyncHandler(async (req: Request, res: Response) => {
  res.json(await contract.decideInvoice(scopeOf(req), parse(decideInvoiceSchema, body(req))));
}));
router.post('/decisions/reopen', asyncHandler(async (req: Request, res: Response) => {
  const { contractor_id, month } = parse(decideInvoiceSchema.pick({ contractor_id: true, month: true }), body(req));
  res.json(await contract.reopenDecision(scopeOf(req), contractor_id, month));
}));

export default router;
