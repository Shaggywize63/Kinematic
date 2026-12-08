/**
 * Module 6 of 9 (AI lead-management rollout): sentiment-triggered escalation.
 *
 * Every inbound WhatsApp reply from a lead, and every free-form note a rep
 * posts about one, gets a one-shot LLM sentiment read (negative / neutral /
 * positive + a 0-100 strength + a one-line reason) via the same `complete()`
 * wrapper leadPrequal/leadEnrichment/leadDuplicate use. The reading is
 * persisted on every successful call so the dashboard always shows the
 * latest state; nothing is written on a parse/upstream failure, same as
 * Modules 4 and 5.
 *
 * A reading that is NEGATIVE and above ESCALATION_SCORE_THRESHOLD also
 * notifies + tasks the lead owner's manager (falling back to the org's
 * managers/admins — see notify.ts's resolveManagers) — but only once per
 * ESCALATION_COOLDOWN_HOURS, so a customer sending five angry messages in a
 * row produces one escalation, not five. A manager's "acknowledge" does NOT
 * clear the sentiment reading itself, only the needs-attention banner — a
 * genuinely new negative message still re-escalates.
 */
import { supabaseAdmin } from '../../../lib/supabase';
import { logger } from '../../../lib/logger';
import { complete } from './aiClient';
import { notifyUsers, resolveManagers } from '../../notify';

const ESCALATION_SCORE_THRESHOLD = 60; // 0-100 — below this, persisted but not escalated
const ESCALATION_COOLDOWN_HOURS = 6;

export type SentimentLabel = 'negative' | 'neutral' | 'positive';

export interface SentimentReading {
  label: SentimentLabel;
  score: number; // 0-100, strength of that label
  reason: string;
}

interface LeadRow {
  id: string;
  org_id: string;
  client_id: string | null;
  owner_id: string | null;
  last_escalated_at: string | null;
}

async function loadLeadById(org_id: string, leadId: string): Promise<LeadRow | null> {
  const { data } = await supabaseAdmin.from('crm_leads')
    .select('id, org_id, client_id, owner_id, last_escalated_at')
    .eq('org_id', org_id).eq('id', leadId).is('deleted_at', null).maybeSingle();
  return (data as LeadRow | null) ?? null;
}

/** The webhook only has a phone number, not a lead id — most recently
 *  created lead on an exact phone match in this org (same simple lookup
 *  shape as Module 5's phone-tail fan-out, just an exact match here since
 *  there's no candidate list to rank). */
async function loadLeadByPhone(org_id: string, phone: string): Promise<LeadRow | null> {
  const { data } = await supabaseAdmin.from('crm_leads')
    .select('id, org_id, client_id, owner_id, last_escalated_at')
    .eq('org_id', org_id).eq('phone', phone).is('deleted_at', null)
    .order('created_at', { ascending: false }).limit(1).maybeSingle();
  return (data as LeadRow | null) ?? null;
}

function buildSystem(): string {
  return [
    'You read ONE message a sales lead sent (a WhatsApp reply, or a sales rep\'s note describing what the lead said) and judge only its emotional tone toward the business.',
    'Reply with JSON ONLY, no prose, no markdown fences, exactly this shape:',
    '{"label":"negative"|"neutral"|"positive","score":<0-100>,"reason":string}',
    '"label": "negative" only for real frustration, anger, a threat to cancel or complain, or a strong complaint — NOT a routine "not interested", a neutral question, or small talk.',
    '"score": how strongly the message reads that way, 0-100. A mild or borderline case should score low even if you still label it "negative".',
    '"reason": one short sentence saying what in the message reads that way.',
  ].join('\n');
}

function clampStr(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function parseResult(raw: string): SentimentReading | null {
  try {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    const p = JSON.parse(raw.substring(start, end + 1)) as Record<string, unknown>;
    const label: SentimentLabel = p.label === 'negative' || p.label === 'positive' ? p.label : 'neutral';
    const rawScore = typeof p.score === 'number' ? p.score : Number(p.score);
    const score = Number.isFinite(rawScore) ? Math.max(0, Math.min(100, Math.round(rawScore))) : 0;
    return { label, score, reason: clampStr(p.reason, 300) };
  } catch (e) {
    logger.warn(`[sentiment-escalation] parse failed: ${(e as Error)?.message || e}`);
    return null;
  }
}

async function analyzeSentiment(text: string): Promise<SentimentReading | null> {
  const raw = await complete({
    system: buildSystem(),
    model: process.env.CRM_SENTIMENT_MODEL || 'claude-haiku-4-5',
    max_tokens: 200,
    messages: [{ role: 'user', content: `Message: ${text.slice(0, 1000)}\n\nJSON only.` }],
  }).catch((e: unknown) => {
    logger.warn(`[sentiment-escalation] upstream failed: ${(e as Error)?.message || e}`);
    return '';
  });
  if (!raw) return null;
  return parseResult(raw);
}

async function escalate(lead: LeadRow, reading: SentimentReading): Promise<void> {
  await supabaseAdmin.from('crm_leads')
    .update({ last_escalated_at: new Date().toISOString() })
    .eq('id', lead.id).eq('org_id', lead.org_id);

  let supervisorId: string | null = null;
  if (lead.owner_id) {
    const { data: owner } = await supabaseAdmin.from('users').select('supervisor_id').eq('id', lead.owner_id).maybeSingle();
    supervisorId = (owner as { supervisor_id?: string | null } | null)?.supervisor_id ?? null;
  }
  const managers = await resolveManagers(lead.org_id, { supervisorId, clientId: lead.client_id });
  const recipients = managers.filter((id) => id !== lead.owner_id);
  if (!recipients.length) return;

  const title = 'Lead sounds upset — needs attention';
  const body = reading.reason || "A lead's recent message read as strongly negative.";

  await notifyUsers(recipients, {
    orgId: lead.org_id,
    kind: 'lead_sentiment_escalation',
    title,
    body,
    data: { lead_id: lead.id },
  });

  await supabaseAdmin.from('crm_activities').insert({
    org_id: lead.org_id,
    client_id: lead.client_id,
    type: 'task',
    status: 'open',
    priority: 'high',
    subject: title,
    body,
    lead_id: lead.id,
    owner_id: recipients[0],
    assigned_to: recipients[0],
    due_at: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
    metadata: { source: 'sentiment_escalation', score: reading.score },
  }).then(({ error }) => {
    if (error) logger.warn(`[sentiment-escalation] escalation task insert failed for lead ${lead.id}: ${error.message}`);
  });
}

async function applyReading(lead: LeadRow, reading: SentimentReading): Promise<void> {
  await supabaseAdmin.from('crm_leads').update({
    sentiment_label: reading.label,
    sentiment_score: reading.score,
    sentiment_reason: reading.reason || null,
    sentiment_updated_at: new Date().toISOString(),
  }).eq('id', lead.id).eq('org_id', lead.org_id);

  if (reading.label !== 'negative' || reading.score < ESCALATION_SCORE_THRESHOLD) return;

  const cooldownOk = !lead.last_escalated_at
    || (Date.now() - new Date(lead.last_escalated_at).getTime()) > ESCALATION_COOLDOWN_HOURS * 3600_000;
  if (!cooldownOk) return;

  await escalate(lead, reading).catch((e: unknown) => {
    logger.warn(`[sentiment-escalation] escalate failed for lead ${lead.id}: ${(e as Error)?.message || e}`);
  });
}

/** Inbound-webhook hook: called for EVERY inbound WhatsApp message
 *  (fire-and-forget, best-effort — see whatsapp-webhook-public.routes.ts).
 *  A no-op whenever the phone matches no lead in this org, same shape as
 *  Module 2's handleInboundReply being a no-op with no active session. */
export async function handleInboundMessageSentiment(org_id: string, fromPhone: string, bodyText: string | undefined): Promise<void> {
  const text = (bodyText || '').trim();
  if (!text || !fromPhone) return;
  const lead = await loadLeadByPhone(org_id, fromPhone);
  if (!lead) return;
  const reading = await analyzeSentiment(text);
  if (!reading) return;
  await applyReading(lead, reading);
}

/** Lead-note hook: called right after a rep posts a free-form update on a
 *  lead (fire-and-forget — see leadUpdates.service.ts). A rep's own
 *  internal remark ("called twice, no answer") just reads as neutral, which
 *  is harmless — nothing escalates on neutral or positive. */
export async function checkUpdateSentiment(input: { org_id: string; lead_id: string; body: string }): Promise<void> {
  const text = (input.body || '').trim();
  if (!text) return;
  const lead = await loadLeadById(input.org_id, input.lead_id);
  if (!lead) return;
  const reading = await analyzeSentiment(text);
  if (!reading) return;
  await applyReading(lead, reading);
}

/** Manager's "seen it, handling it" — clears the needs-attention banner
 *  without touching sentiment_label/last_escalated_at, so a later, newer
 *  escalation (last_escalated_at advances again) still surfaces. */
export async function acknowledgeEscalation(org_id: string, leadId: string): Promise<void> {
  await supabaseAdmin.from('crm_leads')
    .update({ escalation_acknowledged_at: new Date().toISOString() })
    .eq('id', leadId).eq('org_id', org_id);
}
