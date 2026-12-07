/**
 * Lead enrichment (Module 4) — on-demand "Enrich now" for a single lead.
 * The automatic one-shot run on lead create lives in leads.service.ts
 * (createLead → enrichLeadAsync), not here; this route is the dashboard's
 * manual re-run (e.g. a lead that was never enriched, or whose requirement
 * changed since).
 */
import { Router, Request, Response, NextFunction } from 'express';
import { enrichLead } from '../../services/crm/ai/leadEnrichment.service';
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

router.post(
  '/:leadId',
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

    const result = await enrichLead(user.org_id, req.params.leadId);
    return res.json({ success: true, data: result });
  }),
);

export default router;
