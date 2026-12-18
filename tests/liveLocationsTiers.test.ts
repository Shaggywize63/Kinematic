/**
 * GET /analytics/live-locations — who reaches the live map, and with what.
 *
 * Two defects this pins down, both of which hid most of a hierarchy-RBAC
 * tenant's roster (KOF: 21 seats, 10 visible):
 *
 *  1. The `live_tracking_includes_managers` flag was read with
 *     `user.client_id`. A platform viewer has none, so `clientHasFlag(null, …)`
 *     is always false and reaching an opted-in tenant through the dashboard's
 *     client picker silently fell back to the field-reps-only map. The flag
 *     must be keyed off the EFFECTIVE client (JWT, else X-Client-Id).
 *  2. The payload carried only the preset `role`, which is `sub_admin` for
 *     every KOF seat, so the dashboard could not tell a rep from the
 *     supervisor over them. It now carries `designation` + `data_scope`, and
 *     `includes_managers` so the page mirrors the server's decision instead of
 *     keeping a second, cruder rule of its own.
 */
const flagCalls: Array<{ clientId: unknown; flag: string }> = [];
let flagValue = true;

const rows: Record<string, { data: unknown; error: null | { message: string } }> = {};

jest.mock('../src/lib/supabase', () => {
  const make = (table: string) => {
    const chain: any = { __table: table };
    for (const m of ['select', 'eq', 'is', 'not', 'or', 'in', 'gte', 'order', 'limit', 'maybeSingle', 'single']) {
      chain[m] = jest.fn(() => chain);
    }
    chain.then = (resolve: any, reject: any) =>
      Promise.resolve(rows[table] ?? { data: [], error: null }).then(resolve, reject);
    return chain;
  };
  return { supabaseAdmin: { from: jest.fn((t: string) => make(t)) } };
});
jest.mock('../src/lib/clientFlags', () => ({
  clientHasFlag: jest.fn(async (clientId: unknown, flag: string) => {
    flagCalls.push({ clientId, flag });
    return flagValue;
  }),
  getClientSettings: jest.fn(async () => ({})),
}));
jest.mock('../src/services/supervisor-scope.service', () => ({
  fieldForceScopeIds: jest.fn(async () => null),
  // getLiveLocations reads the trailing-specific resolver; unrestricted here so these
  // cases pin down the tier rules alone, not the supervisor subtree.
  trailingScopeIds: jest.fn(async () => null),
}));
jest.mock('../src/services/attendanceRules.store', () => ({
  rulesForClients: jest.fn(async () => ({})),
  lateFields: jest.fn(() => ({})),
}));
jest.mock('../src/lib/logger', () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() } }));

import { getLiveLocations } from '../src/controllers/analytics.controller';

const ORG = 'dc331b20-8205-4b82-8fa3-43799be61105';
const KOF = 'cfe0a95b-88a7-4985-bbe7-d095611abbd0';

/** KOF's real shape: every seat is `sub_admin` or `client`; only the
 *  designation's data_scope separates a rep from a manager. */
const seat = (name: string, role: string, designation: string | null, scope: string | null) => ({
  id: `id-${name}`, name, employee_id: name.toUpperCase(), role,
  org_role: designation === null && scope === null ? null : [{ name: designation, data_scope: scope }],
  last_latitude: 12.9, last_longitude: 77.5,
  last_location_updated_at: new Date().toISOString(),
  zones: null,
});

const ROSTER = [
  seat('isr1', 'sub_admin', 'ISR - Salesman', 'own'),
  seat('isr2', 'sub_admin', 'ISR - Salesman', 'own'),
  seat('mo', 'sub_admin', 'Marketing Officer', 'team'),
  seat('smo', 'sub_admin', 'Senior Marketing Officer', 'team'),
  seat('md', 'sub_admin', 'Managing Director', 'all'),
  seat('agm', 'client', 'AGM - HRD & Marketing', 'team'),
  seat('edp', 'client', 'Executive - EDP', 'all'),
  seat('support', 'client', null, null),
  seat('master', 'super_admin', null, null),
];

function run(user: Record<string, unknown>, headers: Record<string, string> = {}) {
  const req: any = { user, query: {}, headers };
  const res: any = {
    statusCode: 200, body: undefined as any,
    status(c: number) { this.statusCode = c; return this; },
    json(b: unknown) { this.body = b; return this; },
  };
  return new Promise<any>((resolve) => {
    (getLiveLocations as any)(req, res, () => resolve(res));
    setTimeout(() => resolve(res), 50);
  });
}

beforeEach(() => {
  flagCalls.length = 0;
  flagValue = true;
  rows['users'] = { data: ROSTER, error: null };
  rows['attendance'] = { data: [], error: null };
  rows['work_activity'] = { data: [], error: null };
});

describe('the flag is keyed off the effective client', () => {
  it('uses the X-Client-Id the picker sent when the viewer has no client of their own', async () => {
    await run({ id: 's', role: 'super_admin', org_id: ORG, client_id: null }, { 'x-client-id': KOF });
    expect(flagCalls).toEqual(
      expect.arrayContaining([{ clientId: KOF, flag: 'live_tracking_includes_managers' }]),
    );
    // The bug: a null client id can never match an opted-in tenant's setting.
    expect(flagCalls.some((c) => c.clientId === null || c.clientId === undefined)).toBe(false);
  });

  it('still prefers a tenant login’s own pinned client over any header', async () => {
    await run({ id: 'u', role: 'sub_admin', org_id: ORG, client_id: KOF }, { 'x-client-id': 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' });
    expect(flagCalls[0].clientId).toBe(KOF);
  });
});

describe('the payload carries what the dashboard needs to split tiers', () => {
  it('sends the designation and data_scope on every row', async () => {
    const res = await run({ id: 'u', role: 'sub_admin', org_id: ORG, client_id: KOF });
    const locs = res.body.data.locations as any[];
    expect(locs.length).toBeGreaterThan(0);
    for (const l of locs) {
      expect(l).toHaveProperty('designation');
      expect(l).toHaveProperty('data_scope');
    }
    const mo = locs.find((l) => l.name === 'mo');
    expect(mo.designation).toBe('Marketing Officer');
    expect(mo.data_scope).toBe('team');
    // An undesignated seat reports null rather than undefined, so the
    // dashboard's tier rule gets a value it can branch on.
    expect(locs.find((l) => l.name === 'support').designation).toBeNull();
  });

  it('reports includes_managers so the page need not guess', async () => {
    const on = await run({ id: 'u', role: 'sub_admin', org_id: ORG, client_id: KOF });
    expect(on.body.data.includes_managers).toBe(true);
    flagValue = false;
    const off = await run({ id: 'u', role: 'sub_admin', org_id: ORG, client_id: KOF });
    expect(off.body.data.includes_managers).toBe(false);
  });
});

describe('who is tracked', () => {
  it('with the flag on, every seat but the platform master', async () => {
    const res = await run({ id: 'u', role: 'sub_admin', org_id: ORG, client_id: KOF });
    const names = (res.body.data.locations as any[]).map((l) => l.name).sort();
    expect(names).toEqual(['agm', 'edp', 'isr1', 'isr2', 'md', 'mo', 'smo', 'support']);
    expect(names).not.toContain('master');
  });

  it('with the flag off, the manager tier stays off the map — no tenant’s map widens', async () => {
    flagValue = false;
    const res = await run({ id: 'u', role: 'sub_admin', org_id: ORG, client_id: KOF });
    const names = (res.body.data.locations as any[]).map((l) => l.name).sort();
    // reps, plus the undesignated admin seat the original rule always kept
    expect(names).toEqual(['isr1', 'isr2', 'support']);
  });
});
