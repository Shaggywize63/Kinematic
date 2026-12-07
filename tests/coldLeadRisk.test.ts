/**
 * coldLeadRisk.service.ts — cold-lead / ghosting-risk prediction (Module 3).
 */
import { createSupabaseMock } from './helpers/supabaseMock';

jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock: make } = require('./helpers/supabaseMock');
  const m = make();
  return { __mock: m, supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { __mock } = require('../src/lib/supabase') as { __mock: ReturnType<typeof createSupabaseMock> };

import { computeGhostRiskForLead, recomputeGhostRiskBatch } from '../src/services/crm/ai/coldLeadRisk.service';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ORG_2 = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const LEAD = 'lead-1';
const DAY = 86_400_000;
const nowIso = () => new Date().toISOString();
const daysAgoIso = (d: number) => new Date(Date.now() - d * DAY).toISOString();

beforeEach(() => __mock.reset());

describe('computeGhostRiskForLead', () => {
  it('returns null when the lead is not found', async () => {
    __mock.queue('crm_leads', { data: null }); // lead lookup
    expect(await computeGhostRiskForLead(ORG, LEAD)).toBeNull();
  });

  it('scores a long-silent lead high when similar closed leads mostly went cold from no response', async () => {
    const lead = {
      id: LEAD, source_id: 'web', city: 'Pune', state: null, industry: null, is_b2c: true,
      created_at: daysAgoIso(40), last_activity_at: daysAgoIso(30),
    };
    const closed = [
      { source_id: 'web', city: 'Pune', state: null, industry: null, is_b2c: true, lost_reason: 'No response after 3 follow-ups' },
      { source_id: 'web', city: 'Pune', state: null, industry: null, is_b2c: true, lost_reason: 'Stopped responding to calls' },
      { source_id: 'web', city: 'Pune', state: null, industry: null, is_b2c: true, lost_reason: 'Went with a competitor' },
    ];
    const activeOpenLeads = [
      { last_activity_at: daysAgoIso(2) },
      { last_activity_at: daysAgoIso(3) },
      { last_activity_at: daysAgoIso(4) },
    ];
    __mock.queue('crm_leads', { data: lead });          // lead lookup
    __mock.queue('crm_leads', { data: closed });        // fetchClosedLeads
    __mock.queue('crm_leads', { data: activeOpenLeads }); // medianActiveAge
    __mock.setDefault('crm_leads', { data: [], error: null });

    const r = await computeGhostRiskForLead(ORG, LEAD);
    expect(r).not.toBeNull();
    expect(r!.lead_id).toBe(LEAD);
    expect(r!.similar_closed).toBe(3);
    expect(r!.similar_ghosted).toBe(2);
    expect(r!.score).toBeGreaterThan(60); // idle well past the org's ~3d median + 2/3 ghosted history
    expect(r!.reason).toMatch(/No activity in 30d/);
  });

  it('scores a recently-touched lead with no ghosting history low', async () => {
    const lead = {
      id: LEAD, source_id: 'web', city: 'Pune', state: null, industry: null, is_b2c: true,
      created_at: daysAgoIso(10), last_activity_at: daysAgoIso(1),
    };
    const closed = [
      { source_id: 'web', city: 'Pune', state: null, industry: null, is_b2c: true, lost_reason: 'Budget too low' },
    ];
    __mock.queue('crm_leads', { data: lead });
    __mock.queue('crm_leads', { data: closed });
    __mock.queue('crm_leads', { data: [{ last_activity_at: daysAgoIso(1) }, { last_activity_at: daysAgoIso(2) }] });
    __mock.setDefault('crm_leads', { data: [], error: null });

    const r = await computeGhostRiskForLead(ORG, LEAD);
    expect(r!.score).toBeLessThan(40);
  });

  it('falls back to the org-wide ghost rate when too few similar closed leads exist', async () => {
    const lead = {
      id: LEAD, source_id: 'web', city: 'Pune', state: null, industry: null, is_b2c: true,
      created_at: daysAgoIso(20), last_activity_at: daysAgoIso(15),
    };
    // Only non-matching (Mumbai) closed leads — zero "similar" samples, but the
    // org overall skews heavily toward ghosted closures.
    const closed = [
      { source_id: 'whatsapp', city: 'Mumbai', state: null, industry: null, is_b2c: true, lost_reason: 'No response at all' },
      { source_id: 'whatsapp', city: 'Mumbai', state: null, industry: null, is_b2c: true, lost_reason: 'Unresponsive after first call' },
    ];
    __mock.queue('crm_leads', { data: lead });
    __mock.queue('crm_leads', { data: closed });
    __mock.queue('crm_leads', { data: [{ last_activity_at: daysAgoIso(2) }] });
    __mock.setDefault('crm_leads', { data: [], error: null });

    const r = await computeGhostRiskForLead(ORG, LEAD);
    expect(r!.similar_closed).toBe(0);
    expect(r!.score).toBeGreaterThan(0); // still picks up the org-wide ghost rate, not stuck at the silence term alone
  });

  it('handles a never-contacted lead without crashing', async () => {
    const lead = {
      id: LEAD, source_id: null, city: null, state: null, industry: null, is_b2c: null,
      created_at: daysAgoIso(5), last_activity_at: null,
    };
    __mock.queue('crm_leads', { data: lead });
    __mock.queue('crm_leads', { data: [] });
    __mock.queue('crm_leads', { data: [] });
    __mock.setDefault('crm_leads', { data: [], error: null });

    const r = await computeGhostRiskForLead(ORG, LEAD);
    expect(r!.reason).toMatch(/Never contacted/);
  });
});

describe('recomputeGhostRiskBatch', () => {
  it('scores open leads across multiple orgs, fetching each org\'s own history once', async () => {
    const openLeads = [
      { id: 'l1', org_id: ORG, source_id: 'web', city: 'Pune', state: null, industry: null, is_b2c: true, created_at: daysAgoIso(30), last_activity_at: daysAgoIso(25) },
      { id: 'l2', org_id: ORG_2, source_id: 'web', city: 'Delhi', state: null, industry: null, is_b2c: true, created_at: daysAgoIso(5), last_activity_at: daysAgoIso(1) },
    ];
    __mock.queue('crm_leads', { data: openLeads }); // the open-leads scan
    // ORG's closed-leads + benchmark (Promise.all → closed first, then benchmark)
    __mock.queue('crm_leads', { data: [{ source_id: 'web', city: 'Pune', state: null, industry: null, is_b2c: true, lost_reason: 'no response' }] });
    __mock.queue('crm_leads', { data: [{ last_activity_at: daysAgoIso(2) }] });
    // ORG_2's closed-leads + benchmark
    __mock.queue('crm_leads', { data: [] });
    __mock.queue('crm_leads', { data: [{ last_activity_at: daysAgoIso(1) }] });
    __mock.setDefault('crm_leads', { data: [], error: null }); // the per-lead UPDATE calls

    const result = await recomputeGhostRiskBatch({ limit: 100 });
    expect(result.scored).toBe(2);
    expect(result.lastId).toBe('l2');

    const updateChains = __mock.chainsFor('crm_leads').filter((c) => c.ops.some((o) => o.method === 'update'));
    expect(updateChains).toHaveLength(2);
    expect(updateChains[0].eqs.id).toBe('l1');
    expect(updateChains[0].eqs.org_id).toBe(ORG);
    expect(updateChains[1].eqs.id).toBe('l2');
    expect(updateChains[1].eqs.org_id).toBe(ORG_2);
  });

  it('returns scored: 0 and lastId: null when there are no open leads', async () => {
    __mock.setDefault('crm_leads', { data: [], error: null });
    const result = await recomputeGhostRiskBatch({ limit: 50 });
    expect(result).toEqual({ scored: 0, lastId: null });
  });
});
