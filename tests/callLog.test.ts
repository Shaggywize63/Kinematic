/** Call log report: answer time is for INCOMING ANSWERED calls only; filters validated; client strictly scoped. */
const calls: any[] = [];
const seen: Array<[string, ...unknown[]]> = [];
jest.mock('../src/lib/supabase', () => {
  const chain: any = {
    select: () => chain, not: (...a: unknown[]) => { seen.push(['not', ...a]); return chain; },
    eq: (...a: unknown[]) => { seen.push(['eq', ...a]); return chain; },
    or: (...a: unknown[]) => { seen.push(['or', ...a]); return chain; },
    gte: () => chain, lte: () => chain, ilike: (...a: unknown[]) => { seen.push(['ilike', ...a]); return chain; },
    in: () => chain, order: () => chain, range: () => chain, limit: () => chain,
    then: (res: any) => res({ data: calls, error: null, count: calls.length }),
  };
  return { supabaseAdmin: { from: () => chain } };
});
import { summarizeCalls, listCalls } from '../src/services/crm/callLog.service';

const row = (o: any) => ({ call_direction: 'incoming', call_status: 'answered', agent_number: '9000000001', answer_delay_sec: 10, talk_sec: 30, started_at: '2026-12-17T04:30:00Z', ...o });
beforeEach(() => { calls.length = 0; seen.length = 0; });

describe('summarizeCalls', () => {
  it('averages answer time over incoming answered calls only, per agent', async () => {
    calls.push(row({ answer_delay_sec: 10 }), row({ answer_delay_sec: 20 }),
      row({ agent_number: '9000000002', answer_delay_sec: 40 }),
      row({ call_direction: 'outgoing', answer_delay_sec: 99 }),            // outgoing: not a pickup
      row({ call_status: 'missed', answer_delay_sec: null, talk_sec: 0 }));
    const s = await summarizeCalls({ org_id: 'o' });
    expect(s.total).toBe(5);
    expect(s.avg_answer_sec).toBe(23);                                      // (10+20+40)/3
    expect(s.agents.find((a) => a.agent_number === '9000000001')).toMatchObject({ answered: 2, avg_answer_sec: 15, max_answer_sec: 20 });
    expect(s.incoming).toEqual({ total: 4, missed: 1, missed_pct: 25 });
    expect(s.by_direction).toEqual({ incoming: 4, outgoing: 1 });
  });
  it('buckets days in IST (11:30 PM IST stays on its own day)', async () => {
    calls.push(row({ started_at: '2026-12-17T18:00:00Z' }));               // 23:30 IST on the 17th
    expect((await summarizeCalls({ org_id: 'o' })).per_day[0].day).toBe('2026-12-17');
  });
});

describe('filters', () => {
  it('scopes to the client strictly and to own calls when asked', async () => {
    await listCalls({ org_id: 'o', client_id: 'c1', ownUserId: '11111111-1111-4111-8111-111111111111' });
    expect(seen).toContainEqual(['eq', 'client_id', 'c1']);
    expect(seen.some((s) => s[0] === 'or' && String(s[1]).includes('agent_user_id.eq.1111'))).toBe(true);
  });
  it('rejects an unknown status / direction instead of ignoring it', async () => {
    await expect(listCalls({ org_id: 'o', status: 'bogus' })).rejects.toThrow();
    await expect(listCalls({ org_id: 'o', direction: 'sideways' })).rejects.toThrow();
  });
  it('searches by digits of the guest number', async () => {
    await listCalls({ org_id: 'o', q: '+91 98765' });
    expect(seen).toContainEqual(['ilike', 'customer_number', '%9198765%']);
  });
});
