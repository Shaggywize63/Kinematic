/**
 * The rep's own written account of the day, surfaced on the Daily Travel Report.
 *
 * The timeline the report draws (check-in, legs, visits, halts, check-out) is all
 * machine-observed: it says where the phone went, never why. Several tenants fill a
 * paper "daily travel remark" instead — the day's journey, the purpose, whether the
 * route was deviated from and why, the expense. KOF's is a Form Builder form, so the
 * answers are already in `form_submissions` / `form_responses`; this service finds
 * the day's remark submissions and hands them to the report as plain label/value
 * lines, so the manager reads the rep's own words beside the GPS trail.
 *
 * WHICH form counts as a travel remark is per client, never compiled in:
 *   clients.settings.travel_remark_form_ids: string[]   (or travel_remark_form_id: string)
 * With neither set, we fall back to matching the form's TITLE against
 * /travel.*remark|remark.*travel/i, so a tenant that simply names its form
 * "Daily Travel Remark" gets the feature without a settings write. The fallback is
 * title-only and case-insensitive; a client that wants something else sets the ids.
 *
 * Read-only and best-effort: every failure degrades to an empty list, because a
 * missing remark must never cost the manager the rest of the report.
 */
import { supabaseAdmin } from '../lib/supabase';
import { getClientSettings } from '../lib/clientFlags';
import { getISTSearchRange } from '../utils';
import { logger } from '../lib/logger';

/** One answer of a remark form, ready to print. */
export interface TravelRemarkAnswer {
  label: string;
  value: string;
}

/** One remark submission of one rep on one day. */
export interface TravelRemark {
  submission_id: string;
  form_id: string | null;
  form_title: string | null;
  ref_no: string | null;
  submitted_at: string | null;
  /** Every answered question, in form order, as label + printable value. */
  answers: TravelRemarkAnswer[];
}

const TITLE_FALLBACK = /(travel.*remark|remark.*travel)/i;

function asStringArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim());
  if (typeof v === 'string' && v.trim() !== '') return [v.trim()];
  return [];
}

/** The form ids this client treats as its travel remark, from `clients.settings`. Empty = use the title fallback. */
export async function travelRemarkFormIds(clientId: string | null | undefined): Promise<string[]> {
  const s = await getClientSettings(clientId);
  const ids = [...asStringArray(s.travel_remark_form_ids), ...asStringArray(s.travel_remark_form_id)];
  return [...new Set(ids)];
}

/** A stored answer rendered as one string: the text, else the number, else Yes/No. Blank when nothing was answered. */
export function remarkAnswerValue(r: { value_text?: unknown; value_number?: unknown; value_bool?: unknown }): string {
  if (typeof r.value_text === 'string' && r.value_text.trim() !== '') return r.value_text.trim();
  if (typeof r.value_number === 'number' && Number.isFinite(r.value_number)) return String(r.value_number);
  if (typeof r.value_bool === 'boolean') return r.value_bool ? 'Yes' : 'No';
  return '';
}

/**
 * The travel remarks one rep filed on one IST day.
 *
 * `clientId` is the rep's client (the settings holder). Photo/signature answers are
 * deliberately NOT signed here: the report prints text, and the full submission is
 * one tap away at `/forms/submissions/:id`.
 */
export async function getTravelRemarks(
  userId: string,
  istDate: string,
  clientId: string | null | undefined,
): Promise<TravelRemark[]> {
  try {
    const { start, end } = getISTSearchRange(istDate);
    const configured = await travelRemarkFormIds(clientId);

    let q = supabaseAdmin
      .from('form_submissions')
      .select('id, template_id, ref_no, submitted_at, builder_forms:template_id(title)')
      .eq('user_id', userId)
      .gte('submitted_at', start)
      .lte('submitted_at', end)
      .order('submitted_at', { ascending: true });
    if (configured.length) q = q.in('template_id', configured);

    const { data, error } = await q;
    if (error) { logger.warn(`[travel-remark] list failed user=${userId} date=${istDate}: ${error.message}`); return []; }

    type Row = { id: string; template_id: string | null; ref_no: string | null; submitted_at: string | null; builder_forms?: { title?: string | null } | null };
    let rows = (data || []) as Row[];
    // No configured ids: keep only the forms whose title reads as a travel remark.
    if (!configured.length) rows = rows.filter((r) => TITLE_FALLBACK.test(r.builder_forms?.title ?? ''));
    if (!rows.length) return [];

    const { data: answers, error: aErr } = await supabaseAdmin
      .from('form_responses')
      .select('submission_id, value_text, value_number, value_bool, builder_questions(label, q_order)')
      .in('submission_id', rows.map((r) => r.id));
    if (aErr) logger.warn(`[travel-remark] answers failed user=${userId} date=${istDate}: ${aErr.message}`);

    type AnswerRow = { submission_id: string; value_text?: unknown; value_number?: unknown; value_bool?: unknown; builder_questions?: { label?: string | null; q_order?: number | null } | null };
    const bySubmission = new Map<string, Array<{ order: number; answer: TravelRemarkAnswer }>>();
    for (const a of (answers || []) as AnswerRow[]) {
      const value = remarkAnswerValue(a);
      const label = a.builder_questions?.label?.trim();
      if (!value || !label) continue; // an unanswered question is not printed
      const list = bySubmission.get(a.submission_id) ?? [];
      list.push({ order: a.builder_questions?.q_order ?? Number.MAX_SAFE_INTEGER, answer: { label, value } });
      bySubmission.set(a.submission_id, list);
    }

    return rows.map((r) => ({
      submission_id: r.id,
      form_id: r.template_id ?? null,
      form_title: r.builder_forms?.title ?? null,
      ref_no: r.ref_no ?? null,
      submitted_at: r.submitted_at ?? null,
      answers: (bySubmission.get(r.id) ?? []).sort((x, y) => x.order - y.order).map((x) => x.answer),
    }));
  } catch (e) {
    logger.warn(`[travel-remark] skipped user=${userId} date=${istDate}: ${(e as Error)?.message || e}`);
    return [];
  }
}
