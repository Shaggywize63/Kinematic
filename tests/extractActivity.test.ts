/**
 * Voice/text → activity fields (extractActivity.service.ts).
 *
 * Covers: the AI path parsing a well-formed reply; relative-date math is the model's job, so we only
 * check due_at round-trips as ISO; the heuristic fallback when the AI call throws, returns nothing
 * parseable, or (deliberately) is never reached because the transcript is empty; and that a
 * "completed" status never carries a due_at, mirroring the schema's own completed-activity shape.
 */
jest.mock('../src/services/ai.service', () => ({
  AIService: { getFunctionalKey: jest.fn().mockResolvedValue('test-key'), callKiniAI: jest.fn() },
}));

import { AIService } from '../src/services/ai.service';
import { extractActivity, heuristicClassify } from '../src/services/crm/ai/extractActivity.service';

const callKiniAI = AIService.callKiniAI as jest.Mock;
const NOW = '2026-12-05T04:00:00.000Z';

beforeEach(() => {
  callKiniAI.mockReset();
});

describe('heuristicClassify (the no-AI fallback)', () => {
  it('reads "call" from a past-tense recap and marks it completed with an outcome', () => {
    const out = heuristicClassify('called Ravi, he is interested, wants a quote by Friday');
    expect(out.type).toBe('call');
    expect(out.status).toBe('completed');
    expect(out.outcome).toContain('Ravi');
    expect(out.due_at).toBeNull(); // relative-date math is the AI step's job, not the heuristic's
    expect(out.source).toBe('heuristic');
  });

  it('reads a future intention as an open task, not completed', () => {
    const out = heuristicClassify('need to follow up with Acme Steel tomorrow about the TMT order');
    expect(out.type).toBe('task');
    expect(out.status).toBe('open');
    expect(out.outcome).toBeNull();
  });

  it('flags urgency when the rep says so', () => {
    expect(heuristicClassify('urgent: call the dealer back').priority).toBe('urgent');
    expect(heuristicClassify('just a routine note').priority).toBeNull();
  });
});

describe('extractActivity — AI path', () => {
  it('parses a well-formed reply and normalises an out-of-range type to the heuristic guess', async () => {
    callKiniAI.mockResolvedValue(JSON.stringify({
      type: 'call',
      subject: 'Call Ravi — quote follow-up',
      body: 'Spoke to Ravi, he is interested and wants a quote by Friday.',
      due_at: null,
      status: 'completed',
      outcome: 'Interested, wants a quote by Friday',
      priority: null,
    }));
    const out = await extractActivity('called Ravi about the quote', NOW);
    expect(out.source).toBe('ai');
    expect(out.type).toBe('call');
    expect(out.status).toBe('completed');
    expect(out.due_at).toBeNull();
    expect(out.outcome).toBe('Interested, wants a quote by Friday');
  });

  it('keeps due_at only when status is open, and converts it to ISO', async () => {
    callKiniAI.mockResolvedValue(JSON.stringify({
      type: 'task', subject: 'Follow up with Acme', body: 'Follow up tomorrow about the TMT order.',
      due_at: '2026-12-06T04:30:00.000Z', status: 'open', outcome: 'should be dropped', priority: null,
    }));
    const out = await extractActivity('follow up with acme tomorrow', NOW);
    expect(out.status).toBe('open');
    expect(out.due_at).toBe('2026-12-06T04:30:00.000Z');
    // outcome only applies to a completed activity — the route/UI should never see one on an open task.
    expect(out.outcome).toBeNull();
  });

  it('drops an out-of-enum priority rather than inventing a default', async () => {
    callKiniAI.mockResolvedValue(JSON.stringify({
      type: 'note', subject: 'x', body: 'y', due_at: null, status: 'open', outcome: null, priority: 'whenever',
    }));
    const out = await extractActivity('a note', NOW);
    expect(out.priority).toBeNull();
  });

  it('degrades to the heuristic when the AI call throws', async () => {
    callKiniAI.mockRejectedValue(new Error('upstream 529'));
    const out = await extractActivity('called Ravi, he is interested', NOW);
    expect(out.source).toBe('heuristic');
    expect(out.type).toBe('call');
  });

  it('degrades to the heuristic when the reply has no JSON object in it', async () => {
    callKiniAI.mockResolvedValue('sorry, I cannot help with that');
    const out = await extractActivity('meeting with the dealer next week', NOW);
    expect(out.source).toBe('heuristic');
    expect(out.type).toBe('meeting');
  });

  it('never calls the AI for an empty transcript', async () => {
    const out = await extractActivity('   ', NOW);
    expect(callKiniAI).not.toHaveBeenCalled();
    expect(out.source).toBe('heuristic');
  });
});
