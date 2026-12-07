/**
 * voiceOfCustomer.service.ts -- voice-of-customer trend mining (Module 9):
 * per-(org, client) snippet collection, the one-shot LLM theme extraction
 * with its anti-hallucination quote guard, trend-vs-prior-period, and the
 * read-only listing.
 */
import { createSupabaseMock } from './helpers/supabaseMock';

jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock: make } = require('./helpers/supabaseMock');
  const m = make();
  return { __mock: m, supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { __mock } = require('../src/lib/supabase') as { __mock: ReturnType<typeof createSupabaseMock> };

const completeMock = jest.fn();
jest.mock('../src/services/crm/ai/aiClient', () => ({ complete: (...args: unknown[]) => completeMock(...args) }));

import { runVoiceOfCustomerSweep, listVoiceOfCustomerThemes } from '../src/services/crm/ai/voiceOfCustomer.service';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const CLIENT = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

beforeEach(() => {
  __mock.reset();
  completeMock.mockReset();
});

function leadRows(n: number, requirement: string) {
  return Array.from({ length: n }, () => ({ requirement, notes: null }));
}

describe('runVoiceOfCustomerSweep', () => {
  it('skips a pair with too few snippets, without calling the LLM', async () => {
    __mock.queue('crm_leads', { data: leadRows(3, 'Price is too high') }); // 3 snippets
    __mock.queue('crm_activities', { data: [] });

    const result = await runVoiceOfCustomerSweep({ orgId: ORG, clientId: null });
    expect(result).toEqual({ pairsChecked: 1, pairsWithThemes: 0, themesInserted: 0 });
    expect(completeMock).not.toHaveBeenCalled();
    expect(__mock.chainsFor('crm_voc_themes')).toHaveLength(0);
  });

  it('mines a theme from a large-enough batch and marks it "new" when no prior period exists', async () => {
    __mock.queue('crm_leads', { data: leadRows(15, 'Price is too high') }); // 15 snippets, enough
    __mock.queue('crm_activities', { data: [] });
    completeMock.mockResolvedValueOnce(JSON.stringify({
      themes: [{ label: 'Price objections', description: 'Customers say the price is too high.', sentiment: 'negative', mention_count: 10, quotes: ['Price is too high'] }],
    }));
    __mock.queue('crm_voc_themes', { data: [] }); // prevQ: no prior period
    __mock.queue('crm_voc_themes', { data: null }); // insert

    const result = await runVoiceOfCustomerSweep({ orgId: ORG, clientId: null });
    expect(result).toEqual({ pairsChecked: 1, pairsWithThemes: 1, themesInserted: 1 });

    const insertChain = __mock.chainsFor('crm_voc_themes').find((c) => c.ops.some((o) => o.method === 'insert'));
    const rows = insertChain!.ops.find((o) => o.method === 'insert')!.args[0] as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0].org_id).toBe(ORG);
    expect(rows[0].client_id).toBeNull();
    expect(rows[0].label).toBe('Price objections');
    expect(rows[0].sentiment).toBe('negative');
    expect(rows[0].sample_quotes).toEqual(['Price is too high']);
    expect(rows[0].trend).toBe('new');
  });

  it('marks the trend "up" when mention_count rose vs. the prior period\'s same-label theme', async () => {
    __mock.queue('crm_leads', { data: leadRows(15, 'Price is too high') });
    __mock.queue('crm_activities', { data: [] });
    completeMock.mockResolvedValueOnce(JSON.stringify({
      themes: [{ label: 'Price objections', description: 'Customers say the price is too high.', sentiment: 'negative', mention_count: 10, quotes: [] }],
    }));
    __mock.queue('crm_voc_themes', { data: [{ label: 'Price objections', mention_count: 5 }] }); // prior period, lower count
    __mock.queue('crm_voc_themes', { data: null }); // insert

    await runVoiceOfCustomerSweep({ orgId: ORG, clientId: null });

    const insertChain = __mock.chainsFor('crm_voc_themes').find((c) => c.ops.some((o) => o.method === 'insert'));
    const rows = insertChain!.ops.find((o) => o.method === 'insert')!.args[0] as Array<Record<string, unknown>>;
    expect(rows[0].trend).toBe('up');
  });

  it('drops a hallucinated quote but keeps the theme', async () => {
    __mock.queue('crm_leads', { data: leadRows(15, 'Price is too high') });
    __mock.queue('crm_activities', { data: [] });
    completeMock.mockResolvedValueOnce(JSON.stringify({
      themes: [{ label: 'Price objections', description: 'Customers say the price is too high.', sentiment: 'negative', mention_count: 10, quotes: ['This exact phrase never appeared anywhere'] }],
    }));
    __mock.queue('crm_voc_themes', { data: [] });
    __mock.queue('crm_voc_themes', { data: null });

    const result = await runVoiceOfCustomerSweep({ orgId: ORG, clientId: null });
    expect(result.themesInserted).toBe(1); // the theme itself still gets written

    const insertChain = __mock.chainsFor('crm_voc_themes').find((c) => c.ops.some((o) => o.method === 'insert'));
    const rows = insertChain!.ops.find((o) => o.method === 'insert')!.args[0] as Array<Record<string, unknown>>;
    expect(rows[0].sample_quotes).toEqual([]);
  });

  it('skips the pair (writes nothing) when the LLM call fails', async () => {
    __mock.queue('crm_leads', { data: leadRows(15, 'Price is too high') });
    __mock.queue('crm_activities', { data: [] });
    completeMock.mockRejectedValueOnce(new Error('upstream down'));

    const result = await runVoiceOfCustomerSweep({ orgId: ORG, clientId: null });
    expect(result).toEqual({ pairsChecked: 1, pairsWithThemes: 0, themesInserted: 0 });
    expect(__mock.chainsFor('crm_voc_themes')).toHaveLength(0);
  });

  it('discovers org/client pairs itself when no orgId is given', async () => {
    // collectOrgClientPairs probe: both sources point at the same single pair.
    __mock.queue('crm_leads', { data: [{ org_id: ORG, client_id: null }, { org_id: ORG, client_id: null }] });
    __mock.queue('crm_activities', { data: [] });
    // collectSnippets for that discovered pair.
    __mock.queue('crm_leads', { data: leadRows(15, 'Price is too high') });
    __mock.queue('crm_activities', { data: [] });
    completeMock.mockResolvedValueOnce(JSON.stringify({
      themes: [{ label: 'Price objections', description: 'Customers say the price is too high.', sentiment: 'negative', mention_count: 10, quotes: [] }],
    }));
    __mock.queue('crm_voc_themes', { data: [] });
    __mock.queue('crm_voc_themes', { data: null });

    const result = await runVoiceOfCustomerSweep();
    expect(result).toEqual({ pairsChecked: 1, pairsWithThemes: 1, themesInserted: 1 });

    const insertChain = __mock.chainsFor('crm_voc_themes').find((c) => c.ops.some((o) => o.method === 'insert'));
    const rows = insertChain!.ops.find((o) => o.method === 'insert')!.args[0] as Array<Record<string, unknown>>;
    expect(rows[0].org_id).toBe(ORG);
    expect(rows[0].client_id).toBeNull();
  });
});

describe('listVoiceOfCustomerThemes', () => {
  it('returns an empty list when no sweep has produced themes yet', async () => {
    __mock.queue('crm_voc_themes', { data: null });
    const themes = await listVoiceOfCustomerThemes(ORG, null);
    expect(themes).toEqual([]);
    expect(__mock.chainsFor('crm_voc_themes')).toHaveLength(1); // only the latest-period lookup ran
  });

  it('scopes a client-scoped read to that client plus shared (null) rows', async () => {
    __mock.queue('crm_voc_themes', { data: { period_end: '2026-01-01T00:00:00.000Z' } });
    __mock.queue('crm_voc_themes', { data: [{ id: '1', label: 'Price objections' }] });

    const themes = await listVoiceOfCustomerThemes(ORG, CLIENT);
    expect(themes).toEqual([{ id: '1', label: 'Price objections' }]);

    const mainChain = __mock.chainsFor('crm_voc_themes')[1];
    expect(mainChain.ors).toEqual([`client_id.is.null,client_id.eq.${CLIENT}`]);
  });

  it('an org-wide read (no clientId) applies no client filter at all', async () => {
    __mock.queue('crm_voc_themes', { data: { period_end: '2026-01-01T00:00:00.000Z' } });
    __mock.queue('crm_voc_themes', { data: [{ id: '1' }, { id: '2' }] });

    const themes = await listVoiceOfCustomerThemes(ORG, null);
    expect(themes).toHaveLength(2);

    const mainChain = __mock.chainsFor('crm_voc_themes')[1];
    expect(mainChain.ors).toEqual([]);
  });
});
