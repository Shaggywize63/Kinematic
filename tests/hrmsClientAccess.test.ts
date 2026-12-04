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
  // One client, in its own login org: the arrangement that makes a grant safe.
  (fake.tables.clients ??= []).length = 0;
  fake.tables.clients.push({ id: CLIENT_ID, name: 'Acme', login_org_id: CLIENT_ORG, owner_org_id: OWNER_ORG });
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

  it('SHUTS HRMS FOR BOTH when a second client joins the organisation', async () => {
    user = asClient(['hrms_core']);
    expect((await api().get('/hrms/bootstrap')).status).toBe(200);

    // A second client is added to the same login org. HRMS rows do not distinguish them.
    fake.tables.clients.push({ id: OTHER_CLIENT, name: 'Beta', login_org_id: CLIENT_ORG, owner_org_id: OWNER_ORG });
    forgetOrgIsolation();                       // the verdict is cached for a minute in real use

    const res = await api().get('/hrms/bootstrap');
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/shared by more than one client/i);
  });

  it('refuses an operator organisation, whose HR records are the operator’s own', async () => {
    // The caller's org owns client accounts, so it is not a client's own org.
    fake.tables.clients.push({ id: OTHER_CLIENT, name: 'Owned', login_org_id: uid(5, 'c'), owner_org_id: CLIENT_ORG });
    forgetOrgIsolation();
    user = asClient(['hrms_core']);
    const res = await api().get('/hrms/bootstrap');
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/owns client accounts/i);
  });

  it('refuses an organisation that belongs to no client at all', async () => {
    forgetOrgIsolation();
    user = asClient(['hrms_core'], { org_id: uid(6, 'c') });
    const res = await api().get('/hrms/bootstrap');
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/not a client's own organisation/i);
  });

  it('refuses an organisation that belongs to a DIFFERENT client', async () => {
    forgetOrgIsolation();
    user = asClient(['hrms_core'], { client_id: OTHER_CLIENT });
    const res = await api().get('/hrms/bootstrap');
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/different client/i);
  });

  it('closes the door when the check itself cannot be made', async () => {
    // A failed lookup must never read as "no other clients found".
    forgetOrgIsolation();
    fake.missing.add('clients');
    user = asClient(['hrms_core']);
    const res = await api().get('/hrms/bootstrap');
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/could not be confirmed/i);
    fake.missing.delete('clients');
  });

  it('never applies to the master admin, who is not a client', async () => {
    fake.tables.clients.push({ id: OTHER_CLIENT, name: 'Beta', login_org_id: CLIENT_ORG, owner_org_id: OWNER_ORG });
    forgetOrgIsolation();
    user = { ...MASTER, org_id: IDS.ORG ?? MASTER.org_id };
    expect((await api().get('/hrms/bootstrap')).status).not.toBe(403);
  });
});
