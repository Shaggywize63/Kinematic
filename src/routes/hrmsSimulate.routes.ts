/**
 * HRMS phase 24 (What-if scenarios) — mounted by hrms.routes.ts at /api/v1/hrms/simulate, behind requireAuth +
 * requireHrmsAccess.
 *
 *   GET    options            what the form needs: months, scopes, designations, locations, structures, ceilings
 *   POST   run                work out a scenario now, without saving it
 *   POST   summary            the same scenario as downloadable text
 *   GET    scenarios          the saved ones, each re-checked against live data
 *   GET    scenarios/:id      one saved scenario AND its figures, worked out now
 *   POST   scenarios          save one
 *   PUT    scenarios/:id      rename / re-note / replace the question
 *   DELETE scenarios/:id      remove one
 *
 * WHY THESE ARE SERVER ROUTES. The browser prototype answered "what would a 12% increment cost?" for eight invented
 * employees. Here the question is put to the SAME engine the company's real payroll runs on, over its own people —
 * so the answer is one somebody can take to a budget meeting. Running it on the server is also what keeps the
 * company's whole salary table out of the browser: the request carries a scenario, the response carries totals and
 * at most ten named people.
 *
 * NOTHING HERE WRITES TO PAYROLL. The only table this touches is hrms_sim_scenarios, and it stores the QUESTION
 * only — never the answer, which is derived on read every time (see simulate.service.ts's header). A hypothetical
 * statutory ceiling travels as a parameter into one computation; it is never written to the rules tables, and the
 * statutory filing (buildEcr) takes no ceiling parameter at all, so a hypothetical cannot reach a filed return.
 *
 * A 400 FROM `run` / `scenarios` CARRIES A `problems` MAP, field → sentence, straight from the engine's
 * `validateInput` — the same sentences the browser form shows, so the two cannot drift. That is why these handlers
 * return the refusal rather than throwing it: a thrown AppError would be flattened to one line.
 *
 * Other refusals are 400 VALIDATION (shape), 404 NOT_FOUND ("That scenario was not found."), 409 DUPLICATE,
 * 503 HRMS_NOT_READY.
 */
import { Router, Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { AppError } from '../utils';
import { scopeOf, UUID_RE } from '../services/hrms/scope';
import { parse } from '../services/hrms/schemas';
import * as S from '../services/hrms/control/schemas';
import * as simulate from '../services/hrms/control/simulate.service';

const router = Router();

const idParam = (req: Request): string => {
  const id = req.params.id;
  if (!UUID_RE.test(id)) throw new AppError(400, 'Invalid id', 'VALIDATION');
  return id;
};
const body = (req: Request) => req.body ?? {};

/** The one place a scenario refusal becomes a response, so every route words it identically. */
function send<T>(res: Response, out: simulate.Refusable<T>): void {
  if (!out.ok) {
    res.status(400).json({
      success: false,
      error: 'That scenario cannot be worked out as described.',
      code: 'VALIDATION',
      problems: out.problems,
    });
    return;
  }
  res.json(out.value);
}

// ── the form ─────────────────────────────────────────────────────────────────
router.get('/options', asyncHandler(async (req: Request, res: Response) => {
  res.json(await simulate.options(scopeOf(req)));
}));

// ── running one, without saving ───────────────────────────────────────────────
router.post('/run', asyncHandler(async (req: Request, res: Response) => {
  const b = parse(S.runScenarioBody, body(req));
  send(res, await simulate.run(scopeOf(req), b.input));
}));

router.post('/summary', asyncHandler(async (req: Request, res: Response) => {
  const b = parse(S.runScenarioBody, body(req));
  const out = await simulate.runText(scopeOf(req), b.input, b.name);
  if (!out.ok) {
    send(res, out);
    return;
  }
  res.type('text/plain').send(out.value);
}));

// ── saved scenarios ───────────────────────────────────────────────────────────
router.get('/scenarios', asyncHandler(async (req: Request, res: Response) => {
  res.json(await simulate.list(scopeOf(req)));
}));

router.get('/scenarios/:id', asyncHandler(async (req: Request, res: Response) => {
  res.json(await simulate.getOne(scopeOf(req), idParam(req)));
}));

router.post('/scenarios', asyncHandler(async (req: Request, res: Response) => {
  const b = parse(S.saveScenario, body(req));
  const out = await simulate.create(scopeOf(req), { name: b.name, note: b.note, input: b.input });
  if (!out.ok) {
    send(res, out);
    return;
  }
  res.status(201).json(out.value);
}));

router.put('/scenarios/:id', asyncHandler(async (req: Request, res: Response) => {
  const b = parse(S.updateScenario, body(req));
  send(res, await simulate.update(scopeOf(req), idParam(req), b));
}));

router.delete('/scenarios/:id', asyncHandler(async (req: Request, res: Response) => {
  res.json(await simulate.remove(scopeOf(req), idParam(req)));
}));

export default router;
