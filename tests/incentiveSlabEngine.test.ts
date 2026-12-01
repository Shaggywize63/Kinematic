/**
 * Unit-slab incentive maths, pinned against the rate tables Allergenix
 * published for Allermap360 (MR / ASM direct, and ASM team referral).
 *
 * Every row of both published tables is asserted literally, so a future edit
 * to the engine that changes a payout by a rupee fails here with the row that
 * moved. The slab DATA lives in the database in production; it is repeated
 * here because these tests exist to prove the engine reproduces the document.
 */
import {
  rateFor,
  outcomeFor,
  referralOutcome,
  type IncentiveSlab,
} from '../src/services/incentive/slabEngine';

// ── the published plans ─────────────────────────────────────────────────────
// "Incentive starts from the 2nd package sale" == the lowest slab starts at 2.

/** MR direct sales, and an ASM's own direct sales (explicitly "exactly the same"). */
const DIRECT: IncentiveSlab[] = [
  { minQty: 2, maxQty: 4, ratePerUnit: 500 },
  { minQty: 5, maxQty: 9, ratePerUnit: 800 },
  { minQty: 10, maxQty: null, ratePerUnit: 1200 },
];

/** ASM referral on each reporting MR's own daily count. */
const REFERRAL: IncentiveSlab[] = [
  { minQty: 2, maxQty: 4, ratePerUnit: 250 },
  { minQty: 5, maxQty: 9, ratePerUnit: 400 },
  { minQty: 10, maxQty: null, ratePerUnit: 450 },
];

const directPlan = { slabs: DIRECT };
const referralPlan = { slabs: REFERRAL };

describe('MR / ASM direct incentive — the published table, row by row', () => {
  // [packages, rate per package, total] exactly as published.
  const PUBLISHED: Array<[number, number, number]> = [
    [1, 0, 0],
    [2, 500, 1000],
    [3, 500, 1500],
    [4, 500, 2000],
    [5, 800, 4000],
    [6, 800, 4800],
    [7, 800, 5600],
    [8, 800, 6400],
    [9, 800, 7200],
    [10, 1200, 12000],
  ];

  it.each(PUBLISHED)('%i package(s) -> Rs %i/pkg -> Rs %i', (qty, rate, total) => {
    const out = outcomeFor(qty, directPlan);
    expect(out.ratePerUnit).toBe(rate);
    expect(out.amount).toBe(total);
  });

  it('re-prices the whole day retrospectively, not marginally', () => {
    // The marginal reading of the same table would pay 4*500 + 1*800 = 2,800
    // at 5 packages. The published total is 4,000.
    expect(outcomeFor(5, directPlan).amount).toBe(4000);
    expect(outcomeFor(5, directPlan).amount).not.toBe(2800);

    // And at 10: marginal would be 4*500 + 5*800 + 1*1200 = 7,200.
    expect(outcomeFor(10, directPlan).amount).toBe(12000);
    expect(outcomeFor(10, directPlan).amount).not.toBe(7200);
  });

  it('pays the top rate on everything above the last slab', () => {
    expect(outcomeFor(11, directPlan)).toMatchObject({ ratePerUnit: 1200, amount: 13200 });
    expect(outcomeFor(25, directPlan)).toMatchObject({ ratePerUnit: 1200, amount: 30000 });
  });

  it('explains a zero instead of just returning one', () => {
    expect(outcomeFor(0, directPlan)).toMatchObject({ amount: 0, zeroReason: 'no_sales' });
    expect(outcomeFor(1, directPlan)).toMatchObject({ amount: 0, zeroReason: 'below_first_slab' });
    expect(outcomeFor(3, null)).toMatchObject({ amount: 0, zeroReason: 'no_plan' });
  });
});

describe('ASM team referral — the published table, row by row', () => {
  const PUBLISHED: Array<[number, number, number]> = [
    [1, 0, 0],
    [2, 250, 500],
    [3, 250, 750],
    [4, 250, 1000],
    [5, 400, 2000],
    [6, 400, 2400],
    [7, 400, 2800],
    [8, 400, 3200],
    [9, 400, 3600],
    [10, 450, 4500],
  ];

  it.each(PUBLISHED)("MR sells %i -> Rs %i/pkg referral -> Rs %i", (qty, rate, total) => {
    const out = outcomeFor(qty, referralPlan);
    expect(out.ratePerUnit).toBe(rate);
    expect(out.amount).toBe(total);
  });

  it('matches the clarification: 10 packages pays the MR 12,000 and the ASM 4,500', () => {
    expect(outcomeFor(10, directPlan).amount).toBe(12000);
    expect(outcomeFor(10, referralPlan).amount).toBe(4500);
  });

  it('rates each report on their OWN count, never on the team total', () => {
    // Two reports at 2 each. Per-MR (correct): 2 x 500 = 1,000.
    // Team-total (wrong): 4 packages at the 4-pkg rate = 4 x 250 = 1,000 —
    // identical here, so use a case where the two readings diverge.
    const perMr = referralOutcome(
      [
        { userId: 'a', name: 'A', qty: 3 },
        { userId: 'b', name: 'B', qty: 3 },
      ],
      referralPlan,
    );
    // Per-MR: 750 + 750 = 1,500. Team-total would be 6 pkgs @ 400 = 2,400.
    expect(perMr.total).toBe(1500);
    expect(perMr.total).not.toBe(2400);
  });

  it('a report below the first slab contributes nothing but is still listed', () => {
    const r = referralOutcome(
      [
        { userId: 'a', name: 'A', qty: 1 },
        { userId: 'b', name: 'B', qty: 5 },
      ],
      referralPlan,
    );
    expect(r.total).toBe(2000);
    expect(r.lines).toHaveLength(2);
    expect(r.lines[0]).toMatchObject({ qty: 1, amount: 0, zeroReason: 'below_first_slab' });
    expect(r.lines[1]).toMatchObject({ qty: 5, ratePerUnit: 400, amount: 2000 });
  });

  it('an empty or absent team earns nothing', () => {
    expect(referralOutcome([], referralPlan)).toEqual({ lines: [], total: 0 });
    expect(referralOutcome(undefined as any, referralPlan).total).toBe(0);
  });
});

describe('an ASM earns on their own sales AND their team', () => {
  it('adds the two independently computed figures', () => {
    // Mehboob sells 5 himself; his one MR sells 10.
    const own = outcomeFor(5, directPlan);
    const team = referralOutcome([{ userId: 'mr', name: 'Prathmesh', qty: 10 }], referralPlan);
    expect(own.amount).toBe(4000);
    expect(team.total).toBe(4500);
    expect(own.amount + team.total).toBe(8500);
  });
});

describe('rateFor edge cases', () => {
  it('floors fractional counts and refuses anything not a finite positive', () => {
    expect(rateFor(2.9, DIRECT)).toBe(500);
    expect(rateFor(-4, DIRECT)).toBe(0);
    expect(rateFor(NaN, DIRECT)).toBe(0);
    // A non-finite count is corrupt input, not "very many sales" — it must not
    // pay the top rate on an unbounded quantity.
    expect(rateFor(Infinity, DIRECT)).toBe(0);
  });

  it('returns 0 for a plan with no slabs', () => {
    expect(rateFor(7, [])).toBe(0);
  });

  it('does not depend on slab order', () => {
    const shuffled = [DIRECT[2], DIRECT[0], DIRECT[1]];
    for (const q of [1, 2, 4, 5, 9, 10, 40]) {
      expect(rateFor(q, shuffled)).toBe(rateFor(q, DIRECT));
    }
  });

  it('never underpays on a misconfigured overlap — the higher rate wins', () => {
    const overlapping: IncentiveSlab[] = [
      { minQty: 2, maxQty: 6, ratePerUnit: 500 },
      { minQty: 5, maxQty: 9, ratePerUnit: 800 },
    ];
    expect(rateFor(5, overlapping)).toBe(800);
    expect(rateFor(6, overlapping)).toBe(800);
    expect(rateFor(4, overlapping)).toBe(500);
  });

  it('ignores a slab row with a nonsense bound rather than throwing', () => {
    const bad: IncentiveSlab[] = [
      { minQty: NaN, maxQty: 4, ratePerUnit: 9999 },
      { minQty: -1, maxQty: 3, ratePerUnit: 9999 },
      { minQty: 2, maxQty: 4, ratePerUnit: 500 },
    ];
    expect(rateFor(3, bad)).toBe(500);
  });

  it('a gap between slabs pays nothing in the gap', () => {
    const gapped: IncentiveSlab[] = [
      { minQty: 2, maxQty: 3, ratePerUnit: 500 },
      { minQty: 6, maxQty: null, ratePerUnit: 800 },
    ];
    expect(rateFor(3, gapped)).toBe(500);
    expect(rateFor(4, gapped)).toBe(0);
    expect(rateFor(5, gapped)).toBe(0);
    expect(rateFor(6, gapped)).toBe(800);
  });
});
