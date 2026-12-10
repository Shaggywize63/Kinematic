jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock } = require('./helpers/supabaseMock');
  const m = createSupabaseMock();
  (global as any).__supa = m;
  return { supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});

import { buildStockItem, buildDistributorLedger, gstDetails, aliasList } from '../src/services/distribution/integrations/tally.inventory';
import { renderTallyXml, renderMasterStockItem, checkTotals, cancelVoucherXml, sellingRateFor } from '../src/services/distribution/integrations/tally.mapper';
import { tallyDate, tallyAttrDate } from '../src/services/distribution/integrations/tally.xml';
import { enqueueForIntegration, requeue } from '../src/services/distribution/integrations/enqueue.poller';
import { agentReportResult, pushAllMasters, syncLog } from '../src/controllers/distribution/integrations.controller';

const supa = () => (global as any).__supa;
const INT = { id: '55555555-5555-4555-8555-555555555555', org_id: '11111111-1111-4111-8111-111111111111', config: { company_name: 'Solar Seeds' } };
beforeEach(() => supa().reset());

const updatesOn = (table: string) => supa().chainsFor(table)
  .flatMap((c: any) => c.ops.filter((o: any) => o.method === 'update').map((o: any) => ({ set: o.args[0], eqs: c.eqs, chain: c })));
const insertsOn = (table: string) => supa().chainsFor(table)
  .flatMap((c: any) => c.ops.filter((o: any) => o.method === 'insert').flatMap((o: any) => o.args[0]));

function mockRes() {
  const r: any = { statusCode: 200, body: undefined };
  r.status = (c: number) => { r.statusCode = c; return r; };
  r.json = (b: unknown) => { r.body = b; return r; };
  r.setHeader = () => r; r.send = (b: unknown) => { r.body = b; return r; };
  return r;
}
// asyncHandler does not return its promise: settle the microtask queue until the handler responded.
const run = async (h: any, req: any) => {
  const res = mockRes(); let err: unknown;
  h(req, res, (e: unknown) => { err = e; });
  for (let i = 0; i < 200 && res.body === undefined && !err; i++) await new Promise(r => setImmediate(r));
  if (err) throw err;
  return res;
};

describe('dates are Indian calendar days', () => {
  it('an invoice issued at 00:30 IST is dated that day, not the previous UTC day', () => {
    expect(tallyDate('2026-11-30T19:00:00Z')).toBe('20261201');     // 00:30 IST on 1 Dec
    expect(tallyDate('2026-12-01')).toBe('20261201');               // a bare date stays as is
    expect(tallyAttrDate('2026-11-30T19:00:00Z')).toBe('1-Dec-2026');
    expect(tallyDate(null)).toBe('');
  });
});

describe('stock item master (product)', () => {
  const seed = { name: 'Takii Hy Carrot Kuroda', sku_code: 'TK-0007', category: 'Carrot', unit: 'PKT', hsn_code: '12099120', gst_rate: 0, selling_rate: 1450 };
  it('carries code (part number + alias), stock group, HSN, taxability and the selling rate', () => {
    const x = buildStockItem(seed, seed.name, { useStockGroup: true });
    expect(x).toContain('<STOCKGROUP NAME="Carrot" ACTION="Create">');
    expect(x).toContain('<PARENT>Carrot</PARENT>');
    expect(x).toContain('<PARTNUMBER>TK-0007</PARTNUMBER>');
    expect(x).toMatch(/<NAME>Takii Hy Carrot Kuroda<\/NAME>\s*<NAME>TK-0007<\/NAME>/);   // alias
    expect(x).toContain('<HSNCODE>12099120</HSNCODE>');
    expect(x).toContain('<TAXABILITY>Exempt</TAXABILITY>');                 // 0% seeds
    expect(x).not.toContain('RATEDETAILS');
    expect(x).toContain('<RATE>1450.00/PKT</RATE>');
    expect(x).toContain('<GSTAPPLICABLE>&#4; Applicable</GSTAPPLICABLE>'); // Tally's literal marker, not escaped
  });
  it('a taxable product carries CGST / SGST / IGST (and cess) rates; Alter skips nothing but the item action', () => {
    const x = buildStockItem({ ...seed, gst_rate: 18, cess_rate: 1 }, seed.name, { action: 'Alter' });
    expect(x).toContain('<STOCKITEM NAME="Takii Hy Carrot Kuroda" ACTION="Alter">');
    expect(x).toContain('<TAXABILITY>Taxable</TAXABILITY>');
    for (const [h, r] of [['CGST', '9'], ['SGST/UTGST', '9'], ['IGST', '18'], ['Cess', '1']]) {
      expect(x).toMatch(new RegExp(`<GSTRATEDUTYHEAD>${h.replace('/', '\\/')}</GSTRATEDUTYHEAD>\\s*<GSTRATEVALUATIONTYPE>Based on Value</GSTRATEVALUATIONTYPE>\\s*<GSTRATE>${r}</GSTRATE>`));
    }
    expect(x).not.toContain('<STOCKGROUP');                                // groups only when asked for
  });
  it('no HSN and no rate => no GST block (Tally keeps the company default)', () => {
    const x = buildStockItem({ name: 'Sample', unit: 'Nos' }, 'Sample');
    expect(x).not.toContain('GSTDETAILS');
    expect(gstDetails('', 5, 0, 'Exempt')).toContain('<GSTRATE>5</GSTRATE>');
  });
  it('alias is skipped when the code equals the name', () => {
    expect(aliasList('ABC', 'abc')).toBe('');
    expect(aliasList('ABC', '')).toBe('');
  });
  it('renderMasterStockItem reads HSN / GST / unit from the distribution extension and the price list rate', async () => {
    const s = supa();
    s.setDefault('skus', { data: { id: 'k1', org_id: INT.org_id, client_id: null, name: 'Takii Hy Carrot', sku_code: 'TK-1', category: 'Carrot', unit: null, price: null, tally_stock_item_name: null }, error: null });
    s.setDefault('product_distribution_ext', { data: { hsn_code: '1209', gst_rate: 5, cess_rate: 0, uom: 'PKT', mrp: 2000 }, error: null });
    s.setDefault('price_list_items', { data: [
      { base_price: 1400, price_lists: { client_id: null, updated_at: '2026-10-01' } },
      { base_price: 1450, price_lists: { client_id: null, updated_at: '2026-11-01' } },
    ], error: null });
    const x = await renderMasterStockItem(INT, 'k1');
    expect(x).toContain('<BASEUNITS>PKT</BASEUNITS>');
    expect(x).toContain('<HSNCODE>1209</HSNCODE>');
    expect(x).toContain('<RATE>1450.00/PKT</RATE>');                        // newest active list wins
    expect(x).toContain('<REPORTNAME>All Masters</REPORTNAME>');
  });
  it('selling rate falls back to the product price, then MRP', async () => {
    supa().setDefault('price_list_items', { data: [], error: null });
    expect(await sellingRateFor({ id: 'k', org_id: 'o', client_id: null, price: 99 }, { mrp: 120 })).toBe(99);
    expect(await sellingRateFor({ id: 'k', org_id: 'o', client_id: null, price: null }, { mrp: 120 })).toBe(120);
  });
});

describe('dealer ledger master', () => {
  it('adds PAN (given or taken from the GSTIN) and the dealer code as alias', () => {
    const x = buildDistributorLedger({ name: 'Krishi Seva', code: 'D-0042', legal_name: 'Krishi Seva Kendra', gstin: '27ABCDE1234F1Z5' }, 'Krishi Seva Kendra');
    expect(x).toContain('<INCOMETAXNUMBER>ABCDE1234F</INCOMETAXNUMBER>');
    expect(x).toMatch(/<NAME>Krishi Seva Kendra<\/NAME>\s*<NAME>D-0042<\/NAME>/);
    const y = buildDistributorLedger({ name: 'X', pan: 'bad' }, 'X');
    expect(y).not.toContain('INCOMETAXNUMBER');                               // never send an invalid PAN
  });
});

describe('totals validation and cancellations', () => {
  it('checkTotals passes within 5 paise and names the document otherwise', () => {
    expect(() => checkTotals('Invoice INV-1', { taxable_value: 100, cgst: 9, sgst: 9, round_off: 0.02, grand_total: 118 })).not.toThrow();
    expect(() => checkTotals('Invoice INV-1', { taxable_value: 100, cgst: 9, sgst: 9, grand_total: 120 })).toThrow(/Invoice INV-1 not sent/);
  });
  it('cancel XML finds the voucher by type, date and number', () => {
    expect(cancelVoucherXml('Receipt', 'PAY-7', '2026-11-30T19:00:00Z', 'x'))
      .toContain('<VOUCHER DATE="1-Dec-2026" TAGNAME="Voucher Number" TAGVALUE="PAY-7" VCHTYPE="Receipt" ACTION="Cancel">');
  });
  it('a cancelled invoice / bounced payment / rejected return renders a Cancel, preferring the Tally number', async () => {
    const s = supa();
    s.setDefault('invoices', (c: any) => c.ops.some((o: any) => o.args[0] === 'tally_voucher_no')
      ? { data: { tally_voucher_no: 'S/0091' }, error: null }
      : { data: { id: 'i1', invoice_no: 'INV-1', distributor_id: 'd1', issued_at: '2026-11-02T06:00:00Z' }, error: null });
    s.setDefault('payments', (c: any) => c.ops.some((o: any) => o.args[0] === 'tally_voucher_no')
      ? { data: { tally_voucher_no: null }, error: null }
      : { data: { id: 'p1', payment_no: 'PAY-1', status: 'bounced', received_at: '2026-11-02T06:00:00Z' }, error: null });
    s.setDefault('returns', (c: any) => c.ops.some((o: any) => o.args[0] === 'tally_voucher_no')
      ? { data: null, error: { message: 'column does not exist' } }
      : { data: { id: 'r1', return_no: 'RET-1', created_at: '2026-11-02T06:00:00Z', total_value: 10 }, error: null });
    const inv = await renderTallyXml(INT, 'invoice', 'i1', 'cancel');
    expect(inv).toContain('TAGVALUE="S/0091" VCHTYPE="Sales" ACTION="Cancel"');
    const pay = await renderTallyXml(INT, 'payment', 'p1', 'cancel');
    expect(pay).toContain('TAGVALUE="PAY-1" VCHTYPE="Receipt" ACTION="Cancel"');
    expect(pay).toContain('Payment PAY-1 bounced in Kinematic');
    const ret = await renderTallyXml(INT, 'credit_note', 'r1', 'cancel');     // missing column => our number
    expect(ret).toContain('TAGVALUE="RET-1" VCHTYPE="Credit Note" ACTION="Cancel"');
  });
});

describe('enqueue: order trigger, edits and cancellations', () => {
  const base = { id: 'i1', org_id: 'o1', last_sync_at: '2026-10-01T00:00:00Z' };
  it("order_sync_trigger 'placed' sends orders as soon as they are placed (dealer-direct, no approval)", async () => {
    supa().setDefault('orders', (c: any) => ({ data: c.ops.some((o: any) => o.method === 'in' && o.args[0] === 'status' && (o.args[1] as string[]).includes('placed')) && c.ops.some((o: any) => o.method === 'gte' && o.args[0] === 'placed_at') ? [{ id: 'ordP' }] : [], error: null }));
    await enqueueForIntegration({ ...base, config: { sync_orders: true, order_sync_trigger: 'placed' } });
    expect(insertsOn('distribution_integration_events').map((r: any) => r.ref_id)).toEqual(['ordP']);
    supa().reset();
    await enqueueForIntegration({ ...base, config: { sync_orders: true } });       // default stays 'approved'
    const ordChain = supa().chainsFor('orders')[0];
    expect(ordChain.eqs.status).toBe('approved');
  });
  it('cancelled invoices are re-queued as Cancel; never-pushed ones are left alone', async () => {
    supa().setDefault('invoices', (c: any) => ({ data: c.eqs.status === 'cancelled' ? [{ id: 'invX' }] : [], error: null }));
    await enqueueForIntegration({ ...base, config: {} });
    const ups = updatesOn('distribution_integration_events');
    const cancel = ups.find((u: any) => u.set.action === 'cancel');
    expect(cancel).toBeTruthy();
    expect(cancel.eqs.status).toBe('synced');                                 // only what reached Tally
    expect(cancel.chain.ops.find((o: any) => o.method === 'in' && o.args[0] === 'ref_id').args[1]).toEqual(['invX']);
  });
  it('requeue(cancel) also stops a create that is still waiting to retry', async () => {
    await requeue('i1', 'orders', ['o9'], 'cancel');
    const ups = updatesOn('distribution_integration_events');
    expect(ups[0].set).toMatchObject({ status: 'failed', next_attempt_at: null });
    expect(ups[0].eqs.action).toBe('create');
    expect(ups[1].set).toMatchObject({ action: 'cancel', status: 'pending', attempts: 0 });
  });
  it('an open order edited more than a minute after its push is re-queued as Alter', async () => {
    const s = supa();
    s.setDefault('orders', (c: any) => c.ops.some((o: any) => o.method === 'gt' && o.args[0] === 'updated_at') && !c.eqs.status
      ? { data: [{ id: 'edited', updated_at: '2026-11-02T10:10:00Z' }, { id: 'same', updated_at: '2026-11-02T10:00:30Z' }], error: null }
      : { data: [], error: null });
    s.setDefault('distribution_integration_events', (c: any) => c.ops.some((o: any) => o.method === 'select' && String(o.args[0]).includes('synced_at')) && !c.ops.some((o: any) => o.method === 'update')
      ? { data: [{ ref_id: 'edited', synced_at: '2026-11-02T10:00:00Z' }, { ref_id: 'same', synced_at: '2026-11-02T10:00:00Z' }], error: null }
      : { data: [], error: null });
    await enqueueForIntegration({ ...base, config: { sync_orders: true } });
    const alter = updatesOn('distribution_integration_events').find((u: any) => u.set.action === 'alter');
    expect(alter.chain.ops.find((o: any) => o.method === 'in' && o.args[0] === 'ref_id').args[1]).toEqual(['edited']);
  });
  it('edited products are re-queued as Alter when product sync is on', async () => {
    const s = supa();
    s.setDefault('skus', (c: any) => c.ops.some((o: any) => o.method === 'gt')
      ? { data: [{ id: 'k1', updated_at: '2026-11-02T10:00:00Z', tally_synced_at: '2026-11-01T00:00:00Z' }, { id: 'k2', updated_at: '2026-11-02T10:00:00Z', tally_synced_at: '2026-11-03T00:00:00Z' }], error: null }
      : { data: [], error: null });
    s.setDefault('product_distribution_ext', { data: [], error: null });
    await enqueueForIntegration({ ...base, config: { auto_create_stock_items: true } });
    const alter = updatesOn('distribution_integration_events').find((u: any) => u.set.action === 'alter' && u.eqs.ref_table === 'skus');
    expect(alter.chain.ops.find((o: any) => o.method === 'in' && o.args[0] === 'ref_id').args[1]).toEqual(['k1']);
  });
});

describe('agent result write-back', () => {
  const req = (body: any) => ({ params: { id: INT.id }, query: { key: 'secret' }, body });
  beforeEach(() => {
    supa().setDefault('distribution_integrations', { data: { id: INT.id, agent_secret: 'secret' }, error: null });
  });
  it("an old connector's 'created nothing' after a Cancel is a successful cancel", async () => {
    supa().setDefault('distribution_integration_events', (c: any) => c.ops.some((o: any) => o.method === 'update')
      ? { data: null, error: null }
      : { data: { id: 'e1', attempts: 1, kind: 'order', ref_table: 'orders', ref_id: 'o1', org_id: INT.org_id, action: 'cancel' }, error: null });
    const res = await run(agentReportResult, req({ event_id: 'e1', ok: false, error: 'Tally accepted the request but created nothing' }));
    expect(res.body).toEqual({ ok: true });
    expect(updatesOn('distribution_integration_events')[0].set).toMatchObject({ status: 'synced', tally_status: 'cancelled' });
    expect(updatesOn('orders')[0].set).toMatchObject({ tally_status: 'cancelled' });
  });
  it('the same error on a Create is still a failure (retried with backoff)', async () => {
    supa().setDefault('distribution_integration_events', (c: any) => c.ops.some((o: any) => o.method === 'update')
      ? { data: null, error: null }
      : { data: { id: 'e1', attempts: 1, kind: 'order', ref_table: 'orders', ref_id: 'o1', org_id: INT.org_id, action: 'create' }, error: null });
    await run(agentReportResult, req({ event_id: 'e1', ok: false, error: 'Tally accepted the request but created nothing' }));
    expect(updatesOn('distribution_integration_events')[0].set.status).toBe('retry_scheduled');
  });
  it('keeps working on a tenant where the action column is not migrated yet', async () => {
    supa().setDefault('distribution_integration_events', (c: any) => {
      if (c.ops.some((o: any) => o.method === 'update')) return { data: null, error: null };
      const cols = String(c.ops.find((o: any) => o.method === 'select')?.args[0] ?? '');
      return cols.includes('action')
        ? { data: null, error: { message: 'column distribution_integration_events.action does not exist' } }
        : { data: { id: 'e1', attempts: 1, kind: 'invoice', ref_table: 'invoices', ref_id: 'i1', org_id: INT.org_id }, error: null };
    });
    const res = await run(agentReportResult, req({ event_id: 'e1', ok: true, tally_voucher_id: '12' }));
    expect(res.body).toEqual({ ok: true });
    expect(updatesOn('distribution_integration_events')[0].set).toMatchObject({ status: 'synced', tally_voucher_id: '12' });
  });
  it('a synced product records tally_synced_at and the stock item name', async () => {
    const s = supa();
    s.setDefault('distribution_integration_events', (c: any) => c.ops.some((o: any) => o.method === 'update')
      ? { data: null, error: null }
      : { data: { id: 'e2', attempts: 1, kind: 'master_stock_item', ref_table: 'skus', ref_id: 'k1', org_id: INT.org_id, action: 'create' }, error: null });
    s.setDefault('skus', (c: any) => c.ops.some((o: any) => o.method === 'update') ? { data: null, error: null } : { data: { name: 'Takii Hy Carrot', tally_stock_item_name: null }, error: null });
    await run(agentReportResult, req({ event_id: 'e2', ok: true, tally_voucher_id: '77' }));
    const up = updatesOn('skus')[0].set;
    expect(up.tally_stock_item_name).toBe('Takii Hy Carrot');
    expect(typeof up.tally_synced_at).toBe('string');
  });
});

describe('admin: send all masters and the sync log', () => {
  const user = { id: 'u1', org_id: INT.org_id, role: 'admin' };
  it('queues every dealer and product not yet in Tally, retries failed ones, skips linked / synced', async () => {
    const s = supa();
    s.setDefault('distribution_integrations', { data: { id: INT.id, client_id: null, config: {}, last_master_sync_at: '2026-12-01T06:00:00Z' }, error: null });
    s.setDefault('distributors', { data: [{ id: 'd1' }, { id: 'd2' }, { id: 'd3' }, { id: 'd4' }], error: null });
    s.setDefault('skus', { data: [{ id: 'k1' }], error: null });
    s.setDefault('distribution_tally_masters', (c: any) => ({ data: c.eqs.kind === 'party' ? [{ matched_ref_id: 'd4' }] : [], error: null }));
    s.setDefault('distribution_integration_events', (c: any) => {
      if (c.ops.some((o: any) => o.method === 'update')) return { data: [{ id: 'ev-d2' }], error: null };
      if (c.ops.some((o: any) => o.method === 'insert')) return { data: null, error: null };
      return { data: c.eqs.ref_table === 'distributors' ? [{ id: 'ev-d1', ref_id: 'd1', status: 'synced' }, { id: 'ev-d2', ref_id: 'd2', status: 'failed' }] : [], error: null };
    });
    const res = await run(pushAllMasters, { user, params: { id: INT.id }, body: {} });
    expect(res.body.data).toEqual({ dealers: { queued: 1, retried: 1, already: 2 }, products: { queued: 1, retried: 0, already: 0 } });
    const rows = insertsOn('distribution_integration_events');
    expect(rows.map((r: any) => [r.kind, r.ref_id])).toEqual([['master_ledger', 'd3'], ['master_stock_item', 'k1']]);
  });
  it('refuses to send masters before a Pull from Tally has matched what Tally already has', async () => {
    supa().setDefault('distribution_integrations', { data: { id: INT.id, client_id: null, config: {}, last_master_sync_at: null }, error: null });
    const res = await run(pushAllMasters, { user, params: { id: INT.id }, body: {} });
    expect(res.statusCode).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/Pull from Tally first/);
    expect(insertsOn('distribution_integration_events')).toEqual([]);
  });
  it('sync log joins the Kinematic number, the Tally voucher number and the result', async () => {
    const s = supa();
    s.setDefault('distribution_integrations', { data: { id: INT.id }, error: null });
    s.setDefault('distribution_integration_events', (c: any) => c.ops.some((o: any) => o.method === 'select' && (o.args[1] as any)?.head)
      ? { data: null, error: null, count: 3 }
      : { data: [
        { id: 'e1', kind: 'order', action: 'create', ref_table: 'orders', ref_id: 'o1', status: 'synced', attempts: 1, tally_voucher_id: '901', tally_status: null, error: null, synced_at: '2026-11-02T10:00:00Z' },
        { id: 'e2', kind: 'invoice', action: 'create', ref_table: 'invoices', ref_id: 'i1', status: 'retry_scheduled', attempts: 3, tally_voucher_id: null, tally_status: null, error: "Ledger 'X' does not exist" },
      ], error: null });
    s.setDefault('orders', { data: [{ id: 'o1', order_no: 'ORD-9', tally_voucher_no: 'SO/42' }], error: null });
    s.setDefault('invoices', { data: [{ id: 'i1', invoice_no: 'INV-3', tally_voucher_no: null }], error: null });
    const res = await run(syncLog, { user, params: { id: INT.id }, query: {} });
    const [a, b] = res.body.data.rows;
    expect(a).toMatchObject({ document_type: 'Order', document_no: 'ORD-9', tally_voucher_type: 'Sales Order', tally_voucher_no: 'SO/42', tally_status: 'present', sync_status: 'success' });
    expect(b).toMatchObject({ document_no: 'INV-3', sync_status: 'failed', error: "Ledger 'X' does not exist" });
    expect(res.body.data.totals).toEqual({ synced: 3, failed: 3, pending: 3 });
  });
});

import { resolveCompanyName } from '../src/services/distribution/integrations/tally.onboarding';
describe('Tally company name', () => {
  it('matches the short name to the one open company carrying the financial-year suffix', () => {
    expect(resolveCompanyName('SOLAR SEEDS', ['SOLAR SEEDS - (2024 To 2027)'])).toBe('SOLAR SEEDS - (2024 To 2027)');
    expect(resolveCompanyName('solar seeds - (2024 to 2027)', ['SOLAR SEEDS - (2024 To 2027)'])).toBe('SOLAR SEEDS - (2024 To 2027)');
  });
  it('never guesses between two candidates or from an empty name', () => {
    expect(resolveCompanyName('SOLAR', ['SOLAR SEEDS - (2024 To 2027)', 'SOLAR AGRO'])).toBeNull();
    expect(resolveCompanyName('', ['A'])).toBeNull();
    expect(resolveCompanyName('X', [])).toBeNull();
  });
});

describe('company-specific voucher types and unused tax ledgers', () => {
  it("uses the company's own voucher type names (e.g. Sales-Seeds)", async () => {
    const s = supa();
    const cfg = { company_name: 'SOLAR SEEDS - (2024 To 2027)', sales_voucher_type: 'Sales-Seeds', sales_ledger_name: 'Credit Sales-Seeds' };
    s.setDefault('invoices', { data: { id: 'i1', invoice_no: 'INV-1', distributor_id: 'd1', issued_at: '2026-11-02T06:00:00Z', taxable_value: 100, cgst: 0, sgst: 0, igst: 0, cess: 0, round_off: 0, grand_total: 100 }, error: null });
    s.setDefault('distributors', { data: { name: 'Dealer', legal_name: 'Dealer' }, error: null });
    const x = await renderTallyXml({ ...INT, config: cfg }, 'invoice', 'i1');
    expect(x).toContain('VCHTYPE="Sales-Seeds"');
    expect(x).toContain('<VOUCHERTYPENAME>Sales-Seeds</VOUCHERTYPENAME>');
    expect(x).toContain('<LEDGERNAME>Credit Sales-Seeds</LEDGERNAME>');
  });
  it('a blank GST ledger is fine for exempt sales but a taxed document says which ledger to set', async () => {
    const s = supa();
    const cfg = { company_name: 'X', cgst_ledger_name: '', sgst_ledger_name: '' };
    s.setDefault('distributors', { data: { name: 'Dealer' }, error: null });
    s.setDefault('invoices', { data: { id: 'i1', invoice_no: 'INV-2', distributor_id: 'd1', issued_at: '2026-11-02T06:00:00Z', taxable_value: 100, cgst: 9, sgst: 9, igst: 0, cess: 0, round_off: 0, grand_total: 118 }, error: null });
    await expect(renderTallyXml({ ...INT, config: cfg }, 'invoice', 'i1')).rejects.toThrow(/INV-2 carries tax but no Tally ledger is set/);
  });
});

import { agentFetchJobs } from '../src/controllers/distribution/integrations.controller';
describe('a deleted connection', () => {
  it('tells a still-polling connector it no longer exists instead of answering OK', async () => {
    supa().reset();
    supa().setDefault('distribution_integrations', { data: null, error: null });
    const res = await run(agentFetchJobs, { params: { id: '11111111-2222-4333-8444-555555555555' }, query: { key: 'k' } });
    expect(res.statusCode).toBe(404);
    expect(res.body.ok).toBe(false);
    expect(res.body.error).toMatch(/no longer exists.*Pair this PC again/);
  });
});

import { withConnectorVersion } from '../src/controllers/distribution/integrations.controller';
describe('integrations list: connector version', () => {
  it('marks a Tally connection whose PC runs an older connector, leaves other providers alone', () => {
    expect(withConnectorVersion({ provider: 'tally', agent_version: '0.3.2' })).toMatchObject({ agent_update_available: true, latest_agent_version: expect.any(String) });
    expect(withConnectorVersion({ provider: 'tally', agent_version: require('../tally-agent/package.json').version })).toMatchObject({ agent_update_available: false });
    expect(withConnectorVersion({ provider: 'tally', agent_version: null })).toMatchObject({ agent_update_available: false });
    expect(withConnectorVersion({ provider: 'zoho_books', agent_version: null })).toEqual({ provider: 'zoho_books', agent_version: null });
  });
});
