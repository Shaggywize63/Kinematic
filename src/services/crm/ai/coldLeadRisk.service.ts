/**
 * Cold-lead / ghosting prediction — flags OPEN leads that look like they are
 * about to go unresponsive, benchmarked against THIS org's own data instead
 * of a hardcoded "N days idle" cutoff.
 *
 * Two blended signals:
 *   1. Silence factor — the lead's current days-since-last-activity (or
 *      since creation if never touched), compared against the MEDIAN
 *      days-since-last-activity across this org's other open leads that DO
 *      have a recent touch. That median is what "still being worked"
 *      actually looks like for this org right now, so a seasonal or
 *      segment-specific cadence self-adjusts instead of a fixed "14 days"
 *      everywhere.
 *   2. Ghosted-closure history — of this org's closed leads in the lookback
 *      window, the share whose `lost_reason` free-text reads as "stopped
 *      responding" (vs. e.g. "budget", "went with competitor"), among leads
 *      SIMILAR to this one (same source/city/state/industry/is_b2c — the
 *      same isSimilar() rule leadRouting.service.ts uses). A rep can read
 *      this as "X% of leads like this one that we lost here were ghosts".
 *
 * Deliberately NOT an LLM call — same reasoning as leadRouting.service.ts:
 * pure historical stats, cheap enough to run over every open lead in a
 * periodic sweep (see recomputeGhostRiskBatch, driven by the
 * cold-lead-risk-sweep cron) as well as synchronously for a single-lead
 * on-demand preview (computeGhostRiskForLead).
 */
import { supabaseAdmin } from '../../../lib/supabase';
import { logger } from '../../../lib/logger';

const LOOKBACK_DAYS = 180;
const MIN_SAMPLE_FOR_SIMILAR = 2;
const DEFAULT_MEDIAN_ACTIVE_AGE_DAYS = 7; // used only when an org has no open-lead activity history yet
const OPEN_STATUS_EXCLUDE = ['won', 'converted', 'lost', 'unqualified', 'disqualified'];
const GHOST_REASON_RE = /no\s*response|unresponsive|unreachable|didn?'?t\s*respond|did\s*not\s*respond|not\s*answering|no\s*reply|could\s*not\s*reach|ghost(ed)?|not\s*reachable|went\s*cold|stopped\s*responding/i;

export interface GhostRiskResult {
  lead_id: string;
  score: number; // 0-100, higher = more likely to go cold / unresponsive
  days_idle: number;
  similar_ghosted: number;
  similar_closed: number;
  reason: string;
}

interface ClosedLeadRow {
  source_id: string | null;
  city: string | null;
  state: string | null;
  industry: string | null;
  is_b2c: boolean | null;
  lost_reason: string | null;
}

interface OpenLeadRow {
  id: string;
  source_id: string | null;
  city: string | null;
  state: string | null;
  industry: string | null;
  is_b2c: boolean | null;
  created_at: string;
  last_activity_at: string | null;
}

interface SimilarityTarget {
  source_id?: string | null;
  city?: string | null;
  state?: string | null;
  industry?: string | null;
  is_b2c?: boolean | null;
}

async function fetchClosedLeads(org_id: string): Promise<ClosedLeadRow[]> {
  const since = new Date(Date.now() - LOOKBACK_DAYS * 86_400_000).toISOString();
  const { data } = await supabaseAdmin
    .from('crm_leads')
    .select('source_id, city, state, industry, is_b2c, lost_reason')
    .eq('org_id', org_id)
    .in('status', ['lost', 'unqualified'])
    .gte('created_at', since)
    .is('deleted_at', null)
    .limit(10_000);
  return (data ?? []) as ClosedLeadRow[];
}

/** Median days-since-last-activity across the org's other open, touched leads — this org's "normal" cadence. */
async function medianActiveAge(org_id: string, excludeLeadId?: string): Promise<number> {
  let q = supabaseAdmin
    .from('crm_leads')
    .select('last_activity_at')
    .eq('org_id', org_id)
    .not('status', 'in', `(${OPEN_STATUS_EXCLUDE.join(',')})`)
    .not('last_activity_at', 'is', null)
    .is('deleted_at', null)
    .limit(5000);
  if (excludeLeadId) q = q.neq('id', excludeLeadId);
  const { data } = await q;
  const ages = ((data ?? []) as Array<{ last_activity_at: string }>)
    .map((r) => daysSince(r.last_activity_at))
    .sort((a, b) => a - b);
  return ages.length ? median(ages) : DEFAULT_MEDIAN_ACTIVE_AGE_DAYS;
}

function scoreOne(
  lead: { source_id: string | null; city: string | null; state: string | null; industry: string | null; is_b2c: boolean | null; created_at: string; last_activity_at: string | null },
  closed: ClosedLeadRow[],
  benchmarkDays: number,
): { score: number; daysIdle: number; similarGhosted: number; similarClosed: number; reason: string } {
  const daysIdle = daysSince(lead.last_activity_at ?? lead.created_at);
  const silenceRatio = benchmarkDays > 0 ? daysIdle / benchmarkDays : daysIdle / DEFAULT_MEDIAN_ACTIVE_AGE_DAYS;
  // Up to 60 pts for being N× past the org's own "still healthy" gap; flat beyond 2x.
  const silenceScore = clamp(silenceRatio * 30, 0, 60);

  const similar = closed.filter((r) => isSimilar(r, lead));
  const ghosted = similar.filter((r) => GHOST_REASON_RE.test(r.lost_reason || ''));
  const haveEnoughSimilar = similar.length >= MIN_SAMPLE_FOR_SIMILAR;
  const orgGhostRate = closed.length ? closed.filter((r) => GHOST_REASON_RE.test(r.lost_reason || '')).length / closed.length : 0;
  const ghostRate = haveEnoughSimilar ? ghosted.length / similar.length : orgGhostRate;
  const historyScore = ghostRate * 40;

  const score = clamp(Math.round(silenceScore + historyScore), 0, 100);
  const reason = lead.last_activity_at
    ? `No activity in ${Math.round(daysIdle)}d — this org's open leads typically see a touch every ~${Math.round(benchmarkDays)}d.` +
      (haveEnoughSimilar ? ` ${Math.round(ghostRate * 100)}% of similar closed leads here went cold from no response.` : '')
    : `Never contacted — created ${Math.round(daysIdle)}d ago.`;

  return { score, daysIdle: Math.round(daysIdle), similarGhosted: ghosted.length, similarClosed: similar.length, reason };
}

/** On-demand, single-lead score for the dashboard preview — no DB write. */
export async function computeGhostRiskForLead(org_id: string, leadId: string): Promise<GhostRiskResult | null> {
  const { data: lead } = await supabaseAdmin
    .from('crm_leads')
    .select('id, source_id, city, state, industry, is_b2c, created_at, last_activity_at')
    .eq('org_id', org_id)
    .eq('id', leadId)
    .is('deleted_at', null)
    .maybeSingle();
  if (!lead) return null;

  const [closed, benchmark] = await Promise.all([fetchClosedLeads(org_id), medianActiveAge(org_id, leadId)]);
  const r = scoreOne(lead as OpenLeadRow, closed, benchmark);
  return { lead_id: leadId, score: r.score, days_idle: r.daysIdle, similar_ghosted: r.similarGhosted, similar_closed: r.similarClosed, reason: r.reason };
}

/**
 * Batch sweep across the WHOLE project DB (every org, like
 * portedCronJobs.service.ts's recomputeWinProbabilities — a tenant's
 * project DB can host several orgs/clients) — scores up to `limit` open
 * leads, paginated by id like runRescoreAllLeads, and persists
 * ghost_risk_score/reason/updated_at. Called by the cold-lead-risk-sweep
 * cron; bounded per tick, so a large tenant's backlog is covered across
 * several ticks rather than one slow call. Each distinct org_id seen in the
 * batch gets its OWN closed-leads history + activity-cadence benchmark
 * (fetched once per org per call, not per lead), since "normal" silence and
 * ghosting history are org-specific, not global.
 */
export async function recomputeGhostRiskBatch(
  opts?: { limit?: number; afterId?: string },
): Promise<{ scored: number; lastId: string | null }> {
  const limit = Math.min(1000, Math.max(1, opts?.limit ?? 300));

  let q = supabaseAdmin
    .from('crm_leads')
    .select('id, org_id, source_id, city, state, industry, is_b2c, created_at, last_activity_at')
    .not('status', 'in', `(${OPEN_STATUS_EXCLUDE.join(',')})`)
    .is('deleted_at', null)
    .order('id', { ascending: true })
    .limit(limit);
  if (opts?.afterId) q = q.gt('id', opts.afterId);

  const { data, error } = await q;
  if (error) throw new Error(error.message);
  const open = (data ?? []) as Array<OpenLeadRow & { org_id: string }>;
  if (!open.length) return { scored: 0, lastId: null };

  const orgContext = new Map<string, { closed: ClosedLeadRow[]; benchmark: number }>();
  async function contextFor(org_id: string) {
    let ctx = orgContext.get(org_id);
    if (!ctx) {
      const [closed, benchmark] = await Promise.all([fetchClosedLeads(org_id), medianActiveAge(org_id)]);
      ctx = { closed, benchmark };
      orgContext.set(org_id, ctx);
    }
    return ctx;
  }

  let scored = 0;
  for (const lead of open) {
    const { closed, benchmark } = await contextFor(lead.org_id);
    const r = scoreOne(lead, closed, benchmark);
    try {
      const { error: updErr } = await supabaseAdmin
        .from('crm_leads')
        .update({ ghost_risk_score: r.score, ghost_risk_reason: r.reason, ghost_risk_updated_at: new Date().toISOString() })
        .eq('id', lead.id)
        .eq('org_id', lead.org_id);
      if (updErr) throw new Error(updErr.message);
      scored += 1;
    } catch (e: any) {
      logger.warn(`[cold-lead-risk] failed to persist score for ${lead.id}: ${e?.message || e}`);
    }
  }

  return { scored, lastId: open[open.length - 1].id };
}

function isSimilar(r: ClosedLeadRow, target: SimilarityTarget): boolean {
  let matched = 0;
  let checked = 0;
  if (target.source_id !== undefined && target.source_id !== null) { checked++; if (r.source_id === target.source_id) matched++; }
  if (target.city) { checked++; if (r.city === target.city) matched++; }
  if (target.state) { checked++; if (r.state === target.state) matched++; }
  if (target.industry) { checked++; if (r.industry === target.industry) matched++; }
  if (target.is_b2c !== undefined && target.is_b2c !== null) { checked++; if (r.is_b2c === target.is_b2c) matched++; }
  return checked > 0 && matched / checked >= 0.5;
}

function daysSince(iso: string): number {
  return (Date.now() - new Date(iso).getTime()) / 86_400_000;
}

function median(sorted: number[]): number {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}
