/**
 * Integrations controller.
 *
 * Two halves:
 *   - Admin CRUD on crm_lead_source_integrations (auth required, mounted
 *     at /api/v1/integrations).
 *   - Public webhook handler for inbound leads (no auth, rate-limited,
 *     mounted at /api/v1/integrations/webhook/<provider>/:id), plus the
 *     dedicated inbound-email relay at /api/v1/integrations/inbound-email/
 *     relay (same router, see routes/integrations-public.routes.ts).
 *
 * On create, the controller:
 *   - Generates a webhook_secret (32 url-safe bytes) for push providers.
 *   - Auto-creates a matching crm_lead_sources row (e.g. "Web Form —
 *     Acme Contact Page") and links it via source_id, so every inbound
 *     lead from this integration is correctly attributed without any
 *     admin follow-up.
 *
 * The webhook handler always returns 200 (best-effort, like the
 * WhatsApp webhook) — errors are logged to crm_lead_inbound_events.
 * Returning non-200 to Meta / Google / Zapier triggers immediate retries
 * which would amplify any bug into a thundering herd.
 */
import { oauthStateSecret } from '../../lib/oauthState';
import { Request, Response } from 'express';
import crypto from 'crypto';
import { supabaseAdmin } from '../../lib/supabase';
import { knownProjectKeys, adminClientFor, runWithProject, currentProjectKey, DEFAULT_PROJECT } from '../../lib/projects';
import { AuthRequest } from '../../types';
import { asyncHandler, ok, created, badRequest, notFound, serverError } from '../../utils';
import { storeCredentials } from '../../services/crm/integrations/credentialsVault';
import { findOrCreateLead, type NormalizedLead } from '../../services/crm/integrations/dedup.orchestrator';
import * as consentSvc from '../../services/crm/consent.service';
import { webFormProvider } from '../../services/crm/integrations/providers/webForm';
import { genericWebhookProvider } from '../../services/crm/integrations/providers/genericWebhook';
import { metaLeadAdsProvider } from '../../services/crm/integrations/providers/metaLeadAds';
import { googleAdsProvider } from '../../services/crm/integrations/providers/googleAds';
import { zohoProvider } from '../../services/crm/integrations/providers/zoho';
import { salesforceProvider } from '../../services/crm/integrations/providers/salesforce';
import { emailInboundProvider } from '../../services/crm/integrations/providers/emailInbound';
import { ivrMissedCallProvider } from '../../services/crm/integrations/providers/ivrMissedCall';
import { indiamartProvider } from '../../services/crm/integrations/providers/indiamart';
import type { ProviderId, IntegrationRow } from '../../services/crm/integrations/providers/types';
import { ingestCallRecording } from '../../services/crm/ai/callRecordingIngest.service';
import { deriveCallKey, claimForIngest, markIngested, markCallStatus, recordCallReport } from '../../services/crm/ai/telephonyCallLog.service';
import { parseCallReport } from '../../services/crm/ai/callMetrics';
import { maybeSendMissedCallWhatsapp } from '../../services/crm/ai/missedCallWhatsapp.service';
import * as metaOAuth from '../../services/integrations/metaOAuth.service';
import { logger } from '../../lib/logger';

const PROVIDER_LABEL: Record<ProviderId, string> = {
  web_form:        'Web Form',
  generic_webhook: 'Generic Webhook',
  meta_lead_ads:   'Meta Lead Ads',
  google_ads:      'Google Ads',
  zoho:            'Zoho CRM',
  salesforce:      'Salesforce',
  email_inbound:   'Inbound Email',
  ivr_missed_call: 'IVR / Missed Call',
  call_recording:  'Call Recording (Call Insights)',
  indiamart:       'IndiaMART',
};

// All v1 providers are push-mode: an external system POSTs leads to our
// webhook URL with `?key=<webhook_secret>`. OAuth / pull-mode (Zoho's
// native API polling, Salesforce's REST sync) can come later as a
// power-user upgrade — the webhook path covers 90% of real-world setups.
// NOTE on indiamart: it is BOTH a push and a pull provider. It belongs here
// because it needs a webhook_secret minted for its real-time Push API listener
// URL; its Pull API half additionally reads a glusr_crm_key from the vault and
// runs on the 5-minute scheduler (see services/crm/integrations/indiamartPull.service.ts).
const PUSH_PROVIDERS: ProviderId[] = ['web_form', 'generic_webhook', 'meta_lead_ads', 'google_ads', 'zoho', 'salesforce', 'email_inbound', 'ivr_missed_call', 'call_recording', 'indiamart'];

function getProvider(id: ProviderId) {
  if (id === 'web_form')        return webFormProvider;
  if (id === 'generic_webhook') return genericWebhookProvider;
  if (id === 'meta_lead_ads')   return metaLeadAdsProvider;
  if (id === 'google_ads')      return googleAdsProvider;
  if (id === 'zoho')            return zohoProvider;
  if (id === 'salesforce')      return salesforceProvider;
  if (id === 'email_inbound')   return emailInboundProvider;
  if (id === 'ivr_missed_call') return ivrMissedCallProvider;
  if (id === 'indiamart')       return indiamartProvider;
  return null;
}

// A web-form lead's normalize() step classifies its acquisition channel
// (Google Ads, ChatGPT, Direct, ...) from UTM/referrer signals — see
// classifyChannel() in providers/webForm.ts. Route it to its own
// crm_lead_sources row (created on first sight, org+client scoped like
// createIntegration's auto-created source above) instead of lumping every
// web-form lead under the integration's single default source, so the leads
// list and source-performance reports actually show where a lead came from.
async function getOrCreateChannelSource(orgId: string, clientId: string | null, name: string): Promise<string | null> {
  const trimmed = name.trim().slice(0, 120);
  if (!trimmed) return null;
  let q = supabaseAdmin.from('crm_lead_sources').select('id').eq('org_id', orgId).eq('name', trimmed);
  q = clientId ? q.eq('client_id', clientId) : q.is('client_id', null);
  const { data: existing } = await q.maybeSingle();
  if ((existing as { id?: string } | null)?.id) return (existing as { id: string }).id;

  const { data: createdRow, error } = await supabaseAdmin.from('crm_lead_sources')
    .insert({ org_id: orgId, name: trimmed, client_id: clientId })
    .select('id').single();
  if ((createdRow as { id?: string } | null)?.id) return (createdRow as { id: string }).id;

  // Lost a race on the (org_id, name) unique constraint — re-fetch.
  let again = supabaseAdmin.from('crm_lead_sources').select('id').eq('org_id', orgId).eq('name', trimmed);
  again = clientId ? again.eq('client_id', clientId) : again.is('client_id', null);
  const { data: row } = await again.maybeSingle();
  if ((row as { id?: string } | null)?.id) return (row as { id: string }).id;

  logger.error({ orgId, name: trimmed, err: error?.message }, 'getOrCreateChannelSource: failed, falling back to integration default');
  return null;
}

function sanitiseIntegration(row: any): IntegrationRow & { webhook_url?: string } {
  // Strip ciphertext from outbound payloads. webhook_secret is only
  // included on the immediate-after-create response (see createIntegration).
  const { credentials_encrypted, ...rest } = row;
  return rest;
}

// ── Admin CRUD ─────────────────────────────────────────────────────────

/** Callers without the CRM-settings module (see integrationsGate) get a read that carries no secrets or config. */
const limitedView = (res: { locals: Record<string, unknown> }): boolean => res.locals.integrationsLimitedView === true;
const LIMITED_FIELDS = ['id', 'provider', 'label', 'source_id', 'status', 'created_at', 'updated_at'];
const limited = <T extends Record<string, unknown>>(row: T): Partial<T> =>
  Object.fromEntries(Object.entries(row).filter(([k]) => LIMITED_FIELDS.includes(k))) as Partial<T>;

export const listIntegrations = asyncHandler<AuthRequest>(async (req, res) => {
  const { org_id } = req.user!;
  const { data, error } = await supabaseAdmin.from('crm_lead_source_integrations')
    .select('id, org_id, provider, label, source_id, status, config, last_synced_at, last_error, last_event_count, created_at, updated_at')
    .eq('org_id', org_id)
    .order('created_at', { ascending: false });
  if (error) return badRequest(res, error.message);
  return ok(res, limitedView(res) ? (data ?? []).map((r) => limited(r as Record<string, unknown>)) : (data ?? []));
});

export const getIntegration = asyncHandler<AuthRequest>(async (req, res) => {
  const { org_id } = req.user!;
  // inbound_email_alias is a secret-ish value like webhook_secret (the
  // unguessable token IS the auth), so it belongs in the full response the
  // same way webhook_secret is. But the column only exists on the Kinematic
  // tenant's DB so far (see createIntegration) — selecting it unconditionally
  // would 400 every getIntegration call on any other project (e.g. Tata),
  // where the column doesn't exist at all. Include it only when this request
  // is actually running against the Kinematic project.
  const cols = 'id, org_id, provider, label, source_id, status, config, last_synced_at, last_error, last_event_count, webhook_secret, created_at, updated_at'
    + (currentProjectKey() === 'kinematic' ? ', inbound_email_alias' : '');
  const { data, error } = await supabaseAdmin.from('crm_lead_source_integrations')
    .select(cols)
    .eq('org_id', org_id).eq('id', req.params.id).maybeSingle();
  if (error) return badRequest(res, error.message);
  if (!data) return notFound(res, 'Integration not found');
  if (limitedView(res)) return ok(res, limited(data as unknown as Record<string, unknown>));
  return ok(res, sanitiseIntegration(data));
});

export const createIntegration = asyncHandler<AuthRequest>(async (req, res) => {
  const { org_id, id: user_id } = req.user!;
  const { provider, label, config, credentials } = req.body as {
    provider: ProviderId;
    label?: string;
    config?: Record<string, unknown>;
    credentials?: Record<string, unknown>;
  };

  if (!provider || !PROVIDER_LABEL[provider]) {
    return badRequest(res, `Invalid provider. Must be one of: ${Object.keys(PROVIDER_LABEL).join(', ')}`);
  }

  // Capture the active client_id from the request header so every
  // inbound lead this integration produces auto-inherits the right
  // client scope. UUID-only — non-UUID values (e.g. "Kinematic" for
  // the org-level picker) are treated as null = org-wide.
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const headerCid = String(req.headers['x-client-id'] || '').trim();
  const integration_client_id = UUID_RE.test(headerCid) ? headerCid : null;

  // 1. Auto-create the matching crm_lead_sources row so reports +
  //    assignment rules can target this provider without further setup.
  const sourceName = label?.trim()
    ? `${PROVIDER_LABEL[provider]} — ${label.trim()}`
    : PROVIDER_LABEL[provider];
  const { data: inserted, error: insErr } = await supabaseAdmin.from('crm_lead_sources')
    .insert({ org_id, name: sourceName, created_by: user_id, client_id: integration_client_id })
    .select('id, name')
    .single();
  let source = inserted;
  let srcErr = insErr;
  // A source with this name already exists in the org (unique on org_id +
  // name) — typically left behind when an integration with the same label
  // was deleted. Reuse it instead of refusing to connect.
  const reusedSource = insErr?.code === '23505';
  if (reusedSource) {
    const { data: existing, error: findErr } = await supabaseAdmin.from('crm_lead_sources')
      .select('id, name').eq('org_id', org_id).eq('name', sourceName).maybeSingle();
    source = existing;
    srcErr = findErr ?? (existing ? null : insErr);
  }
  if (srcErr || !source) {
    logger.error({ org_id, provider, err: srcErr.message }, 'createIntegration: source insert failed');
    return badRequest(res, `Failed to create lead source: ${srcErr.message}`);
  }

  // 2. Generate webhook_secret for push providers (32 url-safe bytes).
  //    Pull providers (zoho) authenticate via OAuth tokens stored in
  //    credentials_encrypted, no shared secret needed.
  const webhook_secret = PUSH_PROVIDERS.includes(provider)
    ? crypto.randomBytes(24).toString('base64url')
    : null;

  // 2b. For email_inbound, also mint a dedicated inbound-email alias —
  //     <token>@inbox.kinematicapp.com — so the admin can just forward/CC
  //     enquiry mail there with zero mail-provider setup (an SES receipt
  //     rule + relay Lambda already route ANY address at that subdomain to
  //     POST /api/v1/integrations/inbound-email/relay). Short, lowercase
  //     alphanumeric: unlike webhook_secret above this has to be
  //     typeable/readable inside an email address, not just URL-safe.
  //     The backing `inbound_email_alias` column only exists on the
  //     Kinematic tenant's DB so far (migration hasn't run for Tata), so
  //     gate on currentProjectKey() to leave every other project's insert
  //     byte-for-byte unchanged (CLAUDE.md: keep Tata's production
  //     behaviour unchanged when adding a multi-project feature).
  const ALIAS_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const generateAliasToken = (): string => {
    const bytes = crypto.randomBytes(10);
    let out = '';
    for (let i = 0; i < 10; i++) out += ALIAS_ALPHABET[bytes[i] % ALIAS_ALPHABET.length];
    return out;
  };
  const wantsInboundAlias = provider === 'email_inbound' && currentProjectKey() === 'kinematic';

  // 3. Insert the integration row. client_id flows through from the
  //    creating user's active client picker so inbound leads auto-
  //    scope correctly (see findOrCreateLead). Retry a couple of times on
  //    an inbound_email_alias collision (the unique partial index) — same
  //    spirit as getOrCreateChannelSource's race handling above, just
  //    regenerating the random value instead of re-querying an existing row.
  const MAX_ALIAS_ATTEMPTS = 3;
  let integration: any = null;
  let intErr: any = null;
  for (let attempt = 1; attempt <= (wantsInboundAlias ? MAX_ALIAS_ATTEMPTS : 1); attempt++) {
    const insertRow: Record<string, unknown> = {
      org_id,
      provider,
      label: label?.trim() || PROVIDER_LABEL[provider],
      source_id: source.id,
      status: 'pending',
      config: config ?? {},
      webhook_secret,
      created_by: user_id,
      client_id: integration_client_id,
    };
    if (wantsInboundAlias) insertRow.inbound_email_alias = `${generateAliasToken()}@inbox.kinematicapp.com`;

    const { data, error } = await supabaseAdmin.from('crm_lead_source_integrations')
      .insert(insertRow)
      .select('*')
      .single();
    integration = data;
    intErr = error;
    if (!error) break;
    // 23505 = unique_violation. Only retry when it's plausibly our alias
    // index (collisions are "very unlikely" per spec) — any other error
    // bails immediately instead of burning retries.
    if (!(wantsInboundAlias && error.code === '23505' && attempt < MAX_ALIAS_ATTEMPTS)) break;
    logger.warn({ org_id, attempt }, 'createIntegration: inbound_email_alias collision, regenerating and retrying');
  }
  if (intErr || !integration) {
    // Roll back the source we just created so we don't leak orphans
    // (never a reused one — it may already carry leads).
    if (!reusedSource) await supabaseAdmin.from('crm_lead_sources').delete().eq('id', source.id);
    if (wantsInboundAlias && intErr?.code === '23505') {
      logger.error({ org_id }, 'createIntegration: could not generate a unique inbound_email_alias after retries');
      return serverError(res, 'Could not generate a unique inbound email alias — please try again');
    }
    return badRequest(res, `Failed to create integration: ${intErr?.message ?? 'unknown error'}`);
  }

  // 4. Optionally store provider credentials (encrypted at rest).
  if (credentials && Object.keys(credentials).length > 0) {
    try {
      await storeCredentials(integration.id, credentials);
    } catch (e) {
      logger.error({ integration_id: integration.id, err: (e as Error).message }, 'createIntegration: credential vault write failed');
      return badRequest(res, `Failed to store credentials: ${(e as Error).message}`);
    }
  }

  // 5. For push providers, flip to 'active' immediately — the integration
  //    is ready to receive leads. Pull providers stay 'pending' until the
  //    OAuth flow completes (zoho) or first successful sync.
  if (PUSH_PROVIDERS.includes(provider)) {
    await supabaseAdmin.from('crm_lead_source_integrations')
      .update({ status: 'active' }).eq('id', integration.id);
    integration.status = 'active';
  }

  // Webhook URL is shown ONCE on creation — admin must copy/paste it now.
  // GET responses strip webhook_secret to keep it out of casual UI logs.
  // Fall back to req.protocol + host if API_PUBLIC_URL isn't set on the
  // host, so the URL we hand back is always reachable.
  const envBase = (process.env.API_PUBLIC_URL || '').replace(/\/+$/, '');
  const reqBase = `${req.protocol}://${req.get('host')}`;
  const base = envBase || reqBase;
  const webhook_url = webhook_secret
    ? `${base}/api/v1/integrations/webhook/${provider.replace(/_/g, '-')}/${integration.id}?key=${webhook_secret}`
    : null;

  return created(res, {
    ...sanitiseIntegration(integration),
    webhook_secret,
    webhook_url,
    inbound_email_alias: (integration as { inbound_email_alias?: string | null }).inbound_email_alias ?? null,
    source: { id: source.id, name: source.name },
  });
});

export const updateIntegration = asyncHandler<AuthRequest>(async (req, res) => {
  const { org_id, id: user_id } = req.user!;
  const updates: Record<string, unknown> = {};
  for (const k of ['label', 'status', 'config'] as const) {
    if (k in req.body) updates[k] = req.body[k];
  }
  if (Object.keys(updates).length === 0) {
    return badRequest(res, 'No updatable fields supplied (allowed: label, status, config)');
  }
  updates.updated_at = new Date().toISOString();

  const { data, error } = await supabaseAdmin.from('crm_lead_source_integrations')
    .update(updates).eq('id', req.params.id).eq('org_id', org_id)
    .select('*').single();
  if (error) return badRequest(res, error.message);
  if (!data)  return notFound(res, 'Integration not found');

  // If credentials supplied, re-encrypt.
  if (req.body.credentials && typeof req.body.credentials === 'object') {
    try { await storeCredentials(data.id, req.body.credentials); }
    catch (e) { return badRequest(res, `Failed to update credentials: ${(e as Error).message}`); }
  }

  return ok(res, sanitiseIntegration(data));
});

export const deleteIntegration = asyncHandler<AuthRequest>(async (req, res) => {
  const { org_id } = req.user!;
  const { error } = await supabaseAdmin.from('crm_lead_source_integrations')
    .delete().eq('id', req.params.id).eq('org_id', org_id);
  if (error) return badRequest(res, error.message);
  return ok(res, { success: true });
});

export const listIntegrationEvents = asyncHandler<AuthRequest>(async (req, res) => {
  const { org_id } = req.user!;
  const limit = Math.min(Number(req.query.limit ?? 50), 200);
  const { data, error } = await supabaseAdmin.from('crm_lead_inbound_events')
    .select('id, received_at, provider, signature_ok, processed_at, lead_id, was_dedup, error')
    .eq('integration_id', req.params.id).eq('org_id', org_id)
    .order('received_at', { ascending: false }).limit(limit);
  if (error) return badRequest(res, error.message);
  return ok(res, data ?? []);
});

export const testIntegration = asyncHandler<AuthRequest>(async (req, res) => {
  // v1: just confirm the integration row is reachable. v2 will ping the
  // provider's API for pull integrations and verify the webhook URL is
  // resolvable for push integrations.
  const { org_id } = req.user!;
  const { data, error } = await supabaseAdmin.from('crm_lead_source_integrations')
    .select('id, status').eq('id', req.params.id).eq('org_id', org_id).maybeSingle();
  if (error) return badRequest(res, error.message);
  if (!data)  return notFound(res, 'Integration not found');
  return ok(res, { ok: true, status: data.status });
});

// ── Public webhook handler ──────────────────────────────────────────────

export async function logInboundEvent(
  integration_id: string,
  org_id: string,
  provider: string,
  payload: unknown,
  signature_ok: boolean,
): Promise<string> {
  const { data } = await supabaseAdmin.from('crm_lead_inbound_events').insert({
    integration_id, org_id, provider,
    payload: (payload && typeof payload === 'object') ? payload : { raw: String(payload) },
    signature_ok,
  }).select('id').single();
  return data?.id ?? '';
}

export async function finishEvent(
  event_id: string,
  result: { lead_id?: string; was_dedup?: boolean; error?: string },
) {
  if (!event_id) return;
  await supabaseAdmin.from('crm_lead_inbound_events').update({
    processed_at: new Date().toISOString(),
    lead_id: result.lead_id ?? null,
    was_dedup: result.was_dedup ?? null,
    error: result.error ?? null,
  }).eq('id', event_id);
}

export async function bumpIntegrationCounters(integration_id: string, errored: boolean, errorMsg?: string) {
  // Single-row increment via RPC would be cleaner; for v1 we read-modify-write
  // because the counter is informational, not a constraint.
  const { data } = await supabaseAdmin.from('crm_lead_source_integrations')
    .select('last_event_count').eq('id', integration_id).maybeSingle();
  const next = (data?.last_event_count ?? 0) + 1;
  await supabaseAdmin.from('crm_lead_source_integrations').update({
    last_event_count: next,
    last_synced_at: new Date().toISOString(),
    last_error: errored ? (errorMsg?.slice(0, 500) ?? 'unknown') : null,
    status: errored ? 'error' : 'active',
    updated_at: new Date().toISOString(),
  }).eq('id', integration_id);
}

/** Constant-time compare of the webhook secret against the integration's
 *  webhook_secret. Used for providers (e.g. call_recording) that don't ship
 *  their own verifyWebhook. Providers transmit the shared secret differently:
 *  most honour the `?key=` query param or an `x-webhook-key` header, but some
 *  (e.g. CallerDesk) fold the URL's query param into the POST body as
 *  `key`/`secret`. Accept any of those transports so a provider that can't send
 *  a custom header or preserve the query string still authenticates. */
function verifyKeySecret(req: Request, integration: IntegrationRow): boolean {
  const secret = integration.webhook_secret;
  if (!secret) return false;
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const candidates: unknown[] = [req.query.key, req.headers['x-webhook-key'], body.key, body.secret];
  const matches = (provided: unknown): boolean => {
    if (typeof provided !== 'string' || provided.length !== secret.length) return false;
    let diff = 0;
    for (let i = 0; i < provided.length; i++) diff |= provided.charCodeAt(i) ^ secret.charCodeAt(i);
    return diff === 0;
  };
  return candidates.some(matches);
}

export const inboundWebhook = asyncHandler<Request>(async (req, res) => {
  // ALWAYS return 200 to the caller. Errors are recorded to the inbound
  // event log and surfaced in the admin UI. Returning non-200 makes Meta /
  // Google / Zapier retry which would amplify any bug.
  const integration_id = req.params.id;
  const providerSlug = req.params.provider; // 'web-form' from URL
  const providerId = providerSlug.replace(/-/g, '_') as ProviderId;

  // 1. Load integration.
  const { data: integration } = await supabaseAdmin.from('crm_lead_source_integrations')
    .select('*').eq('id', integration_id).maybeSingle();

  if (!integration) {
    res.status(200).json({ ok: true, message: 'unknown integration' });
    return;
  }
  if (integration.provider !== providerId) {
    res.status(200).json({ ok: true, message: 'provider mismatch' });
    return;
  }
  if (integration.status === 'disabled') {
    res.status(200).json({ ok: true, message: 'integration disabled' });
    return;
  }

  // Call-recording ingest is a different shape — it produces an analyzed
  // conversation_recording (Sarvam -> KINI), not a lead — so handle it before
  // the lead-source provider path below. Same URL scheme + secret verification.
  if (providerId === 'call_recording') {
    const ok = verifyKeySecret(req, integration as IntegrationRow);
    const event_id = await logInboundEvent(integration_id, integration.org_id, providerId, req.body, ok);
    if (!ok) {
      await finishEvent(event_id, { error: 'signature verification failed' });
      res.status(200).json({ ok: true });
      return;
    }
    // Dedup across the webhook AND the pull reconcile (crm_telephony_calls): one
    // recorded call is transcribed + analyzed at most once, whichever path sees
    // it first. Keyed on campid (outgoing) / CallSid (incoming).
    const body = (req.body ?? {}) as Record<string, unknown>;
    const callKey = deriveCallKey({ campid: body.campid, call_sid: body.CallSid, uniqueid: body.Uniqueid });
    // Track the call itself (incoming / outgoing / missed, answer delay) for every
    // report, recorded or not — before the recording ingest below may skip it.
    if (callKey) {
      const metrics = parseCallReport(body);
      await recordCallReport(integration.org_id, 'callerdesk', callKey, metrics, {
        client_id: (integration as { client_id?: string | null }).client_id ?? null,
        integration_id,
        campid: body.campid != null ? String(body.campid) : callKey,
        call_sid: body.CallSid != null ? String(body.CallSid) : null,
      });
      // Missed incoming call → WhatsApp follow-up (off unless enabled in the integration config).
      await maybeSendMissedCallWhatsapp({
        org_id: integration.org_id, provider: 'callerdesk', call_key: callKey, metrics,
        integrationConfig: (integration as { config?: Record<string, unknown> | null }).config ?? null,
      });
    }
    if (callKey) {
      const won = await claimForIngest(integration.org_id, 'callerdesk', callKey, {
        client_id: (integration as { client_id?: string | null }).client_id ?? null,
        integration_id,
        campid: body.campid != null ? String(body.campid) : callKey,
        call_sid: body.CallSid != null ? String(body.CallSid) : null,
      });
      if (!won) {
        await finishEvent(event_id, { error: 'duplicate (already ingested)' });
        res.status(200).json({ ok: true, deduped: true });
        return;
      }
    }
    try {
      const r = await ingestCallRecording({
        org_id: integration.org_id,
        client_id: (integration as { client_id?: string | null }).client_id ?? null,
        source_id: integration.source_id,
        config: (integration as { config?: Record<string, unknown> | null }).config ?? null,
      }, body);
      if ('recording_id' in r) await markIngested(integration.org_id, 'callerdesk', callKey, { recording_id: r.recording_id, lead_id: r.lead_id });
      else await markCallStatus(integration.org_id, 'callerdesk', callKey, 'skipped', r.skipped);
      await finishEvent(event_id, 'recording_id' in r ? { lead_id: r.lead_id } : { error: r.skipped });
      await bumpIntegrationCounters(integration_id, false);
      res.status(200).json({ ok: true, ...r });
    } catch (e) {
      const err = (e as Error).message;
      logger.error({ integration_id, err }, 'callRecordingWebhook: processing failed');
      await markCallStatus(integration.org_id, 'callerdesk', callKey, 'error', err);
      await finishEvent(event_id, { error: err });
      await bumpIntegrationCounters(integration_id, true, err);
      res.status(200).json({ ok: true });
    }
    return;
  }

  // 2. Resolve provider implementation.
  const provider = getProvider(providerId);
  if (!provider) {
    res.status(200).json({ ok: true, message: `provider ${providerId} not implemented yet` });
    return;
  }

  // 3. Verify signature/secret.
  const signature_ok = provider.verifyWebhook
    ? await provider.verifyWebhook(req, integration as IntegrationRow)
    : true;

  // 4. Log raw event (even when signature fails — we want to see attacks).
  const event_id = await logInboundEvent(
    integration_id, integration.org_id, providerId, req.body, signature_ok
  );

  if (!signature_ok) {
    await finishEvent(event_id, { error: 'signature verification failed' });
    res.status(200).json({ ok: true });
    return;
  }

  // 5. Normalise + dedup.
  try {
    const normalised = await provider.normalize(req.body, integration as IntegrationRow);
    const batch = Array.isArray(normalised) ? normalised : [normalised];
    const { created, merged } = await processInboundLeads(integration as IntegrationRow, providerId, batch, event_id);
    res.status(200).json({ ok: true, created, merged });
  } catch (e) {
    const err = (e as Error).message;
    logger.error({ integration_id, err }, 'inboundWebhook: processing failed');
    await finishEvent(event_id, { error: err });
    await bumpIntegrationCounters(integration_id, true, err);
    // Still 200 — the error is recorded; we don't want retries.
    res.status(200).json({ ok: true });
  }
});

/**
 * Shared normalize→dedup→consent→event-log pipeline for an already-verified
 * integration. Extracted from inboundWebhook so the dedicated inbound-email
 * relay (POST /api/v1/integrations/inbound-email/relay — a different auth
 * model, no :id in the URL) goes through the EXACT SAME path as the
 * :provider/:id webhook, instead of a second, divergent implementation. Both
 * entry points call this after their own signature/secret check and
 * provider.normalize(...).
 */
export async function processInboundLeads(
  integration: IntegrationRow,
  providerId: ProviderId,
  normalized: NormalizedLead[],
  event_id: string,
): Promise<{ created: number; merged: number }> {
  const integrationClientId = (integration as { client_id?: string | null }).client_id ?? null;

  let merged = 0, created = 0;
  for (const n of normalized) {
    const channelSourceId = n.channel
      ? await getOrCreateChannelSource(integration.org_id, integrationClientId, n.channel)
      : null;
    const r = await findOrCreateLead({
      org_id: integration.org_id,
      source_id: channelSourceId ?? integration.source_id!,
      normalized: n,
      integration_id: integration.id,
      // Stamp the integration's client scope onto the lead so the
      // creating tenant's reps see it without an org-level admin
      // having to re-assign. NULL = org-wide.
      client_id: integrationClientId,
      raw_event_id: event_id,
    });
    if (r.was_new) created++; else merged++;
    // Record affirmative WhatsApp / marketing opt-in in the DPDP consent
    // ledger (who/when/how/purpose), so consent from the public form or the
    // WhatsApp bot is demonstrable — best-effort, never fails ingestion.
    try {
      const method = providerId === 'web_form' ? 'web_form' : 'api';
      const pairs: Array<[boolean | undefined, string]> = [
        [n.whatsapp_consent, 'whatsapp'],
        [n.marketing_consent, 'marketing'],
      ];
      for (const [flag, purpose] of pairs) {
        if (flag === true) {
          await consentSvc.recordConsent(
            { orgId: integration.org_id, clientId: integrationClientId },
            { subjectType: 'lead', subjectId: r.lead_id, purpose, consented: true, method, source: `integration:${providerId}`, actorUserId: null },
          );
        }
      }
    } catch (e) {
      logger.warn({ integration_id: integration.id, err: (e as Error).message }, 'processInboundLeads: consent ledger write failed');
    }
    // For single-event payloads, attach lead_id to the event row.
    if (normalized.length === 1) {
      await finishEvent(event_id, { lead_id: r.lead_id, was_dedup: !r.was_new });
    }
  }
  await bumpIntegrationCounters(integration.id, false);
  return { created, merged };
}

// ── Dedicated inbound-email relay ───────────────────────────────────────
// POST /api/v1/integrations/inbound-email/relay — hit by the
// kinematic-inbound-email-relay Lambda (SES receipt rule → S3 → Lambda →
// here) for ANY address at inbox.kinematicapp.com. No :id in the path (the
// Lambda doesn't know which integration owns the alias — that's the whole
// point) and no requireAuth; authenticated instead by a shared
// X-Relay-Secret header (INBOUND_EMAIL_RELAY_SECRET), constant-time
// compared like the provider webhook secrets below.
//
// The alias → integration lookup has to probe every known Supabase project:
// this surface carries no X-Kinematic-Project header, and inbound_email_alias
// only exists on the Kinematic tenant's schema today (see createIntegration),
// so withProject's usual fallback (Tata in production) would never find it.
// Mirrors resolveProjectForCaptureTokenAsync / resolveProjectForEmailTrackingTokenAsync
// in lib/projects.ts — same idea, kept local here since this is the only
// caller and those helpers are keyed to their own specific columns.

function verifyRelaySecret(req: Request): boolean {
  const secret = process.env.INBOUND_EMAIL_RELAY_SECRET;
  if (!secret) return false;
  const provided = req.headers['x-relay-secret'];
  if (typeof provided !== 'string' || provided.length !== secret.length) return false;
  let diff = 0;
  for (let i = 0; i < provided.length; i++) diff |= provided.charCodeAt(i) ^ secret.charCodeAt(i);
  return diff === 0;
}

export const inboundEmailRelay = asyncHandler<Request>(async (req, res) => {
  if (!verifyRelaySecret(req)) {
    res.status(401).json({ ok: false });
    return;
  }

  const body = (req.body && typeof req.body === 'object') ? (req.body as Record<string, unknown>) : {};
  const token = String(body.to || '').split('@')[0].trim().toLowerCase();
  if (!token) {
    res.status(200).json({ ok: true, message: 'unknown alias' });
    return;
  }
  const aliasAddress = `${token}@inbox.kinematicapp.com`;

  const keys = Array.from(new Set(knownProjectKeys()));
  const projectOrder = [...keys.filter((k) => k !== DEFAULT_PROJECT), DEFAULT_PROJECT];

  let integration: IntegrationRow | null = null;
  let ownerProject: string | null = null;
  for (const key of projectOrder) {
    try {
      const { data } = await adminClientFor(key)
        .from('crm_lead_source_integrations')
        .select('*')
        .ilike('inbound_email_alias', aliasAddress)
        .eq('provider', 'email_inbound')
        .maybeSingle();
      if (data) {
        integration = data as IntegrationRow;
        ownerProject = key;
        break;
      }
    } catch {
      // Project unreachable, or its schema doesn't have inbound_email_alias
      // yet (e.g. Tata) — skip it and try the next.
    }
  }

  if (!integration || !ownerProject || integration.status === 'disabled') {
    // Always 200 — this is invoked by an async Lambda with no retry
    // semantics depending on our response, and we don't want SES/the Lambda
    // retry-storming an unknown or disabled alias either way (same
    // always-200 convention as inboundWebhook above).
    res.status(200).json({ ok: true, message: 'unknown alias' });
    return;
  }

  const foundIntegration = integration;
  const foundProject = ownerProject;
  await runWithProject(foundProject, async () => {
    const event_id = await logInboundEvent(foundIntegration.id, foundIntegration.org_id, 'email_inbound', body, true);
    try {
      const normalised = await emailInboundProvider.normalize(body, foundIntegration);
      const batch = Array.isArray(normalised) ? normalised : [normalised];
      const { created, merged } = await processInboundLeads(foundIntegration, 'email_inbound', batch, event_id);
      res.status(200).json({ ok: true, created, merged });
    } catch (e) {
      const err = (e as Error).message;
      logger.error({ integration_id: foundIntegration.id, err }, 'inboundEmailRelay: processing failed');
      await finishEvent(event_id, { error: err });
      await bumpIntegrationCounters(foundIntegration.id, true, err);
      res.status(200).json({ ok: true });
    }
  });
});

// ── Meta-style verify challenge (GET) ──────────────────────────────────────────
// Meta App Dashboard → Webhooks subscription does a one-time GET to the
// callback URL with hub.mode=subscribe + hub.verify_token + hub.challenge.
// We must echo `challenge` back as the response body if the verify token
// matches what the admin stored in integration.config.verify_token.
// Only meta_lead_ads uses this today; other providers return 405.

export const verifyChallenge = asyncHandler<Request>(async (req, res, next) => {
  const providerSlug = req.params.provider;
  const providerId = providerSlug.replace(/-/g, '_') as ProviderId;

  // CallerDesk delivers the Call Report webhook as a GET with every field on the
  // query string (SourceNumber / CallRecordingUrl / CallDuration / Status / key),
  // not a POST body (see docs.callerdesk.io "Get Webhook payload"). Fold the query
  // into req.body and run the exact same ingest + auth path as the POST handler, so
  // the recording flows into Conversation Analysis. (POST handshake pings still work.)
  if (providerId === 'call_recording') {
    const q = req.query as Record<string, unknown>;
    const existing = (req.body && typeof req.body === 'object' && !Array.isArray(req.body))
      ? (req.body as Record<string, unknown>) : {};
    req.body = { ...existing, ...q };
    inboundWebhook(req, res, next);
    return;
  }

  if (providerId !== 'meta_lead_ads') {
    // Side-effect-free connection test for key-in-URL providers (web_form,
    // generic_webhook, email_inbound) — used by the Zapier app's auth test,
    // which pings this on every connection setup/edit. A POST would create a
    // real lead each time; GET just verifies the secret and confirms the
    // integration is reachable, matching the "Webhook URL" the admin already
    // has from the dashboard's success modal.
    const provider = getProvider(providerId);
    if (!provider?.verifyWebhook) {
      res.status(405).json({ ok: false, error: 'GET not supported for this provider' });
      return;
    }
    const { data: integration } = await supabaseAdmin.from('crm_lead_source_integrations')
      .select('*').eq('id', req.params.id).maybeSingle();
    if (!integration || integration.provider !== providerId) {
      res.status(404).json({ ok: false, error: 'integration not found' });
      return;
    }
    if (integration.status === 'disabled') {
      res.status(403).json({ ok: false, error: 'integration disabled' });
      return;
    }
    const ok = await provider.verifyWebhook(req, integration as IntegrationRow);
    if (!ok) {
      res.status(401).json({ ok: false, error: 'invalid or missing key' });
      return;
    }
    res.status(200).json({ ok: true, label: integration.label, provider: integration.provider });
    return;
  }

  const mode      = (req.query['hub.mode']         as string | undefined) ?? '';
  const verifyTok = (req.query['hub.verify_token'] as string | undefined) ?? '';
  const challenge = (req.query['hub.challenge']    as string | undefined) ?? '';

  if (mode !== 'subscribe' || !challenge || !verifyTok) {
    res.status(400).json({ ok: false, error: 'missing hub.mode/verify_token/challenge' });
    return;
  }

  const { data: integration } = await supabaseAdmin.from('crm_lead_source_integrations')
    .select('id, provider, config').eq('id', req.params.id).maybeSingle();
  if (!integration || integration.provider !== providerId) {
    res.status(404).json({ ok: false, error: 'integration not found' });
    return;
  }

  const configured = (integration.config as Record<string, unknown> | null)?.verify_token;
  if (typeof configured !== 'string' || configured !== verifyTok) {
    res.status(403).json({ ok: false, error: 'verify_token mismatch' });
    return;
  }

  // Meta wants the raw challenge string, NOT JSON.
  res.status(200).type('text/plain').send(challenge);
});

// ── Meta (Facebook) app-level webhook — OAuth-connected integrations ───
//
// Meta's "leadgen" webhook subscription is APP-LEVEL: one callback URL per
// App, shared by every Page subscribed to it, however many different
// Kinematic tenants own those Pages. That's unlike the :provider/:id
// webhook above (one URL per integration, bring-your-own-App-Secret) — see
// services/integrations/metaOAuth.service.ts's header comment for the full
// picture. This endpoint:
//   - verifies the HMAC with Kinematic's OWN shared META_APP_SECRET, not a
//     per-integration one;
//   - has no :id and no X-Kinematic-Project header, so (like
//     inboundEmailRelay above) it resolves the owning integration by
//     probing every known project for a config.page_id match;
//   - reuses metaLeadAdsProvider.normalize() + processInboundLeads()
//     UNCHANGED — normalize() already filters a payload down to the
//     entries matching one integration's config.page_id, so feeding it the
//     same (possibly multi-Page) raw body once per matched integration is
//     correct, just a little redundant scanning per extra Page in the
//     batch. Real-world batches are small (a handful of entries), so this
//     is not worth optimising in v1.

export const metaAppWebhookVerify = asyncHandler<Request>(async (req, res) => {
  const mode      = (req.query['hub.mode']         as string | undefined) ?? '';
  const verifyTok = (req.query['hub.verify_token'] as string | undefined) ?? '';
  const challenge = (req.query['hub.challenge']    as string | undefined) ?? '';
  if (mode !== 'subscribe' || !challenge || !verifyTok) {
    res.status(400).json({ ok: false, error: 'missing hub.mode/verify_token/challenge' });
    return;
  }
  let expected: string;
  try { expected = metaOAuth.appWebhookVerifyToken(); }
  catch { res.status(500).json({ ok: false, error: 'not configured' }); return; }
  if (verifyTok !== expected) {
    res.status(403).json({ ok: false, error: 'verify_token mismatch' });
    return;
  }
  res.status(200).type('text/plain').send(challenge);
});

interface MetaWebhookEntryShape { id?: string; changes?: Array<{ field?: string; value?: { page_id?: string } }> }

/** Distinct Page ids referenced anywhere in a Meta webhook payload — each
 *  `entry[]` item's own `id` IS the Page id; `changes[].value.page_id`
 *  duplicates it per Meta's docs, checked too in case of a shape we
 *  haven't seen. */
function pageIdsInPayload(body: unknown): string[] {
  const entries = (body as { entry?: MetaWebhookEntryShape[] })?.entry ?? [];
  const ids = new Set<string>();
  for (const e of entries) {
    if (e.id) ids.add(e.id);
    for (const c of e.changes ?? []) {
      if (c.value?.page_id) ids.add(c.value.page_id);
    }
  }
  return Array.from(ids);
}

/** Probe every known project for an OAuth-connected meta_lead_ads
 *  integration owning this Page id. Mirrors inboundEmailRelay's
 *  project-probing above — same reason (no routing header on this
 *  surface) and same idiom. */
async function findMetaIntegrationByPageId(pageId: string): Promise<{ integration: IntegrationRow; project: string } | null> {
  const keys = Array.from(new Set(knownProjectKeys()));
  const projectOrder = [...keys.filter((k) => k !== DEFAULT_PROJECT), DEFAULT_PROJECT];
  for (const key of projectOrder) {
    try {
      const { data } = await adminClientFor(key)
        .from('crm_lead_source_integrations')
        .select('*')
        .eq('provider', 'meta_lead_ads')
        .filter('config->>page_id', 'eq', pageId)
        .maybeSingle();
      if (data) return { integration: data as IntegrationRow, project: key };
    } catch {
      // Project unreachable — skip, try the next.
    }
  }
  return null;
}

export const metaAppWebhookReceive = asyncHandler<Request>(async (req, res) => {
  const rawBody = (req as unknown as { rawBody?: Buffer }).rawBody;
  const sig = req.headers['x-hub-signature-256'] as string | undefined;
  if (!metaOAuth.verifyAppWebhookSignature(sig, rawBody)) {
    res.status(200).json({ ok: true, message: 'signature verification failed' });
    return;
  }

  const body = (req.body ?? {}) as { object?: string };
  if (body.object !== 'page') {
    res.status(200).json({ ok: true, message: 'ignored (not a page object event)' });
    return;
  }

  const pageIds = pageIdsInPayload(req.body);
  for (const pageId of pageIds) {
    const found = await findMetaIntegrationByPageId(pageId);
    if (!found || found.integration.status === 'disabled') continue;
    const { integration, project } = found;
    await runWithProject(project, async () => {
      const event_id = await logInboundEvent(integration.id, integration.org_id, 'meta_lead_ads', req.body, true);
      try {
        const normalised = await metaLeadAdsProvider.normalize(req.body, integration);
        const batch = Array.isArray(normalised) ? normalised : [normalised];
        await processInboundLeads(integration, 'meta_lead_ads', batch, event_id);
      } catch (e) {
        const err = (e as Error).message;
        logger.error({ integration_id: integration.id, page_id: pageId, err }, 'metaAppWebhookReceive: processing failed');
        await finishEvent(event_id, { error: err });
        await bumpIntegrationCounters(integration.id, true, err);
      }
    });
  }
  // Always 200 — same "never cause a retry storm" convention as every
  // other inbound path in this file.
  res.status(200).json({ ok: true });
});

// ── Meta (Facebook) OAuth callback ──────────────────────────────────────
// Public — Meta redirects here with no auth header after consent, so
// identity comes entirely from the signed state (see /meta/authorize in
// routes/integrations.routes.ts). Mirrors the Google Calendar callback
// pattern in app.ts, kept here instead so it can reuse this file's
// multi-project helpers without a second set of imports.

export const metaOAuthCallback = asyncHandler<Request>(async (req, res) => {
  const dashUrl = process.env.DASHBOARD_URL || 'http://localhost:3000';
  const back = `${dashUrl}/dashboard/crm/settings/integrations`;
  const withParam = (base: string, k: string, v: string) =>
    `${base}${base.includes('?') ? '&' : '?'}${k}=${encodeURIComponent(v)}`;

  if (!metaOAuth.isConfigured()) {
    res.redirect(withParam(back, 'meta_error', 'not_configured'));
    return;
  }
  const code  = String(req.query.code || '');
  const state = String(req.query.state || '');
  const err   = String(req.query.error || req.query.error_description || '');
  if (err) { res.redirect(withParam(back, 'meta_error', err)); return; }
  if (!code || !state) { res.redirect(withParam(back, 'meta_error', 'missing_params')); return; }

  const jwtLib = await import('jsonwebtoken');
  const secret = oauthStateSecret();
  let payload: { uid?: string; oid?: string; pk?: string; cid?: string | null; kind?: string } | null = null;
  try { payload = jwtLib.default.verify(state, secret) as typeof payload; } catch { payload = null; }
  if (!payload || payload.kind !== 'meta_oauth' || !payload.uid || !payload.oid) {
    res.redirect(withParam(back, 'meta_error', 'invalid_state'));
    return;
  }
  const { isKnownProject } = await import('../../lib/projects');
  const projectKey = payload.pk && isKnownProject(payload.pk) ? payload.pk : DEFAULT_PROJECT;

  try {
    const results = await runWithProject(projectKey, () =>
      metaOAuth.completeOAuth(payload!.oid!, payload!.uid!, payload!.cid ?? null, code));
    res.redirect(withParam(back, 'meta_connected', String(results.length)));
  } catch (e) {
    logger.error({ err: (e as Error).message }, 'metaOAuthCallback: completeOAuth failed');
    res.redirect(withParam(back, 'meta_error', (e as Error).message.slice(0, 200)));
  }
});
