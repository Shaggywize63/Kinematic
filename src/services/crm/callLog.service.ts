/**
 * Call log + answer-time report over crm_telephony_calls (incoming / outgoing /
 * missed calls recorded from the CallerDesk call report — see callMetrics.ts).
 *
 * Tenant isolation: a client scope is applied as a STRICT equality on client_id, so a
 * client never sees another tenant's calls or org-shared rows. `ownUserId` narrows to
 * calls the user placed or took, for users whose role is data_scope 'own'.
 */
import { supabaseAdmin } from '../../lib/supabase';
import { AppError } from '../../utils';

const TABLE = 'crm_telephony_calls';
const COLS = 'id, call_key, call_direction, call_status, customer_number, agent_number, did_number, '
  + 'started_at, answered_at, answer_delay_sec, duration_sec, talk_sec, lead_id, user_id, agent_user_id, '
  + 'recording_id, missed_notified_at, status';

export interface CallFilters {
  org_id: string;
  client_id?: string | null;
  ownUserId?: string | null;
  from?: string; to?: string;
  direction?: string; status?: string; q?: string;
  page?: number; limit?: number;
}

const DIRS = ['incoming', 'outgoing'];
const STATUSES = ['answered', 'missed', 'failed', 'unknown'];

function apply(q: any, f: CallFilters) {
  q = q.eq('org_id', f.org_id);
  if (f.client_id) q = q.eq('client_id', f.client_id);
  if (f.ownUserId) {
    if (!/^[0-9a-f-]{36}$/i.test(f.ownUserId)) throw new AppError(400, 'bad user id', 'VALIDATION_ERROR');
    q = q.or(`user_id.eq.${f.ownUserId},agent_user_id.eq.${f.ownUserId}`);
  }
  // Only calls that have a call report: a placed click-to-call with no report yet has no outcome to show.
  q = q.not('call_status', 'is', null);
  if (f.from) q = q.gte('started_at', f.from);
  if (f.to) q = q.lte('started_at', f.to);
  if (f.direction) {
    if (!DIRS.includes(f.direction)) throw new AppError(400, 'direction must be incoming or outgoing', 'VALIDATION_ERROR');
    q = q.eq('call_direction', f.direction);
  }
  if (f.status) {
    if (!STATUSES.includes(f.status)) throw new AppError(400, 'invalid status', 'VALIDATION_ERROR');
    q = q.eq('call_status', f.status);
  }
  const digits = (f.q ?? '').replace(/\D/g, '');
  if (digits.length >= 3) q = q.ilike('customer_number', `%${digits}%`);
  return q;
}

export async function listCalls(f: CallFilters) {
  const limit = Math.min(Math.max(Math.round(f.limit ?? 50), 1), 200);
  const page = Math.max(Math.round(f.page ?? 1), 1);
  const { data, error, count } = await apply(
    supabaseAdmin.from(TABLE).select(COLS, { count: 'exact' }), f,
  ).order('started_at', { ascending: false, nullsFirst: false }).range((page - 1) * limit, page * limit - 1);
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  const rows = (data ?? []) as any[];

  // Attach the guest's lead name where the call is linked to one.
  const leadIds = [...new Set(rows.map((r) => r.lead_id).filter(Boolean))];
  const names = new Map<string, string>();
  if (leadIds.length) {
    const { data: leads } = await supabaseAdmin.from('crm_leads').select('id, first_name, last_name')
      .eq('org_id', f.org_id).in('id', leadIds);
    for (const l of (leads ?? []) as any[]) names.set(l.id, `${l.first_name ?? ''} ${l.last_name ?? ''}`.trim());
  }
  return {
    data: rows.map((r) => ({
      ...r, lead_name: r.lead_id ? (names.get(r.lead_id) || null) : null,
      has_recording: !!r.recording_id, missed_message_sent: !!r.missed_notified_at,
    })),
    pagination: { page, limit, total: count ?? rows.length },
  };
}

export interface AgentRow { agent_number: string; answered: number; avg_answer_sec: number | null; max_answer_sec: number | null }

export async function summarizeCalls(f: CallFilters) {
  const { data, error } = await apply(
    supabaseAdmin.from(TABLE).select('call_direction, call_status, agent_number, answer_delay_sec, talk_sec, started_at'), f,
  ).limit(10000);
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  const rows = (data ?? []) as any[];

  const by = { incoming: 0, outgoing: 0 };
  const status: Record<string, number> = { answered: 0, missed: 0, failed: 0, unknown: 0 };
  const delays: number[] = [];
  const agents = new Map<string, number[]>();
  const perDay = new Map<string, { total: number; missed: number }>();
  let talk = 0;
  let incoming = 0;
  let incomingMissed = 0;
  for (const r of rows) {
    if (r.call_direction === 'incoming' || r.call_direction === 'outgoing') by[r.call_direction as 'incoming' | 'outgoing']++;
    status[r.call_status] = (status[r.call_status] ?? 0) + 1;
    if (r.call_direction === 'incoming') {
      incoming++;
      if (r.call_status === 'missed') incomingMissed++;
    }
    talk += r.talk_sec ?? 0;
    // Answer time is for INCOMING answered calls only: that is "how fast did staff pick up".
    if (r.call_direction === 'incoming' && r.call_status === 'answered' && r.answer_delay_sec != null) {
      delays.push(r.answer_delay_sec);
      const k = r.agent_number || 'unknown';
      (agents.get(k) ?? agents.set(k, []).get(k)!).push(r.answer_delay_sec);
    }
    if (r.started_at) {
      // IST calendar day, so a 11:30 PM IST call is counted on its own day.
      const day = new Date(Date.parse(r.started_at) + 330 * 60_000).toISOString().slice(0, 10);
      const d = perDay.get(day) ?? { total: 0, missed: 0 };
      d.total++; if (r.call_status === 'missed') d.missed++;
      perDay.set(day, d);
    }
  }
  const avg = (a: number[]) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : null);
  const agentRows: AgentRow[] = [...agents.entries()].map(([agent_number, a]) => ({
    agent_number, answered: a.length, avg_answer_sec: avg(a), max_answer_sec: Math.max(...a),
  })).sort((x, y) => (x.avg_answer_sec ?? 0) - (y.avg_answer_sec ?? 0));

  return {
    total: rows.length, by_direction: by, by_status: status,
    incoming: { total: incoming, missed: incomingMissed, missed_pct: incoming ? Math.round((incomingMissed / incoming) * 100) : 0 },
    avg_answer_sec: avg(delays), total_talk_sec: talk,
    agents: agentRows,
    per_day: [...perDay.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, v]) => ({ day, ...v })),
    truncated: rows.length >= 10000,
  };
}
