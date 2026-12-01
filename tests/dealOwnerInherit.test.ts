/**
 * createDeal owner resolution.
 *
 * A deal created directly off a lead (the app/web "new deal" linked to a lead,
 * which does not send owner_id) must inherit that lead's owner — the same rule
 * convertLead applies. Without it the deal came out unowned and every
 * owner-based report (Engineer Scorecard, Business Report by engineer, team
 * rollups) silently dropped it. Explicit owner_id still wins; no lead + no owner
 * stays null.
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
import { createDeal } from '../src/services/crm/deals.service';

const ORG = '00000000-0000-0000-0000-0000000000aa';
const LEAD = '11111111-1111-1111-1111-111111111111';
const LEAD_OWNER = '22222222-2222-2222-2222-222222222222';
const EXPLICIT_OWNER = '33333333-3333-3333-3333-333333333333';
const CREATOR = '44444444-4444-4444-4444-444444444444';
const PIPE = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const STAGE = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

/** Pull the owner_id that createDeal tried to INSERT into crm_deals. */
function insertedOwnerId(): unknown {
  const chain = __mock.chainsFor('crm_deals').find((c) => c.ops.some((o) => o.method === 'insert'));
  const op = chain?.ops.find((o) => o.method === 'insert');
  return (op?.args?.[0] as Record<string, unknown> | undefined)?.owner_id;
}

beforeEach(() => {
  __mock.reset();
  // custom-field defs (validateAndStampCustomFields) and the deal insert echo.
  __mock.setDefault('crm_custom_field_defs', { data: [], error: null });
  __mock.setDefault('crm_deals', { data: [{ id: 'deal-1', stage_id: STAGE, amount: 0 }], error: null });
  __mock.setDefault('crm_deal_history', { data: [], error: null });
});

describe('createDeal owner inheritance', () => {
  it('inherits the linked lead owner when no owner_id is supplied', async () => {
    __mock.queue('crm_leads', { data: [{ owner_id: LEAD_OWNER }], error: null });
    await createDeal(ORG, { name: 'D', pipeline_id: PIPE, stage_id: STAGE, lead_id: LEAD }, CREATOR);
    expect(insertedOwnerId()).toBe(LEAD_OWNER);
  });

  it('keeps an explicit owner_id over the lead owner', async () => {
    __mock.queue('crm_leads', { data: [{ owner_id: LEAD_OWNER }], error: null });
    await createDeal(ORG, { name: 'D', pipeline_id: PIPE, stage_id: STAGE, lead_id: LEAD, owner_id: EXPLICIT_OWNER }, CREATOR);
    expect(insertedOwnerId()).toBe(EXPLICIT_OWNER);
  });

  it('leaves owner null when there is no linked lead and no explicit owner', async () => {
    await createDeal(ORG, { name: 'D', pipeline_id: PIPE, stage_id: STAGE }, CREATOR);
    expect(insertedOwnerId()).toBeNull();
  });
});
