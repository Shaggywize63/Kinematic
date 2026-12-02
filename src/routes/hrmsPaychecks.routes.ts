/**
 * HRMS phase 20 (Pay-run checks) — mounted by hrms.routes.ts at /api/v1/hrms/paychecks, behind requireAuth +
 * requireHrmsAccess.
 *
 *   GET  pending                  runs not yet frozen, with their counts (?include_frozen=1 for all)
 *   GET  runs/:id                 the full checks on one run — A READ, nothing is written
 *   GET  runs/:id/summary         just the counts, for a freeze screen
 *   POST runs/:id/review          { finding_id, signature, note } -> the checks again
 *   POST runs/:id/unreview        { finding_id } -> the checks again
 *
 * NOT THE SAME AS GET /payroll/runs/:id/checks. That one is the PRE-run readiness check — "can this run be computed
 * yet?" (is attendance in, is the previous run closed). This one runs AFTER the compute and asks "does what came out
 * look right before I freeze it?". They are complementary and neither replaces the other.
 *
 * THESE CHECKS NEVER CHANGE A PAYSLIP AND NEVER BLOCK A RUN. A check that silently corrected a payslip would be a
 * payroll engine nobody audited; a check that blocked a freeze would turn a false positive into a payday that did
 * not happen. Each finding is a question for a person, carrying the numbers it rests on so they can disagree.
 *
 * Running the checks stores NOTHING — there is no findings table, because a cached finding could disagree with the
 * payslip it is about, and a stale warning about somebody's pay is worse than no warning. The only thing stored is a
 * REVIEW, and a review is bound to the finding's SIGNATURE: when a recompute moves the figures, the review stops
 * counting and is shown as stale, so nobody inherits "somebody checked this" for a number nobody checked. A review
 * needs a reason in words, by constraint as well as by code.
 *
 * Two of the ten checks need real bank account numbers, which the payroll loader deliberately never decrypts. That
 * exception is confined to services/hrms/paychecks/bankFacts.ts, which derives a per-process hash to compare and a
 * mask to show, and returns no account number to anything — including these responses.
 *
 * Refusals are 400 VALIDATION ("Say why this is fine, in a few words.", "The numbers behind this finding have changed
 * since the screen was loaded. Read it again, then mark it reviewed."), 404 NOT_FOUND ("That pay run no longer
 * exists.", "That finding is no longer in this run. Run the checks again."), 503 HRMS_NOT_READY.
 */
import { Router, Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { AppError } from '../utils';
import { scopeOf, UUID_RE } from '../services/hrms/scope';
import { parse } from '../services/hrms/schemas';
import { reviewFinding, unreviewFinding } from '../services/hrms/paychecks/schemas';
import * as paychecks from '../services/hrms/paychecks/paychecks.service';

const router = Router();

const idParam = (req: Request, name = 'id') => {
  const id = req.params[name];
  if (!UUID_RE.test(id)) throw new AppError(400, 'Invalid id', 'VALIDATION');
  return id;
};
const body = (req: Request) => req.body ?? {};

router.get('/pending', asyncHandler(async (req: Request, res: Response) => {
  const includeFrozen = ['1', 'true', 'yes'].includes(String(req.query.include_frozen ?? '').toLowerCase());
  res.json(await paychecks.pending(scopeOf(req), { includeFrozen }));
}));

router.get('/runs/:id', asyncHandler(async (req: Request, res: Response) => {
  res.json(await paychecks.check(scopeOf(req), idParam(req)));
}));

router.get('/runs/:id/summary', asyncHandler(async (req: Request, res: Response) => {
  res.json(await paychecks.summary(scopeOf(req), idParam(req)));
}));

router.post('/runs/:id/review', asyncHandler(async (req: Request, res: Response) => {
  const p = parse(reviewFinding, body(req));
  res.json(await paychecks.review(scopeOf(req), idParam(req), p.finding_id, p.signature ?? '', p.note ?? ''));
}));

router.post('/runs/:id/unreview', asyncHandler(async (req: Request, res: Response) => {
  const p = parse(unreviewFinding, body(req));
  res.json(await paychecks.unreview(scopeOf(req), idParam(req), p.finding_id));
}));

export default router;
