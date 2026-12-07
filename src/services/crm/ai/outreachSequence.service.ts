/**
 * Module 8 of 9 (AI lead-management rollout): AI-drafted outreach sequences.
 *
 * A rep asks for a multi-step follow-up plan for one lead (optionally with
 * a free-text goal, e.g. "re-engage, gone quiet for 2 weeks"). ONE LLM call
 * (via the same `complete()` wrapper Modules 2/4/5/6 use) drafts 3-5 steps —
 * each either a ready-to-send EMAIL (subject + body) or a TASK (a reminder
 * for the rep to call/message, with suggested talking points as the body).
 * The rep reviews, can edit any step while the sequence is still a draft,
 * then activates it.
 *
 * From activation on, this is purely mechanical — no further LLM calls:
 * runDueSteps() (the sweep) sends each due email step via the existing
 * sendEmail() and creates a crm_activities task for each due task step,
 * same "one-shot LLM call, then deterministic execution" shape as every
 * other module here.
 *
 * Only one non-terminal (draft/active/paused) sequence per lead at a time —
 * same "ALREADY_ACTIVE" precedent as Module 2's pre-qual sessions.
 */
import { supabaseAdmin } from '../../../lib/supabase';
import { AppError } from '../../../utils';
import { logger } from '../../../lib/logger';
import { complete } from './aiClient';
import { sendEmail } from '../emails.service';

const MIN_STEPS = 1;
const MAX_STEPS = 5;
const MAX_DAY_OFFSET = 60;

export type StepChannel = 'email' | 'task';
export type SequenceStatus = 'draft' | 'active' | 'paused' | 'completed' | 'cancelled';
export type StepStatus = 'pending' | 'sent' | 'failed' | 'skipped';

export interface DraftStep {
  channel: StepChannel;
  day_offset: number;
  subject: string | null;
  body: string;
}

export interface OutreachStep extends DraftStep {
  id: string;
  sequence_id: string;
  position: number;
  status: StepStatus;
  scheduled_at: string | null;
  sent_at: string | null;
  failure_reason: string | null;
}

export interface OutreachSequence {
  id: string;
  org_id: string;
  client_id: string | null;
  lead_id: string;
  goal: string | null;
  status: SequenceStatus;
  created_by: string | null;
  created_at: string;
  activated_at: string | null;
  completed_at: string | null;
  steps: OutreachStep[];
}

interface LeadRow {
  id: string;
  org_id: string;
  client_id: string | null;
  name: string;
  email: string | null;
  owner_id: string | null;
  company: string | null;
  city: string | null;
  state: string | null;
  requirement: string | null;
  notes: string | null;
}

async function loadLead(org_id: string, leadId: string): Promise<LeadRow | null> {
  const { data } = await supabaseAdmin.from('crm_leads')
    .select('id, org_id, client_id, first_name, last_name, email, owner_id, company, city, state, requirement, notes')
    .eq('org_id', org_id).eq('id', leadId).is('deleted_at', null).maybeSingle();
  if (!data) return null;
  const l = data as Record<string, unknown>;
  return {
    id: l.id as string,
    org_id: l.org_id as string,
    client_id: (l.client_id as string | null) ?? null,
    name: [l.first_name, l.last_name].filter(Boolean).join(' ').trim() || 'Unknown',
    email: (l.email as string | null) ?? null,
    owner_id: (l.owner_id as string | null) ?? null,
    company: (l.company as string | null) ?? null,
    city: (l.city as string | null) ?? null,
    state: (l.state as string | null) ?? null,
    requirement: (l.requirement as string | null) ?? null,
    notes: (l.notes as string | null) ?? null,
  };
}

function buildSystem(): string {
  return [
    "You draft a short outreach follow-up sequence for a sales rep to run on ONE lead, using only the facts given — infer conservatively and don't invent facts not in the brief.",
    'Each step is either:',
    '  - "email": a ready-to-send email you write in full (a short greeting, 2-4 sentences grounded in what is known about the lead, a clear next-step ask, a signoff placeholder like "- [Your name]").',
    '  - "task": a reminder for the rep to call or message the lead themselves — your suggested talking points as the body, 1-2 sentences, no email formatting.',
    'Reply with JSON ONLY, no prose, no markdown fences, exactly this shape:',
    '{"steps":[{"channel":"email"|"task","day_offset":<integer>,"subject":string|null,"body":string}]}',
    `- 3 to 5 steps. "day_offset" is days from today the step should run (integer, 0-${MAX_DAY_OFFSET}, non-decreasing down the list — the first step is usually 0).`,
    '- "subject": a short, specific email subject line for an "email" step; null for a "task" step.',
    '- "body": required and non-empty for every step.',
  ].join('\n');
}

function clampStr(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function parseDraft(raw: string): DraftStep[] | null {
  try {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    const p = JSON.parse(raw.substring(start, end + 1)) as { steps?: unknown };
    if (!Array.isArray(p.steps)) return null;

    const steps: DraftStep[] = [];
    let lastOffset = 0;
    for (const raw of p.steps) {
      const s = raw as Record<string, unknown>;
      const channel: StepChannel | null = s.channel === 'email' || s.channel === 'task' ? s.channel : null;
      const body = clampStr(s.body, 2000);
      if (!channel || !body) continue;
      const offsetNum = Number(s.day_offset);
      const day_offset = Math.max(lastOffset, Number.isFinite(offsetNum) ? Math.max(0, Math.min(MAX_DAY_OFFSET, Math.round(offsetNum))) : lastOffset);
      lastOffset = day_offset;
      const subject = channel === 'email' ? clampStr(s.subject, 200) || null : null;
      steps.push({ channel, day_offset, subject, body });
      if (steps.length >= MAX_STEPS) break;
    }
    return steps.length >= MIN_STEPS ? steps : null;
  } catch (e) {
    logger.warn(`[outreach-sequence] parse failed: ${(e as Error)?.message || e}`);
    return null;
  }
}

async function hasLiveSequence(org_id: string, leadId: string): Promise<boolean> {
  const { data } = await supabaseAdmin.from('crm_outreach_sequences')
    .select('id').eq('org_id', org_id).eq('lead_id', leadId)
    .in('status', ['draft', 'active', 'paused']).limit(1);
  return !!(data && data.length);
}

async function loadStepsFor(sequenceIds: string[]): Promise<Map<string, OutreachStep[]>> {
  const out = new Map<string, OutreachStep[]>();
  if (!sequenceIds.length) return out;
  const { data } = await supabaseAdmin.from('crm_outreach_steps')
    .select('*').in('sequence_id', sequenceIds).order('position', { ascending: true }).limit(2000);
  for (const row of (data ?? []) as Array<OutreachStep & { sequence_id: string }>) {
    const arr = out.get(row.sequence_id) ?? [];
    arr.push(row);
    out.set(row.sequence_id, arr);
  }
  return out;
}

/** Drafts + persists a new sequence (status='draft', steps unscheduled).
 *  Throws AppError(404) on a missing lead, AppError(409, 'ALREADY_ACTIVE')
 *  when the lead already has a non-terminal sequence. Returns null (writes
 *  nothing) when the LLM call or parse fails — the rep just tries again. */
export async function draftSequence(org_id: string, leadId: string, userId: string | null, goal?: string | null): Promise<OutreachSequence | null> {
  const lead = await loadLead(org_id, leadId);
  if (!lead) throw new AppError(404, 'Lead not found', 'NOT_FOUND');
  if (await hasLiveSequence(org_id, leadId)) throw new AppError(409, 'This lead already has an outreach sequence in progress', 'ALREADY_ACTIVE');

  const facts = [
    `Name: ${lead.name}`,
    lead.company ? `Company: ${lead.company}` : null,
    [lead.city, lead.state].filter(Boolean).length ? `Location: ${[lead.city, lead.state].filter(Boolean).join(', ')}` : null,
    lead.requirement ? `Stated requirement: ${lead.requirement}` : null,
    lead.notes ? `Notes: ${lead.notes}` : null,
    goal ? `Rep's goal for this sequence: ${goal}` : null,
    lead.email ? 'This lead has an email on file (email steps are usable).' : 'This lead has NO email on file — prefer "task" steps.',
  ].filter(Boolean).join('\n');

  const raw = await complete({
    system: buildSystem(),
    model: process.env.CRM_OUTREACH_SEQUENCE_MODEL || 'claude-haiku-4-5',
    max_tokens: 1200,
    messages: [{ role: 'user', content: `${facts}\n\nDraft the sequence. JSON only.` }],
  }).catch((e: unknown) => {
    logger.warn(`[outreach-sequence] upstream failed: ${(e as Error)?.message || e}`);
    return '';
  });
  if (!raw) return null;
  const draft = parseDraft(raw);
  if (!draft) return null;

  const { data: seq, error: seqErr } = await supabaseAdmin.from('crm_outreach_sequences').insert({
    org_id, client_id: lead.client_id, lead_id: leadId, goal: goal?.trim() || null,
    status: 'draft', created_by: userId,
  }).select('*').single();
  if (seqErr) throw new Error(seqErr.message);

  const stepRows = draft.map((s, i) => ({
    sequence_id: seq.id, org_id, position: i, channel: s.channel,
    day_offset: s.day_offset, subject: s.subject, body: s.body, status: 'pending' as StepStatus,
  }));
  const { data: insertedSteps, error: stepErr } = await supabaseAdmin.from('crm_outreach_steps').insert(stepRows).select('*');
  if (stepErr) throw new Error(stepErr.message);

  return { ...(seq as OutreachSequence), steps: (insertedSteps ?? []) as OutreachStep[] };
}

/** All sequences for a lead (any status), newest first, steps included. */
export async function getSequencesForLead(org_id: string, leadId: string): Promise<OutreachSequence[]> {
  const { data, error } = await supabaseAdmin.from('crm_outreach_sequences')
    .select('*').eq('org_id', org_id).eq('lead_id', leadId).order('created_at', { ascending: false }).limit(50);
  if (error) throw new Error(error.message);
  const sequences = (data ?? []) as OutreachSequence[];
  const stepsBySeq = await loadStepsFor(sequences.map((s) => s.id));
  return sequences.map((s) => ({ ...s, steps: stepsBySeq.get(s.id) ?? [] }));
}

async function loadSequence(org_id: string, sequenceId: string): Promise<OutreachSequence | null> {
  const { data } = await supabaseAdmin.from('crm_outreach_sequences')
    .select('*').eq('org_id', org_id).eq('id', sequenceId).maybeSingle();
  if (!data) return null;
  const stepsBySeq = await loadStepsFor([sequenceId]);
  return { ...(data as OutreachSequence), steps: stepsBySeq.get(sequenceId) ?? [] };
}

/** Rep edits one step's AI-drafted copy before activating. Only while the
 *  sequence is still a draft — editing a scheduled/sent step mid-flight
 *  would desync scheduled_at and whatever already went out. */
export async function updateStep(org_id: string, stepId: string, patch: { subject?: string | null; body?: string; day_offset?: number }): Promise<OutreachStep> {
  const { data: step } = await supabaseAdmin.from('crm_outreach_steps').select('*').eq('org_id', org_id).eq('id', stepId).maybeSingle();
  if (!step) throw new AppError(404, 'Step not found', 'NOT_FOUND');
  const { data: seq } = await supabaseAdmin.from('crm_outreach_sequences').select('status').eq('org_id', org_id).eq('id', (step as OutreachStep).sequence_id).maybeSingle();
  if (!seq || (seq as { status: string }).status !== 'draft') throw new AppError(409, 'Only a draft sequence can be edited', 'NOT_DRAFT');

  const update: Record<string, unknown> = {};
  if (patch.subject !== undefined) update.subject = patch.subject?.trim() || null;
  if (patch.body !== undefined) update.body = patch.body.trim();
  if (patch.day_offset !== undefined) update.day_offset = Math.max(0, Math.min(MAX_DAY_OFFSET, Math.round(patch.day_offset)));
  const { data: updated, error } = await supabaseAdmin.from('crm_outreach_steps').update(update).eq('id', stepId).select('*').single();
  if (error) throw new Error(error.message);
  return updated as OutreachStep;
}

/** Schedules every step relative to now and flips the sequence active. */
export async function activateSequence(org_id: string, sequenceId: string): Promise<OutreachSequence> {
  const seq = await loadSequence(org_id, sequenceId);
  if (!seq) throw new AppError(404, 'Sequence not found', 'NOT_FOUND');
  if (seq.status !== 'draft') throw new AppError(409, 'Only a draft sequence can be activated', 'NOT_DRAFT');

  const activatedAt = new Date();
  for (const step of seq.steps) {
    const scheduledAt = new Date(activatedAt.getTime() + step.day_offset * 86_400_000).toISOString();
    await supabaseAdmin.from('crm_outreach_steps').update({ scheduled_at: scheduledAt }).eq('id', step.id);
  }
  await supabaseAdmin.from('crm_outreach_sequences').update({
    status: 'active', activated_at: activatedAt.toISOString(), updated_at: activatedAt.toISOString(),
  }).eq('id', sequenceId);

  return (await loadSequence(org_id, sequenceId))!;
}

async function setSequenceStatus(org_id: string, sequenceId: string, status: SequenceStatus, from: SequenceStatus[]): Promise<void> {
  const seq = await loadSequence(org_id, sequenceId);
  if (!seq) throw new AppError(404, 'Sequence not found', 'NOT_FOUND');
  if (!from.includes(seq.status)) throw new AppError(409, `Cannot move a ${seq.status} sequence to ${status}`, 'BAD_TRANSITION');
  await supabaseAdmin.from('crm_outreach_sequences').update({ status, updated_at: new Date().toISOString() }).eq('id', sequenceId);
}

/** Pausing leaves scheduled_at untouched — a step already due when resumed
 *  fires on the next sweep tick rather than being pushed out, same as a
 *  missed cron tick elsewhere in this codebase just catches up next run. */
export async function pauseSequence(org_id: string, sequenceId: string): Promise<void> {
  await setSequenceStatus(org_id, sequenceId, 'paused', ['active']);
}

export async function resumeSequence(org_id: string, sequenceId: string): Promise<void> {
  await setSequenceStatus(org_id, sequenceId, 'active', ['paused']);
}

/** Cancels the sequence and skips every step still pending. */
export async function cancelSequence(org_id: string, sequenceId: string): Promise<void> {
  const seq = await loadSequence(org_id, sequenceId);
  if (!seq) throw new AppError(404, 'Sequence not found', 'NOT_FOUND');
  if (seq.status === 'completed' || seq.status === 'cancelled') throw new AppError(409, `Sequence is already ${seq.status}`, 'BAD_TRANSITION');
  await supabaseAdmin.from('crm_outreach_steps').update({ status: 'skipped' }).eq('sequence_id', sequenceId).eq('status', 'pending');
  await supabaseAdmin.from('crm_outreach_sequences').update({ status: 'cancelled', updated_at: new Date().toISOString() }).eq('id', sequenceId);
}

async function executeStep(step: OutreachStep & { org_id: string }, lead: LeadRow): Promise<void> {
  if (step.channel === 'email') {
    if (!lead.email) {
      await supabaseAdmin.from('crm_outreach_steps').update({ status: 'failed', failure_reason: 'Lead has no email on file.' }).eq('id', step.id);
      return;
    }
    try {
      await sendEmail({
        org_id: step.org_id, to: lead.email, subject: step.subject || `Following up — ${lead.name}`,
        body_html: `<p>${step.body.replace(/\n/g, '</p><p>')}</p>`, body_text: step.body, lead_id: lead.id,
      });
      await supabaseAdmin.from('crm_outreach_steps').update({ status: 'sent', sent_at: new Date().toISOString() }).eq('id', step.id);
    } catch (e: unknown) {
      await supabaseAdmin.from('crm_outreach_steps').update({ status: 'failed', failure_reason: (e as Error)?.message || 'Send failed' }).eq('id', step.id);
    }
    return;
  }

  // 'task': a reminder for the rep to act on themselves — assign to the
  // lead owner, falling back to whoever drafted the sequence.
  const { data: seqRow } = await supabaseAdmin.from('crm_outreach_sequences').select('created_by').eq('id', step.sequence_id).maybeSingle();
  const assignee = lead.owner_id || (seqRow as { created_by?: string | null } | null)?.created_by || null;
  if (!assignee) {
    await supabaseAdmin.from('crm_outreach_steps').update({ status: 'failed', failure_reason: 'No one to assign the task to (lead has no owner).' }).eq('id', step.id);
    return;
  }
  const { error } = await supabaseAdmin.from('crm_activities').insert({
    org_id: step.org_id, client_id: lead.client_id, type: 'task', status: 'open', priority: 'normal',
    subject: 'Outreach sequence follow-up', body: step.body, lead_id: lead.id,
    owner_id: assignee, assigned_to: assignee, due_at: new Date().toISOString(),
    metadata: { source: 'outreach_sequence', sequence_id: step.sequence_id },
  });
  if (error) {
    await supabaseAdmin.from('crm_outreach_steps').update({ status: 'failed', failure_reason: error.message }).eq('id', step.id);
    return;
  }
  await supabaseAdmin.from('crm_outreach_steps').update({ status: 'sent', sent_at: new Date().toISOString() }).eq('id', step.id);
}

/** Sweep: executes every due step on an ACTIVE sequence. Bounded per tick
 *  (like the repo's other batch crons); `opts.orgId` scopes it to one org.
 *  A step on a paused/draft sequence is left pending — it's picked up once
 *  (if ever) the sequence goes active again. Completes a sequence once its
 *  last step is no longer pending. */
export async function runDueSteps(opts?: { limit?: number; orgId?: string }): Promise<{ executed: number; completedSequences: number }> {
  const limit = Math.min(500, Math.max(1, opts?.limit ?? 200));
  let q = supabaseAdmin.from('crm_outreach_steps').select('*')
    .eq('status', 'pending').not('scheduled_at', 'is', null).lte('scheduled_at', new Date().toISOString())
    .order('scheduled_at', { ascending: true }).limit(limit);
  if (opts?.orgId) q = q.eq('org_id', opts.orgId);
  const { data: dueSteps, error } = await q;
  if (error) throw new Error(error.message);
  const due = (dueSteps ?? []) as Array<OutreachStep & { sequence_id: string; org_id: string }>;
  if (!due.length) return { executed: 0, completedSequences: 0 };

  const sequenceIds = Array.from(new Set(due.map((s) => s.sequence_id)));
  const { data: sequences } = await supabaseAdmin.from('crm_outreach_sequences').select('id, status, org_id, lead_id').in('id', sequenceIds);
  const seqById = new Map(((sequences ?? []) as Array<{ id: string; status: string; org_id: string; lead_id: string }>).map((s) => [s.id, s]));

  const leadCache = new Map<string, LeadRow | null>();
  let executed = 0;
  const touchedSequences = new Set<string>();

  for (const step of due) {
    const seq = seqById.get(step.sequence_id);
    if (!seq || seq.status !== 'active') continue; // paused/draft/terminal — leave pending

    let lead = leadCache.get(seq.lead_id);
    if (lead === undefined) {
      lead = await loadLead(step.org_id, seq.lead_id).catch(() => null);
      leadCache.set(seq.lead_id, lead);
    }
    if (!lead) {
      await supabaseAdmin.from('crm_outreach_steps').update({ status: 'failed', failure_reason: 'Lead no longer exists.' }).eq('id', step.id);
      executed += 1;
      touchedSequences.add(step.sequence_id);
      continue;
    }

    try {
      await executeStep(step, lead);
    } catch (e: unknown) {
      logger.warn(`[outreach-sequence] step ${step.id} failed: ${(e as Error)?.message || e}`);
      try {
        await supabaseAdmin.from('crm_outreach_steps').update({ status: 'failed', failure_reason: (e as Error)?.message || 'Unknown error' }).eq('id', step.id);
      } catch {
        // best-effort — the step stays 'pending' and is retried next tick
      }
    }
    executed += 1;
    touchedSequences.add(step.sequence_id);
  }

  let completedSequences = 0;
  for (const seqId of touchedSequences) {
    const { count } = await supabaseAdmin.from('crm_outreach_steps').select('id', { count: 'exact', head: true }).eq('sequence_id', seqId).eq('status', 'pending');
    if ((count ?? 0) === 0) {
      await supabaseAdmin.from('crm_outreach_sequences').update({ status: 'completed', completed_at: new Date().toISOString() }).eq('id', seqId).eq('status', 'active');
      completedSequences += 1;
    }
  }

  return { executed, completedSequences };
}
