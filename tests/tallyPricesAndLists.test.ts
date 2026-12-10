jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock } = require('./helpers/supabaseMock');
  const m = createSupabaseMock();
  (global as any).__supa = m;
  return { supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});
import { fillTallyPrices } from '../src/controllers/distribution/tally-onboarding.controller';
import { list as listDistributors } from '../src/controllers/distribution/distributors.controller';
import { requireAnyModule, moduleRefusal } from '../src/middleware/auth';

const supa = () => (global as any).__supa;
beforeEach(() => supa().reset());
const CO = '927a1855-4874-4db7-870c-f7226c9e91d6';
const writes = (t: string, m: string) => supa().chainsFor(t).flatMap((c: any) => c.ops.filter((o: any) => o.method === m).map((o: any) => ({ arg: o.args[0], eqs: c.eqs })));

describe('Tally prices fill gaps, never overwrite', () => {
  it('adds missing price-list rows, fills zero prices, and sets an empty product price from MRP', async () => {
    const s = supa();
    s.setDefault('price_lists', { data: { id: 'pl1' }, error: null });
    s.setDefault('price_list_items', (c: any) => c.ops.some((o: any) => o.method === 'select') && !c.ops.some((o: any) => ['insert', 'update'].includes(o.method))
      ? { data: [{ id: 'r2', sku_id: 'k2', base_price: 0 }, { id: 'r3', sku_id: 'k3', base_price: 900 }], error: null } : { data: null, error: null });
    s.setDefault('skus', (c: any) => c.ops.some((o: any) => o.method === 'update') ? { data: null, error: null }
      : { data: [{ id: 'k1', price: null }, { id: 'k2', price: 50 }, { id: 'k3', price: null }], error: null });
    const r = await fillTallyPrices({ id: 'i', org_id: 'o', config: { client_id: CO } as any }, [
      { sku_id: 'k1', data: { rate: 1450, mrp: 1800 } },   // no price-list row -> insert 1450; product price -> 1800
      { sku_id: 'k2', data: { rate: 700 } },               // zero on the list -> update 700; product already 50 -> untouched
      { sku_id: 'k3', data: { mrp: 1000 } },               // list already 900 -> untouched; product empty -> 1000
      { sku_id: 'k4', data: {} },                          // no Tally price -> nothing
    ]);
    expect(r).toEqual({ list_filled: 2, product_filled: 2 });
    expect(writes('price_list_items', 'insert').map(w => w.arg)).toEqual([{ price_list_id: 'pl1', sku_id: 'k1', base_price: 1450 }]);
    expect(writes('price_list_items', 'update').map(w => [w.eqs.id, w.arg.base_price])).toEqual([['r2', 700]]);
    expect(writes('skus', 'update').map(w => [w.eqs.id, w.arg.price])).toEqual([['k1', 1800], ['k3', 1000]]);
  });
  it('does nothing for a connection not pinned to a company', async () => {
    const r = await fillTallyPrices({ id: 'i', org_id: 'o', config: {} as any }, [{ sku_id: 'k1', data: { rate: 10 } }]);
    expect(r).toEqual({ list_filled: 0, product_filled: 0 });
    expect(supa().chains.length).toBe(0);
  });
});

function call(handler: any, req: any): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: any) { resolve({ status: this.statusCode, body: b }); return this; } };
    handler(req, res, reject);
  });
}

describe('dealer list', () => {
  it('reads past the 1,000-row page and searches name, code, legal name, GSTIN and city', async () => {
    const page = (n: number, from: number) => Array.from({ length: n }, (_, i) => ({ id: `d${from + i}` }));
    supa().queue('distributors', { data: page(1000, 0), error: null });
    supa().queue('distributors', { data: page(292, 1000), error: null });
    const r = await call(listDistributors, { user: { id: 'u', org_id: 'o', role: 'admin' }, query: { q: 'kolar, (x)' } });
    expect(r.body.data).toHaveLength(1292);
    const chains = supa().chainsFor('distributors');
    expect(chains).toHaveLength(2);
    expect(chains[0].ors[0]).toBe('name.ilike.*kolar x*,code.ilike.*kolar x*,legal_name.ilike.*kolar x*,gstin.ilike.*kolar x*,address->>city.ilike.*kolar x*');
  });
});

describe('products access', () => {
  const user = (mods: string[]) => ({ id: 'u', org_id: 'o', role: 'admin', enabled_modules: mods, permissions: [] } as any);
  it('allows a client with either skus or distribution_pricing, refuses one with neither', () => {
    const gate = requireAnyModule(['skus', 'distribution_pricing']);
    const run = (mods: string[]) => { let passed = false; let status = 0;
      gate({ user: user(mods) } as any, { status(c: number) { status = c; return { json: () => undefined }; } } as any, () => { passed = true; });
      return passed ? 'pass' : status; };
    expect(run(['distribution_pricing'])).toBe('pass');
    expect(run(['skus'])).toBe('pass');
    expect(run(['crm'])).toBe(403);
    expect(moduleRefusal(user(['crm']), 'skus')).toMatch(/not enabled/);
  });
});
