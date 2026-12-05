/**
 * Who may reach HRMS.
 *
 * HRMS used to be the master admin's alone. A client can now be granted it per area — and because HRMS rows
 * are org-level (`org_id = <org> AND client_id IS NULL`, with X-Client-Id deliberately ignored), letting a
 * client in is only safe while their organisation holds exactly one client: theirs. These pin that, the
 * per-area split, and the refusals.
 */
import express from 'express';
import request from 'supertest';

jest.mock('../src/lib/supabase', () => {
  const { createHrmsFakeDb } = require('./helpers/hrmsFakeDb');
  const db = createHrmsFakeDb();
  return { __db: db, supabaseAdmin: db.client, supabase: db.client, getSupabase: () => db.client };
});

import hrmsRouter from '../src/routes/hrms.routes';
import { errorHandler } from '../src/middleware/errorHandler';
import { forgetOrgIsolation } from '../src/middleware/hrmsAccess';
import type { HrmsFakeDb } from './helpers/hrmsFakeDb';
import { IDS, MASTER, uid } from './helpers/hrmsPayrollScenario';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fake = (require('../src/lib/supabase') as { __db: HrmsFakeDb }).__db;

const CLIENT_ORG = uid(1, 'c');
const CLIENT_ID = uid(2, 'c');
const OTHER_CLIENT = uid(3, 'c');
const OWNER_ORG = uid(4, 'c');

/** Put a user of `clientId` into `orgId`. Membership is what the isolation check reads. */
const member = (orgId: string, clientId: string | null, n = 50) =>
  (fake.tables.users ??= []).push({ id: uid(n, 'e'), org_id: orgId, client_id: clientId });

let user: any = MASTER;
const app = express();
app.use(express.json());
app.use((req: any, _res, next) => { req.user = user; next(); });
app.use('/hrms', hrmsRouter);
app.use(errorHandler);
const api = () => request(app);

/** A client admin holding exactly the HRMS areas listed. */
const asClient = (modules: string[], over: Record<string, unknown> = {}) => ({
  id: uid(9, 'c'), name: 'Client Admin', email: 'admin@acme.co', role: 'client',
  org_id: CLIENT_ORG, client_id: CLIENT_ID, enabled_modules: modules, ...over,
});

beforeEach(() => {
  fake.reset?.();
  forgetOrgIsolation();
  user = MASTER;
  // One client whose organisation holds only its own people: the arrangement that makes a grant safe.
  //
  // Note which column is NOT what makes this safe. `login_org_id` is set here because the real rows carry it
  // for clients made through orgPerClient(), but the guard never reads it — on the live Kinematic tenant it is
  // null for 26 of 28 clients whose org is nonetheless theirs alone. What the guard reads is the membership
  // below.
  (fake.tables.clients ??= []).length = 0;
  fake.tables.clients.push({ id: CLIENT_ID, name: 'Acme', login_org_id: CLIENT_ORG, owner_org_id: OWNER_ORG });
  (fake.tables.users ??= []).length = 0;
  member(CLIENT_ORG, CLIENT_ID);
});

describe('the master admin', () => {
  it('still reaches every area, holding no modules at all', async () => {
    user = MASTER;
    for (const path of ['/hrms/bootstrap', '/hrms/payroll/bootstrap', '/hrms/wage/bootstrap']) {
      expect((await api().get(path)).status).not.toBe(403);
    }
  });

  it('is refused while viewing as someone else, however it is done', async () => {
    user = { ...MASTER, impersonated_by: uid(7, 'd') };
    expect((await api().get('/hrms/bootstrap')).status).toBe(403);
    user = { ...MASTER, acting_as_org: uid(8, 'd') };
    expect((await api().get('/hrms/bootstrap')).status).toBe(403);
  });
});

describe('a client', () => {
  it('is refused outright when they hold no HRMS module', async () => {
    user = asClient([]);
    const res = await api().get('/hrms/bootstrap');
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/not available for your account/i);
  });

  it('is refused when their only modules are other products', async () => {
    user = asClient(['crm_leads', 'crm_deals', 'users']);
    expect((await api().get('/hrms/bootstrap')).status).toBe(403);
  });

  it('REACHES ONLY THE AREA THEY HOLD — one HRMS grant must not open payroll', async () => {
    user = asClient(['hrms_recruitment']);

    // The area they were given: past the gate (whatever the handler then answers).
    expect((await api().get('/hrms/recruitment/bootstrap')).status).toBe(200);

    // Everything else stays shut, bank details included.
    for (const path of ['/hrms/payroll/bootstrap', '/hrms/wage/bootstrap', '/hrms/compensation/bootstrap']) {
      const res = await api().get(path);
      expect({ path, status: res.status }).toEqual({ path, status: 403 });
      expect(res.body.error).toMatch(/Module not enabled/i);
    }
  });

  it('needs hrms_core for the employee and organisation surface, which is where the PAN and bank details live', async () => {
    user = asClient(['hrms_recruitment']);
    expect((await api().get('/hrms/bootstrap')).status).toBe(403);

    user = asClient(['hrms_core']);
    expect((await api().get('/hrms/bootstrap')).status).toBe(200);
  });
});

// ── The isolation rule ───────────────────────────────────────────────────────
//
// This is the one that keeps one client's employees out of another's hands. HRMS has no per-client books, so
// two clients in one organisation would read the same rows.

describe('organisation isolation', () => {
  it('lets a client in when their organisation is theirs alone', async () => {
    user = asClient(['hrms_core']);
    expect((await api().get('/hrms/bootstrap')).status).toBe(200);
  });

  it('LETS THEM IN WITH NO login_org_id ON THE ROW — which is most clients', async () => {
    // The bug this replaced. The first guard required clients.login_org_id to point at the caller's org; on
    // the live Kinematic tenant that column is set for 2 of 28 clients, while every org holding client users
    // holds exactly one client's. The grant would have shown in Client Management and then 403'd for 184 of
    // 196 client users. Their org is theirs — the membership says so — so they go through.
    fake.tables.clients.length = 0;
    fake.tables.clients.push({ id: CLIENT_ID, name: 'Acme', login_org_id: null, owner_org_id: OWNER_ORG });
    forgetOrgIsolation();
    user = asClient(['hrms_core']);
    expect((await api().get('/hrms/bootstrap')).status).toBe(200);
  });

  it('SHUTS HRMS FOR BOTH when a second client\'s people join the organisation', async () => {
    user = asClient(['hrms_core']);
    expect((await api().get('/hrms/bootstrap')).status).toBe(200);

    // Somebody from a second client is now in the same org. HRMS rows do not distinguish them.
    member(CLIENT_ORG, OTHER_CLIENT, 51);
    forgetOrgIsolation();                       // the verdict is cached for a minute in real use

    const res = await api().get('/hrms/bootstrap');
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/shared by more than one client/i);
  });

  it('refuses an operator organisation, whose HR records are the operator’s own', async () => {
    // The caller's org owns client accounts, so it is not a client's own org — even though its membership is
    // otherwise clean, which is why this is checked first.
    fake.tables.clients.push({ id: OTHER_CLIENT, name: 'Owned', login_org_id: uid(5, 'c'), owner_org_id: CLIENT_ORG });
    forgetOrgIsolation();
    user = asClient(['hrms_core']);
    const res = await api().get('/hrms/bootstrap');
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/owns client accounts/i);
  });

  it('refuses an organisation that holds none of the caller\'s people', async () => {
    // Nobody from this client is in that org, so naming it must not be enough — otherwise any unused org id
    // would pass simply by holding nobody else.
    forgetOrgIsolation();
    user = asClient(['hrms_core'], { org_id: uid(6, 'c') });
    const res = await api().get('/hrms/bootstrap');
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/holds none of your people/i);
  });

  it('refuses an organisation whose people belong to a DIFFERENT client', async () => {
    // Told "holds none of your people", not "shared": the caller has nobody there, so nothing is shared
    // WITH them — the org is just somebody else's.
    forgetOrgIsolation();
    user = asClient(['hrms_core'], { client_id: OTHER_CLIENT });
    const res = await api().get('/hrms/bootstrap');
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/holds none of your people/i);
  });

  it('refuses a request carrying no client at all', async () => {
    forgetOrgIsolation();
    user = asClient(['hrms_core'], { client_id: null });
    const res = await api().get('/hrms/bootstrap');
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/no client on the request/i);
  });

  it('does NOT serve one client\'s refusal to another: the verdict is cached per client, not per org', async () => {
    // Both callers name CLIENT_ORG. The impostor is refused; the rightful client must still get in, from a
    // cache entry of its own. Keying the cache on the org alone would refuse them both for a minute.
    user = asClient(['hrms_core'], { client_id: OTHER_CLIENT });
    expect((await api().get('/hrms/bootstrap')).status).toBe(403);

    user = asClient(['hrms_core']);              // no forgetOrgIsolation(): the first verdict is still cached
    expect((await api().get('/hrms/bootstrap')).status).toBe(200);
  });

  it('closes the door when the check itself cannot be made', async () => {
    // A failed lookup must never read as "nobody else found".
    forgetOrgIsolation();
    fake.missing.add('users');
    user = asClient(['hrms_core']);
    const res = await api().get('/hrms/bootstrap');
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/could not be confirmed/i);
    fake.missing.delete('users');
  });

  it('never applies to the master admin, who is not a client', async () => {
    member(CLIENT_ORG, OTHER_CLIENT, 52);
    forgetOrgIsolation();
    user = { ...MASTER, org_id: IDS.ORG ?? MASTER.org_id };
    expect((await api().get('/hrms/bootstrap')).status).not.toBe(403);
  });
});
