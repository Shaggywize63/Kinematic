/**
 * moveStage() — used by the Kanban drag-and-drop (DealKanban.tsx) and the AI
 * crm_move_deal_stage tool — is the everyday way a rep closes a deal. It used
 * to only stamp `actual_close_date` on the first move into a won/lost stage
 * and never flip `status`, so a Kanban-dragged win stayed `status: 'open'`
 * forever: invisible to any plain status='won' filter, and — because the
 * deal_won/deal_lost automations below are gated on the status flip, not the
 * stage move — the deal_won automation never fired for a drag-to-Won either.
 * Business Report / Engineer Scorecard / incentives already tolerate this via
 * a stage_type fallback, but the raw `status` column and the automations do
 * not. winDeal()/loseDeal() (the explicit "Win"/"Lose" actions) already set
 * both; this brings moveStage() to the same standard.
 */
import { createSupabaseMock } from './helpers/supabaseMock';

jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock: make } = require('./helpers/supabaseMock');
  const m = make();
  return { __mock: m, supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});
jest.mock('../src/services/crm/automations.service', () => ({
  fireForTrigger: jest.fn().mockResolvedValue(undefined),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { __mock } = require('../src/lib/supabase') as { __mock: ReturnType<typeof createSupabaseMock> };
import { moveStage } from '../src/services/crm/deals.service';

const ORG = '00000000-0000-0000-0000-0000000000aa';
const DEAL = '11111111-1111-1111-1111-111111111111';
const OPEN_STAGE = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const WON_STAGE = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const LOST_STAGE = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

/** The payload moveStage() sent to `.update(...)` on crm_deals. */
function updatePayload(): Record<string, unknown> {
  const chain = __mock.chainsFor('crm_deals').find((c) => c.ops.some((o) => o.method === 'update'));
  const op = chain?.ops.find((o) => o.method === 'update');
  return (op?.args?.[0] as Record<string, unknown>) ?? {};
}

beforeEach(() => {
  __mock.reset();
  __mock.setDefault('crm_deal_history', { data: [], error: null });
  __mock.setDefault('notifications', { data: [], error: null });
  __mock.setDefault('client_feature_flags', { data: [], error: null });
});

function mockDealAt(stageId: string, extra: Record<string, unknown> = {}) {
  // getDeal() — the current row, before the move.
  __mock.queue('crm_deals', { data: { id: DEAL, stage_id: stageId, status: 'open', amount: 1000, owner_id: null, client_id: 'c1', ...extra } });
}

describe('moveStage — status follows the stage into won/lost', () => {
  it('sets status=won and stamps actual_close_date on a drag into a Won stage', async () => {
    mockDealAt(OPEN_STAGE);
    __mock.queue('crm_deal_stages', { data: { stage_type: 'won' } }); // the target stage lookup
    __mock.queue('crm_deals', { data: { id: DEAL, stage_id: WON_STAGE, status: 'won', amount: 1000 } }); // update().select().single() echo

    await moveStage(ORG, DEAL, WON_STAGE);

    const payload = updatePayload();
    expect(payload.status).toBe('won');
    expect(payload.actual_close_date).toBe(new Date().toISOString().slice(0, 10));
  });

  it('sets status=lost on a drag into a Lost stage', async () => {
    mockDealAt(OPEN_STAGE);
    __mock.queue('crm_deal_stages', { data: { stage_type: 'lost' } });
    __mock.queue('crm_deals', { data: { id: DEAL, stage_id: LOST_STAGE, status: 'lost', amount: 1000 } });

    await moveStage(ORG, DEAL, LOST_STAGE);

    expect(updatePayload().status).toBe('lost');
  });

  it('does not touch status when moving between two open stages', async () => {
    const OTHER_OPEN = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
    mockDealAt(OPEN_STAGE);
    __mock.queue('crm_deal_stages', { data: { stage_type: 'open' } });
    __mock.queue('crm_deals', { data: { id: DEAL, stage_id: OTHER_OPEN, status: 'open', amount: 1000 } });

    await moveStage(ORG, DEAL, OTHER_OPEN);

    const payload = updatePayload();
    expect(payload.status).toBeUndefined();
    expect(payload.actual_close_date).toBeUndefined();
  });

  it('does not re-stamp an already-set actual_close_date (winDeal/loseDeal pass their own)', async () => {
    const { updateDeal } = require('../src/services/crm/deals.service');
    mockDealAt(OPEN_STAGE);
    __mock.queue('crm_deal_stages', { data: { stage_type: 'won' } });
    __mock.queue('crm_deals', { data: { id: DEAL, stage_id: WON_STAGE, status: 'won', amount: 1000 } });

    await updateDeal(ORG, DEAL, { stage_id: WON_STAGE, status: 'won', actual_close_date: '2026-01-15' });

    const payload = updatePayload();
    expect(payload.actual_close_date).toBe('2026-01-15');
    expect(payload.status).toBe('won');
  });
});
