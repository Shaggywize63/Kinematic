/**
 * Offers — the derived state and the plain-language sentence.
 *
 * The bug these guard against is not a crash: it is a scheme that LOOKS fine.
 * All four schemes in the live database are `is_active = true` and expired in
 * August, so anything that reads `is_active` as "running" reports four active
 * schemes on a day when nothing is live at all.
 */
import {
  ENDING_SOON_DAYS, SchemeRow, dayDiff, decorateScheme, schemeAudience,
  schemeStatus, schemeSummary, skuIdsIn, targetsOutlet,
} from '../src/services/distribution/offers.service';

const SKU_A = '76675776-a664-4cd7-89d6-57535be2dd2f';
const SKU_B = 'c128276b-b092-4cf2-9cf6-5d1fe7eb229d';
const NAMES: Record<string, string> = { [SKU_A]: 'Mustard Oil 1L', [SKU_B]: 'Refined Oil 5L' };
const name = (id: string) => NAMES[id] || (id ? `${id.slice(0, 8)}…` : '—');

const scheme = (over: Partial<SchemeRow> = {}): SchemeRow => ({
  id: 'sch-1', code: 'SCH-1', name: 'Scheme 1', type: 'VALUE_DISCOUNT',
  targeting: {}, rules: { min_value: 10000, percent: 2 },
  priority: 100, stackable: false,
  valid_from: '2026-12-01', valid_to: '2026-12-31',
  version: 1, is_active: true, ...over,
});

describe('a scheme that nobody has retired is not therefore running', () => {
  const ON = '2026-12-14';

  it('is live inside its window', () => {
    expect(schemeStatus(scheme(), ON)).toBe('live');
  });

  it('is expired once valid_to has passed, however active the flag says it is', () => {
    const stale = scheme({ is_active: true, valid_from: '2026-07-14', valid_to: '2026-08-28' });
    expect(stale.is_active).toBe(true);
    expect(schemeStatus(stale, ON)).toBe('expired');
  });

  it('is scheduled before it starts', () => {
    expect(schemeStatus(scheme({ valid_from: '2027-01-01', valid_to: '2027-01-31' }), ON)).toBe('scheduled');
  });

  it('is retired whatever the dates say, because a superseded version is history', () => {
    expect(schemeStatus(scheme({ is_active: false }), ON)).toBe('retired');
    expect(schemeStatus(scheme({ is_active: false, valid_from: '2027-01-01' }), ON)).toBe('retired');
  });

  it('counts the last day as still live, not already over', () => {
    expect(schemeStatus(scheme({ valid_to: ON }), ON)).toBe('live');
    expect(schemeStatus(scheme({ valid_to: '2026-12-13' }), ON)).toBe('expired');
  });

  it('treats a scheme with no end date as live indefinitely', () => {
    const d = decorateScheme(scheme({ valid_to: null }), name, ON);
    expect(d.status).toBe('live');
    expect(d.days_left).toBeNull();
    expect(d.ending_soon).toBe(false);
  });
});

describe('days left', () => {
  it('counts whole days, with 0 meaning it ends today', () => {
    expect(dayDiff('2026-12-14', '2026-12-14')).toBe(0);
    expect(dayDiff('2026-12-14', '2026-12-21')).toBe(7);
    expect(dayDiff('2026-12-14', '2026-12-13')).toBe(-1);
  });

  it('crosses a month and a year without drifting', () => {
    expect(dayDiff('2026-12-25', '2027-01-01')).toBe(7);
    expect(dayDiff('2027-02-28', '2027-03-01')).toBe(1); // 2027 is not a leap year
    expect(dayDiff('2028-02-28', '2028-03-01')).toBe(2); // 2028 is
  });

  it('flags a live scheme ending within the week, and not one ending later', () => {
    const soon = decorateScheme(scheme({ valid_to: '2026-12-20' }), name, '2026-12-14');
    expect(soon.days_left).toBe(6);
    expect(soon.ending_soon).toBe(true);

    const later = decorateScheme(scheme({ valid_to: '2026-12-31' }), name, '2026-12-14');
    expect(later.days_left).toBe(17);
    expect(later.ending_soon).toBe(false);

    const edge = decorateScheme(scheme({ valid_to: '2026-12-21' }), name, '2026-12-14');
    expect(edge.days_left).toBe(ENDING_SOON_DAYS);
    expect(edge.ending_soon).toBe(true);
  });

  it('does not call an expired or scheduled scheme "ending soon"', () => {
    expect(decorateScheme(scheme({ valid_to: '2026-12-01' }), name, '2026-12-14').ending_soon).toBe(false);
    const sched = decorateScheme(scheme({ valid_from: '2026-12-18', valid_to: '2026-12-19' }), name, '2026-12-14');
    expect(sched.status).toBe('scheduled');
    expect(sched.ending_soon).toBe(false);
    expect(sched.days_until_start).toBe(4);
  });
});

describe('what the offer gives, in words a rep can read out', () => {
  it('spells out a BxGy with its cap', () => {
    const s = scheme({ type: 'BXGY', rules: { buy_sku: SKU_A, buy_qty: 10, get_sku: SKU_A, get_qty: 1, max_per_order: 3 } });
    expect(schemeSummary(s, name)).toBe('Buy 10 × Mustard Oil 1L → get 1 × Mustard Oil 1L free (max 3 sets/order).');
  });

  it('leaves the cap out when there is none', () => {
    const s = scheme({ type: 'BXGY', rules: { buy_sku: SKU_A, buy_qty: 10, get_sku: SKU_B, get_qty: 1 } });
    expect(schemeSummary(s, name)).toBe('Buy 10 × Mustard Oil 1L → get 1 × Refined Oil 5L free.');
  });

  it('lists every slab of a quantity discount', () => {
    const s = scheme({ type: 'SLAB_DISCOUNT', rules: { sku_ids: [SKU_B], slabs: [{ min_qty: 5, percent: 3 }, { min_qty: 10, percent: 5 }] } });
    expect(schemeSummary(s, name)).toBe('On Refined Oil 5L: 5+ units → 3% off; 10+ units → 5% off.');
  });

  it('says "all cart items" when a slab discount names no SKU', () => {
    const s = scheme({ type: 'SLAB_DISCOUNT', rules: { slabs: [{ min_qty: 10, percent: 5 }] } });
    expect(schemeSummary(s, name)).toBe('On all cart items: 10+ units → 5% off.');
  });

  it('names the free SKU of a QPS slab when it differs from the target', () => {
    const s = scheme({ type: 'QPS', rules: { target_sku_id: SKU_A, slabs: [{ min_qty: 12, free_qty: 1 }, { min_qty: 24, free_qty: 3, free_sku_id: SKU_B }] } });
    expect(schemeSummary(s, name))
      .toBe('On Mustard Oil 1L: buy 12 → get 1 Mustard Oil 1L free; buy 24 → get 3 Refined Oil 5L free.');
  });

  it('formats a value discount in rupees, percent or flat', () => {
    expect(schemeSummary(scheme({ rules: { min_value: 10000, percent: 2 } }), name)).toBe('Cart value ≥ ₹10,000 → 2% off.');
    expect(schemeSummary(scheme({ rules: { min_value: 50000, flat_amount: 1500 } }), name)).toBe('Cart value ≥ ₹50,000 → ₹1,500 off.');
  });

  it('still reads when a rule names a SKU that no longer exists', () => {
    const gone = '00000000-1111-2222-3333-444444444444';
    const s = scheme({ type: 'BXGY', rules: { buy_sku: gone, buy_qty: 2, get_sku: gone, get_qty: 1 } });
    expect(schemeSummary(s, name)).toBe('Buy 2 × 00000000… → get 1 × 00000000… free.');
  });

  it('says so rather than throwing when a scheme has no slabs yet', () => {
    expect(schemeSummary(scheme({ type: 'QPS', rules: { target_sku_id: SKU_A } }), name)).toBe('On Mustard Oil 1L: no slabs.');
    expect(schemeSummary(scheme({ type: 'WHAT', rules: {} }), name)).toBe('—');
  });
});

describe('who it applies to', () => {
  it('says all outlets when nothing is targeted', () => {
    expect(schemeAudience(scheme())).toBe('All outlets and customer types');
    expect(schemeAudience(scheme({ targeting: { all: true } }))).toBe('All outlets and customer types');
  });

  it('names the customer classes and counts the named outlets', () => {
    expect(schemeAudience(scheme({ targeting: { customer_classes: ['GT', 'MT'] } }))).toBe('Customer types: GT, MT');
    expect(schemeAudience(scheme({ targeting: { outlet_ids: ['a'] } }))).toBe('1 specific outlet');
    expect(schemeAudience(scheme({ targeting: { customer_classes: ['GT'], outlet_ids: ['a', 'b'] } })))
      .toBe('Customer types: GT · 2 specific outlets');
  });
});

describe('the rep is only shown an offer the order would honour', () => {
  it('shows an untargeted scheme to everybody', () => {
    expect(targetsOutlet(scheme(), { outlet_id: 'o1', customer_class: 'GT' })).toBe(true);
  });

  it('hides a scheme for another customer class', () => {
    const s = scheme({ targeting: { customer_classes: ['MT'] } });
    expect(targetsOutlet(s, { outlet_id: 'o1', customer_class: 'GT' })).toBe(false);
    expect(targetsOutlet(s, { outlet_id: 'o1', customer_class: 'MT' })).toBe(true);
  });

  it('hides a scheme named for other outlets', () => {
    const s = scheme({ targeting: { outlet_ids: ['o2', 'o3'] } });
    expect(targetsOutlet(s, { outlet_id: 'o1', customer_class: null })).toBe(false);
    expect(targetsOutlet(s, { outlet_id: 'o2', customer_class: null })).toBe(true);
  });

  it('asked about nobody in particular, keeps every scheme — that is the admin list', () => {
    const s = scheme({ targeting: { customer_classes: ['MT'], outlet_ids: ['o2'] } });
    expect(targetsOutlet(s, { outlet_id: null, customer_class: null })).toBe(true);
  });
});

describe('the SKU ids a scheme mentions', () => {
  it('collects them from every rule shape, without repeats', () => {
    expect(skuIdsIn(scheme({ type: 'QPS', rules: { target_sku_id: SKU_A, slabs: [{ free_sku_id: SKU_B }, { free_sku_id: SKU_A }] } })))
      .toEqual([SKU_A, SKU_B]);
    expect(skuIdsIn(scheme({ type: 'BXGY', rules: { buy_sku: SKU_A, get_sku: SKU_A } }))).toEqual([SKU_A]);
    expect(skuIdsIn(scheme({ type: 'SLAB_DISCOUNT', rules: { sku_ids: [SKU_B, SKU_A] } }))).toEqual([SKU_B, SKU_A]);
  });

  it('returns nothing for a value discount, so no query is made for it', () => {
    expect(skuIdsIn(scheme())).toEqual([]);
    expect(skuIdsIn(scheme({ rules: null }))).toEqual([]);
  });
});
