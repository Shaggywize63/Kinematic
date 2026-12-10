/**
 * Distribution integrations controller.
 *
 * Two halves:
 *   - Admin CRUD on distribution_integrations (auth required, mounted at
 *     /api/v1/distribution/integrations).
 *   - Public agent endpoints (no JWT; per-integration agent_secret verifies
 *     the bridge agent's identity) mounted at
 *     /api/v1/integrations/tally/* BEFORE the auth catch-all in app.ts.
 *
 * On create, the controller:
 *   - Generates an agent_secret (32 url-safe bytes) the Windows bridge
 *     agent uses for both polling and result-reporting.
 *   - Returns the secret + bridge-agent config blob ONCE in the create
 *     response — admin must save it before closing the modal.
 *
 * Agent endpoints always 200 to acknowledge receipt; failures are
 * persisted to distribution_integration_events.error for surfacing in
 * the admin UI.
 */
import { visibleCompanyIds, canSeeAll, scopeIntegrations } from '../../lib/companyVisibility';
import { Request, Response } from 'express';
import crypto from 'crypto';
import { supabaseAdmin } from '../../lib/supabase';
import { AuthRequest } from '../../types';
import { asyncHandler, ok, created, badRequest, notFound } from '../../utils';
import { storeCredentials } from '../../services/distribution/integrations/credentialsVault';
import { renderTallyXml, partyLedger, type EventKind, type EventAction } from '../../services/distribution/integrations/tally.mapper';
import { logger } from '../../lib/logger';
import { publicApiBase, LATEST_CONNECTOR_VERSION, connectorOlderThan } from '../../services/distribution/integrations/tally.onboarding';

type Provider = 'tally' | 'quickbooks' | 'zoho_books' | 'busy' | 'marg';

const PROVIDER_LABEL: Record<Provider, string> = {
  tally:       'Tally',
  quickbooks:  'QuickBooks',
  zoho_books:  'Zoho Books',
  busy:        'Busy Infotech',
  marg:        'Marg ERP',
};

/**
 * Strip every secret from an integration row before it leaves the API. Both the
 * encrypted vault blob AND the bridge-agent secret are removed: the agent secret is
 * a bearer credential (it authenticates /integrations/tally/jobs/*), so it is only
 * ever returned by the request that creates it (createIntegration adds it back
 * explicitly) — never from a read or an update.
 */
export function sanitiseIntegration<T extends Record<string, unknown>>(row: T): Omit<T, 'credentials_encrypted' | 'agent_secret'> {
  const { credentials_encrypted, agent_secret, ...rest } = row as T & { credentials_encrypted?: unknown; agent_secret?: unknown };
  return rest as Omit<T, 'credentials_encrypted' | 'agent_secret'>;
}

// ── Admin CRUD ─────────────────────────────────────────────────────────

export const listIntegrations = asyncHandler<AuthRequest>(async (req, res) => {
  const { org_id } = req.user!;
  const { data, error } = await scopeIntegrations(supabaseAdmin.from('distribution_integrations')
    .select('id, org_id, client_id, provider, label, status, config, last_seen_at, last_sync_at, last_error, last_event_count, agent_last_error, agent_last_error_at, agent_version, created_at, updated_at')
    .eq('org_id', org_id), req.user)
    .order('created_at', { ascending: false });
  if (error) return badRequest(res, error.message);
  // Connector version on each Tally PC beside the latest one, so the list shows who needs an update.
  return ok(res, (data ?? []).map(row => withConnectorVersion(row as Record<string, unknown>)));
});

export function withConnectorVersion<T extends Record<string, unknown>>(row: T): T & { latest_agent_version?: string; agent_update_available?: boolean } {
  if (row.provider !== 'tally') return row;
  const v = (row.agent_version as string | null | undefined) ?? null;
  return { ...row, latest_agent_version: LATEST_CONNECTOR_VERSION, agent_update_available: connectorOlderThan(v, LATEST_CONNECTOR_VERSION) };
}

export const getIntegration = asyncHandler<AuthRequest>(async (req, res) => {
  const { org_id } = req.user!;
  const { data, error } = await scopeIntegrations(supabaseAdmin.from('distribution_integrations')
    .select('id, org_id, client_id, provider, label, status, config, last_seen_at, last_sync_at, last_error, last_event_count, agent_last_error, agent_last_error_at, created_at, updated_at')
    .eq('org_id', org_id).eq('id', req.params.id), req.user).maybeSingle();
  if (error) return badRequest(res, error.message);
  if (!data) return notFound(res, 'Integration not found');
  return ok(res, sanitiseIntegration(data));
});

/** A connection can be pinned to one company (config.client_id); when set it must be one of this org's. */
async function companyInOrg(config: Record<string, unknown> | undefined | null, org_id: string, user?: { client_id?: string | null; company_client_ids?: string[] }): Promise<boolean> {
  const raw = config?.client_id;
  if (raw == null || raw === '') return true;
  const cid = String(raw);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cid)) return false;
  if (!canSeeAll(visibleCompanyIds(user), [cid])) return false;   // a scoped admin can't pin to someone else's company
  const { data } = await supabaseAdmin.from('clients').select('id').eq('id', cid).eq('org_id', org_id).maybeSingle();
  return !!data;
}

export const createIntegration = asyncHandler<AuthRequest>(async (req, res) => {
  const { org_id, id: user_id } = req.user!;
  const { provider, label, credentials } = req.body as {
    provider: Provider;
    label?: string;
    config?: Record<string, unknown>;
    credentials?: Record<string, unknown>;
  };
  let config = (req.body as { config?: Record<string, unknown> }).config;

  if (!provider || !PROVIDER_LABEL[provider]) {
    return badRequest(res, `Invalid provider. Must be one of: ${Object.keys(PROVIDER_LABEL).join(', ')}`);
  }

  // A client-pinned admin's connection always belongs to their company (otherwise they could not see it again).
  const mine = visibleCompanyIds(req.user);
  if (mine && !config?.client_id) {
    if (mine.length !== 1) return badRequest(res, 'Choose which company this connection is for');
    config = { ...(config ?? {}), client_id: mine[0] };
  }
  if (!(await companyInOrg(config, org_id, req.user))) return badRequest(res, 'That company is not in your organisation');

  const client_id = (config?.client_id as string | undefined) || null;

  // One Tally connection per client: if this client already has a live Tally connection,
  // return it instead of creating a duplicate (we were accumulating orphan rows per client).
  if (provider === 'tally' && client_id) {
    const { data: dupes } = await supabaseAdmin.from('distribution_integrations')
      .select('*').eq('org_id', org_id).eq('provider', 'tally').eq('client_id', client_id)
      .in('status', ['pending', 'active']).order('created_at', { ascending: false }).limit(1);
    if (dupes && dupes.length) return ok(res, sanitiseIntegration(dupes[0]));
  }

  const agent_secret = crypto.randomBytes(24).toString('base64url');

  const { data: integration, error: intErr } = await supabaseAdmin.from('distribution_integrations')
    .insert({
      org_id,
      provider,
      label: label?.trim() || PROVIDER_LABEL[provider],
      status: 'pending',
      config: config ?? {},
      client_id,
      agent_secret,
      created_by: user_id,
    })
    .select('*')
    .single();
  if (intErr) return badRequest(res, `Failed to create integration: ${intErr.message}`);

  if (credentials && Object.keys(credentials).length > 0) {
    try { await storeCredentials(integration.id, credentials); }
    catch (e) {
      // Roll back the integration row on vault failure so we don't leak orphans.
      await supabaseAdmin.from('distribution_integrations').delete().eq('id', integration.id);
      logger.error({ integration_id: integration.id, err: (e as Error).message }, 'createIntegration: credential vault write failed');
      return badRequest(res, `Failed to store credentials: ${(e as Error).message}`);
    }
  }

  // Flip to active immediately — the bridge agent will start receiving
  // jobs as soon as it polls. Status flips back to 'error' on the first
  // failed agent report.
  await supabaseAdmin.from('distribution_integrations')
    .update({ status: 'active' }).eq('id', integration.id);
  integration.status = 'active';

  // Bridge-agent setup payload, shown ONCE in the create response.
  const base = publicApiBase();
  const agent_config = {
    integration_id: integration.id,
    agent_secret,
    polling_endpoint: `${base}/api/v1/integrations/tally/jobs/${integration.id}?key=${agent_secret}`,
    report_endpoint: `${base}/api/v1/integrations/tally/jobs/${integration.id}/result?key=${agent_secret}`,
    tally_url: 'http://localhost:9000',  // default; admin overrides in the bridge agent's local config
    poll_interval_seconds: 30,
  };

  return created(res, {
    ...sanitiseIntegration(integration),
    agent_secret,
    agent_config,
  });
});

export const updateIntegration = asyncHandler<AuthRequest>(async (req, res) => {
  const { org_id } = req.user!;
  const updates: Record<string, unknown> = {};
  for (const k of ['label', 'status', 'config'] as const) {
    if (k in req.body) updates[k] = req.body[k];
  }
  if (Object.keys(updates).length === 0) {
    return badRequest(res, 'No updatable fields supplied (allowed: label, status, config)');
  }
  if ('config' in updates && !(await companyInOrg(updates.config as Record<string, unknown> | null, org_id, req.user))) {
    return badRequest(res, 'That company is not in your organisation');
  }
  updates.updated_at = new Date().toISOString();

  const { data, error } = await scopeIntegrations(supabaseAdmin.from('distribution_integrations')
    .update(updates).eq('id', req.params.id).eq('org_id', org_id), req.user)
    .select('*').single();
  if (error) return badRequest(res, error.message);
  if (!data)  return notFound(res, 'Integration not found');

  if (req.body.credentials && typeof req.body.credentials === 'object') {
    try { await storeCredentials(data.id, req.body.credentials); }
    catch (e) { return badRequest(res, `Failed to update credentials: ${(e as Error).message}`); }
  }

  return ok(res, sanitiseIntegration(data));
});

/** True when the caller may touch this connection (org-wide callers: any in their org; scoped callers: only their companies'). */
async function integrationVisible(user: Parameters<typeof scopeIntegrations>[1] & { org_id: string }, id: string): Promise<boolean> {
  const { data } = await scopeIntegrations(supabaseAdmin.from('distribution_integrations').select('id').eq('id', id).eq('org_id', user.org_id), user).maybeSingle();
  return !!data;
}

export const deleteIntegration = asyncHandler<AuthRequest>(async (req, res) => {
  const { org_id } = req.user!;
  if (!(await integrationVisible(req.user!, String(req.params.id)))) return notFound(res, 'Integration not found');
  const { error } = await supabaseAdmin.from('distribution_integrations')
    .delete().eq('id', req.params.id).eq('org_id', org_id);
  if (error) return badRequest(res, error.message);
  return ok(res, { success: true });
});

export const listIntegrationEvents = asyncHandler<AuthRequest>(async (req, res) => {
  const { org_id } = req.user!;
  const limit = Math.min(Number(req.query.limit ?? 50), 200);
  if (!(await integrationVisible(req.user!, String(req.params.id)))) return notFound(res, 'Integration not found');
  const { data, error } = await supabaseAdmin.from('distribution_integration_events')
    .select('id, kind, ref_table, ref_id, status, attempts, last_attempt_at, tally_voucher_id, error, created_at, synced_at')
    .eq('integration_id', req.params.id).eq('org_id', org_id)
    .order('created_at', { ascending: false }).limit(limit);
  if (error) return badRequest(res, error.message);
  return ok(res, data ?? []);
});

/** On-demand XML render for a single event — powers the "Download XML"
 *  manual-fallback button in the admin UI. Always renders fresh from
 *  source rows so post-create amendments are reflected. */
export const getEventXml = asyncHandler<AuthRequest>(async (req, res) => {
  const { org_id } = req.user!;
  const { data: event } = await withActionFallback<Record<string, unknown>>(cols => supabaseAdmin.from('distribution_integration_events')
    .select(cols)
    .eq('id', req.params.eventId).eq('org_id', org_id).maybeSingle() as unknown as PromiseLike<{ data: Record<string, unknown> | null; error: { message: string } | null }>, 'id, integration_id, kind, ref_id, action');
  if (!event || !(await integrationVisible(req.user!, event.integration_id as string))) return notFound(res, 'Event not found');

  const { data: integration } = await supabaseAdmin.from('distribution_integrations')
    .select('id, org_id, config').eq('id', event.integration_id as string).maybeSingle();
  if (!integration) return notFound(res, 'Integration not found');

  try {
    const xml = await renderTallyXml(
      integration as { id: string; org_id: string; config: Record<string, unknown> },
      event.kind as EventKind,
      event.ref_id as string,
      ((event as { action?: string }).action ?? 'create') as EventAction,
    );
    res.setHeader('Content-Type', 'application/xml');
    res.setHeader('Content-Disposition', `attachment; filename="${event.kind}-${event.ref_id}.tally.xml"`);
    res.status(200).send(xml);
  } catch (e) {
    return badRequest(res, `XML render failed: ${(e as Error).message}`);
  }
});

/**
 * Push one distributor to Tally on demand (admin "Sync to Tally now" action).
 * Queues a ledger Create if the dealer was never pushed, else re-queues the
 * existing event as an Alter so the current details go up. The agent picks it
 * up on its next poll.
 */
export const pushDistributorNow = asyncHandler<AuthRequest>(async (req, res) => {
  const { org_id } = req.user!;
  const integration_id = String(req.params.id);
  const distributor_id = String(req.params.distributorId);
  if (!(await integrationVisible(req.user!, integration_id))) return notFound(res, 'Integration not found');
  const { data: dist } = await supabaseAdmin.from('distributors')
    .select('id').eq('id', distributor_id).eq('org_id', org_id).maybeSingle();
  if (!dist) return notFound(res, 'Distributor not found');

  const nowIso = new Date().toISOString();
  const { data: existing } = await supabaseAdmin.from('distribution_integration_events')
    .select('id').eq('integration_id', integration_id).eq('ref_table', 'distributors').eq('ref_id', distributor_id).maybeSingle();
  if (existing) {
    await supabaseAdmin.from('distribution_integration_events')
      .update({ kind: 'master_ledger_update', status: 'pending', attempts: 0, next_attempt_at: nowIso, error: null })
      .eq('id', existing.id as string);
  } else {
    const { error } = await supabaseAdmin.from('distribution_integration_events').insert({
      org_id, integration_id, kind: 'master_ledger', ref_table: 'distributors', ref_id: distributor_id,
      xml_payload: '', status: 'pending', next_attempt_at: nowIso,
    });
    if (error) return badRequest(res, error.message);
  }
  return ok(res, { queued: true });
});

interface WriteBackEvent { kind: string; ref_table: string; ref_id: string; org_id: string }

/**
 * Run an events query that selects `action`; if the column is not there yet (migration
 * tally_full_sync.sql not applied on this tenant) run it again without, so syncing never stops.
 */
async function withActionFallback<T>(run: (cols: string) => PromiseLike<{ data: T | null; error: { message: string } | null }>, cols: string): Promise<{ data: T | null; error: { message: string } | null }> {
  const first = await run(cols);
  if (first.error && /action/i.test(first.error.message)) return run(cols.replace(/,\s*action\b/, ''));
  return first;
}

/**
 * After Tally accepted a push, record the result on the Kinematic record itself:
 *   - dealer ledger: tally_synced_at (edit loop guard) + the Tally ledger name it is now known by;
 *   - product stock item: tally_synced_at + the Tally stock item name;
 *   - voucher: tally_status present / cancelled and when it was checked.
 * Every write is best-effort: a tenant missing one of these columns must not fail the agent call.
 */
async function writeBack(integration_id: string, ev: WriteBackEvent, action: EventAction, nowIso: string): Promise<void> {
  const id = ev.ref_id; const org = ev.org_id;
  try {
    if (ev.ref_table === 'distributors') {
      const { data: d } = await supabaseAdmin.from('distributors').select('name, legal_name, tally_ledger_name').eq('id', id).eq('org_id', org).maybeSingle();
      const upd: Record<string, unknown> = { tally_synced_at: nowIso };
      // The exact name the ledger was pushed under (party map > pulled master > dealer name).
      if (d && !(d as { tally_ledger_name?: string | null }).tally_ledger_name) upd.tally_ledger_name = await partyLedger(integration_id, id);
      await supabaseAdmin.from('distributors').update(upd).eq('id', id).eq('org_id', org);
      return;
    }
    if (ev.ref_table === 'skus') {
      const { data: k } = await supabaseAdmin.from('skus').select('name, tally_stock_item_name').eq('id', id).maybeSingle();
      const upd: Record<string, unknown> = { tally_synced_at: nowIso };
      if (k && !(k as { tally_stock_item_name?: string | null }).tally_stock_item_name) upd.tally_stock_item_name = (k as { name: string }).name;
      await supabaseAdmin.from('skus').update(upd).eq('id', id).eq('org_id', org);
      return;
    }
    if (['orders', 'invoices', 'returns', 'payments', 'crm_deals'].includes(ev.ref_table)) {
      await supabaseAdmin.from(ev.ref_table)
        .update({ tally_status: action === 'cancel' ? 'cancelled' : 'present', tally_checked_at: nowIso })
        .eq('id', id).eq('org_id', org);
    }
  } catch (e) {
    logger.warn({ ref_table: ev.ref_table, ref_id: id, err: (e as Error).message }, 'tally write-back skipped');
  }
}

const UUID_RX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Every id of `table` in scope, paged (PostgREST caps a page at 1000 rows). */
async function allIds(table: 'distributors' | 'skus', org_id: string, client_id: string | null): Promise<string[]> {
  const out: string[] = [];
  for (let from = 0; from < 20000; from += 1000) {
    let q = supabaseAdmin.from(table).select('id').eq('org_id', org_id).eq('is_active', true);
    if (client_id) q = q.eq('client_id', client_id);
    const { data, error } = await q.order('id').range(from, from + 999);
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as Array<{ id: string }>;
    out.push(...rows.map(r => r.id));
    if (rows.length < 1000) break;
  }
  return out;
}

/**
 * Send every active dealer (Sundry Debtor ledger) and/or product (stock item) of this connection's
 * company to Tally, so Tally is complete before orders and invoices start flowing. Records already
 * pushed successfully, or linked to an existing Tally master through "Pull from Tally", are skipped;
 * earlier failed pushes are retried. Duplicates in Tally are impossible: the push is keyed on the
 * name and code, and Tally's "already exists" counts as done.
 */
export const pushAllMasters = asyncHandler<AuthRequest>(async (req, res) => {
  const { org_id } = req.user!;
  const integration_id = String(req.params.id);
  const { data: integ } = await scopeIntegrations(supabaseAdmin.from('distribution_integrations')
    .select('id, client_id, config, last_master_sync_at').eq('id', integration_id).eq('org_id', org_id), req.user).maybeSingle();
  if (!integ) return notFound(res, 'Integration not found');
  // An established Tally company already has its dealers and products (Solar Seeds: 1,290 parties).
  // Sending ours before they are matched would create a second ledger for every dealer whose name
  // differs, so a completed "Pull from Tally" is required first; matched records are then skipped.
  if (!(integ as { last_master_sync_at?: string | null }).last_master_sync_at) {
    return badRequest(res, 'Pull from Tally first. It matches the dealers and products Tally already has, so sending ours never creates duplicates.');
  }
  const cfg = ((integ as { config?: Record<string, unknown> }).config ?? {}) as Record<string, unknown>;
  const pinned = typeof cfg.client_id === 'string' && UUID_RX.test(cfg.client_id) ? cfg.client_id
    : ((integ as { client_id?: string | null }).client_id ?? null);
  const want = req.body as { dealers?: boolean; products?: boolean };
  const nowIso = new Date().toISOString();
  const result = { dealers: { queued: 0, retried: 0, already: 0 }, products: { queued: 0, retried: 0, already: 0 } };

  const run = async (table: 'distributors' | 'skus', kind: 'master_ledger' | 'master_stock_item', masterKind: 'party' | 'stock_item', bucket: { queued: number; retried: number; already: number }) => {
    const ids = await allIds(table, org_id, pinned);
    if (ids.length === 0) return;
    const { data: linked } = await supabaseAdmin.from('distribution_tally_masters').select('matched_ref_id')
      .eq('integration_id', integration_id).eq('kind', masterKind).in('status', ['matched', 'imported'])
      .not('matched_ref_id', 'is', null).limit(20000);
    const linkedSet = new Set(((linked ?? []) as Array<{ matched_ref_id: string }>).map(r => r.matched_ref_id));
    const evById = new Map<string, { id: string; status: string }>();
    for (let i = 0; i < ids.length; i += 200) {
      const { data: evs } = await supabaseAdmin.from('distribution_integration_events').select('id, ref_id, status')
        .eq('integration_id', integration_id).eq('ref_table', table).in('ref_id', ids.slice(i, i + 200));
      for (const e of (evs ?? []) as Array<{ id: string; ref_id: string; status: string }>) evById.set(e.ref_id, e);
    }
    const fresh: string[] = []; const retry: string[] = [];
    for (const id of ids) {
      const ev = evById.get(id);
      if (!ev) { if (linkedSet.has(id)) bucket.already++; else fresh.push(id); continue; }
      if (ev.status === 'failed') retry.push(ev.id); else bucket.already++;
    }
    for (let i = 0; i < fresh.length; i += 200) {
      const rows = fresh.slice(i, i + 200).map(ref_id => ({
        org_id, integration_id, kind, ref_table: table, ref_id, xml_payload: '', status: 'pending', next_attempt_at: nowIso,
      }));
      const { error } = await supabaseAdmin.from('distribution_integration_events').insert(rows);
      if (error) throw new Error(error.message);
      bucket.queued += rows.length;
    }
    for (let i = 0; i < retry.length; i += 200) {
      const { data } = await supabaseAdmin.from('distribution_integration_events')
        .update({ status: 'pending', attempts: 0, next_attempt_at: nowIso, error: null })
        .in('id', retry.slice(i, i + 200)).select('id');
      bucket.retried += (data ?? []).length;
    }
  };

  try {
    if (want.dealers !== false) await run('distributors', 'master_ledger', 'party', result.dealers);
    if (want.products !== false) await run('skus', 'master_stock_item', 'stock_item', result.products);
  } catch (e) {
    return badRequest(res, `Could not queue masters: ${(e as Error).message}`);
  }
  return ok(res, result);
});

/** Put every failed push of this connection back in the queue (after fixing the cause in Tally or Kinematic). */
export const retryFailedEvents = asyncHandler<AuthRequest>(async (req, res) => {
  const { org_id } = req.user!;
  const integration_id = String(req.params.id);
  if (!(await integrationVisible(req.user!, integration_id))) return notFound(res, 'Integration not found');
  const ids = Array.isArray(req.body?.event_ids) ? (req.body.event_ids as unknown[]).filter((x): x is string => typeof x === 'string' && UUID_RX.test(x)) : null;
  let q = supabaseAdmin.from('distribution_integration_events')
    .update({ status: 'pending', attempts: 0, next_attempt_at: new Date().toISOString(), error: null })
    .eq('integration_id', integration_id).eq('org_id', org_id).in('status', ['failed', 'retry_scheduled']);
  if (ids) q = q.in('id', ids.slice(0, 500));
  const { data, error } = await q.select('id');
  if (error) return badRequest(res, error.message);
  return ok(res, { requeued: (data ?? []).length });
});

const DOC_SOURCES: Record<string, { table: string; no: string; label: string; vch: string }> = {
  orders:       { table: 'orders',       no: 'order_no',   label: 'Order',   vch: 'Sales Order' },
  invoices:     { table: 'invoices',     no: 'invoice_no', label: 'Invoice', vch: 'Sales' },
  payments:     { table: 'payments',     no: 'payment_no', label: 'Payment', vch: 'Receipt' },
  returns:      { table: 'returns',      no: 'return_no',  label: 'Return',  vch: 'Credit Note' },
  distributors: { table: 'distributors', no: 'code',       label: 'Dealer',  vch: 'Ledger' },
  skus:         { table: 'skus',         no: 'sku_code',   label: 'Product', vch: 'Stock Item' },
  crm_deals:    { table: 'crm_deals',    no: 'name',       label: 'CRM Deal', vch: 'Sales' },
};

/**
 * Sync log: one row per document pushed through this connection, with the Kinematic number, what
 * it became in Tally (voucher type, Tally voucher number / id, present or cancelled), whether the
 * push succeeded, when, and the error if it failed. Filters: status (synced | failed | pending),
 * ref_table, q (document number contains). Also returns totals per sync status.
 */
export const syncLog = asyncHandler<AuthRequest>(async (req, res) => {
  const { org_id } = req.user!;
  const integration_id = String(req.params.id);
  if (!(await integrationVisible(req.user!, integration_id))) return notFound(res, 'Integration not found');
  const limit = Math.min(Math.max(Number(req.query.limit ?? 100) || 100, 1), 500);
  const status = String(req.query.status ?? '');
  const refTable = String(req.query.ref_table ?? '');

  const query = (cols: string) => {
    let q = supabaseAdmin.from('distribution_integration_events').select(cols)
      .eq('integration_id', integration_id).eq('org_id', org_id);
    if (status === 'synced') q = q.eq('status', 'synced');
    else if (status === 'failed') q = q.in('status', ['failed', 'retry_scheduled']);
    else if (status === 'pending') q = q.in('status', ['pending', 'in_flight']);
    if (DOC_SOURCES[refTable]) q = q.eq('ref_table', refTable);
    return q.order('created_at', { ascending: false }).limit(limit) as unknown as PromiseLike<{ data: Array<Record<string, unknown>> | null; error: { message: string } | null }>;
  };
  const { data: evs, error } = await withActionFallback(query, 'id, kind, ref_table, ref_id, status, attempts, tally_voucher_id, tally_status, error, created_at, last_attempt_at, synced_at, action');
  if (error) return badRequest(res, error.message);
  const events = (evs ?? []) as Array<Record<string, unknown> & { ref_table: string; ref_id: string }>;

  // Document numbers (+ Tally voucher numbers written back by the status pull), one query per table.
  const docs = new Map<string, { no: string | null; tally_no: string | null; name?: string | null }>();
  const byTable = new Map<string, string[]>();
  for (const e of events) { if (DOC_SOURCES[e.ref_table]) byTable.set(e.ref_table, [...(byTable.get(e.ref_table) ?? []), e.ref_id]); }
  for (const [table, ids] of byTable) {
    const src = DOC_SOURCES[table];
    const voucher = ['orders', 'invoices', 'payments', 'returns', 'crm_deals'].includes(table);
    const cols = ['id', src.no, voucher ? 'tally_voucher_no' : (table === 'distributors' ? 'tally_ledger_name' : 'tally_stock_item_name'), table === 'distributors' || table === 'skus' ? 'name' : null].filter(Boolean).join(', ');
    let { data, error: e1 } = await supabaseAdmin.from(src.table).select(cols).in('id', ids);
    if (e1) ({ data } = await supabaseAdmin.from(src.table).select(['id', src.no, table === 'distributors' || table === 'skus' ? 'name' : null].filter(Boolean).join(', ')).in('id', ids));
    for (const r of ((data ?? []) as unknown) as Array<Record<string, string | null>>) {
      docs.set(`${table}:${r.id}`, {
        no: r[src.no] ?? null,
        tally_no: (voucher ? r.tally_voucher_no : (r.tally_ledger_name ?? r.tally_stock_item_name)) ?? null,
        name: r.name ?? null,
      });
    }
  }

  const rows = events.map(e => {
    const src = DOC_SOURCES[e.ref_table];
    const d = docs.get(`${e.ref_table}:${e.ref_id}`);
    const syncStatus = e.status === 'synced' ? 'success' : (e.status === 'failed' || e.status === 'retry_scheduled') ? 'failed' : 'pending';
    return {
      event_id: e.id,
      document_type: src?.label ?? e.ref_table,
      document_no: d?.no ?? null,
      document_name: d?.name ?? null,
      ref_table: e.ref_table,
      ref_id: e.ref_id,
      action: (e.action as string | undefined) ?? 'create',
      tally_voucher_type: src?.vch ?? null,
      tally_voucher_no: d?.tally_no ?? null,
      tally_voucher_id: e.tally_voucher_id ?? null,
      tally_status: e.tally_status ?? (e.status === 'synced' ? ((e.action === 'cancel') ? 'cancelled' : 'present') : null),
      sync_status: syncStatus,
      attempts: e.attempts,
      synced_at: e.synced_at ?? null,
      last_attempt_at: e.last_attempt_at ?? null,
      error: e.error ?? null,
    };
  }).filter(r => {
    const qq = String(req.query.q ?? '').trim().toLowerCase();
    return !qq || String(r.document_no ?? '').toLowerCase().includes(qq) || String(r.document_name ?? '').toLowerCase().includes(qq);
  });

  // Totals per sync status (head-only counts; cheap).
  const count = async (statuses: string[]) => {
    const { count: c } = await supabaseAdmin.from('distribution_integration_events').select('id', { count: 'exact', head: true })
      .eq('integration_id', integration_id).eq('org_id', org_id).in('status', statuses);
    return c ?? 0;
  };
  const [synced, failed, pending] = await Promise.all([count(['synced']), count(['failed', 'retry_scheduled']), count(['pending', 'in_flight'])]);
  return ok(res, { totals: { synced, failed, pending }, rows });
});

// ── Public agent endpoints ──────────────────────────────────────────────────────────────
//
// Mounted at /api/v1/integrations/tally/* BEFORE the auth catch-all so
// the bridge agent (running on the distributor's Windows PC) can hit
// them without a JWT. Per-integration secret in ?key= verifies identity.
//
// The agent's contract:
//   GET  /jobs/:integrationId?key=...
//     → [{ event_id, kind, ref_id, xml_payload }]   (up to 25 per poll)
//        Marks returned events as status='in_flight'.
//   POST /jobs/:integrationId/result?key=...
//        body: { event_id, ok, tally_voucher_id?, error? }
//     → marks event as 'synced' (with tally_voucher_id) or 'failed' (with
//        error + exponential backoff next_attempt_at).

export function verifyAgentSecret(req: Request, integrationSecret: string | null): boolean {
  const provided = (req.query.key as string | undefined) ?? '';
  if (!provided || !integrationSecret) return false;
  // Use crypto.timingSafeEqual. Buffer.from + the !== length check
  // BEFORE timingSafeEqual short-circuits on length mismatch, but
  // that's the *only* allowed branch: the byte-equality test itself
  // must be constant-time. Avoids leaking the secret one char at a
  // time via response latency.
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(integrationSecret, 'utf8');
  if (a.length !== b.length) return false;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const crypto = require('crypto') as typeof import('crypto');
  return crypto.timingSafeEqual(a, b);
}

export const agentFetchJobs = asyncHandler<Request>(async (req, res) => {
  const integration_id = req.params.id;
  const { data: integration } = await supabaseAdmin.from('distribution_integrations')
    .select('id, org_id, provider, status, config, agent_secret').eq('id', integration_id).maybeSingle();

  // A deleted connection must not look healthy: the connector would keep polling it forever while
  // the new connection (paired on the same PC) never hears from it.
  if (!integration) { res.status(404).json({ ok: false, error: 'This Tally connection no longer exists in Kinematic. Pair this PC again with a new code from the dashboard.' }); return; }
  if (integration.provider !== 'tally') { res.status(200).json({ ok: true, jobs: [], message: 'wrong provider' }); return; }
  if (integration.status === 'disabled')  { res.status(200).json({ ok: true, jobs: [], message: 'disabled' }); return; }
  if (!verifyAgentSecret(req, integration.agent_secret as string | null)) {
    res.status(403).json({ ok: false, error: 'bad agent key' }); return;
  }

  // Stamp last_seen_at so admins can see the agent is alive.
  await supabaseAdmin.from('distribution_integrations')
    .update({ last_seen_at: new Date().toISOString() }).eq('id', integration_id);

  // Pull next eligible events (oldest first). "Eligible" = status pending OR
  // retry_scheduled past its next_attempt_at.
  const nowIso = new Date().toISOString();
  const { data: events } = await withActionFallback<Array<Record<string, unknown>>>(cols => supabaseAdmin.from('distribution_integration_events')
    .select(cols)
    .eq('integration_id', integration_id)
    .in('status', ['pending', 'retry_scheduled'])
    .lte('next_attempt_at', nowIso)
    .order('created_at', { ascending: true })
    .limit(25) as unknown as PromiseLike<{ data: Array<Record<string, unknown>> | null; error: { message: string } | null }>, 'id, kind, ref_id, attempts, action');

  // Separate query so a not-yet-applied onboarding migration cannot break job polling.
  const { data: cmdRow } = await supabaseAdmin.from('distribution_integrations')
    .select('pending_commands').eq('id', integration_id).maybeSingle();
  const commands = (cmdRow?.pending_commands as unknown[] | null) ?? [];
  const company_name = ((integration.config as Record<string, unknown> | null)?.company_name as string | undefined) ?? null;
  if (!events || events.length === 0) { res.status(200).json({ ok: true, jobs: [], commands, company_name }); return; }

  // Render XML lazily, mark in_flight as we go.
  const jobs: Array<{ event_id: string; kind: string; ref_id: string; xml_payload: string; attempts: number }> = [];
  for (const ev of events) {
    try {
      const xml = await renderTallyXml(
        integration as { id: string; org_id: string; config: Record<string, unknown> },
        ev.kind as EventKind,
        ev.ref_id as string,
        ((ev as { action?: string }).action ?? 'create') as EventAction,
      );
      jobs.push({
        event_id: ev.id as string,
        kind: ev.kind as string,
        ref_id: ev.ref_id as string,
        xml_payload: xml,
        attempts: (ev.attempts as number) ?? 0,
      });
      await supabaseAdmin.from('distribution_integration_events').update({
        status: 'in_flight',
        last_attempt_at: nowIso,
        attempts: ((ev.attempts as number) ?? 0) + 1,
      }).eq('id', ev.id);
    } catch (e) {
      // Render failure — source row may have been deleted. Mark failed,
      // skip from this batch, log so the admin sees it in the events log.
      const msg = (e as Error).message?.slice(0, 500) ?? 'render failed';
      logger.error({ event_id: ev.id, err: msg }, 'tally agent fetch: render failed');
      await supabaseAdmin.from('distribution_integration_events').update({
        status: 'failed',
        last_attempt_at: nowIso,
        error: msg,
      }).eq('id', ev.id);
    }
  }

  res.status(200).json({ ok: true, jobs, commands, company_name });
});

export const agentReportResult = asyncHandler<Request>(async (req, res) => {
  const integration_id = req.params.id;
  const { data: integration } = await supabaseAdmin.from('distribution_integrations')
    .select('id, agent_secret').eq('id', integration_id).maybeSingle();
  if (!integration) { res.status(200).json({ ok: true, message: 'unknown integration' }); return; }
  if (!verifyAgentSecret(req, integration.agent_secret as string | null)) {
    res.status(403).json({ ok: false, error: 'bad agent key' }); return;
  }

  const { event_id, ok: success, tally_voucher_id, error } = req.body as {
    event_id?: string;
    ok?: boolean;
    tally_voucher_id?: string;
    error?: string;
  };
  if (!event_id) { res.status(400).json({ ok: false, error: 'event_id required' }); return; }

  const { data: ev } = await withActionFallback<Record<string, unknown>>(cols => supabaseAdmin.from('distribution_integration_events')
    .select(cols).eq('id', event_id).eq('integration_id', integration_id).maybeSingle() as unknown as PromiseLike<{ data: Record<string, unknown> | null; error: { message: string } | null }>, 'id, attempts, kind, ref_table, ref_id, org_id, action');
  if (!ev) { res.status(200).json({ ok: true, message: 'event not found' }); return; }
  const action = ((ev as { action?: string }).action ?? 'create') as EventAction;

  // Connectors before 0.5.0 only count CREATED / ALTERED, so a successful cancel (Tally reports it
  // under CANCELLED) comes back as "created nothing". For a cancel that is exactly the success case.
  const cancelDone = !success && action === 'cancel' && /created nothing/i.test(String(error ?? ''));

  if (success || cancelDone) {
    const nowIso = new Date().toISOString();
    const upd: Record<string, unknown> = { status: 'synced', synced_at: nowIso, error: null };
    if (tally_voucher_id) upd.tally_voucher_id = tally_voucher_id;
    if (action === 'cancel') upd.tally_status = 'cancelled';
    await supabaseAdmin.from('distribution_integration_events').update(upd).eq('id', event_id);
    await writeBack(integration_id, ev as unknown as WriteBackEvent, action, nowIso);
    res.status(200).json({ ok: true });
    return;
  }

  // Failure — schedule next retry with exponential backoff (capped at
  // 30 min). 1m, 2m, 4m, 8m, 16m, 30m, 30m, 30m…
  const attempts = (ev.attempts as number) ?? 1;
  const backoffMin = Math.min(2 ** (attempts - 1), 30);
  const nextAttempt = new Date(Date.now() + backoffMin * 60_000).toISOString();

  // After 8 failed attempts, give up and mark as failed.
  const giveUp = attempts >= 8;
  await supabaseAdmin.from('distribution_integration_events').update({
    status: giveUp ? 'failed' : 'retry_scheduled',
    next_attempt_at: giveUp ? null : nextAttempt,
    error: error?.slice(0, 500) ?? 'unknown',
  }).eq('id', event_id);

  // Bump integration last_error so the admin UI surfaces it.
  await supabaseAdmin.from('distribution_integrations').update({
    last_error: error?.slice(0, 500) ?? 'unknown',
    updated_at: new Date().toISOString(),
  }).eq('id', integration_id);

  res.status(200).json({ ok: true, retry_at: giveUp ? null : nextAttempt });
});
