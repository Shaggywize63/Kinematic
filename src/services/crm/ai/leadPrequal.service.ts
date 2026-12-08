/**
 * Module 2 of 9 (AI lead-management rollout): conversational pre-qualification
 * bot. Holds a short WhatsApp conversation with a lead — budget, timeline,
 * decision authority, requirement specifics — before a rep ever calls, and
 * writes a verdict + summary back onto the lead so the rep opens the call
 * already knowing what they're dealing with.
 *
 * Reuses the existing WhatsApp send/inbound infra (whatsapp.service.ts) —
 * this module never talks to the WhatsApp provider directly, it only decides
 * WHAT to send and WHEN the conversation is done. One LLM call per turn (see
 * aiClient.complete — the same Anthropic wrapper leadScoring/extractActivity
 * use), always given the WHOLE transcript as plain text and asked to return
 * strict JSON: unlike chatWithTools' multi-turn message array, this sidesteps
 * the Messages API's "must start on a user turn" rule entirely, since the
 * bot's own opening message would otherwise be the first entry.
 *
 * Opt-in per org (crm_settings.config.ai_prequal_enabled === true, default
 * OFF) — mirrors whatsapp.service.ts's whatsapp_lead_capture flag. An org
 * that hasn't turned this on can't accidentally have an AI start texting its
 * leads; the manual "start" route is the only place this is checked, since
 * a reply can only ever continue a session that opt-in already allowed to exist.
 */
import { supabaseAdmin } from '../../../lib/supabase';
import { AppError } from '../../../utils';
import { logger } from '../../../lib/logger';
import { complete } from './aiClient';
import { sendWhatsapp } from '../whatsapp.service';

const MAX_BOT_TURNS = 4; // bot questions the model may ask before it must conclude
const ABANDON_AFTER_HOURS = 48;

export type PrequalVerdict = 'qualified' | 'unqualified' | 'needs_follow_up';

export interface PrequalQualification {
  budget_band: string | null;
  timeline: string | null;
  decision_maker: string | null;
  requirement_summary: string;
  verdict: PrequalVerdict;
  score: number; // 0-100
  notes: string;
}

export interface PrequalTranscriptEntry {
  role: 'bot' | 'lead';
  content: string;
  ts: string;
}

export interface PrequalSession {
  id: string;
  org_id: string;
  lead_id: string;
  phone: string;
  channel: string;
  status: 'active' | 'completed' | 'abandoned';
  transcript: PrequalTranscriptEntry[];
  turns: number;
  qualification: PrequalQualification | null;
  started_at: string;
  completed_at: string | null;
  last_message_at: string;
}

interface BotTurn {
  action: 'ask' | 'done';
  message: string;
  qualification?: PrequalQualification;
}

const FALLBACK_DONE: BotTurn = {
  action: 'done',
  message: 'Thanks for the details — someone from our team will reach out shortly!',
  qualification: {
    budget_band: null, timeline: null, decision_maker: null, requirement_summary: '',
    verdict: 'needs_follow_up', score: 50,
    notes: 'AI pre-qualification could not complete automatically; needs a manual follow-up.',
  },
};

async function aiPrequalEnabled(org_id: string): Promise<boolean> {
  try {
    const { data } = await supabaseAdmin.from('crm_settings').select('config').eq('org_id', org_id).limit(1);
    const cfg = ((data?.[0] as { config?: unknown })?.config ?? {}) as Record<string, unknown>;
    return cfg.ai_prequal_enabled === true;
  } catch {
    return false;
  }
}

interface LeadRow { id: string; name: string; company: string | null; requirement: string | null; phone: string | null; client_id: string | null; owner_id: string | null; }

async function loadLead(org_id: string, leadId: string): Promise<LeadRow | null> {
  const { data } = await supabaseAdmin.from('crm_leads')
    .select('id, first_name, last_name, company, requirement, phone, client_id, owner_id')
    .eq('org_id', org_id).eq('id', leadId).is('deleted_at', null).maybeSingle();
  if (!data) return null;
  const l = data as { id: string; first_name?: string | null; last_name?: string | null; company?: string | null; requirement?: string | null; phone?: string | null; client_id?: string | null; owner_id?: string | null };
  return {
    id: l.id,
    name: [l.first_name, l.last_name].filter(Boolean).join(' ').trim() || 'there',
    company: l.company ?? null,
    requirement: l.requirement ?? null,
    phone: l.phone ?? null,
    client_id: l.client_id ?? null,
    owner_id: l.owner_id ?? null,
  };
}

function buildSystem(ctx: { name: string; company: string | null; requirement: string | null }, forceConclude: boolean): string {
  const lines = [
    "You are a CRM's WhatsApp assistant, pre-qualifying a new sales lead before a human rep follows up.",
    `Lead: ${ctx.name}${ctx.company ? ` at ${ctx.company}` : ''}.${ctx.requirement ? ` Stated interest: ${ctx.requirement}.` : ''}`,
    'Hold a short, friendly WhatsApp conversation — ONE question at a time, max 1-2 short sentences, no markdown — to learn:',
    '  1. Their rough budget / scale for this',
    '  2. Timeline: how soon they need it',
    '  3. Whether they are the decision-maker, or who else is involved',
    '  4. Any specifics on the requirement not already stated above',
    'Skip anything already answered by the context above or an earlier reply. Conclude (action "done") once you have enough to judge fit, if the lead gives a clearly unhelpful/negative/off-topic reply, or after at most 4 of your own questions — whichever comes first.',
    'Reply with JSON ONLY, no prose, no markdown fences, matching exactly one shape:',
    '{"action":"ask","message":string}',
    'or',
    '{"action":"done","message":string,"qualification":{"budget_band":string|null,"timeline":string|null,"decision_maker":string|null,"requirement_summary":string,"verdict":"qualified"|"unqualified"|"needs_follow_up","score":number,"notes":string}}',
    '"message" in the "done" case is a brief, warm closing line to send the lead (thank them, say the team will follow up) — always include it, even when concluding.',
    'verdict: "qualified" = clear budget/timeline/authority and a real need. "unqualified" = no real need, wrong fit, or a hostile/clearly disinterested reply. "needs_follow_up" = some signal but not enough to decide either way — a rep should call. score is 0-100, how promising this lead looks.',
  ];
  if (forceConclude) lines.push('You MUST return action "done" now, using whatever you have learned so far (verdict "needs_follow_up" if too little was gathered).');
  return lines.join('\n');
}

function clampStr(v: unknown, max: number): string | null {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;
}

function parseBotTurn(raw: string): BotTurn {
  try {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) return FALLBACK_DONE;
    const p = JSON.parse(raw.substring(start, end + 1)) as Record<string, unknown>;
    const message = clampStr(p.message, 1000) || FALLBACK_DONE.message;
    if (p.action !== 'done') return { action: 'ask', message };

    const q = (p.qualification ?? {}) as Record<string, unknown>;
    const verdict: PrequalVerdict = q.verdict === 'qualified' || q.verdict === 'unqualified' ? q.verdict : 'needs_follow_up';
    const scoreNum = Number(q.score);
    const score = Number.isFinite(scoreNum) ? Math.max(0, Math.min(100, Math.round(scoreNum))) : 50;
    return {
      action: 'done',
      message,
      qualification: {
        budget_band: clampStr(q.budget_band, 200),
        timeline: clampStr(q.timeline, 200),
        decision_maker: clampStr(q.decision_maker, 200),
        requirement_summary: clampStr(q.requirement_summary, 500) || '',
        verdict,
        score,
        notes: clampStr(q.notes, 500) || '',
      },
    };
  } catch (e) {
    logger.warn(`[lead-prequal] parse failed: ${(e as Error)?.message || e}`);
    return FALLBACK_DONE;
  }
}

async function nextTurn(
  ctx: { name: string; company: string | null; requirement: string | null },
  transcriptText: string,
  forceConclude: boolean,
): Promise<BotTurn> {
  const raw = await complete({
    system: buildSystem(ctx, forceConclude),
    model: process.env.CRM_LEAD_PREQUAL_MODEL || 'claude-haiku-4-5',
    max_tokens: 400,
    messages: [{ role: 'user', content: `Conversation so far:\n${transcriptText}\n\nDecide the next step. JSON only.` }],
  }).catch((e: unknown) => {
    logger.warn(`[lead-prequal] upstream failed: ${(e as Error)?.message || e}`);
    return '';
  });
  if (!raw) return FALLBACK_DONE;
  return parseBotTurn(raw);
}

function transcriptToText(transcript: PrequalTranscriptEntry[]): string {
  if (!transcript.length) return '(no messages yet — this is the start of the conversation)';
  return transcript.map((t) => `${t.role === 'bot' ? 'Bot' : 'Lead'}: ${t.content}`).join('\n');
}

async function persistQualificationToLead(org_id: string, lead: LeadRow, q: PrequalQualification): Promise<void> {
  try {
    await supabaseAdmin.from('crm_leads').update({
      prequal_status: q.verdict,
      prequal_summary: q.requirement_summary || q.notes || null,
      prequal_score: q.score,
      prequal_updated_at: new Date().toISOString(),
    }).eq('id', lead.id).eq('org_id', org_id);

    await supabaseAdmin.from('crm_activities').insert({
      org_id,
      client_id: lead.client_id,
      type: 'note',
      status: 'completed',
      completed_at: new Date().toISOString(),
      subject: `AI pre-qualification: ${q.verdict.replace(/_/g, ' ')}`,
      body: [
        q.requirement_summary || null,
        q.budget_band ? `Budget: ${q.budget_band}` : null,
        q.timeline ? `Timeline: ${q.timeline}` : null,
        q.decision_maker ? `Decision maker: ${q.decision_maker}` : null,
        q.notes || null,
      ].filter(Boolean).join('\n'),
      lead_id: lead.id,
      owner_id: lead.owner_id,
      assigned_to: lead.owner_id,
    });
  } catch (e: unknown) {
    logger.warn(`[lead-prequal] failed to persist qualification for lead ${lead.id}: ${(e as Error)?.message || e}`);
  }
}

/** Manual trigger (dashboard "Start AI pre-qualification" button): sends the
 *  opening WhatsApp message and creates the session. Throws AppError on a
 *  lead with no phone, a session already in flight, or the org not having
 *  opted in. */
export async function startPrequalSession(org_id: string, leadId: string, opts?: { user_id?: string }): Promise<PrequalSession> {
  if (!(await aiPrequalEnabled(org_id))) {
    throw new AppError(403, 'AI pre-qualification is not enabled for this org — turn it on in CRM Settings', 'PREQUAL_DISABLED');
  }
  const lead = await loadLead(org_id, leadId);
  if (!lead) throw new AppError(404, 'Lead not found', 'NOT_FOUND');
  if (!lead.phone) throw new AppError(400, 'This lead has no phone number to message', 'NO_PHONE');

  const { data: existing } = await supabaseAdmin.from('crm_lead_prequal_sessions')
    .select('id').eq('org_id', org_id).eq('lead_id', leadId).eq('status', 'active').maybeSingle();
  if (existing) throw new AppError(409, 'A pre-qualification conversation is already in progress for this lead', 'ALREADY_ACTIVE');

  const turn = await nextTurn({ name: lead.name, company: lead.company, requirement: lead.requirement }, transcriptToText([]), false);
  const now = new Date().toISOString();
  const transcript: PrequalTranscriptEntry[] = [{ role: 'bot', content: turn.message, ts: now }];

  const { data: created, error } = await supabaseAdmin.from('crm_lead_prequal_sessions').insert({
    org_id, lead_id: leadId, phone: lead.phone, channel: 'whatsapp', status: 'active',
    transcript, turns: 0, started_at: now, last_message_at: now,
  }).select('*').single();
  if (error) throw new AppError(500, error.message, 'DB_ERROR');

  await sendWhatsapp({ org_id, to: lead.phone, body_text: turn.message, lead_id: leadId, user_id: opts?.user_id });

  return created as PrequalSession;
}

/** Inbound-webhook continuation: called for EVERY inbound WhatsApp message
 *  (fire-and-forget, best-effort — see whatsapp-webhook-public.routes.ts). A
 *  no-op whenever the phone has no active pre-qual session, so every reply
 *  that isn't part of a bot conversation passes through unaffected. */
export async function handleInboundReply(org_id: string, fromPhone: string, bodyText: string | undefined): Promise<void> {
  const text = (bodyText || '').trim();
  if (!text) return;

  const { data: row } = await supabaseAdmin.from('crm_lead_prequal_sessions')
    .select('*').eq('org_id', org_id).eq('phone', fromPhone).eq('status', 'active')
    .order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (!row) return;

  const session = row as PrequalSession;
  const transcript = [...session.transcript, { role: 'lead' as const, content: text.slice(0, 2000), ts: new Date().toISOString() }];
  const turns = session.turns + 1;

  const lead = await loadLead(org_id, session.lead_id);
  const ctx = { name: lead?.name ?? 'there', company: lead?.company ?? null, requirement: lead?.requirement ?? null };
  const forceConclude = turns >= MAX_BOT_TURNS;
  const turn = await nextTurn(ctx, transcriptToText(transcript), forceConclude);

  transcript.push({ role: 'bot', content: turn.message, ts: new Date().toISOString() });

  const update: Record<string, unknown> = { transcript, turns, last_message_at: new Date().toISOString() };
  if (turn.action === 'done') {
    update.status = 'completed';
    update.completed_at = new Date().toISOString();
    update.qualification = turn.qualification;
  }
  await supabaseAdmin.from('crm_lead_prequal_sessions').update(update).eq('id', session.id);

  await sendWhatsapp({ org_id, to: fromPhone, body_text: turn.message, lead_id: session.lead_id });

  if (turn.action === 'done' && turn.qualification && lead) {
    await persistQualificationToLead(org_id, lead, turn.qualification);
  }
}

/** Lead detail panel: the most recent session (any status) for this lead. */
export async function getPrequalStatus(org_id: string, leadId: string): Promise<PrequalSession | null> {
  const { data } = await supabaseAdmin.from('crm_lead_prequal_sessions')
    .select('*').eq('org_id', org_id).eq('lead_id', leadId)
    .order('created_at', { ascending: false }).limit(1).maybeSingle();
  return (data as PrequalSession | null) ?? null;
}

/** Cron sweep (see cron.routes.ts / server.ts): a lead who stops replying
 *  shouldn't block a fresh conversation being started later (at most one
 *  ACTIVE session per lead) or sit on the dashboard as "in progress" forever.
 *  Project-wide, like recomputeGhostRiskBatch — no per-org context needed,
 *  this is just a staleness check. */
export async function sweepAbandonedPrequalSessions(opts?: { limit?: number }): Promise<{ abandoned: number }> {
  const limit = Math.min(1000, Math.max(1, opts?.limit ?? 300));
  const cutoff = new Date(Date.now() - ABANDON_AFTER_HOURS * 3_600_000).toISOString();

  const { data, error } = await supabaseAdmin.from('crm_lead_prequal_sessions')
    .select('id').eq('status', 'active').lt('last_message_at', cutoff).limit(limit);
  if (error) throw new Error(error.message);
  const ids = (data ?? []).map((r) => (r as { id: string }).id);
  if (!ids.length) return { abandoned: 0 };

  const { error: updErr } = await supabaseAdmin.from('crm_lead_prequal_sessions')
    .update({ status: 'abandoned' }).in('id', ids);
  if (updErr) throw new Error(updErr.message);
  return { abandoned: ids.length };
}
