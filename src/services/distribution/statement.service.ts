/**
 * Dealer account statement — the running-balance ledger a dealer actually asks for.
 *
 * Client feedback (Solar Seeds, item 7): "Dealer account statements from Tally must be
 * shareable in Excel / PDF format." Kinematic already holds every document the statement
 * is made of — the Tally carry-forward (`distributors.opening_balance`, item 9), invoices,
 * receipts and credit notes — so the statement is DERIVED on read rather than stored. That
 * way a cancelled invoice or a bounced cheque drops out of the statement by itself; there is
 * no snapshot to go stale.
 *
 * One builder feeds all three outputs (JSON for the screen, .xlsx, .pdf), so the three can
 * never disagree about what a dealer owes.
 *
 * NOTE on credit notes: `computeBilling()` in distributors.controller (the dealer card's
 * "outstanding") does not subtract credited returns, but the ledger does post a CR for them.
 * The statement follows the ledger, so a dealer with credited returns reads LOWER here than
 * on the dealer card. The statement is the correct one of the two.
 */
import { supabaseAdmin } from '../../lib/supabase';

const DAY_MS = 86_400_000;
export const round2 = (n: number): number => Math.round((Number(n) || 0) * 100) / 100;

/** A payment in one of these states never reduced what the dealer owes. */
const DEAD_PAYMENT = new Set(['bounced', 'cancelled', 'failed', 'reversed']);

export type StatementLineType =
  | 'opening' | 'invoice' | 'payment' | 'credit_note' | 'debit_note' | 'journal' | 'order';

/** One document, before it is folded into a running balance. */
export type StatementDoc = {
  date: string;                 // YYYY-MM-DD
  type: StatementLineType;
  ref: string;                  // invoice_no / payment_no / return_no / order_no
  particulars: string;
  debit: number;                // raises what the dealer owes
  credit: number;               // reduces it
  /**
   * The Tally voucher this document is, where there is one. The client asks for the
   * account history "same as Tally", and a dealer disputing a line quotes the voucher
   * number, not ours.
   */
  voucher_no?: string | null;
  /**
   * A figure to SHOW that is deliberately not part of the balance — an order's value.
   * An order is not money owed until it is billed, so it carries no debit or credit and
   * cannot move the running balance; without this the row would read as blank.
   */
  memo_amount?: number;
};

export type StatementLine = StatementDoc & { balance: number };

export type Ageing = { '0_30': number; '31_60': number; '61_90': number; '90_plus': number };
export const emptyAgeing = (): Ageing => ({ '0_30': 0, '31_60': 0, '61_90': 0, '90_plus': 0 });

export type StatementTotals = { debit: number; credit: number; closing_balance: number };

export type Statement = {
  distributor: {
    id: string; name: string; code: string | null; gstin: string | null;
    contact_name: string | null; contact_mobile: string | null; email: string | null;
    region: string | null; credit_limit: number | null; payment_terms_days: number | null;
  };
  period: { from: string | null; to: string };
  opening_balance: number;
  lines: StatementLine[];
  totals: StatementTotals;
  ageing: Ageing;
  oldest_due_days: number;
  generated_at: string;
};

export const today = (): string => new Date().toISOString().slice(0, 10);

/** `2026-12-14T06:30:00Z` / `2026-12-14` / null → `2026-12-14` / ''. */
export const asDay = (v: unknown): string => (v ? String(v).slice(0, 10) : '');

/**
 * Fold documents into a statement: anything dated before `from` collapses into one opening
 * figure, everything in [from, to] becomes a line with the balance after it.
 *
 * Documents are sorted by date, then by a fixed type order so a same-day invoice and receipt
 * read the way a human expects (bill first, then the money against it), and finally by ref so
 * the order is stable across calls.
 */
const TYPE_ORDER: Record<StatementLineType, number> = {
  opening: 0, invoice: 1, debit_note: 2, credit_note: 3, payment: 4, journal: 5,
  // Orders sort last within a day: they are context for the money above them, not money.
  order: 6,
};

export function foldStatement(
  docs: StatementDoc[],
  from: string | null,
  to: string,
): { opening_balance: number; lines: StatementLine[]; totals: StatementTotals } {
  const sorted = [...docs]
    .filter((d) => !d.date || d.date <= to)
    .sort((a, b) =>
      (a.date || '').localeCompare(b.date || '')
      || TYPE_ORDER[a.type] - TYPE_ORDER[b.type]
      || (a.ref || '').localeCompare(b.ref || ''));

  let balance = 0;
  let opening = 0;
  const lines: StatementLine[] = [];
  let debit = 0;
  let credit = 0;
  for (const d of sorted) {
    balance += d.debit - d.credit;
    // An undated document (no issue date in the row at all) is older than any period: it
    // belongs in the opening figure rather than being dropped.
    if (from && (!d.date || d.date < from)) { opening = balance; continue; }
    debit += d.debit;
    credit += d.credit;
    lines.push({ ...d, balance: round2(balance) });
  }
  return {
    opening_balance: round2(opening),
    lines,
    totals: { debit: round2(debit), credit: round2(credit), closing_balance: round2(balance) },
  };
}

/**
 * Age the unpaid remainder as at `to`: receipts and credit notes settle the oldest bills
 * first (FIFO), exactly as `computeBilling` does, and what is left is bucketed by how long
 * ago it was billed.
 */
export function ageStatement(docs: StatementDoc[], to: string): { ageing: Ageing; oldest_due_days: number } {
  const inWindow = docs.filter((d) => !d.date || d.date <= to);
  const bills = inWindow
    .filter((d) => d.debit > 0)
    .sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  let pool = inWindow.reduce((s, d) => s + d.credit, 0);
  const asOf = Date.parse(`${to}T00:00:00Z`);

  const ageing = emptyAgeing();
  let oldest = 0;
  for (const b of bills) {
    const applied = Math.min(pool, b.debit);
    pool -= applied;
    const unpaid = b.debit - applied;
    if (unpaid <= 0) continue;
    const days = b.date ? Math.floor((asOf - Date.parse(`${b.date}T00:00:00Z`)) / DAY_MS) : 0;
    if (days > oldest) oldest = days;
    if (days <= 30) ageing['0_30'] += unpaid;
    else if (days <= 60) ageing['31_60'] += unpaid;
    else if (days <= 90) ageing['61_90'] += unpaid;
    else ageing['90_plus'] += unpaid;
  }
  return {
    ageing: {
      '0_30': round2(ageing['0_30']), '31_60': round2(ageing['31_60']),
      '61_90': round2(ageing['61_90']), '90_plus': round2(ageing['90_plus']),
    },
    oldest_due_days: Math.max(0, oldest),
  };
}

const PAY_MODE_LABEL: Record<string, string> = {
  cash: 'Cash', upi: 'UPI', cheque: 'Cheque', neft: 'NEFT', rtgs: 'RTGS',
  imps: 'IMPS', card: 'Card', bank_transfer: 'Bank transfer', credit_note: 'Credit note',
};

/**
 * What a pulled Tally voucher IS, and which column it belongs in.
 *
 * Every voucher used to be posted as a sales invoice, because the connector only sent
 * sales. The client now wants the whole ledger — "voucher, journal, debit and credit
 * note" — and those do not all raise what a dealer owes: a Credit Note reduces it, a
 * Receipt reduces it, a Debit Note raises it. Posting them all as invoices would have
 * inflated every dealer's dues by the size of their own credit notes.
 *
 * Order matters: the specific patterns are tested before the general ones, so a type
 * like "Sales Credit Note" is read as a credit note rather than as a sale.
 */
export type VoucherClass = { type: StatementLineType; side: 'debit' | 'credit'; label: string };

const VOUCHER_CLASSES: Array<{ match: RegExp; cls: VoucherClass }> = [
  { match: /credit\s*note/i, cls: { type: 'credit_note', side: 'credit', label: 'Credit note (Tally)' } },
  { match: /debit\s*note/i,  cls: { type: 'debit_note',  side: 'debit',  label: 'Debit note (Tally)' } },
  { match: /receipt/i,       cls: { type: 'payment',     side: 'credit', label: 'Receipt (Tally)' } },
  // A Payment voucher against a DEBTOR is money going out to them — a refund — so it
  // raises what they owe again. It is not a receipt with the sign flipped.
  { match: /payment/i,       cls: { type: 'payment',     side: 'debit',  label: 'Payment to party (Tally)' } },
  { match: /purchase/i,      cls: { type: 'journal',     side: 'credit', label: 'Purchase (Tally)' } },
  { match: /journal/i,       cls: { type: 'journal',     side: 'debit',  label: 'Journal (Tally)' } },
  { match: /sales|invoice/i, cls: { type: 'invoice',     side: 'debit',  label: 'Sales invoice (Tally)' } },
];

/**
 * `signed` is Tally's own sign. A negative figure is a reversal of whatever the voucher
 * type normally does, so it flips the side rather than producing a negative debit — a
 * negative in a column is how a statement stops adding up.
 *
 * An unrecognised type keeps the previous behaviour (a debit, like a sales bill): the
 * connector asks Tally for sales vouchers, so an unmatched type is a client's own
 * renamed sales voucher far more often than it is anything else.
 */
export function classifyVoucher(voucherType: string | null | undefined, signed?: number | null): VoucherClass {
  const t = String(voucherType ?? '').trim();
  const hit = VOUCHER_CLASSES.find((c) => c.match.test(t));
  const base: VoucherClass = hit
    ? { ...hit.cls }
    : { type: 'invoice', side: 'debit', label: t ? `${t} (Tally)` : 'Sales invoice (Tally)' };
  if (typeof signed === 'number' && signed < 0) {
    base.side = base.side === 'debit' ? 'credit' : 'debit';
    base.label = `${base.label} — reversal`;
  }
  return base;
}

/** Turn the raw rows into documents. Exported so tests do not need a database. */
export function docsFrom(opts: {
  opening?: { amount: number; as_on: string | null } | null;
  invoices?: { invoice_no?: string | null; issued_at?: string | null; grand_total?: unknown; status?: string | null }[];
  payments?: { payment_no?: string | null; received_at?: string | null; amount?: unknown; mode?: string | null; reference?: string | null; status?: string | null; bounced_at?: string | null }[];
  returns?: { return_no?: string | null; approved_at?: string | null; created_at?: string | null; total_value?: unknown; reason_code?: string | null; status?: string | null }[];
  /** Vouchers raised in Tally itself and pulled through (item 8). See services/.../tally.invoicePull.ts. */
  tallyInvoices?: { voucher_no?: string | null; voucher_date?: string | null; amount?: unknown; amount_signed?: unknown; is_cancelled?: unknown; voucher_type?: string | null; narration?: string | null }[];
  /**
   * Orders placed against this dealer. Shown as context, never as money: an order is
   * not owed until it is billed, so these rows carry no debit or credit and the running
   * balance steps straight past them.
   */
  orders?: { order_no?: string | null; placed_at?: string | null; created_at?: string | null; grand_total?: unknown; status?: string | null; tally_voucher_no?: string | null }[];
}): StatementDoc[] {
  const docs: StatementDoc[] = [];

  const ob = opts.opening;
  if (ob && Number(ob.amount)) {
    const amount = Number(ob.amount);
    docs.push({
      date: asDay(ob.as_on),
      type: 'opening',
      ref: 'Opening',
      // Kept short: it has to fit the statement PDF's Particulars column on one line.
      particulars: amount > 0 ? 'Opening balance carried forward' : 'Advance held (carried forward)',
      debit: amount > 0 ? round2(amount) : 0,
      credit: amount < 0 ? round2(-amount) : 0,
    });
  }

  for (const iv of opts.invoices || []) {
    if ((iv.status || '').toLowerCase() === 'cancelled') continue;
    docs.push({
      date: asDay(iv.issued_at),
      type: 'invoice',
      ref: iv.invoice_no || '—',
      particulars: 'Sales invoice',
      debit: round2(Number(iv.grand_total) || 0),
      credit: 0,
    });
  }

  for (const p of opts.payments || []) {
    if (p.bounced_at || DEAD_PAYMENT.has((p.status || '').toLowerCase())) continue;
    const mode = PAY_MODE_LABEL[(p.mode || '').toLowerCase()] || (p.mode || 'Receipt');
    const pending = (p.status || '').toLowerCase() === 'pending';
    docs.push({
      date: asDay(p.received_at),
      type: 'payment',
      ref: p.payment_no || '—',
      // A cheque that has not cleared yet is shown, and flagged, rather than hidden: the
      // dealer knows they handed it over and expects to see it on the statement.
      particulars: [`Receipt (${mode})`, p.reference ? `ref ${p.reference}` : '', pending ? '(uncleared)' : '']
        .filter(Boolean).join(' '),
      debit: 0,
      credit: round2(Number(p.amount) || 0),
    });
  }

  for (const tv of opts.tallyInvoices || []) {
    // A voucher cancelled in Tally is no longer a document — it must drop out of the dues
    // the same way a cancelled Kinematic invoice does.
    if (tv.is_cancelled === true || String(tv.is_cancelled ?? '').toLowerCase() === 'yes') continue;
    const signed = tv.amount_signed === null || tv.amount_signed === undefined ? null : Number(tv.amount_signed);
    const cls = classifyVoucher(tv.voucher_type, signed);
    const amount = round2(Math.abs(Number(tv.amount) || 0));
    docs.push({
      date: asDay(tv.voucher_date),
      type: cls.type,
      ref: tv.voucher_no || '—',
      voucher_no: tv.voucher_no ?? null,
      // The narration is the only thing that says what a Journal was FOR, so it rides
      // along when Tally sent one.
      particulars: [cls.label, tv.narration ? `— ${String(tv.narration).slice(0, 120)}` : ''].filter(Boolean).join(' '),
      debit: cls.side === 'debit' ? amount : 0,
      credit: cls.side === 'credit' ? amount : 0,
    });
  }

  for (const o of opts.orders || []) {
    docs.push({
      date: asDay(o.placed_at || o.created_at),
      type: 'order',
      ref: o.order_no || '—',
      voucher_no: o.tally_voucher_no ?? null,
      particulars: `Order${o.status ? ` (${o.status})` : ''}`,
      debit: 0,
      credit: 0,
      memo_amount: round2(Number(o.grand_total) || 0),
    });
  }

  for (const r of opts.returns || []) {
    if ((r.status || '').toLowerCase() !== 'credited') continue;   // only a credited return is a real credit
    docs.push({
      date: asDay(r.approved_at || r.created_at),
      type: 'credit_note',
      ref: r.return_no || '—',
      particulars: `Credit note (return${r.reason_code ? `: ${r.reason_code}` : ''})`,
      debit: 0,
      credit: round2(Number(r.total_value) || 0),
    });
  }

  return docs;
}

export type BuildOpts = {
  from?: string | null; to?: string | null; clientId?: string | null;
  /**
   * Add the dealer's orders as memo rows. Off by default so the statement a dealer is
   * SENT — and its PDF and Excel — stay exactly the money document they were. The
   * account-history view in the dashboard turns it on.
   */
  includeOrders?: boolean;
};

/**
 * Load one dealer's documents and build the statement. Returns null when the dealer does not
 * exist in this org (or outside the caller's client scope) — the caller turns that into a 404.
 */
export async function buildStatement(orgId: string, distributorId: string, opts: BuildOpts = {}): Promise<Statement | null> {
  const to = opts.to || today();
  const from = opts.from || null;

  let dq = supabaseAdmin.from('distributors')
    .select('id, name, code, gstin, contact_name, contact_mobile, email, region, credit_limit, payment_terms_days, opening_balance, opening_balance_as_on')
    .eq('id', distributorId).eq('org_id', orgId);
  // The dealer lookup is the authorization gate: once a caller may see the dealer, every
  // document of theirs belongs on the statement.
  if (opts.clientId) dq = dq.eq('client_id', opts.clientId);
  const { data: dist } = await dq.maybeSingle();
  if (!dist) return null;

  const [{ data: invoices }, { data: payments }, { data: returns }] = await Promise.all([
    supabaseAdmin.from('invoices')
      .select('invoice_no, issued_at, grand_total, status')
      .eq('org_id', orgId).eq('distributor_id', distributorId).limit(10_000),
    supabaseAdmin.from('payments')
      .select('payment_no, received_at, amount, mode, reference, status, bounced_at')
      .eq('org_id', orgId).eq('distributor_id', distributorId).limit(10_000),
    supabaseAdmin.from('returns')
      .select('return_no, approved_at, created_at, total_value, reason_code, status')
      .eq('org_id', orgId).eq('distributor_id', distributorId).limit(10_000),
  ]);

  // Vouchers raised in Tally (item 8). A tenant whose database has not run the migration
  // has no such table: the error is swallowed and the statement is exactly what it was
  // before. `amount_signed` is selected separately for the same reason — a database that
  // has the table but not yet the column must not fail the whole statement.
  const { data: tallyInvoices } = await supabaseAdmin.from('tally_invoices')
    .select('voucher_no, voucher_date, amount, amount_signed, is_cancelled, voucher_type, narration')
    .eq('org_id', orgId).eq('distributor_id', distributorId).limit(10_000);

  // Orders are context, not money, so they are fetched only when asked for.
  const { data: orders } = opts.includeOrders
    ? await supabaseAdmin.from('orders')
        .select('order_no, placed_at, created_at, grand_total, status, tally_voucher_no')
        .eq('org_id', orgId).eq('distributor_id', distributorId).limit(10_000)
    : { data: null };

  const d = dist as Record<string, any>;  // eslint-disable-line @typescript-eslint/no-explicit-any
  const docs = docsFrom({
    opening: d.opening_balance ? { amount: Number(d.opening_balance), as_on: d.opening_balance_as_on ?? null } : null,
    invoices: (invoices as any[]) || [],    // eslint-disable-line @typescript-eslint/no-explicit-any
    payments: (payments as any[]) || [],    // eslint-disable-line @typescript-eslint/no-explicit-any
    returns: (returns as any[]) || [],      // eslint-disable-line @typescript-eslint/no-explicit-any
    tallyInvoices: (tallyInvoices as any[]) || [],   // eslint-disable-line @typescript-eslint/no-explicit-any
    orders: (orders as any[]) || [],                // eslint-disable-line @typescript-eslint/no-explicit-any
  });

  const folded = foldStatement(docs, from, to);
  const aged = ageStatement(docs, to);
  return {
    distributor: {
      id: d.id, name: d.name, code: d.code ?? null, gstin: d.gstin ?? null,
      contact_name: d.contact_name ?? null, contact_mobile: d.contact_mobile ?? null,
      email: d.email ?? null, region: d.region ?? null,
      credit_limit: d.credit_limit === null || d.credit_limit === undefined ? null : Number(d.credit_limit),
      payment_terms_days: d.payment_terms_days === null || d.payment_terms_days === undefined ? null : Number(d.payment_terms_days),
    },
    period: { from, to },
    ...folded,
    ageing: aged.ageing,
    oldest_due_days: aged.oldest_due_days,
    generated_at: new Date().toISOString(),
  };
}

/** `PAY-003` → `PAY-003`; `Solar Seeds & Co` → `Solar_Seeds_Co`. For a download filename. */
export function safeFilePart(s: string): string {
  return (s || 'statement').replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'statement';
}
