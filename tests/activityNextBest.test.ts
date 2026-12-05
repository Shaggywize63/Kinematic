/**
 * Next-best-activity ranking (activityNextBest.service.ts) — deterministic urgency scoring, no AI call.
 *
 * Covers: overdue-ness outranks a merely-upcoming activity; a hot linked lead and a big linked deal
 * each add to the score (and a LOST deal's value does not); an explicit `urgent` priority outranks
 * everything; the per-user scope (owner_id OR assigned_to) and client scoping are applied to the
 * activities query; an empty worklist returns [].
 */
import { createSupabaseMock } from './helpers/supabaseMock';

jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock: make } = require('./helpers/supabaseMock');
  const m = make();
  return { __mock: m, supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { __mock } = require('../src/lib/supabase') as { __mock: ReturnType<typeof createSupabaseMock> };
import { rankActivities } from '../src/services/crm/activityNextBest.service';

const ORG = '00000000-0000-0000-0000-0000000000aa';
const USER = '33333333-3333-3333-3333-333333333333';
const LEAD = '11111111-1111-1111-1111-111111111111';
const DEAL = '22222222-2222-2222-2222-222222222222';
const NOW = Date.now();
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
const hoursFromNow = (h: number) => new Date(NOW + h * 3_600_000).toISOString();

const act = (o: Record<string, unknown> = {}) => ({
  id: 'a1', type: 'call', subject: 'Untitled', status: 'open', priority: null,
  lead_id: null, deal_id: null, owner_id: USER, assigned_to: null, due_at: null, ...o,
});

beforeEach(() => {
  __mock.reset();
  __mock.setDefault('crm_leads', { data: [] });
  __mock.setDefault('crm_deals', { data: [] });
});

describe('rankActivities', () => {
  it('returns [] with no open activities', async () => {
    __mock.setDefault('crm_activities', { data: [] });
    const out = await rankActivities({ org_id: ORG, user_id: USER, client_id: null });
    expect(out).toEqual([]);
  });

  it('ranks an overdue activity above one merely due in the future', async () => {
    __mock.setDefault('crm_activities', {
      data: [
        act({ id: 'future', due_at: hoursFromNow(48) }),
        act({ id: 'overdue', due_at: hoursAgo(50) }),
      ],
    });
    const out = await rankActivities({ org_id: ORG, user_id: USER, client_id: null });
    expect(out[0].activity.id).toBe('overdue');
    expect(out[0].reason).toMatch(/overdue/);
    expect(out[0].score).toBeGreaterThan(out[1].score);
  });

  it('boosts an activity linked to a hot lead', async () => {
    __mock.setDefault('crm_activities', {
      data: [
        act({ id: 'plain' }),
        act({ id: 'hot', lead_id: LEAD }),
      ],
    });
    __mock.setDefault('crm_leads', { data: [{ id: LEAD, score: 85 }] });
    const out = await rankActivities({ org_id: ORG, user_id: USER, client_id: null });
    const hot = out.find((r) => r.activity.id === 'hot')!;
    const plain = out.find((r) => r.activity.id === 'plain')!;
    expect(hot.score).toBeGreaterThan(plain.score);
    expect(hot.reason).toMatch(/hot lead/);
  });

  it('boosts an activity linked to a big deal, but not when that deal is lost', async () => {
    __mock.setDefault('crm_activities', {
      data: [
        act({ id: 'open-deal', deal_id: DEAL }),
        act({ id: 'lost-deal', deal_id: 'deal-lost' }),
      ],
    });
    __mock.setDefault('crm_deals', {
      data: [
        { id: DEAL, amount: 500000, status: 'open' },
        { id: 'deal-lost', amount: 500000, status: 'lost' },
      ],
    });
    const out = await rankActivities({ org_id: ORG, user_id: USER, client_id: null });
    const open = out.find((r) => r.activity.id === 'open-deal')!;
    const lost = out.find((r) => r.activity.id === 'lost-deal')!;
    expect(open.score).toBeGreaterThan(lost.score);
    expect(open.reason).toMatch(/deal/);
    expect(lost.reason).not.toMatch(/deal/);
  });

  it('an explicit urgent priority outranks an untagged overdue activity', async () => {
    __mock.setDefault('crm_activities', {
      data: [
        act({ id: 'overdue-plain', due_at: hoursAgo(10) }),
        act({ id: 'urgent-fresh', priority: 'urgent' }),
      ],
    });
    const out = await rankActivities({ org_id: ORG, user_id: USER, client_id: null });
    expect(out[0].activity.id).toBe('urgent-fresh');
    expect(out[0].reason).toMatch(/urgent/);
  });

  it('scopes to the caller (owner_id OR assigned_to) unless teamWide, and applies client scoping', async () => {
    __mock.setDefault('crm_activities', { data: [act()] });
    await rankActivities({ org_id: ORG, user_id: USER, client_id: 'client-1' });
    const chain = __mock.chainsFor('crm_activities')[0];
    expect(chain.eqs.org_id).toBe(ORG);
    expect(chain.eqs.client_id).toBe('client-1');
    expect(chain.ors.some((o) => o.includes(`owner_id.eq.${USER}`) && o.includes(`assigned_to.eq.${USER}`))).toBe(true);

    __mock.reset();
    __mock.setDefault('crm_activities', { data: [act()] });
    __mock.setDefault('crm_leads', { data: [] });
    __mock.setDefault('crm_deals', { data: [] });
    await rankActivities({ org_id: ORG, user_id: USER, client_id: null, teamWide: true });
    const teamChain = __mock.chainsFor('crm_activities')[0];
    expect(teamChain.ors.length).toBe(0);
  });

  it('caps the result at `limit`', async () => {
    __mock.setDefault('crm_activities', {
      data: Array.from({ length: 10 }, (_, i) => act({ id: `a${i}` })),
    });
    const out = await rankActivities({ org_id: ORG, user_id: USER, client_id: null, limit: 3 });
    expect(out).toHaveLength(3);
  });
});
