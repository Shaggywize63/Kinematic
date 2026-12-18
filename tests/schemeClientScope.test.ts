/**
 * A scheme belongs to ONE client, and must only ever price that client's orders.
 *
 * The engine filtered on `org_id` alone. The Kinematic org carries several clients, so
 * the moment Solar Seeds got its first trade offer, that offer was in the candidate set
 * for every other client's order in the same org — silently discounting someone else's
 * invoice. The window and `is_active` filters hid it only while no client had a live
 * scheme. These tests pin the scoping itself, because the symptom (a discount that should
 * not be there) shows up on an invoice, not in a log.
 */
import { createSupabaseMock } from './helpers/supabaseMock';

const m = createSupabaseMock();
jest.mock('../src/lib/supabase', () => ({
  supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client,
}));

import { applySchemes, SchemeContext } from '../src/services/scheme-engine';

const ORG = '4e2b3517-c1ca-44d8-ac17-ebec68e1af1d';
const SOLAR = '927a1855-4874-4db7-870c-f7226c9e91d6';

const ctx = (over: Partial<SchemeContext> = {}): SchemeContext => ({
  org_id: ORG, customer_class: 'distributor', date: '2026-12-18',
  outlet_id: '11111111-1111-4111-8111-111111111111', intra_state: true, brand_ids: [], ...over,
});

const schemeChain = () => m.chainsFor('schemes')[0];

beforeEach(() => m.reset());

describe('scheme engine — client scoping', () => {
  it('confines the candidate set to the caller\'s client, plus org-wide rows', () => {
    m.setDefault('schemes', { data: [] });
    return applySchemes([], ctx({ client_id: SOLAR })).then(() => {
      const or = schemeChain().ors.find((o) => o.includes('client_id'));
      expect(or).toBe(`client_id.is.null,client_id.eq.${SOLAR}`);
    });
  });

  it('leaves the query unscoped when the caller has no client of their own', async () => {
    m.setDefault('schemes', { data: [] });
    await applySchemes([], ctx({ client_id: null }));
    expect(schemeChain().ors.some((o) => o.includes('client_id'))).toBe(false);
  });

  it('is unchanged for a caller that does not pass a client at all', async () => {
    m.setDefault('schemes', { data: [] });
    await applySchemes([], ctx());
    expect(schemeChain().ors.some((o) => o.includes('client_id'))).toBe(false);
  });

  it('refuses to interpolate anything that is not a uuid', async () => {
    m.setDefault('schemes', { data: [] });
    await applySchemes([], ctx({ client_id: "x,or=(id.eq.1)" }));
    expect(schemeChain().ors.some((o) => o.includes('client_id'))).toBe(false);
  });

  it('still filters the validity window and is_active alongside the client', async () => {
    m.setDefault('schemes', { data: [] });
    await applySchemes([], ctx({ client_id: SOLAR, date: '2026-12-18' }));
    const c = schemeChain();
    expect(c.eqs.org_id).toBe(ORG);
    expect(c.eqs.is_active).toBe(true);
    expect(c.ors).toContain('valid_to.is.null,valid_to.gte.2026-12-18');
    expect(c.ops.some((o) => o.method === 'lte' && o.args[0] === 'valid_from')).toBe(true);
  });
});
