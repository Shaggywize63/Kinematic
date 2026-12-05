/**
 * Per-client section overrides: which cards a page shows, and what they are called.
 *
 * The test that matters most is the first one. `crm_settings` is keyed (org_id, client_id), and in Client
 * Management the operator is not "acting as" the client — so a write that used the CALLER's org would land on
 * a row no device ever reads, saving happily and changing nothing. Everything else here guards the edges:
 * unknown keys, the one section that may not be hidden, and config that must survive a write.
 */
import express from 'express';
import request from 'supertest';

jest.mock('../src/lib/supabase', () => {
  const { createHrmsFakeDb } = require('./helpers/hrmsFakeDb');
  const db = createHrmsFakeDb();
  return { __db: db, supabaseAdmin: db.client, supabase: db.client, getSupabase: () => db.client };
});

import * as svc from '../src/services/crm/sectionOverrides.service';
import type { HrmsFakeDb } from './helpers/hrmsFakeDb';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fake = (require('../src/lib/supabase') as { __db: HrmsFakeDb }).__db;

const OPERATOR_ORG = '11111111-1111-4111-8111-111111111111';
const CLIENT_ORG = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OTHER_ORG = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const CLIENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const settingsRows = () => (fake.tables.crm_settings ?? []);
const rowFor = (org: string, client: string | null) =>
  settingsRows().find((r: any) => r.org_id === org && r.client_id === client);

beforeEach(() => {
  fake.reset?.();
  // A client owned by the operator, whose own people live in CLIENT_ORG — and, as on the live tenant for 26
  // of 28 clients, with NO login_org_id recorded.
  (fake.tables.clients ??= []).push({ id: CLIENT, name: 'Acme', login_org_id: null, owner_org_id: OPERATOR_ORG });
  (fake.tables.users ??= []).push({ id: 'u1', org_id: CLIENT_ORG, client_id: CLIENT });
});

describe('which row the write lands on', () => {
  it('WRITES THE CLIENT\'S OWN ORG ROW, not the operator\'s — the whole feature hangs on this', async () => {
    // The operator calling from OPERATOR_ORG configures a client whose people are in CLIENT_ORG.
    await svc.setSectionOverrides(CLIENT, { 'lead_detail.next_best_action': { hidden: true } });

    // The row the client's app reads: (their org, their client).
    expect(rowFor(CLIENT_ORG, CLIENT)?.config.section_overrides).toEqual({
      'lead_detail.next_best_action': { hidden: true },
    });
    // And nothing was written under the operator's org, which is where a naive implementation would put it.
    expect(rowFor(OPERATOR_ORG, CLIENT)).toBeUndefined();
    expect(settingsRows()).toHaveLength(1);
  });

  it('prefers login_org_id when the client has one recorded', async () => {
    fake.tables.clients[0].login_org_id = OTHER_ORG;
    await svc.setSectionOverrides(CLIENT, { 'lead_detail.score': { hidden: true } });
    expect(rowFor(OTHER_ORG, CLIENT)).toBeDefined();
    expect(rowFor(CLIENT_ORG, CLIENT)).toBeUndefined();
  });

  it('falls back to where the client\'s users actually live when login_org_id is null', async () => {
    const { org_id } = await svc.getSectionOverrides(CLIENT);
    expect(org_id).toBe(CLIENT_ORG);
  });

  it('refuses rather than guesses when the client has no organisation at all', async () => {
    fake.tables.users.length = 0;
    await expect(svc.setSectionOverrides(CLIENT, { 'lead_detail.score': { hidden: true } }))
      .rejects.toMatchObject({ statusCode: 409, code: 'CLIENT_ORG_UNKNOWN' });
    expect(settingsRows()).toHaveLength(0);
  });

  it('refuses rather than guesses when the client\'s users straddle two organisations', async () => {
    fake.tables.users.push({ id: 'u2', org_id: OTHER_ORG, client_id: CLIENT });
    await expect(svc.setSectionOverrides(CLIENT, { 'lead_detail.score': { hidden: true } }))
      .rejects.toMatchObject({ statusCode: 409, code: 'CLIENT_ORG_AMBIGUOUS' });
    expect(settingsRows()).toHaveLength(0);
  });

  it('answers 404 for a client that does not exist', async () => {
    await expect(svc.getSectionOverrides('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'))
      .rejects.toMatchObject({ statusCode: 404, code: 'CLIENT_NOT_FOUND' });
  });
});

describe('what may be stored', () => {
  it('refuses an unknown section key instead of storing a setting nothing reads', async () => {
    await expect(svc.setSectionOverrides(CLIENT, { 'lead_detail.nxt_best_acton': { hidden: true } }))
      .rejects.toMatchObject({ statusCode: 400, code: 'UNKNOWN_SECTION' });
    expect(settingsRows()).toHaveLength(0);
  });

  it('refuses to hide the lead header, which the page needs to show whose record it is', async () => {
    await expect(svc.setSectionOverrides(CLIENT, { 'lead_detail.header': { hidden: true } }))
      .rejects.toMatchObject({ statusCode: 400, code: 'SECTION_LOCKED' });
  });

  it('lets the locked header be RELABELLED, just not hidden', async () => {
    const { section_overrides } = await svc.setSectionOverrides(CLIENT, { 'lead_detail.header': { label: 'Party' } });
    expect(section_overrides['lead_detail.header']).toEqual({ label: 'Party' });
  });

  it('trims a label, and a blank one means "use the built-in name"', async () => {
    let out = await svc.setSectionOverrides(CLIENT, { 'lead_detail.products': { label: '  What they buy  ' } });
    expect(out.section_overrides['lead_detail.products']).toEqual({ label: 'What they buy' });

    // Blanking must actually CLEAR it. Under a per-key merge, a patch that merely omits the label leaves the
    // stored one in place — so the admin empties the box, saves, and the old name is still on every device.
    out = await svc.setSectionOverrides(CLIENT, { 'lead_detail.products': { label: '   ' } });
    expect(out.section_overrides['lead_detail.products']?.label).toBeUndefined();
  });

  it('clearing the label keeps the section hidden — one property at a time', async () => {
    await svc.setSectionOverrides(CLIENT, { 'lead_detail.products': { hidden: true, label: 'Interests' } });
    const out = await svc.setSectionOverrides(CLIENT, { 'lead_detail.products': { label: '' } });
    expect(out.section_overrides['lead_detail.products']).toEqual({ hidden: true });
  });

  it('a patch that mentions only the label leaves the stored hide untouched', async () => {
    await svc.setSectionOverrides(CLIENT, { 'lead_detail.products': { hidden: true } });
    const out = await svc.setSectionOverrides(CLIENT, { 'lead_detail.products': { label: 'Interests' } });
    expect(out.section_overrides['lead_detail.products']).toEqual({ hidden: true, label: 'Interests' });
  });

  it('null on one property clears just that property', async () => {
    await svc.setSectionOverrides(CLIENT, { 'lead_detail.products': { hidden: true, label: 'Interests' } });
    const out = await svc.setSectionOverrides(CLIENT, { 'lead_detail.products': { hidden: null } as any });
    expect(out.section_overrides['lead_detail.products']).toEqual({ label: 'Interests' });
  });

  it('refuses an over-long label and a non-boolean hidden', async () => {
    await expect(svc.setSectionOverrides(CLIENT, { 'lead_detail.products': { label: 'x'.repeat(61) } }))
      .rejects.toMatchObject({ statusCode: 400 });
    await expect(svc.setSectionOverrides(CLIENT, { 'lead_detail.products': { hidden: 'yes' } as any }))
      .rejects.toMatchObject({ statusCode: 400 });
  });

  it('rounds an order and refuses one that is not a number', async () => {
    const out = await svc.setSectionOverrides(CLIENT, { 'lead_detail.score': { order: 3.7 } });
    expect(out.section_overrides['lead_detail.score']).toEqual({ order: 4 });
    await expect(svc.setSectionOverrides(CLIENT, { 'lead_detail.score': { order: Number.NaN } }))
      .rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('merging', () => {
  it('patches one section without disturbing the others', async () => {
    await svc.setSectionOverrides(CLIENT, {
      'lead_detail.score': { hidden: true },
      'lead_detail.products': { label: 'Interests' },
    });
    const out = await svc.setSectionOverrides(CLIENT, { 'lead_detail.activities': { hidden: true } });
    expect(Object.keys(out.section_overrides).sort()).toEqual([
      'lead_detail.activities', 'lead_detail.products', 'lead_detail.score',
    ]);
    expect(out.section_overrides['lead_detail.products']).toEqual({ label: 'Interests' });
  });

  it('merges within one section, so setting a label keeps the hide', async () => {
    await svc.setSectionOverrides(CLIENT, { 'lead_detail.score': { hidden: true } });
    const out = await svc.setSectionOverrides(CLIENT, { 'lead_detail.score': { label: 'Fit' } });
    expect(out.section_overrides['lead_detail.score']).toEqual({ hidden: true, label: 'Fit' });
  });

  it('null resets a section to its built-in default rather than storing an empty object', async () => {
    await svc.setSectionOverrides(CLIENT, { 'lead_detail.score': { hidden: true } });
    const out = await svc.setSectionOverrides(CLIENT, { 'lead_detail.score': null });
    expect(out.section_overrides['lead_detail.score']).toBeUndefined();
    expect(Object.keys(out.section_overrides)).toHaveLength(0);
  });

  it('LEAVES field_overrides AND every other config key intact', async () => {
    // The row is shared with the field overrides, the lead form, consent rules and more. A write here that
    // replaced `config` would quietly erase a tenant's form configuration.
    (fake.tables.crm_settings ??= []).push({
      id: 'row1', org_id: CLIENT_ORG, client_id: CLIENT, business_type: 'both',
      config: {
        field_overrides: { 'lead.city': { hidden: true } },
        lead_form: { owner_assignment: 'admin_only' },
        consent: { lead_pii: { required: true } },
      },
    });
    await svc.setSectionOverrides(CLIENT, { 'lead_detail.score': { hidden: true } });
    const cfg = rowFor(CLIENT_ORG, CLIENT)!.config as any;
    expect(cfg.field_overrides).toEqual({ 'lead.city': { hidden: true } });
    expect(cfg.lead_form).toEqual({ owner_assignment: 'admin_only' });
    expect(cfg.consent).toEqual({ lead_pii: { required: true } });
    expect(cfg.section_overrides).toEqual({ 'lead_detail.score': { hidden: true } });
    expect(settingsRows()).toHaveLength(1);           // updated in place, not duplicated
  });

  it('reads back {} for a client that was never configured', async () => {
    const out = await svc.getSectionOverrides(CLIENT);
    expect(out.section_overrides).toEqual({});
  });
});

describe('who may configure a client', () => {
  it('lets the owning organisation through and refuses everyone else', async () => {
    await expect(svc.assertMayConfigureClient(OPERATOR_ORG, CLIENT, false)).resolves.toBeUndefined();
    await expect(svc.assertMayConfigureClient(OTHER_ORG, CLIENT, false))
      .rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });
  });

  it('lets the master admin through whatever org the request carries', async () => {
    await expect(svc.assertMayConfigureClient(OTHER_ORG, CLIENT, true)).resolves.toBeUndefined();
  });
});

describe('the registry', () => {
  it('has unique keys, all surface-prefixed, with exactly one locked section', () => {
    const keys = svc.LEAD_DETAIL_SECTIONS.map((s) => s.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.every((k) => k.startsWith('lead_detail.'))).toBe(true);
    expect(svc.LEAD_DETAIL_SECTIONS.filter((s) => s.locked)).toEqual([{ key: 'lead_detail.header', locked: true }]);
  });

  it('covers the sections that were asked for by name', () => {
    const keys = svc.LEAD_DETAIL_SECTIONS.map((s) => s.key);
    expect(keys).toContain('lead_detail.next_best_action');
    expect(keys).toContain('lead_detail.products');
  });
});

// ── the mounted route ────────────────────────────────────────────────────────

describe('the mounted route', () => {
  let user: any;
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => { req.user = user; next(); });
  // Mounted the same way as in crm.routes.ts, with the service behind it.
  const router = express.Router();
  router.get('/:clientId', async (req: any, res, next) => {
    try {
      await svc.assertMayConfigureClient(req.user.org_id, req.params.clientId, req.user.email === 's@kinematicapp.com');
      res.json({ success: true, data: await svc.getSectionOverrides(req.params.clientId) });
    } catch (e) { next(e); }
  });
  app.use('/section-overrides', router);
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: any, _req: any, res: any, _next: any) =>
    res.status(err.statusCode || 500).json({ success: false, error: err.message, code: err.code }));

  it('serves the owning operator and refuses an admin from another organisation', async () => {
    user = { id: 'o', org_id: OPERATOR_ORG, email: 'ops@kinematicapp.com', role: 'admin' };
    const ok = await request(app).get(`/section-overrides/${CLIENT}`);
    expect(ok.status).toBe(200);
    expect(ok.body.data.org_id).toBe(CLIENT_ORG);

    user = { id: 'x', org_id: OTHER_ORG, email: 'admin@elsewhere.com', role: 'admin' };
    const no = await request(app).get(`/section-overrides/${CLIENT}`);
    expect(no.status).toBe(403);
  });
});
