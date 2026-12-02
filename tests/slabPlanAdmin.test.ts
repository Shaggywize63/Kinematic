/**
 * Admin editing of incentive slab plans: slab-table validation, and the rule
 * that a version already in effect is history.
 *
 * The retroactive guard is the part worth pinning hardest. A day's incentive is
 * derived on read from the version in force on that date, so an in-place edit
 * of a live version silently re-prices every past day — money a rep was already
 * shown as earned. These tests fix the shape of that protection so a later
 * refactor cannot quietly drop it.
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
const admin = require('../src/services/incentive/slabPlanAdmin.service') as
  typeof import('../src/services/incentive/slabPlanAdmin.service');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { istDate } = require('../src/services/crm/targetEntries.service') as { istDate: () => string };

const ORG = 'org-1';
const CLIENT = 'client-1';
const USER = 'user-admin';
const PRODUCT = '9bec2415-018e-4746-a909-32f306ca3347';

const GOOD_SLABS = [
  { minQty: 2, maxQty: 4, ratePerUnit: 500 },
  { minQty: 5, maxQty: 9, ratePerUnit: 800 },
  { minQty: 10, maxQty: null, ratePerUnit: 1200 },
];

const today = () => istDate();
const future = () => {
  const d = new Date(Date.now() + 330 * 60000 + 7 * 86400000);
  return d.toISOString().slice(0, 10);
};
const past = () => {
  const d = new Date(Date.now() + 330 * 60000 - 7 * 86400000);
  return d.toISOString().slice(0, 10);
};

const input = (over: Record<string, unknown> = {}) => ({
  name: 'Allermap360 — direct',
  kind: 'direct' as const,
  product_id: PRODUCT,
  unit_label: 'package',
  slabs: GOOD_SLABS,
  eligible_scopes: null,
  effective_from: future(),
  ...over,
});

beforeEach(() => __mock.reset());

describe('slab-table validation', () => {
  it('accepts the published Allermap360 table', () => {
    expect(admin.validateSlabs(GOOD_SLABS)).toBeNull();
  });

  it('rejects a slab that ends before it starts', () => {
    const msg = admin.validateSlabs([{ minQty: 5, maxQty: 2, ratePerUnit: 500 }]);
    expect(msg).toMatch(/cannot end/i);
  });

  it('rejects overlapping slabs', () => {
    const msg = admin.validateSlabs([
      { minQty: 2, maxQty: 6, ratePerUnit: 500 },
      { minQty: 5, maxQty: 9, ratePerUnit: 800 },
    ]);
    expect(msg).toMatch(/overlap/i);
  });

  it('rejects a gap that would quietly pay nothing', () => {
    const msg = admin.validateSlabs([
      { minQty: 2, maxQty: 3, ratePerUnit: 500 },
      { minQty: 6, maxQty: null, ratePerUnit: 800 },
    ]);
    expect(msg).toMatch(/Nothing is paid for 4/);
  });

  it('rejects two open-ended slabs', () => {
    const msg = admin.validateSlabs([
      { minQty: 2, maxQty: null, ratePerUnit: 500 },
      { minQty: 10, maxQty: null, ratePerUnit: 1200 },
    ]);
    expect(msg).toMatch(/Only one slab can be open-ended/i);
  });

  it('rejects an open-ended slab that is not the highest', () => {
    const msg = admin.validateSlabs([
      { minQty: 2, maxQty: null, ratePerUnit: 500 },
      { minQty: 10, maxQty: 20, ratePerUnit: 1200 },
    ]);
    expect(msg).toMatch(/must be the highest/i);
  });

  it('accepts a single open-ended slab, and one starting above 1', () => {
    expect(admin.validateSlabs([{ minQty: 2, maxQty: null, ratePerUnit: 500 }])).toBeNull();
  });

  it('does not rely on the caller sorting the rows', () => {
    const shuffled = [GOOD_SLABS[2], GOOD_SLABS[0], GOOD_SLABS[1]] as typeof GOOD_SLABS;
    expect(admin.validateSlabs(shuffled)).toBeNull();
  });
});

describe('the input schema', () => {
  it('requires a name, a kind and at least one slab', () => {
    expect(admin.planInputSchema.safeParse({}).success).toBe(false);
    expect(admin.planInputSchema.safeParse(input({ name: '' })).success).toBe(false);
    expect(admin.planInputSchema.safeParse(input({ slabs: [] })).success).toBe(false);
    expect(admin.planInputSchema.safeParse(input({ kind: 'bonus' })).success).toBe(false);
  });

  it('requires an IST date, not a timestamp', () => {
    expect(admin.planInputSchema.safeParse(input({ effective_from: '2026-12-01' })).success).toBe(true);
    expect(admin.planInputSchema.safeParse(input({ effective_from: '2026-12-01T00:00:00Z' })).success).toBe(false);
  });

  it('refuses a negative or absurd rate, and a fractional quantity', () => {
    expect(admin.planInputSchema.safeParse(input({ slabs: [{ minQty: 2, maxQty: 4, ratePerUnit: -1 }] })).success).toBe(false);
    expect(admin.planInputSchema.safeParse(input({ slabs: [{ minQty: 2, maxQty: 4, ratePerUnit: 9e9 }] })).success).toBe(false);
    expect(admin.planInputSchema.safeParse(input({ slabs: [{ minQty: 2.5, maxQty: 4, ratePerUnit: 500 }] })).success).toBe(false);
  });

  it('accepts only real data scopes in eligible_scopes', () => {
    expect(admin.planInputSchema.safeParse(input({ eligible_scopes: ['team'] })).success).toBe(true);
    expect(admin.planInputSchema.safeParse(input({ eligible_scopes: ['manager'] })).success).toBe(false);
  });
});

describe('creating a version', () => {
  it('stores the slabs sorted, with the author', async () => {
    __mock.setDefault('crm_products', { data: [{ id: PRODUCT }] });
    __mock.setDefault('incentive_slab_plans', { data: { id: 'v1', effective_from: future() } });

    const r = await admin.createPlanVersion({
      orgId: ORG, clientId: CLIENT, userId: USER,
      input: input({ slabs: [GOOD_SLABS[2], GOOD_SLABS[0], GOOD_SLABS[1]] as never }),
    });
    expect(r.error).toBeUndefined();

    const insert = __mock.chainsFor('incentive_slab_plans')
      .flatMap((c) => c.ops).find((o) => o.method === 'insert')!.args[0] as Record<string, any>;
    expect(insert.slabs.map((s: any) => s.minQty)).toEqual([2, 5, 10]);
    expect(insert.created_by).toBe(USER);
    expect(insert.org_id).toBe(ORG);
    expect(insert.client_id).toBe(CLIENT);
    expect(insert.is_active).toBe(true);
  });

  it('refuses a product the client does not have', async () => {
    __mock.setDefault('crm_products', { data: [] });
    const r = await admin.createPlanVersion({ orgId: ORG, clientId: CLIENT, userId: USER, input: input() });
    expect(r.error).toMatch(/does not exist for this client/i);
  });

  it('refuses a bad slab table before touching the database', async () => {
    const r = await admin.createPlanVersion({
      orgId: ORG, clientId: CLIENT, userId: USER,
      input: input({ slabs: [{ minQty: 2, maxQty: 6, ratePerUnit: 500 }, { minQty: 5, maxQty: 9, ratePerUnit: 800 }] }),
    });
    expect(r.error).toMatch(/overlap/i);
    expect(__mock.chainsFor('incentive_slab_plans')).toHaveLength(0);
  });

  it('turns the one-per-day index into a readable message', async () => {
    __mock.setDefault('crm_products', { data: [{ id: PRODUCT }] });
    __mock.setDefault('incentive_slab_plans', {
      error: { message: 'duplicate key value violates unique constraint "incentive_slab_plans_one_per_day_idx"' },
    });
    const r = await admin.createPlanVersion({ orgId: ORG, clientId: CLIENT, userId: USER, input: input() });
    expect(r.error).toMatch(/already starts on/i);
  });

  it('flags a back-dated creation as retroactive', async () => {
    __mock.setDefault('crm_products', { data: [{ id: PRODUCT }] });
    __mock.setDefault('incentive_slab_plans', { data: { id: 'v1' } });
    const r = await admin.createPlanVersion({
      orgId: ORG, clientId: CLIENT, userId: USER, input: input({ effective_from: past() }),
    });
    expect(r.retroactiveFrom).toBe(past());
  });

  it('does not flag a future version as retroactive', async () => {
    __mock.setDefault('crm_products', { data: [{ id: PRODUCT }] });
    __mock.setDefault('incentive_slab_plans', { data: { id: 'v1' } });
    const r = await admin.createPlanVersion({ orgId: ORG, clientId: CLIENT, userId: USER, input: input() });
    expect(r.retroactiveFrom).toBeUndefined();
  });
});

describe('history is immutable unless the admin says otherwise', () => {
  const existing = (effectiveFrom: string) => ({
    data: { id: 'v1', org_id: ORG, client_id: CLIENT, kind: 'direct', effective_from: effectiveFrom, is_active: true },
  });

  it('edits a future-dated version freely', async () => {
    __mock.queue('incentive_slab_plans', existing(future()));
    __mock.setDefault('crm_products', { data: [{ id: PRODUCT }] });
    __mock.queue('incentive_slab_plans', { data: { id: 'v1', effective_from: future() } });

    const r = await admin.updatePlanVersion({
      orgId: ORG, clientId: CLIENT, userId: USER, id: 'v1', input: input(),
    });
    expect(r.error).toBeUndefined();
    expect(r.retroactiveFrom).toBeUndefined();
  });

  it('refuses to edit a version already in effect', async () => {
    __mock.queue('incentive_slab_plans', existing(past()));
    const r = await admin.updatePlanVersion({
      orgId: ORG, clientId: CLIENT, userId: USER, id: 'v1', input: input({ effective_from: past() }),
    });
    expect(r.error).toMatch(/already applied from/i);
    expect(r.error).toMatch(/new version from a future date/i);
    // Nothing was written.
    const wrote = __mock.chainsFor('incentive_slab_plans').some((c) => c.ops.some((o) => o.method === 'update'));
    expect(wrote).toBe(false);
  });

  it('refuses a version in effect TODAY — today has already been shown to reps', async () => {
    __mock.queue('incentive_slab_plans', existing(today()));
    const r = await admin.updatePlanVersion({
      orgId: ORG, clientId: CLIENT, userId: USER, id: 'v1', input: input({ effective_from: today() }),
    });
    expect(r.error).toMatch(/already applied from/i);
  });

  it('refuses back-dating a future version into the past without confirmation', async () => {
    __mock.queue('incentive_slab_plans', existing(future()));
    const r = await admin.updatePlanVersion({
      orgId: ORG, clientId: CLIENT, userId: USER, id: 'v1', input: input({ effective_from: past() }),
    });
    expect(r.error).toMatch(/already applied|would alter/i);
  });

  it('allows a retroactive edit when explicitly confirmed, and reports the day it moves from', async () => {
    __mock.queue('incentive_slab_plans', existing(past()));
    __mock.setDefault('crm_products', { data: [{ id: PRODUCT }] });
    __mock.queue('incentive_slab_plans', { data: { id: 'v1', effective_from: past() } });

    const r = await admin.updatePlanVersion({
      orgId: ORG, clientId: CLIENT, userId: USER, id: 'v1',
      input: input({ effective_from: past() }), allowRetroactive: true,
    });
    expect(r.error).toBeUndefined();
    expect(r.retroactiveFrom).toBe(past());
  });

  it('refuses to remove a version in effect, and suggests a zero-rate version', async () => {
    __mock.queue('incentive_slab_plans', existing(past()));
    const r = await admin.deactivatePlanVersion({ orgId: ORG, clientId: CLIENT, userId: USER, id: 'v1' });
    expect(r.error).toMatch(/zero rate/i);
  });

  it('removes a future-dated version without complaint', async () => {
    __mock.queue('incentive_slab_plans', existing(future()));
    __mock.queue('incentive_slab_plans', { data: { id: 'v1', is_active: false } });
    const r = await admin.deactivatePlanVersion({ orgId: ORG, clientId: CLIENT, userId: USER, id: 'v1' });
    expect(r.error).toBeUndefined();
    expect(r.retroactiveFrom).toBeUndefined();
  });
});

describe('scope: whose plan is it', () => {
  it("refuses another client's version", async () => {
    __mock.queue('incentive_slab_plans', {
      data: { id: 'v1', org_id: ORG, client_id: 'client-other', kind: 'direct', effective_from: future(), is_active: true },
    });
    const r = await admin.updatePlanVersion({
      orgId: ORG, clientId: CLIENT, userId: USER, id: 'v1', input: input(),
    });
    expect(r.error).toMatch(/another client/i);
  });

  it('refuses a client admin editing the org-wide default', async () => {
    __mock.queue('incentive_slab_plans', {
      data: { id: 'v1', org_id: ORG, client_id: null, kind: 'direct', effective_from: future(), is_active: true },
    });
    const r = await admin.updatePlanVersion({
      orgId: ORG, clientId: CLIENT, userId: USER, id: 'v1', input: input(),
    });
    expect(r.error).toMatch(/organisation-wide default/i);
  });

  it('refuses an already-removed version', async () => {
    __mock.queue('incentive_slab_plans', {
      data: { id: 'v1', org_id: ORG, client_id: CLIENT, kind: 'direct', effective_from: future(), is_active: false },
    });
    const r = await admin.updatePlanVersion({
      orgId: ORG, clientId: CLIENT, userId: USER, id: 'v1', input: input(),
    });
    expect(r.error).toMatch(/already been removed/i);
  });

  it('scopes the lookup to the org', async () => {
    __mock.setDefault('incentive_slab_plans', { data: null });
    await admin.updatePlanVersion({ orgId: ORG, clientId: CLIENT, userId: USER, id: 'v1', input: input() });
    const chain = __mock.chainsFor('incentive_slab_plans')[0]!;
    expect(chain.eqs['org_id']).toBe(ORG);
    expect(chain.eqs['id']).toBe('v1');
  });
});

describe('listing versions', () => {
  it('marks which version today resolves to, and which are in effect', async () => {
    const rows = [
      { id: 'old', kind: 'direct', client_id: CLIENT, effective_from: past(), is_active: true },
      { id: 'live', kind: 'direct', client_id: CLIENT, effective_from: today(), is_active: true },
      { id: 'planned', kind: 'direct', client_id: CLIENT, effective_from: future(), is_active: true },
    ];
    __mock.setDefault('incentive_slab_plans', { data: rows });

    const r = await admin.listPlanVersions(ORG, CLIENT);
    expect('versions' in r).toBe(true);
    const versions = (r as { versions: any[] }).versions;

    const byId = new Map(versions.map((v) => [v.id, v]));
    // Today resolves to the newest version not in the future — not the planned one.
    expect(byId.get('live')!.is_current).toBe(true);
    expect(byId.get('old')!.is_current).toBe(false);
    expect(byId.get('planned')!.is_current).toBe(false);

    expect(byId.get('old')!.in_effect).toBe(true);
    expect(byId.get('live')!.in_effect).toBe(true);
    expect(byId.get('planned')!.in_effect).toBe(false);
  });

  it("prefers a client's own version over an org-wide default for `is_current`", async () => {
    __mock.setDefault('incentive_slab_plans', { data: [
      { id: 'org-default', kind: 'direct', client_id: null, effective_from: today(), is_active: true },
      { id: 'client-own', kind: 'direct', client_id: CLIENT, effective_from: past(), is_active: true },
    ] });
    const r = await admin.listPlanVersions(ORG, CLIENT);
    const versions = (r as { versions: any[] }).versions;
    expect(versions.find((v) => v.id === 'client-own')!.is_current).toBe(true);
    expect(versions.find((v) => v.id === 'org-default')!.is_current).toBe(false);
  });

  it('newest first within a kind', async () => {
    __mock.setDefault('incentive_slab_plans', { data: [
      { id: 'a', kind: 'direct', client_id: CLIENT, effective_from: '2026-01-01', is_active: true },
      { id: 'b', kind: 'direct', client_id: CLIENT, effective_from: '2026-06-01', is_active: true },
    ] });
    const r = await admin.listPlanVersions(ORG, CLIENT);
    const ids = (r as { versions: any[] }).versions.filter((v) => v.kind === 'direct').map((v) => v.id);
    expect(ids).toEqual(['b', 'a']);
  });
});

describe('isInEffect', () => {
  it('counts today as in effect', () => {
    expect(admin.isInEffect('2026-12-01', '2026-12-01')).toBe(true);
    expect(admin.isInEffect('2026-11-30', '2026-12-01')).toBe(true);
    expect(admin.isInEffect('2026-12-02', '2026-12-01')).toBe(false);
  });
});
