/**
 * AI-driven lead routing — ranks a pool of reps by how well each has
 * historically converted leads SIMILAR to the one being routed, instead of
 * plain round-robin. Plugs into the existing rule engine
 * (assignment.service.ts): a rule with `assign_mode = 'ai'` calls
 * `rankCandidates()` over its `round_robin_pool` (reused as the eligible
 * candidate set under this mode) and the top-ranked rep is assigned.
 *
 * "Similar" = same source, same city/state, same is_b2c, same industry —
 * each matching attribute on a rep's own past won leads counts toward their
 * score. A rep with zero similar wins falls back to their overall
 * conversion rate so a routing pool with thin history still produces a
 * ranking rather than a tie.
 *
 * Deliberately NOT an LLM call: this is a pure historical-stats computation
 * over crm_leads, cheap enough to run synchronously on every lead create
 * (no caching needed, unlike the NBA/scoring AI calls which hit Claude).
 */
import { supabaseAdmin } from '../../../lib/supabase';

const LOOKBACK_DAYS = 180;
const MIN_SAMPLE_FOR_SIMILAR = 2; // below this, similar-match stats are too noisy to trust over the rep's overall rate

export interface RoutingCandidate {
  user_id: string;
  score: number; // 0-100, higher = better fit
  similar_won: number;
  similar_total: number;
  overall_conversion_rate: number; // 0-1
  avg_days_to_convert: number | null;
  reason: string;
}

interface LeadRow {
  owner_id: string | null;
  status: string;
  source_id: string | null;
  city: string | null;
  state: string | null;
  industry: string | null;
  is_b2c: boolean | null;
  created_at: string;
  converted_at: string | null;
}

export interface RoutingTarget {
  source_id?: string | null;
  city?: string | null;
  state?: string | null;
  industry?: string | null;
  is_b2c?: boolean | null;
}

/** Rank `candidateIds` for how well-suited each is to convert `target`. Highest score first. */
export async function rankCandidates(
  org_id: string,
  candidateIds: string[],
  target: RoutingTarget,
): Promise<RoutingCandidate[]> {
  const ids = Array.from(new Set(candidateIds.filter(Boolean)));
  if (!ids.length) return [];

  const since = new Date(Date.now() - LOOKBACK_DAYS * 86_400_000).toISOString();
  const { data } = await supabaseAdmin
    .from('crm_leads')
    .select('owner_id, status, source_id, city, state, industry, is_b2c, created_at, converted_at')
    .eq('org_id', org_id)
    .in('owner_id', ids)
    .in('status', ['converted', 'lost', 'unqualified'])
    .gte('created_at', since)
    .is('deleted_at', null)
    .limit(10_000);
  const rows = (data ?? []) as LeadRow[];

  const byOwner = new Map<string, LeadRow[]>();
  for (const id of ids) byOwner.set(id, []);
  for (const r of rows) {
    if (!r.owner_id || !byOwner.has(r.owner_id)) continue;
    byOwner.get(r.owner_id)!.push(r);
  }

  const results: RoutingCandidate[] = ids.map((user_id) => {
    const handled = byOwner.get(user_id) ?? [];
    const won = handled.filter((r) => r.status === 'converted');
    const overallRate = handled.length ? won.length / handled.length : 0;

    const similarHandled = handled.filter((r) => isSimilar(r, target));
    const similarWon = similarHandled.filter((r) => r.status === 'converted');
    const haveEnoughSimilar = similarHandled.length >= MIN_SAMPLE_FOR_SIMILAR;

    const rateForScoring = haveEnoughSimilar
      ? similarWon.length / similarHandled.length
      : overallRate;

    const convertTimes = (haveEnoughSimilar ? similarWon : won)
      .map((r) => daysBetween(r.created_at, r.converted_at))
      .filter((d): d is number => d != null && d >= 0);
    const avgDays = convertTimes.length
      ? convertTimes.reduce((a, b) => a + b, 0) / convertTimes.length
      : null;

    // Speed bonus: faster average conversion nudges the score up, capped so
    // it can't dominate a much better conversion rate. 14 days is the
    // reference point — faster than that earns up to +15, slower loses up
    // to 10, no data is neutral.
    const speedAdjust = avgDays == null ? 0 : clamp(((14 - avgDays) / 14) * 15, -10, 15);

    const score = clamp(Math.round(rateForScoring * 100 + speedAdjust), 0, 100);

    const reason = haveEnoughSimilar
      ? `Converted ${similarWon.length}/${similarHandled.length} similar leads` +
        (avgDays != null ? ` in ~${avgDays.toFixed(1)} days` : '') + '.'
      : handled.length
        ? `Few similar leads yet — overall conversion rate ${(overallRate * 100).toFixed(0)}% across ${handled.length} leads.`
        : 'No conversion history in the lookback window.';

    return {
      user_id,
      score,
      similar_won: similarWon.length,
      similar_total: similarHandled.length,
      overall_conversion_rate: Math.round(overallRate * 1000) / 1000,
      avg_days_to_convert: avgDays == null ? null : Math.round(avgDays * 10) / 10,
      reason,
    };
  });

  return results.sort((a, b) => b.score - a.score);
}

/** Best-fit candidate's user_id, or null when the pool is empty. */
export async function pickBest(
  org_id: string,
  candidateIds: string[],
  target: RoutingTarget,
): Promise<RoutingCandidate | null> {
  const ranked = await rankCandidates(org_id, candidateIds, target);
  return ranked[0] ?? null;
}

function isSimilar(r: LeadRow, target: RoutingTarget): boolean {
  let matched = 0;
  let checked = 0;
  if (target.source_id !== undefined && target.source_id !== null) { checked++; if (r.source_id === target.source_id) matched++; }
  if (target.city) { checked++; if (r.city === target.city) matched++; }
  if (target.state) { checked++; if (r.state === target.state) matched++; }
  if (target.industry) { checked++; if (r.industry === target.industry) matched++; }
  if (target.is_b2c !== undefined && target.is_b2c !== null) { checked++; if (r.is_b2c === target.is_b2c) matched++; }
  // Need at least one checkable attribute and at least half of them to match.
  return checked > 0 && matched / checked >= 0.5;
}

function daysBetween(fromIso: string, toIso: string | null): number | null {
  if (!toIso) return null;
  const ms = new Date(toIso).getTime() - new Date(fromIso).getTime();
  return ms / 86_400_000;
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}
