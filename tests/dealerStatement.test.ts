/**
 * Dealer account statement — the running balance, the period fold, and the ageing.
 *
 * What makes this worth guarding: the statement is DERIVED on every read, from the Tally
 * carry-forward plus invoices, receipts and credit notes. A bounced cheque or a cancelled
 * invoice must disappear from it by itself, and a statement asked for a date range must still
 * open at the balance the dealer actually carried into that range — not at zero.
 */
import {
  StatementDoc, ageStatement, asDay, docsFrom, foldStatement, safeFilePart,
} from '../src/services/distribution/statement.service';
import { statementToXlsx, statementToPdf } from '../src/services/distribution/statementRender.service';
import type { Statement } from '../src/services/distribution/statement.service';

const doc = (over: Partial<StatementDoc> = {}): StatementDoc => ({
  date: '2026-11-01', type: 'invoice', ref: 'INV-1', particulars: 'Sales invoice',
  debit: 1000, credit: 0, ...over,
});

describe('docsFrom', () => {
  it('turns a positive Tally carry-forward into a debit dated as-on', () => {
    const [d] = docsFrom({ opening: { amount: 125000, as_on: '2026-04-01' } });
    expect(d).toMatchObject({ date: '2026-04-01', type: 'opening', debit: 125000, credit: 0 });
    expect(d.particulars).toMatch(/carried forward/i);
  });

  it('turns an advance (negative carry-forward) into a credit', () => {
    const [d] = docsFrom({ opening: { amount: -4500, as_on: '2026-04-01' } });
    expect(d).toMatchObject({ debit: 0, credit: 4500 });
    expect(d.particulars).toMatch(/advance/i);
  });

  it('leaves out a zero carry-forward entirely', () => {
    expect(docsFrom({ opening: { amount: 0, as_on: '2026-04-01' } })).toEqual([]);
  });

  it('drops a cancelled invoice', () => {
    const docs = docsFrom({
      invoices: [
        { invoice_no: 'INV-1', issued_at: '2026-11-01T06:00:00Z', grand_total: 1000, status: 'issued' },
        { invoice_no: 'INV-2', issued_at: '2026-11-02T06:00:00Z', grand_total: 9999, status: 'cancelled' },
      ],
    });
    expect(docs.map((d) => d.ref)).toEqual(['INV-1']);
    expect(docs[0].date).toBe('2026-11-01');     // timestamp trimmed to a day
  });

  it('drops a bounced cheque and a reversed receipt, keeps a cleared one', () => {
    const docs = docsFrom({
      payments: [
        { payment_no: 'PAY-1', received_at: '2026-11-03', amount: 500, mode: 'cheque', status: 'cleared', bounced_at: '2026-11-09' },
        { payment_no: 'PAY-2', received_at: '2026-11-04', amount: 700, mode: 'rtgs', status: 'reversed' },
        { payment_no: 'PAY-3', received_at: '2026-11-05', amount: 900, mode: 'rtgs', reference: 'UTR77', status: 'cleared' },
      ],
    });
    expect(docs.map((d) => d.ref)).toEqual(['PAY-3']);
    expect(docs[0]).toMatchObject({ credit: 900, debit: 0 });
    expect(docs[0].particulars).toBe('Receipt (RTGS) ref UTR77');
  });

  it('shows an uncleared cheque, flagged, rather than hiding it', () => {
    const [d] = docsFrom({ payments: [{ payment_no: 'PAY-9', received_at: '2026-11-20', amount: 60000, mode: 'cheque', reference: '447812', status: 'pending' }] });
    expect(d.credit).toBe(60000);
    expect(d.particulars).toMatch(/uncleared/);
  });

  it('counts only a credited return as a credit note', () => {
    const docs = docsFrom({
      returns: [
        { return_no: 'RET-1', approved_at: '2026-11-08', total_value: 4200, reason_code: 'damaged', status: 'credited' },
        { return_no: 'RET-2', created_at: '2026-11-09', total_value: 5000, status: 'requested' },
        { return_no: 'RET-3', created_at: '2026-11-10', total_value: 6000, status: 'rejected' },
      ],
    });
    expect(docs.map((d) => d.ref)).toEqual(['RET-1']);
    expect(docs[0]).toMatchObject({ type: 'credit_note', credit: 4200 });
    expect(docs[0].particulars).toContain('damaged');
  });

  it('dates a credited return by its approval, falling back to creation', () => {
    const [a] = docsFrom({ returns: [{ return_no: 'R', approved_at: '2026-11-08', created_at: '2026-11-01', total_value: 10, status: 'credited' }] });
    expect(a.date).toBe('2026-11-08');
    const [b] = docsFrom({ returns: [{ return_no: 'R', created_at: '2026-11-01', total_value: 10, status: 'credited' }] });
    expect(b.date).toBe('2026-11-01');
  });
});

describe('foldStatement', () => {
  it('runs a balance down the page', () => {
    const { lines, totals } = foldStatement([
      doc({ date: '2026-11-01', ref: 'INV-1', debit: 1000 }),
      doc({ date: '2026-11-05', ref: 'PAY-1', type: 'payment', debit: 0, credit: 400 }),
      doc({ date: '2026-11-09', ref: 'INV-2', debit: 250 }),
    ], null, '2026-11-30');
    expect(lines.map((l) => l.balance)).toEqual([1000, 600, 850]);
    expect(totals).toEqual({ debit: 1250, credit: 400, closing_balance: 850 });
  });

  it('collapses everything before `from` into the opening balance', () => {
    const docs = [
      doc({ date: '2026-04-01', type: 'opening', ref: 'Opening', debit: 5000 }),
      doc({ date: '2026-09-20', ref: 'INV-OLD', debit: 2000 }),
      doc({ date: '2026-11-02', ref: 'INV-NEW', debit: 300 }),
    ];
    const { opening_balance, lines, totals } = foldStatement(docs, '2026-10-01', '2026-11-30');
    expect(opening_balance).toBe(7000);
    expect(lines.map((l) => l.ref)).toEqual(['INV-NEW']);
    expect(lines[0].balance).toBe(7300);          // the period opens where the dealer left off
    expect(totals).toEqual({ debit: 300, credit: 0, closing_balance: 7300 });
  });

  it('ignores anything dated after `to`', () => {
    const { lines, totals } = foldStatement([
      doc({ date: '2026-11-02', ref: 'INV-A', debit: 100 }),
      doc({ date: '2026-12-02', ref: 'INV-B', debit: 900 }),
    ], null, '2026-11-30');
    expect(lines.map((l) => l.ref)).toEqual(['INV-A']);
    expect(totals.closing_balance).toBe(100);
  });

  it('puts a same-day bill before the money paid against it', () => {
    const { lines } = foldStatement([
      doc({ date: '2026-11-01', ref: 'PAY-1', type: 'payment', debit: 0, credit: 400 }),
      doc({ date: '2026-11-01', ref: 'INV-1', debit: 1000 }),
      doc({ date: '2026-11-01', ref: 'RET-1', type: 'credit_note', debit: 0, credit: 50 }),
    ], null, '2026-11-30');
    expect(lines.map((l) => l.type)).toEqual(['invoice', 'credit_note', 'payment']);
  });

  it('treats an undated document as older than any period rather than dropping it', () => {
    const { opening_balance, lines } = foldStatement([
      doc({ date: '', type: 'opening', ref: 'Opening', debit: 800 }),
      doc({ date: '2026-11-02', ref: 'INV-1', debit: 200 }),
    ], '2026-10-01', '2026-11-30');
    expect(opening_balance).toBe(800);
    expect(lines).toHaveLength(1);
  });

  it('reports a credit balance when the dealer has overpaid', () => {
    const { totals } = foldStatement([
      doc({ date: '2026-11-01', ref: 'INV-1', debit: 1000 }),
      doc({ date: '2026-11-05', ref: 'PAY-1', type: 'payment', debit: 0, credit: 1500 }),
    ], null, '2026-11-30');
    expect(totals.closing_balance).toBe(-500);
  });
});

describe('ageStatement', () => {
  it('settles the oldest bill first and buckets what is left', () => {
    // As on 2026-11-30: INV-OLD is 100 days old, INV-MID 40, INV-NEW 10.
    const { ageing, oldest_due_days } = ageStatement([
      doc({ date: '2026-08-22', ref: 'INV-OLD', debit: 1000 }),
      doc({ date: '2026-10-21', ref: 'INV-MID', debit: 2000 }),
      doc({ date: '2026-11-20', ref: 'INV-NEW', debit: 3000 }),
      doc({ date: '2026-11-25', ref: 'PAY-1', type: 'payment', debit: 0, credit: 1500 }),
    ], '2026-11-30');
    // 1,500 clears INV-OLD (1,000) and 500 of INV-MID.
    expect(ageing).toEqual({ '0_30': 3000, '31_60': 1500, '61_90': 0, '90_plus': 0 });
    expect(oldest_due_days).toBe(40);
  });

  it('counts a credit note towards settling the dues', () => {
    const { ageing } = ageStatement([
      doc({ date: '2026-11-01', ref: 'INV-1', debit: 1000 }),
      doc({ date: '2026-11-10', ref: 'RET-1', type: 'credit_note', debit: 0, credit: 1000 }),
    ], '2026-11-30');
    expect(ageing).toEqual({ '0_30': 0, '31_60': 0, '61_90': 0, '90_plus': 0 });
  });

  it('ages the Tally carry-forward from the date it was true as at', () => {
    const { ageing, oldest_due_days } = ageStatement([
      doc({ date: '2026-04-01', type: 'opening', ref: 'Opening', debit: 125000 }),
    ], '2026-11-30');
    expect(ageing['90_plus']).toBe(125000);
    expect(oldest_due_days).toBe(243);
  });

  it('reports nothing due when the dealer is in credit', () => {
    const { ageing, oldest_due_days } = ageStatement([
      doc({ date: '2026-11-01', ref: 'INV-1', debit: 500 }),
      doc({ date: '2026-11-02', ref: 'PAY-1', type: 'payment', debit: 0, credit: 900 }),
    ], '2026-11-30');
    expect(ageing).toEqual({ '0_30': 0, '31_60': 0, '61_90': 0, '90_plus': 0 });
    expect(oldest_due_days).toBe(0);
  });
});

describe('helpers', () => {
  it('trims a timestamp to a day and a null to an empty string', () => {
    expect(asDay('2026-11-01T06:30:00Z')).toBe('2026-11-01');
    expect(asDay('2026-11-01')).toBe('2026-11-01');
    expect(asDay(null)).toBe('');
  });

  it('makes a filename part safe', () => {
    expect(safeFilePart('Solar Seeds & Co')).toBe('Solar_Seeds_Co');
    expect(safeFilePart('DEALER-01')).toBe('DEALER-01');
    expect(safeFilePart('')).toBe('statement');
    expect(safeFilePart('../../etc/passwd')).toBe('.._.._etc_passwd');
  });
});

describe('renderers', () => {
  const docs = docsFrom({
    opening: { amount: 125000, as_on: '2026-04-01' },
    invoices: [{ invoice_no: 'INV-1041', issued_at: '2026-10-12', grand_total: 86400, status: 'issued' }],
    payments: [{ payment_no: 'PAY-0231', received_at: '2026-10-28', amount: 125000, mode: 'rtgs', reference: 'UTR9912', status: 'cleared' }],
    returns: [{ return_no: 'RET-014', approved_at: '2026-11-08', total_value: 4200, reason_code: 'damaged', status: 'credited' }],
  });
  const folded = foldStatement(docs, null, '2026-11-30');
  const aged = ageStatement(docs, '2026-11-30');
  const st: Statement = {
    distributor: {
      id: 'd1', name: 'Solar Seeds Dealer', code: 'SS-01', gstin: '29ABCDE1234F1Z5',
      contact_name: 'Harish', contact_mobile: '9000000000', email: null, region: 'South',
      credit_limit: 500000, payment_terms_days: 30,
    },
    period: { from: null, to: '2026-11-30' },
    ...folded,
    ageing: aged.ageing,
    oldest_due_days: aged.oldest_due_days,
    generated_at: '2026-11-30T10:00:00Z',
  };

  it('writes a real .xlsx workbook', async () => {
    const buf = await statementToXlsx(st);
    expect(buf.length).toBeGreaterThan(2000);
    expect(buf.subarray(0, 2).toString('latin1')).toBe('PK');     // zip magic
  });

  it('writes a real .pdf', async () => {
    const buf = await statementToPdf(st);
    expect(buf.length).toBeGreaterThan(1000);
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  });

  it('renders a dealer with no transactions in the period without throwing', async () => {
    const empty: Statement = { ...st, lines: [], totals: { debit: 0, credit: 0, closing_balance: 0 }, period: { from: '2026-11-01', to: '2026-11-30' } };
    await expect(statementToPdf(empty)).resolves.toBeInstanceOf(Buffer);
    await expect(statementToXlsx(empty)).resolves.toBeInstanceOf(Buffer);
  });
});
