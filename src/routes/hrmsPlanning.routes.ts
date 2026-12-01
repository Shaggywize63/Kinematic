/**
 * HRMS phase 15 (Workforce planning on the server) — mounted by hrms.routes.ts at /api/v1/hrms/planning, so it sits
 * behind requireAuth + requireHrmsAccess and inherits the phase 1 rules: master admin only (never while
 * impersonating), the caller's own org with client_id NULL (X-Client-Id ignored), no-store, 1 MB bodies, 503
 * HRMS_NOT_READY while the tables are missing, and HRMS's own error handler.
 *
 *   GET    bootstrap             { plan, open_start_month, scenarios, log, today, server_time }
 *   POST   plan/cells            save every edited cell in one call { changes[] } -> plan
 *   POST   plan/lines            add a line for a department + location -> plan
 *   POST   plan/avg-ctc          the planned average CTC per head { department_id, value } -> plan
 *   POST   plan/open-start       the month open positions start costing { month } -> { open_start_month }
 *   POST   scenarios             create or edit a scenario -> scenario
 *   POST   scenarios/:id/delete  delete one the company added -> { id, deleted }
 *
 * WHAT THIS PHASE CLOSES. Phase 13 could only half enforce the approved-seats rule on a job opening: the server
 * counted the people already in a department and the seats other live openings held, but what the PLAN approved lived
 * in the browser, so the caller declared it. The recruitment service now reads the plan from these tables
 * (planning.service → approvedFor), and the rule is no longer partly declarable.
 *
 * Seeded: the three starting scenarios only (Base, Hire freeze, Aggressive growth) — the product's own reference
 * points, and the dashboard refuses to delete them for the same reason. The plan itself starts empty, because a
 * headcount plan is a commitment a company makes.
 *
 * Refusals are 400 VALIDATION carrying the DASHBOARD's own sentence, unprefixed ("Planned headcount is a whole number
 * from 0 to 999.", "The plan already has a line for this department and location.", "Average CTC: between ₹1 lakh and
 * ₹2 crore a year.", "Give the scenario a name.", "The three starting scenarios stay. Edit their numbers instead."),
 * 404 NOT_FOUND ("That plan line no longer exists.", "That scenario no longer exists."), 503 HRMS_NOT_READY.
 */
import { Router, Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { AppError } from '../utils';
import { scopeOf, UUID_RE } from '../services/hrms/scope';
import { parse } from '../services/hrms/schemas';
import {
  addPlanLine as addPlanLineSchema, savePlanCells as savePlanCellsSchema, saveScenario as saveScenarioSchema,
  setAvgCtc as setAvgCtcSchema, setOpenStartMonth as setOpenStartMonthSchema,
} from '../services/hrms/planning/schemas';
import * as planning from '../services/hrms/planning/planning.service';

const router = Router();

const idParam = (req: Request, name = 'id') => {
  const id = req.params[name];
  if (!UUID_RE.test(id)) throw new AppError(400, 'Invalid id', 'VALIDATION');
  return id;
};
const body = (req: Request) => req.body ?? {};

router.get('/bootstrap', asyncHandler(async (req: Request, res: Response) => {
  res.json(await planning.planningBootstrap(scopeOf(req)));
}));

// ── the plan ───────────────────────────────────────────────────────────────────
router.post('/plan/cells', asyncHandler(async (req: Request, res: Response) => {
  const { changes } = parse(savePlanCellsSchema, body(req));
  res.json(await planning.savePlanCells(scopeOf(req), changes));
}));
router.post('/plan/lines', asyncHandler(async (req: Request, res: Response) => {
  const { department_id, location_id } = parse(addPlanLineSchema, body(req));
  res.json(await planning.addPlanLine(scopeOf(req), department_id, location_id));
}));
router.post('/plan/avg-ctc', asyncHandler(async (req: Request, res: Response) => {
  const { department_id, value } = parse(setAvgCtcSchema, body(req));
  res.json(await planning.setAvgCtc(scopeOf(req), department_id, value));
}));
router.post('/plan/open-start', asyncHandler(async (req: Request, res: Response) => {
  const { month } = parse(setOpenStartMonthSchema, body(req));
  res.json(await planning.setOpenStartMonth(scopeOf(req), month));
}));

// ── scenarios ──────────────────────────────────────────────────────────────────
router.post('/scenarios', asyncHandler(async (req: Request, res: Response) => {
  res.json(await planning.saveScenario(scopeOf(req), parse(saveScenarioSchema, body(req))));
}));
router.post('/scenarios/:id/delete', asyncHandler(async (req: Request, res: Response) => {
  res.json(await planning.deleteScenario(scopeOf(req), idParam(req)));
}));

export default router;
