/**
 * IndiaMART Pull API runner — the scheduled half of the IndiaMART integration.
 *
 * The Push API (providers/indiamart.ts `verifyWebhook`/`normalize`) delivers
 * leads in real time and is the primary path. This runner exists because push
 * alone is not enough:
 *   - Push only carries leads generated AFTER it was activated, so the first
 *     days of history can only arrive by pull.
 *   - IndiaMART deactivates a push endpoint that fails to answer 200 for 48
 *     hours straight. If a deploy or an outage trips that, the pull keeps
 *     collecting and nothing is lost permanently.
 *   - A seller may simply not have Push enabled on their plan/screen.
 *
 * Both halves funnel into `processInboundLeads` — the SAME normalise → dedup →
 * consent → event-log pipeline the webhooks use — so there is no second,
 * divergent ingestion path to keep in sync (CLAUDE.md's "wire BOTH ends").
 *
 * ── Why the watermark lives in `config`, not `last_synced_at` ────────────
 * `bumpIntegrationCounters` sets `last_synced_at` on EVERY inbound event,
 * including pushed leads. Using it as the pull cursor would let a push at
 * 10:04 convince the 10:05 pull that everything up to 10:04 had been pulled,
 * silently skipping the window. So the cursor is explicit:
 *   config.indiamart_pull_cursor        ISO end_time of the last good pull
 *   config.indiamart_last_pull_at       ISO of the last attempt (5-min floor)
 *   config.indiamart_pull_paused_until  ISO; set when IndiaMART blocks the key
 *   config.indiamart_pull_enabled       false ⇒ push-only, skip this runner
 *
 * ── Rate limits are IndiaMART's, and they bite ───────────────────────────
 * Minimum 5 minutes between hits on a key; more than 5 hits in a minute
 * disables the key for 15 minutes. Both floors are enforced here BEFORE the
 * request goes out, because the penalty lands on the customer's key, not on us.
 */
import { supabaseAdmin } from '../../../lib/supabase';
import { logger } from '../../../lib/logger';
import { knownProjectKeys, runWithProject } from '../../../lib/projects';
import {
  processInboundLeads, logInboundEvent, finishEvent, bumpIntegrationCounters,
} from '../../../controllers/crm/integrations.controller';
import type { IntegrationRow } from './providers/types';
import {
  indiamartProvider, IndiamartApiError, INDIAMART_MIN_HIT_INTERVAL_MS,
} from './providers/indiamart';
import { readCredentials } from './credentialsVault';
import type { NormalizedLead } from './dedup.orchestrator';

export interface IndiamartPullResult {
  /** Active IndiaMART integrations found in this project. */
  integrations: number;
  /** How many we actually called IndiaMART for (the rest were throttled/paused). */
  attempted: number;
  created: number;
  merged: number;
  /** Leads IndiaMART re-sent inside the rolling overlap that we already had. */
  skipped: number;
  errors: number;
}

const EMPTY: IndiamartPullResult = {
  integrations: 0, attempted: 0, created: 0, merged: 0, skipped: 0, errors: 0,
};

/**
 * IndiaMART's own advice ("Strategy 2"): re-request the last 5 minutes on
 * every hit so a lead saved a second after the previous window closed is not
 * lost. The duplicates that causes are filtered on UNIQUE_QUERY_ID below.
 */
const OVERLAP_MS = 5 * 60 * 1000;

function configOf(row: IntegrationRow): Record<string, unknown> {
  return (row.config && typeof row.config === 'object') ? row.config as Record<string, unknown> : {};
}

function isoDate(v: unknown): Date | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Merge keys into the integration's config without clobbering the rest.
 *
 * `working` is the live, accumulated config for this run and is mutated in
 * place. That matters: one pull writes the attempt timestamp first and the
 * cursor later, and if the second write merged into the ROW's original config
 * it would erase the first one.
 */
async function patchConfig(
  id: string,
  working: Record<string, unknown>,
  patch: Record<string, unknown>,
): Promise<void> {
  Object.assign(working, patch);
  const { error } = await supabaseAdmin.from('crm_lead_source_integrations')
    .update({ config: { ...working }, updated_at: new Date().toISOString() })
    .eq('id', id);
  if (error) {
    logger.warn({ integration_id: id, err: error.message }, '[indiamart-pull] config patch failed');
  }
}

/**
 * A pull that reached IndiaMART and came back clean. Clears a stale error and
 * lifts the integration out of 'error' so a fixed key stops showing a red
 * badge. (The ingest path gets this for free from bumpIntegrationCounters;
 * these are the branches that never reach it — an empty window, or a window
 * where every record turned out to be one we already had.)
 */
async function markPullHealthy(integration: IntegrationRow): Promise<void> {
  await supabaseAdmin.from('crm_lead_source_integrations').update({
    last_error: null,
    ...(integration.status === 'error' ? { status: 'active' as const } : {}),
    updated_at: new Date().toISOString(),
  }).eq('id', integration.id);
}

/**
 * Drop leads we have already ingested for this integration.
 *
 * The 5-minute rolling overlap means IndiaMART hands us every lead at least
 * twice. `crm_lead_attribution` inserts are unconditional in the orchestrator,
 * so without this filter each enquiry would accumulate a second attribution
 * row and bump the lead's `updated_at` again, inflating "recent touch" reports.
 * UNIQUE_QUERY_ID is IndiaMART's documented dedup key and we persist it as
 * `external_id`, so it is exactly what to filter on.
 */
async function dropAlreadyIngested(
  integration: IntegrationRow,
  batch: NormalizedLead[],
): Promise<{ fresh: NormalizedLead[]; skipped: number }> {
  const ids = Array.from(new Set(
    batch.map((n) => n.external_id).filter((v): v is string => typeof v === 'string' && v.length > 0),
  ));
  if (ids.length === 0) return { fresh: batch, skipped: 0 };

  // Chunked: a 7-day backfill window can carry hundreds of enquiries, and
  // PostgREST puts `in` lists in the query string, which has a length ceiling.
  const CHUNK = 200;
  const seen = new Set<string>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const slice = ids.slice(i, i + CHUNK);
    const { data, error } = await supabaseAdmin.from('crm_lead_attribution')
      .select('external_id')
      .eq('integration_id', integration.id)
      .in('external_id', slice);
    if (error) {
      // Fail open: better a duplicate attribution row than a dropped lead.
      logger.warn({ integration_id: integration.id, err: error.message },
        '[indiamart-pull] external_id lookup failed — ingesting the whole batch');
      return { fresh: batch, skipped: 0 };
    }
    for (const r of data ?? []) seen.add(String((r as { external_id: string }).external_id));
  }
  if (seen.size === 0) return { fresh: batch, skipped: 0 };

  const fresh = batch.filter((n) => !(n.external_id && seen.has(n.external_id)));
  return { fresh, skipped: batch.length - fresh.length };
}

/**
 * Pull one integration. Returns the per-integration tally; never throws — a
 * broken integration must not stop the others in the same project.
 */
async function pullOne(
  integration: IntegrationRow,
  opts: { force?: boolean },
): Promise<IndiamartPullResult> {
  const out: IndiamartPullResult = { ...EMPTY, integrations: 1 };
  const cfg = configOf(integration);
  // Accumulates every config write this run makes — see patchConfig.
  const working: Record<string, unknown> = { ...cfg };
  const now = Date.now();

  if (cfg.indiamart_pull_enabled === false) return out;

  // Respect a back-off we set earlier: a block IndiaMART imposed on the key
  // (429), or the cool-down after a key/window fault. `force` (the admin's
  // "Sync now") deliberately ignores it, so a freshly pasted key can be tried
  // at once instead of waiting out a pause earned by the old one.
  const pausedUntil = isoDate(cfg.indiamart_pull_paused_until);
  if (!opts.force && pausedUntil && pausedUntil.getTime() > now) return out;

  // Hard floor: never hit the key more often than once every 5 minutes.
  const lastPull = isoDate(cfg.indiamart_last_pull_at);
  if (!opts.force && lastPull && now - lastPull.getTime() < INDIAMART_MIN_HIT_INTERVAL_MS) return out;

  // Push-only integrations have no Pull API key. Check that BEFORE recording
  // an attempt, so they don't rewrite their config row every 5 minutes for a
  // call that is never going to be made. Costs one extra vault read on the
  // happy path (the provider reads the key again), which at a 5-minute cadence
  // is nothing.
  try {
    const creds = await readCredentials<{ glusr_crm_key?: string; crm_key?: string }>(integration.id);
    const hasKey = !!(creds?.glusr_crm_key || creds?.crm_key);
    if (!hasKey) return out;
  } catch (e) {
    // Vault unavailable / INTEGRATION_VAULT_KEY unset — can't pull, and it is
    // not this integration's fault. Stay quiet rather than flagging an error.
    logger.warn({ integration_id: integration.id, err: (e as Error).message },
      '[indiamart-pull] could not read credentials, skipping');
    return out;
  }

  // Window start: the last good end_time, rewound by the overlap.
  const cursor = isoDate(cfg.indiamart_pull_cursor);
  const since = cursor ? new Date(cursor.getTime() - OVERLAP_MS) : null;

  out.attempted = 1;
  // Record the attempt BEFORE the call, so a crash mid-request still spaces
  // out the next one instead of hammering the key into a 15-minute block.
  await patchConfig(integration.id, working, { indiamart_last_pull_at: new Date(now).toISOString() });

  const windowEnd = new Date();
  let batch: NormalizedLead[];
  try {
    batch = await indiamartProvider.syncIncremental!(integration, since);
  } catch (e) {
    const err = e instanceof IndiamartApiError ? e : null;
    const message = (e as Error).message;
    out.errors = 1;

    // Back off before trying again. A throttle says exactly how long; a
    // permanent fault (bad/expired key, bad window) gets an hour, so a
    // misconfigured integration is not re-requested every 5 minutes forever —
    // which on its own could trip IndiaMART's 5-hits-a-minute key block.
    const retryAfterMs = err?.retryAfterMs ?? (err && !err.transient ? 3600_000 : null);
    if (retryAfterMs) {
      await patchConfig(integration.id, working, {
        indiamart_pull_paused_until: new Date(Date.now() + retryAfterMs).toISOString(),
      });
    }

    // A transient fault (throttle, 5xx, network) records the error but leaves
    // the integration 'active' — it will simply pull again. A permanent one
    // (401 bad/expired key, 400 bad window) flips it to 'error' so the admin
    // actually sees it in CRM Settings → Integrations.
    const fatal = !!err && !err.transient;
    await supabaseAdmin.from('crm_lead_source_integrations').update({
      last_error: `Pull API: ${message}`.slice(0, 1000),
      ...(fatal ? { status: 'error' } : {}),
      updated_at: new Date().toISOString(),
    }).eq('id', integration.id);

    logger[fatal ? 'error' : 'warn'](
      { integration_id: integration.id, code: err?.code, err: message },
      '[indiamart-pull] pull failed',
    );
    return out;
  }

  if (batch.length === 0) {
    // Quiet window. Advance the cursor so the next window doesn't keep
    // re-asking for the same empty stretch, and clear any stale error.
    await patchConfig(integration.id, working, { indiamart_pull_cursor: windowEnd.toISOString() });
    await markPullHealthy(integration);
    return out;
  }

  const { fresh, skipped } = await dropAlreadyIngested(integration, batch);
  out.skipped = skipped;

  if (fresh.length === 0) {
    // Everything in this window was already ingested — the rolling overlap
    // doing its job. Still a healthy pull.
    await patchConfig(integration.id, working, { indiamart_pull_cursor: windowEnd.toISOString() });
    await markPullHealthy(integration);
    return out;
  }

  // Log the pull as an inbound event so it shows up in the admin's event feed
  // next to the pushed ones. signature_ok = true: this call was authenticated
  // by our own vaulted key, not by a caller-supplied secret.
  const event_id = await logInboundEvent(
    integration.id, integration.org_id, 'indiamart',
    {
      transport: 'pull',
      start_time: since ? since.toISOString() : null,
      end_time: windowEnd.toISOString(),
      total_records: batch.length,
      new_records: fresh.length,
      skipped_duplicates: skipped,
      query_ids: fresh.map((n) => n.external_id).filter(Boolean).slice(0, 200),
    },
    true,
  );

  try {
    const { created, merged } = await processInboundLeads(integration, 'indiamart', fresh, event_id);
    out.created = created;
    out.merged = merged;
    // processInboundLeads ends in bumpIntegrationCounters(id, false), which
    // already clears last_error and sets status back to 'active'.
    await patchConfig(integration.id, working, { indiamart_pull_cursor: windowEnd.toISOString() });
    logger.info(
      { integration_id: integration.id, created, merged, skipped },
      '[indiamart-pull] ingested',
    );
  } catch (e) {
    const message = (e as Error).message;
    out.errors = 1;
    // Deliberately do NOT advance the cursor — the same window is retried.
    await finishEvent(event_id, { error: message });
    await bumpIntegrationCounters(integration.id, true, message);
    logger.error({ integration_id: integration.id, err: message }, '[indiamart-pull] ingestion failed');
  }

  return out;
}

/**
 * Pull every active IndiaMART integration in the CURRENT project
 * (runWithProject decides which Supabase DB that is).
 *
 * `integrationId` restricts it to one row and `force` ignores the 5-minute
 * floor — together they back the admin "Sync now" path. Use force sparingly:
 * more than 5 hits in a minute gets the customer's key blocked for 15 minutes.
 */
export async function runIndiamartPull(
  opts: { integrationId?: string; force?: boolean } = {},
): Promise<IndiamartPullResult> {
  let q = supabaseAdmin.from('crm_lead_source_integrations')
    .select('*')
    .eq('provider', 'indiamart')
    .in('status', ['active', 'pending', 'error']);
  if (opts.integrationId) q = q.eq('id', opts.integrationId);

  const { data, error } = await q;
  if (error) {
    // A project whose provider CHECK constraint hasn't been widened yet simply
    // has no such rows; a real query error is worth a line in the log.
    logger.warn({ err: error.message }, '[indiamart-pull] could not list integrations');
    return { ...EMPTY };
  }

  const rows = (data ?? []) as IntegrationRow[];
  const total: IndiamartPullResult = { ...EMPTY };
  for (const row of rows) {
    const r = await pullOne(row, { force: opts.force });
    total.integrations += r.integrations;
    total.attempted    += r.attempted;
    total.created      += r.created;
    total.merged       += r.merged;
    total.skipped      += r.skipped;
    total.errors       += r.errors;
  }
  return total;
}

/**
 * Pull across every known Supabase project (Tata, Kinematic, and any runtime
 * client projects). Best-effort per project — one tenant's failure never stops
 * another's, mirroring forEachProject in server.ts.
 */
export async function runIndiamartPullAllProjects(): Promise<IndiamartPullResult & { projects: number }> {
  const total: IndiamartPullResult & { projects: number } = { ...EMPTY, projects: 0 };
  for (const key of knownProjectKeys()) {
    try {
      const r = await runWithProject(key, () => runIndiamartPull());
      total.projects     += 1;
      total.integrations += r.integrations;
      total.attempted    += r.attempted;
      total.created      += r.created;
      total.merged       += r.merged;
      total.skipped      += r.skipped;
      total.errors       += r.errors;
    } catch (e) {
      logger.warn({ project: key, err: (e as Error).message }, '[indiamart-pull] project failed');
    }
  }
  return total;
}
