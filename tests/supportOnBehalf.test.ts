/**
 * Raising a ticket for a client — what happens when the person at the keyboard is one of us.
 *
 * The whole point is that the CLIENT owns the resulting ticket: it is stored against their org, shows up in
 * their own Help & Support, and every email (the confirmation now and each status change later) goes to their
 * contact. If any of that regresses, a client reports a problem to us and then never hears another word about
 * it — the exact failure this feature exists to prevent — so each link is asserted separately.
 */
jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock } = require('./helpers/supabaseMock');
  const m = createSupabaseMock();
  (global as any).__supa = m;
  return { supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});
jest.mock('../src/lib/projects', () => {
  const actual = jest.requireActual('../src/lib/projects');
  return {
    ...actual,
    adminClientFor: () => (global as any).__supa.client,
    currentProjectKey: () => 'kinematic',
    listProjectKeys: () => ['kinematic', 'default'],
    isKnownProject: () => true,
  };
});
jest.mock('../src/services/crm/whatsapp.service', () => ({
  sendWhatsapp: jest.fn(async () => ({ id: 'log-1', provider_message_id: 'wamid.out', status: 'sent', error: null })),
}));
jest.mock('../src/services/support/supportEmail', () => {
  const actual = jest.requireActual('../src/services/support/supportEmail');
  return { ...actual, emailCustomer: jest.fn(async () => ({ email: 'sent' })) };
});
jest.mock('../src/services/clientWhatsappAlerts.service', () => {
  const actual = jest.requireActual('../src/services/clientWhatsappAlerts.service');
  return { ...actual, sendToRecipients: jest.fn(async () => []) };
});

import { listSupportClients, requesterFromClient, MAX_CC } from '../src/services/support/supportClients';
import { _resetSupportState, type Ticket } from '../src/services/support/supportTickets.service';
import { emailCustomer } from '../src/services/support/supportEmail';
import * as ctrl from '../src/controllers/support.controller';

const supa = () => (global as any).__supa;
const mail = emailCustomer as jest.Mock;
const SUPPORT_ORG = 'org-kinematic';

const CLIENTS = [
  // Contact maintained on the client record — what the account manager keeps up to date.
  { id: 'c-vanrakshak', name: 'Vanrakshak', org_id: 'org-vanrakshak', is_active: true, contact_person: 'Asha Rao', email: 'asha@vanrakshak.in', phone: '919811112222', data_project_key: null, settings: null },
  // No contact on the record, so it has to fall back to the client's own admins.
  { id: 'c-tiscon', name: 'Tata Tiscon', org_id: 'org-tata', is_active: true, contact_person: null, email: null, phone: null, data_project_key: 'default', settings: null },
  // Nobody to email at all.
  { id: 'c-ghost', name: 'Ghost Industries', org_id: 'org-ghost', is_active: true, contact_person: 'Nobody', email: null, phone: null, data_project_key: null, settings: null },
  // Gone: soft-deleted and deactivated clients must not be offerable.
  { id: 'c-dead', name: 'PM Corporation', org_id: 'org-pm', is_active: true, contact_person: null, email: 'pm@pm.in', phone: null, data_project_key: null, settings: { deleted_at: '2026-01-01T00:00:00Z' } },
  { id: 'c-off', name: 'Royal Spirits South', org_id: 'org-royal', is_active: false, contact_person: null, email: 'royal@rs.in', phone: null, data_project_key: null, settings: null },
];

const ADMINS = [
  { id: 'u-tata-1', client_id: 'c-tiscon', name: 'Ravi Menon', email: 'ravi@tatatiscon.in', mobile: '919822223333', created_at: '2024-01-01T00:00:00Z' },
  { id: 'u-tata-2', client_id: 'c-tiscon', name: 'Neha Shah', email: 'neha@tatatiscon.in', mobile: '919833334444', created_at: '2025-06-01T00:00:00Z' },
  { id: 'u-van-1', client_id: 'c-vanrakshak', name: 'Asha Rao', email: 'asha@vanrakshak.in', mobile: '919811112222', created_at: '2024-02-01T00:00:00Z' },
  { id: 'u-van-2', client_id: 'c-vanrakshak', name: 'Dev Patil', email: 'dev@vanrakshak.in', mobile: '919844445555', created_at: '2025-02-01T00:00:00Z' },
];

let tickets: Ticket[];

beforeEach(() => {
  supa().reset();
  _resetSupportState();
  jest.clearAllMocks();
  tickets = [];
  let seq = 6001;

  supa().setDefault('clients', { data: CLIENTS });
  supa().setDefault('users', (chain: any) => {
    const inOp = chain.ops.find((o: any) => o.method === 'in' && o.args[0] === 'client_id');
    let rows = ADMINS;
    if (chain.eqs.client_id) rows = rows.filter((r) => r.client_id === chain.eqs.client_id);
    if (inOp) rows = rows.filter((r) => (inOp.args[1] as string[]).includes(r.client_id));
    return { data: rows };
  });
  supa().setDefault('support_tickets', (chain: any) => {
    const ins = chain.ops.find((o: any) => o.method === 'insert');
    if (ins) {
      const now = new Date().toISOString();
      const t = { id: `00000000-0000-4000-8000-00000000${seq}`, ref: `KM-${seq++}`, status: 'open', priority: 'normal', attachments: [], resolution_note: null, resolved_at: null, created_at: now, updated_at: now, ...ins.args[0] };
      tickets.push(t as Ticket);
      return { data: t };
    }
    const match = tickets.filter((t: any) => Object.entries(chain.eqs).every(([k, v]) => t[k] === v));
    return { data: chain.single ? match[0] ?? null : match };
  });
  supa().setDefault('crm_whatsapp_connections', { data: [{ org_id: SUPPORT_ORG, from_phone: '+91 92202 99228', is_active: true }] });
  supa().setDefault('crm_whatsapp_logs', { data: [] });
  supa().setDefault('org_settings', { data: null });
});

const evts = () => supa().chainsFor('support_ticket_events').map((c: any) => c.ops.find((o: any) => o.method === 'insert')?.args[0]).filter(Boolean);

const call = (handler: any, req: any) => new Promise<any>((resolve, reject) => {
  let status = 200;
  const res: any = { status: (s: number) => { status = s; return res; }, json: (b: unknown) => { resolve({ status, body: b }); return res; } };
  handler({ params: {}, body: {}, query: {}, headers: {}, ...req }, res, (e: unknown) => reject(e));
});

const customer = { id: 'u-asha', org_id: 'org-vanrakshak', role: 'admin', name: 'Asha Rao', email: 'asha@vanrakshak.in', mobile: '9811112222', client_id: 'c-vanrakshak' };
const operator = { id: 'u-sagar', org_id: SUPPORT_ORG, role: 'super_admin', name: 'Sagar Bhargava', email: 's@kinematicapp.com', client_id: null };

describe('listSupportClients', () => {
  it('offers only live clients, with the contact that would actually be emailed', async () => {
    const list = await listSupportClients(supa().client, 'kinematic');
    expect(list.map((c) => c.name)).toEqual(['Ghost Industries', 'Tata Tiscon', 'Vanrakshak']);

    const van = list.find((c) => c.id === 'c-vanrakshak')!;
    expect(van).toMatchObject({
      contact_name: 'Asha Rao', contact_email: 'asha@vanrakshak.in', contact_phone: '919811112222',
      contactable: true, contact_source: 'client_record', org_id: 'org-vanrakshak',
    });

    // No email on the client record, so the client's longest-standing admin stands in.
    expect(list.find((c) => c.id === 'c-tiscon')).toMatchObject({
      contact_name: 'Ravi Menon', contact_email: 'ravi@tatatiscon.in', contact_phone: '919822223333',
      contactable: true, contact_source: 'client_admin',
    });
  });

  it('marks a client with nobody to email, instead of looking fine until the send fails', async () => {
    const ghost = (await listSupportClients(supa().client, 'kinematic')).find((c) => c.id === 'c-ghost')!;
    expect(ghost).toMatchObject({ contact_email: null, contactable: false, contact_source: 'none' });
  });

  it("keeps each client's own project, so the ticket is scoped where their data lives", async () => {
    const list = await listSupportClients(supa().client, 'kinematic');
    expect(list.find((c) => c.id === 'c-tiscon')!.project_key).toBe('default');
    // Null on the row means "wherever we are" — not a literal null that would scope the ticket to nothing.
    expect(list.find((c) => c.id === 'c-vanrakshak')!.project_key).toBe('kinematic');
  });
});

describe('requesterFromClient', () => {
  it('turns a client into a requester, and copies their other admins', async () => {
    const r = (await requesterFromClient(supa().client, 'c-vanrakshak', 'kinematic'))!;
    expect(r).toMatchObject({
      project_key: 'kinematic', org_id: 'org-vanrakshak', org_name: 'Vanrakshak',
      name: 'Asha Rao', email: 'asha@vanrakshak.in', phone: '919811112222', user_id: 'u-van-1',
    });
    // The contact is already the To; copying them again would send them the same mail twice.
    expect(r.cc).toEqual(['dev@vanrakshak.in']);
    expect(r.cc.length).toBeLessThanOrEqual(MAX_CC);
  });

  it('is null for a client that is not live, rather than raising a ticket against nothing', async () => {
    expect(await requesterFromClient(supa().client, 'c-dead', 'kinematic')).toBeNull();
    expect(await requesterFromClient(supa().client, 'c-off', 'kinematic')).toBeNull();
    expect(await requesterFromClient(supa().client, 'nope', 'kinematic')).toBeNull();
  });
});

describe('GET /support/clients', () => {
  it('is for the Kinematic team only', async () => {
    expect((await call(ctrl.clients, { user: customer })).status).toBe(403);
    const r = await call(ctrl.clients, { user: operator });
    expect(r.status).toBe(200);
    expect(r.body.data.clients.map((c: any) => c.id)).toEqual(['c-ghost', 'c-tiscon', 'c-vanrakshak']);
  });
});

describe('POST /support/tickets with client_id', () => {
  const body = { subject: 'Attendance not syncing', description: 'Pune team shows no check-ins since this morning.', category: 'issue' };

  it('gives the ticket to the client, and emails THEM — not us', async () => {
    const r = await call(ctrl.create, { user: operator, body: { ...body, client_id: 'c-vanrakshak' } });
    expect(r.status).toBe(201);
    // Stored as the client's: this is what makes it appear in their own Help & Support.
    expect(r.body.data).toMatchObject({
      org_id: 'org-vanrakshak', org_name: 'Vanrakshak', project_key: 'kinematic',
      contact_email: 'asha@vanrakshak.in', contact_name: 'Asha Rao', raised_by_user_id: 'u-van-1',
    });
    // The confirmation goes to the client, says who raised it, and copies their other admins.
    expect(mail).toHaveBeenCalledTimes(1);
    expect(mail.mock.calls[0][0]).toMatchObject({
      kind: 'raised', raisedByTeam: 'Sagar Bhargava', cc: ['dev@vanrakshak.in'],
      ticket: expect.objectContaining({ contact_email: 'asha@vanrakshak.in' }),
    });
    // And the timeline credits us, so the client is not left wondering who filed it.
    expect(evts()[0]).toMatchObject({ kind: 'created', author_type: 'team', author_name: 'Sagar Bhargava', body: 'Raised on behalf of Vanrakshak.' });
  });

  it('refuses a client nobody can be emailed about, before the ticket exists', async () => {
    const r = await call(ctrl.create, { user: operator, body: { ...body, client_id: 'c-ghost' } });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/no contact email/i);
    expect(tickets).toHaveLength(0);
    expect(mail).not.toHaveBeenCalled();
  });

  it('refuses an unknown or soft-deleted client', async () => {
    expect((await call(ctrl.create, { user: operator, body: { ...body, client_id: 'c-dead' } })).status).toBe(400);
    expect((await call(ctrl.create, { user: operator, body: { ...body, client_id: 'whatever' } })).status).toBe(400);
    expect(tickets).toHaveLength(0);
  });

  it('ignores client_id from a customer, who may only raise on their own account', async () => {
    const r = await call(ctrl.create, { user: customer, body: { ...body, client_id: 'c-tiscon' } });
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ org_id: 'org-vanrakshak', raised_by_user_id: 'u-asha', contact_email: 'asha@vanrakshak.in' });
    expect(mail.mock.calls[0][0].raisedByTeam).toBeNull();
    expect(evts()[0]).toMatchObject({ author_type: 'customer', author_name: 'Asha Rao', body: null });
  });

  it("keeps the operator's own screenshots, which were uploaded under the operator's prefix", async () => {
    // The uploader is us, the ticket's owner is the client: validating the path against the ticket's org
    // would silently drop every screenshot an operator attached.
    const shot = { path: `support/${SUPPORT_ORG}/shot-1.png`, bucket: 'support-attachments', name: 'shot.png', size: 2048, content_type: 'image/png' };
    const r = await call(ctrl.create, { user: operator, body: { ...body, client_id: 'c-vanrakshak', attachments: [shot] } });
    expect(r.status).toBe(201);
    expect(r.body.data.attachments).toHaveLength(1);
    expect(r.body.data.attachments[0]).toMatchObject({ path: `support/${SUPPORT_ORG}/shot-1.png` });
  });
});
