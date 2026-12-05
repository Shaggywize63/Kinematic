// Client Management → Admins: a master admin adds more admins to a client. They must land in the org (and project)
// that holds the client's users, never the caller's own org (what POST /users does).

jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock } = require('./helpers/supabaseMock');
  const m = createSupabaseMock();
  (global as any).__supa = m;
  return { supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});

// A second project ("default") for clients whose users live elsewhere. Everything else in projects.ts is real.
jest.mock('../src/lib/projects', () => {
  const actual = jest.requireActual('../src/lib/projects');
  const { createSupabaseMock } = require('./helpers/supabaseMock');
  const remote = createSupabaseMock();
  (global as any).__remote = remote;
  return {
    ...actual,
    adminClientFor: (key?: string | null) => (key === 'default' ? remote.client : (global as any).__supa.client),
    isKnownProject: (key?: string | null) => key === 'default' || key === 'kinematic',
    currentProjectKey: () => 'kinematic',
    clearEmailProjectCache: jest.fn(),
  };
});

import {
  addClientAdmin, getClientAdmins, updateClientAdmin,
  getClientAdminCandidates, addClientAdminFromUser, demoteClientAdminRole,
} from '../src/controllers/client.controller';
import { parseNewClientAdmin, seatProblem, isDemotableRole, DEMOTABLE_ROLES } from '../src/services/clientAdmins.service';

const supa = () => (global as any).__supa;
const remote = () => (global as any).__remote;
const CLIENT = '11111111-1111-4111-8111-111111111111';
const REMOTE_CLIENT = '22222222-2222-4222-8222-222222222222';
const NEW_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_ADMIN = '44444444-4444-4444-8444-444444444444';
const GOOD_PASSWORD = 'Harbour-Lantern-58';

const operator = { id: 'u-master', org_id: 'org-parent', role: 'super_admin', email: 'ops@example.com' };

type Out = { status: number; body: any };
const call = (handler: any, req: any) => new Promise<Out>((resolve) => {
  let status = 200;
  const res: any = { status: (s: number) => { status = s; return res; }, json: (b: unknown) => { resolve({ status, body: b }); return res; } };
  // AppErrors thrown by the service reach `next`; report them the way the error middleware does.
  handler({ params: { id: CLIENT }, body: {}, query: {}, user: operator, ...req }, res, (e: any) => resolve({ status: e?.statusCode ?? 500, body: { success: false, error: e?.message, code: e?.code } }));
});

/** GoTrue's admin API, which the generic PostgREST double does not have. */
const withAuthAdmin = (m: any) => {
  const createUser = jest.fn(async () => ({ data: { user: { id: NEW_ID } }, error: null }));
  const deleteUser = jest.fn(async () => ({ data: null, error: null }));
  m.client.auth.admin = { createUser, deleteUser };
  return { createUser, deleteUser };
};

const insertOf = (m: any, table: string) => {
  const chain = m.chainsFor(table).find((c: any) => c.ops.some((o: any) => o.method === 'insert'));
  return chain?.ops.find((o: any) => o.method === 'insert').args[0];
};

const body = (over: Record<string, unknown> = {}) => ({ name: '  Priya Nair ', email: 'Priya@Client.co ', mobile: '9876543210', password: GOOD_PASSWORD, ...over });

let auth: ReturnType<typeof withAuthAdmin>;
let remoteAuth: ReturnType<typeof withAuthAdmin>;

beforeEach(() => {
  supa().reset();
  remote().reset();
  auth = withAuthAdmin(supa());
  remoteAuth = withAuthAdmin(remote());
  supa().setDefault('clients', { data: { id: CLIENT, org_id: 'org-client', owner_org_id: 'org-parent', email: 'owner@client.co' } });
  supa().setDefault('org_settings', { data: null }); // no seat cap
  supa().setDefault('client_modules', { data: [{ module_id: 'crm_leads', expires_at: null }, { module_id: 'crm_deals', expires_at: null }] });
});

describe('parseNewClientAdmin', () => {
  it('accepts a complete form, trimming the name and lower-casing the email', () => {
    const r = parseNewClientAdmin(body());
    expect(r).toEqual({ ok: true, value: { name: 'Priya Nair', email: 'priya@client.co', mobile: '9876543210', password: GOOD_PASSWORD } });
  });

  it('makes the mobile optional', () => {
    const r = parseNewClientAdmin(body({ mobile: '  ' }));
    expect(r.ok && r.value.mobile).toBeNull();
  });

  it.each([
    [{ name: '' }, 'name'],
    [{ email: '' }, 'email'],
    [{ email: 'not-an-email' }, 'valid email'],
    [{ mobile: '12345' }, '10 digits'],
    [{ password: 'short' }, 'at least 10'],
  ])('refuses %j', (over, words) => {
    const r = parseNewClientAdmin(body(over));
    expect(r.ok).toBe(false);
    expect((r as any).message).toContain(words);
  });
});

describe('seatProblem', () => {
  it('only blocks a non-staff admin once every seat is taken', () => {
    expect(seatProblem(null, 99, 'a@client.co')).toBeNull();
    expect(seatProblem(5, 4, 'a@client.co')).toBeNull();
    expect(seatProblem(5, 5, 'a@client.co')).toContain('all 5');
    expect(seatProblem(5, 5, 'someone@kinematicapp.com')).toBeNull();
  });
});

describe('POST /clients/:id/admins', () => {
  it('creates the admin in the client\'s own org, bound to the client, with the client\'s modules', async () => {
    supa().setDefault('users', (chain: any) => (chain.ops.some((o: any) => o.method === 'insert')
      ? { data: { id: NEW_ID, name: 'Priya Nair', email: 'priya@client.co', mobile: '9876543210', role: 'client', is_active: true, created_at: '2026-11-18T10:00:00Z', org_id: 'org-client' } }
      : { data: null }));

    const { status, body: out } = await call(addClientAdmin, { body: body() });

    expect(status).toBe(201);
    expect(out.data).toMatchObject({ id: NEW_ID, role: 'client', in_client_org: true, is_primary: false, project: 'kinematic' });
    expect(auth.createUser).toHaveBeenCalledWith(expect.objectContaining({ email: 'priya@client.co', password: GOOD_PASSWORD, email_confirm: true }));
    expect(insertOf(supa(), 'users')).toEqual({
      id: NEW_ID, org_id: 'org-client', client_id: CLIENT, name: 'Priya Nair', email: 'priya@client.co', mobile: '9876543210', role: 'client', is_active: true,
    });
    expect(insertOf(supa(), 'user_module_permissions')).toEqual([
      { user_id: NEW_ID, module_id: 'crm_leads' }, { user_id: NEW_ID, module_id: 'crm_deals' },
    ]);
    // Only a client the caller's org owns.
    expect(supa().chainsFor('clients')[0].eqs).toMatchObject({ id: CLIENT, owner_org_id: 'org-parent' });
  });

  it('400s on a bad form before touching the database', async () => {
    const { status, body: out } = await call(addClientAdmin, { body: body({ password: 'password1' }) });
    expect(status).toBe(400);
    expect(out.success).toBe(false);
    expect(supa().chains).toHaveLength(0);
    expect(auth.createUser).not.toHaveBeenCalled();
  });

  it('404s for a client outside the caller\'s reach', async () => {
    supa().setDefault('clients', { data: null });
    expect((await call(addClientAdmin, { body: body() })).status).toBe(404);
    expect(auth.createUser).not.toHaveBeenCalled();
  });

  it('refuses an email that is already in use, without creating a login', async () => {
    supa().setDefault('users', { data: { id: OTHER_ADMIN, name: 'Old Account' } });
    const { status, body: out } = await call(addClientAdmin, { body: body() });
    expect(status).toBe(409);
    expect(out.error).toContain('Old Account');
    expect(auth.createUser).not.toHaveBeenCalled();
  });

  it('refuses when the client has used all its seats', async () => {
    supa().setDefault('org_settings', { data: { value: '2' } });
    supa().setDefault('users', (chain: any) => (chain.single ? { data: null } : { data: [{ id: 'a', email: 'a@client.co' }, { id: 'b', email: 'b@client.co' }] }));
    const { status, body: out } = await call(addClientAdmin, { body: body() });
    expect(status).toBe(409);
    expect(out.code).toBe('SEAT_LIMIT');
    expect(auth.createUser).not.toHaveBeenCalled();
  });

  it('removes the sign-in account again when the profile cannot be saved', async () => {
    supa().setDefault('users', (chain: any) => (chain.ops.some((o: any) => o.method === 'insert')
      ? { error: { message: 'boom', code: 'XX000' } }
      : { data: null }));
    const { status } = await call(addClientAdmin, { body: body() });
    expect(status).toBe(500);
    expect(auth.deleteUser).toHaveBeenCalledWith(NEW_ID);
  });

  it('removes the profile and the sign-in account when the modules cannot be saved', async () => {
    supa().setDefault('users', (chain: any) => (chain.ops.some((o: any) => o.method === 'insert')
      ? { data: { id: NEW_ID, org_id: 'org-client', role: 'client', is_active: true } }
      : { data: null }));
    supa().setDefault('user_module_permissions', { error: { message: 'fk', code: '23503' } });
    const { status } = await call(addClientAdmin, { body: body() });
    expect(status).toBe(500);
    expect(supa().chainsFor('users').some((c: any) => c.ops.some((o: any) => o.method === 'delete') && c.eqs.id === NEW_ID)).toBe(true);
    expect(auth.deleteUser).toHaveBeenCalledWith(NEW_ID);
  });

  it('creates the admin in the linked project for a client whose users live there', async () => {
    supa().setDefault('clients', { data: { id: CLIENT, org_id: 'org-local', owner_org_id: 'org-parent', data_project_key: 'default', data_client_id: REMOTE_CLIENT } });
    remote().setDefault('clients', { data: { id: REMOTE_CLIENT, org_id: 'org-remote' } });
    remote().setDefault('org_settings', { data: null });
    remote().setDefault('client_modules', { data: [{ module_id: 'crm_leads', expires_at: null }] });
    remote().setDefault('users', (chain: any) => (chain.ops.some((o: any) => o.method === 'insert')
      ? { data: { id: NEW_ID, org_id: 'org-remote', role: 'client', is_active: true } }
      : { data: null }));

    const { status, body: out } = await call(addClientAdmin, { body: body() });

    expect(status).toBe(201);
    expect(out.data.project).toBe('default');
    expect(remoteAuth.createUser).toHaveBeenCalled();
    expect(auth.createUser).not.toHaveBeenCalled();
    expect(insertOf(remote(), 'users')).toMatchObject({ org_id: 'org-remote', client_id: REMOTE_CLIENT, role: 'client' });
    expect(insertOf(remote(), 'user_module_permissions')).toEqual([{ user_id: NEW_ID, module_id: 'crm_leads' }]);
    expect(insertOf(supa(), 'users')).toBeUndefined();
  });

  it('refuses a broken project link instead of creating a login in the wrong place', async () => {
    supa().setDefault('clients', { data: { id: CLIENT, org_id: 'org-local', owner_org_id: 'org-parent', data_project_key: 'default', data_client_id: REMOTE_CLIENT } });
    remote().setDefault('clients', { data: null });
    const { status, body: out } = await call(addClientAdmin, { body: body() });
    expect(status).toBe(400);
    expect(out.error).toContain('Linked Client ID');
    expect(remoteAuth.createUser).not.toHaveBeenCalled();
    expect(auth.createUser).not.toHaveBeenCalled();
  });
});

describe('GET /clients/:id/admins', () => {
  it('lists the client\'s admins, marking the main login and any stored in another org', async () => {
    supa().setDefault('users', (chain: any) => (chain.ops.some((o: any) => o.method === 'order')
      ? { data: [
        { id: 'a1', name: 'Owner', email: 'Owner@client.co', role: 'client', is_active: true, org_id: 'org-client' },
        { id: 'a2', name: 'Misplaced', email: 'm@client.co', role: 'client', is_active: true, org_id: 'org-parent' },
        { id: 'fe1', name: 'Field Rep', email: 'rep@client.co', role: 'executive', is_active: true, org_id: 'org-client' },
      ] }
      : { data: [] }));
    supa().setDefault('org_settings', { data: { value: '10' } });

    const { status, body: out } = await call(getClientAdmins, {});

    expect(status).toBe(200);
    expect(out.data.project).toBe('kinematic');
    expect(out.data.seats).toEqual({ allocated: 10, active: 0 });
    expect(out.data.admins.map((a: any) => [a.id, a.is_primary, a.in_client_org])).toEqual([['a1', true, true], ['a2', false, false]]);
    const list = supa().chainsFor('users').find((c: any) => c.ops.some((o: any) => o.method === 'order'));
    expect(list.eqs).toMatchObject({ client_id: CLIENT });
    expect(list.ops).toEqual(expect.arrayContaining([{ method: 'is', args: ['deleted_at', null] }]));
    // No role filter in the query: users.role is an enum whose values differ by project (Kinematic has no
    // main_admin), and PostgREST rejects a filter naming a value the enum lacks. Roles are filtered in code.
    expect(list.ops.some((o: any) => o.method === 'in')).toBe(false);
  });
});

describe('PATCH /clients/:id/admins/:userId', () => {
  const adminRow = { id: OTHER_ADMIN, name: 'Priya', email: 'priya@client.co', role: 'client', is_active: true, org_id: 'org-client' };

  it('switches an admin of this client off', async () => {
    supa().setDefault('users', (chain: any) => (chain.ops.some((o: any) => o.method === 'update')
      ? { data: { ...adminRow, is_active: false } }
      : { data: adminRow }));
    const { status, body: out } = await call(updateClientAdmin, { params: { id: CLIENT, userId: OTHER_ADMIN }, body: { is_active: false } });
    expect(status).toBe(200);
    expect(out.data.is_active).toBe(false);
    const upd = supa().chainsFor('users').find((c: any) => c.ops.some((o: any) => o.method === 'update'));
    expect(upd.ops.find((o: any) => o.method === 'update').args[0]).toEqual({ is_active: false });
    expect(upd.eqs).toMatchObject({ id: OTHER_ADMIN, client_id: CLIENT });
  });

  it('404s for a user who is not an admin of this client', async () => {
    supa().setDefault('users', { data: null });
    const { status } = await call(updateClientAdmin, { params: { id: CLIENT, userId: OTHER_ADMIN }, body: { is_active: false } });
    expect(status).toBe(404);
  });

  it('404s for a non-admin user of this client, and changes nothing', async () => {
    supa().setDefault('users', { data: { ...adminRow, role: 'executive' } });
    const { status } = await call(updateClientAdmin, { params: { id: CLIENT, userId: OTHER_ADMIN }, body: { is_active: false } });
    expect(status).toBe(404);
    expect(supa().chainsFor('users').some((c: any) => c.ops.some((o: any) => o.method === 'update'))).toBe(false);
  });

  it('will not let the caller switch off their own login', async () => {
    const self = '55555555-5555-4555-8555-555555555555';
    supa().setDefault('users', { data: { ...adminRow, id: self } });
    const { status } = await call(updateClientAdmin, { user: { ...operator, id: self }, params: { id: CLIENT, userId: self }, body: { is_active: false } });
    expect(status).toBe(400);
  });

  it('checks the seat cap when switching someone back on', async () => {
    supa().setDefault('org_settings', { data: { value: '1' } });
    supa().setDefault('users', (chain: any) => (chain.single
      ? { data: { ...adminRow, is_active: false } }
      : { data: [{ id: 'x', email: 'x@client.co' }] }));
    const { status, body: out } = await call(updateClientAdmin, { params: { id: CLIENT, userId: OTHER_ADMIN }, body: { is_active: true } });
    expect(status).toBe(409);
    expect(out.code).toBe('SEAT_LIMIT');
  });

  it('moves an admin stored in another org into the client\'s org', async () => {
    const misplaced = { ...adminRow, org_id: 'org-parent' };
    supa().setDefault('users', (chain: any) => (chain.ops.some((o: any) => o.method === 'update')
      ? { data: { ...misplaced, org_id: 'org-client' } }
      : chain.single ? { data: misplaced } : { data: [] }));
    const { status, body: out } = await call(updateClientAdmin, { params: { id: CLIENT, userId: OTHER_ADMIN }, body: { move_to_client_org: true } });
    expect(status).toBe(200);
    expect(out.data.in_client_org).toBe(true);
    const upd = supa().chainsFor('users').find((c: any) => c.ops.some((o: any) => o.method === 'update'));
    expect(upd.ops.find((o: any) => o.method === 'update').args[0]).toEqual({ org_id: 'org-client' });
    expect(upd.eqs).toMatchObject({ id: OTHER_ADMIN, client_id: CLIENT });
  });

  it('leaves an admin already in the client\'s org alone', async () => {
    supa().setDefault('users', { data: adminRow });
    const { status } = await call(updateClientAdmin, { params: { id: CLIENT, userId: OTHER_ADMIN }, body: { move_to_client_org: true } });
    expect(status).toBe(200);
    expect(supa().chainsFor('users').some((c: any) => c.ops.some((o: any) => o.method === 'update'))).toBe(false);
  });

  it('400s when is_active is not a boolean', async () => {
    const { status } = await call(updateClientAdmin, { params: { id: CLIENT, userId: OTHER_ADMIN }, body: { is_active: 'no' } });
    expect(status).toBe(400);
  });
});

// ── Promoting someone who already has a login ───────────────────────────────────────────────────────
//
// The gap this closes: createClientAdmin makes a NEW sign-in account and refuses an email that already
// has one, so an existing supervisor or field executive could not be made an admin without inventing
// them a second address.
//
// The rule that matters most here is who is NOT offered. A login bound to another client must never
// appear and must never be promotable, because promoting it would re-bind that person and hand this
// client an account that was somebody else's.

const CANDIDATE = '55555555-5555-4555-8555-555555555555';
const OTHER_CLIENTS_USER = '66666666-6666-4666-8666-666666666666';
// Real UUIDs, because isUUID() guards every one of these endpoints before any rule runs — an id like
// 'u-already' 404s on its shape and never reaches the rule the test means to check.
const UNBOUND = '77777777-7777-4777-8777-777777777777';
const ALREADY_ADMIN = '88888888-8888-4888-8888-888888888888';
const SWITCHED_OFF = '99999999-9999-4999-8999-999999999999';
const SELF = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

/** Rows the client's org holds, as PostgREST would answer the candidates query. */
const ORG_USERS = [
  { id: CANDIDATE, org_id: 'org-client', client_id: CLIENT, name: 'Suraj Pathak', email: 'suraj@client.co', mobile: '9000000001', role: 'supervisor', is_active: true },
  { id: UNBOUND, org_id: 'org-client', client_id: null, name: 'Unbound Ops', email: 'ops2@client.co', mobile: null, role: 'executive', is_active: true },
  { id: OTHER_CLIENTS_USER, org_id: 'org-client', client_id: REMOTE_CLIENT, name: 'Someone Else', email: 'them@other.co', mobile: null, role: 'supervisor', is_active: true },
  { id: ALREADY_ADMIN, org_id: 'org-client', client_id: CLIENT, name: 'Existing Admin', email: 'admin@client.co', mobile: null, role: 'client', is_active: true },
  { id: SWITCHED_OFF, org_id: 'org-client', client_id: CLIENT, name: 'Switched Off', email: 'off@client.co', mobile: null, role: 'supervisor', is_active: false },
];

describe('GET admins/candidates', () => {
  it("offers the client's own people and unbound logins, and nobody else", async () => {
    supa().setDefault('users', { data: ORG_USERS });
    const { status, body } = await call(getClientAdminCandidates, {});
    expect(status).toBe(200);
    const ids = body.data.candidates.map((c: any) => c.id);

    expect(ids).toContain(CANDIDATE);          // bound to this client
    expect(ids).toContain(UNBOUND);        // bound to nobody
    expect(ids).not.toContain(OTHER_CLIENTS_USER); // ANOTHER CLIENT'S — the leak this must not open
    expect(ids).not.toContain(ALREADY_ADMIN);    // already an admin; it is in the list above
    expect(ids).not.toContain(SWITCHED_OFF);        // switched off: promoting it would hide the real problem
  });

  it('says which candidates are already bound to the client', async () => {
    supa().setDefault('users', { data: ORG_USERS });
    const { body } = await call(getClientAdminCandidates, {});
    const byId = Object.fromEntries(body.data.candidates.map((c: any) => [c.id, c]));
    expect(byId[CANDIDATE].in_client).toBe(true);
    expect(byId[UNBOUND].in_client).toBe(false);
  });

  it('searches name, email and mobile with one string', async () => {
    supa().setDefault('users', { data: ORG_USERS });
    for (const [q, expected] of [['suraj', CANDIDATE], ['OPS2@', UNBOUND], ['9000000001', CANDIDATE]] as const) {
      const { body } = await call(getClientAdminCandidates, { query: { q } });
      expect(body.data.candidates.map((c: any) => c.id)).toEqual([expected]);
    }
  });

  it('reads the users of the org that holds the client, not the caller’s own', async () => {
    supa().setDefault('users', { data: ORG_USERS });
    await call(getClientAdminCandidates, {});
    const chain = supa().chainsFor('users').find((c: any) => c.ops.some((o: any) => o.method === 'order'));
    expect(chain.ops.find((o: any) => o.method === 'eq' && o.args[0] === 'org_id').args[1]).toBe('org-client');
  });
});

describe('POST admins/from-user', () => {
  const seedPromote = (row: Record<string, unknown>) => {
    supa().queue('users', { data: row });                                   // candidateOrThrow
    supa().queue('users', { data: { ...row, role: 'client', client_id: CLIENT } }); // the update
    supa().setDefault('user_module_permissions', { data: [] });
  };

  it('changes the role and binds the client, keeping the same login', async () => {
    seedPromote(ORG_USERS[0]);
    const { status, body } = await call(addClientAdminFromUser, { body: { user_id: CANDIDATE } });
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ id: CANDIDATE, role: 'client' });

    const update = supa().chainsFor('users').find((c: any) => c.ops.some((o: any) => o.method === 'update'));
    expect(update.ops.find((o: any) => o.method === 'update').args[0]).toEqual({ role: 'client', client_id: CLIENT });
    // Scoped to the org as well as the id, so a wrong id cannot touch another org's row.
    expect(update.ops.some((o: any) => o.method === 'eq' && o.args[0] === 'org_id' && o.args[1] === 'org-client')).toBe(true);
  });

  it('does NOT charge a second seat — the client already pays for this person', async () => {
    seedPromote(ORG_USERS[0]);
    await call(addClientAdminFromUser, { body: { user_id: CANDIDATE } });
    // A seat charge is written through client_seat_charges; promoting must not write one, and must not
    // read the seat cap to block on it either.
    expect(supa().chainsFor('client_seat_charges')).toHaveLength(0);
  });

  it('mirrors only the modules the person does not already have', async () => {
    supa().queue('users', { data: ORG_USERS[0] });
    supa().queue('users', { data: { ...ORG_USERS[0], role: 'client' } });
    supa().queue('user_module_permissions', { data: [{ module_id: 'crm_leads' }] });  // already held
    await call(addClientAdminFromUser, { body: { user_id: CANDIDATE } });
    expect(insertOf(supa(), 'user_module_permissions')).toEqual([{ user_id: CANDIDATE, module_id: 'crm_deals' }]);
  });

  it("refuses another client's user", async () => {
    supa().queue('users', { data: ORG_USERS[2] });
    const { status, body } = await call(addClientAdminFromUser, { body: { user_id: OTHER_CLIENTS_USER } });
    expect(status).toBe(400);
    expect(body.error).toContain('another client');
  });

  it('refuses a login from another organisation', async () => {
    supa().queue('users', { data: { ...ORG_USERS[0], org_id: 'org-somewhere-else' } });
    const { status, body } = await call(addClientAdminFromUser, { body: { user_id: CANDIDATE } });
    expect(status).toBe(400);
    expect(body.error).toContain('another organisation');
  });

  it('refuses somebody who is already an admin, and somebody switched off', async () => {
    supa().queue('users', { data: ORG_USERS[3] });
    expect((await call(addClientAdminFromUser, { body: { user_id: ALREADY_ADMIN } })).status).toBe(409);
    supa().queue('users', { data: ORG_USERS[4] });
    const off = await call(addClientAdminFromUser, { body: { user_id: SWITCHED_OFF } });
    expect(off.status).toBe(400);
    expect(off.body.error).toContain('switched off');
  });

  it('400s without a user_id', async () => {
    const { status } = await call(addClientAdminFromUser, { body: {} });
    expect(status).toBe(400);
  });
});

describe('POST admins/:userId/demote', () => {
  it('puts the admin back to the role you choose, keeping the login', async () => {
    supa().queue('users', { data: { id: OTHER_ADMIN, email: 'two@client.co', role: 'client', client_id: CLIENT, org_id: 'org-client', is_active: true } });
    supa().queue('users', { data: { id: OTHER_ADMIN, role: 'supervisor' } });
    const { status, body } = await call(demoteClientAdminRole, { params: { id: CLIENT, userId: OTHER_ADMIN }, body: { role: 'supervisor' } });
    expect(status).toBe(200);
    expect(body.data).toEqual({ id: OTHER_ADMIN, role: 'supervisor' });
  });

  it('refuses an admin-tier role — this is not a back door to granting one', async () => {
    for (const role of ['client', 'admin', 'main_admin', 'super_admin']) {
      const { status, body } = await call(demoteClientAdminRole, { params: { id: CLIENT, userId: OTHER_ADMIN }, body: { role } });
      expect(status).toBe(400);
      expect(body.error).toContain('role they should have');
    }
    expect(DEMOTABLE_ROLES).not.toContain('client' as never);
    expect(isDemotableRole('supervisor')).toBe(true);
    expect(isDemotableRole('admin')).toBe(false);
  });

  it("refuses the client's own contact login, which is how they get in", async () => {
    supa().queue('users', { data: { id: OTHER_ADMIN, email: 'owner@client.co', role: 'client', client_id: CLIENT, is_active: true } });
    const { status, body } = await call(demoteClientAdminRole, { params: { id: CLIENT, userId: OTHER_ADMIN }, body: { role: 'supervisor' } });
    expect(status).toBe(400);
    expect(body.error).toContain('contact login');
  });

  it('refuses removing your own admin access', async () => {
    const { status, body } = await call(demoteClientAdminRole, {
      params: { id: CLIENT, userId: SELF }, body: { role: 'supervisor' }, user: { ...operator, id: SELF },
    });
    expect(status).toBe(400);
    expect(body.error).toContain('your own');
  });
});
