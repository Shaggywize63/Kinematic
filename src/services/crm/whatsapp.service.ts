/**
 * WhatsApp send + listLogs + inbound webhook handlers. Mirrors emails.service
 * patterns; uses crm_whatsapp_logs for both directions.
 */
import { supabaseAdmin } from '../../lib/supabase';
import { AppError } from '../../utils';
import { logger } from '../../lib/logger';
import { resolveWhatsappProvider, fromPhoneFor } from './whatsappConnection.service';
import { applyRecipientStatus, handleInbound } from './broadcast.service';
import { findOrCreateLead } from './integrations/dedup.orchestrator';

/** owner_id + client_id for whichever entity a message is being attached to —
 *  one lookup, reused for both the activity's tenancy stamp and its owner. */
async function resolveEntityScope(org_id: string, ids: {
  lead_id?: string | null; contact_id?: string | null; deal_id?: string | null;
}): Promise<{ client_id: string | null; owner_id: string | null }> {
  try {
    if (ids.lead_id) {
      const { data } = await supabaseAdmin.from('crm_leads').select('client_id, owner_id')
        .eq('org_id', org_id).eq('id', ids.lead_id).maybeSingle();
      const r = data as { client_id?: string | null; owner_id?: string | null } | null;
      return { client_id: r?.client_id ?? null, owner_id: r?.owner_id ?? null };
    }
    if (ids.contact_id) {
      const { data } = await supabaseAdmin.from('crm_contacts').select('client_id, owner_id')
        .eq('org_id', org_id).eq('id', ids.contact_id).maybeSingle();
      const r = data as { client_id?: string | null; owner_id?: string | null } | null;
      return { client_id: r?.client_id ?? null, owner_id: r?.owner_id ?? null };
    }
    if (ids.deal_id) {
      const { data } = await supabaseAdmin.from('crm_deals').select('client_id, owner_id')
        .eq('org_id', org_id).eq('id', ids.deal_id).maybeSingle();
      const r = data as { client_id?: string | null; owner_id?: string | null } | null;
      return { client_id: r?.client_id ?? null, owner_id: r?.owner_id ?? null };
    }
  } catch { /* best-effort — the activity log is a mirror, never load-bearing */ }
  return { client_id: null, owner_id: null };
}

/** Mirror a WhatsApp message onto the lead/contact/deal's activity timeline
 *  (type 'whatsapp') so a conversation shows up alongside calls/emails/notes,
 *  not only in the dedicated WhatsApp inbox. crm_whatsapp_logs stays the
 *  source of truth for delivery/read status and the inbox view; this is a
 *  denormalised, best-effort mirror — never block the send/webhook on it. */
async function logWhatsappActivity(opts: {
  org_id: string;
  direction: 'inbound' | 'outbound';
  subject: string;
  body?: string | null;
  lead_id?: string | null;
  contact_id?: string | null;
  deal_id?: string | null;
  created_by?: string | null;
}): Promise<void> {
  if (!opts.lead_id && !opts.contact_id && !opts.deal_id) return; // nothing to attach the timeline entry to
  try {
    const { client_id, owner_id } = await resolveEntityScope(opts.org_id, opts);
    const now = new Date().toISOString();
    await supabaseAdmin.from('crm_activities').insert({
      org_id: opts.org_id,
      client_id,
      type: 'whatsapp',
      direction: opts.direction,
      status: 'completed',
      completed_at: now,
      subject: opts.subject,
      body: opts.body ?? null,
      lead_id: opts.lead_id ?? null,
      contact_id: opts.contact_id ?? null,
      deal_id: opts.deal_id ?? null,
      owner_id,
      assigned_to: owner_id,
      created_by: opts.created_by ?? null,
    });
  } catch (e: any) {
    logger.warn(`[whatsapp] activity mirror failed: ${e?.message || e}`);
  }
}

/** Get (or lazily create) the org's "WhatsApp" lead source so inbound-created
 *  leads are attributed to the channel. */
async function getOrCreateWhatsappSource(org_id: string): Promise<string | null> {
  try {
    const { data: existing } = await supabaseAdmin.from('crm_lead_sources')
      .select('id').eq('org_id', org_id).ilike('name', 'WhatsApp').is('deleted_at', null).limit(1).maybeSingle();
    if ((existing as any)?.id) return (existing as any).id;
    const { data: created } = await supabaseAdmin.from('crm_lead_sources')
      .insert({ org_id, name: 'WhatsApp' }).select('id').single();
    return (created as any)?.id ?? null;
  } catch (e: any) {
    logger.warn(`[whatsapp] resolve source failed: ${e?.message || e}`);
    return null;
  }
}

/** WhatsApp lead-capture is OPT-IN per org (crm_settings.config.whatsapp_lead_capture
 *  === true). Default OFF so existing tenants are unchanged — an unknown number
 *  messaging in does not silently start creating leads unless the org enabled it. */
async function whatsappLeadCaptureEnabled(org_id: string): Promise<boolean> {
  try {
    const { data } = await supabaseAdmin.from('crm_settings').select('config').eq('org_id', org_id).limit(1);
    const cfg = ((data?.[0] as any)?.config ?? {}) as Record<string, unknown>;
    return cfg.whatsapp_lead_capture === true;
  } catch { return false; }
}

/** Is this number an active user of the org (users.mobile)? Only digits reach the PostgREST filter. */
async function isOrgUserPhone(org_id: string, phone: string): Promise<boolean> {
  const last10 = String(phone).replace(/\D/g, '').slice(-10);
  if (last10.length !== 10) return false;
  try {
    const { data } = await supabaseAdmin.from('users').select('id')
      .eq('org_id', org_id).eq('is_active', true).is('deleted_at', null)
      .or(`mobile.eq.${last10},mobile.eq.+91${last10},mobile.eq.91${last10},mobile.eq.0${last10}`).limit(1);
    return !!(data && data.length);
  } catch { return false; }
}

export interface SendWhatsappInput {
  org_id: string;
  user_id?: string;
  to: string;
  body_text?: string;
  template_id?: string | null;
  template_variables?: Record<string, string>;
  /** Quick-reply button payloads, in button order (see templateComponents). */
  template_buttons?: string[];
  media_url?: string;
  media_type?: 'image' | 'document' | 'audio' | 'video' | 'sticker';
  lead_id?: string | null;
  contact_id?: string | null;
  deal_id?: string | null;
}

export async function sendWhatsapp(input: SendWhatsappInput) {
  let templateName: string | undefined;
  let templateLang: string | undefined;
  let renderedBody: string | undefined = input.body_text;
  if (input.template_id) {
    const { data: tpl } = await supabaseAdmin.from('crm_whatsapp_templates').select('*')
      .eq('org_id', input.org_id).eq('id', input.template_id).maybeSingle();
    if (tpl) {
      templateName = tpl.meta_template_name;
      templateLang = tpl.language;
      renderedBody = renderBody(tpl.body_text, input.template_variables ?? {});
    }
  }
  const provider = await resolveWhatsappProvider(input.org_id);
  const fromPhone = (await fromPhoneFor(input.org_id)) || process.env.CRM_WHATSAPP_FROM_PHONE || '+0000000000';

  const { data: log, error } = await supabaseAdmin.from('crm_whatsapp_logs').insert({
    org_id: input.org_id,
    direction: 'outbound',
    template_id: input.template_id ?? null,
    from_phone: fromPhone,
    to_phone: input.to,
    body_text: renderedBody ?? null,
    media_url: input.media_url ?? null,
    media_type: input.media_type ?? null,
    template_variables: input.template_variables ?? null,
    status: 'queued',
    provider: provider.name,
    lead_id: input.lead_id ?? null,
    contact_id: input.contact_id ?? null,
    deal_id: input.deal_id ?? null,
    sent_by: input.user_id ?? null,
  }).select('*').single();
  if (error) throw new AppError(500, error.message, 'DB_ERROR');

  // Immediate provider call so dashboards see "sent" without a wait. We return
  // the provider_message_id + final status so callers (e.g. broadcast recipient
  // tracking) can correlate later delivery/read webhooks to this message.
  try {
    const result = await provider.send({
      to: input.to,
      body_text: renderedBody,
      template_name: templateName,
      template_language: templateLang,
      template_variables: input.template_variables,
      template_buttons: input.template_buttons,
      media_url: input.media_url,
      media_type: input.media_type,
    });
    await supabaseAdmin.from('crm_whatsapp_logs').update({
      status: 'sent',
      provider_message_id: result.message_id ?? null,
      sent_at: new Date().toISOString(),
    }).eq('id', log.id);
    void logWhatsappActivity({
      org_id: input.org_id,
      direction: 'outbound',
      subject: templateName ? `WhatsApp — ${templateName}` : 'WhatsApp message',
      body: renderedBody ?? null,
      lead_id: input.lead_id,
      contact_id: input.contact_id,
      deal_id: input.deal_id,
      created_by: input.user_id ?? null,
    });
    return { id: log.id as string, provider_message_id: result.message_id ?? null, status: 'sent' as const, error: null, retryable: false, rate_limited: false, retry_after_sec: undefined as number | undefined };
  } catch (err) {
    const e = err as { message?: string; httpStatus?: number; providerCode?: number; retryAfterSec?: number };
    const message = e?.message ?? 'send error';
    // Classify for the broadcast retry loop: a 429 (or Meta rate/spam codes) is
    // rate-limited; a 429/5xx/network error is transient (worth retrying); any
    // other 4xx (bad number, invalid template, opted-out at Meta) is permanent.
    const rate_limited = e?.httpStatus === 429 || e?.providerCode === 130429 || e?.providerCode === 131048;
    const retryable = rate_limited || e?.httpStatus === undefined || (typeof e?.httpStatus === 'number' && e.httpStatus >= 500);
    await supabaseAdmin.from('crm_whatsapp_logs').update({
      status: 'failed',
      error: message,
    }).eq('id', log.id);
    return { id: log.id as string, provider_message_id: null, status: 'failed' as const, error: message, retryable, rate_limited, retry_after_sec: e?.retryAfterSec };
  }
}

export async function listLogs(org_id: string, filters: Record<string, unknown> = {}) {
  let q = supabaseAdmin.from('crm_whatsapp_logs').select('*').eq('org_id', org_id);
  if (filters.lead_id) q = q.eq('lead_id', String(filters.lead_id));
  if (filters.contact_id) q = q.eq('contact_id', String(filters.contact_id));
  if (filters.deal_id) q = q.eq('deal_id', String(filters.deal_id));
  if (filters.direction) q = q.eq('direction', String(filters.direction));
  if (filters.status) q = q.eq('status', String(filters.status));
  if (filters.from) q = q.gte('created_at', String(filters.from));
  if (filters.to) q = q.lte('created_at', String(filters.to));
  const limit = Math.min(Number(filters.limit ?? 50), 200);
  const page = Math.max(Number(filters.page ?? 1), 1);
  q = q.order('created_at', { ascending: false }).range((page - 1) * limit, page * limit - 1);
  const { data } = await q;
  return data ?? [];
}

// Webhook entry: inbound message from customer.
export async function recordInbound(payload: {
  org_id: string;
  from_phone: string;
  to_phone?: string;
  body_text?: string;
  button_payload?: string;
  media_url?: string;
  media_type?: string;
  provider_message_id?: string;
  in_reply_to?: string;
}) {
  const { data: contact } = await supabaseAdmin.from('crm_contacts').select('id, account_id')
    .eq('org_id', payload.org_id).eq('phone', payload.from_phone).is('deleted_at', null).maybeSingle();

  // WhatsApp lead capture: an inbound message from a number that is NOT a known
  // contact is a potential lead. Opt-in per org (default OFF). Dedup-safe — the
  // shared intake orchestrator reuses an existing lead by phone hash, else
  // creates one (inheriting owner assignment + scoring + the lead_created
  // automation). The number consented by messaging us, so whatsapp_consent=true.
  let leadId: string | null = null;
  if (!(contact as any)?.id && payload.from_phone && await whatsappLeadCaptureEnabled(payload.org_id)
    // The org's own people (e.g. a rep sending a voice note to create a lead) are not leads themselves.
    && !(await isOrgUserPhone(payload.org_id, payload.from_phone))) {
    const source_id = await getOrCreateWhatsappSource(payload.org_id);
    if (source_id) {
      try {
        const res = await findOrCreateLead({
          org_id: payload.org_id,
          source_id,
          normalized: {
            phone: payload.from_phone,
            whatsapp_consent: true,
            notes: payload.body_text ? `First WhatsApp message: ${payload.body_text.slice(0, 300)}` : null,
          },
        });
        leadId = res.lead_id;
      } catch (e: any) {
        logger.warn(`[whatsapp] inbound lead capture failed: ${e?.message || e}`);
      }
    }
  }

  const status = payload.in_reply_to ? 'replied' : 'received';
  const providerName = (await resolveWhatsappProvider(payload.org_id)).name;
  await supabaseAdmin.from('crm_whatsapp_logs').insert({
    org_id: payload.org_id,
    direction: 'inbound',
    from_phone: payload.from_phone,
    to_phone: payload.to_phone ?? null,
    body_text: payload.body_text ?? null,
    media_url: payload.media_url ?? null,
    media_type: payload.media_type ?? null,
    status,
    provider: providerName,
    provider_message_id: payload.provider_message_id ?? null,
    contact_id: (contact as any)?.id ?? null,
    lead_id: leadId,
    replied_at: payload.in_reply_to ? new Date().toISOString() : null,
  });

  void logWhatsappActivity({
    org_id: payload.org_id,
    direction: 'inbound',
    subject: 'WhatsApp reply',
    body: payload.body_text ?? null,
    lead_id: leadId,
    contact_id: (contact as any)?.id ?? null,
  });

  // Mark the original outbound as replied (best-effort).
  if (payload.in_reply_to) {
    await supabaseAdmin.from('crm_whatsapp_logs').update({
      status: 'replied', replied_at: new Date().toISOString(),
    }).eq('org_id', payload.org_id).eq('provider_message_id', payload.in_reply_to);
  }

  // Broadcast hooks: STOP/opt-out → withdraw consent; otherwise attribute the
  // reply to the lead's most recent campaign (reply-rate). Best-effort.
  await handleInbound(payload.org_id, payload.from_phone, payload.body_text, payload.button_payload);
}

// Webhook entry: status update (delivered/read/failed) for a message we sent.
export async function recordStatusUpdate(payload: {
  org_id: string;
  provider_message_id: string;
  status: 'delivered' | 'read' | 'failed';
  error?: string;
  pricing?: { category?: string | null; billable?: boolean | null };
}) {
  const update: Record<string, unknown> = { status: payload.status };
  if (payload.status === 'delivered') update.delivered_at = new Date().toISOString();
  if (payload.status === 'read') update.read_at = new Date().toISOString();
  if (payload.status === 'failed') update.error = payload.error ?? null;
  await supabaseAdmin.from('crm_whatsapp_logs').update(update)
    .eq('org_id', payload.org_id).eq('provider_message_id', payload.provider_message_id);

  // Mirror the delivery status onto any broadcast recipient that carries this
  // provider_message_id, and roll up the broadcast's delivered/read/failed counts
  // (+ per-message billing category when Meta includes pricing on the webhook).
  await applyRecipientStatus(payload.org_id, payload.provider_message_id, payload.status, payload.error, payload.pricing);
}

function renderBody(body: string, vars: Record<string, string>): string {
  return body.replace(/\{\{\s*(\d+)\s*\}\}/g, (_, n) => vars[String(n)] ?? `{{${n}}}`);
}
