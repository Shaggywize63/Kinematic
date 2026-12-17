/**
 * Stamps a lead's `last_contacted_at` (every time) and `first_response_at`
 * (once) when an OUTBOUND-contact activity against it completes. Both columns
 * already existed on crm_leads before this — nothing wrote them. Mirrors
 * activityTriggers.ts's own before/after "did completed_at just get set"
 * check, called from the same sites, but kept separate: that module is
 * explicitly scoped to the tenant automation engine, this isn't an automation.
 *
 * `last_contacted_at` already powers the `not_contacted_days` lead filter
 * (leads.service.ts) — this is the missing write side of an existing read.
 */
import { supabaseAdmin } from '../../lib/supabase';
import { logger } from '../../lib/logger';

type Row = Record<string, unknown>;

// Types that represent an actual outbound touch, not an internal note or an
// unscheduled placeholder task — a lead isn't "contacted" by someone jotting
// a note or creating a reminder task against it.
const OUTBOUND_TYPES = new Set(['call', 'meeting', 'email', 'sms', 'whatsapp', 'site_visit']);

const isSet = (v: unknown): boolean => v !== null && v !== undefined && v !== '';

/** Did this write just complete the activity (insert-already-done, or open -> completed)? */
function justCompleted(before: Row | null | undefined, after: Row): boolean {
  return !isSet(before?.completed_at) && isSet(after.completed_at);
}

export async function stampLeadContactTimestamps(
  org_id: string,
  before: Row | null | undefined,
  after: Row,
): Promise<void> {
  const leadId = after.lead_id as string | null | undefined;
  if (!leadId) return;
  if (!OUTBOUND_TYPES.has(String(after.type ?? ''))) return;
  if (!justCompleted(before, after)) return;

  const stampAt = (after.completed_at as string | undefined) ?? new Date().toISOString();
  try {
    const { data: lead } = await supabaseAdmin
      .from('crm_leads').select('first_response_at').eq('org_id', org_id).eq('id', leadId).maybeSingle();
    const update: Record<string, unknown> = { last_contacted_at: stampAt };
    if (!(lead as { first_response_at?: string | null } | null)?.first_response_at) {
      update.first_response_at = stampAt;
    }
    await supabaseAdmin.from('crm_leads').update(update).eq('org_id', org_id).eq('id', leadId);
  } catch (err) {
    logger.warn(`[activity-contact-stamp] failed for lead ${leadId}: ${err instanceof Error ? err.message : err}`);
  }
}
