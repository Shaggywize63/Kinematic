/**
 * findOrCreateSite — a matched plant/site adopts the incoming letter-case when it
 * differs only by case ("packing plant" → "Packing Plant"). Plants are matched
 * case-insensitively, so without this a rep fixing the capitalisation on the lead
 * re-links to the same row and sees no change; re-casing makes the correction
 * stick and flows into the lead's computed display name. A genuinely different
 * name is never renamed — it creates a new site.
 */
jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock } = require('./helpers/supabaseMock');
  const m = createSupabaseMock();
  return { __mock: m, supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});

import { findOrCreateSite } from '../src/services/crm/visitBridge.service';

const { __mock } = require('../src/lib/supabase') as { __mock: ReturnType<typeof import('./helpers/supabaseMock').createSupabaseMock> };

const ctx = { org_id: 'org1', client_id: 'c1', user_id: 'u1' };

const updatesTo = (table: string) =>
  __mock.chainsFor(table).filter((c) => c.ops.some((o) => o.method === 'update'));

beforeEach(() => __mock.reset());

it('re-cases an existing plant when only the capitalisation differs', async () => {
  __mock.queue('crm_sites', { data: [{ id: 'site1', name: 'packing plant' }] }); // name lookup matches
  const r = await findOrCreateSite(ctx as any, { account_id: 'a1', name: 'Packing Plant' });

  expect(r).toEqual({ id: 'site1', created: false });
  const updates = updatesTo('crm_sites');
  expect(updates).toHaveLength(1);
  const payload = updates[0].ops.find((o) => o.method === 'update')!.args[0] as Record<string, unknown>;
  expect(payload).toMatchObject({ name: 'Packing Plant' });
  expect(updates[0].eqs.id).toBe('site1');
  expect(updates[0].eqs.org_id).toBe('org1'); // scoped to the tenant
});

it('re-cases a plant matched by explicit id too', async () => {
  __mock.queue('crm_sites', { data: { id: 'site1', name: 'packing plant' } }); // id lookup (maybeSingle)
  const r = await findOrCreateSite(ctx as any, { account_id: 'a1', id: 'site1', name: 'Packing Plant' });

  expect(r).toEqual({ id: 'site1', created: false });
  expect(updatesTo('crm_sites')).toHaveLength(1);
});

it('does NOT rename when the stored name already matches exactly', async () => {
  __mock.queue('crm_sites', { data: [{ id: 'site1', name: 'Packing Plant' }] });
  await findOrCreateSite(ctx as any, { account_id: 'a1', name: 'Packing Plant' });
  expect(updatesTo('crm_sites')).toHaveLength(0);
});

it('creates a new site (never renames) when the name is genuinely different', async () => {
  __mock.queue('crm_sites', { data: [] });               // nothing matches the name
  __mock.queue('crm_sites', { data: { id: 'new1' } });    // insert().select().single()
  const r = await findOrCreateSite(ctx as any, { account_id: 'a1', name: 'Grinding Unit' });

  expect(r).toEqual({ id: 'new1', created: true });
  expect(updatesTo('crm_sites')).toHaveLength(0);
});
