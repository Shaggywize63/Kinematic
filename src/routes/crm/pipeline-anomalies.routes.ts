/**
 * Pipeline anomaly detection (Module 7) — the dashboard's active-anomalies
 * feed, a manager's acknowledge, and an on-demand "check now" sweep scoped
 * to the caller's own org. The periodic, project-wide sweep that keeps this
 * fresh without anyone asking lives in pipelineAnomaly.service.ts / the
 * pipeline-anomaly-sweep cron, not here.
 */
import { Router, Request, Response, NextFunction } from 'express';
import { listActiveAnomalies, acknowledgeAnomaly, runPipelineAnomalySweep } from '../../services/crm/ai/pipelineAnomaly.service';
import type { AuthRequest } from '../../types';
import { requireModule } from '../../middleware/rbac';

const router: Router = Router();
router.use(requireModule('crm'));

function wrap(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
) {
  return (req: Request, res: Response, next: NextFunction) =>
    fn(req, res, next).catch(next);
}

router.get(
  '/',
  wrap(async (req, res) => {
    const auth = req as AuthRequest;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const user = auth.user! as any;
    const data = await listActiveAnomalies(user.org_id, user.client_id ?? null);
    return res.json({ success: true, data });
  }),
);

router.post(
  '/check-now',
  wrap(async (req, res) => {
    const auth = req as AuthRequest;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const user = auth.user! as any;
    const result = await runPipelineAnomalySweep({ orgId: user.org_id });
    const data = await listActiveAnomalies(user.org_id, user.client_id ?? null);
    return res.json({ success: true, data: { ...result, anomalies: data } });
  }),
);

router.post(
  '/:id/acknowledge',
  wrap(async (req, res) => {
    const auth = req as AuthRequest;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const user = auth.user! as any;
    await acknowledgeAnomaly(user.org_id, req.params.id, user.id ?? null);
    return res.json({ success: true });
  }),
);

export default router;
