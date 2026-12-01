/**
 * Daily sales incentive over the Supabase double: plan resolution, how units
 * are counted off won deals, and who earns referral.
 *
 * Modelled on Allergenix Diagnostic's real shape — an Operation Head
 * (data_scope 'all') above two ASMs (data_scope 'team'), MRs (data_scope
 * 'own') under each — because the decisions worth pinning are exactly the ones
 * that shape has: the head must NOT earn referral, and an ASM's referral is
 * rated per report rather than on the team total.
 */
import { createSupabaseMock } from './helpers/supabaseMock';

jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock: make } = require('./helpers/supabaseMock');
  const m = make();
  return { __mock: m, supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { __mock } = require('../src/lib/supabase') as { __mock: ReturnType<typeof createSupabaseMock> };
// eslint-disable-next-line @typescript-eslint/no-var-requires
const svc = require('../src/services/incentive/salesIncentive.service') as
  typeof import('../src/services/incentive/salesIncentive.service');

const ORG = 'org-allergenix';
const CLIENT = 'client-allergenix';
const PRODUCT = 'prod-allermap360';
const DAY = '2026-12-01';

const DIRECT_PLAN = {
  id: 'plan-direct', org_id: ORG, client_id: CLIENT, name: 'Allermap360 — direct', kind: 'direct',
  product_id: PRODUCT, unit_label: 'package', eligible_scopes: null,
  effective_from: '2026-12-01', is_active: true,
  slabs: [
    { minQty: 2, maxQty: 4, ratePerUnit: 500 },
    { minQty: 5, maxQty: 9, ratePerUnit: 800 },
    { minQty: 10, maxQty: null, ratePerUnit: 1200 },
  ],
};

const REFERRAL_PLAN = {
  ...DIRECT_PLAN,
  id: 'plan-referral', name: 'Allermap360 — ASM referral', kind: 'referral',
  eligible_scopes: ['team'],
  slabs: [
    { minQty: 2, maxQty: 4, ratePerUnit: 250 },
    { minQty: 5, maxQty: 9, ratePerUnit: 400 },
    { minQty: 10, maxQty: null, ratePerUnit: 450 },
  ],
};

/** Both plan lookups, then won stages, deals, line items — the read order of dailyIncentiveFor. */
function seed(opts: {
  direct?: unknown;
  referral?: unknown;
  deals?: unknown[];
  lines?: unknown[];
  reports?: unknown[];
}) {
  __mock.setDefault('incentive_slab_plans', (chain) => {
    const kind = chain.eqs['kind'];
    if (kind === 'direct') return { data: opts.direct === undefined ? [DIRECT_PLAN] : (opts.direct ? [opts.direct] : []) };
    if (kind === 'referral') return { data: opts.referral === undefined ? [REFERRAL_PLAN] : (opts.referral ? [opts.referral] : []) };
    return { data: [] };
  });
  __mock.setDefault('crm_deal_stages', { data: [{ id: 'stage-won' }] });
  __mock.setDefault('crm_deals', { data: opts.deals ?? [] });
  __mock.setDefault('crm_deal_line_items', { data: opts.lines ?? [] });
  __mock.setDefault('users', { data: opts.reports ?? [] });
}

const wonDeal = (id: string, owner: string, day: string | null = DAY, extra: Record<string, unknown> = {}) => ({
  id, owner_id: owner, status: 'won', stage_id: null, product_id: null,
  actual_close_date: day, close_date: null, ...extra,
});
const line = (dealId: string, quantity: number, productId: string = PRODUCT) => ({
  deal_id: dealId, product_id: productId, quantity,
});

beforeEach(() => __mock.reset());

describe('plan resolution', () => {
  it("prefers the client's own plan over an org-wide default", async () => {
    const orgWide = { ...DIRECT_PLAN, id: 'plan-org', client_id: null, effective_from: '2026-01-01' };
    __mock.setDefault('incentive_slab_plans', { data: [orgWide, DIRECT_PLAN] });
    const plan = await svc.activeSlabPlan(ORG, CLIENT, 'direct', DAY);
    expect(plan?.id).toBe('plan-direct');
  });

  it('takes the latest effective_from among a client\'s own plans', async () => {
    const older = { ...DIRECT_PLAN, id: 'plan-old', effective_from: '2026-06-01' };
    __mock.setDefault('incentive_slab_plans', { data: [older, DIRECT_PLAN] });
    const plan = await svc.activeSlabPlan(ORG, CLIENT, 'direct', DAY);
    expect(plan?.id).toBe('plan-direct');
  });

  it('scopes the lookup to the org and never asks for a future plan', async () => {
    __mock.setDefault('incentive_slab_plans', { data: [DIRECT_PLAN] });
    await svc.activeSlabPlan(ORG, CLIENT, 'direct', DAY);
    const chain = __mock.chainsFor('incentive_slab_plans')[0]!;
    expect(chain.eqs['org_id']).toBe(ORG);
    expect(chain.eqs['is_active']).toBe(true);
    expect(chain.ors.some((o) => o.includes(`client_id.eq.${CLIENT}`))).toBe(true);
    expect(chain.ops.some((o) => o.method === 'lte' && o.args[0] === 'effective_from' && o.args[1] === DAY)).toBe(true);
  });

  it('returns null, not an error, when the table has not been migrated', async () => {
    __mock.setDefault('incentive_slab_plans', { error: { message: 'relation "incentive_slab_plans" does not exist', code: '42P01' } });
    await expect(svc.activeSlabPlan(ORG, CLIENT, 'direct', DAY)).resolves.toBeNull();
  });

  it('recognises the not-migrated error', () => {
    expect(svc.isMissingSlabSchema({ code: '42P01' })).toBe(true);
    expect(svc.isMissingSlabSchema({ message: 'relation "incentive_slab_plans" does not exist' })).toBe(true);
    expect(svc.isMissingSlabSchema({ message: 'some other failure' })).toBe(false);
  });
});

describe('counting units off won deals', () => {
  it('sums line-item quantity for the plan product, per owner', async () => {
    seed({
      deals: [wonDeal('d1', 'mr-1'), wonDeal('d2', 'mr-1'), wonDeal('d3', 'mr-2')],
      lines: [line('d1', 2), line('d2', 3), line('d3', 5)],
    });
    const counts = await svc.unitsWonOn(ORG, CLIENT, DIRECT_PLAN as never, DAY);
    expect(counts.byUser.get('mr-1')).toBe(5);
    expect(counts.byUser.get('mr-2')).toBe(5);
  });

  it('ignores lines for a different product', async () => {
    seed({ deals: [wonDeal('d1', 'mr-1')], lines: [line('d1', 4, 'prod-bodymap360')] });
    const counts = await svc.unitsWonOn(ORG, CLIENT, DIRECT_PLAN as never, DAY);
    expect(counts.byUser.get('mr-1')).toBeUndefined();
  });

  it('counts a deal on a different day as nothing', async () => {
    seed({ deals: [wonDeal('d1', 'mr-1', '2026-11-30')], lines: [line('d1', 9)] });
    const counts = await svc.unitsWonOn(ORG, CLIENT, DIRECT_PLAN as never, DAY);
    expect(counts.byUser.size).toBe(0);
  });

  it('counts a deal won by stage_type as well as by status', async () => {
    seed({
      deals: [{ ...wonDeal('d1', 'mr-1'), status: 'open', stage_id: 'stage-won' }],
      lines: [line('d1', 2)],
    });
    const counts = await svc.unitsWonOn(ORG, CLIENT, DIRECT_PLAN as never, DAY);
    expect(counts.byUser.get('mr-1')).toBe(2);
  });

  it('does not count an open deal', async () => {
    seed({ deals: [{ ...wonDeal('d1', 'mr-1'), status: 'open', stage_id: 'stage-open' }], lines: [line('d1', 7)] });
    const counts = await svc.unitsWonOn(ORG, CLIENT, DIRECT_PLAN as never, DAY);
    expect(counts.byUser.size).toBe(0);
  });

  it('treats a lineless deal against the plan product as one unit', async () => {
    seed({ deals: [wonDeal('d1', 'mr-1', DAY, { product_id: PRODUCT })], lines: [] });
    const counts = await svc.unitsWonOn(ORG, CLIENT, DIRECT_PLAN as never, DAY);
    expect(counts.byUser.get('mr-1')).toBe(1);
  });

  it('falls back to close_date when actual_close_date is absent', async () => {
    seed({
      deals: [{ ...wonDeal('d1', 'mr-1', null), close_date: DAY }],
      lines: [line('d1', 3)],
    });
    const counts = await svc.unitsWonOn(ORG, CLIENT, DIRECT_PLAN as never, DAY);
    expect(counts.byUser.get('mr-1')).toBe(3);
  });

  it('reports an undated won deal instead of silently dropping it', async () => {
    seed({ deals: [wonDeal('d1', 'mr-1', null)], lines: [line('d1', 3)] });
    const counts = await svc.unitsWonOn(ORG, CLIENT, DIRECT_PLAN as never, DAY);
    expect(counts.byUser.size).toBe(0);
    expect(counts.undatedWonDeals).toBe(1);
  });

  it('scopes deals to the client and excludes soft-deleted rows', async () => {
    seed({ deals: [], lines: [] });
    await svc.unitsWonOn(ORG, CLIENT, DIRECT_PLAN as never, DAY);
    const chain = __mock.chainsFor('crm_deals')[0]!;
    expect(chain.eqs['org_id']).toBe(ORG);
    expect(chain.eqs['client_id']).toBe(CLIENT);
    expect(chain.ops.some((o) => o.method === 'is' && o.args[0] === 'deleted_at' && o.args[1] === null)).toBe(true);
  });

  it('ignores a zero or negative quantity', async () => {
    seed({ deals: [wonDeal('d1', 'mr-1')], lines: [line('d1', 0), line('d1', -3)] });
    const counts = await svc.unitsWonOn(ORG, CLIENT, DIRECT_PLAN as never, DAY);
    expect(counts.byUser.size).toBe(0);
  });
});

describe('who earns referral', () => {
  it('pays an ASM (data_scope team) on each report, rated per report', async () => {
    seed({
      deals: [wonDeal('d1', 'mr-a'), wonDeal('d2', 'mr-b')],
      lines: [line('d1', 3), line('d2', 3)],
      reports: [
        { id: 'mr-a', name: 'MR A', employee_id: 'A1', org_role: { data_scope: 'own' } },
        { id: 'mr-b', name: 'MR B', employee_id: 'B1', org_role: { data_scope: 'own' } },
      ],
    });
    const out = await svc.dailyIncentiveFor({
      orgId: ORG, clientId: CLIENT, userId: 'asm-1', dataScope: 'team', istDay: DAY,
    });
    // Per report: 3 @ 250 = 750, twice. The team-total reading (6 @ 400) would be 2,400.
    expect(out.referral?.total).toBe(1500);
    expect(out.referral?.lines).toHaveLength(2);
    expect(out.total).toBe(1500);          // the ASM sold nothing himself
  });

  it('does NOT pay the Operation Head (data_scope all) any referral', async () => {
    seed({
      deals: [wonDeal('d1', 'mr-a')],
      lines: [line('d1', 10)],
      reports: [{ id: 'mr-a', name: 'MR A', employee_id: null, org_role: { data_scope: 'own' } }],
    });
    const out = await svc.dailyIncentiveFor({
      orgId: ORG, clientId: CLIENT, userId: 'head-1', dataScope: 'all', istDay: DAY,
    });
    expect(out.referral).toBeNull();
    expect(out.total).toBe(0);
  });

  it('does not pay an MR referral even if someone reports to them', async () => {
    seed({
      deals: [wonDeal('d1', 'mr-b')],
      lines: [line('d1', 5)],
      reports: [{ id: 'mr-b', name: 'MR B', employee_id: null, org_role: { data_scope: 'own' } }],
    });
    const out = await svc.dailyIncentiveFor({
      orgId: ORG, clientId: CLIENT, userId: 'mr-a', dataScope: 'own', istDay: DAY,
    });
    expect(out.referral).toBeNull();
  });

  it('pays an ASM their own sales AND their team, added together', async () => {
    seed({
      deals: [wonDeal('d1', 'asm-1'), wonDeal('d2', 'mr-a')],
      lines: [line('d1', 5), line('d2', 10)],
      reports: [{ id: 'mr-a', name: 'MR A', employee_id: null, org_role: { data_scope: 'own' } }],
    });
    const out = await svc.dailyIncentiveFor({
      orgId: ORG, clientId: CLIENT, userId: 'asm-1', dataScope: 'team', istDay: DAY,
    });
    expect(out.direct.amount).toBe(4000);     // 5 @ 800
    expect(out.referral?.total).toBe(4500);   // report's 10 @ 450
    expect(out.total).toBe(8500);
  });

  it('respects eligible_scopes being absent (every tier earns)', async () => {
    seed({
      referral: { ...REFERRAL_PLAN, eligible_scopes: null },
      deals: [wonDeal('d1', 'mr-a')],
      lines: [line('d1', 2)],
      reports: [{ id: 'mr-a', name: 'MR A', employee_id: null, org_role: { data_scope: 'own' } }],
    });
    const out = await svc.dailyIncentiveFor({
      orgId: ORG, clientId: CLIENT, userId: 'head-1', dataScope: 'all', istDay: DAY,
    });
    expect(out.referral?.total).toBe(500);
  });

  it('planCoversScope matches the plan rows', () => {
    expect(svc.planCoversScope(REFERRAL_PLAN as never, 'team')).toBe(true);
    expect(svc.planCoversScope(REFERRAL_PLAN as never, 'all')).toBe(false);
    expect(svc.planCoversScope(REFERRAL_PLAN as never, 'own')).toBe(false);
    expect(svc.planCoversScope(DIRECT_PLAN as never, 'own')).toBe(true);   // no eligible_scopes
  });
});

describe('a tenant with no plan', () => {
  it('reports noPlan rather than a zero that looks like a bad day', async () => {
    seed({ direct: null, referral: null });
    const out = await svc.dailyIncentiveFor({
      orgId: 'org-other', clientId: 'client-other', userId: 'u1', dataScope: 'team', istDay: DAY,
    });
    expect(out.noPlan).toBe(true);
    expect(out.total).toBe(0);
    expect(out.referral).toBeNull();
    expect(out.direct.zeroReason).toBe('no_plan');
  });

  it('never reads a deal when no plan exists', async () => {
    seed({ direct: null, referral: null });
    await svc.dailyIncentiveFor({
      orgId: 'org-other', clientId: 'client-other', userId: 'u1', dataScope: 'own', istDay: DAY,
    });
    expect(__mock.chainsFor('crm_deals')).toHaveLength(0);
  });
});

describe('cancellation needs no reversal', () => {
  it('a deal moved out of won stops counting on the day it was counted', async () => {
    // Won: 5 packages -> Rs 4,000.
    seed({ deals: [wonDeal('d1', 'mr-1')], lines: [line('d1', 5)] });
    const before = await svc.dailyIncentiveFor({
      orgId: ORG, clientId: CLIENT, userId: 'mr-1', dataScope: 'own', istDay: DAY,
    });
    expect(before.direct.amount).toBe(4000);

    // The same deal, now cancelled — the figure is derived, so it just goes.
    __mock.reset();
    seed({ deals: [{ ...wonDeal('d1', 'mr-1'), status: 'lost', stage_id: 'stage-lost' }], lines: [line('d1', 5)] });
    const after = await svc.dailyIncentiveFor({
      orgId: ORG, clientId: CLIENT, userId: 'mr-1', dataScope: 'own', istDay: DAY,
    });
    expect(after.direct.amount).toBe(0);
    expect(after.direct.zeroReason).toBe('no_sales');
  });

  it('dropping below the slab re-prices the whole day downward', async () => {
    // 5 packages at Rs 800 = 4,000. Cancel one deal of 2 -> 3 packages at Rs 500 = 1,500.
    seed({ deals: [wonDeal('d1', 'mr-1'), wonDeal('d2', 'mr-1')], lines: [line('d1', 3), line('d2', 2)] });
    const before = await svc.dailyIncentiveFor({
      orgId: ORG, clientId: CLIENT, userId: 'mr-1', dataScope: 'own', istDay: DAY,
    });
    expect(before.direct).toMatchObject({ qty: 5, ratePerUnit: 800, amount: 4000 });

    __mock.reset();
    seed({
      deals: [wonDeal('d1', 'mr-1'), { ...wonDeal('d2', 'mr-1'), status: 'lost', stage_id: 'stage-lost' }],
      lines: [line('d1', 3), line('d2', 2)],
    });
    const after = await svc.dailyIncentiveFor({
      orgId: ORG, clientId: CLIENT, userId: 'mr-1', dataScope: 'own', istDay: DAY,
    });
    expect(after.direct).toMatchObject({ qty: 3, ratePerUnit: 500, amount: 1500 });
  });
});
