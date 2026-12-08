/**
 * leadEnrichment.service.ts — one-shot lead enrichment (Module 4).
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

import { enrichLead, enrichLeadAsync } from '../src/services/crm/ai/leadEnrichment.service';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const LEAD = 'lead-1';

const lead = {
  id: LEAD, first_name: 'Asha', last_name: 'Rao', company: 'Acme Steel Traders',
  city: 'Pune', state: 'Maharashtra', country: 'India', industry: null,
  requirement: '500 tonnes of TMT bars for a new warehouse', notes: 'Needs delivery within 3 weeks',
};

beforeEach(() => {
  __mock.reset();
  completeMock.mockReset();
});

describe('enrichLead', () => {
  it('404s when the lead does not exist', async () => {
    __mock.queue('crm_leads', { data: null });
    await expect(enrichLead(ORG, LEAD)).rejects.toMatchObject({ statusCode: 404 });
    expect(completeMock).not.toHaveBeenCalled();
  });

  it('infers and persists the enrichment fields', async () => {
    __mock.queue('crm_leads', { data: lead });
    completeMock.mockResolvedValue(JSON.stringify({
      industry: 'Construction materials',
      company_size_band: 'medium',
      value_band: 'high',
      urgency: 'high',
      summary: 'A mid-size steel trader placing a large, time-sensitive order.',
    }));
    __mock.queue('crm_leads', { data: null }); // the update

    const result = await enrichLead(ORG, LEAD);
    expect(result).toMatchObject({
      industry: 'Construction materials', company_size_band: 'medium', value_band: 'high', urgency: 'high',
    });
    expect(result!.summary).toMatch(/steel trader/);

    const [{ system, messages }] = completeMock.mock.calls[0];
    expect(system).toMatch(/enrich a CRM lead/);
    expect(messages[0].content).toMatch(/Acme Steel Traders/);
    expect(messages[0].content).toMatch(/500 tonnes of TMT bars/);

    const updateChain = __mock.chainsFor('crm_leads').find((c) => c.ops.some((o) => o.method === 'update'));
    const args = updateChain!.ops.find((o) => o.method === 'update')!.args[0] as Record<string, unknown>;
    expect(args.enrichment_industry).toBe('Construction materials');
    expect(args.enrichment_company_size).toBe('medium');
    expect(args.enrichment_value_band).toBe('high');
    expect(args.enrichment_urgency).toBe('high');
    expect(args.enrichment_updated_at).toBeTruthy();
  });

  it('drops an out-of-enum company_size_band rather than persisting garbage', async () => {
    __mock.queue('crm_leads', { data: lead });
    completeMock.mockResolvedValue(JSON.stringify({
      industry: null, company_size_band: 'gigantic', value_band: 'medium', urgency: 'low', summary: 'Mixed signals.',
    }));
    __mock.queue('crm_leads', { data: null });

    const result = await enrichLead(ORG, LEAD);
    expect(result!.company_size_band).toBeNull();
    expect(result!.value_band).toBe('medium');
  });

  it('writes nothing and returns null when the model reply is unparseable', async () => {
    __mock.queue('crm_leads', { data: lead });
    completeMock.mockResolvedValue('not json at all');

    const result = await enrichLead(ORG, LEAD);
    expect(result).toBeNull();
    expect(__mock.chainsFor('crm_leads').some((c) => c.ops.some((o) => o.method === 'update'))).toBe(false);
  });

  it('writes nothing and returns null when the upstream LLM call fails', async () => {
    __mock.queue('crm_leads', { data: lead });
    completeMock.mockRejectedValue(new Error('upstream down'));

    const result = await enrichLead(ORG, LEAD);
    expect(result).toBeNull();
    expect(__mock.chainsFor('crm_leads').some((c) => c.ops.some((o) => o.method === 'update'))).toBe(false);
  });
});

describe('enrichLeadAsync', () => {
  it('never throws even when the lead is missing', async () => {
    __mock.queue('crm_leads', { data: null });
    await expect(enrichLeadAsync(ORG, LEAD)).resolves.toBeUndefined();
  });

  it('never throws when the LLM call fails', async () => {
    __mock.queue('crm_leads', { data: lead });
    completeMock.mockRejectedValue(new Error('boom'));
    await expect(enrichLeadAsync(ORG, LEAD)).resolves.toBeUndefined();
  });
});
