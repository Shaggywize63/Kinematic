/**
 * WhatsApp quick update → CRM activity (reuses Client Management → WhatsApp alerts → "voice_leads" opt-in,
 * same as whatsappVoiceLead.service.ts — a client that lets its reps add leads by WhatsApp also lets them
 * log activity on existing leads the same way).
 *
 * A rep sends "update <lead name or phone>, <what happened>" (or "log …") as text, or a voice note starting
 * the same way, to the client's WhatsApp number. The CRM:
 *   1. recognises the sender as an active user of the org (users.mobile) — same lookup as the lead flow,
 *   2. transcribes a voice note (Sarvam) or takes the text as-is,
 *   3. splits off the lead reference (before the first comma/dash) from the rest of the note,
 *   4. resolves that reference to one of the rep's own leads by phone (exact) or name (fuzzy, ilike),
 *   5. extracts the activity fields from the remaining text (extractActivity, the same extractor the apps'
 *      voice/text Smart Fill uses) and logs it as a completed (or planned, if a due date was given) activity,
 *   6. replies on WhatsApp with what it saved.
 *
 * Deliberately narrow: this does NOT create leads, and a reference that matches zero or several of the rep's
 * own leads gets a clarifying reply instead of guessing — logging the wrong lead's activity is worse than not
 * logging at all. Runs detached from the webhook, same as the lead flow; never throws.
 */
import { supabaseAdmin } from '../../lib/supabase';
import { logger } from '../../lib/logger';
import { sendWhatsapp } from './whatsapp.service';
import { transcribe, sarvamConfigured } from '../integrations/sarvam';
import { extractActivity } from './ai/extractActivity.service';
import { findRepByPhone, downloadWhatsappMedia, voiceLeadsEnabled, type InboundMessage, type Rep } from './whatsappVoiceLead.service';
import { checkQuota, recordQuery } from './ai/kiniQuota.service';

const MAX_AUDIO_BYTES = 16 * 1024 * 1024;
const DEDUP_MS = 10 * 60_000;
/** "update …", "log …", optionally followed by ":"/"-"/"–" */
const UPDATE_TEXT = /^\s*(update|log)\b\s*[:\-–]?\s*/i;
/** Splits "<lead reference>, <note>" or "<lead reference> - <note>" — the first comma/dash/colon only. */
const REF_SPLIT = /^(.{2,60}?)\s*(?:[,\-–:]\s*)(.+)$/s;

export function updateMessageKind(m: InboundMessage): 'audio' | 'text' | null {
  if ((m.type === 'audio' || m.type === 'voice') && m.audio?.id) return 'audio';
  if (m.type === 'text' && UPDATE_TEXT.test(m.text?.body ?? '') && (m.text?.body ?? '').replace(UPDATE_TEXT, '').trim().length >= 3) return 'text';
  return null;
}

export type QuickUpdateOutcome =
  | 'ignored' | 'disabled' | 'not_rep' | 'duplicate' | 'quota' | 'no_audio' | 'no_transcript'
  | 'no_reference' | 'lead_not_found' | 'lead_ambiguous' | 'logged' | 'failed';

interface LeadMatch { id: string; name: string }

const digits = (s: unknown) => String(s ?? '').replace(/\D/g, '');

/** Resolve a rep's own lead by an exact phone match (any digit run of 10+ in the reference), else a fuzzy name match. */
async function resolveLead(orgId: string, rep: Rep, reference: string): Promise<{ matches: LeadMatch[] }> {
  const phoneDigits = digits(reference);
  const phoneCandidate = phoneDigits.length >= 10 ? phoneDigits.slice(-10) : null;

  if (phoneCandidate) {
    const { data } = await supabaseAdmin.from('crm_leads')
      .select('id, first_name, last_name, company')
      .eq('org_id', orgId).eq('owner_id', rep.id).is('deleted_at', null)
      .or(`phone.ilike.%${phoneCandidate},phone.ilike.%${phoneCandidate.slice(-10)}`)
      .limit(5);
    const rows = (data ?? []) as Array<{ id: string; first_name?: string | null; last_name?: string | null; company?: string | null }>;
    if (rows.length) return { matches: rows.map((r) => ({ id: r.id, name: [r.first_name, r.last_name].filter(Boolean).join(' ') || r.company || 'Unnamed lead' })) };
  }

  const name = reference.trim().replace(/[^\w\s.&-]/g, '').trim();
  if (name.length < 2) return { matches: [] };
  const { data } = await supabaseAdmin.from('crm_leads')
    .select('id, first_name, last_name, company')
    .eq('org_id', orgId).eq('owner_id', rep.id).is('deleted_at', null)
    .or(`first_name.ilike.%${name}%,last_name.ilike.%${name}%,company.ilike.%${name}%`)
    .limit(5);
  const rows = (data ?? []) as Array<{ id: string; first_name?: string | null; last_name?: string | null; company?: string | null }>;
  return { matches: rows.map((r) => ({ id: r.id, name: [r.first_name, r.last_name].filter(Boolean).join(' ') || r.company || 'Unnamed lead' })) };
}

const seen = new Map<string, number>();
/** Test seam. */
export const _resetQuickUpdateState = (): void => seen.clear();

/**
 * Turn a rep's "update <lead>, <note>" text or voice note into a logged activity. Never throws; every exit
 * past the sender being a known rep gets a short WhatsApp reply. Runs in the CURRENT project.
 */
export async function handleRepUpdateMessage(orgId: string, m: InboundMessage): Promise<QuickUpdateOutcome> {
  const kind = updateMessageKind(m);
  if (!kind) return 'ignored';
  const reply = (body_text: string, lead_id?: string | null, user_id?: string) =>
    sendWhatsapp({ org_id: orgId, to: m.from, body_text, lead_id: lead_id ?? null, user_id }).catch(() => undefined);
  try {
    if (!(await voiceLeadsEnabled(orgId))) return 'disabled';
    const rep = await findRepByPhone(orgId, m.from);
    if (!rep) return 'not_rep';

    const key = `${orgId}|upd|${m.id ?? `${m.from}|${m.text?.body ?? m.audio?.id}`}`;
    const now = Date.now();
    for (const [k, at] of seen) if (now - at > DEDUP_MS) seen.delete(k);
    if (seen.has(key)) return 'duplicate';
    seen.set(key, now);

    const quota = await checkQuota({ id: rep.id, org_id: rep.org_id, client_id: rep.client_id, role: rep.role });
    if (!quota.allowed) {
      await reply("Your team's KINI limit for this month is used up, so I couldn't log this. Please add it in the Kinematic app.");
      return 'quota';
    }

    let transcript: string;
    if (kind === 'text') {
      transcript = (m.text?.body ?? '').replace(UPDATE_TEXT, '').trim();
    } else {
      if (!sarvamConfigured()) {
        await reply('Voice notes aren\'t set up for your account yet. Send the update as text starting with "update", e.g. update Ravi Sharma, called — interested, follow up Friday.');
        return 'no_audio';
      }
      const media = await downloadWhatsappMedia(orgId, m.audio!.id!).catch((e) => { logger.warn(`[quick-update] download failed org=${orgId}: ${e?.message || e}`); return null; });
      if (!media) {
        await reply("I couldn't open that voice note. Please send it again, or type the update starting with \"update\".");
        return 'no_audio';
      }
      await reply('🎙️ Got your voice note. Logging this, one moment.');
      const t = await transcribe({ audio: media.audio, filename: 'voice-note.ogg', languageCode: 'unknown', diarize: false });
      transcript = (t.transcript || '').trim();
      // A voice note has no explicit "update" prefix to strip.
    }
    if (!transcript) {
      await reply("I couldn't hear anything in that voice note. Please record it again a little closer to the phone.");
      return 'no_transcript';
    }

    const split = REF_SPLIT.exec(transcript);
    if (!split) {
      await reply('Please name the lead first, then what happened — e.g. "update Ravi Sharma, called, interested, follow up Friday".');
      return 'no_reference';
    }
    const [, reference, note] = split;

    const { matches } = await resolveLead(orgId, rep, reference);
    if (!matches.length) {
      await reply(`I couldn't find a lead of yours matching "${reference.trim()}". Check the name/number and try again.`);
      return 'lead_not_found';
    }
    if (matches.length > 1) {
      const names = matches.slice(0, 5).map((x) => `• ${x.name}`).join('\n');
      await reply(`I found more than one lead matching "${reference.trim()}":\n${names}\nInclude the phone number to pick one, e.g. "update 98765 43210, ${note.trim()}".`);
      return 'lead_ambiguous';
    }
    const lead = matches[0];

    const x = await extractActivity(note.trim());
    await recordQuery({ id: rep.id, org_id: rep.org_id, client_id: rep.client_id, role: rep.role }).catch(() => undefined);

    const { error } = await supabaseAdmin.from('crm_activities').insert({
      org_id: orgId,
      client_id: rep.client_id ?? null,
      type: x.type,
      subject: x.subject || `${x.type.charAt(0).toUpperCase()}${x.type.slice(1)} (WhatsApp update)`,
      body: x.body || note.trim(),
      outcome: x.outcome,
      status: x.status,
      due_at: x.status === 'open' ? x.due_at : null,
      completed_at: x.status === 'completed' ? new Date().toISOString() : null,
      lead_id: lead.id,
      owner_id: rep.id,
      assigned_to: rep.id,
      metadata: { source: 'whatsapp_quick_update', extraction_source: x.source },
    });
    if (error) throw new Error(error.message);

    await reply(`✅ Logged on *${lead.name}*: ${x.subject || note.trim().slice(0, 120)}${x.status === 'open' && x.due_at ? `\nFollow-up: ${new Date(x.due_at).toLocaleDateString('en-IN')}` : ''}`, lead.id, rep.id);
    return 'logged';
  } catch (e: any) {
    logger.error(`[quick-update] org=${orgId} failed: ${e?.message || e}`);
    await reply("Sorry, I couldn't log that. Please try again, or add it in the Kinematic app.");
    return 'failed';
  }
}
