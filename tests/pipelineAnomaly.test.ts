/**
 * pipelineAnomaly.service.ts — pure-stats pipeline anomaly detection
 * (Module 7): lead_volume_drop, win_rate_drop, stage_bottleneck, and the
 * sweep's insert-vs-refresh-vs-notify persistence.
 */
import { createSupabaseMock } from './helpers/supabaseMock';

jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock: make } = require('./helpers/supabaseMock');
  const m = make();
  return { __mock: m, supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { __mock } = require('../src/lib/supabase') as { __mock: ReturnType<typeof createSupabaseMock> };

const notifyUsersMock = jest.fn();
const resolveManagersMock = jest.fn(async () => [] as string[]);
jest.mock('../src/services/notify', () => ({
  notifyUsers: (...args: unknown[]) => notifyUsersMock(...args),
  resolveManagers: (...args: unknown[]) => resolveManagersMock(...args),
}));

import {
  detectLeadVolumeDrop, detectWinRateDrop, detectStageBottlenecks,
  runPipelineAnomalySweep, listActiveAnomalies, acknowledgeAnomaly,
} from '../src/services/crm/ai/pipelineAnomaly.service';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

function daysAgoIso(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

beforeEach(() => {
  __mock.reset();
  notifyUsersMock.mockReset();
  resolveManagersMock.mockReset();
  resolveManagersMock.mockImplementation(async () => []);
});

describe('detectLeadVolumeDrop', () => {
  it('flags a sharp drop vs. the prior 3 weeks', async () => {
    const rows: Array<{ org_id: string; created_at: string }> = [];
    // Baseline window (days 8-28 ago): 2/day for 21 days = 42 leads.
    for (let d = 8; d < 29; d++) for (let i = 0; i < 2; i++) rows.push({ org_id: ORG, created_at: daysAgoIso(d) });
    // Current window (last 7 days): 0 leads — total drop.
    __mock.queue('crm_leads', { data: rows });

    const findings = await detectLeadVolumeDrop(ORG);
    expect(findings).toHaveLength(1);
    expect(findings[0].kind).toBe('lead_volume_drop');
    expect(findings[0].severity).toBe('high');
    expect(findings[0].metric_value).toBe(0);
  });

  it('does not flag when volume is merely steady', async () => {
    const rows: Array<{ org_id: string; created_at: string }> = [];
    for (let d = 0; d < 28; d++) for (let i = 0; i < 2; i++) rows.push({ org_id: ORG, created_at: daysAgoIso(d) });
    __mock.queue('crm_leads', { data: rows });

    const findings = await detectLeadVolumeDrop(ORG);
    expect(findings).toHaveLength(0);
  });

  it('ignores an org with too little prior volume to be meaningful', async () => {
    // Only 3 leads total in the baseline window — below the 1/day floor.
    const rows = [
      { org_id: ORG, created_at: daysAgoIso(10) },
      { org_id: ORG, created_at: daysAgoIso(15) },
      { org_id: ORG, created_at: daysAgoIso(20) },
    ];
    __mock.queue('crm_leads', { data: rows });

    const findings = await detectLeadVolumeDrop(ORG);
    expect(findings).toHaveLength(0);
  });
});

describe('detectWinRateDrop', () => {
  function closedRows(wonCurrent: number, closedCurrent: number, wonBaseline: number, closedBaseline: number) {
    const rows: Array<{ org_id: string; status: string; actual_close_date: string }> = [];
    for (let i = 0; i < closedCurrent; i++) rows.push({ org_id: ORG, status: i < wonCurrent ? 'won' : 'lost', actual_close_date: daysAgoIso(5).slice(0, 10) });
    for (let i = 0; i < closedBaseline; i++) rows.push({ org_id: ORG, status: i < wonBaseline ? 'won' : 'lost', actual_close_date: daysAgoIso(40).slice(0, 10) });
    return rows;
  }

  it('flags a sharp win-rate drop with enough closed deals in both windows', async () => {
    // Baseline: 8/10 won = 80%. Current: 1/10 won = 10%. Drop = 70pp.
    __mock.queue('crm_deals', { data: closedRows(1, 10, 8, 10) });
    const findings = await detectWinRateDrop(ORG);
    expect(findings).toHaveLength(1);
    expect(findings[0].kind).toBe('win_rate_drop');
    expect(findings[0].severity).toBe('high');
  });

  it('does not flag without enough closed deals in the current window', async () => {
    // Only 2 closed this period — below WR_MIN_CLOSED_PER_WINDOW.
    __mock.queue('crm_deals', { data: closedRows(0, 2, 8, 10) });
    const findings = await detectWinRateDrop(ORG);
    expect(findings).toHaveLength(0);
  });

  it('does not flag a mild dip', async () => {
    // Baseline 70%, current 60% — only a 10pp drop, below the 20pp bar.
    __mock.queue('crm_deals', { data: closedRows(6, 10, 7, 10) });
    const findings = await detectWinRateDrop(ORG);
    expect(findings).toHaveLength(0);
  });
});

describe('detectStageBottlenecks', () => {
  const STAGE = 'stage-1';

  it('flags a stage where most open deals are stuck past 2x the historical dwell time', async () => {
    // 4 open deals in the stage, 3 of them stuck (entered long ago).
    const openDeals = [1, 2, 3, 4].map((n) => ({
      id: `deal-${n}`, org_id: ORG, client_id: null, stage_id: STAGE, created_at: daysAgoIso(50),
      crm_deal_stages: { name: 'Negotiation', stage_type: 'open' },
    }));
    __mock.queue('crm_deals', { data: openDeals });
    // deal-1..3 entered this stage 30 days ago; deal-4 entered 1 day ago (not stuck).
    __mock.queue('crm_deal_history', {
      data: [
        { deal_id: 'deal-1', changed_at: daysAgoIso(30) },
        { deal_id: 'deal-2', changed_at: daysAgoIso(30) },
        { deal_id: 'deal-3', changed_at: daysAgoIso(30) },
        { deal_id: 'deal-4', changed_at: daysAgoIso(1) },
      ],
    });
    // Historical dwell for this stage: median ~2 days — so 30 days is way over 2x.
    __mock.queue('crm_deal_history', {
      data: [
        { from_stage_id: STAGE, time_in_previous_stage_seconds: 86_400 * 2 },
        { from_stage_id: STAGE, time_in_previous_stage_seconds: 86_400 * 2 },
        { from_stage_id: STAGE, time_in_previous_stage_seconds: 86_400 * 3 },
      ],
    });

    const findings = await detectStageBottlenecks(ORG);
    expect(findings).toHaveLength(1);
    expect(findings[0].kind).toBe('stage_bottleneck');
    expect(findings[0].scope).toEqual({ stage_id: STAGE, stage_name: 'Negotiation' });
    expect(findings[0].metric_value).toBe(3);
  });

  it('returns nothing when there are no open deals', async () => {
    __mock.queue('crm_deals', { data: [] });
    const findings = await detectStageBottlenecks(ORG);
    expect(findings).toHaveLength(0);
    // No history queries should even happen once there are no open deals.
    expect(__mock.chainsFor('crm_deal_history')).toHaveLength(0);
  });

  it('does not flag a stage without enough historical samples to trust', async () => {
    const openDeals = [1, 2, 3].map((n) => ({
      id: `deal-${n}`, org_id: ORG, client_id: null, stage_id: STAGE, created_at: daysAgoIso(50),
      crm_deal_stages: { name: 'Negotiation', stage_type: 'open' },
    }));
    __mock.queue('crm_deals', { data: openDeals });
    __mock.queue('crm_deal_history', { data: [] }); // entered-at lookup
    __mock.queue('crm_deal_history', { data: [{ from_stage_id: STAGE, time_in_previous_stage_seconds: 86_400 }] }); // only 1 sample

    const findings = await detectStageBottlenecks(ORG);
    expect(findings).toHaveLength(0);
  });
});

describe('runPipelineAnomalySweep', () => {
  it('opens a new row and notifies managers for a high-severity finding', async () => {
    // lead_volume_drop: total drop -> high severity.
    const rows: Array<{ org_id: string; created_at: string }> = [];
    for (let d = 8; d < 29; d++) for (let i = 0; i < 2; i++) rows.push({ org_id: ORG, created_at: daysAgoIso(d) });
    __mock.queue('crm_leads', { data: rows });
    // win_rate_drop's crm_deals query: empty, no finding.
    __mock.queue('crm_deals', { data: [] });
    // stage_bottleneck's open-deals crm_deals query: empty -> returns early, no history calls.
    __mock.queue('crm_deals', { data: [] });

    // Persistence: no existing active row -> insert.
    __mock.queue('crm_pipeline_anomalies', { data: [] }); // existing-check
    __mock.queue('crm_pipeline_anomalies', { data: { id: 'anomaly-1' } }); // insert

    resolveManagersMock.mockImplementation(async () => ['manager-1']);

    const result = await runPipelineAnomalySweep({ orgId: ORG });
    expect(result).toEqual({ checked: 1, opened: 1, refreshed: 0 });

    const insertChain = __mock.chainsFor('crm_pipeline_anomalies').find((c) => c.ops.some((o) => o.method === 'insert'));
    const insertArgs = insertChain!.ops.find((o) => o.method === 'insert')!.args[0] as Record<string, unknown>;
    expect(insertArgs.kind).toBe('lead_volume_drop');
    expect(insertArgs.severity).toBe('high');

    expect(notifyUsersMock).toHaveBeenCalledTimes(1);
    const [recipients, payload] = notifyUsersMock.mock.calls[0];
    expect(recipients).toEqual(['manager-1']);
    expect(payload.kind).toBe('pipeline_anomaly_detected');
  });

  it('refreshes an existing unacknowledged row instead of duplicating it, and does not re-notify', async () => {
    const rows: Array<{ org_id: string; created_at: string }> = [];
    for (let d = 8; d < 29; d++) for (let i = 0; i < 2; i++) rows.push({ org_id: ORG, created_at: daysAgoIso(d) });
    __mock.queue('crm_leads', { data: rows });
    __mock.queue('crm_deals', { data: [] });
    __mock.queue('crm_deals', { data: [] });

    __mock.queue('crm_pipeline_anomalies', { data: [{ id: 'existing-1', scope: {} }] }); // existing-check finds a match
    __mock.queue('crm_pipeline_anomalies', { data: null }); // update

    const result = await runPipelineAnomalySweep({ orgId: ORG });
    expect(result).toEqual({ checked: 1, opened: 0, refreshed: 1 });

    const updateChain = __mock.chainsFor('crm_pipeline_anomalies').find((c) => c.ops.some((o) => o.method === 'update'));
    expect(updateChain!.eqs.id).toBe('existing-1');
    expect(notifyUsersMock).not.toHaveBeenCalled();
  });

  it('is a no-op when nothing is anomalous', async () => {
    const rows: Array<{ org_id: string; created_at: string }> = [];
    for (let d = 0; d < 28; d++) for (let i = 0; i < 2; i++) rows.push({ org_id: ORG, created_at: daysAgoIso(d) });
    __mock.queue('crm_leads', { data: rows });
    __mock.queue('crm_deals', { data: [] });
    __mock.queue('crm_deals', { data: [] });

    const result = await runPipelineAnomalySweep({ orgId: ORG });
    expect(result).toEqual({ checked: 0, opened: 0, refreshed: 0 });
    expect(__mock.chainsFor('crm_pipeline_anomalies')).toHaveLength(0);
  });
});

describe('listActiveAnomalies', () => {
  it('sorts high severity before medium/low regardless of DB order', async () => {
    __mock.queue('crm_pipeline_anomalies', {
      data: [
        { id: '1', severity: 'low', detected_at: daysAgoIso(1) },
        { id: '2', severity: 'high', detected_at: daysAgoIso(2) },
        { id: '3', severity: 'medium', detected_at: daysAgoIso(0.5) },
      ],
    });
    const rows = await listActiveAnomalies(ORG, null) as Array<{ id: string }>;
    expect(rows.map((r) => r.id)).toEqual(['2', '3', '1']);
  });
});

describe('acknowledgeAnomaly', () => {
  it('sets acknowledged_at/acknowledged_by only', async () => {
    __mock.queue('crm_pipeline_anomalies', { data: null });
    await acknowledgeAnomaly(ORG, 'anomaly-1', 'user-1');
    const chain = __mock.chainsFor('crm_pipeline_anomalies')[0];
    const args = chain.ops.find((o) => o.method === 'update')!.args[0] as Record<string, unknown>;
    expect(args.acknowledged_by).toBe('user-1');
    expect(args.acknowledged_at).toBeTruthy();
    expect(chain.eqs.id).toBe('anomaly-1');
    expect(chain.eqs.org_id).toBe(ORG);
  });
});
