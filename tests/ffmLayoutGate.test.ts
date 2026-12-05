/**
 * The Field Force analytics layout (`/crm/dashboard-layouts/ffm`) for a client without the `crm` module.
 *
 * Through the real CRM router with the real module gates (only authentication is stubbed, to choose
 * who is calling). Three things are held here:
 *
 *   1. A client holding `analytics` but not `crm` can load, save, pin to and remove from the `ffm`
 *      layout, and is told whether a layout was ever saved (`saved`), so the page can seed its starter
 *      grid for a first visit without mistaking it for "every widget removed".
 *   2. That is the ONLY thing opened: the other layout pages and every other /crm route still answer
 *      403 for that client, however the path is spelled.
 *   3. A client holding `crm` is decided exactly as before, on every path, and the bodies the other
 *      layout pages return are unchanged.
 */
import express from 'express';
import request from 'supertest';
import { createSupabaseMock } from './helpers/supabaseMock';

jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock: make } = require('./helpers/supabaseMock');
  const m = make();
  return { __mock: m, supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});
jest.mock('../src/middleware/auth', () => ({
  ...jest.requireActual('../src/middleware/auth'),
  requireAuth: (req: any, _res: any, next: any) => { req.user = (global as any).__TEST_USER; next(); },
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { __mock } = require('../src/lib/supabase') as { __mock: ReturnType<typeof createSupabaseMock> };
// eslint-disable-next-line @typescript-eslint/no-var-requires
const crmRouter = require('../src/routes/crm.routes').default as express.Router;
import { requireModule, requireAnyModule } from '../src/middleware/rbac';
import { requireCrmPackage, isFfmLayoutPath, FFM_LAYOUT_MODULES } from '../src/middleware/crmGate';
import { DEMO_ORG_ID } from '../src/utils/demoData';

const ORG = '00000000-0000-0000-0000-0000000000aa';
const CLIENT = '55555555-5555-4555-8555-555555555555';
const ME = '33333333-3333-4333-8333-333333333333';
const TABLE = 'crm_dashboard_layouts';

const app = express();
app.use(express.json());
app.use('/crm', crmRouter);
// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ success: false, error: err.message }));

const base = { id: ME, org_id: ORG, role: 'admin', client_id: CLIENT, permissions: [] as string[] };
// The commonest live shape on the Kinematic tenant: field-force modules, a complete (strict) list, no crm.
const fieldClient = { ...base, enabled_modules: ['users', 'attendance', 'activities', 'analytics'], entitlements_strict: true };
// Field force without the analytics module: cannot open the page, so cannot reach its layout either.
const noAnalytics = { ...base, enabled_modules: ['users', 'attendance', 'activities'], entitlements_strict: true };
const crmClient = { ...base, enabled_modules: ['users', 'crm', 'crm_leads'], entitlements_strict: true };
// Tata's shape: the `default` project is not strict, and the client holds crm.
const tataClient = { ...base, enabled_modules: ['crm', 'crm_leads', 'crm_settings'] };

const as = (user: unknown) => { (global as any).__TEST_USER = user; };
const stored = {
  widgets: [{ id: 'w1', widget_type: 'beat_adherence', chart_type: 'bar', config: {} }],
  layouts: { lg: [{ i: 'w1', x: 0, y: 0, w: 6, h: 4 }] },
};
/** What the layouts table answers: `row` for a read, and every write is recorded on the mock. */
const serve = (row: { config: unknown } | null) => __mock.setDefault(TABLE, { data: row });
const upserts = () => __mock.chainsFor(TABLE).flatMap((c) => c.ops.filter((o) => o.method === 'upsert').map((o) => o.args[0] as Record<string, any>));

beforeEach(() => { __mock.reset(); as(fieldClient); serve(null); });

describe('a field-force client without crm, on the ffm layout', () => {
  it('loads it, and is told nothing has been saved yet', async () => {
    const res = await request(app).get('/crm/dashboard-layouts/ffm');
    expect(res.status).toBe(200);
    // The envelope wrapper that follows the gate still applies.
    expect(res.body).toEqual({ success: true, data: { widgets: [], layouts: {}, saved: false } });
    // Read for this user, in this org, for this page only.
    expect(__mock.chainsFor(TABLE)[0].eqs).toEqual({ user_id: ME, org_id: ORG, page: 'ffm' });
  });

  it('gets a saved layout back, marked as saved', async () => {
    serve({ config: stored });
    const res = await request(app).get('/crm/dashboard-layouts/ffm');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ ...stored, saved: true });
  });

  it('can tell "every widget removed" from "never saved": both have no widgets, only one is saved', async () => {
    serve({ config: { widgets: [], layouts: { lg: [], md: [], sm: [] } } });
    const emptied = (await request(app).get('/crm/dashboard-layouts/ffm')).body.data;
    expect(emptied).toMatchObject({ widgets: [], saved: true });
    serve(null);
    const never = (await request(app).get('/crm/dashboard-layouts/ffm')).body.data;
    expect(never).toMatchObject({ widgets: [], saved: false });
  });

  it('saves a rearranged layout against their own user, org and client', async () => {
    const res = await request(app).put('/crm/dashboard-layouts/ffm').send(stored);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.widgets).toEqual(stored.widgets);
    const [row] = upserts();
    expect(row).toMatchObject({ user_id: ME, org_id: ORG, client_id: CLIENT, page: 'ffm' });
    expect(row.config.widgets).toEqual(stored.widgets);
    expect(row.config.layouts.lg).toEqual(stored.layouts.lg);
  });

  it('can pin a widget (what onboarding does) and remove one', async () => {
    const pin = await request(app).post('/crm/dashboard-layouts/ffm/pin').send({ id: 'onb-distance', widget_type: 'distance', chart_type: 'area' });
    expect(pin.status).toBe(200);
    expect(pin.body.data.widgets.map((w: any) => w.widget_type)).toEqual(['distance']);
    expect(upserts()[0]).toMatchObject({ page: 'ffm', user_id: ME });

    serve({ config: stored });
    const del = await request(app).delete('/crm/dashboard-layouts/ffm/widgets/w1');
    expect(del.status).toBe(200);
    expect(del.body.data.widgets).toEqual([]);
  });

  it('a pin by someone with no saved layout does not show up in anyone else\'s unsaved layout', async () => {
    await request(app).post('/crm/dashboard-layouts/ffm/pin').send({ id: 'onb-distance', widget_type: 'distance', chart_type: 'area' });
    // The table still answers "no row" (the mock keeps no state), as it does for every other user.
    as({ ...fieldClient, id: '44444444-4444-4444-8444-444444444444' });
    expect((await request(app).get('/crm/dashboard-layouts/ffm')).body.data).toEqual({ widgets: [], layouts: {}, saved: false });
    as(crmClient);
    expect((await request(app).get('/crm/dashboard-layouts/home')).body.data).toEqual({ widgets: [], layouts: {} });
  });

  it('a trailing slash is the same page', async () => {
    expect((await request(app).get('/crm/dashboard-layouts/ffm/')).status).toBe(200);
  });
});

describe('nothing else under /crm is opened', () => {
  const OTHER_PAGES = ['analytics', 'overview', 'home'];

  it.each(OTHER_PAGES)('the %s layout still needs crm: read, save, pin and remove are all refused', async (page) => {
    for (const res of [
      await request(app).get(`/crm/dashboard-layouts/${page}`),
      await request(app).put(`/crm/dashboard-layouts/${page}`).send(stored),
      await request(app).post(`/crm/dashboard-layouts/${page}/pin`).send({ id: 'x', widget_type: 'lead_velocity', chart_type: 'bar' }),
      await request(app).delete(`/crm/dashboard-layouts/${page}/widgets/w1`),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.success).toBe(false);
    }
    expect(__mock.chainsFor(TABLE)).toHaveLength(0);
  });

  it.each([
    ['GET', '/crm/leads'], ['POST', '/crm/leads'], ['GET', '/crm/deals'], ['GET', '/crm/accounts'], ['GET', '/crm/contacts'],
    ['GET', '/crm/activities'], ['GET', '/crm/settings'], ['PATCH', '/crm/settings'], ['GET', '/crm/pipelines'],
    ['GET', '/crm/custom-fields'], ['GET', '/crm/widgets/lead-summary'], ['GET', '/crm/analytics/activity-mix'],
    ['GET', '/crm/list-view-prefs/leads'], ['PUT', '/crm/list-view-prefs/leads'], ['GET', '/crm/panel-prefs/lead_detail'],
    ['GET', '/crm/dashboard-layouts'], ['GET', '/crm/'],
  ])('%s %s is refused, and runs no query', async (method, path) => {
    const res = await (request(app) as any)[method.toLowerCase()](path).send({});
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    expect(__mock.chains).toHaveLength(0);
  });

  // The gate reads the path itself, so a path that merely resembles the ffm layout must not pass as it.
  it.each([
    '/crm/dashboard-layouts/ffmx', '/crm/dashboard-layouts/ffm-analytics', '/crm/dashboard-layouts/FFM',
    '/crm/Dashboard-Layouts/ffm', '/crm/dashboard-layouts/ffm%2Fpin', '/crm/dashboard-layouts/%66fm',
    '/crm/dashboard-layouts/analytics/ffm', '/crm/dashboard-layouts//ffm', '/crm/leads/dashboard-layouts/ffm',
    '/crm/dashboard-layouts/analytics?page=ffm',
  ])('%s does not pass as the ffm layout', async (path) => {
    for (const res of [await request(app).get(path), await request(app).put(path).send(stored)]) expect(res.status).toBe(403);
    expect(__mock.chains).toHaveLength(0);
  });

  it('a path under the ffm layout can only ever reach the ffm page', async () => {
    // Admitted by the gate, but there is no such route: nothing is read or written for another page.
    for (const path of ['/crm/dashboard-layouts/ffm/analytics', '/crm/dashboard-layouts/ffm/widgets', '/crm/dashboard-layouts/ffm/pin/analytics']) {
      const res = await request(app).put(path).send(stored);
      expect(res.status).toBe(404);
    }
    expect(upserts()).toHaveLength(0);
  });

  it('a client with neither crm nor analytics is refused the ffm layout too', async () => {
    as(noAnalytics);
    for (const res of [await request(app).get('/crm/dashboard-layouts/ffm'), await request(app).put('/crm/dashboard-layouts/ffm').send(stored)]) {
      expect(res.status).toBe(403);
    }
    expect(__mock.chainsFor(TABLE)).toHaveLength(0);
  });
});

describe('a client with crm is unaffected', () => {
  it.each([['strict (Kinematic)', crmClient], ['not strict (Tata)', tataClient]])('%s: every layout page loads and saves as before', async (_name, user) => {
    as(user);
    serve({ config: stored });
    for (const page of ['analytics', 'overview', 'home']) {
      const res = await request(app).get(`/crm/dashboard-layouts/${page}`);
      expect(res.status).toBe(200);
      // Byte-for-byte the body these pages always returned: no `saved` key.
      expect(res.body).toEqual({ success: true, data: stored });
      expect((await request(app).put(`/crm/dashboard-layouts/${page}`).send(stored)).status).toBe(200);
    }
    const ffm = await request(app).get('/crm/dashboard-layouts/ffm');
    expect(ffm.status).toBe(200);
    expect(ffm.body.data).toEqual({ ...stored, saved: true });
    expect((await request(app).put('/crm/dashboard-layouts/ffm').send(stored)).status).toBe(200);
  });

  it('an unsaved page other than ffm still answers the plain empty layout', async () => {
    as(tataClient);
    expect((await request(app).get('/crm/dashboard-layouts/analytics')).body).toEqual({ success: true, data: { widgets: [], layouts: {} } });
  });

  it('a demo account is still served by the demo middleware, in the envelope, without touching the database', async () => {
    as({ ...base, org_id: DEMO_ORG_ID, enabled_modules: [] });
    const res = await request(app).get('/crm/dashboard-layouts/analytics');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.widgets.length).toBeGreaterThan(0);
    expect(__mock.chainsFor(TABLE)).toHaveLength(0);
    // The demo fixtures have no ffm layout, so that page falls through to the handler, as it always has.
    expect((await request(app).get('/crm/dashboard-layouts/ffm')).body).toMatchObject({ success: true, data: { widgets: [], saved: false } });
  });
});

// ── The gate on its own: same decision as the gate it replaced ───────────────

describe('requireCrmPackage', () => {
  const decide = (mw: any, user: any, path: string) => {
    let status = 200; let nexted = false;
    const res: any = { status: (s: number) => { status = s; return res; }, json: () => res };
    mw({ user, path, method: 'GET' } as any, res, () => { nexted = true; });
    return { status, nexted };
  };
  const USERS: Array<[string, any]> = [
    ['no user', undefined],
    ['super admin', { role: 'super_admin', enabled_modules: [] }],
    ['crm, strict', crmClient],
    ['crm, not strict', tataClient],
    ['analytics only, strict', fieldClient],
    ['analytics only, not strict', { ...fieldClient, entitlements_strict: false }],
    ['neither, strict', noAnalytics],
    ['empty strict list', { ...base, enabled_modules: [], entitlements_strict: true }],
    ['empty list, crm by permission', { ...base, enabled_modules: [], permissions: ['crm'] }],
    ['empty list, analytics by permission', { ...base, enabled_modules: [], permissions: ['analytics'] }],
    ['empty list, no permissions', { ...base, enabled_modules: [] }],
    ['analytics module, crm permission', { ...base, enabled_modules: ['analytics'], permissions: ['crm'] }],
  ];
  const OTHER_PATHS = ['/', '/leads', '/leads/abc', '/settings', '/dashboard-layouts', '/dashboard-layouts/analytics', '/dashboard-layouts/overview/pin',
    '/dashboard-layouts/home/widgets/w1', '/dashboard-layouts/ffmx', '/dashboard-layouts/FFM', '/dashboard-layouts/ffm%2Fpin', '/list-view-prefs/leads'];
  const FFM_PATHS = ['/dashboard-layouts/ffm', '/dashboard-layouts/ffm/', '/dashboard-layouts/ffm/pin', '/dashboard-layouts/ffm/widgets/w1'];

  it('recognises the ffm layout paths and nothing else', () => {
    for (const p of FFM_PATHS) expect([p, isFfmLayoutPath(p)]).toEqual([p, true]);
    for (const p of OTHER_PATHS) expect([p, isFfmLayoutPath(p)]).toEqual([p, false]);
    expect(FFM_LAYOUT_MODULES).toEqual(['crm', 'analytics']);
  });

  it.each(USERS)('%s: every other path is decided exactly as requireModule("crm") decides it', (_name, user) => {
    for (const path of OTHER_PATHS) expect([path, decide(requireCrmPackage(), user, path)]).toEqual([path, decide(requireModule('crm'), user, path)]);
  });

  it.each(USERS)('%s: the ffm layout is decided as "crm or analytics"', (_name, user) => {
    for (const path of FFM_PATHS) expect([path, decide(requireCrmPackage(), user, path)]).toEqual([path, decide(requireAnyModule(['crm', 'analytics']), user, path)]);
  });

  it('whoever passed the crm gate before still passes on the ffm layout', () => {
    for (const [name, user] of USERS) {
      if (!decide(requireModule('crm'), user, '/dashboard-layouts/ffm').nexted) continue;
      expect([name, decide(requireCrmPackage(), user, '/dashboard-layouts/ffm').nexted]).toEqual([name, true]);
    }
  });
});
