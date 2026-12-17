/**
 * Missed-call WhatsApp follow-up.
 *
 * When a guest's incoming call is missed, send them an approved WhatsApp template
 * (once). Driven by the call report the webhook / pull already records
 * (callMetrics + crm_telephony_calls), configured per tenant on the Call Recording
 * integration:
 *
 *   config.missed_call_whatsapp = {
 *     enabled: true,
 *     template_id: "<crm_whatsapp_templates.id>",   // must be Meta-approved
 *     variables: { "1": "{caller}" },                // optional; tokens: {caller} {did}
 *     cooldown_minutes: 60,                          // per guest number (default 60)
 *     max_age_minutes: 360                           // ignore calls older than this (default 6h)
 *   }
 *
 * Off unless `enabled` and `template_id` are set, so deploying this changes nothing for
 * any other tenant. Sends are deduplicated by an atomic claim on
 * crm_telephony_calls.missed_notified_at, so the webhook and the pull reconcile (and
 * their retries) cannot message the same missed call twice.
 */
import { supabaseAdmin } from '../../../lib/supabase';
import { logger } from '../../../lib/logger';
import { sendWhatsapp } from '../whatsapp.service';
import type { CallMetrics } from './callMetrics';

const TABLE = 'crm_telephony_calls';

export interface MissedCallWhatsappConfig {
  enabled?: boolean;
  template_id?: string;
  variables?: Record<string, string>;
  cooldown_minutes?: number;
  max_age_minutes?: number;
}

export function readConfig(integrationConfig: Record<string, unknown> | null | undefined): MissedCallWhatsappConfig | null {
  const c = integrationConfig?.missed_call_whatsapp as MissedCallWhatsappConfig | undefined;
  if (!c || c.enabled !== true || !c.template_id) return null;
  return c;
}

/** Digits with country code for the WhatsApp API: a bare 10-digit Indian number gets 91. */
export function toWhatsappNumber(raw: string | null | undefined): string | null {
  const d = String(raw ?? '').replace(/\D/g, '');
  if (d.length === 10) return `91${d}`;
  if (d.length === 11 && d.startsWith('0')) return `91${d.slice(1)}`;
  if (d.length >= 11 && d.length <= 15) return d;
  return null;
}

/** Pure decision: should this call report trigger the message? (Returns the reason when not.) */
export function shouldNotify(m: CallMetrics, cfg: MissedCallWhatsappConfig | null, now = Date.now()): { ok: true } | { ok: false; reason: string } {
  if (!cfg) return { ok: false, reason: 'not enabled' };
  if (m.call_status !== 'missed') return { ok: false, reason: 'not a missed call' };
  // Only calls the guest made to us. A missed OUTGOING call (agent rang, guest did not pick up)
  // must never message the guest, and an unknown direction is not guessed.
  if (m.call_direction !== 'incoming') return { ok: false, reason: `direction is ${m.call_direction ?? 'unknown'}, not incoming` };
  if (!toWhatsappNumber(m.customer_number)) return { ok: false, reason: 'no usable guest number' };
  const maxAgeMs = (cfg.max_age_minutes ?? 360) * 60_000;
  if (m.started_at && now - Date.parse(m.started_at) > maxAgeMs) return { ok: false, reason: 'call too old' };
  return { ok: true };
}

function fillVariables(vars: Record<string, string> | undefined, m: CallMetrics): Record<string, string> | undefined {
  if (!vars) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars)) {
    out[k] = String(v).replace(/\{caller\}/g, m.customer_number ?? '').replace(/\{did\}/g, m.did_number ?? '');
  }
  return out;
}

/**
 * Send the follow-up for one call report if it qualifies. Never throws: this runs inside
 * the call webhook / reconcile, which must not fail because WhatsApp is down.
 */
export async function maybeSendMissedCallWhatsapp(args: {
  org_id: string; provider: string; call_key: string;
  metrics: CallMetrics; integrationConfig: Record<string, unknown> | null | undefined;
}): Promise<'sent' | 'skipped' | 'failed'> {
  const { org_id, provider, call_key, metrics } = args;
  try {
    const cfg = readConfig(args.integrationConfig);
    const decision = shouldNotify(metrics, cfg);
    if (!decision.ok || !cfg || !call_key) return 'skipped';
    const to = toWhatsappNumber(metrics.customer_number)!;

    // Per-guest cooldown: a guest who rings three times in a row gets one message.
    const cooldownMs = (cfg.cooldown_minutes ?? 60) * 60_000;
    const since = new Date(Date.now() - cooldownMs).toISOString();
    const { data: recent } = await supabaseAdmin.from(TABLE).select('id')
      .eq('org_id', org_id).eq('customer_number', metrics.customer_number!).gte('missed_notified_at', since).limit(1);
    if (recent && recent.length) return 'skipped';

    // Atomic claim: only the caller that flips missed_notified_at from NULL proceeds.
    const { data: claimed, error: claimErr } = await supabaseAdmin.from(TABLE)
      .update({ missed_notified_at: new Date().toISOString() })
      .eq('org_id', org_id).eq('provider', provider).eq('call_key', call_key)
      .eq('call_status', 'missed').is('missed_notified_at', null)
      .select('id, lead_id');
    if (claimErr) { logger.warn(`[missed-wa] claim failed: ${claimErr.message}`); return 'skipped'; }
    if (!claimed || !claimed.length) return 'skipped'; // already notified (or the report row is not there yet)

    const res = await sendWhatsapp({
      org_id, to,
      template_id: cfg.template_id,
      template_variables: fillVariables(cfg.variables, metrics),
      lead_id: (claimed[0] as { lead_id?: string | null }).lead_id ?? null,
    });
    if (res.status === 'sent') return 'sent';

    // A transient failure releases the claim so the next report / pull tick retries; a permanent one
    // (unapproved template, bad number) stays claimed so we do not retry it forever.
    logger.warn(`[missed-wa] send failed call=${call_key} retryable=${res.retryable}: ${res.error}`);
    if (res.retryable) {
      await supabaseAdmin.from(TABLE).update({ missed_notified_at: null })
        .eq('org_id', org_id).eq('provider', provider).eq('call_key', call_key);
    }
    return 'failed';
  } catch (e: any) {
    logger.warn(`[missed-wa] failed: ${e?.message || e}`);
    return 'failed';
  }
}
