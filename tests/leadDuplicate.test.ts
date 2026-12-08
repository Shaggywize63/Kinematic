/**
 * leadDuplicate.service.ts — one-shot semantic duplicate detection (Module 5).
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

import { checkForDuplicates, checkForDuplicatesAsync, dismissDuplicateFlag } from '../src/services/crm/ai/leadDuplicate.service';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const LEAD = 'lead-1';
const OTHER = 'lead-2';

const lead = {
  id: LEAD, first_name: 'Asha', last_name: 'Rao', company: 'Acme Steel Traders',
  phone: '9876543210', email: 'asha@example.com', requirement: '500 tonnes of TMT bars', client_id: null,
};

const candidate = {
  id: OTHER, first_name: 'Asha', last_name: 'R.', company: 'Acme Steel Traders Pvt Ltd',
  phone: '9876543210', email: null, requirement: 'TMT bars for a warehouse',
};

beforeEach(() => {
  __mock.reset();
  completeMock.mockReset();
});

describe('checkForDuplicates', () => {
  it('404s when the lead does not exist', async () => {
    __mock.queue('crm_leads', { data: null });
    await expect(checkForDuplicates(ORG, LEAD)).rejects.toMatchObject({ statusCode: 404 });
    expect(completeMock).not.toHaveBeenCalled();
  });

  it('persists a checked-but-clean result when there are no candidates', async () => {
    __mock.queue('crm_leads', { data: { ...lead, company: null, first_name: null, phone: null } });
    // no second query: loadCandidates short-circuits with no filters
    __mock.queue('crm_leads', { data: null }); // the update

    const result = await checkForDuplicates(ORG, LEAD);
    expect(result).toMatchObject({ duplicate_of_lead_id: null, confidence: null, reason: null });
    expect(result!.checked_at).toBeTruthy();
    expect(completeMock).not.toHaveBeenCalled();

    const updateChain = __mock.chainsFor('crm_leads').find((c) => c.ops.some((o) => o.method === 'update'));
    const args = updateChain!.ops.find((o) => o.method === 'update')!.args[0] as Record<string, unknown>;
    expect(args.duplicate_of_lead_id).toBeNull();
    expect(args.duplicate_confidence).toBeNull();
    expect(args.duplicate_checked_at).toBeTruthy();
    expect(args.duplicate_dismissed).toBe(false);
  });

  it('persists a high-confidence match against a real candidate id', async () => {
    __mock.queue('crm_leads', { data: lead });
    __mock.queue('crm_leads', { data: [candidate] }); // loadCandidates
    completeMock.mockResolvedValue(JSON.stringify({
      duplicate_of: OTHER, confidence: 'high', reason: 'Same company, name and phone number.',
    }));
    __mock.queue('crm_leads', { data: null }); // the update

    const result = await checkForDuplicates(ORG, LEAD);
    expect(result).toMatchObject({ duplicate_of_lead_id: OTHER, confidence: 'high' });

    const [{ system, messages }] = completeMock.mock.calls[0];
    expect(system).toMatch(/near-duplicate/);
    expect(messages[0].content).toMatch(new RegExp(OTHER));

    const updateChain = __mock.chainsFor('crm_leads').find((c) => c.ops.some((o) => o.method === 'update'));
    const args = updateChain!.ops.find((o) => o.method === 'update')!.args[0] as Record<string, unknown>;
    expect(args.duplicate_of_lead_id).toBe(OTHER);
    expect(args.duplicate_confidence).toBe('high');
    expect(args.duplicate_checked_at).toBeTruthy();
  });

  it('does not persist a low-confidence match as a flag', async () => {
    __mock.queue('crm_leads', { data: lead });
    __mock.queue('crm_leads', { data: [candidate] });
    completeMock.mockResolvedValue(JSON.stringify({
      duplicate_of: OTHER, confidence: 'low', reason: 'Similar name but different company spelling.',
    }));
    __mock.queue('crm_leads', { data: null });

    const result = await checkForDuplicates(ORG, LEAD);
    expect(result).toMatchObject({ duplicate_of_lead_id: null, confidence: null });

    const updateChain = __mock.chainsFor('crm_leads').find((c) => c.ops.some((o) => o.method === 'update'));
    const args = updateChain!.ops.find((o) => o.method === 'update')!.args[0] as Record<string, unknown>;
    expect(args.duplicate_of_lead_id).toBeNull();
    expect(args.duplicate_confidence).toBeNull();
  });

  it('ignores a hallucinated duplicate_of id that was never in the candidate list', async () => {
    __mock.queue('crm_leads', { data: lead });
    __mock.queue('crm_leads', { data: [candidate] });
    completeMock.mockResolvedValue(JSON.stringify({
      duplicate_of: 'some-other-lead-id-not-in-list', confidence: 'high', reason: 'Looks related.',
    }));
    __mock.queue('crm_leads', { data: null });

    const result = await checkForDuplicates(ORG, LEAD);
    expect(result!.duplicate_of_lead_id).toBeNull();
    expect(result!.confidence).toBeNull();
  });

  it('writes nothing and returns null when the model reply is unparseable', async () => {
    __mock.queue('crm_leads', { data: lead });
    __mock.queue('crm_leads', { data: [candidate] });
    completeMock.mockResolvedValue('not json at all');

    const result = await checkForDuplicates(ORG, LEAD);
    expect(result).toBeNull();
    expect(__mock.chainsFor('crm_leads').some((c) => c.ops.some((o) => o.method === 'update'))).toBe(false);
  });

  it('writes nothing and returns null when the upstream LLM call fails', async () => {
    __mock.queue('crm_leads', { data: lead });
    __mock.queue('crm_leads', { data: [candidate] });
    completeMock.mockRejectedValue(new Error('upstream down'));

    const result = await checkForDuplicates(ORG, LEAD);
    expect(result).toBeNull();
    expect(__mock.chainsFor('crm_leads').some((c) => c.ops.some((o) => o.method === 'update'))).toBe(false);
  });
});

describe('checkForDuplicatesAsync', () => {
  it('never throws even when the lead is missing', async () => {
    __mock.queue('crm_leads', { data: null });
    await expect(checkForDuplicatesAsync(ORG, LEAD)).resolves.toBeUndefined();
  });

  it('never throws when the LLM call fails', async () => {
    __mock.queue('crm_leads', { data: lead });
    __mock.queue('crm_leads', { data: [candidate] });
    completeMock.mockRejectedValue(new Error('boom'));
    await expect(checkForDuplicatesAsync(ORG, LEAD)).resolves.toBeUndefined();
  });
});

describe('dismissDuplicateFlag', () => {
  it('sets duplicate_dismissed without touching the match fields', async () => {
    __mock.queue('crm_leads', { data: null });
    await dismissDuplicateFlag(ORG, LEAD);

    const updateChain = __mock.chainsFor('crm_leads').find((c) => c.ops.some((o) => o.method === 'update'));
    const args = updateChain!.ops.find((o) => o.method === 'update')!.args[0] as Record<string, unknown>;
    expect(args).toEqual({ duplicate_dismissed: true });
  });
});
