/**
 * Keeping a price list current (client feedback: "Product Price List To Be Updated").
 *
 * Before this, a price list could only be filled by pasting raw SKU UUIDs into a
 * textarea, and any change to an ACTIVE list was refused outright — so the only way
 * to correct one price was to build a whole new version by hand. That is why Solar
 * Seeds' list went stale.
 *
 * Covered here:
 *   - the list carries each product's name and code, not just its UUID
 *   - a sheet prices products by sku_code; an unknown code is a rejected ROW, not a
 *     failed upload, and the same SKU twice in one file is caught
 *   - a single price can be edited or removed
 *   - an active list is still protected: every write refuses it unless allow_active
 *     is passed, because it prices the orders placed from today on
 *   - clone copies a list, items and all, as the next draft version
 */
jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock } = require('./helpers/supabaseMock');
  const m = createSupabaseMock();
  (global as any).__supa = m;
  return { supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});
jest.mock('../src/utils/audit', () => ({ audit: jest.fn(async () => undefined) }));

import { get, bulkAddItems, updateItem, removeItem, clone } from '../src/controllers/distribution/price-lists.controller';

const supa = () => (global as any).__supa;
const ORG = '11111111-1111-4111-8111-111111111111';
const PL = '22222222-2222-4222-8222-222222222222';
const SKU_A = '33333333-3333-4333-8333-333333333333';
const SKU_B = '44444444-4444-4444-8444-444444444444';
const ITEM = '55555555-5555-4555-8555-555555555555';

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
const req = (over: Record<string, unknown> = {}) => ({
  user: { id: 'admin-1', org_id: ORG, client_id: 'client-1', role: 'admin' },
  body: {}, headers: {}, query: {}, params: { id: PL }, ip: '127.0.0.1', ...over,
});

const priceList = (over: Record<string, unknown> = {}) => ({
  id: PL, org_id: ORG, name: 'Solar GT', customer_class: 'GT', region: 'ALL',
  version: 1, is_active: false, client_id: null, valid_to: null, ...over,
});

beforeEach(() => supa().reset());

describe('GET /distribution/price-lists/:id', () => {
  it('names each product, so the editor is not a wall of UUIDs', async () => {
    supa().setDefault('price_lists', { data: priceList() });
    supa().setDefault('price_list_items', { data: [{ id: ITEM, sku_id: SKU_A, base_price: 250, min_qty: 1 }] });
    supa().setDefault('skus', { data: [{ id: SKU_A, name: 'Hybrid Maize 5kg', sku_code: 'SS-MZ-01' }] });
    const { status, body } = await call(get, req());
    expect(status).toBe(200);
    expect(body.data.items[0]).toMatchObject({ sku_id: SKU_A, sku_name: 'Hybrid Maize 5kg', sku_code: 'SS-MZ-01', base_price: 250 });
  });

  it('still answers when a priced SKU has since been deleted', async () => {
    supa().setDefault('price_lists', { data: priceList() });
    supa().setDefault('price_list_items', { data: [{ id: ITEM, sku_id: SKU_A, base_price: 250 }] });
    supa().setDefault('skus', { data: [] });
    const { body } = await call(get, req());
    expect(body.data.items[0]).toMatchObject({ sku_name: null, sku_code: null });
  });
});

describe('POST /distribution/price-lists/:id/items:bulk', () => {
  const seed = (over: Record<string, unknown> = {}, skus: any[] = []) => {
    supa().setDefault('price_lists', { data: priceList(over) });
    supa().setDefault('skus', { data: skus });
    supa().setDefault('price_list_items', (chain: any) => {
      const up = chain.ops.find((o: any) => o.method === 'upsert');
      return { data: up ? (up.args[0] as any[]) : [] };
    });
  };
  const upserted = () => {
    const c = supa().chainsFor('price_list_items').find((ch: any) => ch.ops.some((o: any) => o.method === 'upsert'));
    return c ? (c.ops.find((o: any) => o.method === 'upsert').args[0] as any[]) : null;
  };

  it('prices a product by its code, which is what a sheet actually contains', async () => {
    seed({}, [{ id: SKU_A, sku_code: 'SS-MZ-01' }, { id: SKU_B, sku_code: 'SS-WH-02' }]);
    const { status, body } = await call(bulkAddItems, req({
      body: { items: [{ sku_code: ' ss-mz-01 ', base_price: '275.50' }, { sku_code: 'SS-WH-02', base_price: 310, min_qty: 5 }] },
    }));
    expect(status).toBe(201);
    expect(body.data).toMatchObject({ accepted: 2, rejected: [] });
    expect(upserted()).toEqual([
      { price_list_id: PL, sku_id: SKU_A, base_price: 275.5, min_qty: 1 },
      { price_list_id: PL, sku_id: SKU_B, base_price: 310, min_qty: 5 },
    ]);
  });

  it('rejects the row with an unknown code and still prices the rest', async () => {
    seed({}, [{ id: SKU_A, sku_code: 'SS-MZ-01' }]);
    const { body } = await call(bulkAddItems, req({
      body: { items: [{ sku_code: 'NOPE-99', base_price: 10 }, { sku_code: 'SS-MZ-01', base_price: 20 }] },
    }));
    expect(body.data.accepted).toBe(1);
    expect(body.data.rejected).toEqual([{ row: 1, sku_code: 'NOPE-99', reason: expect.stringContaining('no SKU') }]);
  });

  it('catches the same product priced twice in one file instead of letting the last row win silently', async () => {
    seed({}, [{ id: SKU_A, sku_code: 'SS-MZ-01' }]);
    const { body } = await call(bulkAddItems, req({
      body: { items: [{ sku_code: 'SS-MZ-01', base_price: 20 }, { sku_code: 'SS-MZ-01', base_price: 25 }] },
    }));
    expect(body.data.accepted).toBe(1);
    expect(body.data.rejected[0]).toMatchObject({ row: 2, reason: expect.stringContaining('twice') });
    expect(upserted()).toHaveLength(1);
    expect(upserted()![0].base_price).toBe(20);
  });

  it('only looks for codes inside the caller’s own organisation', async () => {
    seed({}, [{ id: SKU_A, sku_code: 'SS-MZ-01' }]);
    await call(bulkAddItems, req({ body: { items: [{ sku_code: 'SS-MZ-01', base_price: 1 }] } }));
    expect(supa().chainsFor('skus')[0].eqs.org_id).toBe(ORG);
  });

  it('refuses an active list until the change is explicitly asked for', async () => {
    seed({ is_active: true }, [{ id: SKU_A, sku_code: 'SS-MZ-01' }]);
    const { status, body } = await call(bulkAddItems, req({ body: { items: [{ sku_code: 'SS-MZ-01', base_price: 1 }] } }));
    expect(status).toBe(409);
    expect(String(body.error ?? body.message)).toMatch(/allow_active/);
    expect(upserted()).toBeNull();
  });

  it('changes an active list when it is, because placed orders keep the price they stored', async () => {
    seed({ is_active: true }, [{ id: SKU_A, sku_code: 'SS-MZ-01' }]);
    const { status } = await call(bulkAddItems, req({ body: { allow_active: true, items: [{ sku_code: 'SS-MZ-01', base_price: 1 }] } }));
    expect(status).toBe(201);
    expect(upserted()).toHaveLength(1);
  });

  it('never writes allow_active itself into a price row', async () => {
    seed({ is_active: true }, [{ id: SKU_A, sku_code: 'SS-MZ-01' }]);
    await call(bulkAddItems, req({ body: { allow_active: true, items: [{ sku_code: 'SS-MZ-01', base_price: 1 }] } }));
    expect(upserted()![0]).not.toHaveProperty('allow_active');
    expect(upserted()![0]).not.toHaveProperty('sku_code');
  });
});

describe('PATCH / DELETE one price', () => {
  const seed = (over: Record<string, unknown> = {}) => {
    supa().setDefault('price_lists', { data: priceList(over) });
    supa().setDefault('price_list_items', { data: { id: ITEM, price_list_id: PL, sku_id: SKU_A, base_price: 250, min_qty: 1 } });
  };
  const patchArgs = () => {
    const c = supa().chainsFor('price_list_items').find((ch: any) => ch.ops.some((o: any) => o.method === 'update'));
    return c ? { patch: c.ops.find((o: any) => o.method === 'update').args[0], eqs: c.eqs } : null;
  };

  it('updates one price without re-uploading the sheet', async () => {
    seed();
    const { status } = await call(updateItem, req({ params: { id: PL, itemId: ITEM }, body: { base_price: '299' } }));
    expect(status).toBe(200);
    expect(patchArgs()!.patch).toEqual({ base_price: 299 });
    expect(patchArgs()!.eqs.price_list_id).toBe(PL);        // can't reach another list's row
  });

  it('refuses an edit with nothing in it', async () => {
    seed();
    const { status } = await call(updateItem, req({ params: { id: PL, itemId: ITEM }, body: {} }));
    expect(status).toBe(400);
  });

  it('refuses an active list unless asked, and allows it when asked', async () => {
    seed({ is_active: true });
    expect((await call(updateItem, req({ params: { id: PL, itemId: ITEM }, body: { base_price: 1 } }))).status).toBe(409);
    supa().reset(); seed({ is_active: true });
    expect((await call(updateItem, req({ params: { id: PL, itemId: ITEM }, body: { base_price: 1, allow_active: true } }))).status).toBe(200);
    expect(patchArgs()!.patch).toEqual({ base_price: 1 });   // allow_active is a flag, not a column
  });

  it('404s for a product that is not on this list', async () => {
    supa().setDefault('price_lists', { data: priceList() });
    supa().setDefault('price_list_items', { data: null });
    const { status } = await call(updateItem, req({ params: { id: PL, itemId: ITEM }, body: { base_price: 1 } }));
    expect(status).toBe(404);
  });

  it('removes a product from the list', async () => {
    seed();
    const { status } = await call(removeItem, req({ params: { id: PL, itemId: ITEM } }));
    expect(status).toBe(200);
    const del = supa().chainsFor('price_list_items').find((ch: any) => ch.ops.some((o: any) => o.method === 'delete'));
    expect(del.eqs).toMatchObject({ id: ITEM, price_list_id: PL });
  });

  it('refuses removing from an active list unless asked', async () => {
    seed({ is_active: true });
    expect((await call(removeItem, req({ params: { id: PL, itemId: ITEM } }))).status).toBe(409);
  });
});

describe('POST /distribution/price-lists/:id/clone', () => {
  it('copies the list and all its prices as the next draft version', async () => {
    supa().setDefault('price_lists', (chain: any) => {
      const ins = chain.ops.find((o: any) => o.method === 'insert');
      if (ins) return { data: { id: 'pl-copy', ...(ins.args[0] as object) } };
      const selects = String(chain.ops.find((o: any) => o.method === 'select')?.args[0] ?? '');
      if (selects === 'version') return { data: { version: 3 } };      // newest version for class+region
      return { data: priceList({ is_active: true }) };
    });
    supa().setDefault('price_list_items', (chain: any) => {
      if (chain.ops.some((o: any) => o.method === 'insert')) return { data: [] };
      const range = chain.ops.find((o: any) => o.method === 'range');
      return { data: (range ? Number(range.args[0]) : 0) === 0
        ? [{ sku_id: SKU_A, base_price: 250, min_qty: 1, max_qty: null }, { sku_id: SKU_B, base_price: 310, min_qty: 1, max_qty: null }]
        : [] };
    });
    const { status, body } = await call(clone, req({ body: {} }));
    expect(status).toBe(201);
    expect(body.data).toMatchObject({ version: 4, is_active: false, customer_class: 'GT', region: 'ALL', copied_items: 2 });
    expect(body.data.name).toBe('Solar GT v4');
    const ins = supa().chainsFor('price_list_items').find((ch: any) => ch.ops.some((o: any) => o.method === 'insert'));
    expect(ins.ops.find((o: any) => o.method === 'insert').args[0]).toEqual([
      { sku_id: SKU_A, base_price: 250, min_qty: 1, max_qty: null, price_list_id: 'pl-copy' },
      { sku_id: SKU_B, base_price: 310, min_qty: 1, max_qty: null, price_list_id: 'pl-copy' },
    ]);
  });

  it('404s for a list in another org', async () => {
    supa().setDefault('price_lists', { data: null });
    expect((await call(clone, req({ body: {} }))).status).toBe(404);
  });
});
