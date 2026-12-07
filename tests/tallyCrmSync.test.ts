/**
 * CRM won deals -> Tally, reusing the Distribution module's bridge-agent / event queue.
 *   - Enqueue is opt-in (sync_crm_deals) and only touches won deals; a deal that
 *     later leaves 'won' gets its voucher cancelled.
 *   - renderCrmInvoice posts GST intra-state (CGST+SGST) or inter-state (IGST)
 *     based on the buyer account's GSTIN vs the seller's finance_settings.state_code,
 *     and falls back to intra-state when either is missing.
 */
jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock } = require('./helpers/supabaseMock');
  const m = createSupabaseMock();
  (global as any).__supa = m;
  return { supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});

import { enqueueForIntegration } from '../src/services/distribution/integrations/enqueue.poller';
import { renderCrmInvoice } from '../src/services/distribution/integrations/tally.crmMapper';

const supa = () => (global as any).__supa;
beforeEach(() => supa().reset());

describe('Tally enqueue: CRM won deals are opt-in', () => {
  const base = { id: 'i1', org_id: 'o1', last_sync_at: '2026-10-01T00:00:00Z' };
  const touched = () => new Set(supa().chains.map((c: any) => c.table));
  const insertedKinds = () => supa().chainsFor('distribution_integration_events')
    .flatMap((c: any) => c.ops.filter((o: any) => o.method === 'insert').flatMap((o: any) => (o.args[0] as any[]).map((r) => r.kind)));

  it('with no flag it never touches crm_deals', async () => {
    await enqueueForIntegration({ ...base, config: { company_name: 'X' } });
    expect(touched().has('crm_deals')).toBe(false);
  });

  it('sync_crm_deals: true enqueues won deals as crm_invoice, ref_table crm_deals', async () => {
    const s = supa();
    s.setDefault('crm_deals', (c: any) => (c.eqs.status === 'won'
      ? { data: [{ id: 'deal-1' }], error: null }
      : { data: [], error: null }));
    await enqueueForIntegration({ ...base, config: { sync_crm_deals: true } });
    expect(insertedKinds()).toContain('crm_invoice');
    const rows = s.chainsFor('distribution_integration_events')
      .flatMap((c: any) => c.ops.filter((o: any) => o.method === 'insert').flatMap((o: any) => o.args[0]));
    const crmRow = rows.find((r: any) => r.kind === 'crm_invoice');
    expect(crmRow.ref_table).toBe('crm_deals');
    expect(crmRow.ref_id).toBe('deal-1');
  });

  it('a deal that left won is cancelled, not re-created', async () => {
    const s = supa();
    s.setDefault('crm_deals', (c: any) => (c.eqs.status === 'won' ? { data: [], error: null } : { data: [{ id: 'deal-2' }], error: null }));
    s.setDefault('distribution_integration_events', (c: any) => (c.ops.some((o: any) => o.method === 'eq' && o.args[0] === 'status' && o.args[1] === 'synced')
      ? { data: [{ id: 'ev-1' }], error: null }
      : { data: [], error: null }));
    await enqueueForIntegration({ ...base, config: { sync_crm_deals: true } });
    const updateChains = s.chainsFor('distribution_integration_events').filter((c: any) => c.ops.some((o: any) => o.method === 'update'));
    const cancelUpdate = updateChains.find((c: any) => c.ops.some((o: any) => o.method === 'update' && (o.args[0] as any).action === 'cancel'));
    expect(cancelUpdate).toBeTruthy();
  });
});

describe('renderCrmInvoice: GST split from buyer GSTIN vs seller state_code', () => {
  const integration = { id: 'int-1', org_id: 'org-1', config: { company_name: 'Kinematic Co' } };

  const seed = (opts: { sellerState?: string | null; sellerGstin?: string | null; buyerGstin?: string | null; items?: Array<Record<string, unknown>> }) => {
    const s = supa();
    s.queue('crm_deals', {
      data: {
        id: 'deal-1', name: 'Acme — Annual Contract', client_id: 'client-1', account_id: 'acc-1',
        amount: 1000, actual_close_date: '2026-11-01', close_date: null,
      },
    });
    s.setDefault('crm_deal_line_items', { data: opts.items ?? [{ quantity: 10, unit_price: 100, discount_pct: 0, tax_pct: 18 }] });
    s.setDefault('crm_accounts', { data: { gstin: opts.buyerGstin ?? null, name: 'Acme Corp' } });
    s.setDefault('finance_settings', { data: { state_code: opts.sellerState ?? null, gstin: opts.sellerGstin ?? null } });
    s.setDefault('distribution_external_party_map', { data: null });
  };

  const tag = (xml: string, name: string) => [...xml.matchAll(new RegExp(`<LEDGERNAME>${name}</LEDGERNAME>\\s*<ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>\\s*<AMOUNT>([^<]*)</AMOUNT>`, 'g'))].map((m) => m[1]);

  it('same state (buyer GSTIN state == seller state_code) => CGST + SGST, no IGST', async () => {
    seed({ sellerState: '27', buyerGstin: '27AAACA1234A1ZK' }); // Maharashtra on both sides
    const xml = await renderCrmInvoice(integration as any, 'deal-1');
    expect(tag(xml, 'CGST')).toEqual(['90.00']);
    expect(tag(xml, 'SGST')).toEqual(['90.00']);
    expect(tag(xml, 'IGST')).toEqual([]);
    expect(xml).toContain('<AMOUNT>-1180.00</AMOUNT>'); // party DR = grand total
  });

  it('different states (buyer in Karnataka, seller in Maharashtra) => IGST only', async () => {
    seed({ sellerState: '27', buyerGstin: '29AAACA1234A1ZG' }); // Karnataka buyer
    const xml = await renderCrmInvoice(integration as any, 'deal-1');
    expect(tag(xml, 'CGST')).toEqual([]);
    expect(tag(xml, 'SGST')).toEqual([]);
    expect(tag(xml, 'IGST')).toEqual(['180.00']);
  });

  it('no buyer GSTIN => defaults to intra-state (safe default)', async () => {
    seed({ sellerState: '27', buyerGstin: null });
    const xml = await renderCrmInvoice(integration as any, 'deal-1');
    expect(tag(xml, 'CGST')).toEqual(['90.00']);
    expect(tag(xml, 'SGST')).toEqual(['90.00']);
    expect(tag(xml, 'IGST')).toEqual([]);
  });

  it('seller state_code falls back to deriving it from finance_settings.gstin when state_code is blank', async () => {
    seed({ sellerState: null, sellerGstin: '27AAACA1234A1ZK', buyerGstin: '29AAACA1234A1ZG' }); // seller MH via gstin, buyer KA => inter-state
    const xml = await renderCrmInvoice(integration as any, 'deal-1');
    expect(tag(xml, 'IGST')).toEqual(['180.00']);
  });

  it('a deal with no line items posts the raw amount, ledger-only, no GST', async () => {
    seed({ sellerState: '27', buyerGstin: '27AAACA1234A1ZK', items: [] });
    const xml = await renderCrmInvoice(integration as any, 'deal-1');
    expect(tag(xml, 'CGST')).toEqual([]);
    expect(tag(xml, 'SGST')).toEqual([]);
    expect(tag(xml, 'IGST')).toEqual([]);
    expect(xml).toContain('<AMOUNT>-1000.00</AMOUNT>');
  });

  it('cancel renders a Cancel voucher keyed by the deal, not a fresh Create', async () => {
    const s = supa();
    s.setDefault('crm_deals', { data: { id: 'deal-1', name: 'Acme Deal', client_id: 'client-1', account_id: 'acc-1', amount: 1000, actual_close_date: '2026-11-01', close_date: null, tally_voucher_no: 'SV/26-27/0042' } });
    const xml = await renderCrmInvoice(integration as any, 'deal-1', 'cancel');
    expect(xml).toContain('ACTION="Cancel"');
    expect(xml).toContain('SV/26-27/0042');
  });
});
