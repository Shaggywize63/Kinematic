/**
 * HRMS phase 1 (organisation + people) — mounted at /api/v1/hrms behind requireAuth + requireHrmsAccess.
 * Master admin only, never while impersonating. Always the caller's own org, client_id NULL (X-Client-Id is ignored).
 *
 *   GET    bootstrap                      everything for the org in one call (employees with documents + history, masked)
 *   POST   entities | locations | departments | designations        create (idempotent on a client `id`)
 *   PUT    <plural>/:id                                             partial update
 *   DELETE <plural>/:id                                             409 with a reason while something still uses the row
 *   POST   employees                      create; the server assigns the code (prefix + counter) unless a free one is sent
 *   PUT    employees/:id                  partial update; writes one change-log row per labelled field that changed
 *   DELETE employees/:id                  drafts (status onboarding) only; soft delete
 *   POST   employees/import               { rows (max 500), dry_run? } per-row errors, per-row atomic
 *   POST   employees/:id/documents        PUT|DELETE employees/:id/documents/:docId
 *   POST   employees/:id/reveal           { field: pan|bank|aadhaar, reason } -> full value, written to the access log
 *   GET    access-log?employee_id=        newest first, at most 200
 *   PUT    settings/employee_code_prefix  { value }
 *   PUT    settings/payroll               { overtime_rule }   (also at payroll/settings/payroll)
 *   *      payroll/...                    phase 2: payroll on the server (hrmsPayroll.routes.ts)
 *   *      time/...                       phase 3: Time & Leave on the server (hrmsTime.routes.ts)
 *   *      lifecycle/...                  phase 4: Lifecycle + Letters on the server (hrmsLifecycle.routes.ts)
 *   *      privacy/...                    phase 5: Privacy/DPDP + Compliance on the server (hrmsPrivacy.routes.ts)
 *   *      assets/...                     phase 6: the Asset register on the server (hrmsAssets.routes.ts)
 *   *      benefits/...                   phase 7: the Benefits module on the server (hrmsBenefits.routes.ts)
 *   *      compensation/...               phase 8: Compensation (pay bands + merit cycle) (hrmsCompensation.routes.ts)
 *      timesheets/...                 phase 9: Timesheets (projects, weekly sheets, limits) (hrmsTimesheets.routes.ts)
 *      learning/...                   phase 10: Learning (courses, assignments, quizzes, certificates) (hrmsLearning.routes.ts)
 *      engagement/...                 phase 11: Engagement (pulses, anonymous responses, recognition, exit interviews) (hrmsEngagement.routes.ts)
 *      talent/...                     phase 12: Talent (skills, succession bench, 9-box) (hrmsTalent.routes.ts)
 *      recruitment/...                phase 13: Recruitment (openings, candidates, scorecards, offers) (hrmsRecruitment.routes.ts)
 *      performance/...                phase 14: Performance (cycle, goals, reviews, 360, calibration, 1:1s) (hrmsPerformance.routes.ts)
 *
 * PAN and bank details are encrypted at rest (lib/hrmsCrypto) and masked in every response; they are write-only.
 * If the HRMS tables are not there yet (migration_hrms_core.sql not applied) every call answers 503 HRMS_NOT_READY.
 */
import { Router, Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';
import { asyncHandler } from '../utils/asyncHandler';
import { AppError } from '../utils';
import { logger } from '../lib/logger';
import { perRouteLimit } from '../middleware/security';
import { requireHrmsAccess, requireHrmsModule } from '../middleware/hrmsAccess';
import { scopeOf, UUID_RE } from '../services/hrms/scope';
import {
  CODE_PREFIX_KEY, HR_DEFAULTS_KEY, codePrefixBody, hrDefaultsBody, departmentCreate, departmentUpdate, designationCreate, designationUpdate, documentCreate, documentUpdate,
  employeeCreate, employeeUpdate, entityCreate, entityUpdate, importBody, issueText, locationCreate, locationUpdate, parse, revealBody,
} from '../services/hrms/schemas';
import { bootstrap } from '../services/hrms/bootstrap.service';
import { createMaster, deleteMaster, MasterKind, updateMaster } from '../services/hrms/masters.service';
import * as employees from '../services/hrms/employees.service';
import * as documents from '../services/hrms/documents.service';
import * as privacy from '../services/hrms/privacy.service';
import * as settings from '../services/hrms/settings.service';
import { importEmployees } from '../services/hrms/import.service';
import payrollRoutes from './hrmsPayroll.routes';
import timeRoutes from './hrmsTime.routes';
import lifecycleRoutes from './hrmsLifecycle.routes';
import privacyRoutes from './hrmsPrivacy.routes';
import assetsRoutes from './hrmsAssets.routes';
import benefitsRoutes from './hrmsBenefits.routes';
import compensationRoutes from './hrmsCompensation.routes';
import timesheetsRoutes from './hrmsTimesheets.routes';
import learningRoutes from './hrmsLearning.routes';
import engagementRoutes from './hrmsEngagement.routes';
import talentRoutes from './hrmsTalent.routes';
import recruitmentRoutes from './hrmsRecruitment.routes';
import performanceRoutes from './hrmsPerformance.routes';
import planningRoutes from './hrmsPlanning.routes';
import contractRoutes from './hrmsContract.routes';
import wageRoutes from './hrmsWage.routes';
import verifyRoutes from './hrmsVerify.routes';
import kioskRoutes from './hrmsKiosk.routes';
import identityRoutes from './hrmsIdentity.routes';
import bridgeRoutes from './hrmsBridge.routes';
import paychecksRoutes from './hrmsPaychecks.routes';
import fieldpayRoutes from './hrmsFieldpay.routes';
import monitoringRoutes from './hrmsMonitoring.routes';
import simulateRoutes from './hrmsSimulate.routes';
import radarRoutes from './hrmsRadar.routes';
import leaveBridgeRoutes from './hrmsLeaveBridge.routes';
import * as payrollSettings from '../services/hrms/payroll/settings.service';
import { payrollSettingsBody } from '../services/hrms/payroll/schemas';

const router = Router();

router.use(requireHrmsAccess);

// Personal data: never cache, never accept a large body (1 MB; the global parser allows 2 MB), and throttle like other admin routes.
const MAX_BODY_BYTES = 1_000_000;
const inTest = () => process.env.NODE_ENV === 'test';
router.use((req: Request, res: Response, next: NextFunction) => {
  res.setHeader('Cache-Control', 'no-store');
  if (Number(req.headers['content-length'] ?? 0) > MAX_BODY_BYTES) return next(new AppError(413, 'The request is larger than 1 MB', 'PAYLOAD_TOO_LARGE'));
  return next();
});
router.use(perRouteLimit({ windowMs: 60_000, max: 300, skip: inTest }));

router.use((_req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body: unknown) => (body && typeof body === 'object' && 'success' in (body as object) ? json(body) : json({ success: true, data: body }));
  next();
});

const idParam = (req: Request, name = 'id') => {
  const id = req.params[name];
  if (!UUID_RE.test(id)) throw new AppError(400, 'Invalid id', 'VALIDATION');
  return id;
};
const body = (req: Request) => req.body ?? {};

// ── bootstrap ───────────────────────────────────────────────────────────────
// NOTE: the bootstrap payload still spans HRMS areas, so a client holding only some of them receives more of
// their OWN org's data here than their grants strictly cover. It never crosses an org — that is what
// requireHrmsAccess guarantees — but filtering this payload per granted area is still to do.
router.get('/bootstrap', requireHrmsModule('hrms_core'), asyncHandler(async (req: Request, res: Response) => res.json(await bootstrap(scopeOf(req)))));

// ── payroll (phase 2) ───────────────────────────────────────────────────────
// Same gate, scope, headers, limits, response wrapper and error handler as everything above and below.
router.use('/payroll', requireHrmsModule('hrms_payroll'), payrollRoutes);

// ── time & leave (phase 3) ──────────────────────────────────────────────────
router.use('/time', requireHrmsModule('hrms_time'), timeRoutes);

// ── lifecycle + letters (phase 4) ───────────────────────────────────────────
router.use('/lifecycle', requireHrmsModule('hrms_lifecycle'), lifecycleRoutes);

// ── privacy/DPDP + compliance (phase 5) ─────────────────────────────────────
// The existing GET /access-log (below) is the server access log the Live Privacy page's Access tab reads; it is unchanged.
router.use('/privacy', requireHrmsModule('hrms_privacy'), privacyRoutes);

// ── asset register (phase 6) ─────────────────────────────────────────────────
router.use('/assets', requireHrmsModule('hrms_assets'), assetsRoutes);

// ── benefits (phase 7) ────────────────────────────────────────────────────────
router.use('/benefits', requireHrmsModule('hrms_benefits'), benefitsRoutes);

// ── compensation: pay bands + merit cycle (phase 8) ───────────────────────────
router.use('/compensation', requireHrmsModule('hrms_compensation'), compensationRoutes);

// ── timesheets: projects, weekly sheets, limits (phase 9) ─────────────────────
router.use('/timesheets', requireHrmsModule('hrms_timesheets'), timesheetsRoutes);

// ── learning: courses, assignments, quizzes, certificates (phase 10) ──────────
router.use('/learning', requireHrmsModule('hrms_learning'), learningRoutes);

// ── engagement: pulses, anonymous responses, recognition, exit interviews (phase 11) ──
router.use('/engagement', requireHrmsModule('hrms_engagement'), engagementRoutes);

// ── talent: skills, succession bench, 9-box (phase 12) ────────────────────────
router.use('/talent', requireHrmsModule('hrms_talent'), talentRoutes);

// ── recruitment: openings, candidates, scorecards, offers (phase 13) ──────────
router.use('/recruitment', requireHrmsModule('hrms_recruitment'), recruitmentRoutes);

// ── performance: cycle, goals, reviews, 360, calibration, 1:1s (phase 14) ─────
router.use('/performance', requireHrmsModule('hrms_performance'), performanceRoutes);

// ── workforce planning: the headcount plan, average CTC, scenarios (phase 15) ─
router.use('/planning', requireHrmsModule('hrms_planning'), planningRoutes);

// ── contract labour: contractors, workers, proofs, invoice decisions (phase 16) ─
router.use('/contract', requireHrmsModule('hrms_contract'), contractRoutes);

// ── wage access: the policy, the requests, the advance an approval creates (phase 17) ─
router.use('/wage', requireHrmsModule('hrms_wage'), wageRoutes);

// ── verified onboarding: the pre-joining checks, their consents and the clearance (phase 18).
// The RECORD is real; the external checks are SIMULATED and every response says so. See
// services/hrms/verify/provider.ts for the seam a verification vendor drops into.
router.use('/verify', requireHrmsModule('hrms_verify'), verifyRoutes);

// ── site kiosk: devices, PINs, the gate board, exceptions and corrections (phase 19).
// The PUNCH itself is NOT here: a tablet at a gate cannot be the master admin, so it is a separate
// device-authenticated route at /api/v1/kiosk (routes/kiosk-public.routes.ts), mounted before the auth gate.
router.use('/kiosk', requireHrmsModule('hrms_kiosk'), kioskRoutes);

// ── the HRMS ↔ field-force identity link: which employee record an app login IS.
// Nothing is linked automatically — a wrong link shows one person another person's salary — so this SUGGESTS and a
// human confirms. It is also the path that brings existing logins across as employee records.
router.use('/identity', requireHrmsModule('hrms_identity'), identityRoutes);

// ── the HRMS ↔ field-force attendance bridge (phase 21): field force stays the capture surface, HRMS DERIVES the
// monthly figures payroll pays on, and a human accepts them. A working day nobody recorded is not evidence of
// absence, so the derivation refuses to guess and the accept step makes someone decide.
router.use('/bridge', requireHrmsModule('hrms_bridge'), bridgeRoutes);

// ── pay-run checks (phase 20): the questions somebody about to freeze a run would want answered. They never change a
// payslip and never block a run — a finding is a question for a person, with the numbers it rests on.
router.use('/paychecks', requireHrmsModule('hrms_paychecks'), paychecksRoutes);

// ── fieldpay (phase 22): the field rep's monthly incentive — marginal bands on revenue attainment, the SECOND of the
// three incentive engines, stored with the slab engine's versioning so a rate change never re-prices a past month.
router.use('/fieldpay', requireHrmsModule('hrms_fieldpay'), fieldpayRoutes);

// ── the monitoring ledger (phase 23): what the company does to watch how work is done, on what basis, for how long,
// visible to whom. The record an employee is entitled to read, so it belongs here rather than in a browser's local
// storage. Status moves only through named acts, each logged; a blocked practice cannot be switched on; nothing in
// it ranks or scores a person.
router.use('/monitoring', requireHrmsModule('hrms_monitoring'), monitoringRoutes);

// ── what-if scenarios (phase 24): an increment, a hiring plan, a structure change or a hypothetical statutory
// ceiling, put to the SAME engine real payroll runs on, over this org's own people. Saved scenarios store the
// QUESTION only — every figure is derived on read, so reopening one next quarter asks about the company as it
// stands then. A hypothetical ceiling travels as a parameter and is never written to the rules tables.
router.use('/simulate', requireHrmsModule('hrms_simulate'), simulateRoutes);

// ── the rule radar (phase 24): statutory changes and what each does to THIS company's people, computed from its own
// payroll on read. An item resting on a figure the rules tables hold as a preview value rather than a notification
// is marked unactionable, left out of the upcoming count, and refused as the basis for a dated compliance task.
router.use('/radar', requireHrmsModule('hrms_radar'), radarRoutes);

// ── leave, unified on HRMS (phase 25): leave existed twice — field force owns the apply/approve FLOW, HRMS owns the
// ENTITLEMENT that payroll's paid-leave figure rests on, and an approved leave in the app never moved it. Same
// settlement as the attendance bridge: field force stays the capture surface, HRMS derives, a human accepts. Accept
// is refused while any field-force leave type has no HRMS entitlement set, because those days are leave nobody has
// decided the meaning of.
router.use('/leave-bridge', requireHrmsModule('hrms_leave_bridge'), leaveBridgeRoutes);

// Anything that reaches here matched no sub-router above, so it is the base router's own surface — employees,
// the organisation tree, HR reports. Express runs middleware in order, which is why one line covers them all
// without touching the per-area mounts that already passed their own gate.
router.use(requireHrmsModule('hrms_core'));

// ── organisation structure ──────────────────────────────────────────────────
const MASTER_ROUTES: Array<{ path: string; kind: MasterKind; create: Parameters<typeof parse>[0]; update: Parameters<typeof parse>[0] }> = [
  { path: 'entities', kind: 'entities', create: entityCreate, update: entityUpdate },
  { path: 'locations', kind: 'locations', create: locationCreate, update: locationUpdate },
  { path: 'departments', kind: 'departments', create: departmentCreate, update: departmentUpdate },
  { path: 'designations', kind: 'designations', create: designationCreate, update: designationUpdate },
];
for (const m of MASTER_ROUTES) {
  router.post(`/${m.path}`, asyncHandler(async (req: Request, res: Response) => {
    const { row, created } = await createMaster(scopeOf(req), m.kind, parse(m.create, body(req)));
    res.status(created ? 201 : 200).json(row);
  }));
  router.put(`/${m.path}/:id`, asyncHandler(async (req: Request, res: Response) => {
    res.json(await updateMaster(scopeOf(req), m.kind, idParam(req), parse(m.update, body(req))));
  }));
  router.delete(`/${m.path}/:id`, asyncHandler(async (req: Request, res: Response) => {
    res.json(await deleteMaster(scopeOf(req), m.kind, idParam(req)));
  }));
}

// ── employees ───────────────────────────────────────────────────────────────
router.post('/employees/import', asyncHandler(async (req: Request, res: Response) => {
  const { rows, dry_run } = parse(importBody, body(req));
  const result = await importEmployees(scopeOf(req), rows, dry_run === true);
  res.status(!result.dry_run && result.created > 0 ? 201 : 200).json(result);
}));
router.post('/employees', asyncHandler(async (req: Request, res: Response) => {
  const { employee, created } = await employees.createEmployee(scopeOf(req), parse(employeeCreate, body(req)));
  res.status(created ? 201 : 200).json(employee);
}));
router.put('/employees/:id', asyncHandler(async (req: Request, res: Response) => {
  res.json(await employees.updateEmployee(scopeOf(req), idParam(req), parse(employeeUpdate, body(req))));
}));
router.delete('/employees/:id', asyncHandler(async (req: Request, res: Response) => {
  res.json(await employees.deleteEmployee(scopeOf(req), idParam(req)));
}));

// documents (metadata only; file upload is a later phase)
router.post('/employees/:id/documents', asyncHandler(async (req: Request, res: Response) => {
  const { document, created } = await documents.addDocument(scopeOf(req), idParam(req), parse(documentCreate, body(req)));
  res.status(created ? 201 : 200).json(document);
}));
router.put('/employees/:id/documents/:docId', asyncHandler(async (req: Request, res: Response) => {
  res.json(await documents.updateDocument(scopeOf(req), idParam(req), idParam(req, 'docId'), parse(documentUpdate, body(req))));
}));
router.delete('/employees/:id/documents/:docId', asyncHandler(async (req: Request, res: Response) => {
  res.json(await documents.deleteDocument(scopeOf(req), idParam(req), idParam(req, 'docId')));
}));

// reveal a sensitive value (needs a reason; written to the access log) + read the log
router.post('/employees/:id/reveal', perRouteLimit({ windowMs: 60_000, max: 30, skip: inTest }), asyncHandler(async (req: Request, res: Response) => {
  const { field, reason } = parse(revealBody, body(req));
  res.json(await privacy.revealField(scopeOf(req), idParam(req), field, reason));
}));
router.get('/access-log', asyncHandler(async (req: Request, res: Response) => {
  const employeeId = req.query.employee_id === undefined ? undefined : String(req.query.employee_id);
  if (employeeId !== undefined && !UUID_RE.test(employeeId)) throw new AppError(400, 'employee_id: Invalid id', 'VALIDATION');
  const limit = parseInt(String(req.query.limit ?? '200'), 10);
  res.json(await privacy.listAccessLog(scopeOf(req), employeeId, Number.isFinite(limit) ? limit : 200));
}));

// ── settings ────────────────────────────────────────────────────────────────
router.put('/settings/:key', asyncHandler(async (req: Request, res: Response) => {
  if (req.params.key === payrollSettings.PAYROLL_KEY) {
    res.json(await payrollSettings.setPayrollSettings(scopeOf(req), parse(payrollSettingsBody, body(req)).overtime_rule));
    return;
  }
  if (req.params.key === HR_DEFAULTS_KEY) {
    res.json(await settings.setHrDefaults(scopeOf(req), parse(hrDefaultsBody, body(req)).value));
    return;
  }
  if (req.params.key !== CODE_PREFIX_KEY) throw new AppError(404, 'Unknown setting', 'NOT_FOUND');
  res.json(await settings.setCodePrefix(scopeOf(req), parse(codePrefixBody, body(req)).value));
}));

// ── errors ──────────────────────────────────────────────────────────────────
// HRMS answers its own errors. The app-wide handler logs the request BODY (which here can hold a PAN or a bank account
// number) and turns every 5xx into a bare "Internal server error", which would also hide the 503 HRMS_NOT_READY the
// dashboard shows a "storage is not set up" state for. This one logs the route and status only, never the body.
const EXPOSED_5XX = new Set(['HRMS_NOT_READY', 'HRMS_KEY_MISSING', 'HRMS_KEY_INVALID', 'DECRYPT_FAILED']);

// eslint-disable-next-line @typescript-eslint/no-unused-vars
router.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) return next(err);
  let status = 500;
  let code = 'INTERNAL_ERROR';
  let message = 'Internal server error';
  if (err instanceof AppError) {
    status = err.statusCode;
    code = err.code ?? (status >= 500 ? 'INTERNAL_ERROR' : 'ERROR');
    if (status < 500 || EXPOSED_5XX.has(code)) message = err.message; else code = 'INTERNAL_ERROR';
  } else if (err instanceof ZodError) {
    status = 400; code = 'VALIDATION'; message = issueText(err.issues);
  } else if ((err as { type?: string })?.type === 'entity.too.large') {
    status = 413; code = 'PAYLOAD_TOO_LARGE'; message = 'The request is larger than 1 MB';
  }
  const line = `[hrms] ${req.method} ${req.baseUrl}${req.path} -> ${status} ${code}`;
  if (status >= 500 && code !== 'HRMS_NOT_READY') logger.error(`${line}: ${(err as { message?: string })?.message ?? 'unknown'}`);
  else logger.warn(line);
  res.status(status).json({ success: false, error: message, code, ...((req as { id?: string }).id ? { request_id: (req as { id?: string }).id } : {}) });
});

export default router;
