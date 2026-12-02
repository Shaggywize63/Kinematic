/**
 * HRMS phase 22 (Fieldpay) — mounted by hrms.routes.ts at /api/v1/hrms/fieldpay, behind requireAuth +
 * requireHrmsAccess.
 *
 *   GET    plans                          every version, newest first, and which one is in force today
 *   POST   plans                          create or stage a version -> { plan, created, retroactive }
 *   DELETE plans/:id                      retire a FUTURE version (one in effect is refused)
 *   POST   acknowledge                    { employee_id, plan_id, text, method? } -> the record a clawback needs
 *   GET    employees/:id?month=YYYY-MM    one person's figure, with the sentences they can read
 *   GET    month?month=YYYY-MM            everyone linked, for a payroll person
 *
 * WHICH ENGINE THIS IS: the SECOND of the three in CLAUDE.md — marginal bands on monthly revenue attainment. Not the
 * flat percentage of order value (distribution `incentive_rules`), and not the retrospective per-unit day rate
 * (`incentive_slab_plans`). Adding a flag to the wrong one is the mistake CLAUDE.md warns about.
 *
 * WHAT IT BORROWS FROM THE SLAB PLANS IS THEIR VERSIONING: a figure is derived on read from the version in force on
 * that date, so a rate change is a NEW version dated from when it starts, the resolver takes the newest version not
 * in the future (a client's own beating an org-wide default), and a version already in effect is NOT edited —
 * editing it would re-price months reps were already shown. `allow_retroactive` is the deliberate override.
 *
 * WHAT THIS PHASE DID NOT REBUILD, on purpose. Three of the prototype's four field engines already exist on this
 * server against real data, and a second implementation would give two answers about somebody's pay:
 *   travel / mileage -> services/expenses/mileage.service.ts (real GPS trail, spoof/gap/speed guards)
 *   integrity flags  -> the expenses approval flow's duplicate-receipt and GPS-mileage checks
 *   regularisation   -> attendance_regularizations + attendanceRegularization.service.ts
 *
 * A CLAWBACK NEEDS A SIGNED ACKNOWLEDGEMENT OF THE VERSION IN FORCE. Taking money back out of pay needs a
 * contractual basis; without one the clawback is refused and says so. Because plans are versioned, the
 * acknowledgement is of a version — nobody agreed in advance to a rate that did not exist yet.
 *
 * NOTHING HERE IS PUSHED INTO PAYROLL. A figure becomes pay when somebody adds it as an adjustment to a run.
 */
import { Router, Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { AppError } from '../utils';
import { scopeOf, UUID_RE } from '../services/hrms/scope';
import { parse } from '../services/hrms/schemas';
import { acknowledgePlan, savePlan as savePlanSchema } from '../services/hrms/fieldpay/schemas';
import * as fieldpay from '../services/hrms/fieldpay/fieldpay.service';

const router = Router();

const idParam = (req: Request, name = 'id') => {
  const id = req.params[name];
  if (!UUID_RE.test(id)) throw new AppError(400, 'Invalid id', 'VALIDATION');
  return id;
};

const monthOf = (req: Request): string => {
  const raw = String((req.query.month ?? '') || '').trim();
  if (!raw) return new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 7);
  if (!fieldpay.MONTH_RE.test(raw)) throw new AppError(400, 'Use a month like 2026-11.', 'VALIDATION');
  return raw;
};

router.get('/plans', asyncHandler(async (req: Request, res: Response) => {
  res.json(await fieldpay.listPlans(scopeOf(req)));
}));

router.post('/plans', asyncHandler(async (req: Request, res: Response) => {
  const p = parse(savePlanSchema, req.body ?? {});
  res.json(await fieldpay.savePlan(scopeOf(req), {
    name: p.name, bands: p.bands, min_collection_pct: p.min_collection_pct,
    clawback_window_days: p.clawback_window_days, note: p.note,
    effective_from: p.effective_from, client_id: p.client_id ?? null,
  }, { allowRetroactive: p.allow_retroactive === true }));
}));

router.delete('/plans/:id', asyncHandler(async (req: Request, res: Response) => {
  res.json(await fieldpay.retirePlan(scopeOf(req), idParam(req)));
}));

router.post('/acknowledge', asyncHandler(async (req: Request, res: Response) => {
  const p = parse(acknowledgePlan, req.body ?? {});
  res.json(await fieldpay.acknowledge(scopeOf(req), p.employee_id, p.plan_id, p.text ?? '', p.method ?? 'typed'));
}));

router.get('/employees/:id', asyncHandler(async (req: Request, res: Response) => {
  res.json(await fieldpay.incentiveFor(scopeOf(req), idParam(req), monthOf(req)));
}));

router.get('/month', asyncHandler(async (req: Request, res: Response) => {
  res.json(await fieldpay.monthlyRun(scopeOf(req), monthOf(req)));
}));

export default router;
