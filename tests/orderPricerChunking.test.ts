/**
 * The pricer must survive a long cart — "Could not price cart." on Book Order.
 *
 * A rep keying a full paper order off a Solar Seeds slip got "Could not price
 * cart." with no further detail. The cause was NOT the cart: one
 * `.in('sku_id', ids)` holding ~100 UUIDs makes a query string the data stack
 * refuses (414/502), PostgREST reports that as `data: null`, and priceCart read
 * a missing row as "that SKU is not on the price list" — so the FIRST line of a
 * long cart failed with SKU_NOT_PRICED. Reproduced live: 90 lines priced, 100
 * failed.
 *
 * Covered here:
 *   - every lookup is batched at 50, so a 120-line cart prices in full
 *   - a lookup that actually fails raises PRICE_LOOKUP_FAILED, never
 *     SKU_NOT_PRICED: a transport error must not read as a pricing verdict
 *   - SKU_NOT_PRICED still fires for a SKU genuinely off the list, and names it
 */
const batches: Array<{ table: string; size: number }> = [];
let failTable: string | null = null;

jest.mock('../src/lib/supabase', () => {
  const rowsFor = (table: string, ids: string[]) => ids.map((id) =>
    table === 'price_list_items' ? { sku_id: id, base_price: 100, min_qty: 1, max_qty: null }
    : table === 'product_distribution_ext' ? { sku_id: id, hsn_code: '1209', gst_rate: 5, cess_rate: 0, uom: 'PKT', pack_size: 1, mrp: 120, is_active: true }
    : { id, name: `SKU ${id}`, sku_code: id });

  const builder = (table: string) => {
    const b: any = {
      select: () => b,
      eq: () => b,
      in: (_col: string, ids: string[]) => {
        batches.push({ table, size: ids.length });
        const skipped = (global as any).__skip as string | undefined;
        return Promise.resolve(
          failTable === table
            ? { data: null, error: { message: 'canceling statement: query string too long' } }
            : { data: rowsFor(table, ids.filter((i) => !(table === 'price_list_items' && i === skipped))), error: null },
        );
      },
    };
    return b;
  };
  return { supabaseAdmin: { from: (t: string) => builder(t) }, supabase: {}, getUserClient: () => ({}) };
});

jest.mock('../src/services/distribution/priceListPicker', () => ({
  pickPriceList: jest.fn(async () => ({ id: 'pl-1', version: 1 })),
  isCompanyScoped: () => false,
}));

import { priceCart, PricerError } from '../src/services/order-pricer';

const ORG = '11111111-1111-4111-8111-111111111111';
const ctx = { org_id: ORG, customer_class: 'distributor', region: 'ALL' };
const skuId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const cart = (n: number) => Array.from({ length: n }, (_, i) => ({ sku_id: skuId(i), qty: 1 }));

beforeEach(() => { batches.length = 0; failTable = null; delete (global as any).__skip; });

describe('priceCart long-cart lookups', () => {
  it('prices a 120-line cart (the size that used to fail) in full', async () => {
    const res = await priceCart(cart(120), ctx);
    expect(res.lines).toHaveLength(120);
    expect(res.lines.every((l) => l.unit_price === 100)).toBe(true);
    expect(res.totals.taxable_value).toBe(12000);
  });

  it('batches every lookup at 50 or fewer ids', async () => {
    await priceCart(cart(120), ctx);
    expect(batches.length).toBeGreaterThan(3);               // 3 tables x 3 batches
    expect(Math.max(...batches.map((b) => b.size))).toBeLessThanOrEqual(50);
    for (const table of ['price_list_items', 'product_distribution_ext', 'skus']) {
      const sizes = batches.filter((b) => b.table === table).map((b) => b.size);
      expect(sizes).toEqual([50, 50, 20]);
    }
  });

  it('sends one batch for a short cart', async () => {
    await priceCart(cart(3), ctx);
    expect(batches.map((b) => b.size)).toEqual([3, 3, 3]);
  });

  it('raises PRICE_LOOKUP_FAILED — not SKU_NOT_PRICED — when a lookup fails', async () => {
    failTable = 'price_list_items';
    await expect(priceCart(cart(120), ctx)).rejects.toMatchObject({ code: 'PRICE_LOOKUP_FAILED' });
    failTable = 'price_list_items';
    const err = await priceCart(cart(120), ctx).catch((e) => e);
    expect(err).toBeInstanceOf(PricerError);
    expect(err.message).toContain('price_list_items');
  });

  it('still reports a SKU that is genuinely off the list, by name', async () => {
    (global as any).__skip = skuId(1);
    const err = await priceCart(cart(3), ctx).catch((e) => e);
    expect(err.code).toBe('SKU_NOT_PRICED');
    expect(err.message).toContain(`SKU ${skuId(1)}`);        // the sku row's name
    expect((err.details as any).sku_id).toBe(skuId(1));
  });
});
