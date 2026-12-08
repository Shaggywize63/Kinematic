/**
 * outreachSequence.service.ts — AI-drafted outreach sequences (Module 8):
 * one-shot LLM draft, rep edits while draft, activate/pause/resume/cancel,
 * and the sweep (runDueSteps) that mechanically executes due steps with no
 * further LLM calls.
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

const sendEmailMock = jest.fn();
jest.mock('../src/services/crm/emails.service', () => ({ sendEmail: (...args: unknown[]) => sendEmailMock(...args) }));

import {
  draftSequence, getSequencesForLead, updateStep, activateSequence,
  pauseSequence, resumeSequence, cancelSequence, runDueSteps,
} from '../src/services/crm/ai/outreachSequence.service';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const LEAD = 'lead-1';

function leadRow(overrides: Record<string, unknown> = {}) {
  return {
    id: LEAD, org_id: ORG, client_id: null, first_name: 'Asha', last_name: 'Rao',
    email: 'asha@example.com', owner_id: 'owner-1', company: 'Acme Pumps',
    city: 'Pune', state: 'MH', requirement: 'Submersible pump', notes: null,
    ...overrides,
  };
}

beforeEach(() => {
  __mock.reset();
  completeMock.mockReset();
  sendEmailMock.mockReset();
  sendEmailMock.mockResolvedValue({});
});

describe('draftSequence', () => {
  it('drafts and persists a sequence from a single LLM call', async () => {
    __mock.queue('crm_leads', { data: leadRow() });
    __mock.queue('crm_outreach_sequences', { data: [] }); // hasLiveSequence: none
    completeMock.mockResolvedValueOnce(JSON.stringify({
      steps: [
        { channel: 'email', day_offset: 0, subject: 'Checking in', body: 'Hi Asha, following up on the submersible pump.' },
        { channel: 'task', day_offset: 3, subject: null, body: 'Call to confirm interest.' },
      ],
    }));
    __mock.queue('crm_outreach_sequences', {
      data: { id: 'seq-1', org_id: ORG, client_id: null, lead_id: LEAD, goal: 'Re-engage', status: 'draft', created_by: 'user-1', created_at: new Date().toISOString(), activated_at: null, completed_at: null },
    });
    __mock.queue('crm_outreach_steps', {
      data: [
        { id: 'step-1', sequence_id: 'seq-1', position: 0, channel: 'email', day_offset: 0, subject: 'Checking in', body: 'Hi Asha, following up on the submersible pump.', status: 'pending', scheduled_at: null, sent_at: null, failure_reason: null },
        { id: 'step-2', sequence_id: 'seq-1', position: 1, channel: 'task', day_offset: 3, subject: null, body: 'Call to confirm interest.', status: 'pending', scheduled_at: null, sent_at: null, failure_reason: null },
      ],
    });

    const result = await draftSequence(ORG, LEAD, 'user-1', 'Re-engage');
    expect(result).not.toBeNull();
    expect(result!.status).toBe('draft');
    expect(result!.steps).toHaveLength(2);
    expect(result!.steps[0].channel).toBe('email');
    expect(result!.steps[1].channel).toBe('task');

    const insertChain = __mock.chainsFor('crm_outreach_sequences').find((c) => c.ops.some((o) => o.method === 'insert'));
    const insertArgs = insertChain!.ops.find((o) => o.method === 'insert')!.args[0] as Record<string, unknown>;
    expect(insertArgs.goal).toBe('Re-engage');
    expect(insertArgs.status).toBe('draft');
    expect(insertArgs.created_by).toBe('user-1');
  });

  it('throws 404 when the lead does not exist', async () => {
    __mock.queue('crm_leads', { data: null });
    await expect(draftSequence(ORG, LEAD, 'user-1')).rejects.toMatchObject({ statusCode: 404, code: 'NOT_FOUND' });
  });

  it('throws 409 when the lead already has a live sequence', async () => {
    __mock.queue('crm_leads', { data: leadRow() });
    __mock.queue('crm_outreach_sequences', { data: [{ id: 'existing-1' }] });
    await expect(draftSequence(ORG, LEAD, 'user-1')).rejects.toMatchObject({ statusCode: 409, code: 'ALREADY_ACTIVE' });
  });

  it('returns null and writes nothing when the LLM call fails', async () => {
    __mock.queue('crm_leads', { data: leadRow() });
    __mock.queue('crm_outreach_sequences', { data: [] });
    completeMock.mockRejectedValueOnce(new Error('upstream down'));

    const result = await draftSequence(ORG, LEAD, 'user-1');
    expect(result).toBeNull();
    expect(__mock.chainsFor('crm_outreach_sequences')).toHaveLength(1); // only the hasLiveSequence check — no insert
    expect(__mock.chainsFor('crm_outreach_steps')).toHaveLength(0);
  });

  it('returns null when the LLM reply does not parse', async () => {
    __mock.queue('crm_leads', { data: leadRow() });
    __mock.queue('crm_outreach_sequences', { data: [] });
    completeMock.mockResolvedValueOnce('not json at all');

    const result = await draftSequence(ORG, LEAD, 'user-1');
    expect(result).toBeNull();
  });
});

describe('getSequencesForLead', () => {
  it('attaches steps to each sequence', async () => {
    __mock.queue('crm_outreach_sequences', { data: [{ id: 'seq-1', status: 'active' }, { id: 'seq-2', status: 'completed' }] });
    __mock.queue('crm_outreach_steps', { data: [{ id: 'step-1', sequence_id: 'seq-1' }, { id: 'step-2', sequence_id: 'seq-2' }] });

    const sequences = await getSequencesForLead(ORG, LEAD);
    expect(sequences).toHaveLength(2);
    expect(sequences[0].steps).toEqual([{ id: 'step-1', sequence_id: 'seq-1' }]);
    expect(sequences[1].steps).toEqual([{ id: 'step-2', sequence_id: 'seq-2' }]);
  });
});

describe('updateStep', () => {
  it('edits a step while its sequence is still a draft', async () => {
    __mock.queue('crm_outreach_steps', { data: { id: 'step-1', sequence_id: 'seq-1', org_id: ORG, body: 'Old body' } });
    __mock.queue('crm_outreach_sequences', { data: { status: 'draft' } });
    __mock.queue('crm_outreach_steps', { data: { id: 'step-1', sequence_id: 'seq-1', body: 'New body', day_offset: 5 } });

    const result = await updateStep(ORG, 'step-1', { body: 'New body', day_offset: 5 });
    expect(result.body).toBe('New body');

    const updateChain = __mock.chainsFor('crm_outreach_steps').find((c) => c.ops.some((o) => o.method === 'update'));
    const args = updateChain!.ops.find((o) => o.method === 'update')!.args[0] as Record<string, unknown>;
    expect(args.body).toBe('New body');
    expect(args.day_offset).toBe(5);
  });

  it('throws 409 when the sequence is no longer a draft', async () => {
    __mock.queue('crm_outreach_steps', { data: { id: 'step-1', sequence_id: 'seq-1', org_id: ORG } });
    __mock.queue('crm_outreach_sequences', { data: { status: 'active' } });
    await expect(updateStep(ORG, 'step-1', { body: 'New body' })).rejects.toMatchObject({ statusCode: 409, code: 'NOT_DRAFT' });
  });
});

describe('activateSequence', () => {
  it('schedules every step relative to now and flips the sequence active', async () => {
    const now = Date.now();
    const draftSeqRow = { id: 'seq-1', org_id: ORG, client_id: null, lead_id: LEAD, goal: null, status: 'draft', created_by: null, created_at: new Date(now).toISOString(), activated_at: null, completed_at: null };
    const draftStepRow = { id: 'step-1', sequence_id: 'seq-1', position: 0, channel: 'email', day_offset: 2, subject: 'Hi', body: 'Body', status: 'pending', scheduled_at: null, sent_at: null, failure_reason: null };
    const activeSeqRow = { ...draftSeqRow, status: 'active', activated_at: new Date(now).toISOString() };
    const scheduledStepRow = { ...draftStepRow, scheduled_at: new Date(now + 2 * 86_400_000).toISOString() };

    __mock.queue('crm_outreach_sequences', { data: draftSeqRow }); // loadSequence #1
    __mock.queue('crm_outreach_steps', { data: [draftStepRow] });  // loadStepsFor #1
    __mock.queue('crm_outreach_steps', { data: null });             // per-step scheduled_at update (fire-and-forget)
    __mock.queue('crm_outreach_sequences', { data: null });         // sequence status update (fire-and-forget)
    __mock.queue('crm_outreach_sequences', { data: activeSeqRow }); // loadSequence #2 (final)
    __mock.queue('crm_outreach_steps', { data: [scheduledStepRow] }); // loadStepsFor #2 (final)

    const result = await activateSequence(ORG, 'seq-1');
    expect(result.status).toBe('active');
    expect(result.steps[0].scheduled_at).toBe(scheduledStepRow.scheduled_at);

    const updateChain = __mock.chainsFor('crm_outreach_steps').find((c) => c.ops.some((o) => o.method === 'update') && c.eqs.id === 'step-1');
    const updateArgs = updateChain!.ops.find((o) => o.method === 'update')!.args[0] as Record<string, unknown>;
    const scheduledMs = new Date(updateArgs.scheduled_at as string).getTime();
    expect(Math.abs(scheduledMs - (now + 2 * 86_400_000))).toBeLessThan(5000);
  });

  it('throws 409 when the sequence is not a draft', async () => {
    __mock.queue('crm_outreach_sequences', { data: { id: 'seq-1', status: 'active' } });
    __mock.queue('crm_outreach_steps', { data: [] });
    await expect(activateSequence(ORG, 'seq-1')).rejects.toMatchObject({ statusCode: 409, code: 'NOT_DRAFT' });
  });
});

describe('pauseSequence / resumeSequence', () => {
  it('pauses an active sequence', async () => {
    __mock.queue('crm_outreach_sequences', { data: { id: 'seq-1', status: 'active' } });
    await pauseSequence(ORG, 'seq-1');
    const updateChain = __mock.chainsFor('crm_outreach_sequences').find((c) => c.ops.some((o) => o.method === 'update'));
    const args = updateChain!.ops.find((o) => o.method === 'update')!.args[0] as Record<string, unknown>;
    expect(args.status).toBe('paused');
    expect(updateChain!.eqs.id).toBe('seq-1');
  });

  it('throws 409 when pausing a sequence that is not active', async () => {
    __mock.queue('crm_outreach_sequences', { data: { id: 'seq-1', status: 'draft' } });
    await expect(pauseSequence(ORG, 'seq-1')).rejects.toMatchObject({ statusCode: 409, code: 'BAD_TRANSITION' });
  });

  it('resumes a paused sequence', async () => {
    __mock.queue('crm_outreach_sequences', { data: { id: 'seq-1', status: 'paused' } });
    await resumeSequence(ORG, 'seq-1');
    const updateChain = __mock.chainsFor('crm_outreach_sequences').find((c) => c.ops.some((o) => o.method === 'update'));
    const args = updateChain!.ops.find((o) => o.method === 'update')!.args[0] as Record<string, unknown>;
    expect(args.status).toBe('active');
  });
});

describe('cancelSequence', () => {
  it('skips every pending step and cancels the sequence', async () => {
    __mock.queue('crm_outreach_sequences', { data: { id: 'seq-1', status: 'active' } });
    await cancelSequence(ORG, 'seq-1');

    const stepsUpdate = __mock.chainsFor('crm_outreach_steps').find((c) => c.ops.some((o) => o.method === 'update'));
    expect(stepsUpdate!.eqs.sequence_id).toBe('seq-1');
    expect(stepsUpdate!.eqs.status).toBe('pending');
    const stepsArgs = stepsUpdate!.ops.find((o) => o.method === 'update')!.args[0] as Record<string, unknown>;
    expect(stepsArgs.status).toBe('skipped');

    const seqUpdate = __mock.chainsFor('crm_outreach_sequences').find((c) => c.ops.some((o) => o.method === 'update'));
    const seqArgs = seqUpdate!.ops.find((o) => o.method === 'update')!.args[0] as Record<string, unknown>;
    expect(seqArgs.status).toBe('cancelled');
  });

  it('throws 409 when the sequence is already terminal', async () => {
    __mock.queue('crm_outreach_sequences', { data: { id: 'seq-1', status: 'completed' } });
    await expect(cancelSequence(ORG, 'seq-1')).rejects.toMatchObject({ statusCode: 409, code: 'BAD_TRANSITION' });
  });
});

describe('runDueSteps', () => {
  function dueEmailStep(overrides: Record<string, unknown> = {}) {
    return { id: 'step-1', sequence_id: 'seq-1', org_id: ORG, channel: 'email', subject: 'Checking in', body: 'Hi there', status: 'pending', scheduled_at: new Date(Date.now() - 60_000).toISOString(), sent_at: null, failure_reason: null, ...overrides };
  }
  function dueTaskStep(overrides: Record<string, unknown> = {}) {
    return { id: 'step-1', sequence_id: 'seq-1', org_id: ORG, channel: 'task', subject: null, body: 'Call to confirm', status: 'pending', scheduled_at: new Date(Date.now() - 60_000).toISOString(), sent_at: null, failure_reason: null, ...overrides };
  }

  it('sends a due email step and completes the sequence once nothing else is pending', async () => {
    __mock.queue('crm_outreach_steps', { data: [dueEmailStep()] });
    __mock.queue('crm_outreach_sequences', { data: [{ id: 'seq-1', status: 'active', org_id: ORG, lead_id: LEAD }] });
    __mock.queue('crm_leads', { data: leadRow() });

    const result = await runDueSteps({ orgId: ORG });
    expect(result).toEqual({ executed: 1, completedSequences: 1 });

    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    const sendArgs = sendEmailMock.mock.calls[0][0] as Record<string, unknown>;
    expect(sendArgs.to).toBe('asha@example.com');
    expect(sendArgs.subject).toBe('Checking in');
    expect(sendArgs.lead_id).toBe(LEAD);

    const stepUpdate = __mock.chainsFor('crm_outreach_steps').find((c) => c.ops.some((o) => o.method === 'update'));
    const stepArgs = stepUpdate!.ops.find((o) => o.method === 'update')!.args[0] as Record<string, unknown>;
    expect(stepArgs.status).toBe('sent');
  });

  it('leaves a step on a paused sequence pending, with no lead lookup or send', async () => {
    __mock.queue('crm_outreach_steps', { data: [dueEmailStep({ sequence_id: 'seq-2' })] });
    __mock.queue('crm_outreach_sequences', { data: [{ id: 'seq-2', status: 'paused', org_id: ORG, lead_id: LEAD }] });

    const result = await runDueSteps({ orgId: ORG });
    expect(result).toEqual({ executed: 0, completedSequences: 0 });
    expect(__mock.chainsFor('crm_leads')).toHaveLength(0);
    expect(sendEmailMock).not.toHaveBeenCalled();
    // Only the initial due-steps select touched this table — no update/count query ran.
    expect(__mock.chainsFor('crm_outreach_steps')).toHaveLength(1);
  });

  it('creates a crm_activities task for a due task step and assigns it to the lead owner', async () => {
    __mock.queue('crm_outreach_steps', { data: [dueTaskStep()] });
    __mock.queue('crm_outreach_sequences', { data: [{ id: 'seq-1', status: 'active', org_id: ORG, lead_id: LEAD }] });
    __mock.queue('crm_leads', { data: leadRow({ owner_id: 'owner-1' }) });

    const result = await runDueSteps({ orgId: ORG });
    expect(result).toEqual({ executed: 1, completedSequences: 1 });

    const insertChain = __mock.chainsFor('crm_activities').find((c) => c.ops.some((o) => o.method === 'insert'));
    const insertArgs = insertChain!.ops.find((o) => o.method === 'insert')!.args[0] as Record<string, unknown>;
    expect(insertArgs.owner_id).toBe('owner-1');
    expect(insertArgs.assigned_to).toBe('owner-1');
    expect(insertArgs.lead_id).toBe(LEAD);
    expect(insertArgs.body).toBe('Call to confirm');
  });

  it('fails an email step when the lead has no email on file, without calling sendEmail', async () => {
    __mock.queue('crm_outreach_steps', { data: [dueEmailStep()] });
    __mock.queue('crm_outreach_sequences', { data: [{ id: 'seq-1', status: 'active', org_id: ORG, lead_id: LEAD }] });
    __mock.queue('crm_leads', { data: leadRow({ email: null }) });

    const result = await runDueSteps({ orgId: ORG });
    expect(result.executed).toBe(1);
    expect(sendEmailMock).not.toHaveBeenCalled();

    const stepUpdate = __mock.chainsFor('crm_outreach_steps').find((c) => c.ops.some((o) => o.method === 'update'));
    const stepArgs = stepUpdate!.ops.find((o) => o.method === 'update')!.args[0] as Record<string, unknown>;
    expect(stepArgs.status).toBe('failed');
    expect(stepArgs.failure_reason).toMatch(/no email/i);
  });

  it('fails a task step when the lead has no owner and no one drafted the sequence', async () => {
    __mock.queue('crm_outreach_steps', { data: [dueTaskStep()] });
    __mock.queue('crm_outreach_sequences', { data: [{ id: 'seq-1', status: 'active', org_id: ORG, lead_id: LEAD }] });
    __mock.queue('crm_leads', { data: leadRow({ owner_id: null }) });

    const result = await runDueSteps({ orgId: ORG });
    expect(result.executed).toBe(1);
    expect(__mock.chainsFor('crm_activities')).toHaveLength(0);

    const stepUpdate = __mock.chainsFor('crm_outreach_steps').find((c) => c.ops.some((o) => o.method === 'update'));
    const stepArgs = stepUpdate!.ops.find((o) => o.method === 'update')!.args[0] as Record<string, unknown>;
    expect(stepArgs.status).toBe('failed');
    expect(stepArgs.failure_reason).toMatch(/no one to assign/i);
  });

  it('is a no-op when nothing is due', async () => {
    __mock.queue('crm_outreach_steps', { data: [] });
    const result = await runDueSteps({ orgId: ORG });
    expect(result).toEqual({ executed: 0, completedSequences: 0 });
    expect(__mock.chainsFor('crm_outreach_sequences')).toHaveLength(0);
  });
});
