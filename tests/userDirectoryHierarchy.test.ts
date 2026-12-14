/**
 * GET /users — who the DIRECTORY shows, versus who an owner/assignee PICKER offers.
 *
 * `getUsers` walks the org_roles tree and excludes the caller's own managers, so a rep is never offered
 * their boss in an "assign to" dropdown. That guard belonged to the pickers only, but it ran on every
 * call — including the full-directory ones (Users / CRM Settings → Team Members / HR / CRM reports, which
 * send no ?scope=). On a hierarchy-RBAC tenant, where every seat sits on the generic `sub_admin` / `client`
 * preset and is separated only by its org-role data_scope, that quietly cut the top of the org chart out of
 * the directory: KOF's Executive - EDP seat saw 18 of its 21 colleagues, missing the Managing Director, the
 * AGM - HRD & Marketing and the Deputy Manager - EDP, with nothing on the page to say three were gone.
 *
 * Pinned here: the directory asks for everyone; the pickers keep the exclusion.
 */
const calls: Array<[string, unknown[]]> = [];
// KOF's real shape: MD at the root, AGM under it, Dep. Mgr - EDP under that, Executive - EDP under that.
const ROLE_ROWS = [
  { id: 'r-md', parent_id: null },
  { id: 'r-agm', parent_id: 'r-md' },
  { id: 'r-dm-edp', parent_id: 'r-agm' },
  { id: 'r-ex-edp', parent_id: 'r-dm-edp' },
  { id: 'r-isr', parent_id: 'r-dm-edp' },
];
jest.mock('../src/lib/supabase', () => {
  const make = (table: string) => {
    const chain: any = {};
    for (const m of ['select', 'eq', 'is', 'not', 'in', 'order', 'range']) {
      chain[m] = jest.fn((...a: unknown[]) => { calls.push([`${table}.${m}`, a]); return chain; });
    }
    // org_roles is awaited directly; users is awaited after .range()
    chain.then = (resolve: (v: unknown) => void) => resolve(
      table === 'org_roles' ? { data: ROLE_ROWS, error: null } : { data: [], error: null, count: 0 });
    return chain;
  };
  return { supabaseAdmin: { from: jest.fn((t: string) => make(t)) } };
});
jest.mock('../src/lib/logger', () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() } }));
jest.mock('../src/services/crm/hierarchy.service', () => ({ maybeSubtreeOwnerIds: jest.fn(async () => null) }));
jest.mock('../src/services/supervisor-scope.service', () => ({ fieldForceScopeIds: jest.fn(async () => null) }));

import { getUsers } from '../src/controllers/misc.controller';

const ORG = '7c022ef5-f07d-449d-8970-7067a0b8d4e4';
const CLIENT = 'cfe0a95b-88a7-4985-bbe7-d095611abbd0';

// The KOF seat that reported the bug: Executive - EDP, three levels down, on the generic `client` preset.
const execEdp = { id: 'u-ban', role: 'client', org_id: ORG, client_id: CLIENT, org_role_id: 'r-ex-edp' };

function run(user: Record<string, unknown>, query: Record<string, unknown>) {
  const req: any = { user, query, headers: {} };
  const res: any = { statusCode: 200, body: undefined as unknown, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
  return new Promise<{ res: any }>((resolve) => {
    (getUsers as any)(req, res, () => resolve({ res }));
    setTimeout(() => resolve({ res }), 50);
  });
}

/** The ancestor exclusion, as it reaches PostgREST: .not('org_role_id','in','(…)'). */
const exclusion = () => calls.find(([m, a]) => m === 'users.not' && a[0] === 'org_role_id' && a[1] === 'in');

beforeEach(() => { calls.length = 0; jest.clearAllMocks(); });

describe('GET /users — the directory shows the whole tenant', () => {
  it('does not hide a seat\'s own managers from the directory (no ?scope=)', async () => {
    const { res } = await run(execEdp, {});
    expect(res.statusCode).toBe(200);
    expect(exclusion()).toBeUndefined();
    // and it did not even need to read the role tree to build the list
    expect(calls.some(([m]) => m === 'org_roles.select')).toBe(false);
  });

  it('still scopes the directory to the caller\'s own org and client', async () => {
    await run(execEdp, {});
    expect(calls).toEqual(expect.arrayContaining([
      ['users.eq', ['org_id', ORG]], ['users.eq', ['client_id', CLIENT]], ['users.is', ['deleted_at', null]],
    ]));
  });

  it('hides nothing from the seat at the top of the tree either', async () => {
    await run({ ...execEdp, id: 'u-md', role: 'sub_admin', org_role_id: 'r-md' }, {});
    expect(exclusion()).toBeUndefined();
  });
});

describe('GET /users?scope= — the pickers keep the manager exclusion', () => {
  it('excludes the caller\'s ancestor roles from an assignable picker (directory-role caller)', async () => {
    // A non-directory role returns early with its own minimal list, so exercise the role that falls through.
    await run({ ...execEdp, role: 'hr', org_role_id: 'r-ex-edp' }, { scope: 'assignable' });
    const ex = exclusion();
    expect(ex).toBeDefined();
    // every role above Executive - EDP: Dep. Mgr - EDP, AGM, MD — and nothing else
    const ids = String(ex![1][2]).replace(/[()]/g, '').split(',').sort();
    expect(ids).toEqual(['r-agm', 'r-dm-edp', 'r-md']);
  });

  it('excludes them from a field_filter picker too', async () => {
    await run({ ...execEdp, role: 'hr', org_role_id: 'r-isr' }, { scope: 'field_filter' });
    const ex = exclusion();
    expect(ex).toBeDefined();
    expect(String(ex![1][2]).replace(/[()]/g, '').split(',').sort()).toEqual(['r-agm', 'r-dm-edp', 'r-md']);
  });

  it('a platform admin is never held to the hierarchy, picker or not', async () => {
    await run({ id: 'root', role: 'super_admin', org_id: ORG, client_id: null, org_role_id: 'r-isr' }, { scope: 'field_filter' });
    expect(exclusion()).toBeUndefined();
  });
});
