/**
 * An ANNOUNCEMENT offer is a notice, not a rule.
 *
 * Five of the six offer cards Solar Seeds circulates say "new launch",
 * "reduced price" or "stock available" — there is nothing to apply at
 * checkout, only something to show a rep. Before this type existed the only
 * way to get such a card into the app was to file it as a VALUE_DISCOUNT
 * worth nothing, which the engine would then happily "apply" to an order and
 * stamp into `applied_schemes`, and which `schemeSummary` would describe as
 * "Cart value ≥ ₹0 → 0% off."
 *
 * So the two things worth pinning are that the engine leaves an announcement
 * entirely alone — no discount, no free goods, no row in `applied` — and that
 * it is described in the office's own words rather than an invented sentence.
 */
import { createSupabaseMock } from './helpers/supabaseMock';

const m = createSupabaseMock();
jest.mock('../src/lib/supabase', () => ({
  supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client,
}));

import { applySchemes, SchemeContext } from '../src/services/scheme-engine';
import { SchemeRow, schemeSummary } from '../src/services/distribution/offers.service';
import { PricedLine } from '../src/services/order-pricer';

const ORG = '4e2b3517-c1ca-44d8-ac17-ebec68e1af1d';
const SOLAR = '927a1855-4874-4db7-870c-f7226c9e91d6';
const SKU = 'd1ecbc6e-a81d-4391-b6c1-3eb57688dc05';

const ctx = (over: Partial<SchemeContext> = {}): SchemeContext => ({
  org_id: ORG, client_id: SOLAR, customer_class: 'distributor', date: '2026-12-18',
  outlet_id: '11111111-1111-4111-8111-111111111111', intra_state: true, brand_ids: [], ...over,
});

const line = (over: Partial<PricedLine> = {}): PricedLine => ({
  sku_id: SKU, sku_name: 'SS 345/Sam 295 50g', sku_code: 'SS-0333', hsn_code: null,
  qty: 20, uom: 'PKTS', pack_size: 1, unit_price: 225, mrp: 225,
  discount_pct: 0, discount_amt: 0, scheme_id: null, scheme_version: null,
  is_free_good: false, taxable_value: 4500, gst_rate: 0,
  cgst: 0, sgst: 0, igst: 0, cess: 0, total: 4500,
  price_list_version: 1, line_no: 1, ...over,
});

const announcement = (over: Record<string, unknown> = {}) => ({
  id: 'sch-ann', code: 'SS-345-LAUNCH', name: 'SS-345 Water Melon', type: 'ANNOUNCEMENT',
  version: 1, is_active: true, priority: 100, stackable: false,
  valid_from: '2026-11-23', valid_to: null,
  targeting: {}, rules: { note: 'Stock available' }, ...over,
});

beforeEach(() => m.reset());

describe('the engine never prices an announcement', () => {
  it('leaves the cart exactly as it found it', async () => {
    m.setDefault('schemes', { data: [announcement()] });
    const before = line();
    const res = await applySchemes([before], ctx());
    expect(res.lines).toEqual([before]);
    expect(res.discount_total).toBe(0);
    expect(res.scheme_total).toBe(0);
  });

  it('does not record itself against the order', async () => {
    m.setDefault('schemes', { data: [announcement()] });
    const res = await applySchemes([line()], ctx());
    // An applied row is what the order stores and what the rep is shown as
    // "offer applied" at checkout — a notice must not appear there.
    expect(res.applied).toEqual([]);
  });

  it('does not block a real scheme sitting behind it', async () => {
    // Same product, two rows: the notice at priority 100 and the actual free-goods
    // rule at 200. A notice that "consumed" the SKU would eat the free goods.
    m.setDefault('schemes', {
      data: [
        announcement(),
        {
          id: 'sch-qps', code: 'SS-345-FGO', name: 'SS-345 free goods', type: 'QPS',
          version: 1, is_active: true, priority: 200, stackable: false,
          valid_from: '2026-11-23', valid_to: null, targeting: {},
          rules: { target_sku_id: SKU, slabs: [{ min_qty: 10, free_qty: 1 }] },
        },
      ],
    });
    const res = await applySchemes([line()], ctx());
    expect(res.applied.map((a) => a.scheme_code)).toEqual(['SS-345-FGO']);
    // 20 packs crosses the 10-pack slab, so the free pack is actually added.
    expect(res.lines.filter((l) => l.is_free_good).map((l) => l.qty)).toEqual([1]);
  });

  it('is still ignored when it carries a rule-shaped payload by mistake', async () => {
    // An announcement edited down from a discount can keep stale rule fields.
    // The type decides, not the rules, so nothing is taken off the bill.
    m.setDefault('schemes', {
      data: [announcement({ rules: { note: 'Reduced price', min_value: 1, percent: 50 } })],
    });
    const res = await applySchemes([line()], ctx());
    expect(res.discount_total).toBe(0);
    expect(res.applied).toEqual([]);
  });
});

describe('an announcement is quoted in the office\'s own words', () => {
  const row = (rules: unknown): SchemeRow => ({
    id: 'sch-ann', code: 'SS-345-LAUNCH', name: 'SS-345 Water Melon', type: 'ANNOUNCEMENT',
    targeting: {}, rules, priority: 100, stackable: false,
    valid_from: '2026-11-23', valid_to: null, version: 1, is_active: true,
  } as SchemeRow);
  const name = (id: string) => (id ? `${id.slice(0, 8)}…` : '—');

  it('reads back the note the admin typed', () => {
    expect(schemeSummary(row({ note: 'New launch — stock available' }), name))
      .toBe('New launch — stock available');
  });

  it('points at the artwork when there is no note, rather than saying nothing', () => {
    expect(schemeSummary(row({}), name)).toBe('See the offer card.');
    expect(schemeSummary(row({ note: '   ' }), name)).toBe('See the offer card.');
  });

  it('never invents a discount sentence for it', () => {
    const s = schemeSummary(row({ note: 'Reduced price', min_value: 0, percent: 0 }), name);
    expect(s).toBe('Reduced price');
    expect(s).not.toMatch(/off\.$/);
  });
});
