/**
 * HRMS phase 14 (Performance on the server) — mounted by hrms.routes.ts at /api/v1/hrms/performance, so it sits behind
 * requireAuth + requireHrmsAccess and inherits the phase 1 rules: master admin only (never while impersonating), the
 * caller's own org with client_id NULL (X-Client-Id ignored), no-store, 1 MB bodies, 503 HRMS_NOT_READY while the
 * tables are missing, and HRMS's own error handler.
 *
 *   GET    bootstrap?role=            { cycle, goals, reviews, threads, role, log, today, server_time }
 *   POST   cycle/dates                save every stage's dates together { stages[] } -> cycle
 *   POST   cycle/remind               record that a reminder was meant to go out { department_id? } -> cycle
 *   POST   goals                      create or replace a goal with its key results { ... } -> goal
 *   POST   goals/:id/delete           delete a goal -> { id, deleted }
 *   POST   goals/:id/progress         record a value for one key result { kr_id, value, comment } -> goal
 *   POST   reviews/:id/draft          save a draft of one form { which, role, ... } -> review
 *   POST   reviews/:id/submit         submit a form, which locks it { which, role } -> review
 *   POST   reviews/:id/feedback       ask for 360 feedback { reviewer_ids[] } -> review
 *   POST   reviews/:id/feedback/:reqId   one reviewer's answer { ratings, comment? } -> review
 *   POST   reviews/:id/calibrate      move the standing rating { to, reason } -> review
 *   POST   threads                    start a 1:1 { manager_id, report_id, cadence } -> thread
 *   POST   threads/:id/notes          add a note { author_role, text, private? } -> thread
 *   POST   threads/:id/actions        add an action { text, owner, due? } -> thread
 *   POST   threads/:id/actions/:actionId/status   change its status { status } -> thread
 *   POST   threads/:id/next           set the next 1:1 date { date } -> thread
 *
 * THE `role` PARAMETER. HRMS is a single master-admin console today, and its performance page lets that admin read a
 * review as HR, as the manager or as the employee — so the role is declared per request and defaults to `hr`. What a
 * declared role can do is bounded in services/hrms/performance/engine.ts (canEditForm): it chooses which UNSUBMITTED
 * form it is editing, and it can never unlock a submitted one. Every response is redacted for the role that asked, in
 * mapping.ts, so a form the role may not read yet is not in the body at all.
 *
 * Nothing is seeded but the cycle SKELETON (the dates are the cycle, and there is nothing to invent about them): goals
 * and reviews start empty, because a goal is a commitment someone made and a review is what their manager wrote.
 *
 * Refusals are 400 VALIDATION carrying the DASHBOARD's own sentence, unprefixed ("Write the objective.", "Add a short
 * comment so the number has context.", "This review is submitted and locked.", "Ask at least 3 people, so the answers
 * can be shown without pointing at anyone.", "You cannot ask for feedback from the person being reviewed.", "That is
 * already the rating.", "These two already have a 1:1 thread."), 404 NOT_FOUND ("That review no longer exists.",
 * "That goal no longer exists.", "That 1:1 no longer exists."), 503 HRMS_NOT_READY.
 */
import { Router, Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { AppError } from '../utils';
import { scopeOf, UUID_RE } from '../services/hrms/scope';
import { parse } from '../services/hrms/schemas';
import {
  addAction as addActionSchema, addNote as addNoteSchema, addProgress as addProgressSchema,
  logReminder as logReminderSchema, moveRating as moveRatingSchema, requestFeedback as requestFeedbackSchema,
  respondFeedback as respondFeedbackSchema, roleQuery as roleQuerySchema, saveCycleDates as saveCycleDatesSchema,
  saveGoal as saveGoalSchema, saveReviewDraft as saveReviewDraftSchema, setActionStatus as setActionStatusSchema,
  setNextOn as setNextOnSchema, startThread as startThreadSchema, submitReview as submitReviewSchema,
} from '../services/hrms/performance/schemas';
import type { Role } from '../services/hrms/performance/engine';
import * as perf from '../services/hrms/performance/performance.service';

const router = Router();

const idParam = (req: Request, name = 'id') => {
  const id = req.params[name];
  if (!UUID_RE.test(id)) throw new AppError(400, 'Invalid id', 'VALIDATION');
  return id;
};
const body = (req: Request) => req.body ?? {};
/** The role the caller is looking as. `hr` is the default, because that is the whole-cycle view the admin lands on. */
const roleOf = (req: Request): Role => parse(roleQuerySchema, { role: req.query.role }).role ?? 'hr';

router.get('/bootstrap', asyncHandler(async (req: Request, res: Response) => {
  res.json(await perf.performanceBootstrap(scopeOf(req), roleOf(req)));
}));

// ── cycle ──────────────────────────────────────────────────────────────────────
router.post('/cycle/dates', asyncHandler(async (req: Request, res: Response) => {
  const { stages } = parse(saveCycleDatesSchema, body(req));
  res.json(await perf.saveCycleDates(scopeOf(req), stages));
}));
router.post('/cycle/remind', asyncHandler(async (req: Request, res: Response) => {
  const { department_id } = parse(logReminderSchema, body(req));
  res.json(await perf.logReminder(scopeOf(req), department_id ?? null));
}));

// ── goals ──────────────────────────────────────────────────────────────────────
router.post('/goals', asyncHandler(async (req: Request, res: Response) => {
  res.json(await perf.saveGoal(scopeOf(req), parse(saveGoalSchema, body(req))));
}));
router.post('/goals/:id/delete', asyncHandler(async (req: Request, res: Response) => {
  res.json(await perf.deleteGoal(scopeOf(req), idParam(req)));
}));
router.post('/goals/:id/progress', asyncHandler(async (req: Request, res: Response) => {
  const { kr_id, value, comment } = parse(addProgressSchema, body(req));
  res.json(await perf.addProgress(scopeOf(req), idParam(req), kr_id, value, comment));
}));

// ── reviews ────────────────────────────────────────────────────────────────────
router.post('/reviews/:id/draft', asyncHandler(async (req: Request, res: Response) => {
  const { which, role, ratings, strengths, development, overall } = parse(saveReviewDraftSchema, body(req));
  res.json(await perf.saveReviewDraft(scopeOf(req), idParam(req), which, role, { ratings, strengths, development, overall }));
}));
router.post('/reviews/:id/submit', asyncHandler(async (req: Request, res: Response) => {
  const { which, role } = parse(submitReviewSchema, body(req));
  res.json(await perf.submitReview(scopeOf(req), idParam(req), which, role));
}));
router.post('/reviews/:id/feedback', asyncHandler(async (req: Request, res: Response) => {
  const { reviewer_ids } = parse(requestFeedbackSchema, body(req));
  res.json(await perf.requestFeedback(scopeOf(req), idParam(req), reviewer_ids, roleOf(req)));
}));
router.post('/reviews/:id/feedback/:reqId', asyncHandler(async (req: Request, res: Response) => {
  const { ratings, comment } = parse(respondFeedbackSchema, body(req));
  res.json(await perf.respondFeedback(scopeOf(req), idParam(req), idParam(req, 'reqId'), ratings, comment ?? '', roleOf(req)));
}));
router.post('/reviews/:id/calibrate', asyncHandler(async (req: Request, res: Response) => {
  const { to, reason } = parse(moveRatingSchema, body(req));
  res.json(await perf.moveRating(scopeOf(req), idParam(req), to, reason, roleOf(req)));
}));

// ── 1:1s ───────────────────────────────────────────────────────────────────────
router.post('/threads', asyncHandler(async (req: Request, res: Response) => {
  const { manager_id, report_id, cadence } = parse(startThreadSchema, body(req));
  res.json(await perf.startThread(scopeOf(req), manager_id, report_id, cadence, roleOf(req)));
}));
router.post('/threads/:id/notes', asyncHandler(async (req: Request, res: Response) => {
  const { author_role, text, private: isPrivate } = parse(addNoteSchema, body(req));
  res.json(await perf.addNote(scopeOf(req), idParam(req), author_role, text, !!isPrivate, roleOf(req)));
}));
router.post('/threads/:id/actions', asyncHandler(async (req: Request, res: Response) => {
  const { text, owner, due } = parse(addActionSchema, body(req));
  res.json(await perf.addAction(scopeOf(req), idParam(req), { text, owner, due: due ?? null }, roleOf(req)));
}));
router.post('/threads/:id/actions/:actionId/status', asyncHandler(async (req: Request, res: Response) => {
  const { status } = parse(setActionStatusSchema, body(req));
  res.json(await perf.setActionStatus(scopeOf(req), idParam(req), idParam(req, 'actionId'), status, roleOf(req)));
}));
router.post('/threads/:id/next', asyncHandler(async (req: Request, res: Response) => {
  const { date } = parse(setNextOnSchema, body(req));
  res.json(await perf.setNextOn(scopeOf(req), idParam(req), date, roleOf(req)));
}));

export default router;
