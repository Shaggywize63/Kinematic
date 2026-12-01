/**
 * Tenant gating: a customer must not see another customer's existence, and a
 * user must not see a colleague's leads unless somebody granted that.
 *
 * Two real leaks, both reported from Aadinath Peripherals & Consumables:
 *
 *  1. The Activity Management "Client Organization" picker (GET
 *     /api/v1/misc/clients) listed EVERY active client on the platform to
 *     Aadinath's own staff. A customer's admin tier is not a platform role but
 *     is spelled with the same `role` values (`admin`, `sub_admin`, …), so the
 *     "management sees all client names" branch matched them. Aadinath runs on
 *     one `admin` plus seven `sub_admin` logins — all of them saw all 17
 *     customers by name.
 *
 *  2. A newly added user saw every lead in the client. `org_role_data_scope`
 *     does NOT default to null when no designation is assigned — it defaults
 *     to 'all' (resolveRoleContext) — so the own-scope predicate never fired
 *     for them, while colleagues who DID have an 'own' designation were
 *     correctly restricted.
 *
 * Both are pinned here by the query the handler builds / the predicate's answer.
 */
import express from 'express';
import request from 'supertest';
import { createSupabaseMock } from './helpers/supabaseMock';

jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock: make } = require('./helpers/supabaseMock');
  const m = make();
  return { __mock: m, supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});

let CURRENT_USER: Record<string, unknown> = {};
jest.mock('../src/middleware/auth', () => ({
  ...jest.requireActual('../src/middleware/auth'),
  requireAuth: (req: any, _res: any, next: any) => { req.user = CURRENT_USER; next(); },
  requireRole: () => (_req: any, _res: any, next: any) => next(),
}));
jest.mock('../src/middleware/rbac', () => ({
  ...jest.requireActual('../src/middleware/rbac'),
  requireModule: () => (_req: any, _res: any, next: any) => next(),
  requireModuleAccess: () => (_req: any, _res: any, next: any) => next(),
  requireAnyModuleAccess: () => (_req: any, _res: any, next: any) => next(),
}));

const mock = (require('../src/lib/supabase') as { __mock: ReturnType<typeof createSupabaseMock> }).__mock;

const AADINATH = 'c8114586-86f5-446e-8944-287d6bdd273a';
const AADINATH_ORG = '28098501-d112-4ddf-b827-847372d66dbc';
const OTHER_CLIENT = 'f2e0ad7a-da54-4bbf-8bcf-84d4246d9a7d';

function app() {
  const a = express();
  a.use(express.json());
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  a.use('/api/v1/misc', require('../src/routes/misc.routes').default);
  return a;
}

/** Every client row the picker could return if nothing filtered it. */
const ALL_CLIENTS = [
  { id: AADINATH, name: 'Aadinath Peripherals & Consumables' },
  { id: OTHER_CLIENT, name: 'EFocus Instruments' },
  { id: '00000000-0000-4000-8000-000000000003', name: 'Mr. Water' },
];

describe('GET /misc/clients — the client-organization picker', () => {
  beforeEach(() => { mock.reset(); mock.setDefault('clients', { data: ALL_CLIENTS, error: null }); });

  // The reported bug: a customer's own admin tier must not enumerate the platform.
  for (const role of ['admin', 'sub_admin', 'main_admin', 'hr', 'city_manager', 'supervisor', 'client', 'executive']) {
    it(`a client-pinned ${role} is narrowed to their own client`, async () => {
      CURRENT_USER = { id: 'u1', role, org_id: AADINATH_ORG, client_id: AADINATH };
      await request(app()).get('/api/v1/misc/clients').expect(200);
      const chain = mock.chainsFor('clients')[0];
      expect(chain.eqs.id).toBe(AADINATH);
      // Narrowed by client, never by the caller-supplied org alone.
      expect(chain.ors).toHaveLength(0);
    });
  }

  it('does not narrow a platform user who is not pinned to a client', async () => {
    CURRENT_USER = { id: 'u2', role: 'super_admin', org_id: AADINATH_ORG, client_id: null };
    await request(app()).get('/api/v1/misc/clients').expect(200);
    expect(mock.chainsFor('clients')[0].eqs.id).toBeUndefined();
  });

  it('keeps the own-org filter for a non-management user with no client pin', async () => {
    CURRENT_USER = { id: 'u3', role: 'executive', org_id: AADINATH_ORG, client_id: null };
    await request(app()).get('/api/v1/misc/clients').expect(200);
    const chain = mock.chainsFor('clients')[0];
    expect(chain.eqs.id).toBeUndefined();
    expect(chain.eqs.org_id).toBe(AADINATH_ORG);
  });

  it('a cross-org viewer still gets their allow-listed orgs, not a client pin', async () => {
    CURRENT_USER = { id: 'u4', role: 'admin', org_id: AADINATH_ORG, client_id: null, viewer_org_ids: ['org-b'] };
    await request(app()).get('/api/v1/misc/clients').expect(200);
    const chain = mock.chainsFor('clients')[0];
    expect(chain.eqs.id).toBeUndefined();
    expect(chain.ops.some((o) => o.method === 'in' && o.args[0] === 'org_id')).toBe(true);
  });
});

describe('crmOwnScope — who is restricted to their own records', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { crmOwnScope } = require('../src/routes/crm.routes');
  const req = (project: string) => ({ projectKey: project, headers: {} } as any);
  const KIN = 'kinematic';

  it('restricts a user whose designation says data_scope=own', () => {
    expect(crmOwnScope(req(KIN), { role: 'executive', org_role_name: 'Sales Executive', org_role_data_scope: 'own' })).toBe(true);
  });

  // The reported bug: no designation assigned yet.
  it('restricts a frontline user with NO designation (the default is not "see everything")', () => {
    expect(crmOwnScope(req(KIN), { role: 'executive', org_role_name: undefined, org_role_data_scope: 'all' })).toBe(true);
  });

  it('does NOT restrict an admin tier with no designation — they run the client', () => {
    for (const role of ['admin', 'super_admin', 'main_admin', 'client', 'sub_admin', 'hr', 'city_manager', 'supervisor']) {
      expect(crmOwnScope(req(KIN), { role, org_role_name: undefined, org_role_data_scope: 'all' })).toBe(false);
    }
  });

  it('honours a designation that grants wider scope', () => {
    for (const scope of ['team', 'all']) {
      expect(crmOwnScope(req(KIN), { role: 'executive', org_role_name: 'Manager', org_role_data_scope: scope })).toBe(false);
    }
  });

  it('uses org_role_name, so an additional-only role assignment is not wrongly restricted', () => {
    // users.org_role_id is null but a user_roles row resolved a designation.
    expect(crmOwnScope(req(KIN), { role: 'executive', org_role_name: 'Manager', org_role_data_scope: 'team' })).toBe(false);
  });

  it('leaves the Tata `default` project exactly as it was', () => {
    for (const me of [
      { role: 'executive', org_role_name: undefined, org_role_data_scope: 'all' },
      { role: 'executive', org_role_name: 'Sales Executive', org_role_data_scope: 'own' },
    ]) {
      expect(crmOwnScope(req('default'), me)).toBe(false);
    }
  });
});
