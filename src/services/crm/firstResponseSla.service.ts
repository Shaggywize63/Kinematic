/**
 * First-response SLA breach — tells a lead's owner (and manager) when a lead
 * has gone past the client's configured minutes with NO outbound contact at
 * all (crm_leads.first_response_at still null). The column existed before
 * this; activityContactStamp.ts is what finally writes it, and this is what
 * watches for it running out of time.
 *
 * Opt-in per client by DATA, same shape as activity_reminders:
 *   crm_settings.config.first_response_sla = { enabled: true, minutes: 60 }
 * A client without it configured is never scanned, so every tenant that
 * hasn't turned this on keeps behaving exactly as before.
 *
 * Dedup is the one-shot crm_leads.sla_breach_notified_at stamp — a lead
 * breaches its SLA at most once (no repeated nagging every tick).
 */
import { supabaseAdmin } from '../../lib/supabase';
import { logger } from '../../lib/logger';
import { notify } from '../notify';

const TERMINAL_STATUSES = ['won', 'converted', 'lost', 'unqualified'];

interface LeadRow {
  id: string;
  org_id: string;
  client_id: string | null;
  first_name: string | null;
  last_name: string | null;
  company: string | null;
  owner_id: string | null;
  created_at: string;
}

const leadName = (l: LeadRow): string =>
  [l.first_name, l.last_name].filter(Boolean).join(' ').trim() || l.company || 'Lead';

export async function dispatchFirstResponseSlaBreaches(opts: { limit?: number } = {}): Promise<{ clients: number; checked: number; notified: number }> {
  const limit = Math.min(Math.max(opts.limit ?? 500, 1), 1000);
  const result = { clients: 0, checked: 0, notified: 0 };

  const { data: settingRows, error: sErr } = await supabaseAdmin
    .from('crm_settings').select('org_id, client_id, config').not('client_id', 'is', null);
  if (sErr) { logger.warn(`[first-response-sla] settings query failed: ${sErr.message}`); return result; }

  for (const row of (settingRows ?? []) as Array<{ org_id: string; client_id: string; config: Record<string, any> | null }>) {
    const cfg = row.config?.first_response_sla as { enabled?: boolean; minutes?: unknown } | undefined;
    if (!cfg || cfg.enabled !== true) continue;
    const minutes = Math.max(5, Math.min(10_080, Math.floor(Number(cfg.minutes)) || 60));
    result.clients++;

    const cutoff = new Date(Date.now() - minutes * 60_000).toISOString();
    const { data: leads, error } = await supabaseAdmin
      .from('crm_leads')
      .select('id, org_id, client_id, first_name, last_name, company, owner_id, created_at')
      .eq('org_id', row.org_id).eq('client_id', row.client_id)
      .is('deleted_at', null)
      .is('first_response_at', null)
      .is('sla_breach_notified_at', null)
      .not('status', 'in', `(${TERMINAL_STATUSES.join(',')})`)
      .lte('created_at', cutoff)
      .limit(limit);
    if (error) { logger.warn(`[first-response-sla] leads query failed: ${error.message}`); continue; }
    const list = (leads ?? []) as LeadRow[];
    if (!list.length) continue;
    result.checked += list.length;

    for (const lead of list) {
      const stampNow = new Date().toISOString();
      try {
        if (lead.owner_id) {
          await notify({
            orgId: row.org_id, userId: lead.owner_id,
            kind: 'crm_lead_first_response_overdue',
            title: 'First-response SLA breached',
            body: `${leadName(lead)} has had no response in over ${minutes >= 60 ? `${Math.round(minutes / 60)}h` : `${minutes}m`}.`,
            data: { lead_id: lead.id },
          });
          result.notified++;
        }
      } catch (e: any) {
        logger.warn(`[first-response-sla] notify failed for lead ${lead.id}: ${e?.message || e}`);
        continue; // not stamped → retried next tick
      }
      await supabaseAdmin.from('crm_leads').update({ sla_breach_notified_at: stampNow }).eq('id', lead.id);
    }
  }
  return result;
}
