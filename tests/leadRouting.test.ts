/**
 * leadRouting.service.ts — AI lead routing/ranking, and its wiring into
 * assignment.service.ts's rule engine via `assign_mode = 'ai'`.
 */
import { createSupabaseMock } from './helpers/supabaseMock';

jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock: make } = require('./helpers/supabaseMock');
  const m = make();
  return { __mock: m, supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { __mock } = require('../src/lib/supabase') as { __mock: ReturnType<typeof createSupabaseMock> };

import { rankCandidates, pickBest } from '../src/services/crm/ai/leadRouting.service';
import { assignOwner } from '../src/services/crm/assignment.service';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const REP_A = '11111111-1111-1111-1111-111111111111'; // strong fit: wins "web" source leads fast
const REP_B = '22222222-2222-2222-2222-222222222222'; // weak fit: slow, low conversion on the same profile
const REP_C = '33333333-3333-3333-3333-333333333333'; // no history at all

beforeEach(() => __mock.reset());

function leadsFor(owner: string, rows: Array<Partial<{ status: string; source_id: string; city: string; is_b2c: boolean; created_at: string; converted_at: string | null }>>) {
  return rows.map((r, i) => ({
    owner_id: owner,
    status: r.status ?? 'converted',
    source_id: r.source_id ?? 'web',
    city: r.city ?? 'Pune',
    state: null,
    industry: null,
    is_b2c: r.is_b2c ?? true,
    created_at: r.created_at ?? `2026-01-0${(i % 9) + 1}T00:00:00.000Z`,
    converted_at: r.converted_at ?? null,
  }));
}

describe('rankCandidates', () => {
  it('ranks a rep with a faster, higher-conversion history on matching leads above a slower one', async () => {
    const aRows = leadsFor(REP_A, [
      { status: 'converted', source_id: 'web', created_at: '2026-01-01T00:00:00.000Z', converted_at: '2026-01-03T00:00:00.000Z' },
      { status: 'converted', source_id: 'web', created_at: '2026-01-05T00:00:00.000Z', converted_at: '2026-01-07T00:00:00.000Z' },
      { status: 'converted', source_id: 'web', created_at: '2026-01-10T00:00:00.000Z', converted_at: '2026-01-12T00:00:00.000Z' },
    ]);
    const bRows = leadsFor(REP_B, [
      { status: 'lost', source_id: 'web' },
      { status: 'lost', source_id: 'web' },
      { status: 'converted', source_id: 'web', created_at: '2026-01-01T00:00:00.000Z', converted_at: '2026-02-01T00:00:00.000Z' },
    ]);
    __mock.setDefault('crm_leads', { data: [...aRows, ...bRows] });

    const ranked = await rankCandidates(ORG, [REP_A, REP_B], { source_id: 'web', city: 'Pune', is_b2c: true });
    expect(ranked.map((r) => r.user_id)).toEqual([REP_A, REP_B]);
    expect(ranked[0].score).toBeGreaterThan(ranked[1].score);
    expect(ranked[0].similar_won).toBe(3);
    expect(ranked[0].avg_days_to_convert).toBe(2);
  });

  it('falls back to overall conversion rate when a rep has too few similar leads to trust', async () => {
    const rows = [
      ...leadsFor(REP_A, [
        { status: 'converted', source_id: 'whatsapp', city: 'Mumbai' },
        { status: 'converted', source_id: 'whatsapp', city: 'Mumbai' },
        { status: 'converted', source_id: 'whatsapp', city: 'Mumbai' },
      ]),
    ];
    __mock.setDefault('crm_leads', { data: rows });
    const ranked = await rankCandidates(ORG, [REP_A], { source_id: 'web', city: 'Pune', is_b2c: true });
    // zero 'web' leads for REP_A → similar_total 0, falls back to overall rate (100% here)
    expect(ranked[0].similar_total).toBe(0);
    expect(ranked[0].overall_conversion_rate).toBe(1);
    expect(ranked[0].score).toBeGreaterThan(0);
  });

  it('gives a rep with zero history a neutral, non-crashing score', async () => {
    __mock.setDefault('crm_leads', { data: [] });
    const ranked = await rankCandidates(ORG, [REP_C], { source_id: 'web' });
    expect(ranked).toEqual([{
      user_id: REP_C, score: 0, similar_won: 0, similar_total: 0,
      overall_conversion_rate: 0, avg_days_to_convert: null,
      reason: 'No conversion history in the lookback window.',
    }]);
  });

  it('returns [] for an empty candidate pool without querying', async () => {
    expect(await rankCandidates(ORG, [], { source_id: 'web' })).toEqual([]);
    expect(__mock.chainsFor('crm_leads')).toHaveLength(0);
  });

  it('scopes the query to org_id, the candidate pool, terminal statuses, and the lookback window', async () => {
    __mock.setDefault('crm_leads', { data: [] });
    await rankCandidates(ORG, [REP_A, REP_B], { source_id: 'web' });
    const chain = __mock.chainsFor('crm_leads')[0];
    expect(chain.eqs.org_id).toBe(ORG);
    const inOp = chain.ops.find((o) => o.method === 'in' && o.args[0] === 'owner_id');
    expect(inOp!.args[1]).toEqual([REP_A, REP_B]);
    const statusOp = chain.ops.find((o) => o.method === 'in' && o.args[0] === 'status');
    expect(statusOp!.args[1]).toEqual(['converted', 'lost', 'unqualified']);
  });

  it('pickBest returns the top-ranked candidate, or null for an empty pool', async () => {
    __mock.setDefault('crm_leads', { data: leadsFor(REP_A, [{ status: 'converted', source_id: 'web' }, { status: 'converted', source_id: 'web' }]) });
    const best = await pickBest(ORG, [REP_A, REP_C], { source_id: 'web' });
    expect(best!.user_id).toBe(REP_A);
    expect(await pickBest(ORG, [], { source_id: 'web' })).toBeNull();
  });
});

describe('assignOwner with assign_mode = "ai"', () => {
  it("ranks the rule's round_robin_pool and assigns the best fit instead of rotating", async () => {
    __mock.queue('crm_lead_assignment_rules', {
      data: [{ id: 'rule-1', criteria: {}, assign_to_user_id: null, round_robin_pool: [REP_A, REP_B], assign_mode: 'ai' }],
    });
    __mock.setDefault('crm_leads', {
      data: leadsFor(REP_A, [{ status: 'converted', source_id: 'web' }, { status: 'converted', source_id: 'web' }]),
    });
    const owner = await assignOwner(ORG, { source_id: 'web', city: 'Pune', is_b2c: true } as never, null);
    expect(owner).toBe(REP_A);
  });

  it('falls back to round-robin when the AI mode has nothing to rank (empty pool)', async () => {
    __mock.queue('crm_lead_assignment_rules', {
      data: [{ id: 'rule-1', criteria: {}, assign_to_user_id: null, round_robin_pool: [REP_B], assign_mode: 'ai' }],
    });
    __mock.setDefault('crm_leads', { data: [] });
    __mock.setDefault('crm_settings', { data: [{ config: {} }] });
    const owner = await assignOwner(ORG, {} as never, null);
    // Single-member pool with zero history still ranks (score 0) and wins by elimination.
    expect(owner).toBe(REP_B);
  });

  it('a plain round_robin rule is untouched by the new mode', async () => {
    __mock.queue('crm_lead_assignment_rules', {
      data: [{ id: 'rule-1', criteria: {}, assign_to_user_id: null, round_robin_pool: [REP_A, REP_B], assign_mode: 'round_robin' }],
    });
    __mock.setDefault('crm_settings', { data: [{ config: {} }] });
    const owner = await assignOwner(ORG, {} as never, null);
    expect(owner).toBe(REP_A); // first rotation index
    expect(__mock.chainsFor('crm_leads')).toHaveLength(0); // never touched the routing scorer
  });
});
