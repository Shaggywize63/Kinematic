/**
 * Outbound webhook dispatch — the "Zapier / Make" marketplace card's trigger
 * half. Not a listed native Zapier/Make app (that needs a platform
 * submission + review, out of scope here) — a client instead pastes their
 * own "Webhooks by Zapier: Catch Hook" / Make "Custom webhook" URL into a
 * subscription row, and we POST a signed JSON payload there on the two
 * supported events. See apiKeys.service.ts for the companion inbound half
 * (a scoped key for calling back into Kinematic from the same Zap/Scenario).
 *
 * Fire-and-forget by design: a slow or dead client endpoint must never add
 * latency to a lead-create or deal-win request, and a failure here must
 * never fail that request — dispatch() always swallows its own errors
 * (recorded on the subscription row for the admin UI) and the caller never
 * awaits it on the response path.
 */
import crypto from 'crypto';
import { supabaseAdmin } from '../../../lib/supabase';
import { logger } from '../../../lib/logger';

export type WebhookEvent = 'lead.created' | 'deal.won';

const DISPATCH_TIMEOUT_MS = 5000;

interface Subscription {
  id: string;
  target_url: string;
  secret: string;
  client_id: string | null;
}

/** Best-effort — never throws, never awaited by the caller's response path. */
export async function dispatch(orgId: string, clientId: string | null, event: WebhookEvent, payload: Record<string, unknown>): Promise<void> {
  try {
    const { data } = await supabaseAdmin
      .from('crm_webhook_subscriptions')
      .select('id, target_url, secret, client_id')
      .eq('org_id', orgId)
      .eq('event', event)
      .eq('is_active', true);
    const subs = (data ?? []) as Subscription[];
    // A subscription with no client_id fires for every client in the org;
    // one scoped to a client only fires for that client's events.
    const matching = subs.filter((s) => !s.client_id || s.client_id === clientId);
    await Promise.all(matching.map((s) => sendOne(s, event, payload)));
  } catch (e: any) {
    logger.warn(`[webhooks] dispatch lookup failed org=${orgId} event=${event}: ${e?.message || e}`);
  }
}

async function sendOne(sub: Subscription, event: WebhookEvent, payload: Record<string, unknown>): Promise<void> {
  const body = JSON.stringify({ event, data: payload, sent_at: new Date().toISOString() });
  const signature = crypto.createHmac('sha256', sub.secret).update(body).digest('hex');
  let status: number | null = null;
  let error: string | null = null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DISPATCH_TIMEOUT_MS);
    try {
      const r = await fetch(sub.target_url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Kinematic-Signature': `sha256=${signature}`, 'X-Kinematic-Event': event },
        body,
        signal: controller.signal,
      });
      status = r.status;
      if (!r.ok) error = `HTTP ${r.status}`;
    } finally {
      clearTimeout(timer);
    }
  } catch (e: any) {
    error = e?.message || 'request failed';
  }
  await supabaseAdmin.from('crm_webhook_subscriptions').update({
    last_triggered_at: new Date().toISOString(),
    last_status: status,
    last_error: error,
  }).eq('id', sub.id);
}
