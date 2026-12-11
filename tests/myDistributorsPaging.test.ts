/**
 * GET /salesman/distributors — the rep's dealer book. PostgREST stops at 1,000 rows, so the
 * list is read page by page (a whole-book client has more dealers than that), and an optional
 * ?q= search is applied server-side with PostgREST filter syntax stripped.
 */
jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock } = require('./helpers/supabaseMock');
  const m = createSupabaseMock();
  (global as any).__supa = m;
  return { supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});

import { myDistributors, dealerSearchTerm } from '../src/controllers/distribution/distributors.controller';

const supa = () => (global as any).__supa;
const ORG = '11111111-1111-4111-8111-111111111111';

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
const request = (query: Record<string, string> = {}) => ({
  user: { id: 'rep-1', org_id: ORG, client_id: 'client-1', role: 'field_executive' }, query, params: {}, headers: {},
});

function seed(total: number, allReps = true) {
  supa().setDefault('clients', { data: { settings: { distribution: { dealers_visible_to_all_reps: allReps } } } });
  supa().setDefault('distributors', (chain: any) => {
    const range = chain.ops.find((o: any) => o.method === 'range');
    const [from, to] = range ? range.args : [0, 999];
    const n = Math.max(0, Math.min(total, to + 1) - from);
    return { data: Array.from({ length: n }, (_, i) => ({ id: `d-${from + i}`, name: `Dealer ${from + i}` })) };
  });
}

beforeEach(() => supa().reset());

describe('myDistributors', () => {
  it('returns the whole book past the 1,000-row cap', async () => {
    seed(1292);
    const r = await call(myDistributors, request());
    expect(r.status).toBe(200);
    expect(r.body.data).toHaveLength(1292);
    expect(supa().chainsFor('distributors')).toHaveLength(2);
  });

  it('scopes to the rep when the client assigns dealers', async () => {
    seed(5, false);
    await call(myDistributors, request());
    expect(supa().chainsFor('distributors')[0].eqs).toMatchObject({ org_id: ORG, is_active: true, salesman_id: 'rep-1' });
  });

  it('applies a sanitised search', async () => {
    seed(3);
    await call(myDistributors, request({ q: ' Agro, (Traders) ' }));
    const ors = supa().chainsFor('distributors')[0].ors.join(' ');
    expect(ors).toContain('name.ilike.*Agro Traders*');
    expect(dealerSearchTerm('a,b(c)*d:"e" ')).toBe('a b c d e');
  });
});
