/**
 * Connected-B2B (Spark & Ray) deal lines are reported NET of GST.
 *
 * The stored `line_total` is a GENERATED column:
 *   round(quantity * unit_price * (1 - discount_pct/100) * (1 + tax_pct/100), 2)
 * i.e. it bakes GST into the value, so SUM(line_total) — the deal amount — came out
 * GST-inclusive. For Spark deals the value shown (and the deal amount, via the
 * crm_recompute_deal_amount trigger) must be NET: the (1 + tax_pct/100) factor dropped.
 * presentLine() overrides the per-line `line_total` with that net figure so the detail
 * card's Σ matches the net amount the trigger stores. These assert the shared math.
 */
jest.mock('../src/lib/supabase', () => ({ supabaseAdmin: {}, supabase: {}, getUserClient: () => ({}) }));

import { netLineTotal, presentLine } from '../src/services/crm/dealLineMakeBrand.service';

describe('netLineTotal — strips GST from a line', () => {
  it('drops the (1 + tax_pct/100) factor the generated column adds', () => {
    // Real Spark line: qty 1 x 480000 @ 18% GST. Gross line_total would be 566400.
    expect(netLineTotal({ quantity: 1, unit_price: 480000, tax_pct: 18, line_total: 566400 })).toBe(480000);
  });

  it('is unchanged for a 0% / absent tax line (already net)', () => {
    expect(netLineTotal({ quantity: 5, unit_price: 61438, tax_pct: 0, line_total: 307190 })).toBe(307190);
    expect(netLineTotal({ quantity: 2, unit_price: 13255, line_total: 26510 })).toBe(26510);
  });

  it('still applies a line discount (tax is the only factor removed)', () => {
    // qty 1 x 100, 10% discount, 18% tax: net = 100 * 0.9 = 90 (not 90 * 1.18 = 106.2).
    expect(netLineTotal({ quantity: 1, unit_price: 100, discount_pct: 10, tax_pct: 18 })).toBe(90);
  });

  it('rounds to 2 dp per line, matching the recompute trigger', () => {
    // 2 x 6650 @ 18% -> net 13300 (gross 15694). Per-line rounding, no tax.
    expect(netLineTotal({ quantity: 2, unit_price: 6650, tax_pct: 18, line_total: 15694 })).toBe(13300);
  });

  it('falls back to the stored line_total when qty / unit_price are not numeric', () => {
    expect(netLineTotal({ quantity: null, unit_price: null, line_total: 300 })).toBe(300);
    expect(netLineTotal({ line_total: 42 })).toBe(42);
    expect(netLineTotal({})).toBeNull();
  });
});

describe('presentLine — returns the net line_total to every client', () => {
  it('overrides the gross generated line_total with the net value', () => {
    const out = presentLine({
      id: 'L1', sku: '13280', quantity: 2, unit_price: 100, tax_pct: 18, line_total: 236,
      custom_fields: { make_name: 'Festo', brand_name: 'MAC', funnel_ref: 'F-1' },
    });
    expect(out.line_total).toBe(200); // 2 x 100, GST stripped (was 236)
    expect(out.reference).toBe('13280');
    expect(out.brand_name).toBe('MAC');
    expect(out.funnel_ref).toBe('F-1');
  });
});
