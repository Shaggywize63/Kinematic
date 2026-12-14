/**
 * Dealer opening balances carried over from Tally (Solar Seeds).
 *
 * A dealer who has been trading in Tally for years already owes money on the day
 * Kinematic goes live. Without that figure every dealer reads as owing nothing and
 * collections are meaningless. The carried-forward balance is therefore stored on
 * the dealer (migrations/distributor_opening_balance.sql) and treated by the ageing
 * engine as the dealer's OLDEST open item.
 *
 * Covered here:
 *   - tallyOpeningBalance() prefers Tally's closing balance over its opening one
 *   - a debit balance ages from `opening_balance_as_on`, settles first, and does
 *     NOT inflate invoiced_value (which stays Kinematic-billed only)
 *   - a credit balance (an advance the dealer already holds) reduces what is due
 *   - a dealer with a balance but no Kinematic invoices still appears in the ageing
 *   - a database WITHOUT the migration behaves exactly as before (no 500s)
 *   - PATCH /distributors/:id marks a hand-typed figure 'manual'
 *   - POST /integrations/:id/apply-balances carries Tally's figures onto linked
 *     dealers, leaves a 'manual' figure alone, and says so when the migration is missing
 */
jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock } = require('./helpers/supabaseMock');
  const m = createSupabaseMock();
  (global as any).__supa = m;
  return { supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});
jest.mock('../src/utils/audit', () => ({ audit: jest.fn(async () => undefined) }));

import { billingSummary, ageingPortfolio, update, uploadOpeningBalances } from '../src/controllers/distribution/distributors.controller';
import { applyMasterBalances } from '../src/controllers/distribution/tally-onboarding.controller';
import { tallyOpeningBalance } from '../src/services/distribution/integrations/tally.onboarding';
const { parseSignedAmount } = require('../tally-agent/lib/tally.js');

const supa = () => (global as any).__supa;

const ORG = '11111111-1111-4111-8111-111111111111';
const DEALER = '33333333-3333-4333-8333-333333333333';
const INTEG = '44444444-4444-4444-8444-444444444444';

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
  user: { id: 'admin-1', org_id: ORG, client_id: 'client-1', role: 'admin' },
  body: {}, headers: {}, query: {}, params: {}, ip: '127.0.0.1', ...over,
});

/** Which of the two `distributors` reads a chain is: the opening-balance scan, or the row/list read. */
const selectOf = (chain: any) => String(chain.ops.find((o: any) => o.method === 'select')?.args[0] ?? '');
const isObScan = (chain: any) => selectOf(chain).includes('opening_balance_as_on') && !selectOf(chain).includes('credit_limit');

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

/** Wire the four tables billingSummary reads. */
function seedSummary(opts: { invoices?: any[]; payments?: any[]; opening?: any; obError?: boolean } = {}) {
  supa().setDefault('orders', { data: [] });
  supa().setDefault('invoices', { data: opts.invoices ?? [] });
  supa().setDefault('payments', { data: opts.payments ?? [] });
  supa().setDefault('distributors', (chain: any) => {
    if (isObScan(chain)) {
      if (opts.obError) return { data: null, error: { message: 'column distributors.opening_balance does not exist', code: '42703' } };
      return { data: opts.opening ? [{ id: DEALER, ...opts.opening }] : [] };
    }
    if (opts.obError) return { data: null, error: { message: 'column distributors.opening_balance does not exist', code: '42703' } };
    return { data: { credit_limit: 0, ...(opts.opening ?? {}) } };
  });
}

beforeEach(() => supa().reset());

describe('tallyOpeningBalance', () => {
  it('prefers the closing balance, which is what the dealer owes today', () => {
    expect(tallyOpeningBalance({ opening_balance: 1000, closing_balance: 2500.456 })).toBe(2500.46);
  });
  it('falls back to the opening balance when Tally reported no closing one', () => {
    expect(tallyOpeningBalance({ opening_balance: -4000 })).toBe(-4000);
  });
  it('is null — not zero — when the connector sent neither, so nothing is overwritten', () => {
    expect(tallyOpeningBalance({ parent: 'Sundry Debtors' })).toBeNull();
    expect(tallyOpeningBalance(null)).toBeNull();
    expect(tallyOpeningBalance({ closing_balance: 'lots' as any })).toBeNull();
  });
  it('keeps a real zero, so a settled dealer is carried over as settled', () => {
    expect(tallyOpeningBalance({ closing_balance: 0 })).toBe(0);
  });
});

describe('connector parseSignedAmount', () => {
  it('reads a credit balance as negative — the dealer holds an advance', () => {
    expect(parseSignedAmount('12500.50 Cr')).toBe(-12500.5);
  });
  it('reads a debit balance as positive — the dealer owes us', () => {
    expect(parseSignedAmount('98000 Dr')).toBe(98000);
    expect(parseSignedAmount('98000')).toBe(98000);
  });
  it('answers 0 for blank or unparseable text rather than NaN', () => {
    expect(parseSignedAmount('')).toBe(0);
    expect(parseSignedAmount(null)).toBe(0);
    expect(parseSignedAmount('  Cr')).toBe(0);
  });
});

describe('GET /distribution/distributors/:id/billing — carried-forward balance', () => {
  it('ages a debit balance from the date it was true as at, without inflating invoiced_value', async () => {
    seedSummary({
      invoices: [{ distributor_id: DEALER, issued_at: daysAgo(10), grand_total: 40_000 }],
      opening: { opening_balance: 150_000, opening_balance_as_on: daysAgo(200), opening_balance_source: 'tally', credit_limit: 500_000 },
    });
    const { status, body } = await call(billingSummary, req({ params: { id: DEALER } }));
    expect(status).toBe(200);
    expect(body.data.outstanding).toBe(190_000);
    expect(body.data.invoiced_value).toBe(40_000);            // Kinematic-billed only
    expect(body.data.opening_balance).toBe(150_000);
    expect(body.data.opening_balance_source).toBe('tally');
    expect(body.data.ageing['90_plus']).toBe(150_000);        // the carried-over item is the oldest
    expect(body.data.ageing['0_30']).toBe(40_000);
    expect(body.data.oldest_due_days).toBeGreaterThanOrEqual(199);
  });

  it('settles the carried-over balance first out of what the dealer has paid', async () => {
    seedSummary({
      invoices: [{ distributor_id: DEALER, issued_at: daysAgo(5), grand_total: 30_000 }],
      payments: [{ distributor_id: DEALER, amount: 60_000, status: 'cleared', bounced_at: null }],
      opening: { opening_balance: 50_000, opening_balance_as_on: daysAgo(120), credit_limit: 0 },
    });
    const { body } = await call(billingSummary, req({ params: { id: DEALER } }));
    expect(body.data.outstanding).toBe(20_000);               // 50k + 30k billed, 60k paid
    expect(body.data.ageing['61_90']).toBe(0);
    expect(body.data.ageing['90_plus']).toBe(0);              // the old item cleared first
    expect(body.data.ageing['0_30']).toBe(20_000);            // what is left is the recent invoice
  });

  it('treats a credit balance as an advance the dealer already holds', async () => {
    seedSummary({
      invoices: [{ distributor_id: DEALER, issued_at: daysAgo(3), grand_total: 30_000 }],
      opening: { opening_balance: -20_000, opening_balance_as_on: daysAgo(90), credit_limit: 0 },
    });
    const { body } = await call(billingSummary, req({ params: { id: DEALER } }));
    expect(body.data.outstanding).toBe(10_000);
    expect(body.data.opening_balance).toBe(-20_000);
  });

  it('behaves exactly as before on a database without the migration', async () => {
    seedSummary({
      invoices: [{ distributor_id: DEALER, issued_at: daysAgo(3), grand_total: 30_000 }],
      obError: true,
    });
    const { status, body } = await call(billingSummary, req({ params: { id: DEALER } }));
    expect(status).toBe(200);
    expect(body.data.outstanding).toBe(30_000);
    expect(body.data.opening_balance).toBe(0);
    expect(body.data.opening_balance_as_on).toBeNull();
  });
});

describe('GET /distribution/distributors/ageing — portfolio', () => {
  it('lists a dealer whose only due is the balance carried over from Tally', async () => {
    supa().setDefault('invoices', { data: [] });
    supa().setDefault('payments', { data: [] });
    supa().setDefault('distributors', (chain: any) => isObScan(chain)
      ? { data: [{ id: DEALER, opening_balance: 75_000, opening_balance_as_on: daysAgo(400) }] }
      : { data: [{ id: DEALER, name: 'Solar Agro', code: 'TLY-ab12cd34', credit_limit: 50_000, payment_terms_days: 30, region: null, opening_balance: 75_000 }] });
    const { status, body } = await call(ageingPortfolio, req());
    expect(status).toBe(200);
    const row = body.data.rows.find((r: any) => r.distributor_id === DEALER);
    expect(row).toBeTruthy();
    expect(row.outstanding).toBe(75_000);
    expect(row.opening_balance).toBe(75_000);
    expect(row.invoiced_value).toBe(0);
    expect(row.ageing['90_plus']).toBe(75_000);
  });
});

describe('PATCH /distribution/distributors/:id', () => {
  const patched = () => {
    const c = supa().chainsFor('distributors').find((ch: any) => ch.ops.some((o: any) => o.method === 'update'));
    return c ? (c.ops.find((o: any) => o.method === 'update').args[0] as Record<string, unknown>) : null;
  };

  it("marks a hand-typed balance 'manual' so a later Tally carry-over leaves it alone", async () => {
    supa().setDefault('distributors', { data: { id: DEALER, org_id: ORG, name: 'Solar Agro' } });
    const { status } = await call(update, req({ params: { id: DEALER }, body: { opening_balance: 12_345.5, opening_balance_as_on: '2026-04-01' } }));
    expect(status).toBe(200);
    expect(patched()).toMatchObject({
      opening_balance: 12_345.5, opening_balance_as_on: '2026-04-01', opening_balance_source: 'manual',
    });
    expect(patched()!.opening_balance_at).toEqual(expect.any(String));
  });

  it('leaves the source alone when the edit does not touch the balance', async () => {
    supa().setDefault('distributors', { data: { id: DEALER, org_id: ORG, name: 'Solar Agro' } });
    await call(update, req({ params: { id: DEALER }, body: { credit_limit: 90_000 } }));
    expect(patched()).not.toHaveProperty('opening_balance_source');
    expect(patched()).not.toHaveProperty('opening_balance_at');
  });
});

describe('POST /distribution/integrations/:id/apply-balances', () => {
  const masters = (rows: any[]) => supa().setDefault('distribution_tally_masters', (chain: any) => {
    const range = chain.ops.find((o: any) => o.method === 'range');
    const from = range ? Number(range.args[0]) : 0;
    return { data: from === 0 ? rows : [] };
  });

  function seedApply(opts: { rows: any[]; updateError?: { message: string } }) {
    supa().setDefault('distribution_integrations', { data: { id: INTEG, org_id: ORG, provider: 'tally', config: {} } });
    masters(opts.rows);
    supa().setDefault('distributors', opts.updateError ? { data: null, error: opts.updateError } : { data: [{ id: DEALER }] });
  }

  it('carries each linked dealer’s Tally balance over and dates it', async () => {
    seedApply({ rows: [{ name: 'SOLAR AGRO', matched_ref_id: DEALER, data: { closing_balance: 88_000 } }] });
    const { status, body } = await call(applyMasterBalances, req({ params: { id: INTEG }, body: { as_on: '2026-12-14' } }));
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ applied: 1, skipped_no_balance: 0, failed: 0, as_on: '2026-12-14' });
    const upd = supa().chainsFor('distributors').find((ch: any) => ch.ops.some((o: any) => o.method === 'update'));
    expect(upd.ops.find((o: any) => o.method === 'update').args[0]).toMatchObject({
      opening_balance: 88_000, opening_balance_as_on: '2026-12-14', opening_balance_source: 'tally',
    });
    expect(upd.eqs.org_id).toBe(ORG);                      // never crosses a tenant
    expect(upd.ors.join()).toContain('opening_balance_source.is.null');   // a manual figure is protected
  });

  it('skips a ledger the connector sent no balance for rather than zeroing the dealer', async () => {
    seedApply({ rows: [{ name: 'OLD LEDGER', matched_ref_id: DEALER, data: { parent: 'Sundry Debtors' } }] });
    const { body } = await call(applyMasterBalances, req({ params: { id: INTEG } }));
    expect(body.data).toMatchObject({ applied: 0, skipped_no_balance: 1 });
    expect(supa().chainsFor('distributors').some((ch: any) => ch.ops.some((o: any) => o.method === 'update'))).toBe(false);
  });

  it('overwrites a manual figure only when explicitly asked to', async () => {
    seedApply({ rows: [{ name: 'SOLAR AGRO', matched_ref_id: DEALER, data: { closing_balance: 10 } }] });
    await call(applyMasterBalances, req({ params: { id: INTEG }, body: { overwrite_manual: true } }));
    const upd = supa().chainsFor('distributors').find((ch: any) => ch.ops.some((o: any) => o.method === 'update'));
    expect(upd.ors).toHaveLength(0);
  });

  it('says plainly when the migration has not been applied', async () => {
    seedApply({
      rows: [{ name: 'SOLAR AGRO', matched_ref_id: DEALER, data: { closing_balance: 10 } }],
      updateError: { message: 'column "opening_balance" of relation "distributors" does not exist' },
    });
    const { status, body } = await call(applyMasterBalances, req({ params: { id: INTEG } }));
    expect(status).toBe(400);
    expect(String(body.error ?? body.message)).toMatch(/distributor_opening_balance\.sql/);
  });
});

describe('POST /distribution/distributors/opening-balances — sheet upload', () => {
  const DEALER_B = '55555555-5555-4555-8555-555555555555';

  /** The org's dealer book, paged exactly as the handler reads it. */
  const book = (rows: any[]) => supa().setDefault('distributors', (chain: any) => {
    if (chain.ops.some((o: any) => o.method === 'update')) return { data: [] };
    const range = chain.ops.find((o: any) => o.method === 'range');
    return { data: (range ? Number(range.args[0]) : 0) === 0 ? rows : [] };
  });
  const updates = () => supa().chainsFor('distributors')
    .filter((ch: any) => ch.ops.some((o: any) => o.method === 'update'))
    .map((ch: any) => ({ patch: ch.ops.find((o: any) => o.method === 'update').args[0], id: ch.eqs.id, org: ch.eqs.org_id }));

  it('matches a dealer by code and dates the figure', async () => {
    book([{ id: DEALER, code: 'TLY-ab12cd34', name: 'Solar Agro' }]);
    const { status, body } = await call(uploadOpeningBalances, req({
      // Numbers arrive as strings from a spreadsheet and are rounded to paise.
      body: { as_on: '2026-03-31', rows: [{ code: 'tly-AB12CD34', opening_balance: '102500.456' }] },
    }));
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ updated: 1, failed: 0, unmatched_count: 0, ambiguous_count: 0, as_on: '2026-03-31' });
    expect(updates()).toHaveLength(1);
    expect(updates()[0].patch).toMatchObject({
      opening_balance: 102500.46, opening_balance_as_on: '2026-03-31', opening_balance_source: 'manual',
    });
    expect(updates()[0].org).toBe(ORG);                    // never crosses a tenant
  });

  it('matches by dealer name when the sheet has no code, and keeps a per-row date', async () => {
    book([{ id: DEALER, code: 'TLY-1', name: 'SOLAR AGRO AGENCIES' }]);
    const { body } = await call(uploadOpeningBalances, req({
      body: { rows: [{ name: '  solar agro agencies ', opening_balance: -5000, as_on: '2026-01-01' }] },
    }));
    expect(body.data.updated).toBe(1);
    expect(updates()[0].patch).toMatchObject({ opening_balance: -5000, opening_balance_as_on: '2026-01-01' });
  });

  it('reports a name two dealers share rather than guessing which ledger it belongs to', async () => {
    book([{ id: DEALER, code: 'A', name: 'Krishna Traders' }, { id: DEALER_B, code: 'B', name: 'KRISHNA TRADERS' }]);
    const { body } = await call(uploadOpeningBalances, req({ body: { rows: [{ name: 'Krishna Traders', opening_balance: 1000 }] } }));
    expect(body.data).toMatchObject({ updated: 0, ambiguous_count: 1 });
    expect(body.data.ambiguous[0]).toMatchObject({ row: 1, name: 'Krishna Traders' });
    expect(updates()).toHaveLength(0);
  });

  it('reports a dealer the sheet names but Kinematic does not have', async () => {
    book([{ id: DEALER, code: 'A', name: 'Solar Agro' }]);
    const { body } = await call(uploadOpeningBalances, req({ body: { rows: [{ name: 'Nobody Traders', opening_balance: 1000 }] } }));
    expect(body.data).toMatchObject({ updated: 0, unmatched_count: 1 });
    expect(body.data.unmatched[0]).toMatchObject({ row: 1, name: 'Nobody Traders' });
  });

  it('rejects a row with neither code nor name, and still applies the good rows', async () => {
    book([{ id: DEALER, code: 'A', name: 'Solar Agro' }]);
    const { body } = await call(uploadOpeningBalances, req({
      body: { rows: [{ opening_balance: 10 }, { code: 'A', opening_balance: 20 }] },
    }));
    expect(body.data.updated).toBe(1);
    expect(body.data.error_count).toBe(1);
    expect(body.data.errors[0].row).toBe(1);
  });

  it('says plainly when the migration has not been applied', async () => {
    supa().setDefault('distributors', (chain: any) => {
      if (chain.ops.some((o: any) => o.method === 'update')) {
        return { data: null, error: { message: 'column "opening_balance" of relation "distributors" does not exist' } };
      }
      const range = chain.ops.find((o: any) => o.method === 'range');
      return { data: (range ? Number(range.args[0]) : 0) === 0 ? [{ id: DEALER, code: 'A', name: 'Solar Agro' }] : [] };
    });
    const { status, body } = await call(uploadOpeningBalances, req({ body: { rows: [{ code: 'A', opening_balance: 10 }] } }));
    expect(status).toBe(400);
    expect(String(body.error ?? body.message)).toMatch(/distributor_opening_balance\.sql/);
  });

  it('refuses an empty or oversized sheet', async () => {
    expect((await call(uploadOpeningBalances, req({ body: { rows: [] } }))).status).toBe(400);
    const huge = Array.from({ length: 10_001 }, () => ({ code: 'A', opening_balance: 1 }));
    expect((await call(uploadOpeningBalances, req({ body: { rows: huge } }))).status).toBe(400);
  });
});
