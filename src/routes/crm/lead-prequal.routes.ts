/**
 * Module 2 (conversational pre-qualification bot) — manual start + status.
 * The actual conversation continuation happens inside the WhatsApp inbound
 * webhook (whatsapp-webhook-public.routes.ts → leadPrequal.service.ts), not
 * here; this router only covers what the dashboard calls directly.
 */
import { Router, Request, Response, NextFunction } from 'express';
import { startPrequalSession, getPrequalStatus } from '../../services/crm/ai/leadPrequal.service';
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
  '/start/:leadId',
  wrap(async (req, res) => {
    const auth = req as AuthRequest;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const user = auth.user! as any;

    const lead = await loadScopedLead(user.org_id, user.client_id, req.params.leadId);
    if (!lead) return res.status(404).json({ success: false, error: 'Lead not found' });

    const session = await startPrequalSession(user.org_id, req.params.leadId, { user_id: user.id });
    return res.json({ success: true, data: session });
  }),
);

router.get(
  '/:leadId',
  wrap(async (req, res) => {
    const auth = req as AuthRequest;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const user = auth.user! as any;

    const lead = await loadScopedLead(user.org_id, user.client_id, req.params.leadId);
    if (!lead) return res.status(404).json({ success: false, error: 'Lead not found' });

    const session = await getPrequalStatus(user.org_id, req.params.leadId);
    return res.json({ success: true, data: session });
  }),
);

export default router;
