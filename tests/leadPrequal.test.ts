/**
 * leadPrequal.service.ts — conversational pre-qualification bot (Module 2).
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

const sendWhatsappMock = jest.fn();
jest.mock('../src/services/crm/whatsapp.service', () => ({ sendWhatsapp: (...args: unknown[]) => sendWhatsappMock(...args) }));

import {
  startPrequalSession,
  handleInboundReply,
  getPrequalStatus,
  sweepAbandonedPrequalSessions,
} from '../src/services/crm/ai/leadPrequal.service';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const LEAD = 'lead-1';
const PHONE = '+919999900000';

const lead = {
  id: LEAD, first_name: 'Asha', last_name: 'Rao', company: 'Acme Co', requirement: '50 units of steel tube',
  phone: PHONE, client_id: 'client-1', owner_id: 'owner-1',
};

beforeEach(() => {
  __mock.reset();
  completeMock.mockReset();
  sendWhatsappMock.mockReset();
  sendWhatsappMock.mockResolvedValue({ id: 'wa-log-1', status: 'sent' });
});

describe('startPrequalSession', () => {
  it('refuses when the org has not opted in', async () => {
    __mock.queue('crm_settings', { data: [{ config: {} }] }); // ai_prequal_enabled not set
    await expect(startPrequalSession(ORG, LEAD)).rejects.toMatchObject({ statusCode: 403 });
    expect(sendWhatsappMock).not.toHaveBeenCalled();
  });

  it('404s when the lead does not exist', async () => {
    __mock.queue('crm_settings', { data: [{ config: { ai_prequal_enabled: true } }] });
    __mock.queue('crm_leads', { data: null });
    await expect(startPrequalSession(ORG, LEAD)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('400s when the lead has no phone number', async () => {
    __mock.queue('crm_settings', { data: [{ config: { ai_prequal_enabled: true } }] });
    __mock.queue('crm_leads', { data: { ...lead, phone: null } });
    await expect(startPrequalSession(ORG, LEAD)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('409s when a session is already active for this lead', async () => {
    __mock.queue('crm_settings', { data: [{ config: { ai_prequal_enabled: true } }] });
    __mock.queue('crm_leads', { data: lead });
    __mock.queue('crm_lead_prequal_sessions', { data: { id: 'existing-session' } });
    await expect(startPrequalSession(ORG, LEAD)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('sends the opening message and creates the session', async () => {
    __mock.queue('crm_settings', { data: [{ config: { ai_prequal_enabled: true } }] });
    __mock.queue('crm_leads', { data: lead });
    __mock.queue('crm_lead_prequal_sessions', { data: null }); // no existing active session
    completeMock.mockResolvedValue(JSON.stringify({ action: 'ask', message: "Hi Asha! What's your rough budget for this?" }));
    __mock.queue('crm_lead_prequal_sessions', {
      data: { id: 'new-session', org_id: ORG, lead_id: LEAD, phone: PHONE, channel: 'whatsapp', status: 'active', transcript: [], turns: 0, qualification: null, started_at: 'now', completed_at: null, last_message_at: 'now' },
    });

    const session = await startPrequalSession(ORG, LEAD, { user_id: 'user-1' });
    expect(session.id).toBe('new-session');
    expect(sendWhatsappMock).toHaveBeenCalledWith(expect.objectContaining({
      org_id: ORG, to: PHONE, lead_id: LEAD, body_text: "Hi Asha! What's your rough budget for this?",
    }));

    const insertChain = __mock.chainsFor('crm_lead_prequal_sessions').find((c) => c.ops.some((o) => o.method === 'insert'));
    expect(insertChain).toBeDefined();
    const insertArgs = insertChain!.ops.find((o) => o.method === 'insert')!.args[0] as Record<string, unknown>;
    expect(insertArgs.phone).toBe(PHONE);
    expect(insertArgs.lead_id).toBe(LEAD);
  });
});

describe('handleInboundReply', () => {
  it('is a no-op when the phone has no active session', async () => {
    __mock.queue('crm_lead_prequal_sessions', { data: null });
    await handleInboundReply(ORG, PHONE, 'hello?');
    expect(sendWhatsappMock).not.toHaveBeenCalled();
    expect(completeMock).not.toHaveBeenCalled();
  });

  it('is a no-op for an empty/whitespace reply', async () => {
    await handleInboundReply(ORG, PHONE, '   ');
    expect(__mock.chainsFor('crm_lead_prequal_sessions')).toHaveLength(0);
  });

  it('asks the next question and keeps the session active', async () => {
    const existing = {
      id: 'session-1', org_id: ORG, lead_id: LEAD, phone: PHONE, channel: 'whatsapp', status: 'active',
      transcript: [{ role: 'bot', content: 'What is your budget?', ts: '2026-01-01T00:00:00Z' }],
      turns: 0, qualification: null, started_at: '2026-01-01T00:00:00Z', completed_at: null, last_message_at: '2026-01-01T00:00:00Z',
    };
    __mock.queue('crm_lead_prequal_sessions', { data: existing });
    __mock.queue('crm_leads', { data: lead });
    completeMock.mockResolvedValue(JSON.stringify({ action: 'ask', message: 'Great — and how soon do you need it?' }));
    __mock.queue('crm_lead_prequal_sessions', { data: null }); // the update

    await handleInboundReply(ORG, PHONE, 'around 2 lakh');

    expect(sendWhatsappMock).toHaveBeenCalledWith(expect.objectContaining({ to: PHONE, body_text: 'Great — and how soon do you need it?', lead_id: LEAD }));
    const updateChain = __mock.chainsFor('crm_lead_prequal_sessions').find((c) => c.ops.some((o) => o.method === 'update'));
    const updateArgs = updateChain!.ops.find((o) => o.method === 'update')!.args[0] as { transcript: unknown[]; turns: number; status?: string };
    expect(updateArgs.turns).toBe(1);
    expect(updateArgs.status).toBeUndefined(); // stays active — no status key sent
    expect(updateArgs.transcript).toHaveLength(3); // opening + lead reply + next bot question
  });

  it('forces a conclusion once the turn cap is reached, and the system prompt says so', async () => {
    const existing = {
      id: 'session-1', org_id: ORG, lead_id: LEAD, phone: PHONE, channel: 'whatsapp', status: 'active',
      transcript: [{ role: 'bot', content: 'q1', ts: 't' }, { role: 'lead', content: 'a1', ts: 't' }, { role: 'bot', content: 'q2', ts: 't' }, { role: 'lead', content: 'a2', ts: 't' }, { role: 'bot', content: 'q3', ts: 't' }, { role: 'lead', content: 'a3', ts: 't' }],
      turns: 3, qualification: null, started_at: 't', completed_at: null, last_message_at: 't',
    };
    __mock.queue('crm_lead_prequal_sessions', { data: existing });
    __mock.queue('crm_leads', { data: lead });
    completeMock.mockResolvedValue(JSON.stringify({
      action: 'done', message: 'Thanks, we will be in touch!',
      qualification: { budget_band: '1-2L', timeline: 'this month', decision_maker: 'self', requirement_summary: 'steel tube order', verdict: 'qualified', score: 80, notes: 'Looks solid' },
    }));
    __mock.queue('crm_lead_prequal_sessions', { data: null }); // session update
    __mock.queue('crm_leads', { data: null }); // prequal fields update on the lead
    __mock.queue('crm_activities', { data: null });

    await handleInboundReply(ORG, PHONE, 'yes that works for me');

    const [{ system }] = completeMock.mock.calls[0];
    expect(system).toMatch(/You MUST return action "done" now/);
  });

  it('persists the qualification onto the lead and logs an activity when the bot concludes', async () => {
    const existing = {
      id: 'session-1', org_id: ORG, lead_id: LEAD, phone: PHONE, channel: 'whatsapp', status: 'active',
      transcript: [{ role: 'bot', content: 'What is your budget?', ts: 't' }],
      turns: 0, qualification: null, started_at: 't', completed_at: null, last_message_at: 't',
    };
    __mock.queue('crm_lead_prequal_sessions', { data: existing });
    __mock.queue('crm_leads', { data: lead });
    completeMock.mockResolvedValue(JSON.stringify({
      action: 'done', message: 'Thanks, we will be in touch!',
      qualification: { budget_band: null, timeline: null, decision_maker: null, requirement_summary: 'not interested right now', verdict: 'unqualified', score: 10, notes: 'Lead said not now' },
    }));
    __mock.queue('crm_lead_prequal_sessions', { data: null });
    __mock.queue('crm_leads', { data: null });
    __mock.queue('crm_activities', { data: null });

    await handleInboundReply(ORG, PHONE, 'not interested right now');

    const sessionUpdateChain = __mock.chainsFor('crm_lead_prequal_sessions').find((c) => c.ops.some((o) => o.method === 'update'));
    const sessionUpdateArgs = sessionUpdateChain!.ops.find((o) => o.method === 'update')!.args[0] as { status: string; qualification: { verdict: string } };
    expect(sessionUpdateArgs.status).toBe('completed');
    expect(sessionUpdateArgs.qualification.verdict).toBe('unqualified');

    const leadUpdateChain = __mock.chainsFor('crm_leads').find((c) => c.ops.some((o) => o.method === 'update'));
    const leadUpdateArgs = leadUpdateChain!.ops.find((o) => o.method === 'update')!.args[0] as { prequal_status: string; prequal_score: number };
    expect(leadUpdateArgs.prequal_status).toBe('unqualified');
    expect(leadUpdateArgs.prequal_score).toBe(10);

    const activityChain = __mock.chainsFor('crm_activities').find((c) => c.ops.some((o) => o.method === 'insert'));
    expect(activityChain).toBeDefined();
    const activityArgs = activityChain!.ops.find((o) => o.method === 'insert')!.args[0] as { subject: string; lead_id: string };
    expect(activityArgs.subject).toMatch(/AI pre-qualification: unqualified/);
    expect(activityArgs.lead_id).toBe(LEAD);
  });

  it('falls back to a safe "needs_follow_up" conclusion when the model reply is unparseable', async () => {
    const existing = {
      id: 'session-1', org_id: ORG, lead_id: LEAD, phone: PHONE, channel: 'whatsapp', status: 'active',
      transcript: [{ role: 'bot', content: 'What is your budget?', ts: 't' }],
      turns: 0, qualification: null, started_at: 't', completed_at: null, last_message_at: 't',
    };
    __mock.queue('crm_lead_prequal_sessions', { data: existing });
    __mock.queue('crm_leads', { data: lead });
    completeMock.mockResolvedValue('not json at all');
    __mock.queue('crm_lead_prequal_sessions', { data: null });
    __mock.queue('crm_leads', { data: null });
    __mock.queue('crm_activities', { data: null });

    await handleInboundReply(ORG, PHONE, 'whatever');

    const sessionUpdateChain = __mock.chainsFor('crm_lead_prequal_sessions').find((c) => c.ops.some((o) => o.method === 'update'));
    const args = sessionUpdateChain!.ops.find((o) => o.method === 'update')!.args[0] as { status: string; qualification: { verdict: string } };
    expect(args.status).toBe('completed');
    expect(args.qualification.verdict).toBe('needs_follow_up');
  });
});

describe('getPrequalStatus', () => {
  it('returns null when no session exists for the lead', async () => {
    __mock.queue('crm_lead_prequal_sessions', { data: null });
    expect(await getPrequalStatus(ORG, LEAD)).toBeNull();
  });

  it('returns the latest session row', async () => {
    __mock.queue('crm_lead_prequal_sessions', { data: { id: 'session-1', status: 'completed' } });
    const result = await getPrequalStatus(ORG, LEAD);
    expect(result).toMatchObject({ id: 'session-1', status: 'completed' });
  });
});

describe('sweepAbandonedPrequalSessions', () => {
  it('marks stale active sessions abandoned', async () => {
    __mock.queue('crm_lead_prequal_sessions', { data: [{ id: 's1' }, { id: 's2' }] });
    __mock.queue('crm_lead_prequal_sessions', { data: null }); // the update
    const result = await sweepAbandonedPrequalSessions({ limit: 50 });
    expect(result).toEqual({ abandoned: 2 });
    const updateChain = __mock.chainsFor('crm_lead_prequal_sessions').find((c) => c.ops.some((o) => o.method === 'update'));
    const args = updateChain!.ops.find((o) => o.method === 'update')!.args[0] as { status: string };
    expect(args.status).toBe('abandoned');
  });

  it('returns abandoned: 0 when nothing is stale', async () => {
    __mock.queue('crm_lead_prequal_sessions', { data: [] });
    expect(await sweepAbandonedPrequalSessions({ limit: 50 })).toEqual({ abandoned: 0 });
  });
});
