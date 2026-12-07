/**
 * "Zapier / Make" marketplace card — admin CRUD for API keys + outbound
 * webhook subscriptions. Mounted under the authenticated CRM router
 * (requireAdminOrAbove), alongside the other Settings → Integrations CRUD.
 * See services/crm/developerApi/{apiKeys,webhooks}.service.ts.
 */
import { Router } from 'express';
import crypto from 'crypto';
import { z } from 'zod';
import { supabaseAdmin } from '../../lib/supabase';
import { createKey, listKeys, revokeKey } from '../../services/crm/developerApi/apiKeys.service';
import { requireAdminOrAbove } from '../../middleware/auth';
import { asyncHandler, ok, created, badRequest } from '../../utils';
import type { AuthRequest } from '../../types';

const router = Router();
router.use(requireAdminOrAbove);

function orgId(req: AuthRequest): string { return req.user!.org_id; }
function clientId(req: AuthRequest): string | null {
  const h = req.headers['x-client-id'];
  return typeof h === 'string' && h ? h : null;
}

// ── API keys ───────────────────────────────────────────────────────────
const createKeySchema = z.object({ label: z.string().min(1).max(120) });

router.get('/api-keys', asyncHandler<AuthRequest>(async (req, res) => {
  ok(res, await listKeys(orgId(req), clientId(req)));
}));

router.post('/api-keys', asyncHandler<AuthRequest>(async (req, res) => {
  const { label } = createKeySchema.parse(req.body ?? {});
  const result = await createKey(orgId(req), clientId(req), label, req.user!.id);
  // The raw key is returned ONCE, here, and never again.
  created(res, result);
}));

router.delete('/api-keys/:id', asyncHandler<AuthRequest>(async (req, res) => {
  await revokeKey(orgId(req), req.params.id);
  res.status(204).end();
}));

// ── Webhook subscriptions ────────────────────────────────────────────────
const createSubSchema = z.object({
  label: z.string().min(1).max(120),
  event: z.enum(['lead.created', 'deal.won']),
  target_url: z.string().url().max(2048),
});

router.get('/webhook-subscriptions', asyncHandler<AuthRequest>(async (req, res) => {
  const cid = clientId(req);
  let q = supabaseAdmin.from('crm_webhook_subscriptions')
    .select('id, label, event, target_url, is_active, created_at, last_triggered_at, last_status, last_error')
    .eq('org_id', orgId(req)).order('created_at', { ascending: false });
  if (cid) q = q.or(`client_id.is.null,client_id.eq.${cid}`);
  const { data, error } = await q;
  if (error) return badRequest(res, error.message);
  ok(res, data ?? []);
}));

router.post('/webhook-subscriptions', asyncHandler<AuthRequest>(async (req, res) => {
  const body = createSubSchema.parse(req.body ?? {});
  if (!/^https:\/\//.test(body.target_url)) return badRequest(res, 'target_url must be https');
  const secret = crypto.randomBytes(24).toString('base64url');
  const { data, error } = await supabaseAdmin.from('crm_webhook_subscriptions').insert({
    org_id: orgId(req),
    client_id: clientId(req),
    label: body.label,
    event: body.event,
    target_url: body.target_url,
    secret,
    created_by: req.user!.id,
  }).select('id, label, event, target_url, is_active, created_at').single();
  if (error) return badRequest(res, error.message);
  // The signing secret is returned ONCE, here, and never again — the admin
  // pastes it into the Zap/Scenario's "verify the signature" step if they
  // use one, or just copies the webhook docs snippet as-is.
  created(res, { ...data, secret });
}));

router.patch('/webhook-subscriptions/:id', asyncHandler<AuthRequest>(async (req, res) => {
  const patch: Record<string, unknown> = {};
  if (typeof req.body?.is_active === 'boolean') patch.is_active = req.body.is_active;
  if (Object.keys(patch).length === 0) return badRequest(res, 'Nothing to update');
  const { error } = await supabaseAdmin.from('crm_webhook_subscriptions').update(patch)
    .eq('org_id', orgId(req)).eq('id', req.params.id);
  if (error) return badRequest(res, error.message);
  res.status(204).end();
}));

router.delete('/webhook-subscriptions/:id', asyncHandler<AuthRequest>(async (req, res) => {
  const { error } = await supabaseAdmin.from('crm_webhook_subscriptions').delete()
    .eq('org_id', orgId(req)).eq('id', req.params.id);
  if (error) return badRequest(res, error.message);
  res.status(204).end();
}));

export default router;
