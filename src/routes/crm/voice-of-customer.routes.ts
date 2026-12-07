/**
 * Voice-of-customer trend mining (Module 9) -- the dashboard's read-only
 * themes feed, and an on-demand "check now" sweep scoped to the caller's
 * own (org, client) pair. The periodic, project-wide sweep that keeps this
 * fresh without anyone asking lives in voiceOfCustomer.service.ts / the
 * voice-of-customer-sweep cron, not here. No acknowledge route -- this is
 * an insights feed, not an alert, so there's nothing to action.
 */
import { Router, Request, Response, NextFunction } from 'express';
import { listVoiceOfCustomerThemes, runVoiceOfCustomerSweep } from '../../services/crm/ai/voiceOfCustomer.service';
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
    const data = await listVoiceOfCustomerThemes(user.org_id, user.client_id ?? null);
    return res.json({ success: true, data });
  }),
);

router.post(
  '/check-now',
  wrap(async (req, res) => {
    const auth = req as AuthRequest;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const user = auth.user! as any;
    const result = await runVoiceOfCustomerSweep({ orgId: user.org_id, clientId: user.client_id ?? null });
    const data = await listVoiceOfCustomerThemes(user.org_id, user.client_id ?? null);
    return res.json({ success: true, data: { ...result, themes: data } });
  }),
);

export default router;
