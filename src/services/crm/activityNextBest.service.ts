/**
 * Next-best-activity ranking — "what should I do first" instead of a flat chronological list.
 *
 * Deterministic, NOT an AI call: combines overdue-ness, the linked lead's score, the linked deal's
 * value, and an explicit priority flag into a single urgency score per open activity, with a short
 * human-readable reason. Reuses the same signal `gatherRepContext` (the daily-briefing service)
 * already pulls, just turned into a per-activity ranked list instead of a team-wide count — so it's
 * instant and has no AI cost or failure mode to degrade from.
 *
 * `teamWide` mirrors dailyBriefing.service.ts's manager view: a manager/admin who owns no activities
 * of their own sees the whole client's open worklist ranked, instead of an empty list.
 */
import { supabaseAdmin } from '../../lib/supabase';

export interface RankedActivity {
  activity: Record<string, unknown>;
  score: number;
  reason: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOST_DEAL_STATUSES = new Set(['lost', 'cancelled']);
/** Overdue hours are capped before scoring so a months-old orphan row can't permanently dominate
 *  the top of the list — a cap keeps "overdue" meaningful without needing a separate decay curve. */
const MAX_OVERDUE_SCORE = 50;
const MAX_DEAL_SCORE = 30;

function fmtAgo(hours: number): string {
  if (hours >= 24) return `overdue by ${Math.round(hours / 24)}d`;
  return `overdue by ${Math.max(1, Math.round(hours))}h`;
}

export async function rankActivities(opts: {
  org_id: string;
  user_id: string;
  client_id: string | null;
  teamWide?: boolean;
  limit?: number;
}): Promise<RankedActivity[]> {
  const { org_id, user_id, client_id, teamWide = false, limit = 5 } = opts;

  let aq = supabaseAdmin.from('crm_activities')
    .select('id, type, subject, due_at, status, priority, lead_id, deal_id, contact_id, account_id, owner_id, assigned_to, created_at')
    .eq('org_id', org_id)
    .is('deleted_at', null)
    .is('completed_at', null)
    .not('status', 'eq', 'cancelled');
  if (!teamWide && UUID_RE.test(user_id)) aq = aq.or(`owner_id.eq.${user_id},assigned_to.eq.${user_id}`);
  if (client_id) aq = aq.eq('client_id', client_id);
  const { data } = await aq.limit(teamWide ? 500 : 150);
  const activities = (data ?? []) as Array<Record<string, unknown>>;
  if (!activities.length) return [];

  const leadIds = Array.from(new Set(activities.map((a) => a.lead_id).filter(Boolean))) as string[];
  const dealIds = Array.from(new Set(activities.map((a) => a.deal_id).filter(Boolean))) as string[];

  const [leadsRes, dealsRes] = await Promise.all([
    leadIds.length
      ? supabaseAdmin.from('crm_leads').select('id, first_name, last_name, company, score').in('id', leadIds)
      : Promise.resolve({ data: [] as Array<Record<string, unknown>> }),
    dealIds.length
      ? supabaseAdmin.from('crm_deals').select('id, name, amount, status').in('id', dealIds)
      : Promise.resolve({ data: [] as Array<Record<string, unknown>> }),
  ]);
  const leadsById = new Map((leadsRes.data ?? []).map((l) => [l.id as string, l] as const));
  const dealsById = new Map((dealsRes.data ?? []).map((d) => [d.id as string, d] as const));

  const nowMs = Date.now();
  const scored: RankedActivity[] = activities.map((a) => {
    let score = 0;
    const reasons: string[] = [];

    const dueAt = a.due_at as string | null;
    if (dueAt) {
      const overdueHours = (nowMs - new Date(dueAt).getTime()) / 3_600_000;
      if (overdueHours > 0) {
        score += Math.min(MAX_OVERDUE_SCORE, overdueHours);
        reasons.push(fmtAgo(overdueHours));
      } else if (overdueHours > -24) {
        score += 8;
        reasons.push('due today');
      }
    }

    const lead = a.lead_id ? leadsById.get(a.lead_id as string) : null;
    if (lead) {
      const leadScore = Number((lead as { score?: unknown }).score ?? 0);
      if (leadScore >= 60) {
        score += leadScore / 2;
        reasons.push(`hot lead (score ${leadScore})`);
      }
    }

    const deal = a.deal_id ? dealsById.get(a.deal_id as string) : null;
    if (deal) {
      const status = String((deal as { status?: unknown }).status ?? '').toLowerCase();
      const amount = Number((deal as { amount?: unknown }).amount ?? 0);
      if (amount > 0 && !LOST_DEAL_STATUSES.has(status)) {
        score += Math.min(MAX_DEAL_SCORE, amount / 10_000);
        reasons.push(`linked to a ₹${Math.round(amount).toLocaleString('en-IN')} deal`);
      }
    }

    if (a.priority === 'urgent') { score += 40; reasons.push('marked urgent'); }
    else if (a.priority === 'high') { score += 20; reasons.push('marked high priority'); }

    return {
      activity: a,
      score: Math.round(score),
      reason: reasons.length ? reasons.join(' · ') : 'open activity',
    };
  });

  return scored.sort((a, b) => b.score - a.score).slice(0, limit);
}
