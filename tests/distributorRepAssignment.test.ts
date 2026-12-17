/**
 * Bulk rep assignment — the territory sheet (Solar Seeds).
 *
 * Solar's 3,300 dealers all arrived from Tally, so the dealer CSV import skips every
 * one of them as "already exists" and cannot set an owner. Their territory list is a
 * workbook with a sheet per field executive, and only ~270 of the dealers carried a
 * rep before it was loaded — which matters because the dealer statement and the Tally
 * invoice hand-off both route on `distributors.salesman_id`. Without a rep on the
 * dealer, nothing reaches the ME.
 *
 * Covered here:
 *   - a dealer found by code, and a rep found by email
 *   - a dealer found by name with punctuation and spacing ignored (Tally ledger names
 *     are hand-typed: "BD - UP-Jaunpur" and "BD-UP-Jaunpur" are one dealer)
 *   - a name two dealers share is reported, never guessed
 *   - a rep name two users share is reported, and an unknown rep is not mistaken for
 *     an unknown dealer
 *   - a dealer already under that rep is counted, not rewritten
 *   - two rows claiming one dealer for different reps are reported, first one wins
 *   - a client admin only ever retags their own client's dealers
 */
jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock } = require('./helpers/supabaseMock');
  const m = createSupabaseMock();
  (global as any).__supa = m;
  return { supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});
jest.mock('../src/utils/audit', () => ({ audit: jest.fn(async () => undefined) }));

import { uploadRepAssignments } from '../src/controllers/distribution/distributors.controller';

const supa = () => (global as any).__supa;

const ORG = '11111111-1111-4111-8111-111111111111';
const CLIENT = '22222222-2222-4222-8222-222222222222';
const DEALER_A = '33333333-3333-4333-8333-333333333333';
const DEALER_B = '55555555-5555-4555-8555-555555555555';
const RAVI = '66666666-6666-4666-8666-666666666666';
const ANIL = '77777777-7777-4777-8777-777777777777';

function call(handler: any, req: any): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const res: any = {
      statusCode: 200,
      status(c: number) { this.statusCode = c; return this; },
      json(b: any) { resolve({ status: this.statusCode, body: b }); return this; },
    };
    handler(req, res, reject);
  });
}

const req = (over: Record<string, unknown> = {}) => ({
  user: { id: 'admin-1', org_id: ORG, client_id: CLIENT, role: 'admin' },
  body: {}, headers: {}, query: {}, params: {}, ip: '127.0.0.1', ...over,
});

/** The dealer book and the user list, paged exactly as the handler reads them. */
function seed(dealers: any[], users: any[]) {
  const firstPage = (chain: any, rows: any[]) => {
    const range = chain.ops.find((o: any) => o.method === 'range');
    return { data: (range ? Number(range.args[0]) : 0) === 0 ? rows : [] };
  };
  supa().setDefault('distributors', (chain: any) => {
    if (chain.ops.some((o: any) => o.method === 'update')) return { data: [] };
    return firstPage(chain, dealers);
  });
  supa().setDefault('users', (chain: any) => firstPage(chain, users));
}

const updates = () => supa().chainsFor('distributors')
  .filter((ch: any) => ch.ops.some((o: any) => o.method === 'update'))
  .map((ch: any) => ({ patch: ch.ops.find((o: any) => o.method === 'update').args[0], id: ch.eqs.id, org: ch.eqs.org_id }));

const dealerReads = () => supa().chainsFor('distributors')
  .filter((ch: any) => !ch.ops.some((o: any) => o.method === 'update'));

const USERS = [
  { id: RAVI, name: 'RAVI', email: 'ravi@solarseeds.in' },
  { id: ANIL, name: 'ANIL KUMAR PANDEY', email: 'anil@solarseeds.in' },
];

beforeEach(() => supa().reset());

describe('POST /distribution/distributors/rep-assignments', () => {
  it('assigns a dealer found by code to a rep found by email', async () => {
    seed([{ id: DEALER_A, code: 'TLY-ab12', name: 'Sri Velan Agro', salesman_id: null }], USERS);
    const { status, body } = await call(uploadRepAssignments, req({
      body: { rows: [{ code: 'tly-AB12', sales_rep_email: 'RAVI@solarseeds.in' }] },
    }));
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ updated: 1, unchanged: 0, failed: 0, unmatched_count: 0, ambiguous_count: 0, unknown_rep_count: 0 });
    expect(updates()).toHaveLength(1);
    expect(updates()[0].patch).toMatchObject({ salesman_id: RAVI });
    expect(updates()[0].id).toBe(DEALER_A);
    expect(updates()[0].org).toBe(ORG);                       // never crosses a tenant
    expect(body.data.per_rep).toEqual({ RAVI: 1 });
  });

  it('matches a Tally ledger name whose spacing and punctuation differ, with the rep given by name', async () => {
    seed([{ id: DEALER_A, code: 'TLY-1', name: 'BD-UP-Jaunpur-Asha Seeds Company', salesman_id: null }], USERS);
    const { body } = await call(uploadRepAssignments, req({
      body: { rows: [{ name: 'BD - UP-Jaunpur-Asha  Seeds Company', rep_name: 'anil kumar pandey' }] },
    }));
    expect(body.data).toMatchObject({ updated: 1, unmatched_count: 0 });
    expect(updates()[0].patch).toMatchObject({ salesman_id: ANIL });
  });

  it('prefers an exact name over a punctuation-insensitive one', async () => {
    seed([
      { id: DEALER_A, code: 'A', name: 'Rasi Agro', salesman_id: null },
      { id: DEALER_B, code: 'B', name: 'R.A.S.I Agro', salesman_id: null },
    ], USERS);
    const { body } = await call(uploadRepAssignments, req({
      body: { rows: [{ name: 'Rasi Agro', rep_name: 'RAVI' }] },
    }));
    expect(body.data.updated).toBe(1);
    expect(updates()[0].id).toBe(DEALER_A);
  });

  it('reports a name two dealers share rather than putting one under the wrong rep', async () => {
    seed([
      { id: DEALER_A, code: 'A', name: 'Krishna Traders', salesman_id: null },
      { id: DEALER_B, code: 'B', name: 'KRISHNA TRADERS', salesman_id: null },
    ], USERS);
    const { body } = await call(uploadRepAssignments, req({
      body: { rows: [{ name: 'Krishna Traders', rep_name: 'RAVI' }] },
    }));
    expect(body.data).toMatchObject({ updated: 0, ambiguous_count: 1 });
    expect(body.data.ambiguous[0]).toMatchObject({ row: 1, name: 'Krishna Traders' });
    expect(updates()).toHaveLength(0);
  });

  it('reports a rep name two users share instead of picking one of them', async () => {
    seed([{ id: DEALER_A, code: 'A', name: 'Sri Velan Agro', salesman_id: null }], [
      { id: RAVI, name: 'Ravi', email: 'ravi1@solarseeds.in' },
      { id: ANIL, name: 'RAVI', email: 'ravi2@solarseeds.in' },
    ]);
    const { body } = await call(uploadRepAssignments, req({
      body: { rows: [{ code: 'A', rep_name: 'Ravi' }] },
    }));
    expect(body.data).toMatchObject({ updated: 0, unknown_rep_count: 1, unmatched_count: 0 });
    expect(body.data.unknown_reps[0].reason).toMatch(/more than one user/i);
    expect(updates()).toHaveLength(0);
  });

  it('calls an unknown rep an unknown rep, not an unmatched dealer', async () => {
    seed([{ id: DEALER_A, code: 'A', name: 'Sri Velan Agro', salesman_id: null }], USERS);
    const { body } = await call(uploadRepAssignments, req({
      body: { rows: [{ code: 'A', sales_rep_email: 'nobody@solarseeds.in' }] },
    }));
    expect(body.data).toMatchObject({ updated: 0, unknown_rep_count: 1, unmatched_count: 0 });
    expect(body.data.unknown_reps[0]).toMatchObject({ row: 1, rep: 'nobody@solarseeds.in' });
  });

  it('refuses a salesman_id that is not a user in this organisation', async () => {
    seed([{ id: DEALER_A, code: 'A', name: 'Sri Velan Agro', salesman_id: null }], USERS);
    const { body } = await call(uploadRepAssignments, req({
      body: { rows: [{ code: 'A', salesman_id: '99999999-9999-4999-8999-999999999999' }] },
    }));
    expect(body.data).toMatchObject({ updated: 0, unknown_rep_count: 1 });
    expect(updates()).toHaveLength(0);
  });

  it('reports a dealer the sheet names but Kinematic does not have', async () => {
    seed([{ id: DEALER_A, code: 'A', name: 'Sri Velan Agro', salesman_id: null }], USERS);
    const { body } = await call(uploadRepAssignments, req({
      body: { rows: [{ name: 'Nobody Traders', rep_name: 'RAVI' }] },
    }));
    expect(body.data).toMatchObject({ updated: 0, unmatched_count: 1 });
    expect(body.data.unmatched[0]).toMatchObject({ row: 1, name: 'Nobody Traders' });
  });

  it('counts a dealer already under that rep instead of rewriting it', async () => {
    seed([{ id: DEALER_A, code: 'A', name: 'Sri Velan Agro', salesman_id: RAVI }], USERS);
    const { body } = await call(uploadRepAssignments, req({
      body: { rows: [{ code: 'A', rep_name: 'RAVI' }] },
    }));
    expect(body.data).toMatchObject({ updated: 0, unchanged: 1 });
    expect(updates()).toHaveLength(0);
  });

  it('moves a dealer that currently belongs to another rep', async () => {
    seed([{ id: DEALER_A, code: 'A', name: 'Sri Velan Agro', salesman_id: ANIL }], USERS);
    const { body } = await call(uploadRepAssignments, req({
      body: { rows: [{ code: 'A', rep_name: 'RAVI' }] },
    }));
    expect(body.data.updated).toBe(1);
    expect(updates()[0].patch).toMatchObject({ salesman_id: RAVI });
  });

  it('reports two rows claiming one dealer for different reps, and keeps the first', async () => {
    seed([{ id: DEALER_A, code: 'A', name: 'Sri Velan Agro', salesman_id: null }], USERS);
    const { body } = await call(uploadRepAssignments, req({
      body: { rows: [{ code: 'A', rep_name: 'RAVI' }, { code: 'A', rep_name: 'ANIL KUMAR PANDEY' }] },
    }));
    expect(body.data).toMatchObject({ updated: 1, conflict_count: 1 });
    expect(body.data.conflicts[0]).toMatchObject({ row: 2 });
    expect(updates()).toHaveLength(1);
    expect(updates()[0].patch).toMatchObject({ salesman_id: RAVI });
  });

  it('does not count the same dealer twice when a row repeats the same rep', async () => {
    seed([{ id: DEALER_A, code: 'A', name: 'Sri Velan Agro', salesman_id: null }], USERS);
    const { body } = await call(uploadRepAssignments, req({
      body: { rows: [{ code: 'A', rep_name: 'RAVI' }, { code: 'A', sales_rep_email: 'ravi@solarseeds.in' }] },
    }));
    expect(body.data).toMatchObject({ updated: 1, conflict_count: 0 });
    expect(updates()).toHaveLength(1);
  });

  it('rejects a row with no dealer or no rep, and still applies the good rows', async () => {
    seed([{ id: DEALER_A, code: 'A', name: 'Sri Velan Agro', salesman_id: null }], USERS);
    const { body } = await call(uploadRepAssignments, req({
      body: { rows: [{ rep_name: 'RAVI' }, { code: 'A' }, { code: 'A', rep_name: 'RAVI' }] },
    }));
    expect(body.data.updated).toBe(1);
    expect(body.data.error_count).toBe(2);
    expect(body.data.errors.map((e: any) => e.row)).toEqual([1, 2]);
  });

  it('only ever reads the caller\u2019s own client\u2019s dealers', async () => {
    seed([{ id: DEALER_A, code: 'A', name: 'Sri Velan Agro', salesman_id: null }], USERS);
    await call(uploadRepAssignments, req({ body: { rows: [{ code: 'A', rep_name: 'RAVI' }] } }));
    expect(dealerReads()[0].eqs.client_id).toBe(CLIENT);
    expect(dealerReads()[0].eqs.org_id).toBe(ORG);
  });

  it('lets an org-level admin with no client retag the whole book', async () => {
    seed([{ id: DEALER_A, code: 'A', name: 'Sri Velan Agro', salesman_id: null }], USERS);
    await call(uploadRepAssignments, req({
      user: { id: 'admin-1', org_id: ORG, client_id: null, role: 'super_admin' },
      body: { rows: [{ code: 'A', rep_name: 'RAVI' }] },
    }));
    expect(dealerReads()[0].eqs.client_id).toBeUndefined();
  });

  it('surfaces a write that fails rather than counting it as applied', async () => {
    supa().setDefault('users', () => ({ data: USERS }));
    supa().setDefault('distributors', (chain: any) => {
      if (chain.ops.some((o: any) => o.method === 'update')) return { data: null, error: { message: 'permission denied' } };
      const range = chain.ops.find((o: any) => o.method === 'range');
      return { data: (range ? Number(range.args[0]) : 0) === 0 ? [{ id: DEALER_A, code: 'A', name: 'Sri Velan Agro', salesman_id: null }] : [] };
    });
    const { body } = await call(uploadRepAssignments, req({ body: { rows: [{ code: 'A', rep_name: 'RAVI' }] } }));
    expect(body.data).toMatchObject({ updated: 0, failed: 1 });
  });

  it('refuses an empty or oversized sheet', async () => {
    expect((await call(uploadRepAssignments, req({ body: { rows: [] } }))).status).toBe(400);
    const huge = Array.from({ length: 10_001 }, () => ({ code: 'A', rep_name: 'RAVI' }));
    expect((await call(uploadRepAssignments, req({ body: { rows: huge } }))).status).toBe(400);
  });

  it('tallies the sheet per rep so the admin can check it landed as they read it', async () => {
    seed([
      { id: DEALER_A, code: 'A', name: 'Sri Velan Agro', salesman_id: null },
      { id: DEALER_B, code: 'B', name: 'Asha Seeds Company', salesman_id: null },
    ], USERS);
    const { body } = await call(uploadRepAssignments, req({
      body: { rows: [{ code: 'A', rep_name: 'RAVI' }, { code: 'B', rep_name: 'ANIL KUMAR PANDEY' }] },
    }));
    expect(body.data.per_rep).toEqual({ RAVI: 1, 'ANIL KUMAR PANDEY': 1 });
  });
});
