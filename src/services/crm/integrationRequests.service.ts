/**
 * Integration marketplace — "request this" interest capture.
 *
 * The dashboard's Marketplace page lists a broader catalogue of apps than are
 * actually wired up yet (Slack, WhatsApp Business, Zoom, Razorpay, Tally,
 * QuickBooks, Google Drive, Dropbox, DocuSign, Zapier, Make). Clicking
 * "Request this" on one writes a row here rather than doing nothing, so
 * which integrations clients actually want is a real, queryable signal.
 */
import { supabaseAdmin } from '../../lib/supabase';

export interface IntegrationRequestScope {
  orgId: string;
  clientId: string | null;
}

export interface RecordInterestInput {
  providerKey: string;
  providerLabel: string;
  note?: string | null;
  requestedBy?: string | null;
}

export async function recordInterest(scope: IntegrationRequestScope, input: RecordInterestInput): Promise<any> {
  const row = {
    org_id: scope.orgId,
    client_id: scope.clientId,
    provider_key: input.providerKey,
    provider_label: input.providerLabel,
    note: input.note ?? null,
    requested_by: input.requestedBy ?? null,
  };
  const { data, error } = await supabaseAdmin.from('crm_integration_requests').insert(row).select('*').single();
  if (error) throw new Error(`recordInterest: ${error.message}`);
  return data;
}
