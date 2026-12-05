/**
 * Voice/text → activity fields. Takes a short spoken (or typed) note a rep dictated right after — or
 * instead of — a call/meeting/task — e.g. "called Ravi, he's interested, wants a quote by Friday" or
 * "need to follow up with Acme Steel tomorrow about the TMT order" — and returns the structured
 * activity fields so the apps / dashboard can open the activity composer pre-filled instead of the rep
 * typing each field by hand.
 *
 * Mirrors extractLead.service.ts exactly: a single-shot Anthropic /messages call with the shared
 * functional key, Haiku by default, and a degrade-to-heuristic parse so the feature never hard-errors —
 * a bad transcript (or no AI key at all) still yields a usable draft from simple keyword rules, just a
 * less precise one. This is NOT a KINI chat turn, so it deliberately does not touch gateAi / kiniQuota
 * (same reasoning as extract-lead / suggest-from-update).
 *
 * due_at resolution ("tomorrow", "Friday", "in two days") is relative to the CALLER's current moment,
 * passed in as `nowIso` so the caller's device clock (not the server's) decides what "today" means.
 */
import { AIService } from '../../ai.service';
import { logger } from '../../../lib/logger';

export type ExtractedActivityType = 'call' | 'meeting' | 'email' | 'note' | 'task' | 'sms' | 'whatsapp';
export type ExtractedActivityStatus = 'open' | 'completed';
export type ExtractedActivityPriority = 'low' | 'normal' | 'medium' | 'high' | 'urgent';

export interface ExtractedActivity {
  type: ExtractedActivityType;
  subject: string | null;
  body: string | null;
  due_at: string | null; // ISO 8601, UTC
  status: ExtractedActivityStatus;
  outcome: string | null; // only set when status === 'completed'
  priority: ExtractedActivityPriority | null;
  // 'ai' when the Anthropic call produced the draft, 'heuristic' when it degraded to the
  // keyword fallback (no key configured, upstream error, or unparsable reply). The caller
  // surfaces this so the UI can hint "double-check this one" on a heuristic draft.
  source: 'ai' | 'heuristic';
}

const TYPES: ExtractedActivityType[] = ['call', 'meeting', 'email', 'note', 'task', 'sms', 'whatsapp'];
const PRIORITIES: ExtractedActivityPriority[] = ['low', 'normal', 'medium', 'high', 'urgent'];

function str(v: unknown): string | null {
  const t = typeof v === 'string' ? v.trim() : '';
  return t || null;
}

function cap(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s;
}

/**
 * Deterministic fallback when the AI call is unavailable or fails: a few keyword rules so the
 * rep still gets a pre-filled draft rather than a blank form. Never returns due_at (relative-date
 * math is exactly what the AI step is for) — the rep can still pick a date by hand.
 */
export function heuristicClassify(text: string): ExtractedActivity {
  const t = text.trim();
  const lower = t.toLowerCase();
  let type: ExtractedActivityType = 'note';
  if (/\b(call|called|phone|rang|dial)/.test(lower)) type = 'call';
  else if (/\b(meet|meeting|visit|visited)/.test(lower)) type = 'meeting';
  else if (/\b(email|mailed)/.test(lower)) type = 'email';
  else if (/\b(whatsapp|wa message)/.test(lower)) type = 'whatsapp';
  else if (/\b(sms|text(ed)? him|text(ed)? her)/.test(lower)) type = 'sms';
  else if (/\b(need to|have to|must|follow[\s-]?up|task|reminder|don'?t forget)/.test(lower)) type = 'task';

  const past = /\b(called|spoke|met|visited|sent|emailed|done|completed|finished)\b/.test(lower);
  const future = /\b(need to|have to|will|plan to|tomorrow|next week|follow[\s-]?up|remind)\b/.test(lower);
  const status: ExtractedActivityStatus = past && !future ? 'completed' : 'open';

  const firstSentence = t.split(/(?<=[.!?])\s/)[0] || t;
  return {
    type,
    subject: cap(firstSentence, 80) || null,
    body: t || null,
    due_at: null,
    status,
    outcome: status === 'completed' ? cap(t, 200) : null,
    priority: /\burgent|asap|immediately\b/.test(lower) ? 'urgent' : null,
    source: 'heuristic',
  };
}

const EMPTY_HEURISTIC = (text: string): ExtractedActivity => heuristicClassify(text);

function buildSystem(nowIso: string): string {
  return [
    'You extract a structured CRM activity (a call / meeting / email / note / task / sms / whatsapp log) from',
    'a short spoken-or-typed note a field rep just dictated. Speech-to-text may contain small errors.',
    `The rep's current moment is ${nowIso} (use this, in the rep's own timezone implied by the text, to resolve`,
    'relative dates like "tomorrow", "Friday", "in two days", "next week" into an absolute date).',
    'Return ONLY a JSON object of this exact shape (use null only where explicitly allowed — never invent facts):',
    '{',
    '  "type": "call"|"meeting"|"email"|"note"|"task"|"sms"|"whatsapp",',
    '  "subject": string,',
    '  "body": string,',
    '  "due_at": string|null,',
    '  "status": "open"|"completed",',
    '  "outcome": string|null,',
    '  "priority": "low"|"normal"|"medium"|"high"|"urgent"|null',
    '}',
    'Rules:',
    '- type: pick the single best fit. "task" for a to-do/reminder with no specific channel; "note" when it\'s',
    '  just an observation with no action and no channel.',
    '- subject: a short (<= 80 char) human title, e.g. "Call Ravi — quote follow-up". Always non-empty.',
    '- body: the cleaned-up dictated detail (fix obvious STT errors, keep the rep\'s meaning) — the full note,',
    '  not just the subject repeated. Always non-empty.',
    '- status: "completed" ONLY when the rep is recapping something that already happened (past tense: "called",',
    '  "met", "spoke to", "sent"). "open" for anything still to be done, including a plan with no explicit date.',
    '- due_at: an ISO 8601 UTC timestamp ONLY when status is "open" AND a date/time is stated or clearly implied',
    `  (e.g. "tomorrow" relative to ${nowIso}). Pick a sensible time of day (e.g. 10:00 local) when only a day is`,
    '  given. null when status is "completed", or no date is implied.',
    '- outcome: a short (<= 200 char) plain-English result of the interaction, ONLY when status is "completed"',
    '  (e.g. "Interested, wants a quote by Friday" / "No answer, will retry"). null when status is "open".',
    '- priority: set ONLY when urgency is clearly stated or implied ("urgent", "ASAP", "ignore for now"); null',
    '  otherwise — do not guess a default.',
    'Output JSON only — no prose, no markdown fences.',
  ].join('\n');
}

export async function extractActivity(
  transcript: string,
  nowIso: string = new Date().toISOString(),
): Promise<ExtractedActivity> {
  const text = (transcript || '').trim();
  if (!text) return { ...EMPTY_HEURISTIC(''), subject: null, body: null, source: 'heuristic' };

  const system = buildSystem(nowIso);

  // Single-shot Haiku via the shared self-healing helper (404 → servable model).
  // Not a chat turn: no gateAi / recordQuery.
  const raw = await AIService.callKiniAI({
    system,
    model: process.env.CRM_ACTIVITY_EXTRACT_MODEL || process.env.CRM_LEAD_EXTRACT_MODEL || 'claude-haiku-4-5',
    max_tokens: 500,
    messages: [{ role: 'user', content: `Note:\n"""${text.slice(0, 4000)}"""\n\nExtract the activity fields. JSON only.` }],
  }).catch((e: unknown) => {
    logger.warn(`[extract-activity] upstream failed: ${(e as Error)?.message || e}`);
    return '';
  });

  if (!raw) return heuristicClassify(text);

  try {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) return heuristicClassify(text);
    const p = JSON.parse(raw.substring(start, end + 1));

    const type = TYPES.includes(p.type) ? (p.type as ExtractedActivityType) : heuristicClassify(text).type;
    const status: ExtractedActivityStatus = p.status === 'completed' ? 'completed' : 'open';
    const priorityRaw = str(p.priority)?.toLowerCase() ?? null;
    const priority = priorityRaw && (PRIORITIES as string[]).includes(priorityRaw) ? (priorityRaw as ExtractedActivityPriority) : null;
    const dueRaw = str(p.due_at);
    let due_at: string | null = null;
    if (status === 'open' && dueRaw) {
      const d = new Date(dueRaw);
      if (!Number.isNaN(d.getTime())) due_at = d.toISOString();
    }

    const subject = cap(str(p.subject) || heuristicClassify(text).subject || 'Untitled', 80);
    const body = str(p.body) || text;

    return {
      type,
      subject,
      body,
      due_at,
      status,
      outcome: status === 'completed' ? cap(str(p.outcome) || text, 200) : null,
      priority,
      source: 'ai',
    };
  } catch (e) {
    logger.warn(`[extract-activity] parse failed: ${(e as Error)?.message || e}`);
    return heuristicClassify(text);
  }
}
