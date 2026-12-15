/**
 * createIntegration must not refuse to connect when a lead source with the
 * same name already exists (left behind by a deleted integration). It reuses
 * that source, and never deletes it on a later failure.
 */
jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock } = require('./helpers/supabaseMock');
  const m = createSupabaseMock();
  (global as any).__supa = m;
  return { supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});

import { createIntegration } from '../src/controllers/crm/integrations.controller';

const supa = () => (global as any).__supa;
const ORG = '11111111-1111-4111-8111-111111111111';
const SRC = '22222222-2222-4222-8222-222222222222';

function call(req: any): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const res: any = {
      statusCode: 200, locals: {},
      status(c: number) { this.statusCode = c; return this; },
      json(b: any) { resolve({ status: this.statusCode, body: b }); return this; },
    };
    createIntegration(req, res, reject);
  });
}
const req = () => ({ user: { id: 'u1', org_id: ORG, role: 'admin' }, params: {}, query: {}, headers: {}, protocol: 'https', get: () => 'api.test',
  body: { provider: 'google_ads', label: 'Festive' } });
const dup = { data: null, error: { message: 'duplicate key value violates unique constraint "ux_crm_lead_sources_org_name"', code: '23505' } };

beforeEach(() => supa().reset());

it('reuses the existing source when the name is taken', async () => {
  supa().queue('crm_lead_sources', dup);
  supa().queue('crm_lead_sources', { data: [{ id: SRC, name: 'Google Ads — Festive' }] });
  supa().setDefault('crm_lead_source_integrations', { data: [{ id: 'i1', org_id: ORG, provider: 'google_ads', source_id: SRC }] });

  const r = await call(req());
  expect(r.status).toBeLessThan(300);
  const lookup = supa().chainsFor('crm_lead_sources')[1];
  expect(lookup.eqs).toMatchObject({ org_id: ORG, name: 'Google Ads — Festive' });
  const ins = supa().chainsFor('crm_lead_source_integrations')[0];
  expect(ins.ops.find((o: any) => o.method === 'insert').args[0].source_id).toBe(SRC);
});

it('does not delete a reused source when the integration insert fails', async () => {
  supa().queue('crm_lead_sources', dup);
  supa().queue('crm_lead_sources', { data: [{ id: SRC, name: 'Google Ads — Festive' }] });
  supa().setDefault('crm_lead_source_integrations', { data: null, error: { message: 'boom' } });

  const r = await call(req());
  expect(r.status).toBe(400);
  expect(supa().chainsFor('crm_lead_sources').some((c: any) => c.ops.some((o: any) => o.method === 'delete'))).toBe(false);
});

it('still reports other source errors', async () => {
  supa().queue('crm_lead_sources', { data: null, error: { message: 'permission denied', code: '42501' } });
  const r = await call(req());
  expect(r.status).toBe(400);
  expect(JSON.stringify(r.body)).toContain('Failed to create lead source: permission denied');
});
