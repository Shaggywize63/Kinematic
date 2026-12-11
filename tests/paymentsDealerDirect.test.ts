/**
 * Dealer-direct collections (Solar Seeds): the dealer is the customer, so a payment carries a
 * distributor_id and NO outlet. Driven through the real controller against the Supabase double:
 *   - accepted, stored with outlet_id null and the dealer as distributor_id
 *   - no outlet ledger row (the ledger is outlet-keyed; the dealer's books live in Tally)
 *   - no invoice reads (invoices are outlet-keyed); manual allocations are refused
 *   - a dealer outside the rep's org/client is refused (404), and so is neither outlet nor dealer
 *   - the outlet path is unchanged
 */
jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock } = require('./helpers/supabaseMock');
  const m = createSupabaseMock();
  m.client.rpc = jest.fn(async (name: string) => ({ data: name === 'gen_payment_no' ? 'PAY-261211-00001' : null, error: null }));
  (global as any).__supa = m;
  return { supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});

import { create } from '../src/controllers/distribution/payments.controller';

const supa = () => (global as any).__supa;

const ORG = '11111111-1111-4111-8111-111111111111';
const OUTLET = '22222222-2222-4222-8222-222222222222';
const DEALER = '33333333-3333-4333-8333-333333333333';
const INV = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function call(handler: any, req: any): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const res: any = {
      statusCode: 200,
      status(c: number) { this.statusCode = c; return this; },
      json(b: any) { resolve({ status: this.statusCode, body: b }); return this; },
    };
    handler(req, res, reject);
  });
}

const request = (body: Record<string, unknown>) => ({
  user: { id: 'rep-1', org_id: ORG, client_id: 'client-1', role: 'sub_admin' },
  body, headers: {}, query: {}, params: {}, ip: '127.0.0.1',
});

function seed(opts: { dealerExists?: boolean } = {}) {
  const dealerExists = opts.dealerExists ?? true;
  supa().setDefault('distributors', { data: dealerExists ? { id: DEALER } : null });
  supa().setDefault('outlet_distribution_ext', { data: { assigned_distributor_id: DEALER } });
  supa().setDefault('payments', (chain: any) => {
    const ins = chain.ops.find((o: any) => o.method === 'insert');
    if (ins) return { data: { id: 'pay-new', ...ins.args[0] } };
    return { data: [] };
  });
}

const inserted = (): any => {
  const c = supa().chainsFor('payments').find((ch: any) => ch.ops.some((o: any) => o.method === 'insert'));
  return c ? c.ops.find((o: any) => o.method === 'insert').args[0] : null;
};
const ledgerCalls = () => supa().client.rpc.mock.calls.filter((c: any[]) => c[0] === 'post_ledger_entry');

beforeEach(() => { supa().reset(); supa().client.rpc.mockClear(); });

describe('payments.create - dealer-direct (no outlet)', () => {
  it('records the payment against the dealer with no outlet and no outlet-ledger row', async () => {
    seed();
    const r = await call(create, request({ distributor_id: DEALER, mode: 'cash', amount: 5000 }));
    expect(r.status).toBe(201);
    const row = inserted();
    expect(row.outlet_id).toBeNull();
    expect(row.distributor_id).toBe(DEALER);
    expect(row.status).toBe('cleared');
    expect(row.applied_to_invoices).toEqual([]);
    expect(ledgerCalls()).toHaveLength(0);
    expect(supa().chainsFor('invoices')).toHaveLength(0);
  });

  it('accepts an explicit null outlet_id (apps that serialize nulls)', async () => {
    seed();
    const r = await call(create, request({ outlet_id: null, distributor_id: DEALER, mode: 'cash', amount: 10 }));
    expect(r.status).toBe(201);
    expect(inserted().outlet_id).toBeNull();
  });

  it('checks the dealer belongs to the rep\'s org and client', async () => {
    seed();
    await call(create, request({ distributor_id: DEALER, mode: 'upi', amount: 100 }));
    const chain = supa().chainsFor('distributors')[0];
    expect(chain.eqs).toMatchObject({ id: DEALER, org_id: ORG, client_id: 'client-1' });
  });

  it('refuses a dealer that is not the rep\'s', async () => {
    seed({ dealerExists: false });
    const r = await call(create, request({ distributor_id: DEALER, mode: 'cash', amount: 100 }));
    expect(r.status).toBe(404);
    expect(inserted()).toBeNull();
  });

  it('treats auto_allocate as on-account (nothing to allocate to) and refuses manual allocations', async () => {
    seed();
    const auto = await call(create, request({ distributor_id: DEALER, mode: 'cash', amount: 100, auto_allocate: true }));
    expect(auto.status).toBe(201);
    expect(inserted().applied_to_invoices).toEqual([]);

    supa().reset(); seed();
    const manual = await call(create, request({
      distributor_id: DEALER, mode: 'cash', amount: 100, applied_to_invoices: [{ invoice_id: INV, amount: 100 }],
    }));
    expect(manual.status).toBe(400);
    expect(inserted()).toBeNull();
  });

  it('refuses a payment with neither an outlet nor a dealer', async () => {
    seed();
    const r = await call(create, request({ mode: 'cash', amount: 100 }));
    expect(r.status).toBe(400);
    expect(inserted()).toBeNull();
  });

  it('keeps the outlet path unchanged: distributor resolved from the outlet, ledger posted', async () => {
    seed();
    const r = await call(create, request({ outlet_id: OUTLET, mode: 'cash', amount: 250 }));
    expect(r.status).toBe(201);
    expect(inserted()).toMatchObject({ outlet_id: OUTLET, distributor_id: DEALER });
    expect(ledgerCalls()).toHaveLength(1);
    expect(ledgerCalls()[0][1]).toMatchObject({ p_outlet: OUTLET, p_distributor: DEALER, p_cr: 250 });
    // The org/client dealer check is only for dealer-direct payments.
    expect(supa().chainsFor('distributors')).toHaveLength(0);
  });
});
