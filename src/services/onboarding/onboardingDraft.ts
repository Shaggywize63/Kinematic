/**
 * KINI's drafts during onboarding: a lead form from the client's description of their business, and a
 * field form for each activity their team does.
 *
 * The model is asked for JSON and nothing it returns is trusted: `sanitiseLeadDraft` / `sanitiseFormsDraft`
 * hold it to field and question types the product really has. And the AI is never a dependency — if the
 * key is missing, the call fails, the reply is not JSON, or what survives sanitising is too thin to be
 * useful, the per-industry template is returned instead and says so (`source: 'template'`), because a new
 * client staring at a spinner that will never finish is the worst possible first impression.
 */
import { complete } from '../crm/ai/aiClient';
import { logger } from '../../lib/logger';
import {
  ACTIVITY_CATALOGUE, DRAFT_FIELD_TYPES, DRAFT_QTYPES, INDUSTRIES, MAX_DRAFT_FIELDS, MAX_FORM_QUESTIONS,
  formsTemplate, leadTemplate, sanitiseFormsDraft, sanitiseLeadDraft,
  type FormsDraft, type LeadDraft,
} from './onboardingModel';

export interface BusinessBrief {
  company?: string | null;
  description?: string | null;
  industry?: string | null;
  sell_to?: string | null;
}

const clip = (v: unknown, max: number): string => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** The first balanced-looking JSON object in a reply; models like to wrap it in prose or a code fence. */
export function extractJson(text: string): unknown {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(text.slice(start, end + 1)); } catch { return null; }
}

function briefLines(b: BusinessBrief): string {
  const industry = INDUSTRIES.find((i) => i.id === b.industry)?.label;
  return [
    b.company ? `Company: ${clip(b.company, 80)}` : '',
    b.description ? `What they do, in their words: ${clip(b.description, 600)}` : '',
    industry ? `Industry: ${industry}` : '',
    b.sell_to ? `They sell to: ${b.sell_to === 'b2b' ? 'businesses' : b.sell_to === 'b2c' ? 'consumers' : 'both businesses and consumers'}` : '',
  ].filter(Boolean).join('\n');
}

const LEAD_SYSTEM = [
  'You design lead-capture forms for field sales teams in India. A sales rep fills this in on a phone, standing in a shop or on a site, so every field must earn its place.',
  `Return ONLY a JSON object: {"fields":[{"label":string,"field_type":string,"options":[string]}],"stages":[string]}.`,
  `- fields: 4 to ${MAX_DRAFT_FIELDS} fields SPECIFIC to this business. Do NOT include name, mobile, email, company, city, address, source, status or owner — those already exist.`,
  `- field_type must be one of: ${DRAFT_FIELD_TYPES.join(', ')}. Use "select" with 3-6 short options wherever the answer is one of a known set; reps tap far more reliably than they type.`,
  '- labels: plain words a rep would use, under 40 characters, no trailing punctuation.',
  '- stages: 4 to 6 sales pipeline stages in order, from first contact to won. Use the words this industry uses. The last stage is the win.',
  'No commentary, no markdown.',
].join('\n');

export async function draftLeadForm(brief: BusinessBrief): Promise<LeadDraft> {
  const fallback = leadTemplate(brief.industry);
  const context = briefLines(brief);
  if (!context) return fallback;
  try {
    const reply = await complete({ system: LEAD_SYSTEM, messages: [{ role: 'user', content: context }], max_tokens: 900 });
    const draft = sanitiseLeadDraft(extractJson(reply));
    // A draft with almost nothing in it is worse than the template: use it only when it is a real form.
    if (draft.fields.length < 3 || draft.stages.length < 3) {
      logger.info(`[onboarding] lead draft too thin (fields=${draft.fields.length} stages=${draft.stages.length}); using template`);
      return fallback;
    }
    return { fields: draft.fields, stages: draft.stages, source: 'ai' };
  } catch (e) {
    logger.warn(`[onboarding] lead draft failed, using template: ${(e as Error)?.message ?? e}`);
    return fallback;
  }
}

const formsSystem = (activities: string[]): string => [
  'You design the short forms a field executive fills in on a phone when they finish a task. Each form should take under a minute. Ask for what a manager will actually read later, and for proof (a photo, a signature) only where it matters.',
  `Return ONLY a JSON object: {"forms":[{"activity":string,"title":string,"description":string,"questions":[{"label":string,"qtype":string,"options":[string],"is_required":boolean}]}]}.`,
  `- Write exactly one form for each of these activity ids, and no others: ${activities.join(', ')}.`,
  `- 4 to ${MAX_FORM_QUESTIONS - 2} questions per form. qtype must be one of: ${DRAFT_QTYPES.join(', ')}.`,
  '- dropdown / radio / checkbox need 2-6 short options. Prefer a tap (yes_no, radio, rating) over typing.',
  '- title: 2-3 words. description: one plain sentence saying what the form is for.',
  '- Make the questions specific to this business, not generic.',
  'No commentary, no markdown.',
].join('\n');

export async function draftForms(brief: BusinessBrief, activities: readonly string[]): Promise<FormsDraft> {
  const wanted = ACTIVITY_CATALOGUE.filter((a) => activities.includes(a.id)).map((a) => a.id);
  const fallback = formsTemplate(wanted);
  if (!wanted.length) return fallback;
  const context = briefLines(brief);
  if (!context) return fallback;
  try {
    const legend = ACTIVITY_CATALOGUE.filter((a) => wanted.includes(a.id)).map((a) => `${a.id} = ${a.label} (${a.hint})`).join('\n');
    const reply = await complete({
      system: formsSystem(wanted),
      messages: [{ role: 'user', content: `${context}\n\nActivities:\n${legend}` }],
      max_tokens: 2200,
    });
    const drafted = sanitiseFormsDraft(extractJson(reply), wanted);
    const usable = drafted.filter((f) => f.questions.length >= 3);
    if (!usable.length) return fallback;
    // Keep the AI's forms where it produced a usable one, and fill any activity it skipped from the
    // template — the client chose that activity, so it gets a form either way.
    const byActivity = new Map(usable.map((f) => [f.activity, f]));
    const forms = wanted.map((id) => byActivity.get(id) ?? fallback.forms.find((f) => f.activity === id)).filter((f): f is NonNullable<typeof f> => !!f);
    return { forms, source: 'ai' };
  } catch (e) {
    logger.warn(`[onboarding] forms draft failed, using template: ${(e as Error)?.message ?? e}`);
    return fallback;
  }
}
