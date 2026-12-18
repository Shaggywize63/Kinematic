jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock } = require('./helpers/supabaseMock');
  const m = createSupabaseMock();
  (global as any).__supa = m;
  return { supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});

jest.mock('../src/services/notify', () => ({ notify: jest.fn(async () => undefined) }));

/**
 * Invoices raised in Tally, pulled through to the dealer's Marketing Executive (item 8).
 *
 * The failure modes that matter are all about trust in the dealer's dues: a bill that
 * round-trips into a duplicate, a re-pull that notifies a rep twice, a party that quietly
 * matches a dealer in ANOTHER tenant, and a cancelled voucher that keeps on being owed.
 */
import {
  MAX_INVOICES_PER_POST, MAX_UNMATCHED_REPORTED, emptySummary, invoiceNotification, mergeSummary, normalizeVoucher,
  partyKey, resolveParties, upsertPulledInvoices,
} from '../src/services/distribution/integrations/tally.invoicePull';
import { docsFrom, foldStatement } from '../src/services/distribution/statement.service';

const supa = () => (global as any).__supa;
beforeEach(() => supa().reset());

const voucher = (o: Record<string, unknown> = {}) => ({
  master_id: '8801', tally_guid: 'v-1', voucher_no: 'S/1042', vch_type: 'Sales',
  date: '2026-11-14', party_name: 'Sharma Traders', reference: 'PO-9', narration: 'Seed order',
  amount: 11800, is_cancelled: false,
  items: [{ name: 'TMT Bar 12mm', qty: '10 Kgs', rate: '1000.00/Kgs', amount: 10000 }],
  ...o,
});

describe('normalizeVoucher', () => {
  it('keeps every field the rep needs and types the numbers', () => {
    expect(normalizeVoucher(voucher())).toEqual({
      tally_master_id: '8801', tally_guid: 'v-1', voucher_no: 'S/1042', voucher_type: 'Sales',
      party_name: 'Sharma Traders', voucher_date: '2026-11-14', amount: 11800, amount_signed: 11800,
      is_cancelled: false, reference: 'PO-9', narration: 'Seed order',
      items: [{ name: 'TMT Bar 12mm', qty: '10 Kgs', rate: '1000.00/Kgs', amount: 10000 }],
    });
  });

  it('keeps Tally\'s sign alongside the magnitude, so a reversal can be told apart', () => {
    const v = normalizeVoucher(voucher({ amount: -11800 }))!;
    expect(v.amount).toBe(11800);
    expect(v.amount_signed).toBe(-11800);
  });

  it('refuses a voucher with nothing to dedupe on, or with no party', () => {
    expect(normalizeVoucher(voucher({ master_id: '' }))).toBeNull();
    expect(normalizeVoucher(voucher({ master_id: undefined }))).toBeNull();
    expect(normalizeVoucher(voucher({ party_name: '   ' }))).toBeNull();
  });

  it('keeps a bill whose date is unreadable rather than dropping it', () => {
    // The rep still has to know the bill exists; the statement shows it as undated.
    expect(normalizeVoucher(voucher({ date: 'rubbish' }))!.voucher_date).toBeNull();
    expect(normalizeVoucher(voucher({ date: '14/11/2026' }))!.voucher_date).toBeNull();
  });

  it('reads an amount however Tally wrote it, and never negative', () => {
    expect(normalizeVoucher(voucher({ amount: '-11,800.00' }))!.amount).toBe(11800);
    expect(normalizeVoucher(voucher({ amount: '1180.50 Dr' }))!.amount).toBe(1180.5);
    expect(normalizeVoucher(voucher({ amount: undefined }))!.amount).toBe(0);
  });

  it('treats Tally\'s "Yes" as cancelled', () => {
    expect(normalizeVoucher(voucher({ is_cancelled: 'Yes' }))!.is_cancelled).toBe(true);
    expect(normalizeVoucher(voucher({ is_cancelled: 'No' }))!.is_cancelled).toBe(false);
    expect(normalizeVoucher(voucher({ is_cancelled: undefined }))!.is_cancelled).toBe(false);
  });

  it('drops a nameless stock line and caps a runaway item list', () => {
    expect(normalizeVoucher(voucher({ items: [{ name: '', amount: 5 }, { name: 'X', amount: 5 }] }))!.items)
      .toEqual([{ name: 'X', qty: '', rate: '', amount: 5 }]);
    const many = Array.from({ length: 400 }, (_, i) => ({ name: `i${i}`, amount: 1 }));
    expect(normalizeVoucher(voucher({ items: many }))!.items).toHaveLength(200);
    expect(normalizeVoucher(voucher({ items: 'not a list' }))!.items).toEqual([]);
  });
});

describe('partyKey', () => {
  it('ignores the case and spacing Tally exports differ by', () => {
    expect(partyKey('  Sharma   Traders ')).toBe(partyKey('SHARMA TRADERS'));
    expect(partyKey('Sharma Traders')).not.toBe(partyKey('Sharma Trading'));
  });
});

describe('resolveParties', () => {
  const INTEG = 'i1';
  /** The two `distributors` queries: the dealer-book page, then the rep batch (`.in('id', …)`). */
  const isRepBatch = (c: any) => c.ops.some((o: any) => o.method === 'in');

  it('prefers the link the master pull already made, and carries the dealer\'s rep', async () => {
    const s = supa();
    s.setDefault('distribution_tally_masters', { data: [{ name: 'SHARMA  TRADERS', matched_ref_id: 'd1' }], error: null });
    s.setDefault('distributors', (c: any) => (isRepBatch(c)
      ? { data: [{ id: 'd1', salesman_id: 'rep-1' }], error: null }
      : { data: [], error: null }));
    const m = await resolveParties(INTEG, 'org', 'cli', ['Sharma Traders']);
    expect(m.get(partyKey('Sharma Traders'))).toEqual({ distributor_id: 'd1', salesman_id: 'rep-1' });
  });

  it('falls back to the dealer book for a party the master pull never linked', async () => {
    const s = supa();
    s.setDefault('distribution_tally_masters', { data: [], error: null });
    s.setDefault('distributors', (c: any) => (isRepBatch(c)
      ? { data: [{ id: 'd9', salesman_id: null }], error: null }
      : { data: [{ id: 'd9', name: 'Verma Agro' }], error: null }));
    const m = await resolveParties(INTEG, 'org', 'cli', ['verma agro']);
    expect(m.get('verma agro')).toEqual({ distributor_id: 'd9', salesman_id: null });
    // The dealer-book fallback is scoped to the tenant, never the whole org.
    const book = supa().chainsFor('distributors').find((c: any) => !isRepBatch(c));
    expect(book.eqs.org_id).toBe('org');
    expect(book.eqs.client_id).toBe('cli');
  });

  it('is not a match when the id belongs to another tenant', async () => {
    const s = supa();
    // The master row points at a dealer the org-scoped lookup does not return.
    s.setDefault('distribution_tally_masters', { data: [{ name: 'Foreign Co', matched_ref_id: 'other-tenant' }], error: null });
    s.setDefault('distributors', { data: [], error: null });
    const m = await resolveParties(INTEG, 'org', 'cli', ['Foreign Co']);
    expect(m.size).toBe(0);
  });

  it('asks nothing of the database for an empty batch', async () => {
    expect((await resolveParties(INTEG, 'org', null, [])).size).toBe(0);
    expect(supa().chains.length).toBe(0);
  });
});

describe('upsertPulledInvoices', () => {
  const integ = { id: 'i1', org_id: 'org', client_id: 'cli' };
  const matched = (reps: Record<string, string | null> = { d1: 'rep-1' }) => {
    const s = supa();
    s.setDefault('distribution_tally_masters', { data: [{ name: 'Sharma Traders', matched_ref_id: 'd1' }], error: null });
    s.setDefault('distributors', { data: Object.entries(reps).map(([id, salesman_id]) => ({ id, salesman_id })), error: null });
    return s;
  };

  it('stores the batch and reports the bill as new the first time only', async () => {
    const s = matched();
    s.setDefault('tally_invoices', { data: [], error: null });              // nothing stored yet
    const first = await upsertPulledInvoices(integ, [normalizeVoucher(voucher())!]);
    expect(first.summary).toMatchObject({ received: 1, stored: 1, matched: 1, unmatched: 0, created: 1 });
    expect(first.created[0]).toMatchObject({ distributor_id: 'd1', salesman_id: 'rep-1' });

    const row = supa().chainsFor('tally_invoices')
      .flatMap((c: any) => c.ops.filter((o: any) => o.method === 'upsert'))[0].args[0][0];
    expect(row).toMatchObject({
      org_id: 'org', client_id: 'cli', integration_id: 'i1', distributor_id: 'd1',
      salesman_id: 'rep-1', tally_master_id: '8801', amount: 11800, is_cancelled: false,
    });

    // Re-pulling the same window must not tell the rep a second time.
    s.reset();
    const s2 = matched();
    s2.setDefault('tally_invoices', (c: any) => (c.ops.some((o: any) => o.method === 'upsert')
      ? { data: null, error: null } : { data: [{ tally_master_id: '8801' }], error: null }));
    const again = await upsertPulledInvoices(integ, [normalizeVoucher(voucher())!]);
    expect(again.summary).toMatchObject({ stored: 1, matched: 1, created: 0 });
    expect(again.created).toEqual([]);
  });

  it('keeps a bill whose party matched no dealer, and names the party', async () => {
    const s = supa();
    s.setDefault('distribution_tally_masters', { data: [], error: null });
    s.setDefault('distributors', { data: [], error: null });
    s.setDefault('tally_invoices', { data: [], error: null });
    const out = await upsertPulledInvoices(integ, [normalizeVoucher(voucher({ party_name: 'Ghost Agencies' }))!]);
    expect(out.summary).toMatchObject({ stored: 1, matched: 0, unmatched: 1, created: 0 });
    expect(out.summary.unmatched_parties).toEqual(['Ghost Agencies']);
    const row = supa().chainsFor('tally_invoices')
      .flatMap((c: any) => c.ops.filter((o: any) => o.method === 'upsert'))[0].args[0][0];
    expect([row.distributor_id, row.salesman_id]).toEqual([null, null]);
  });

  it('never announces a cancelled voucher as a new bill', async () => {
    const s = matched();
    s.setDefault('tally_invoices', { data: [], error: null });
    const out = await upsertPulledInvoices(integ, [normalizeVoucher(voucher({ is_cancelled: 'Yes' }))!]);
    expect(out.summary).toMatchObject({ stored: 1, matched: 1, created: 0 });
    expect(out.created).toEqual([]);
  });

  it('matches a bill to a dealer with no rep without losing it', async () => {
    const s = matched({ d1: null });
    s.setDefault('tally_invoices', { data: [], error: null });
    const out = await upsertPulledInvoices(integ, [normalizeVoucher(voucher())!]);
    expect(out.summary.matched).toBe(1);
    expect(out.created[0].salesman_id).toBeNull();   // nobody to tell; the bill is still stored
  });

  it('surfaces a storage failure instead of reporting a clean pull', async () => {
    const s = matched();
    s.setDefault('tally_invoices', (c: any) => (c.ops.some((o: any) => o.method === 'upsert')
      ? { data: null, error: { message: 'relation "tally_invoices" does not exist' } }
      : { data: [], error: null }));
    await expect(upsertPulledInvoices(integ, [normalizeVoucher(voucher())!]))
      .rejects.toThrow(/tally_invoices.*does not exist/);
  });

  it('touches nothing for an empty batch', async () => {
    const out = await upsertPulledInvoices(integ, []);
    expect(out.summary).toEqual(emptySummary());
    expect(supa().chains.length).toBe(0);
  });
});

describe('mergeSummary', () => {
  it('adds the counts and keeps the unmatched names distinct', () => {
    const a = { ...emptySummary(), received: 2, stored: 2, matched: 1, unmatched: 1, created: 1, unmatched_parties: ['A'] };
    const b = { ...emptySummary(), received: 3, stored: 3, matched: 2, unmatched: 1, created: 2, unmatched_parties: ['A', 'B'] };
    expect(mergeSummary(a, b)).toEqual({
      received: 5, stored: 5, matched: 3, unmatched: 2, created: 3, unmatched_parties: ['A', 'B'],
    });
  });

  it('caps the reported party names so the summary stays small', () => {
    const many = (n: number, p: string) => ({ ...emptySummary(), unmatched_parties: Array.from({ length: n }, (_, i) => `${p}${i}`) });
    expect(mergeSummary(many(40, 'a'), many(40, 'b')).unmatched_parties).toHaveLength(MAX_UNMATCHED_REPORTED);
  });
});

describe('invoiceNotification', () => {
  it('names the dealer and the amount, so the rep can act on the alert alone', () => {
    const n = invoiceNotification({ voucher_no: 'S/1042', party_name: 'Sharma Traders', amount: 11800 });
    expect(n.title).toBe('New invoice for Sharma Traders');
    expect(n.body).toBe('Invoice S/1042 of ₹11,800 was raised for Sharma Traders.');
  });

  it('still reads when Tally gave the voucher no number', () => {
    expect(invoiceNotification({ voucher_no: null, party_name: 'Verma Agro', amount: 2360 }).body)
      .toBe('An invoice of ₹2,360 was raised for Verma Agro.');
  });
});

describe('the dealer statement counts a Tally bill', () => {
  it('shows it as an invoice and raises what the dealer owes', () => {
    const docs = docsFrom({
      opening: { amount: 10000, as_on: '2026-04-01' },
      tallyInvoices: [{ voucher_no: 'S/1042', voucher_date: '2026-11-14', amount: 11800, is_cancelled: false }],
      payments: [{ payment_no: 'PAY-1', received_at: '2026-11-20', amount: 5000, mode: 'rtgs', status: 'cleared' }],
    });
    const { lines, totals } = foldStatement(docs, null, '2026-11-30');
    expect(lines.map((l) => [l.type, l.ref, l.particulars])).toEqual([
      ['opening', 'Opening', 'Opening balance carried forward'],
      ['invoice', 'S/1042', 'Sales invoice (Tally)'],
      ['payment', 'PAY-1', 'Receipt (RTGS)'],
    ]);
    expect(totals.closing_balance).toBe(16800);
  });

  it('drops a voucher cancelled in Tally, the way a cancelled Kinematic invoice drops', () => {
    const docs = docsFrom({
      tallyInvoices: [
        { voucher_no: 'S/1042', voucher_date: '2026-11-14', amount: 11800, is_cancelled: false },
        { voucher_no: 'S/1043', voucher_date: '2026-11-15', amount: 9999, is_cancelled: true },
        { voucher_no: 'S/1044', voucher_date: '2026-11-16', amount: 8888, is_cancelled: 'Yes' },
      ],
    });
    expect(docs.map((d) => d.ref)).toEqual(['S/1042']);
  });
});

// ── The two endpoints ───────────────────────────────────────────────────────

import { agentInvoices, getHealth, listPulledInvoices, requestInvoicePull } from '../src/controllers/distribution/tally-onboarding.controller';
import { notify } from '../src/services/notify';

const notified = () => (notify as jest.Mock).mock.calls.map((c) => c[0]);
beforeEach(() => (notify as jest.Mock).mockClear());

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

const INTEG_ID = '645cdb48-81dc-42a6-b17a-9be25640e995';
const ORG = '4e2b3517-c1ca-44d8-ac17-ebec68e1af1d';
const CLIENT = '927a1855-4874-4db7-870c-f7226c9e91d6';
const selectArg = (c: any) => String(c.ops.find((o: any) => o.method === 'select')?.args?.[0] ?? '');
const updates = (table: string) => supa().chainsFor(table)
  .flatMap((c: any) => c.ops.filter((o: any) => o.method === 'update').map((o: any) => ({ arg: o.args[0], eqs: c.eqs })));

describe('POST /tally-agent/jobs/:id/invoices', () => {
  /** The agent's own row, the rep lookup and an empty invoice table, unless a test says otherwise. */
  const wired = (opts: { lastPull?: unknown; rep?: string | null } = {}) => {
    const s = supa();
    s.setDefault('distribution_integrations', (c: any) => (selectArg(c).includes('agent_secret')
      ? { data: { id: INTEG_ID, org_id: ORG, client_id: CLIENT, provider: 'tally', status: 'active', agent_secret: 'k', config: {}, pending_commands: [] }, error: null }
      : { data: { last_invoice_pull: opts.lastPull ?? null }, error: null }));
    s.setDefault('distribution_tally_masters', { data: [{ name: 'Sharma Traders', matched_ref_id: 'd1' }], error: null });
    s.setDefault('distributors', { data: [{ id: 'd1', salesman_id: opts.rep === undefined ? 'rep-1' : opts.rep }], error: null });
    s.setDefault('tally_invoices', { data: [], error: null });
    return s;
  };
  const post = (body: unknown, key = 'k') =>
    call(agentInvoices, { params: { id: INTEG_ID }, query: { key }, body });

  it('stores the batch, tells the dealer\'s rep once, and closes the pull', async () => {
    wired();
    const r = await post({ company: 'SOLAR SEEDS - (2024 To 2027)', from: '2026-11-01', to: '2026-11-30', items: [voucher()], final: true });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, received: 1, stored: 1, matched: 1, created: 1 });

    expect(notified()).toEqual([expect.objectContaining({
      orgId: ORG, userId: 'rep-1', kind: 'tally_invoice',
      title: 'New invoice for Sharma Traders',
      data: { distributor_id: 'd1', voucher_no: 'S/1042', amount: 11800 },
    })]);

    const pull = updates('distribution_integrations').at(-1)!;
    expect(pull.eqs.id).toBe(INTEG_ID);
    expect(pull.arg.last_invoice_pull).toMatchObject({
      received: 1, stored: 1, matched: 1, created: 1,
      batch_token: '2026-11-01..2026-11-30', from: '2026-11-01', to: '2026-11-30',
      company: 'SOLAR SEEDS - (2024 To 2027)',
    });
  });

  it('adds a later batch of the same pull to the running total', async () => {
    wired({ lastPull: { ...emptySummary(), received: 4, stored: 4, matched: 3, unmatched: 1, created: 3, batch_token: '2026-11-01..2026-11-30' } });
    const r = await post({ from: '2026-11-01', to: '2026-11-30', items: [voucher({ master_id: '8802' })], final: true });
    expect(r.body).toMatchObject({ received: 5, stored: 5, matched: 4, unmatched: 1, created: 4 });
  });

  it('starts from zero when the stored summary is a different pull', async () => {
    wired({ lastPull: { ...emptySummary(), received: 99, stored: 99, matched: 99, created: 99, batch_token: '2026-01-01..2026-01-31' } });
    const r = await post({ from: '2026-11-01', to: '2026-11-30', items: [voucher()], final: true });
    expect(r.body).toMatchObject({ received: 1, stored: 1, created: 1 });
  });

  it('answers a mid-pull batch with that batch only, and still banks it', async () => {
    wired({ lastPull: { ...emptySummary(), received: 2, stored: 2, matched: 2, created: 2, batch_token: '2026-11-01..2026-11-30' } });
    const r = await post({ from: '2026-11-01', to: '2026-11-30', items: [voucher()] });
    expect(r.body).toMatchObject({ received: 1, stored: 1, created: 1 });
    expect(updates('distribution_integrations').at(-1)!.arg.last_invoice_pull).toMatchObject({ received: 3, created: 3 });
  });

  it('counts a voucher it had to drop, so a lossy pull is visible', async () => {
    wired();
    const r = await post({ from: '2026-11-01', to: '2026-11-30', items: [voucher(), voucher({ master_id: '' }), { nonsense: true }], final: true });
    expect(r.body).toMatchObject({ received: 3, stored: 1, matched: 1 });
  });

  it('says nothing to a rep when the dealer has none, and still stores the bill', async () => {
    wired({ rep: null });
    const r = await post({ from: '2026-11-01', to: '2026-11-30', items: [voucher()], final: true });
    expect(r.body).toMatchObject({ stored: 1, matched: 1, created: 1 });
    expect(notified()).toEqual([]);
  });

  it('reports a missing table on the connection instead of swallowing it', async () => {
    const s = wired();
    s.setDefault('tally_invoices', (c: any) => (c.ops.some((o: any) => o.method === 'upsert')
      ? { data: null, error: { message: 'relation "tally_invoices" does not exist' } }
      : { data: [], error: null }));
    const r = await post({ from: '2026-11-01', to: '2026-11-30', items: [voucher()], final: true });
    expect(r.status).toBe(500);
    expect(r.body.error).toMatch(/does not exist/);
    expect(updates('distribution_integrations').at(-1)!.arg.agent_last_error).toMatch(/does not exist/);
    expect(notified()).toEqual([]);
  });

  it('refuses a wrong agent key and a batch over the post cap', async () => {
    wired();
    expect((await post({ items: [voucher()] }, 'wrong')).status).toBe(403);
    supa().reset(); wired();
    const many = Array.from({ length: MAX_INVOICES_PER_POST + 10 }, (_, i) => voucher({ master_id: `m${i}` }));
    expect((await post({ from: '2026-11-01', to: '2026-11-30', items: many, final: true })).body.stored)
      .toBe(MAX_INVOICES_PER_POST);
  });
});

describe('POST /distribution/integrations/:id/pull-invoices', () => {
  const user = { id: 'u1', org_id: ORG, role: 'admin', client_id: CLIENT };
  const integ = (o: Record<string, unknown> = {}) => ({
    id: INTEG_ID, org_id: ORG, provider: 'tally', agent_version: '0.5.4', config: {}, pending_commands: [], ...o,
  });
  const trigger = (body: unknown, row = integ()) => {
    supa().setDefault('distribution_integrations', (c: any) => (c.ops.some((o: any) => o.method === 'update')
      ? { data: null, error: null } : { data: row, error: null }));
    return call(requestInvoicePull, { user, params: { id: INTEG_ID }, body, headers: {}, ip: '1.1.1.1' });
  };
  const queued = () => updates('distribution_integrations')
    .flatMap((u: any) => u.arg.pending_commands ?? []);

  it('queues the window the admin asked for', async () => {
    const r = await trigger({ from: '2026-11-01', to: '2026-11-30' });
    expect(r.body.data).toMatchObject({ queued: true, from: '2026-11-01', to: '2026-11-30' });
    expect(queued()).toEqual([expect.objectContaining({
      type: 'pull_invoices', from: '2026-11-01', to: '2026-11-30', label: '2026-11-01..2026-11-30',
    })]);
    // No voucher type configured -> the connector's own "looks like a sales bill" default.
    expect(queued()[0].voucher_type_pattern).toBeUndefined();
  });

  it('defaults to the last 30 days', async () => {
    const r = await trigger({});
    const span = (Date.parse(`${r.body.data.to}T00:00:00Z`) - Date.parse(`${r.body.data.from}T00:00:00Z`)) / 86_400_000;
    expect(span).toBe(30);
    expect(r.body.data.to).toBe(new Date().toISOString().slice(0, 10));
  });

  it('asks only for the company\'s own sales voucher type when one is configured', async () => {
    await trigger({ from: '2026-11-01', to: '2026-11-30' }, integ({ config: { sales_voucher_type: 'GST Sales (Local)' } }));
    expect(queued()[0].voucher_type_pattern).toBe('^GST Sales \\(Local\\)$');
  });

  it('tells the admin to update a connector that cannot do this yet', async () => {
    const r = await trigger({}, integ({ agent_version: '0.5.1' }));
    expect(r.status).toBe(400);
    expect(r.body.error ?? r.body.message).toMatch(/0\.5\.1.*needs 0\.5\.4 or later/);
    expect(queued()).toEqual([]);
  });

  it('refuses a window Tally would time out on, and a backwards one', async () => {
    expect((await trigger({ from: '2024-01-01', to: '2026-11-30' })).status).toBe(400);
    expect((await trigger({ from: '2026-11-30', to: '2026-11-01' })).status).toBe(400);
    expect((await trigger({ from: '30-11-2026', to: '2026-11-30' })).status).toBe(400);
    expect(queued()).toEqual([]);
  });

  it('404s an integration this org cannot see', async () => {
    supa().setDefault('distribution_integrations', { data: null, error: null });
    expect((await call(requestInvoicePull, { user, params: { id: INTEG_ID }, body: {}, headers: {} })).status).toBe(404);
  });
});

describe('GET /distribution/integrations/:id/invoices', () => {
  const user = { id: 'u1', org_id: ORG, role: 'admin', client_id: CLIENT };
  const rows = [{ id: 'a', party_name: 'Sharma Traders', distributor_id: 'd1', voucher_no: 'S/1042', amount: 11800 }];
  const get = (query: Record<string, string> = {}) => {
    supa().setDefault('distribution_integrations', { data: { id: INTEG_ID, org_id: ORG, provider: 'tally', agent_version: '0.5.4', config: {} }, error: null });
    return call(listPulledInvoices,
      { user, params: { id: INTEG_ID }, query });
  };

  it('lists this connection\'s bills, newest first', async () => {
    supa().setDefault('tally_invoices', { data: rows, error: null });
    const r = await get();
    expect(r.body.data).toEqual(rows);
    const c = supa().chainsFor('tally_invoices')[0];
    expect(c.eqs.integration_id).toBe(INTEG_ID);
    expect(c.ops.filter((o: any) => o.method === 'order').map((o: any) => o.args[0])).toEqual(['voucher_date', 'pulled_at']);
    expect(c.ops.some((o: any) => o.method === 'is')).toBe(false);
  });

  it('narrows to the parties that matched no dealer', async () => {
    supa().setDefault('tally_invoices', { data: [], error: null });
    await get({ unmatched: '1' });
    expect(supa().chainsFor('tally_invoices')[0].ops.find((o: any) => o.method === 'is').args).toEqual(['distributor_id', null]);
  });

  it('says the table is missing rather than 500ing a tenant that has not migrated', async () => {
    supa().setDefault('tally_invoices', { data: null, error: { message: 'relation "tally_invoices" does not exist' } });
    const r = await get();
    expect(r.status).toBe(400);
    expect(r.body.error ?? r.body.message).toMatch(/does not exist/);
  });
});

describe('the health check carries the last pull', () => {
  it('reports the summary and whether this connector can pull invoices at all', async () => {
    const s = supa();
    const pull = { ...emptySummary(), received: 12, stored: 12, matched: 11, unmatched: 1, created: 11, unmatched_parties: ['Ghost Agencies'], from: '2026-11-01', to: '2026-11-30' };
    s.setDefault('distribution_integrations', { data: { id: INTEG_ID, org_id: ORG, provider: 'tally', config: {}, agent_version: '0.5.4', tally_profile: null, pending_commands: [], last_invoice_pull: pull }, error: null });
    s.setDefault('distribution_tally_masters', { data: [], error: null, count: 0 });
    const r = await call(getHealth,
      { user: { id: 'u1', org_id: ORG, role: 'admin' }, params: { id: INTEG_ID }, query: {} });
    expect(r.body.data.last_invoice_pull).toEqual(pull);
    expect(r.body.data.invoice_pull_supported).toBe(true);
  });

  it('says an older connector cannot, so the dashboard offers the update instead of the button', async () => {
    const s = supa();
    s.setDefault('distribution_integrations', { data: { id: INTEG_ID, org_id: ORG, provider: 'tally', config: {}, agent_version: '0.5.1', tally_profile: null, pending_commands: [], last_invoice_pull: null }, error: null });
    s.setDefault('distribution_tally_masters', { data: [], error: null, count: 0 });
    const r = await call(getHealth,
      { user: { id: 'u1', org_id: ORG, role: 'admin' }, params: { id: INTEG_ID }, query: {} });
    expect(r.body.data.invoice_pull_supported).toBe(false);
    expect(r.body.data.last_invoice_pull).toBeNull();
  });
});
