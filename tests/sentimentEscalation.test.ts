/**
 * sentimentEscalation.service.ts — one-shot sentiment read + manager
 * escalation (Module 6).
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

const notifyUsersMock = jest.fn();
const resolveManagersMock = jest.fn(async () => [] as string[]);
jest.mock('../src/services/notify', () => ({
  notifyUsers: (...args: unknown[]) => notifyUsersMock(...args),
  resolveManagers: (...args: unknown[]) => resolveManagersMock(...args),
}));

import {
  handleInboundMessageSentiment, checkUpdateSentiment, acknowledgeEscalation,
} from '../src/services/crm/ai/sentimentEscalation.service';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const LEAD = 'lead-1';
const OWNER = 'owner-1';
const MANAGER = 'manager-1';
const PHONE = '+919876543210';

const lead = { id: LEAD, org_id: ORG, client_id: null, owner_id: OWNER, last_escalated_at: null as string | null };

function queueUpdateOk() {
  __mock.queue('crm_leads', { data: null });
}

beforeEach(() => {
  __mock.reset();
  completeMock.mockReset();
  notifyUsersMock.mockReset();
  resolveManagersMock.mockReset();
  resolveManagersMock.mockImplementation(async () => []);
});

describe('handleInboundMessageSentiment', () => {
  it('is a no-op when the phone matches no lead', async () => {
    __mock.queue('crm_leads', { data: null });
    await handleInboundMessageSentiment(ORG, PHONE, 'this is terrible service');
    expect(completeMock).not.toHaveBeenCalled();
  });

  it('is a no-op on an empty or missing body', async () => {
    await handleInboundMessageSentiment(ORG, PHONE, '   ');
    await handleInboundMessageSentiment(ORG, PHONE, undefined);
    expect(completeMock).not.toHaveBeenCalled();
  });

  it('persists a neutral reading and does not escalate', async () => {
    __mock.queue('crm_leads', { data: lead }); // lookup
    completeMock.mockResolvedValue(JSON.stringify({ label: 'neutral', score: 10, reason: 'Just asking about pricing.' }));
    queueUpdateOk(); // sentiment update

    await handleInboundMessageSentiment(ORG, PHONE, 'What is the price for the TMT bars?');

    const updateChain = __mock.chainsFor('crm_leads').find((c) => c.ops.some((o) => o.method === 'update'));
    const args = updateChain!.ops.find((o) => o.method === 'update')!.args[0] as Record<string, unknown>;
    expect(args.sentiment_label).toBe('neutral');
    expect(args.sentiment_score).toBe(10);
    expect(notifyUsersMock).not.toHaveBeenCalled();
    expect(__mock.chainsFor('crm_activities')).toHaveLength(0);
  });

  it('escalates a strongly negative reading: notifies the manager and creates a task', async () => {
    __mock.queue('crm_leads', { data: lead }); // lookup
    completeMock.mockResolvedValue(JSON.stringify({ label: 'negative', score: 85, reason: 'Threatened to cancel and complain publicly.' }));
    queueUpdateOk(); // sentiment update
    queueUpdateOk(); // last_escalated_at update
    __mock.queue('users', { data: { supervisor_id: MANAGER } });
    resolveManagersMock.mockImplementation(async () => [MANAGER]);
    __mock.queue('crm_activities', { data: null });

    await handleInboundMessageSentiment(ORG, PHONE, 'This is unacceptable, I will cancel and tell everyone.');

    expect(resolveManagersMock).toHaveBeenCalledWith(ORG, { supervisorId: MANAGER, clientId: null });
    expect(notifyUsersMock).toHaveBeenCalledTimes(1);
    const [recipients, payload] = notifyUsersMock.mock.calls[0];
    expect(recipients).toEqual([MANAGER]);
    expect(payload).toMatchObject({ orgId: ORG, kind: 'lead_sentiment_escalation', data: { lead_id: LEAD } });

    const activityChain = __mock.chainsFor('crm_activities')[0];
    const insertArgs = activityChain.ops.find((o) => o.method === 'insert')!.args[0] as Record<string, unknown>;
    expect(insertArgs).toMatchObject({ org_id: ORG, type: 'task', status: 'open', priority: 'high', lead_id: LEAD, owner_id: MANAGER, assigned_to: MANAGER });

    const escalatedUpdate = __mock.chainsFor('crm_leads').filter((c) => c.ops.some((o) => o.method === 'update'))[1];
    const escalatedArgs = escalatedUpdate.ops.find((o) => o.method === 'update')!.args[0] as Record<string, unknown>;
    expect(escalatedArgs.last_escalated_at).toBeTruthy();
  });

  it('does not escalate a low-score negative reading, but still persists it', async () => {
    __mock.queue('crm_leads', { data: lead });
    completeMock.mockResolvedValue(JSON.stringify({ label: 'negative', score: 20, reason: 'Mildly annoyed about a delay.' }));
    queueUpdateOk();

    await handleInboundMessageSentiment(ORG, PHONE, 'This is taking a while.');

    expect(notifyUsersMock).not.toHaveBeenCalled();
    expect(resolveManagersMock).not.toHaveBeenCalled();
  });

  it('does not re-escalate within the cooldown window', async () => {
    const recentlyEscalated = { ...lead, last_escalated_at: new Date().toISOString() };
    __mock.queue('crm_leads', { data: recentlyEscalated });
    completeMock.mockResolvedValue(JSON.stringify({ label: 'negative', score: 90, reason: 'Still very upset.' }));
    queueUpdateOk();

    await handleInboundMessageSentiment(ORG, PHONE, 'I am still furious about this.');

    expect(notifyUsersMock).not.toHaveBeenCalled();
    expect(resolveManagersMock).not.toHaveBeenCalled();
  });

  it('writes nothing and does not escalate when the model reply is unparseable', async () => {
    __mock.queue('crm_leads', { data: lead });
    completeMock.mockResolvedValue('not json at all');

    await handleInboundMessageSentiment(ORG, PHONE, 'Some message.');

    expect(__mock.chainsFor('crm_leads').some((c) => c.ops.some((o) => o.method === 'update'))).toBe(false);
    expect(notifyUsersMock).not.toHaveBeenCalled();
  });

  it('writes nothing when the upstream LLM call fails', async () => {
    __mock.queue('crm_leads', { data: lead });
    completeMock.mockRejectedValue(new Error('upstream down'));

    await handleInboundMessageSentiment(ORG, PHONE, 'Some message.');

    expect(__mock.chainsFor('crm_leads').some((c) => c.ops.some((o) => o.method === 'update'))).toBe(false);
  });
});

describe('checkUpdateSentiment', () => {
  it('is a no-op when the lead does not exist', async () => {
    __mock.queue('crm_leads', { data: null });
    await checkUpdateSentiment({ org_id: ORG, lead_id: LEAD, body: 'Customer said they are very unhappy.' });
    expect(completeMock).not.toHaveBeenCalled();
  });

  it('never throws on an LLM failure', async () => {
    __mock.queue('crm_leads', { data: lead });
    completeMock.mockRejectedValue(new Error('boom'));
    await expect(checkUpdateSentiment({ org_id: ORG, lead_id: LEAD, body: 'text' })).resolves.toBeUndefined();
  });

  it('persists a reading derived from a rep note', async () => {
    __mock.queue('crm_leads', { data: lead });
    completeMock.mockResolvedValue(JSON.stringify({ label: 'positive', score: 70, reason: 'Customer was happy with the quote.' }));
    queueUpdateOk();

    await checkUpdateSentiment({ org_id: ORG, lead_id: LEAD, body: 'Customer loved the quote, ready to proceed.' });

    const updateChain = __mock.chainsFor('crm_leads').find((c) => c.ops.some((o) => o.method === 'update'));
    const args = updateChain!.ops.find((o) => o.method === 'update')!.args[0] as Record<string, unknown>;
    expect(args.sentiment_label).toBe('positive');
  });
});

describe('acknowledgeEscalation', () => {
  it('sets escalation_acknowledged_at without touching the sentiment fields', async () => {
    __mock.queue('crm_leads', { data: null });
    await acknowledgeEscalation(ORG, LEAD);

    const updateChain = __mock.chainsFor('crm_leads').find((c) => c.ops.some((o) => o.method === 'update'));
    const args = updateChain!.ops.find((o) => o.method === 'update')!.args[0] as Record<string, unknown>;
    expect(args).toEqual({ escalation_acknowledged_at: expect.any(String) });
  });
});
