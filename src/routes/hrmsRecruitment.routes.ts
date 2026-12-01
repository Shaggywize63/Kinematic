/**
 * HRMS phase 13 (Recruitment on the server) — mounted by hrms.routes.ts at /api/v1/hrms/recruitment, so it sits behind
 * requireAuth + requireHrmsAccess and inherits the phase 1 rules: master admin only (never while impersonating), the
 * caller's own org with client_id NULL (X-Client-Id ignored), no-store, 1 MB bodies, 503 HRMS_NOT_READY while the tables
 * are missing, and HRMS's own error handler.
 *
 *   GET    bootstrap                              { openings, candidates, log, today, server_time }
 *   POST   openings                               create or edit { id?, title, department_id, location_id, designation_id,
 *                                                  hiring_manager_id, headcount, band_min, band_max } -> opening
 *   POST   openings/:id/delete                    delete a draft -> { id, deleted }
 *   POST   openings/:id/submit                    send a draft for approval { note? } -> opening
 *   POST   openings/:id/decide                    approve or reject { decision, note? } -> opening
 *   POST   openings/:id/hold                      put an open opening on hold { reason } -> opening
 *   POST   openings/:id/resume                    take it off hold -> opening
 *   POST   candidates                             add to an open opening { opening_id, name, email, mobile, source,
 *                                                  experience_years, expected_ctc, notice_days } -> candidate
 *   POST   candidates/:id/move                    change stage { to, reason?, note? } -> candidate
 *   POST   candidates/:id/notes                   save the notes { notes } -> candidate
 *   POST   candidates/:id/scorecards              add a scorecard { round, interviewer_id, ratings[], summary? } -> candidate
 *   POST   candidates/:id/scorecards/:cardId/delete   remove one -> candidate
 *   POST   candidates/:id/offer                   create or change the draft offer { ctc, joining_date, structure_id }
 *                                                  -> candidate + `warnings` (a CTC outside the band warns, never refuses)
 *   POST   candidates/:id/offer/extend            mark it extended -> candidate
 *   POST   candidates/:id/offer/decide            record the answer { decision } -> candidate
 *   POST   candidates/:id/convert                 record the hire and fill a seat { employee_id, dob, gender }
 *                                                  -> { candidate, opening }
 *
 * Nothing is seeded: this slice starts blank in live mode (an opening is a real commitment, a candidate a real person).
 * Refusals are 400 VALIDATION carrying the DASHBOARD's own sentence, unprefixed ("Only a draft can be deleted. Put a
 * live opening on hold instead.", "Candidates can be added only to an open opening.", "This email is already on this
 * opening.", "Mark the offer accepted first. Hired means an accepted offer.", "Choose a reason code before rejecting. It
 * keeps the process fair and reviewable.", "Every seat on this opening is already filled."), 404 NOT_FOUND ("That
 * opening no longer exists.", "That candidate no longer exists."), 503 HRMS_NOT_READY.
 *
 * The approved-seats check is shared with the dashboard and, since phase 15, enforced wholly here: the plan figure is
 * read from hrms_planning_lines (services/hrms/planning) instead of being declared in the request, so `plan` is gone
 * from these bodies. An older browser that still sends it has it ignored, not rejected.
 */
import { Router, Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { AppError } from '../utils';
import { scopeOf, UUID_RE } from '../services/hrms/scope';
import { parse } from '../services/hrms/schemas';
import {
  addCandidate as addCandidateSchema, addScorecard as addScorecardSchema, convertCandidate as convertCandidateSchema,
  decideOffer as decideOfferSchema, decideOpening as decideOpeningSchema, holdOpening as holdOpeningSchema,
  moveCandidate as moveCandidateSchema, resumeOpening as resumeOpeningSchema, saveOffer as saveOfferSchema,
  saveOpening as saveOpeningSchema, setNotes as setNotesSchema, submitOpening as submitOpeningSchema,
} from '../services/hrms/recruitment/schemas';
import * as recruitment from '../services/hrms/recruitment/recruitment.service';

const router = Router();

const idParam = (req: Request, name = 'id') => {
  const id = req.params[name];
  if (!UUID_RE.test(id)) throw new AppError(400, 'Invalid id', 'VALIDATION');
  return id;
};
const body = (req: Request) => req.body ?? {};

router.get('/bootstrap', asyncHandler(async (req: Request, res: Response) => {
  res.json(await recruitment.recruitmentBootstrap(scopeOf(req)));
}));

// ── openings ───────────────────────────────────────────────────────────────────
router.post('/openings', asyncHandler(async (req: Request, res: Response) => {
  res.json(await recruitment.saveOpening(scopeOf(req), parse(saveOpeningSchema, body(req))));
}));
router.post('/openings/:id/delete', asyncHandler(async (req: Request, res: Response) => {
  res.json(await recruitment.deleteOpening(scopeOf(req), idParam(req)));
}));
router.post('/openings/:id/submit', asyncHandler(async (req: Request, res: Response) => {
  const { note } = parse(submitOpeningSchema, body(req));
  res.json(await recruitment.submitOpening(scopeOf(req), idParam(req), note ?? ''));
}));
router.post('/openings/:id/decide', asyncHandler(async (req: Request, res: Response) => {
  const { decision, note } = parse(decideOpeningSchema, body(req));
  res.json(await recruitment.decideOpening(scopeOf(req), idParam(req), decision, note ?? ''));
}));
router.post('/openings/:id/hold', asyncHandler(async (req: Request, res: Response) => {
  const { reason } = parse(holdOpeningSchema, body(req));
  res.json(await recruitment.holdOpening(scopeOf(req), idParam(req), reason ?? ''));
}));
router.post('/openings/:id/resume', asyncHandler(async (req: Request, res: Response) => {
  parse(resumeOpeningSchema, body(req));
  res.json(await recruitment.resumeOpening(scopeOf(req), idParam(req)));
}));

// ── candidates ─────────────────────────────────────────────────────────────────
router.post('/candidates', asyncHandler(async (req: Request, res: Response) => {
  res.json(await recruitment.addCandidate(scopeOf(req), parse(addCandidateSchema, body(req))));
}));
router.post('/candidates/:id/move', asyncHandler(async (req: Request, res: Response) => {
  const { to, reason, note } = parse(moveCandidateSchema, body(req));
  res.json(await recruitment.moveCandidate(scopeOf(req), idParam(req), to, reason, note ?? ''));
}));
router.post('/candidates/:id/notes', asyncHandler(async (req: Request, res: Response) => {
  const { notes } = parse(setNotesSchema, body(req));
  res.json(await recruitment.setCandidateNotes(scopeOf(req), idParam(req), notes));
}));
router.post('/candidates/:id/scorecards', asyncHandler(async (req: Request, res: Response) => {
  res.json(await recruitment.addScorecard(scopeOf(req), idParam(req), parse(addScorecardSchema, body(req))));
}));
router.post('/candidates/:id/scorecards/:cardId/delete', asyncHandler(async (req: Request, res: Response) => {
  res.json(await recruitment.removeScorecard(scopeOf(req), idParam(req), idParam(req, 'cardId')));
}));

// ── offers ─────────────────────────────────────────────────────────────────────
router.post('/candidates/:id/offer', asyncHandler(async (req: Request, res: Response) => {
  res.json(await recruitment.saveOffer(scopeOf(req), idParam(req), parse(saveOfferSchema, body(req))));
}));
router.post('/candidates/:id/offer/extend', asyncHandler(async (req: Request, res: Response) => {
  res.json(await recruitment.extendOffer(scopeOf(req), idParam(req)));
}));
router.post('/candidates/:id/offer/decide', asyncHandler(async (req: Request, res: Response) => {
  const { decision } = parse(decideOfferSchema, body(req));
  res.json(await recruitment.decideOffer(scopeOf(req), idParam(req), decision));
}));

// ── conversion ─────────────────────────────────────────────────────────────────
router.post('/candidates/:id/convert', asyncHandler(async (req: Request, res: Response) => {
  res.json(await recruitment.convertCandidate(scopeOf(req), idParam(req), parse(convertCandidateSchema, body(req))));
}));

export default router;
