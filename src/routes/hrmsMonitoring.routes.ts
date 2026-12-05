/**
 * HRMS phase 23 (The monitoring ledger) — mounted by hrms.routes.ts at /api/v1/hrms/monitoring, behind requireAuth +
 * requireHrmsAccess.
 *
 *   GET    ledger                 the whole register: counts, coverage, consent, retention flags, the notice
 *   GET    notice                 just the employee-facing notice, generated from the register as it stands
 *   GET    practices              the rows
 *   GET    practices/:id          one row
 *   GET    log                    the decision trail, newest first (?limit=, max 500)
 *   POST   practices              add one — never already switched on
 *   PUT    practices/:id          edit the description — CANNOT change status or retention
 *   POST   practices/:id/on       switch on: purpose + retention_days + reviewer
 *   POST   practices/:id/off      switch off
 *   POST   practices/:id/block    the company does not do this and does not offer it (reason required)
 *   POST   practices/:id/unblock  the deliberate way back, to off or considering (reason required)
 *   POST   practices/:id/consider take it up for consideration (from off)
 *   POST   practices/:id/retention  change how long it is kept
 *   POST   practices/:id/review  record who reviewed it, and when
 *   DELETE practices/:id          remove it — refused while it is on
 *
 * WHAT THIS IS, AND WHY IT IS A SERVER ROUTE. This is the register of what the company does to watch how work is
 * done, and under what basis. It is the record an employee is entitled to read and a regulator may ask for. In the
 * browser prototype it lived in localStorage, so the answer to "what do you collect about me, and why" was whatever
 * the last laptop to open the page happened to hold, changeable with no trace.
 *
 * THERE IS NO "SET STATUS" ROUTE, on purpose. Each move is its own act with its own refusals and its own line in the
 * log, so a rename can never switch surveillance on as a side effect, and nothing is ever watching without a line
 * saying who started it and when. A blocked practice cannot be switched on at all — the route refuses it, the
 * service refuses it, and a trigger in the database refuses it.
 *
 * Switching something on needs a purpose in a full sentence, a retention period and a named reviewer — the same
 * three sentences the browser showed, because the engine that produces them is the same code ported over.
 *
 * NOTHING HERE RANKS OR SCORES A PERSON. There is no such field and no such response, and the notice this route
 * generates promises exactly that in words.
 *
 * Refusals are 400 VALIDATION, 404 NOT_FOUND ("That monitoring practice was not found."), 409 BLOCKED ("A blocked
 * practice cannot be switched on. Unblock it first, and record why." — the same sentence the database trigger
 * raises), 409 CONFLICT, 503 HRMS_NOT_READY.
 */
import { Router, Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { AppError } from '../utils';
import { scopeOf, UUID_RE } from '../services/hrms/scope';
import { parse } from '../services/hrms/schemas';
import * as S from '../services/hrms/control/schemas';
import * as monitoring from '../services/hrms/control/monitoring.service';

const router = Router();

const idParam = (req: Request, name = 'id') => {
  const id = req.params[name];
  if (!UUID_RE.test(id)) throw new AppError(400, 'Invalid id', 'VALIDATION');
  return id;
};
const body = (req: Request) => req.body ?? {};

// ── reads ────────────────────────────────────────────────────────────────────
router.get('/ledger', asyncHandler(async (req: Request, res: Response) => {
  res.json(await monitoring.ledger(scopeOf(req)));
}));

router.get('/notice', asyncHandler(async (req: Request, res: Response) => {
  res.json(await monitoring.notice(scopeOf(req)));
}));

router.get('/practices', asyncHandler(async (req: Request, res: Response) => {
  res.json(await monitoring.listPractices(scopeOf(req)));
}));

router.get('/practices/:id', asyncHandler(async (req: Request, res: Response) => {
  res.json(await monitoring.getPractice(scopeOf(req), idParam(req)));
}));

router.get('/log', asyncHandler(async (req: Request, res: Response) => {
  const limit = Number(req.query.limit ?? 200);
  res.json(await monitoring.listLog(scopeOf(req), Number.isFinite(limit) ? limit : 200));
}));

// ── the register ─────────────────────────────────────────────────────────────
router.post('/practices', asyncHandler(async (req: Request, res: Response) => {
  const p = parse(S.createPractice, body(req));
  res.status(201).json(await monitoring.createPractice(scopeOf(req), p));
}));

router.put('/practices/:id', asyncHandler(async (req: Request, res: Response) => {
  const p = parse(S.updatePractice, body(req));
  res.json(await monitoring.updatePractice(scopeOf(req), idParam(req), p));
}));

router.delete('/practices/:id', asyncHandler(async (req: Request, res: Response) => {
  res.json(await monitoring.deletePractice(scopeOf(req), idParam(req)));
}));

// ── the named acts ───────────────────────────────────────────────────────────
router.post('/practices/:id/on', asyncHandler(async (req: Request, res: Response) => {
  const p = parse(S.turnOn, body(req));
  res.json(await monitoring.turnOn(scopeOf(req), idParam(req), {
    purpose: p.purpose ?? '', retention_days: p.retention_days ?? 0, reviewer: p.reviewer ?? '', retention_reason: p.retention_reason ?? null,
  }));
}));

router.post('/practices/:id/off', asyncHandler(async (req: Request, res: Response) => {
  const p = parse(S.turnOff, body(req));
  res.json(await monitoring.turnOff(scopeOf(req), idParam(req), p.note ?? null));
}));

router.post('/practices/:id/block', asyncHandler(async (req: Request, res: Response) => {
  const p = parse(S.blockPractice, body(req));
  res.json(await monitoring.block(scopeOf(req), idParam(req), p.reason ?? ''));
}));

router.post('/practices/:id/unblock', asyncHandler(async (req: Request, res: Response) => {
  const p = parse(S.unblockPractice, body(req));
  res.json(await monitoring.unblock(scopeOf(req), idParam(req), p.reason ?? '', p.to ?? 'off'));
}));

router.post('/practices/:id/consider', asyncHandler(async (req: Request, res: Response) => {
  const p = parse(S.considerPractice, body(req));
  res.json(await monitoring.consider(scopeOf(req), idParam(req), p.note ?? null));
}));

router.post('/practices/:id/retention', asyncHandler(async (req: Request, res: Response) => {
  const p = parse(S.setRetention, body(req));
  res.json(await monitoring.setRetention(scopeOf(req), idParam(req), {
    retention_days: p.retention_days ?? 0, retention_rule_id: p.retention_rule_id, retention_reason: p.retention_reason ?? null,
  }));
}));

router.post('/practices/:id/review', asyncHandler(async (req: Request, res: Response) => {
  const p = parse(S.reviewPractice, body(req));
  res.json(await monitoring.review(scopeOf(req), idParam(req), p.reviewer ?? '', p.note ?? null));
}));

export default router;
