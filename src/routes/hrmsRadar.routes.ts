/**
 * HRMS phase 24 (The rule radar) — mounted by hrms.routes.ts at /api/v1/hrms/radar, behind requireAuth +
 * requireHrmsAccess.
 *
 *   GET  feed                  every item, sorted by when it bites, with this company's own impact worked out now
 *   PUT  items/:key/status     record what the company has decided (new | acknowledged | applied | not_applicable)
 *   POST items/:key/task       raise a compliance-calendar task from the item
 *
 * The feed's CONTENT is derived on every read — items from the effective-dated rules tables, impact from the
 * company's own employees through the real payroll engine. Only the decision is stored.
 *
 * `actionable: false` marks an item built on a figure the rules tables hold as a PREVIEW VALUE rather than a
 * notification (the state PT, LWF and minimum-wage tables, and the income-tax slabs). Those items are returned —
 * an admin should see what is on file — but they are left out of the upcoming count and POST task refuses them
 * with 400 NOT_CONFIRMED, because a calendar entry is a deadline somebody chases.
 *
 * Refusals: 400 VALIDATION, 400 NOT_CONFIRMED, 404 NOT_FOUND, 503 HRMS_NOT_READY.
 */
import { Router, Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { AppError } from '../utils';
import { scopeOf } from '../services/hrms/scope';
import { parse } from '../services/hrms/schemas';
import * as S from '../services/hrms/control/schemas';
import * as radar from '../services/hrms/control/radar.service';

const router = Router();

/** The engine's item ids are slugs ('pf-ceiling-2026-09-17', 'lwf-maharashtra'), not uuids. */
const keyParam = (req: Request): string => {
  const key = String(req.params.key ?? '');
  if (!/^[a-z0-9-]{1,120}$/.test(key)) throw new AppError(400, 'Invalid item key', 'VALIDATION');
  return key;
};
const body = (req: Request) => req.body ?? {};

router.get('/feed', asyncHandler(async (req: Request, res: Response) => {
  res.json(await radar.feed(scopeOf(req)));
}));

router.put('/items/:key/status', asyncHandler(async (req: Request, res: Response) => {
  const b = parse(S.radarStatus, body(req));
  res.json(await radar.setStatus(scopeOf(req), keyParam(req), b));
}));

router.post('/items/:key/task', asyncHandler(async (req: Request, res: Response) => {
  const b = parse(S.radarTask, body(req));
  res.status(201).json(await radar.raiseTask(scopeOf(req), keyParam(req), b.due_on));
}));

export default router;
