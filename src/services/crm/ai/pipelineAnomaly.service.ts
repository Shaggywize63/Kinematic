/**
 * Module 7 of 9 (AI lead-management rollout): pipeline anomaly detection.
 *
 * Unlike Modules 1-6 (each scored against ONE lead), this looks at the org's
 * whole pipeline on a periodic sweep (see runPipelineAnomalySweep, driven by
 * the pipeline-anomaly-sweep cron / server.ts tick) and flags when something
 * normally stable has moved well outside this org's OWN recent baseline —
 * same "benchmark against this org's own history, not a hardcoded cutoff"
 * reasoning as coldLeadRisk.service.ts (Module 3). Three independent,
 * pure-stats checks, no LLM call:
 *
 *   1. lead_volume_drop  — new-lead pace this week vs. the prior ~3 weeks.
 *   2. win_rate_drop     — win rate over the last ~2 weeks vs. the last ~2
 *      months (enough closed deals in BOTH windows, or it's noise).
 *   3. stage_bottleneck  — a pipeline stage now holding open deals that have
 *      sat there well past that stage's own historical dwell time (derived
 *      from crm_deal_history's time_in_previous_stage_seconds).
 *
 * A sweep tick that still sees the SAME condition (same org_id + kind +
 * scope) refreshes the existing UNACKNOWLEDGED row's metric/reason/
 * detected_at rather than inserting a duplicate. There is no auto-resolve —
 * same "acknowledge, don't clear" precedent as Module 6 — a manager's
 * acknowledge only stops it from being refreshed; if the same problem is
 * still there on a later tick, it opens a NEW row rather than reopening the
 * acknowledged one, so a genuinely fresh occurrence still surfaces.
 */
import { supabaseAdmin } from '../../../lib/supabase';
import { logger } from '../../../lib/logger';
import { notifyUsers, resolveManagers } from '../../notify';

export type AnomalyKind = 'lead_volume_drop' | 'win_rate_drop' | 'stage_bottleneck';
export type AnomalySeverity = 'low' | 'medium' | 'high';

const DAY_MS = 86_400_000;

// --- lead_volume_drop -------------------------------------------------
const LV_CURRENT_DAYS = 7;
const LV_BASELINE_DAYS = 21; // the 21 days immediately before the current window
const LV_MIN_BASELINE_PER_DAY = 1; // need a real prior pace (>= ~21 leads over 21d) or it's just noise
const LV_DROP_RATIO = 0.5; // flag when current pace <= 50% of baseline pace

// --- win_rate_drop ------------------------------------------------------
const WR_CURRENT_DAYS = 14;
const WR_BASELINE_DAYS = 60; // the 60 days immediately before the current window
const WR_MIN_CLOSED_PER_WINDOW = 5; // need enough closed deals in BOTH windows
const WR_MIN_BASELINE_RATE = 0.10; // only meaningful if there was a real rate to drop from
const WR_DROP_PP = 0.20; // flag on a >=20 percentage-point absolute drop

// --- stage_bottleneck ----------------------------------------------------
const SB_HISTORY_LOOKBACK_DAYS = 180;
const SB_MIN_HISTORY_SAMPLES = 3; // need this many completed dwell times for the stage to trust its median
const SB_MIN_OPEN_IN_STAGE = 3; // need this many deals currently in the stage to matter
const SB_STUCK_MULTIPLIER = 2; // a deal counts "stuck" once it's dwelt > 2x the stage's historical median
const SB_MIN_STUCK_RATIO = 0.5; // flag once at least half the stage's open deals are stuck

export interface AnomalyFinding {
  org_id: string;
  client_id: string | null;
  kind: AnomalyKind;
  severity: AnomalySeverity;
  metric_value: number;
  baseline_value: number;
  scope: Record<string, unknown>;
  reason: string;
  window_start: string;
  window_end: string;
}

function median(sorted: number[]): number {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function dateDaysAgo(days: number): string {
  return new Date(Date.now() - days * DAY_MS).toISOString();
}

function dayKey(iso: string): string {
  return iso.slice(0, 10);
}

/** New-lead pace this week vs. the prior ~3 weeks, per org. */
export async function detectLeadVolumeDrop(orgId?: string): Promise<AnomalyFinding[]> {
  const windowStart = dateDaysAgo(LV_CURRENT_DAYS + LV_BASELINE_DAYS);
  const currentStartIso = dateDaysAgo(LV_CURRENT_DAYS);

  let q = supabaseAdmin.from('crm_leads').select('org_id, created_at')
    .gte('created_at', windowStart).is('deleted_at', null).limit(50_000);
  if (orgId) q = q.eq('org_id', orgId);
  const { data, error } = await q;
  if (error) throw new Error(error.message);

  const byOrg = new Map<string, { current: number; baseline: number }>();
  for (const row of (data ?? []) as Array<{ org_id: string; created_at: string }>) {
    let bucket = byOrg.get(row.org_id);
    if (!bucket) { bucket = { current: 0, baseline: 0 }; byOrg.set(row.org_id, bucket); }
    if (row.created_at >= currentStartIso) bucket.current += 1;
    else bucket.baseline += 1;
  }

  const findings: AnomalyFinding[] = [];
  for (const [org, bucket] of byOrg) {
    const currentAvg = bucket.current / LV_CURRENT_DAYS;
    const baselineAvg = bucket.baseline / LV_BASELINE_DAYS;
    if (baselineAvg < LV_MIN_BASELINE_PER_DAY) continue; // too little prior volume to call this an anomaly
    const ratio = baselineAvg > 0 ? currentAvg / baselineAvg : 1;
    if (ratio > LV_DROP_RATIO) continue;

    const severity: AnomalySeverity = ratio <= 0.25 ? 'high' : ratio <= 0.4 ? 'medium' : 'low';
    const dropPct = Math.round((1 - ratio) * 100);
    findings.push({
      org_id: org,
      client_id: null,
      kind: 'lead_volume_drop',
      severity,
      metric_value: Math.round(currentAvg * 100) / 100,
      baseline_value: Math.round(baselineAvg * 100) / 100,
      scope: {},
      reason: `New leads are averaging ${currentAvg.toFixed(1)}/day over the last ${LV_CURRENT_DAYS} days, down ${dropPct}% from ${baselineAvg.toFixed(1)}/day over the prior ${LV_BASELINE_DAYS} days.`,
      window_start: dayKey(currentStartIso),
      window_end: dayKey(new Date().toISOString()),
    });
  }
  return findings;
}

/** Win rate over the last ~2 weeks vs. the last ~2 months, per org. */
export async function detectWinRateDrop(orgId?: string): Promise<AnomalyFinding[]> {
  const windowStart = dateDaysAgo(WR_CURRENT_DAYS + WR_BASELINE_DAYS);
  const currentStartIso = dateDaysAgo(WR_CURRENT_DAYS).slice(0, 10);

  let q = supabaseAdmin.from('crm_deals').select('org_id, status, actual_close_date')
    .gte('actual_close_date', windowStart.slice(0, 10))
    .in('status', ['won', 'lost'])
    .is('deleted_at', null)
    .limit(50_000);
  if (orgId) q = q.eq('org_id', orgId);
  const { data, error } = await q;
  if (error) throw new Error(error.message);

  type Bucket = { won: number; closed: number };
  const byOrg = new Map<string, { current: Bucket; baseline: Bucket }>();
  for (const row of (data ?? []) as Array<{ org_id: string; status: string; actual_close_date: string }>) {
    let b = byOrg.get(row.org_id);
    if (!b) { b = { current: { won: 0, closed: 0 }, baseline: { won: 0, closed: 0 } }; byOrg.set(row.org_id, b); }
    const inCurrent = row.actual_close_date >= currentStartIso;
    const target = inCurrent ? b.current : b.baseline;
    target.closed += 1;
    if (row.status === 'won') target.won += 1;
  }

  const findings: AnomalyFinding[] = [];
  for (const [org, b] of byOrg) {
    if (b.current.closed < WR_MIN_CLOSED_PER_WINDOW || b.baseline.closed < WR_MIN_CLOSED_PER_WINDOW) continue;
    const currentRate = b.current.won / b.current.closed;
    const baselineRate = b.baseline.won / b.baseline.closed;
    if (baselineRate < WR_MIN_BASELINE_RATE) continue;
    const dropPp = baselineRate - currentRate;
    if (dropPp < WR_DROP_PP) continue;

    const severity: AnomalySeverity = dropPp >= 0.40 ? 'high' : dropPp >= 0.30 ? 'medium' : 'low';
    findings.push({
      org_id: org,
      client_id: null,
      kind: 'win_rate_drop',
      severity,
      metric_value: Math.round(currentRate * 1000) / 10, // one-decimal percent
      baseline_value: Math.round(baselineRate * 1000) / 10,
      scope: {},
      reason: `Win rate over the last ${WR_CURRENT_DAYS} days is ${(currentRate * 100).toFixed(0)}% (${b.current.won}/${b.current.closed} closed deals), down from ${(baselineRate * 100).toFixed(0)}% over the prior ${WR_BASELINE_DAYS} days.`,
      window_start: currentStartIso,
      window_end: dayKey(new Date().toISOString()),
    });
  }
  return findings;
}

/** Open deals sitting well past a stage's own historical dwell time, per org+stage. */
export async function detectStageBottlenecks(orgId?: string): Promise<AnomalyFinding[]> {
  let openQ = supabaseAdmin.from('crm_deals')
    .select('id, org_id, client_id, stage_id, created_at, crm_deal_stages!inner(name, stage_type)')
    .eq('status', 'open').is('deleted_at', null).limit(5000);
  if (orgId) openQ = openQ.eq('org_id', orgId);
  const { data: openData, error: openErr } = await openQ;
  if (openErr) throw new Error(openErr.message);
  type OpenDeal = { id: string; org_id: string; client_id: string | null; stage_id: string; created_at: string; crm_deal_stages: { name: string; stage_type: string } };
  const open = ((openData ?? []) as unknown as OpenDeal[]).filter((d) => d.crm_deal_stages?.stage_type === 'open');
  if (!open.length) return [];
  const openIds = open.map((d) => d.id);

  // Most recent history row per open deal tells us WHEN it entered its current stage.
  const { data: historyRows, error: histErr } = await supabaseAdmin.from('crm_deal_history')
    .select('deal_id, changed_at').in('deal_id', openIds).order('changed_at', { ascending: false }).limit(20_000);
  if (histErr) throw new Error(histErr.message);
  const enteredAt = new Map<string, string>();
  for (const r of (historyRows ?? []) as Array<{ deal_id: string; changed_at: string }>) {
    if (!enteredAt.has(r.deal_id)) enteredAt.set(r.deal_id, r.changed_at); // first hit per deal = most recent, since sorted desc
  }

  // This org's own historical dwell time for each stage: completed stays
  // recorded on the history row written when a deal LEFT that stage.
  let histQ = supabaseAdmin.from('crm_deal_history')
    .select('org_id, from_stage_id, time_in_previous_stage_seconds')
    .not('from_stage_id', 'is', null)
    .not('time_in_previous_stage_seconds', 'is', null)
    .gte('changed_at', dateDaysAgo(SB_HISTORY_LOOKBACK_DAYS))
    .limit(50_000);
  if (orgId) histQ = histQ.eq('org_id', orgId);
  const { data: dwellRows, error: dwellErr } = await histQ;
  if (dwellErr) throw new Error(dwellErr.message);
  const dwellByStage = new Map<string, number[]>();
  for (const r of (dwellRows ?? []) as Array<{ from_stage_id: string; time_in_previous_stage_seconds: number }>) {
    const arr = dwellByStage.get(r.from_stage_id) ?? [];
    arr.push(Number(r.time_in_previous_stage_seconds));
    dwellByStage.set(r.from_stage_id, arr);
  }

  // Group open deals by org+stage.
  const byStage = new Map<string, { org_id: string; client_id: string | null; stage_name: string; deals: OpenDeal[] }>();
  for (const d of open) {
    const key = `${d.org_id}:${d.stage_id}`;
    let g = byStage.get(key);
    if (!g) { g = { org_id: d.org_id, client_id: d.client_id, stage_name: d.crm_deal_stages.name, deals: [] }; byStage.set(key, g); }
    g.deals.push(d);
  }

  const findings: AnomalyFinding[] = [];
  const now = Date.now();
  for (const [key, g] of byStage) {
    if (g.deals.length < SB_MIN_OPEN_IN_STAGE) continue;
    const stageId = key.split(':')[1];
    const samples = dwellByStage.get(stageId) ?? [];
    if (samples.length < SB_MIN_HISTORY_SAMPLES) continue;
    const medianDwellSec = median([...samples].sort((a, b) => a - b));
    const thresholdSec = medianDwellSec * SB_STUCK_MULTIPLIER;

    let stuckCount = 0;
    let maxStuckDays = 0;
    for (const d of g.deals) {
      const since = enteredAt.get(d.id) ?? d.created_at;
      const dwellSec = (now - new Date(since).getTime()) / 1000;
      if (dwellSec > thresholdSec) {
        stuckCount += 1;
        maxStuckDays = Math.max(maxStuckDays, dwellSec / 86_400);
      }
    }
    const ratio = stuckCount / g.deals.length;
    if (stuckCount < 2 || ratio < SB_MIN_STUCK_RATIO) continue;

    const severity: AnomalySeverity = ratio >= 0.8 ? 'high' : ratio >= 0.65 ? 'medium' : 'low';
    const medianDwellDays = medianDwellSec / 86_400;
    findings.push({
      org_id: g.org_id,
      client_id: g.client_id,
      kind: 'stage_bottleneck',
      severity,
      metric_value: stuckCount,
      baseline_value: Math.round(medianDwellDays * 10) / 10,
      scope: { stage_id: stageId, stage_name: g.stage_name },
      reason: `${stuckCount} of ${g.deals.length} open deals in "${g.stage_name}" have sat there over ${SB_STUCK_MULTIPLIER}x the usual time (~${medianDwellDays.toFixed(1)}d historically) — one as long as ${maxStuckDays.toFixed(0)}d.`,
      window_start: dayKey(new Date(now - SB_HISTORY_LOOKBACK_DAYS * DAY_MS).toISOString()),
      window_end: dayKey(new Date(now).toISOString()),
    });
  }
  return findings;
}

function scopeKey(scope: Record<string, unknown>): string {
  return JSON.stringify(scope, Object.keys(scope).sort());
}

/** Notify the org's managers/admins once, right when a HIGH-severity anomaly is first opened (not on every refresh). */
async function notifyNewHighSeverity(orgId: string, clientId: string | null, kind: AnomalyKind, reason: string, anomalyId: string): Promise<void> {
  try {
    const recipients = await resolveManagers(orgId, { clientId });
    if (!recipients.length) return;
    await notifyUsers(recipients, {
      orgId, kind: 'pipeline_anomaly_detected',
      title: 'Pipeline anomaly detected',
      body: reason,
      data: { anomaly_id: anomalyId, anomaly_kind: kind },
    });
  } catch (e: unknown) {
    logger.warn(`[pipeline-anomaly] notify failed (org=${orgId}, kind=${kind}): ${(e as Error)?.message || e}`);
  }
}

/**
 * Runs all three checks and persists findings: refresh the matching
 * unacknowledged row if one already exists (same org_id + kind + scope),
 * otherwise insert a new one (and notify on insert, high severity only).
 * `opts.orgId` scopes every underlying query to one org (the dashboard's
 * on-demand "check now"); omitted, it runs project-wide like the sweeps in
 * coldLeadRisk.service.ts / portedCronJobs.service.ts do.
 */
export async function runPipelineAnomalySweep(opts?: { orgId?: string }): Promise<{ checked: number; opened: number; refreshed: number }> {
  const orgId = opts?.orgId;
  const [lv, wr, sb] = await Promise.all([
    detectLeadVolumeDrop(orgId).catch((e) => { logger.warn(`[pipeline-anomaly] lead_volume_drop failed: ${e?.message || e}`); return []; }),
    detectWinRateDrop(orgId).catch((e) => { logger.warn(`[pipeline-anomaly] win_rate_drop failed: ${e?.message || e}`); return []; }),
    detectStageBottlenecks(orgId).catch((e) => { logger.warn(`[pipeline-anomaly] stage_bottleneck failed: ${e?.message || e}`); return []; }),
  ]);
  const all = [...lv, ...wr, ...sb];

  let opened = 0;
  let refreshed = 0;
  for (const f of all) {
    try {
      const { data: existing } = await supabaseAdmin.from('crm_pipeline_anomalies')
        .select('id, scope').eq('org_id', f.org_id).eq('kind', f.kind).is('acknowledged_at', null).limit(200);
      const match = ((existing ?? []) as Array<{ id: string; scope: Record<string, unknown> }>)
        .find((r) => scopeKey(r.scope ?? {}) === scopeKey(f.scope));

      if (match) {
        await supabaseAdmin.from('crm_pipeline_anomalies').update({
          severity: f.severity, metric_value: f.metric_value, baseline_value: f.baseline_value,
          reason: f.reason, window_start: f.window_start, window_end: f.window_end,
          detected_at: new Date().toISOString(), updated_at: new Date().toISOString(),
        }).eq('id', match.id);
        refreshed += 1;
      } else {
        const { data: inserted, error: insErr } = await supabaseAdmin.from('crm_pipeline_anomalies').insert({
          org_id: f.org_id, client_id: f.client_id, kind: f.kind, severity: f.severity,
          metric_value: f.metric_value, baseline_value: f.baseline_value, scope: f.scope,
          reason: f.reason, window_start: f.window_start, window_end: f.window_end,
        }).select('id').single();
        if (insErr) throw new Error(insErr.message);
        opened += 1;
        if (f.severity === 'high') notifyNewHighSeverity(f.org_id, f.client_id, f.kind, f.reason, inserted.id).catch(() => {});
      }
    } catch (e: unknown) {
      logger.warn(`[pipeline-anomaly] failed to persist ${f.kind} for org ${f.org_id}: ${(e as Error)?.message || e}`);
    }
  }

  return { checked: all.length, opened, refreshed };
}

/** Active (unacknowledged) anomalies for the dashboard feed, newest first. */
export async function listActiveAnomalies(orgId: string, clientId?: string | null) {
  let q = supabaseAdmin.from('crm_pipeline_anomalies').select('*')
    .eq('org_id', orgId).is('acknowledged_at', null)
    .order('detected_at', { ascending: false }).limit(100);
  if (clientId) q = q.or(`client_id.is.null,client_id.eq.${clientId}`);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  // Highest severity first, newest within the same severity — done here
  // rather than in SQL since 'high'/'medium'/'low' doesn't sort alphabetically
  // the way severity should.
  const rank: Record<string, number> = { high: 0, medium: 1, low: 2 };
  return (data ?? []).slice().sort((a: { severity: string }, b: { severity: string }) => (rank[a.severity] ?? 3) - (rank[b.severity] ?? 3));
}

/** A manager's "seen it, handling it" — does not touch metric/reason, only closes the feed entry. */
export async function acknowledgeAnomaly(orgId: string, id: string, userId: string | null): Promise<void> {
  await supabaseAdmin.from('crm_pipeline_anomalies').update({
    acknowledged_at: new Date().toISOString(), acknowledged_by: userId, updated_at: new Date().toISOString(),
  }).eq('id', id).eq('org_id', orgId);
}
