/**
 * Distribution → Tally enqueue poller.
 *
 * Runs every 30 seconds in-process (started from app.ts). For every org
 * with an active Tally integration, finds invoices / payments / returns
 * created since the integration's `last_sync_at` (or last 24h on cold
 * start) and inserts "pending" rows into distribution_integration_events.
 * The XML payload itself is rendered lazily on the agent's GET /jobs
 * call — this keeps the poller cheap and avoids stale XML when source
 * rows are amended (e.g. cheque payment flips from pending→cleared).
 *
 * Pure backstop: the design assumes a future controller-side enqueue
 * (single-line `await enqueueDistEvent(...)` in invoices/payments/
 * returns controllers) for true real-time sync. The poller catches any
 * gaps from missed controller-side enqueues, restart windows, or hot-
 * patched rows. Idempotent via UNIQUE (integration_id, ref_table,
 * ref_id) enforced at insert time.
 */
import { supabaseAdmin } from '../../../lib/supabase';
import { logger } from '../../../lib/logger';
import { knownProjectKeys, runWithProject, DEFAULT_PROJECT } from '../../../lib/projects';

const POLL_INTERVAL_MS = 30_000;
const COLD_START_LOOKBACK_HOURS = 24;

let timer: NodeJS.Timeout | null = null;

export function startTallyEnqueuePoller(): void {
  if (timer) return; // already running
  // Run once on boot (after a small delay so app.ts finishes init), then on interval.
  setTimeout(() => {
    runOnce().catch(e => logger.error({ err: (e as Error).message }, 'tally poller initial run failed'));
    timer = setInterval(() => {
      runOnce().catch(e => logger.error({ err: (e as Error).message }, 'tally poller tick failed'));
    }, POLL_INTERVAL_MS);
  }, 5_000);
}

export function stopTallyEnqueuePoller(): void {
  if (timer) { clearInterval(timer); timer = null; }
}

let running = false;

/**
 * One poll across EVERY tenant database. Outside a request the Supabase clients resolve to the
 * default project only, so a Kinematic-tenant integration (e.g. Gomant) was never enqueued; each
 * project is now visited inside its own project context (same pattern as the auto-replenishment
 * job). The default (Tata) project is visited exactly as before. A project that is unreachable or
 * has no distribution_integrations table is skipped without noise.
 */
export async function runOnce(): Promise<void> {
  if (running) return;                // a slow tick must not overlap the next one
  running = true;
  try {
    for (const key of knownProjectKeys()) {
      try {
        await runWithProject(key, () => runOnceForProject(key));
      } catch (e) {
        logger.warn({ project: key, err: (e as Error).message }, 'tally poller: project pass failed');
      }
    }
  } finally {
    running = false;
  }
}

async function runOnceForProject(projectKey: string): Promise<void> {
  const { data: integrations, error } = await supabaseAdmin
    .from('distribution_integrations')
    .select('id, org_id, last_sync_at, config')
    .eq('provider', 'tally')
    .eq('status', 'active');
  if (error) {
    // Only the default project is expected to always have this table; others may not.
    if (projectKey === DEFAULT_PROJECT) logger.error({ err: error.message }, 'tally poller: integrations query failed');
    return;
  }
  if (!integrations || integrations.length === 0) return;

  for (const integration of integrations) {
    try {
      await enqueueForIntegration(integration as IntegrationLite);
    } catch (e) {
      logger.error({ project: projectKey, integration_id: integration.id, err: (e as Error).message }, 'tally poller: per-integration enqueue failed');
    }
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * An integration pinned to one company (config.client_id) only syncs that company's documents, so
 * several Tally companies in one org each receive just their own. Unpinned = whole org, as before.
 */
export function pinnedCompany(cfg: Record<string, unknown> | null | undefined): string | null {
  const id = cfg?.client_id;
  return typeof id === 'string' && UUID_RE.test(id) ? id : null;
}

interface IntegrationLite { id: string; org_id: string; last_sync_at: string | null; config?: Record<string, unknown> | null }

/** Ids of Kinematic records already linked to a Tally master (so we never push a duplicate). */
async function linkedRefIds(integration_id: string, kind: 'party' | 'stock_item'): Promise<Set<string>> {
  const { data } = await supabaseAdmin.from('distribution_tally_masters')
    .select('matched_ref_id').eq('integration_id', integration_id).eq('kind', kind)
    .in('status', ['matched', 'imported']).not('matched_ref_id', 'is', null).limit(20000);
  return new Set(((data ?? []) as Array<{ matched_ref_id: string }>).map(r => r.matched_ref_id));
}

/**
 * Re-queue the existing ledger-push event for each edited distributor as an
 * `master_ledger_update` (ACTION="Alter"), so the edit is pushed to Tally. Only
 * touches events that are done (synced / failed / retry_scheduled) — an in-flight
 * or still-pending push is left to finish first. Returns how many were re-queued.
 */
async function requeueLedgerUpdates(integration_id: string, distributor_ids: string[]): Promise<number> {
  if (distributor_ids.length === 0) return 0;
  const { data, error } = await supabaseAdmin.from('distribution_integration_events')
    .update({ kind: 'master_ledger_update', status: 'pending', attempts: 0, next_attempt_at: new Date().toISOString(), error: null })
    .eq('integration_id', integration_id).eq('ref_table', 'distributors')
    .in('ref_id', distributor_ids).in('status', ['synced', 'failed', 'retry_scheduled'])
    .select('id');
  if (error) {
    logger.error({ integration_id, err: error.message }, 'tally poller: ledger-update requeue failed');
    return 0;
  }
  return (data ?? []).length;
}

export async function enqueueForIntegration(integration: IntegrationLite) {
  const since = integration.last_sync_at
    ? new Date(integration.last_sync_at)
    : new Date(Date.now() - COLD_START_LOOKBACK_HOURS * 3_600_000);
  const sinceIso = since.toISOString();

  let enqueued = 0;
  const pinned = pinnedCompany(integration.config);
  const scope: Record<string, string> = pinned ? { client_id: pinned } : {};   // .match({}) adds no filter

  // Invoices — trigger on issued_at (the moment Kinematic locks the
  // invoice as final; pre-issue drafts are intentionally not synced).
  const { data: invoices } = await supabaseAdmin
    .from('invoices')
    .select('id')
    .eq('org_id', integration.org_id)
    .match(scope)
    .eq('status', 'issued')
    .gte('issued_at', sinceIso)
    .limit(500);
  enqueued += await insertEvents(integration.id, integration.org_id, 'invoice', 'invoices', (invoices ?? []).map(r => r.id as string));

  // Payments — only cleared payments push to Tally (cheques wait until
  // the bank-clearance status flip lands).
  const { data: payments } = await supabaseAdmin
    .from('payments')
    .select('id')
    .eq('org_id', integration.org_id)
    .match(scope)
    .eq('status', 'cleared')
    .gte('received_at', sinceIso)
    .limit(500);
  enqueued += await insertEvents(integration.id, integration.org_id, 'payment', 'payments', (payments ?? []).map(r => r.id as string));

  // Returns — only approved / credited returns push as credit notes.
  const { data: returns } = await supabaseAdmin
    .from('returns')
    .select('id')
    .eq('org_id', integration.org_id)
    .match(scope)
    .in('status', ['credited', 'supervisor_approved'])
    .gte('created_at', sinceIso)
    .limit(500);
  enqueued += await insertEvents(integration.id, integration.org_id, 'credit_note', 'returns', (returns ?? []).map(r => r.id as string));

  // ── Opt-in outbound features (off unless switched on in Set up & sync) ──────────────────────
  const cfg = (integration.config ?? {}) as Record<string, unknown>;

  // Sales Orders — approved orders (default), or every order as soon as it is placed when the
  // connection's order_sync_trigger is 'placed' (dealer-direct ordering with no approval step).
  if (cfg.sync_orders === true) {
    const onPlace = cfg.order_sync_trigger === 'placed';
    const { data: orders } = onPlace
      ? await supabaseAdmin.from('orders')
        .select('id').eq('org_id', integration.org_id).match(scope).in('status', ['placed', 'approved', 'invoiced', 'partially_invoiced'])
        .gte('placed_at', sinceIso).limit(500)
      : await supabaseAdmin.from('orders')
        .select('id').eq('org_id', integration.org_id).match(scope).eq('status', 'approved')
        .gte('approved_at', sinceIso).limit(500);
    enqueued += await insertEvents(integration.id, integration.org_id, 'order', 'orders', (orders ?? []).map(r => r.id as string));
  }

  // Edits and cancellations of documents already in Tally: re-push as Alter (orders) or Cancel.
  enqueued += await queueChanges(integration, scope, sinceIso, cfg.sync_orders === true);

  // New dealers -> Sundry Debtor ledgers (skipping dealers already linked to a Tally ledger).
  if (cfg.auto_create_ledgers === true) {
    const { data: dists } = await supabaseAdmin.from('distributors')
      .select('id').eq('org_id', integration.org_id).match(scope).eq('is_active', true)
      .gte('created_at', sinceIso).limit(500);
    const linked = await linkedRefIds(integration.id, 'party');
    enqueued += await insertEvents(integration.id, integration.org_id, 'master_ledger', 'distributors',
      (dists ?? []).map(r => r.id as string).filter(id => !linked.has(id)));

    // Edited dealers -> re-push the ledger as an Alter (two-way sync of edits). A change that
    // arrived FROM Tally (import) stamps tally_synced_at, so `updated_at > tally_synced_at` means
    // a genuine app-side edit and never bounces an imported change back. Only dealers that already
    // have an event row (i.e. were pushed before) are re-queued; the create path above handles new ones.
    const { data: edited } = await supabaseAdmin.from('distributors')
      .select('id, updated_at, tally_synced_at').eq('org_id', integration.org_id).match(scope)
      .gt('updated_at', sinceIso).limit(500);
    const changedIds = (edited ?? [])
      .filter(d => {
        const u = d.updated_at as string | null;
        const s = (d as { tally_synced_at?: string | null }).tally_synced_at ?? null;
        return !!u && (!s || new Date(u).getTime() > new Date(s).getTime());
      })
      .map(d => d.id as string);
    enqueued += await requeueLedgerUpdates(integration.id, changedIds);
  }

  // New products -> stock items (skipping products already linked to a Tally stock item).
  if (cfg.auto_create_stock_items === true) {
    const { data: skus } = await supabaseAdmin.from('skus')
      .select('id').eq('org_id', integration.org_id).match(scope).eq('is_active', true)
      .gte('created_at', sinceIso).limit(500);
    const linked = await linkedRefIds(integration.id, 'stock_item');
    enqueued += await insertEvents(integration.id, integration.org_id, 'master_stock_item', 'skus',
      (skus ?? []).map(r => r.id as string).filter(id => !linked.has(id)));

    // Edited products (name, price, HSN, GST rate...) -> re-push the stock item as an Alter.
    const { data: editedSkus } = await supabaseAdmin.from('skus')
      .select('id, updated_at, tally_synced_at').eq('org_id', integration.org_id).match(scope)
      .gt('updated_at', sinceIso).limit(500);
    const { data: editedExt } = await supabaseAdmin.from('product_distribution_ext')
      .select('sku_id, updated_at').eq('org_id', integration.org_id).match(scope)
      .gt('updated_at', sinceIso).limit(500);
    const touched = new Map<string, string>();
    for (const r of (editedSkus ?? []) as Array<{ id: string; updated_at: string | null }>) if (r.updated_at) touched.set(r.id, r.updated_at);
    for (const r of (editedExt ?? []) as Array<{ sku_id: string; updated_at: string | null }>) {
      if (r.updated_at && (!touched.has(r.sku_id) || r.updated_at > touched.get(r.sku_id)!)) touched.set(r.sku_id, r.updated_at);
    }
    const syncedAt = new Map(((editedSkus ?? []) as Array<{ id: string; tally_synced_at?: string | null }>).map(r => [r.id, r.tally_synced_at ?? null]));
    const changedSkus = Array.from(touched.entries())
      .filter(([id, u]) => { const s0 = syncedAt.get(id); return !s0 || new Date(u).getTime() > new Date(s0).getTime(); })
      .map(([id]) => id);
    enqueued += await requeue(integration.id, 'skus', changedSkus, 'alter');
  }

  // CRM won deals -> Sales Vouchers (reuses this same connector; see tally.crmMapper.ts).
  // Triggers on actual_close_date (falling back to close_date, same convention the
  // incentive engine uses) so a deal only syncs once it is genuinely closed won.
  if (cfg.sync_crm_deals === true) {
    const { data: won } = await supabaseAdmin.from('crm_deals')
      .select('id, actual_close_date, close_date').eq('org_id', integration.org_id).match(scope)
      .eq('status', 'won').is('deleted_at', null)
      .or(`actual_close_date.gte.${sinceIso},close_date.gte.${sinceIso}`).limit(500);
    enqueued += await insertEvents(integration.id, integration.org_id, 'crm_invoice', 'crm_deals', (won ?? []).map(r => r.id as string));

    // A synced deal later reopened or lost: cancel its voucher. (Won deals are not edited back to a
    // different amount in place — the "(Balance)" partial-close path spawns a new deal instead — so
    // there is no "alter" case to handle here, unlike Distribution orders.)
    const { data: unwon } = await supabaseAdmin.from('crm_deals')
      .select('id').eq('org_id', integration.org_id).match(scope)
      .neq('status', 'won').gt('updated_at', sinceIso).limit(500);
    enqueued += await requeue(integration.id, 'crm_deals', (unwon ?? []).map(r => r.id as string), 'cancel');
  }

  // Move the watermark forward so we don't re-scan the same window every tick.
  await supabaseAdmin.from('distribution_integrations')
    .update({ last_sync_at: new Date().toISOString() })
    .eq('id', integration.id);

  if (enqueued > 0) {
    logger.info({ integration_id: integration.id, enqueued }, 'tally poller: enqueued events');
  }
}

/**
 * Re-queue the existing event of each document so its next push is `action` (alter / cancel).
 * Only events that already reached Tally (synced) are touched for an alter; a cancel also covers
 * events that failed or are waiting to retry, so a document cancelled before it ever got through
 * stops retrying instead of being created and then cancelled. A document never pushed is left alone.
 */
export async function requeue(integration_id: string, ref_table: string, ids: string[], action: 'alter' | 'cancel'): Promise<number> {
  if (ids.length === 0) return 0;
  let n = 0;
  if (action === 'cancel') {
    // Never reached Tally: nothing to cancel there, just stop trying.
    const { data: stopped } = await supabaseAdmin.from('distribution_integration_events')
      .update({ status: 'failed', next_attempt_at: null, error: 'Cancelled in Kinematic before it reached Tally' })
      .eq('integration_id', integration_id).eq('ref_table', ref_table).in('ref_id', ids)
      .eq('action', 'create').in('status', ['pending', 'retry_scheduled'])
      .select('id');
    n += (stopped ?? []).length;
  }
  const { data, error } = await supabaseAdmin.from('distribution_integration_events')
    .update({ action, status: 'pending', attempts: 0, next_attempt_at: new Date().toISOString(), error: null })
    .eq('integration_id', integration_id).eq('ref_table', ref_table).in('ref_id', ids)
    .eq('status', 'synced').neq('action', 'cancel')
    .select('id');
  if (error) {
    logger.error({ integration_id, ref_table, action, err: error.message }, 'tally poller: requeue failed');
    return n;
  }
  return n + (data ?? []).length;
}

/**
 * Documents changed in Kinematic after they were pushed: cancelled orders / invoices / bounced or
 * cancelled payments / rejected returns are cancelled in Tally; edited orders are altered.
 */
async function queueChanges(integration: IntegrationLite, scope: Record<string, string>, sinceIso: string, ordersOn: boolean): Promise<number> {
  let n = 0;
  const ids = (rows: unknown) => ((rows ?? []) as Array<{ id: string }>).map(r => r.id);
  const org = integration.org_id;

  const { data: cancelledInv } = await supabaseAdmin.from('invoices')
    .select('id').eq('org_id', org).match(scope).eq('status', 'cancelled').gt('updated_at', sinceIso).limit(500);
  n += await requeue(integration.id, 'invoices', ids(cancelledInv), 'cancel');

  const { data: reversedPay } = await supabaseAdmin.from('payments')
    .select('id').eq('org_id', org).match(scope).in('status', ['bounced', 'cancelled']).gt('updated_at', sinceIso).limit(500);
  n += await requeue(integration.id, 'payments', ids(reversedPay), 'cancel');

  const { data: rejectedRet } = await supabaseAdmin.from('returns')
    .select('id').eq('org_id', org).match(scope).in('status', ['rejected', 'cancelled']).gt('updated_at', sinceIso).limit(500);
  n += await requeue(integration.id, 'returns', ids(rejectedRet), 'cancel');

  if (ordersOn) {
    const { data: cancelledOrd } = await supabaseAdmin.from('orders')
      .select('id').eq('org_id', org).match(scope).eq('status', 'cancelled').gt('updated_at', sinceIso).limit(500);
    n += await requeue(integration.id, 'orders', ids(cancelledOrd), 'cancel');

    // Edited after its last successful push (updated_at later than synced_at) -> Alter. Only open
    // orders: invoicing an order also bumps updated_at, and the invoice is a voucher of its own.
    const { data: editedOrd } = await supabaseAdmin.from('orders')
      .select('id, updated_at').eq('org_id', org).match(scope).in('status', ['placed', 'approved']).gt('updated_at', sinceIso).limit(500);
    const edited = (editedOrd ?? []) as Array<{ id: string; updated_at: string }>;
    if (edited.length > 0) {
      const { data: evs } = await supabaseAdmin.from('distribution_integration_events')
        .select('ref_id, synced_at').eq('integration_id', integration.id).eq('ref_table', 'orders')
        .eq('status', 'synced').in('ref_id', edited.map(e => e.id));
      const syncedAt = new Map(((evs ?? []) as Array<{ ref_id: string; synced_at: string | null }>).map(e => [e.ref_id, e.synced_at]));
      const changed = edited.filter(e => {
        const s0 = syncedAt.get(e.id);
        // More than a minute after the push: our own status write-back must not look like an edit.
        return !!s0 && new Date(e.updated_at).getTime() - new Date(s0).getTime() > 60_000;
      }).map(e => e.id);
      n += await requeue(integration.id, 'orders', changed, 'alter');
    }
  }
  return n;
}

/**
 * Inserts pending events for the given (ref_table, kind, ids) batch.
 * Skips rows that already have an event row (dedup via
 * distribution_integration_events.ref_table + ref_id index). xml_payload
 * is empty — rendered on-demand in the agent-polling endpoint.
 */
async function insertEvents(
  integration_id: string,
  org_id: string,
  kind: string,
  ref_table: string,
  ref_ids: string[],
): Promise<number> {
  if (ref_ids.length === 0) return 0;

  // Filter out ids that already have an event row for this integration.
  const { data: existing } = await supabaseAdmin
    .from('distribution_integration_events')
    .select('ref_id')
    .eq('integration_id', integration_id)
    .eq('ref_table', ref_table)
    .in('ref_id', ref_ids);
  const existingSet = new Set((existing ?? []).map(r => r.ref_id as string));
  const toInsert = ref_ids.filter(id => !existingSet.has(id));
  if (toInsert.length === 0) return 0;

  const rows = toInsert.map(ref_id => ({
    org_id, integration_id, kind, ref_table, ref_id,
    xml_payload: '',                    // rendered lazily by the GET /jobs handler
    status: 'pending',
    next_attempt_at: new Date().toISOString(),
  }));
  const { error } = await supabaseAdmin.from('distribution_integration_events').insert(rows);
  if (error) {
    logger.error({ integration_id, ref_table, err: error.message }, 'tally poller: bulk insert failed');
    return 0;
  }
  return toInsert.length;
}
