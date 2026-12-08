/**
 * AI lead routing preview — ranks a candidate pool for a given lead so the
 * dashboard can show "why" before (or without) an assignment rule firing.
 * The actual assignment on lead create still goes through
 * assignment.service.ts / leadRouting.service.ts directly — this route is
 * read-only, for the Settings rule editor and the lead-detail explain panel.
 */
import { Router, Request, Response, NextFunction } from 'express';
import { rankCandidates } from '../../services/crm/ai/leadRouting.service';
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

const MAX_POOL = 50;

router.post(
  '/preview/:leadId',
  wrap(async (req, res) => {
    const auth = req as AuthRequest;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const user = auth.user! as any;
    const pool = Array.isArray(req.body?.candidate_ids)
      ? (req.body.candidate_ids as unknown[]).map(String).slice(0, MAX_POOL)
      : [];
    if (!pool.length) {
      return res.status(400).json({ success: false, error: 'candidate_ids is required and must be non-empty' });
    }

    let q = supabaseAdmin
      .from('crm_leads')
      .select('source_id, city, state, industry, is_b2c')
      .eq('org_id', user.org_id)
      .eq('id', req.params.leadId)
      .is('deleted_at', null);
    if (user.client_id) q = q.eq('client_id', user.client_id);
    const { data: lead } = await q.maybeSingle();
    if (!lead) return res.status(404).json({ success: false, error: 'Lead not found' });

    const ranked = await rankCandidates(user.org_id, pool, lead as Record<string, unknown>);
    return res.json({ success: true, data: ranked });
  }),
);

export default router;
