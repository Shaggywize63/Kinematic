/**
 * `trailingScopeIds` — who the TRAILING surfaces show.
 *
 * Supervisor scoping answers "whose records do you own"; trailing answers
 * "where is the team right now". A tenant can want the second open while the
 * first stays narrow, which is the KOF case: a Senior Marketing Officer carries
 * data_scope='team' but has no reports at all, so their subtree is just them and
 * their map showed a single dot — themselves — while an admin saw all 21 seats.
 *
 * `clients.settings.trailing_visible_to_all` opens the where-is-everyone family
 * alone. It is OFF by default, so every other tenant keeps supervisor scoping
 * exactly as it was — that is what the last case here pins down.
 */
const flagCalls: Array<{ clientId: unknown; flag: string }> = [];
let flags: Record<string, boolean> = {};

jest.mock('../src/lib/clientFlags', () => ({
  clientHasFlag: jest.fn(async (clientId: unknown, flag: string) => {
    flagCalls.push({ clientId, flag });
    return flags[flag] === true;
  }),
  getClientSettings: jest.fn(async () => ({})),
}));

// The effective client — JWT's client_id, else the X-Client-Id header.
jest.mock('../src/lib/tenancy', () => ({
  getClientId: jest.fn((req: any) => req?.user?.client_id ?? req?.headers?.['x-client-id'] ?? null),
}));

const settingsByClient: Record<string, Record<string, unknown>> = {};
let subtreeRows: Array<{ id: string; supervisor_id: string | null }> = [];

jest.mock('../src/lib/supabase', () => {
  const make = (table: string) => {
    const chain: any = {};
    for (const m of ['select', 'eq', 'is', 'not', 'in', 'order', 'limit']) chain[m] = jest.fn(() => chain);
    chain.maybeSingle = jest.fn(async () => ({
      data: { settings: settingsByClient[chain.__id] ?? {} }, error: null,
    }));
    // capture the id the clients lookup filters on
    const origEq = chain.eq;
    chain.eq = jest.fn((col: string, val: any) => { if (col === 'id') chain.__id = val; return origEq(col, val); });
    chain.then = (resolve: any, reject: any) =>
      Promise.resolve(table === 'users' ? { data: subtreeRows, error: null } : { data: [], error: null })
        .then(resolve, reject);
    return chain;
  };
  return { supabaseAdmin: { from: jest.fn((t: string) => make(t)) } };
});
jest.mock('../src/lib/logger', () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() } }));

import { trailingScopeIds, trailingVisibleToAll } from '../src/services/supervisor-scope.service';

const ORG = 'org-1';
const KOF = 'client-kof';

const req = (user: Record<string, unknown>, headers: Record<string, string> = {}) =>
  ({ user, headers } as any);

beforeEach(() => {
  flagCalls.length = 0;
  flags = {};
  subtreeRows = [];
  for (const k of Object.keys(settingsByClient)) delete settingsByClient[k];
});

describe('trailing_visible_to_all', () => {
  it('opens trailing to the whole client for a team seat with no reports', async () => {
    flags.trailing_visible_to_all = true;
    settingsByClient[KOF] = { uses_supervisor_scope: true };
    subtreeRows = [{ id: 'smo', supervisor_id: 'dy-mgr' }];   // nobody reports to the SMO

    const ids = await trailingScopeIds(req({
      id: 'smo', email: 'smo@kof.coop', org_id: ORG, client_id: KOF, org_role_data_scope: 'team',
    }));
    expect(ids).toBeNull();                                   // null = no restriction
  });

  it('opens trailing for a rep on own scope too — "all users, field team included"', async () => {
    flags.trailing_visible_to_all = true;
    settingsByClient[KOF] = { uses_supervisor_scope: true };

    const ids = await trailingScopeIds(req({
      id: 'isr', email: 'isr@kof.coop', org_id: ORG, client_id: KOF, org_role_data_scope: 'own',
    }));
    expect(ids).toBeNull();
  });

  it('is read off the EFFECTIVE client, so the dashboard client picker works', async () => {
    flags.trailing_visible_to_all = true;
    const ids = await trailingScopeIds(req({ id: 'plat', email: 'a@kinematicapp.com', org_id: ORG }, { 'x-client-id': KOF }));
    expect(ids).toBeNull();
    expect(flagCalls).toContainEqual({ clientId: KOF, flag: 'trailing_visible_to_all' });
  });

  it('reports the flag itself', async () => {
    flags.trailing_visible_to_all = true;
    expect(await trailingVisibleToAll(req({ id: 'u', client_id: KOF }))).toBe(true);
    flags.trailing_visible_to_all = false;
    expect(await trailingVisibleToAll(req({ id: 'u', client_id: KOF }))).toBe(false);
  });
});

describe('with the flag off, nothing about supervisor scoping changes', () => {
  it('a team seat is still held to its supervisor subtree', async () => {
    flags.trailing_visible_to_all = false;
    settingsByClient[KOF] = { uses_supervisor_scope: true };
    subtreeRows = [
      { id: 'mo', supervisor_id: 'dy-mgr' },
      { id: 'rep-a', supervisor_id: 'mo' },
      { id: 'rep-b', supervisor_id: 'mo' },
      { id: 'other', supervisor_id: 'dy-mgr' },
    ];

    const ids = await trailingScopeIds(req({
      id: 'mo', email: 'mo@kof.coop', org_id: ORG, client_id: KOF, org_role_data_scope: 'team',
    }));
    expect(ids).not.toBeNull();
    expect((ids as string[]).sort()).toEqual(['mo', 'rep-a', 'rep-b']);
    expect(ids).not.toContain('other');
  });

  it('an own-scope rep is still held to themselves', async () => {
    flags.trailing_visible_to_all = false;
    settingsByClient[KOF] = { uses_supervisor_scope: true };

    const ids = await trailingScopeIds(req({
      id: 'isr', email: 'isr@kof.coop', org_id: ORG, client_id: KOF, org_role_data_scope: 'own',
    }));
    expect(ids).toEqual(['isr']);
  });

  it('a tenant that never opted into supervisor scoping is unrestricted either way', async () => {
    flags.trailing_visible_to_all = false;
    settingsByClient['client-tata'] = {};                      // uses_supervisor_scope absent

    const ids = await trailingScopeIds(req({
      id: 'u', email: 'u@tata.com', org_id: ORG, client_id: 'client-tata', org_role_data_scope: 'team',
    }));
    expect(ids).toBeNull();
  });
});
