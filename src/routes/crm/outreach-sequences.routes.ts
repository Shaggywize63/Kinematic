/**
 * AI-drafted outreach sequences (Module 8) — draft/edit/activate/pause/
 * resume/cancel a per-lead sequence. The sweep that actually sends due
 * steps (runDueSteps) lives in outreachSequence.service.ts / the
 * outreach-sequence-sweep cron, not here.
 */
import { Router, Request, Response, NextFunction } from 'express';
import {
  draftSequence,
  getSequencesForLead,
  updateStep,
  activateSequence,
  pauseSequence,
  resumeSequence,
  cancelSequence,
} from '../../services/crm/ai/outreachSequence.service';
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
  '/:leadId/draft',
  wrap(async (req, res) => {
    const auth = req as AuthRequest;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const user = auth.user! as any;

    const lead = await loadScopedLead(user.org_id, user.client_id, req.params.leadId);
    if (!lead) return res.status(404).json({ success: false, error: 'Lead not found' });

    const goal = typeof req.body?.goal === 'string' ? req.body.goal : null;
    const sequence = await draftSequence(user.org_id, req.params.leadId, user.id ?? null, goal);
    if (!sequence) return res.status(502).json({ success: false, error: 'Could not draft a sequence right now — try again.', code: 'DRAFT_FAILED' });
    return res.json({ success: true, data: sequence });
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

    const data = await getSequencesForLead(user.org_id, req.params.leadId);
    return res.json({ success: true, data });
  }),
);

router.patch(
  '/steps/:stepId',
  wrap(async (req, res) => {
    const auth = req as AuthRequest;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const user = auth.user! as any;
    const { subject, body, day_offset } = req.body ?? {};
    const data = await updateStep(user.org_id, req.params.stepId, { subject, body, day_offset });
    return res.json({ success: true, data });
  }),
);

router.post(
  '/:sequenceId/activate',
  wrap(async (req, res) => {
    const auth = req as AuthRequest;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const user = auth.user! as any;
    const data = await activateSequence(user.org_id, req.params.sequenceId);
    return res.json({ success: true, data });
  }),
);

router.post(
  '/:sequenceId/pause',
  wrap(async (req, res) => {
    const auth = req as AuthRequest;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const user = auth.user! as any;
    await pauseSequence(user.org_id, req.params.sequenceId);
    return res.json({ success: true });
  }),
);

router.post(
  '/:sequenceId/resume',
  wrap(async (req, res) => {
    const auth = req as AuthRequest;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const user = auth.user! as any;
    await resumeSequence(user.org_id, req.params.sequenceId);
    return res.json({ success: true });
  }),
);

router.post(
  '/:sequenceId/cancel',
  wrap(async (req, res) => {
    const auth = req as AuthRequest;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const user = auth.user! as any;
    await cancelSequence(user.org_id, req.params.sequenceId);
    return res.json({ success: true });
  }),
);

export default router;
