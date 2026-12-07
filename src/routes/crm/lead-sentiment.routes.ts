/**
 * Sentiment-triggered escalation (Module 6) — the one manual action: a
 * manager marking an escalation "seen, handling it". The sentiment reading
 * itself only ever comes from an inbound WhatsApp reply or a lead note (see
 * sentimentEscalation.service.ts); there's no "re-check" button here since
 * there's no static lead field to re-infer from.
 */
import { Router, Request, Response, NextFunction } from 'express';
import { acknowledgeEscalation } from '../../services/crm/ai/sentimentEscalation.service';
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

async function loadScopedLead(org_id: string, client_id: string | null | undefined, leadId: string) {
  let q = supabaseAdmin
    .from('crm_leads')
    .select('id')
    .eq('org_id', org_id)
    .eq('id', leadId)
    .is('deleted_at', null);
  if (client_id) q = q.eq('client_id', client_id);
  const { data } = await q.maybeSingle();
  return data;
}

router.post(
  '/:leadId/acknowledge',
  wrap(async (req, res) => {
    const auth = req as AuthRequest;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const user = auth.user! as any;

    const lead = await loadScopedLead(user.org_id, user.client_id, req.params.leadId);
    if (!lead) return res.status(404).json({ success: false, error: 'Lead not found' });

    await acknowledgeEscalation(user.org_id, req.params.leadId);
    return res.json({ success: true });
  }),
);

export default router;
