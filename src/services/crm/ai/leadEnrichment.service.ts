/**
 * Module 4 of 9 (AI lead-management rollout): lead enrichment. A one-shot
 * LLM inference over whatever is already on the lead (name, company,
 * phone/city/state, stated requirement/notes) that fills in a rough
 * industry / company-size / deal-value / urgency read plus a short
 * reasoning summary — so a rep opens a brand-new lead with more context
 * than the bare form gave them.
 *
 * Purely additive (new enrichment_* columns only) and never messages
 * anyone, so unlike Module 2 there is no org opt-in flag to check. Runs
 * once per lead: fire-and-forget right after create (see leads.service.ts
 * createLead → enrichLeadAsync), and re-runnable on demand from the lead
 * detail page ("Enrich now") via enrichLead/the lead-enrichment route.
 */
import { supabaseAdmin } from '../../../lib/supabase';
import { AppError } from '../../../utils';
import { logger } from '../../../lib/logger';
import { complete } from './aiClient';

const COMPANY_SIZES = ['micro', 'small', 'medium', 'large', 'enterprise'] as const;
const BANDS = ['low', 'medium', 'high'] as const;

export type CompanySize = typeof COMPANY_SIZES[number];
export type Band = typeof BANDS[number];

export interface LeadEnrichment {
  industry: string | null;
  company_size_band: CompanySize | null;
  value_band: Band | null;
  urgency: Band | null;
  summary: string;
  updated_at: string;
}

interface LeadRow {
  id: string;
  name: string;
  company: string | null;
  city: string | null;
  state: string | null;
  country: string | null;
  industry: string | null;
  requirement: string | null;
  notes: string | null;
}

async function loadLead(org_id: string, leadId: string): Promise<LeadRow | null> {
  const { data } = await supabaseAdmin.from('crm_leads')
    .select('id, first_name, last_name, company, city, state, country, industry, requirement, notes')
    .eq('org_id', org_id).eq('id', leadId).is('deleted_at', null).maybeSingle();
  if (!data) return null;
  const l = data as { id: string; first_name?: string | null; last_name?: string | null; company?: string | null; city?: string | null; state?: string | null; country?: string | null; industry?: string | null; requirement?: string | null; notes?: string | null };
  return {
    id: l.id,
    name: [l.first_name, l.last_name].filter(Boolean).join(' ').trim() || 'Unknown',
    company: l.company ?? null,
    city: l.city ?? null,
    state: l.state ?? null,
    country: l.country ?? null,
    industry: l.industry ?? null,
    requirement: l.requirement ?? null,
    notes: l.notes ?? null,
  };
}

function buildSystem(): string {
  return [
    "You enrich a CRM lead record using only the facts given below — you have no internet access, so infer conservatively and say in the summary when you're guessing from thin information.",
    'For a lead with too little to go on (e.g. just a name and phone), it is correct to return mostly null fields and say so in the summary rather than invent detail.',
    'Reply with JSON ONLY, no prose, no markdown fences, exactly this shape:',
    '{"industry":string|null,"company_size_band":"micro"|"small"|"medium"|"large"|"enterprise"|null,"value_band":"low"|"medium"|"high"|null,"urgency":"low"|"medium"|"high"|null,"summary":string}',
    '"industry": only if inferable and not already given; null otherwise (never guess wildly from a bare name).',
    '"company_size_band": the rough size of the organisation behind this lead, if this reads as a business inquiry; null for an individual/consumer lead or when unclear.',
    '"value_band": how large a deal their stated requirement sounds like relative to a typical lead for this kind of business; null if the requirement gives no sense of scale.',
    '"urgency": how time-sensitive their stated requirement/notes sound; null if nothing suggests either way.',
    '"summary": 1-2 short sentences giving the key reasoning or facts used — always include this, even when every other field is null.',
  ].join('\n');
}

function clampStr(v: unknown, max: number): string | null {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;
}

function clampEnum<T extends string>(v: unknown, allowed: readonly T[]): T | null {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : null;
}

function parseEnrichment(raw: string): Omit<LeadEnrichment, 'updated_at'> | null {
  try {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    const p = JSON.parse(raw.substring(start, end + 1)) as Record<string, unknown>;
    return {
      industry: clampStr(p.industry, 200),
      company_size_band: clampEnum(p.company_size_band, COMPANY_SIZES),
      value_band: clampEnum(p.value_band, BANDS),
      urgency: clampEnum(p.urgency, BANDS),
      summary: clampStr(p.summary, 500) || '',
    };
  } catch (e) {
    logger.warn(`[lead-enrichment] parse failed: ${(e as Error)?.message || e}`);
    return null;
  }
}

/** Runs the enrichment and persists it. Throws AppError(404) on a missing
 *  lead. Returns null (writes nothing) when the LLM call or parse fails —
 *  there is no live conversation depending on this, so skipping and letting
 *  a later "Enrich now" retry is safer than writing a guessed fallback. */
export async function enrichLead(org_id: string, leadId: string): Promise<LeadEnrichment | null> {
  const lead = await loadLead(org_id, leadId);
  if (!lead) throw new AppError(404, 'Lead not found', 'NOT_FOUND');

  const facts = [
    `Name: ${lead.name}`,
    lead.company ? `Company: ${lead.company}` : null,
    [lead.city, lead.state, lead.country].filter(Boolean).length
      ? `Location: ${[lead.city, lead.state, lead.country].filter(Boolean).join(', ')}` : null,
    lead.industry ? `Industry already on file: ${lead.industry}` : null,
    lead.requirement ? `Stated requirement: ${lead.requirement}` : null,
    lead.notes ? `Notes: ${lead.notes}` : null,
  ].filter(Boolean).join('\n');

  const raw = await complete({
    system: buildSystem(),
    model: process.env.CRM_LEAD_ENRICHMENT_MODEL || 'claude-haiku-4-5',
    max_tokens: 300,
    messages: [{ role: 'user', content: `${facts}\n\nEnrich this lead. JSON only.` }],
  }).catch((e: unknown) => {
    logger.warn(`[lead-enrichment] upstream failed: ${(e as Error)?.message || e}`);
    return '';
  });
  if (!raw) return null;

  const parsed = parseEnrichment(raw);
  if (!parsed) return null;

  const updated_at = new Date().toISOString();
  await supabaseAdmin.from('crm_leads').update({
    enrichment_industry: parsed.industry,
    enrichment_company_size: parsed.company_size_band,
    enrichment_value_band: parsed.value_band,
    enrichment_urgency: parsed.urgency,
    enrichment_summary: parsed.summary,
    enrichment_updated_at: updated_at,
  }).eq('id', leadId).eq('org_id', org_id);

  return { ...parsed, updated_at };
}

/** Fire-and-forget hook for lead create (see leads.service.ts). Never
 *  throws — a failed enrichment attempt must not surface anywhere near the
 *  create call, and there's always the manual "Enrich now" retry. */
export async function enrichLeadAsync(org_id: string, leadId: string): Promise<void> {
  try {
    await enrichLead(org_id, leadId);
  } catch (e) {
    logger.warn(`[lead-enrichment] async enrichment failed for lead ${leadId}: ${(e as Error)?.message || e}`);
  }
}
