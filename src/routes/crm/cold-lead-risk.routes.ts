/**
 * Cold-lead / ghosting-risk preview — on-demand score for a single lead
 * (dashboard's "at risk of going cold" chip). The periodic sweep that keeps
 * every open lead's stored ghost_risk_score fresh for list sort/filter lives
 * in coldLeadRisk.service.ts / the cold-lead-risk-sweep cron, not here.
 */
import { Router, Request, Response, NextFunction } from 'express';
import { computeGhostRiskForLead } from '../../services/crm/ai/coldLeadRisk.service';
import { supabaseAdmin } from '../../lib/supabase';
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
  '/preview/:leadId',
  wrap(async (req, res) => {
    const auth = req as AuthRequest;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const user = auth.user! as any;

    let q = supabaseAdmin
      .from('crm_leads')
      .select('id')
      .eq('org_id', user.org_id)
      .eq('id', req.params.leadId)
      .is('deleted_at', null);
    if (user.client_id) q = q.eq('client_id', user.client_id);
    const { data: lead } = await q.maybeSingle();
    if (!lead) return res.status(404).json({ success: false, error: 'Lead not found' });

    const result = await computeGhostRiskForLead(user.org_id, req.params.leadId);
    return res.json({ success: true, data: result });
  }),
);

export default router;
