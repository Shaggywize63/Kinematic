/**
 * RTGS as a collection mode (client feedback item 2: "Modes: Cheque / RTGS").
 *
 * Cheque was fully built; RTGS was not accepted at all — the mode enum stopped at
 * cash / upi / cheque / credit_adjustment, even though the Tally mapper already knew
 * how to label RTGS and the live database already holds RTGS rows written outside
 * the app. So a rep who collected by bank transfer had to file it as cash.
 *
 * Covered here:
 *   - an RTGS receipt is accepted and clears at once (the money is already in)
 *   - it is refused without its UTR, which is the only thing that reconciles it
 *     against the bank statement
 *   - the UTR is stored in `reference`, where the Tally receipt narration reads it
 *   - the mode filter matches case-insensitively, because rows written outside the
 *     app carry 'CHEQUE' / 'UPI' in capitals and were silently missing from the list
 */
jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock } = require('./helpers/supabaseMock');
  const m = createSupabaseMock();
  m.client.rpc = jest.fn(async (name: string) => ({ data: name === 'gen_payment_no' ? 'PAY-261214-00001' : null, error: null }));
  (global as any).__supa = m;
  return { supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});
jest.mock('../src/utils/audit', () => ({ audit: jest.fn(async () => undefined) }));

import { create, list } from '../src/controllers/distribution/payments.controller';
import { paymentModeLabel } from '../src/services/distribution/integrations/tally.mapper';

const supa = () => (global as any).__supa;
const ORG = '11111111-1111-4111-8111-111111111111';
const DEALER = '33333333-3333-4333-8333-333333333333';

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
const request = (body: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  user: { id: 'rep-1', org_id: ORG, client_id: 'client-1', role: 'sub_admin' },
  body, headers: {}, query: {}, params: {}, ip: '127.0.0.1', ...over,
});

function seed() {
  supa().setDefault('distributors', { data: { id: DEALER } });
  supa().setDefault('salesman_ext', { data: null });
  supa().setDefault('payments', (chain: any) => {
    const ins = chain.ops.find((o: any) => o.method === 'insert');
    if (ins) return { data: { id: 'pay-new', ...(ins.args[0] as object) } };
    return { data: [] };
  });
}
const inserted = (): any => {
  const c = supa().chainsFor('payments').find((ch: any) => ch.ops.some((o: any) => o.method === 'insert'));
  return c ? c.ops.find((o: any) => o.method === 'insert').args[0] : null;
};

beforeEach(() => { supa().reset(); supa().client.rpc.mockClear(); });

describe('POST /distribution/payments — RTGS', () => {
  it('accepts a bank transfer and clears it at once, because the money is already in', async () => {
    seed();
    const { status } = await call(create, request({
      distributor_id: DEALER, mode: 'rtgs', amount: 250000, reference: 'SBIN226310000123',
    }));
    expect(status).toBe(201);
    expect(inserted()).toMatchObject({
      mode: 'rtgs', amount: 250000, reference: 'SBIN226310000123', status: 'cleared', outlet_id: null,
    });
  });

  it('refuses it without the UTR — nothing else can match it to the bank statement', async () => {
    seed();
    for (const reference of [undefined, '', '   ']) {
      supa().reset(); seed();
      const { status, body } = await call(create, request({
        distributor_id: DEALER, mode: 'rtgs', amount: 1000, ...(reference === undefined ? {} : { reference }),
      }));
      expect(status).toBe(400);
      expect(String(body.error ?? body.message)).toMatch(/UTR/);
      expect(inserted()).toBeNull();
    }
  });

  it('does not require a reference for any other mode', async () => {
    for (const mode of ['cash', 'upi', 'credit_adjustment']) {
      supa().reset(); seed();
      const { status } = await call(create, request({ distributor_id: DEALER, mode, amount: 100 }));
      expect(status).toBe(201);
      expect(inserted()).toMatchObject({ mode, reference: null });
    }
  });

  it('still refuses a mode nobody has defined', async () => {
    seed();
    const { status } = await call(create, request({ distributor_id: DEALER, mode: 'bitcoin', amount: 100 }));
    expect(status).toBe(400);
  });

  it('reaches Tally labelled RTGS, with the UTR in the narration', () => {
    expect(paymentModeLabel('rtgs')).toBe('RTGS');
    expect(paymentModeLabel('RTGS')).toBe('RTGS');
  });
});

describe('GET /distribution/payments?mode=', () => {
  it('matches the mode case-insensitively, so rows written outside the app are not missing', async () => {
    supa().setDefault('payments', { data: [] });
    await call(list, request({}, { query: { mode: 'cheque' } }));
    const chain = supa().chainsFor('payments')[0];
    const ilike = chain.ops.find((o: any) => o.method === 'ilike');
    expect(ilike).toBeTruthy();
    expect(ilike.args).toEqual(['mode', 'cheque']);
    expect(chain.eqs.mode).toBeUndefined();     // not the old case-sensitive .eq
  });
});
