/**
 * Module 9 of 9 (AI lead-management rollout): voice-of-customer trend
 * mining.
 *
 * Unlike Modules 1-6 (scored against ONE lead) and Module 7 (pure stats
 * over the pipeline), this mines the recent TEXT a sales org has on file --
 * lead requirement/notes, rep call/WhatsApp notes and outcomes -- for
 * recurring customer-voice THEMES: an objection, a feature request, a
 * complaint, praise, a common question. One LLM call per (org, client)
 * pair per sweep tick (not per snippet) reads a bounded, recent batch and
 * surfaces up to MAX_THEMES themes with a sentiment, an estimated mention
 * count, and up to MAX_QUOTES_PER_THEME quotes copied verbatim from the
 * batch -- a quote that doesn't check out against the batch is dropped,
 * not the whole theme, same anti-hallucination posture as Module 5's
 * duplicate-id guard, just scoped to one field instead of the whole match.
 *
 * Multi-tenant correctness matters here specifically because the LLM call
 * blends many records' text into one prompt: an org with several clients
 * runs one call PER (org, client) pair rather than one call across all of
 * them, so one client's customers never bleed into another's themes.
 *
 * This is a read-only insights feed, not an actionable alert like Modules
 * 6/7 -- there's nothing to acknowledge and no "resolved" state. A sweep
 * tick just inserts a fresh snapshot for its own period; trend is computed
 * once, at insert time, against the immediately-prior period's same-label
 * row for that (org, client) -- an exact label match, nothing fuzzier.
 */
import { supabaseAdmin } from '../../../lib/supabase';
import { logger } from '../../../lib/logger';
import { complete } from './aiClient';

export type VocSentiment = 'positive' | 'negative' | 'neutral';
export type VocTrend = 'up' | 'down' | 'flat' | 'new';

export interface VocTheme {
  id: string;
  org_id: string;
  client_id: string | null;
  period_start: string;
  period_end: string;
  label: string;
  description: string;
  sentiment: VocSentiment;
  mention_count: number;
  sample_quotes: string[];
  trend: VocTrend;
  created_at: string;
}

const WINDOW_DAYS_DEFAULT = 14;
const MIN_SNIPPETS = 15; // below this there's just not enough signal to mine
const MAX_SNIPPETS = 250; // cap per (org, client) pair so the prompt stays bounded
const SNIPPET_MAX_CHARS = 400;
const MAX_THEMES = 8;
const MAX_QUOTES_PER_THEME = 2;
const ACTIVITY_TYPES = ['call', 'whatsapp', 'note'];

interface OrgClientPair { org_id: string; client_id: string | null; }

function clamp(v: string): string {
  return v.trim().slice(0, SNIPPET_MAX_CHARS);
}

/** Every distinct (org, client) pair with any recent lead/activity text,
 *  project-wide -- used by the unscoped (cron) sweep. */
async function collectOrgClientPairs(cutoffIso: string): Promise<OrgClientPair[]> {
  const seen = new Set<string>();
  const pairs: OrgClientPair[] = [];
  const add = (org_id: string, client_id: string | null) => {
    const key = `${org_id}:${client_id ?? ''}`;
    if (!seen.has(key)) { seen.add(key); pairs.push({ org_id, client_id }); }
  };

  const { data: leadRows } = await supabaseAdmin.from('crm_leads').select('org_id, client_id')
    .gte('created_at', cutoffIso).is('deleted_at', null).limit(5000);
  for (const r of (leadRows ?? []) as Array<{ org_id: string; client_id: string | null }>) add(r.org_id, r.client_id ?? null);

  const { data: actRows } = await supabaseAdmin.from('crm_activities').select('org_id, client_id')
    .gte('activity_date', cutoffIso).in('type', ACTIVITY_TYPES).limit(5000);
  for (const r of (actRows ?? []) as Array<{ org_id: string; client_id: string | null }>) add(r.org_id, r.client_id ?? null);

  return pairs;
}

async function collectSnippets(orgId: string, clientId: string | null, windowDays: number): Promise<string[]> {
  const cutoff = new Date(Date.now() - windowDays * 86_400_000).toISOString();
  const snippets: string[] = [];

  let leadsQ = supabaseAdmin.from('crm_leads').select('requirement, notes')
    .eq('org_id', orgId).gte('created_at', cutoff).is('deleted_at', null)
    .order('created_at', { ascending: false }).limit(MAX_SNIPPETS);
  leadsQ = clientId ? leadsQ.eq('client_id', clientId) : leadsQ.is('client_id', null);
  const { data: leads } = await leadsQ;
  for (const l of (leads ?? []) as Array<{ requirement: string | null; notes: string | null }>) {
    if (l.requirement?.trim()) snippets.push(clamp(l.requirement));
    if (l.notes?.trim()) snippets.push(clamp(l.notes));
  }

  let actsQ = supabaseAdmin.from('crm_activities').select('body, outcome')
    .eq('org_id', orgId).gte('activity_date', cutoff).in('type', ACTIVITY_TYPES)
    .order('activity_date', { ascending: false }).limit(MAX_SNIPPETS);
  actsQ = clientId ? actsQ.eq('client_id', clientId) : actsQ.is('client_id', null);
  const { data: acts } = await actsQ;
  for (const a of (acts ?? []) as Array<{ body: string | null; outcome: string | null }>) {
    if (a.body?.trim()) snippets.push(clamp(a.body));
    if (a.outcome?.trim()) snippets.push(clamp(a.outcome));
  }

  return snippets.slice(0, MAX_SNIPPETS);
}

function buildSystem(): string {
  return [
    'You read a batch of short notes/messages from a sales CRM (lead requirement notes, rep call/WhatsApp notes, call outcomes) for ONE organization over a recent window, and surface recurring customer-voice THEMES -- things multiple different notes bring up (an objection, a feature request, a complaint, a common question, praise).',
    'Only surface a theme that genuinely recurs across MULTIPLE different notes in the batch -- skip anything that is really just a one-off.',
    'Reply with JSON ONLY, no prose, no markdown fences, exactly this shape:',
    '{"themes":[{"label":string,"description":string,"sentiment":"positive"|"negative"|"neutral","mention_count":<integer>,"quotes":[string,...]}]}',
    `- Up to ${MAX_THEMES} themes, ordered by mention_count descending.`,
    '- "label": 2-5 words, e.g. "Price objections", "Delivery delay complaints", "Praise for support team".',
    '- "description": one factual sentence on what customers are saying.',
    "- \"mention_count\": your best count of how many of the notes given touch this theme.",
    `- "quotes": up to ${MAX_QUOTES_PER_THEME} short phrases copied VERBATIM from the notes given (do not paraphrase or invent a quote) that best illustrate the theme.`,
  ].join('\n');
}

interface ParsedTheme { label: string; description: string; sentiment: VocSentiment; mention_count: number; quotes: string[]; }

function clampStr(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function parseThemes(raw: string, snippets: string[]): ParsedTheme[] {
  try {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) return [];
    const p = JSON.parse(raw.substring(start, end + 1)) as { themes?: unknown };
    if (!Array.isArray(p.themes)) return [];

    const lowerSnippets = snippets.map((s) => s.toLowerCase());
    const out: ParsedTheme[] = [];
    for (const entry of p.themes) {
      const t = entry as Record<string, unknown>;
      const label = clampStr(t.label, 80);
      const description = clampStr(t.description, 300);
      if (!label || !description) continue;
      const sentiment: VocSentiment = t.sentiment === 'positive' || t.sentiment === 'negative' || t.sentiment === 'neutral' ? t.sentiment : 'neutral';
      const countNum = Number(t.mention_count);
      const mention_count = Number.isFinite(countNum) ? Math.max(1, Math.min(snippets.length, Math.round(countNum))) : 1;

      const rawQuotes = Array.isArray(t.quotes) ? t.quotes : [];
      const quotes: string[] = [];
      for (const q of rawQuotes) {
        const qs = clampStr(q, 200);
        if (!qs) continue;
        // Anti-hallucination guard: a quote only counts if it's actually
        // present (case-insensitively) in one of the snippets handed to the
        // model. The theme/description stands as a summary either way, so a
        // quote that doesn't check out is dropped on its own, not the
        // whole theme.
        if (lowerSnippets.some((s) => s.includes(qs.toLowerCase()))) quotes.push(qs);
        if (quotes.length >= MAX_QUOTES_PER_THEME) break;
      }

      out.push({ label, description, sentiment, mention_count, quotes });
      if (out.length >= MAX_THEMES) break;
    }
    return out;
  } catch (e) {
    logger.warn(`[voc] parse failed: ${(e as Error)?.message || e}`);
    return [];
  }
}

/** Runs the sweep. With no `opts.orgId`, sweeps every (org, client) pair
 *  in this project DB with recent text -- used by the cron/in-process
 *  tick. With `opts.orgId` (and optionally `opts.clientId`), scopes to
 *  exactly that one pair -- used by the dashboard's "check now". Skips a
 *  pair outright below MIN_SNIPPETS, and skips (without writing) on an
 *  LLM/parse failure for that pair -- a later tick just tries again. */
export async function runVoiceOfCustomerSweep(opts?: { orgId?: string; clientId?: string | null; windowDays?: number }): Promise<{ pairsChecked: number; pairsWithThemes: number; themesInserted: number }> {
  const windowDays = opts?.windowDays ?? WINDOW_DAYS_DEFAULT;
  const cutoffIso = new Date(Date.now() - windowDays * 86_400_000).toISOString();
  const pairs: OrgClientPair[] = opts?.orgId
    ? [{ org_id: opts.orgId, client_id: opts.clientId ?? null }]
    : await collectOrgClientPairs(cutoffIso);

  const periodEnd = new Date();
  const periodStart = new Date(periodEnd.getTime() - windowDays * 86_400_000);

  let pairsWithThemes = 0;
  let themesInserted = 0;

  for (const pair of pairs) {
    const snippets = await collectSnippets(pair.org_id, pair.client_id, windowDays);
    if (snippets.length < MIN_SNIPPETS) continue;

    const raw = await complete({
      system: buildSystem(),
      model: process.env.CRM_VOC_MODEL || 'claude-haiku-4-5',
      max_tokens: 1600,
      messages: [{ role: 'user', content: snippets.map((s, i) => `${i + 1}. ${s}`).join('\n') }],
    }).catch((e: unknown) => {
      logger.warn(`[voc] upstream failed for org ${pair.org_id}: ${(e as Error)?.message || e}`);
      return '';
    });
    if (!raw) continue;

    const themes = parseThemes(raw, snippets);
    if (!themes.length) continue;

    let prevQ = supabaseAdmin.from('crm_voc_themes').select('label, mention_count')
      .eq('org_id', pair.org_id).lt('period_end', periodStart.toISOString())
      .order('period_end', { ascending: false }).limit(50);
    prevQ = pair.client_id ? prevQ.eq('client_id', pair.client_id) : prevQ.is('client_id', null);
    const { data: prevRows } = await prevQ;
    const prevByLabel = new Map<string, number>();
    for (const r of (prevRows ?? []) as Array<{ label: string; mention_count: number }>) {
      if (!prevByLabel.has(r.label)) prevByLabel.set(r.label, r.mention_count); // first hit = most recent prior row for that label
    }

    const rows = themes.map((t) => {
      const prevCount = prevByLabel.get(t.label);
      const trend: VocTrend = prevCount === undefined ? 'new' : t.mention_count > prevCount ? 'up' : t.mention_count < prevCount ? 'down' : 'flat';
      return {
        org_id: pair.org_id, client_id: pair.client_id,
        period_start: periodStart.toISOString(), period_end: periodEnd.toISOString(),
        label: t.label, description: t.description, sentiment: t.sentiment,
        mention_count: t.mention_count, sample_quotes: t.quotes, trend,
      };
    });

    const { error } = await supabaseAdmin.from('crm_voc_themes').insert(rows);
    if (error) {
      logger.warn(`[voc] insert failed for org ${pair.org_id}: ${error.message}`);
      continue;
    }
    pairsWithThemes += 1;
    themesInserted += rows.length;
  }

  return { pairsChecked: pairs.length, pairsWithThemes, themesInserted };
}

/** The latest completed sweep's themes for this org (and, when `clientId`
 *  is given, that client's own + shared/org-wide rows), highest
 *  mention_count first. Empty when no sweep has produced themes yet. */
export async function listVoiceOfCustomerThemes(orgId: string, clientId?: string | null): Promise<VocTheme[]> {
  let latestQ = supabaseAdmin.from('crm_voc_themes').select('period_end')
    .eq('org_id', orgId).order('period_end', { ascending: false }).limit(1);
  if (clientId) latestQ = latestQ.or(`client_id.is.null,client_id.eq.${clientId}`);
  const { data: latestRow } = await latestQ.maybeSingle();
  if (!latestRow) return [];

  let q = supabaseAdmin.from('crm_voc_themes').select('*')
    .eq('org_id', orgId).eq('period_end', (latestRow as { period_end: string }).period_end)
    .order('mention_count', { ascending: false });
  if (clientId) q = q.or(`client_id.is.null,client_id.eq.${clientId}`);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return (data ?? []) as VocTheme[];
}
