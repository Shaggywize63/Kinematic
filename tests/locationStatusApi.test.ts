/**
 * PATCH /users/location-status over HTTP — the device-honesty report.
 *
 * Two different ways a rep goes dark and the endpoint must tell them apart: location switched OFF
 * (permission / services), and the phone refusing to let the app run in the background while location
 * is perfectly fine. The second is the commonest cause of a hole in the GPS trail, so the contract
 * here is what makes it visible instead of inferred.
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
  requireAuth: (req: any, _res: any, next: any) => { req.user = { ...(global as any).__testUser }; next(); },
}));
// The report fires on every app resume; the supervisor fan-out must never be part of this test's maths.
jest.mock('../src/services/notify', () => ({ notifyUsers: jest.fn().mockResolvedValue(undefined), resolveManagers: jest.fn().mockResolvedValue([]) }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { __mock } = require('../src/lib/supabase') as { __mock: ReturnType<typeof createSupabaseMock> };
// eslint-disable-next-line @typescript-eslint/no-var-requires
const usersRouter = require('../src/routes/users.routes').default as express.Router;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { errorHandler } = require('../src/middleware/errorHandler') as { errorHandler: express.ErrorRequestHandler };
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { clearClientFlagCache } = require('../src/lib/clientFlags') as { clearClientFlagCache: (id?: string | null) => void };

const app = express();
app.use(express.json());
app.use('/users', usersRouter);
app.use(errorHandler);

const ORG = '00000000-0000-0000-0000-0000000000aa';
const CLIENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const REP = '22222222-2222-4222-8222-222222222222';

/** The users row the endpoint reads before deciding what actually changed. */
function seedCurrent(row: Record<string, unknown> | null) {
  __mock.setDefault('users', { data: row ? [row] : [] });
  __mock.setDefault('clients', { data: { settings: {} } });
}

/** The payload of the single `users` UPDATE the endpoint writes. */
function written(): Record<string, unknown> | undefined {
  for (const c of __mock.chainsFor('users')) {
    const op = c.ops.find((o: any) => o.method === 'update');
    if (op) return op.args[0] as Record<string, unknown>;
  }
  return undefined;
}

const patch = (body: Record<string, unknown>) => request(app).patch('/users/location-status').send(body);

beforeEach(() => {
  __mock.reset();
  clearClientFlagCache();
  (global as any).__testUser = { id: REP, org_id: ORG, client_id: CLIENT, role: 'sub_admin' };
});

describe('PATCH /users/location-status — background-run telemetry', () => {
  it('stores the phone\u2019s background-run setting alongside the location status', async () => {
    seedCurrent({ location_status: 'on', background_unrestricted: null, name: 'Javaraiah', supervisor_id: null, org_id: ORG, client_id: CLIENT });
    const res = await patch({ permission: 'granted', services_enabled: true, precise: true, background_unrestricted: false });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ location_status: 'on', background_unrestricted: false });
    expect(written()).toMatchObject({ location_status: 'on', location_precise: true, background_unrestricted: false });
  });

  it('is a SEPARATE signal from location being off: granted + services on + restricted is a real, reportable state', async () => {
    seedCurrent({ location_status: 'on', background_unrestricted: true, name: 'Umesh', supervisor_id: null, org_id: ORG, client_id: CLIENT });
    await patch({ permission: 'granted', services_enabled: true, background_unrestricted: false });
    const w = written()!;
    expect(w.location_status).toBe('on');           // nothing wrong with location
    expect(w.background_unrestricted).toBe(false);  // and yet the phone will still kill tracking
  });

  it('stamps the timestamp only when the setting actually changes, not on every resume', async () => {
    // The app reports on EVERY foreground, so re-stamping would make "restricted since" mean
    // "since the rep last opened the app" — useless.
    seedCurrent({ location_status: 'on', background_unrestricted: false, name: 'r', supervisor_id: null, org_id: ORG, client_id: CLIENT });
    await patch({ permission: 'granted', services_enabled: true, background_unrestricted: false });
    expect(written()).not.toHaveProperty('background_unrestricted_updated_at');

    __mock.reset(); clearClientFlagCache();
    seedCurrent({ location_status: 'on', background_unrestricted: false, name: 'r', supervisor_id: null, org_id: ORG, client_id: CLIENT });
    await patch({ permission: 'granted', services_enabled: true, background_unrestricted: true });   // rep granted it
    expect(written()).toHaveProperty('background_unrestricted_updated_at');
  });

  it('a first report stamps the timestamp, because null -> false is a change', async () => {
    seedCurrent({ location_status: 'on', background_unrestricted: null, name: 'r', supervisor_id: null, org_id: ORG, client_id: CLIENT });
    await patch({ permission: 'granted', services_enabled: true, background_unrestricted: false });
    expect(written()).toHaveProperty('background_unrestricted_updated_at');
  });

  it('an older build that omits the field leaves BOTH columns untouched — null must keep meaning "never reported"', async () => {
    seedCurrent({ location_status: 'denied', background_unrestricted: true, name: 'r', supervisor_id: null, org_id: ORG, client_id: CLIENT });
    const res = await patch({ permission: 'granted', services_enabled: true, precise: true });
    expect(res.status).toBe(200);
    const w = written()!;
    expect(w).not.toHaveProperty('background_unrestricted');
    expect(w).not.toHaveProperty('background_unrestricted_updated_at');
    expect(res.body.data.background_unrestricted).toBeNull();
  });

  it('rejects a non-boolean rather than writing junk into the column', async () => {
    seedCurrent({ location_status: 'on', background_unrestricted: null, name: 'r', supervisor_id: null, org_id: ORG, client_id: CLIENT });
    const res = await patch({ permission: 'granted', services_enabled: true, background_unrestricted: 'false' });
    expect(res.status).toBe(400);
    expect(written()).toBeUndefined();
  });

  it('still reads the current row, so the change check can never be skipped', async () => {
    seedCurrent({ location_status: 'on', background_unrestricted: null, name: 'r', supervisor_id: null, org_id: ORG, client_id: CLIENT });
    await patch({ permission: 'granted', services_enabled: true, background_unrestricted: true });
    const selects = __mock.chainsFor('users').flatMap((c: any) => c.ops.filter((o: any) => o.method === 'select'));
    expect(selects.some((o: any) => String(o.args[0]).includes('background_unrestricted'))).toBe(true);
  });
});
