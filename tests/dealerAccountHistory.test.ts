/**
 * The full account history — the documents the statement did NOT have.
 *
 * Client feedback (Solar Seeds, Dec 2026): "map complete account history like voucher,
 * order history, invoices number, payment, journal, debit and credit note". Every pulled
 * Tally voucher used to be posted as a sales invoice, because the connector only ever sent
 * sales. The moment it sends the rest of the ledger that is actively wrong: a dealer's own
 * credit notes would have been added to what they owe instead of taken off it. These tests
 * pin the direction of each voucher type, because getting one backwards is a mistake nobody
 * spots by reading a balance.
 */
import {
  classifyVoucher, docsFrom, foldStatement,
} from '../src/services/distribution/statement.service';

describe('classifyVoucher', () => {
  it('reads a sales voucher as a debit, as it always did', () => {
    expect(classifyVoucher('Sales')).toMatchObject({ type: 'invoice', side: 'debit' });
  });

  it('takes a credit note OFF what the dealer owes', () => {
    expect(classifyVoucher('Credit Note')).toMatchObject({ type: 'credit_note', side: 'credit' });
  });

  it('adds a debit note TO what the dealer owes', () => {
    expect(classifyVoucher('Debit Note')).toMatchObject({ type: 'debit_note', side: 'debit' });
  });

  it('reads a receipt as money in', () => {
    expect(classifyVoucher('Receipt')).toMatchObject({ type: 'payment', side: 'credit' });
  });

  it('reads a payment to the party as money back out, not as a receipt', () => {
    expect(classifyVoucher('Payment')).toMatchObject({ type: 'payment', side: 'debit' });
  });

  it('keeps a journal as its own type', () => {
    expect(classifyVoucher('Journal')).toMatchObject({ type: 'journal', side: 'debit' });
  });

  it('prefers the specific pattern: "Sales Credit Note" is a credit note, not a sale', () => {
    expect(classifyVoucher('Sales Credit Note')).toMatchObject({ type: 'credit_note', side: 'credit' });
  });

  it('falls back to a sales debit for a client-renamed voucher type, keeping its name', () => {
    const c = classifyVoucher('GST Tax Inv');
    expect(c).toMatchObject({ type: 'invoice', side: 'debit' });
    expect(c.label).toContain('GST Tax Inv');
  });

  it('flips the side when Tally sent a negative, rather than posting a negative debit', () => {
    const c = classifyVoucher('Sales', -5000);
    expect(c.side).toBe('credit');
    expect(c.label).toMatch(/reversal/i);
  });

  it('leaves the side alone for a positive or absent sign', () => {
    expect(classifyVoucher('Sales', 5000).side).toBe('debit');
    expect(classifyVoucher('Sales', null).side).toBe('debit');
  });
});

describe('docsFrom — Tally vouchers', () => {
  const vch = (over: Record<string, unknown> = {}) => ({
    voucher_no: 'V-1', voucher_date: '2026-11-10', amount: 1000, voucher_type: 'Sales', ...over,
  });

  it('posts a credit note as a credit, so it reduces the balance', () => {
    const docs = docsFrom({ tallyInvoices: [vch({ voucher_type: 'Credit Note', voucher_no: 'CN-7' })] });
    expect(docs[0]).toMatchObject({ type: 'credit_note', debit: 0, credit: 1000, voucher_no: 'CN-7' });
  });

  it('a sale and a credit note of the same size cancel out', () => {
    const docs = docsFrom({
      tallyInvoices: [
        vch({ voucher_no: 'S-1', voucher_type: 'Sales', amount: 1000 }),
        vch({ voucher_no: 'CN-1', voucher_type: 'Credit Note', amount: 1000 }),
      ],
    });
    expect(foldStatement(docs, null, '2026-12-31').totals.closing_balance).toBe(0);
  });

  it('uses the magnitude of amount even when the row also carries a negative sign', () => {
    const docs = docsFrom({ tallyInvoices: [vch({ amount: 750, amount_signed: -750 })] });
    expect(docs[0]).toMatchObject({ debit: 0, credit: 750 });
  });

  it('carries the narration so a journal says what it was for', () => {
    const docs = docsFrom({
      tallyInvoices: [vch({ voucher_type: 'Journal', narration: 'Rate difference settled' })],
    });
    expect(docs[0].particulars).toContain('Rate difference settled');
  });

  it('still drops a voucher cancelled in Tally, whatever its type', () => {
    expect(docsFrom({ tallyInvoices: [vch({ voucher_type: 'Credit Note', is_cancelled: true })] })).toEqual([]);
    expect(docsFrom({ tallyInvoices: [vch({ voucher_type: 'Journal', is_cancelled: 'Yes' })] })).toEqual([]);
  });
});

describe('docsFrom — order history', () => {
  const ord = (over: Record<string, unknown> = {}) => ({
    order_no: 'ORD-1', placed_at: '2026-11-05T06:00:00Z', grand_total: 25000, status: 'placed', ...over,
  });

  it('shows an order without moving the balance — an order is not money owed', () => {
    const docs = docsFrom({ orders: [ord()] });
    expect(docs[0]).toMatchObject({ type: 'order', ref: 'ORD-1', debit: 0, credit: 0, memo_amount: 25000 });
  });

  it('adding orders to a statement leaves the closing balance untouched', () => {
    const money = { invoices: [{ invoice_no: 'INV-1', issued_at: '2026-11-01', grand_total: 9000, status: 'issued' }] };
    const without = foldStatement(docsFrom(money), null, '2026-12-31');
    const withOrders = foldStatement(docsFrom({ ...money, orders: [ord(), ord({ order_no: 'ORD-2' })] }), null, '2026-12-31');
    expect(withOrders.totals.closing_balance).toBe(without.totals.closing_balance);
    expect(withOrders.lines.length).toBe(without.lines.length + 2);
  });

  it('carries the Tally voucher the order became, so the two can be tied together', () => {
    const docs = docsFrom({ orders: [ord({ tally_voucher_no: 'SV-204' })] });
    expect(docs[0].voucher_no).toBe('SV-204');
  });

  it('sorts an order after the money on the same day', () => {
    const docs = docsFrom({
      orders: [ord({ placed_at: '2026-11-01' })],
      invoices: [{ invoice_no: 'INV-1', issued_at: '2026-11-01', grand_total: 100, status: 'issued' }],
    });
    const { lines } = foldStatement(docs, null, '2026-12-31');
    expect(lines.map((l) => l.type)).toEqual(['invoice', 'order']);
  });
});
