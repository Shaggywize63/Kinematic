/**
 * Bug: editing a connected-B2B (Spark & Ray) lead's "Plant / Unit" field to a
 * genuinely different name (not just a re-casing, e.g. "Kidderpore, kolkata" ->
 * "Packaging Plant") silently did nothing — the lead kept showing the old plant.
 *
 * Root cause: PATCH /leads/:id passed the lead's own (just-fetched, therefore
 * STALE — the edit never writes to the `site_id` column directly) `site_id` into
 * applyLeadStructure alongside the newly typed `plant` name. findOrCreateSite
 * trusts an explicit id over a differing name (it only re-cases on an exact,
 * case-insensitive match — see leadStructureSiteRecase.test.ts), so the stale id
 * always won and the rename was dropped on the floor.
 *
 * Fix: the PATCH handler now forwards whatever `site_id` the EDIT's own payload
 * carried (same convention as group_id/location_id) instead of the lead row's
 * pre-existing value. No caller sends one, so plant resolution falls through to
 * findOrCreateSite's name-based lookup/create — exactly like the create path and
 * the documented PlantPicker contract ("the backend de-dupes/creates sites by
 * name").
 */
import express from 'express';
import request from 'supertest';
import { createSupabaseMock } from './helpers/supabaseMock';

jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock: make } = require('./helpers/supabaseMock');
  const m = make();
  return { __mock: m, supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});
let mockUser: Record<string, unknown> = {};
jest.mock('../src/middleware/auth', () => ({
  ...jest.requireActual('../src/middleware/auth'),
  requireAuth: (req: any, _res: any, next: any) => { req.user = { ...mockUser }; next(); },
  requireRole: () => (_req: any, _res: any, next: any) => next(),
}));
jest.mock('../src/middleware/rbac', () => ({
  ...jest.requireActual('../src/middleware/rbac'),
  requireModule: () => (_req: any, _res: any, next: any) => next(),
  requireModuleAccess: () => (_req: any, _res: any, next: any) => next(),
  requireAnyModuleAccess: () => (_req: any, _res: any, next: any) => next(),
  moduleAccessAllowed: () => true,
}));
jest.mock('../src/utils/demoCrm', () => ({ demoCrmMiddleware: (_req: any, _res: any, next: any) => next() }));
jest.mock('../src/lib/oauth/store', () => ({ recordAudit: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../src/services/crm/leads.service', () => ({
  ...jest.requireActual('../src/services/crm/leads.service'),
  updateLead: jest.fn(),
}));
// Only applyLeadStructure is faked — everything else in visitBridge.service
// (stampLeadHeader, stampParentCompanyOnLeads, …) runs for real against the
// supabase mock, same as the other route-level tests.
jest.mock('../src/services/crm/visitBridge.service', () => ({
  ...jest.requireActual('../src/services/crm/visitBridge.service'),
  applyLeadStructure: jest.fn(),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { __mock } = require('../src/lib/supabase') as { __mock: ReturnType<typeof createSupabaseMock> };
import * as leadsSvc from '../src/services/crm/leads.service';
import * as visitBridge from '../src/services/crm/visitBridge.service';
import { SPARK_CLIENT_ID } from '../src/lib/b2bClients';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const crmRouter = require('../src/routes/crm.routes').default as express.Router;

const updateLead = leadsSvc.updateLead as unknown as jest.Mock;
const applyLeadStructure = visitBridge.applyLeadStructure as unknown as jest.Mock;

const ORG = '00000000-0000-0000-0000-0000000000aa';
const REP = '11111111-1111-1111-1111-111111111111';
const LEAD = '77777777-7777-7777-7777-777777777777';
const OLD_SITE_ID = '88888888-8888-8888-8888-888888888888';
const ACCOUNT_ID = '99999999-9999-9999-9999-999999999999';

const app = express();
app.use(express.json());
app.use('/crm', crmRouter);

beforeEach(() => {
  __mock.reset();
  mockUser = { id: REP, org_id: ORG, client_id: SPARK_CLIENT_ID, role: 'executive', org_role_data_scope: 'own' };
  // "only the creator may edit" check reads this row first.
  __mock.setDefault('crm_leads', () => ({ data: { created_by: REP, client_id: SPARK_CLIENT_ID } }));
  __mock.setDefault('crm_settings', () => ({ data: [] }));
  applyLeadStructure.mockReset().mockResolvedValue({
    account_id: ACCOUNT_ID, group_id: null, site_id: 'resolved-by-name', contact_ids: [], display_name: 'ITC Limited · Packaging Plant',
  });
  // The lead as it stands right after the direct-column update: still carrying
  // its OLD, pre-existing site_id, because the edit never sends `site_id` as a
  // column to write — it is exactly what makes the stale value stale.
  updateLead.mockReset().mockImplementation(async (_org: string, id: string, patch: any) => ({
    id, account_id: ACCOUNT_ID, company: 'ITC Limited - Tobacco Division', industry: 'Tobacco',
    owner_id: REP, first_name: 'Suneel', last_name: 'Swami', client_id: SPARK_CLIENT_ID,
    department: 'Assistant Technologist - Packaging', requirement: 'Explore ROI for PIAB Vacuum Pump',
    site_id: OLD_SITE_ID, ...patch,
  }));
});

it('does not pin plant resolution to the lead\'s existing (pre-edit) site_id', async () => {
  const res = await request(app).patch(`/crm/leads/${LEAD}`).send({
    status: 'working', plant: 'Packaging Plant',
  });

  expect(res.status).toBe(200);
  expect(applyLeadStructure).toHaveBeenCalledTimes(1);
  const input = applyLeadStructure.mock.calls[0][1];
  expect(input.plant).toBe('Packaging Plant');
  // The regression: this must NOT be the lead's stale, pre-existing site id —
  // that pins findOrCreateSite to the OLD site by id, so a renamed/changed plant
  // is silently ignored (see leadStructureSiteRecase.test.ts: an id match only
  // ever re-cases, it never adopts a genuinely different name).
  expect(input.site_id).not.toBe(OLD_SITE_ID);
  expect(input.site_id).toBeNull();
});

it('still resolves by null site_id when the plant text is left unchanged', async () => {
  await request(app).patch(`/crm/leads/${LEAD}`).send({ plant: 'Kidderpore, kolkata' });

  const input = applyLeadStructure.mock.calls[0][1];
  expect(input.plant).toBe('Kidderpore, kolkata');
  expect(input.site_id).toBeNull();
});
