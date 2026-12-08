/**
 * Module 5 of 9 (AI lead-management rollout): semantic duplicate detection.
 *
 * dedup.service.ts already blocks EXACT email/phone matches at create time
 * (ux_crm_leads_org_email_open / ux_crm_leads_org_phone_hash_open). This
 * module catches what that misses: two leads that are plausibly the same
 * real-world person/enquiry despite not sharing an exact email or phone —
 * a typo'd number, a different channel, "Mohd Ahmed / ABC Traders" vs
 * "Ahmed, A.B.C. Trading Co". It never auto-merges; it only flags a likely
 * match for a rep to review (the actual merge stays a human decision, same
 * as accountMerge.service.ts).
 *
 * Candidate selection is a cheap ILIKE fan-out (same company fragment /
 * first-name fragment / phone tail) rather than a vector search — there is
 * no embeddings infra in this repo — bounded to MAX_CANDIDATES rows, and
 * the actual "is this really the same lead" judgment is left to one LLM
 * call over that short list (the "semantic" part: it reads past spelling
 * variants and rewording that a literal match never would).
 */
import { supabaseAdmin } from '../../../lib/supabase';
import { AppError } from '../../../utils';
import { logger } from '../../../lib/logger';
import { complete } from './aiClient';

const MAX_CANDIDATES = 20;
const PERSISTABLE_CONFIDENCE = new Set(['medium', 'high']);

export type DuplicateConfidence = 'low' | 'medium' | 'high';

export interface DuplicateFlag {
  duplicate_of_lead_id: string | null;
  confidence: DuplicateConfidence | null;
  reason: string | null;
  checked_at: string;
}

interface LeadRow {
  id: string;
  first_name: string | null;
  last_name: string | null;
  company: string | null;
  phone: string | null;
  email: string | null;
  requirement: string | null;
  client_id: string | null;
}

interface Candidate {
  id: string; first_name: string | null; last_name: string | null;
  company: string | null; phone: string | null; email: string | null; requirement: string | null;
}

async function loadLead(org_id: string, leadId: string): Promise<LeadRow | null> {
  const { data } = await supabaseAdmin.from('crm_leads')
    .select('id, first_name, last_name, company, phone, email, requirement, client_id')
    .eq('org_id', org_id).eq('id', leadId).is('deleted_at', null).maybeSingle();
  return (data as LeadRow | null) ?? null;
}

function escapeIlike(s: string): string {
  return s.replace(/[%_]/g, '');
}

/** Cheap fan-out candidate pool: leads sharing a company fragment, a
 *  first-name fragment, or the same last-6-digits of phone. A lead with
 *  none of those (no company, no name, no phone) has nothing to fuzzy-match
 *  on, so it returns no candidates rather than scanning the whole table. */
async function loadCandidates(org_id: string, client_id: string | null, excludeId: string, lead: LeadRow): Promise<Candidate[]> {
  const filters: string[] = [];
  const company = (lead.company || '').trim();
  const firstName = (lead.first_name || '').trim();
  const phoneTail = (lead.phone || '').replace(/[^0-9]/g, '').slice(-6);
  if (company.length >= 2) filters.push(`company.ilike.%${escapeIlike(company)}%`);
  if (firstName.length >= 2) filters.push(`first_name.ilike.%${escapeIlike(firstName)}%`);
  if (phoneTail.length === 6) filters.push(`phone.ilike.%${phoneTail}%`);
  if (!filters.length) return [];

  let q = supabaseAdmin.from('crm_leads')
    .select('id, first_name, last_name, company, phone, email, requirement')
    .eq('org_id', org_id)
    .neq('id', excludeId)
    .is('deleted_at', null)
    .or(filters.join(','))
    .order('created_at', { ascending: false })
    .limit(MAX_CANDIDATES);
  if (client_id) q = q.eq('client_id', client_id);
  const { data } = await q;
  return (data as Candidate[] | null) ?? [];
}

function describeLead(l: { first_name?: string | null; last_name?: string | null; company?: string | null; phone?: string | null; email?: string | null; requirement?: string | null }): string {
  const name = [l.first_name, l.last_name].filter(Boolean).join(' ').trim() || '(no name)';
  return [name, l.company, l.phone, l.email, l.requirement].filter(Boolean).join(' | ');
}

function buildSystem(): string {
  return [
    'You are checking one NEW CRM lead against a short list of EXISTING leads from the same company, looking for a near-duplicate — two records for the same real person/enquiry that slipped past an exact email/phone match (different spelling, a typo in the number, submitted through a different channel).',
    'Only flag a match you are genuinely confident about; most of the time the right answer is no match at all, and it is much worse to merge two different people than to miss a real duplicate.',
    'Reply with JSON ONLY, no prose, no markdown fences, exactly this shape:',
    '{"duplicate_of":"<id from the list>"|null,"confidence":"low"|"medium"|"high","reason":string}',
    '"duplicate_of": the id of the one existing lead you believe is the same person/enquiry as the new one, or null if none is.',
    '"confidence": how sure you are. Use "low" for a plausible-but-uncertain match — it will not be acted on, but still state it in the reason.',
    '"reason": one short sentence saying what matched (or why nothing did).',
  ].join('\n');
}

function clampStr(v: unknown, max: number): string | null {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;
}

function parseResult(raw: string, validIds: Set<string>): { duplicate_of: string | null; confidence: DuplicateConfidence; reason: string | null } | null {
  try {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    const p = JSON.parse(raw.substring(start, end + 1)) as Record<string, unknown>;
    const confidence: DuplicateConfidence = p.confidence === 'high' || p.confidence === 'medium' ? p.confidence : 'low';
    const dupId = typeof p.duplicate_of === 'string' && validIds.has(p.duplicate_of) ? p.duplicate_of : null;
    return { duplicate_of: dupId, confidence: dupId ? confidence : 'low', reason: clampStr(p.reason, 300) };
  } catch (e) {
    logger.warn(`[lead-duplicate] parse failed: ${(e as Error)?.message || e}`);
    return null;
  }
}

/** Runs the check and persists the result. Throws AppError(404) on a
 *  missing lead. Returns null (writes nothing) only when the LLM call or
 *  parse fails — a zero-candidate or no-match outcome is still a completed
 *  check and IS persisted (duplicate_checked_at advances, duplicate_of_lead_id
 *  stays/returns to null), so the dashboard can tell "checked, clean" apart
 *  from "never checked". */
export async function checkForDuplicates(org_id: string, leadId: string): Promise<DuplicateFlag | null> {
  const lead = await loadLead(org_id, leadId);
  if (!lead) throw new AppError(404, 'Lead not found', 'NOT_FOUND');

  const candidates = await loadCandidates(org_id, lead.client_id, leadId, lead);
  const checked_at = new Date().toISOString();

  if (!candidates.length) {
    await supabaseAdmin.from('crm_leads').update({
      duplicate_of_lead_id: null, duplicate_confidence: null, duplicate_reason: null,
      duplicate_checked_at: checked_at, duplicate_dismissed: false,
    }).eq('id', leadId).eq('org_id', org_id);
    return { duplicate_of_lead_id: null, confidence: null, reason: null, checked_at };
  }

  const list = candidates.map((c, i) => `${i + 1}. id=${c.id} — ${describeLead(c)}`).join('\n');
  const raw = await complete({
    system: buildSystem(),
    model: process.env.CRM_LEAD_DUPLICATE_MODEL || 'claude-haiku-4-5',
    max_tokens: 250,
    messages: [{ role: 'user', content: `NEW lead: ${describeLead(lead)}\n\nEXISTING leads:\n${list}\n\nIs the new lead a duplicate of any existing one? JSON only.` }],
  }).catch((e: unknown) => {
    logger.warn(`[lead-duplicate] upstream failed: ${(e as Error)?.message || e}`);
    return '';
  });
  if (!raw) return null;

  const validIds = new Set(candidates.map((c) => c.id));
  const parsed = parseResult(raw, validIds);
  if (!parsed) return null;

  const persistedMatch = parsed.duplicate_of && PERSISTABLE_CONFIDENCE.has(parsed.confidence);
  await supabaseAdmin.from('crm_leads').update({
    duplicate_of_lead_id: persistedMatch ? parsed.duplicate_of : null,
    duplicate_confidence: persistedMatch ? parsed.confidence : null,
    duplicate_reason: parsed.reason,
    duplicate_checked_at: checked_at,
    duplicate_dismissed: false,
  }).eq('id', leadId).eq('org_id', org_id);

  return {
    duplicate_of_lead_id: persistedMatch ? parsed.duplicate_of! : null,
    confidence: persistedMatch ? parsed.confidence : null,
    reason: parsed.reason,
    checked_at,
  };
}

/** Fire-and-forget hook for lead create (see leads.service.ts). Never throws. */
export async function checkForDuplicatesAsync(org_id: string, leadId: string): Promise<void> {
  try {
    await checkForDuplicates(org_id, leadId);
  } catch (e) {
    logger.warn(`[lead-duplicate] async check failed for lead ${leadId}: ${(e as Error)?.message || e}`);
  }
}

/** Rep says "not a duplicate" — clears the flag from view without touching
 *  the data it pointed at. A later re-check can re-flag it if it runs again. */
export async function dismissDuplicateFlag(org_id: string, leadId: string): Promise<void> {
  await supabaseAdmin.from('crm_leads').update({ duplicate_dismissed: true }).eq('id', leadId).eq('org_id', org_id);
}
