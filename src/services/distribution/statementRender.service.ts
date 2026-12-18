/**
 * Renders a dealer account statement (see statement.service.ts) as .xlsx or .pdf.
 *
 * Both renderers take the SAME `Statement`, so the Excel a dealer opens and the PDF they
 * are sent can never disagree. Neither touches the database.
 */
import * as ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import { Statement, StatementLine } from './statement.service';

// Standard PDF fonts carry no ₹ glyph, so amounts print as "Rs." — same as finance invoices.
const inr = (n: number): string =>
  Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dmy = (iso?: string | null): string => (iso ? String(iso).slice(0, 10).split('-').reverse().join('/') : '');

const TYPE_LABEL: Record<StatementLine['type'], string> = {
  opening: 'Opening', invoice: 'Invoice', payment: 'Receipt', credit_note: 'Credit note',
  debit_note: 'Debit note', journal: 'Journal', order: 'Order',
};

export function statementTitle(st: Statement): string {
  const period = st.period.from ? `${dmy(st.period.from)} to ${dmy(st.period.to)}` : `up to ${dmy(st.period.to)}`;
  return `Account statement — ${st.distributor.name} (${period})`;
}

const AGEING_ROWS: [keyof Statement['ageing'], string][] = [
  ['0_30', '0-30 days'], ['31_60', '31-60 days'], ['61_90', '61-90 days'], ['90_plus', 'Over 90 days'],
];

// ── Excel ────────────────────────────────────────────────────────────────────
const MONEY_FMT = '#,##0.00';

export async function statementToXlsx(st: Statement): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.created = new Date();
  const ws = wb.addWorksheet('Statement', { views: [{ state: 'frozen', ySplit: 7 }] });

  ws.columns = [
    { key: 'date', width: 12 }, { key: 'type', width: 13 }, { key: 'ref', width: 18 },
    { key: 'particulars', width: 46 }, { key: 'debit', width: 14 },
    { key: 'credit', width: 14 }, { key: 'balance', width: 16 },
  ];

  const head = ws.addRow(['Account statement']);
  head.font = { bold: true, size: 14 };
  ws.addRow([st.distributor.name + (st.distributor.code ? ` (${st.distributor.code})` : '')]).font = { bold: true };
  const meta = [
    st.distributor.gstin ? `GSTIN ${st.distributor.gstin}` : '',
    st.distributor.contact_mobile ? `Mobile ${st.distributor.contact_mobile}` : '',
    st.distributor.region || '',
  ].filter(Boolean).join('   ');
  ws.addRow([meta]);
  ws.addRow([st.period.from ? `Period: ${dmy(st.period.from)} to ${dmy(st.period.to)}` : `As on ${dmy(st.period.to)}`]);
  ws.addRow([`Generated ${dmy(st.generated_at)}`]);
  ws.addRow([]);

  const hdr = ws.addRow(['Date', 'Type', 'Reference', 'Particulars', 'Debit', 'Credit', 'Balance']);
  hdr.font = { bold: true };
  hdr.eachCell((c) => {
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F2F2' } };
    c.border = { bottom: { style: 'thin' } };
  });

  const money = (row: ExcelJS.Row) => {
    for (const col of [5, 6, 7]) row.getCell(col).numFmt = MONEY_FMT;
  };

  // See the PDF: with no `from` the carry-forward is the table's own first line.
  if (st.period.from) {
    const ob = ws.addRow(['', '', '', 'Opening balance', null, null, st.opening_balance]);
    ob.font = { italic: true };
    money(ob);
  }

  for (const l of st.lines) {
    const r = ws.addRow([
      dmy(l.date), TYPE_LABEL[l.type], l.ref, l.particulars,
      l.debit || null, l.credit || null, l.balance,
    ]);
    money(r);
  }

  const tot = ws.addRow(['', '', '', 'Total', st.totals.debit, st.totals.credit, st.totals.closing_balance]);
  tot.font = { bold: true };
  tot.eachCell((c) => { c.border = { top: { style: 'thin' } }; });
  money(tot);

  const close = ws.addRow(['', '', '', st.totals.closing_balance < 0 ? 'Balance in credit' : 'Balance due', null, null, st.totals.closing_balance]);
  close.font = { bold: true };
  money(close);

  ws.addRow([]);
  ws.addRow(['Ageing of what is still due']).font = { bold: true };
  for (const [key, label] of AGEING_ROWS) {
    const r = ws.addRow(['', '', '', label, null, null, st.ageing[key]]);
    r.getCell(7).numFmt = MONEY_FMT;
  }
  ws.addRow(['', '', '', 'Oldest unpaid bill', null, null, `${st.oldest_due_days} days`]);
  if (st.distributor.credit_limit) {
    ws.addRow(['', '', '', 'Credit limit', null, null, st.distributor.credit_limit]).getCell(7).numFmt = MONEY_FMT;
  }

  // exceljs types writeBuffer as its own Buffer-like; Node's Buffer is what Express needs.
  const out = await wb.xlsx.writeBuffer();
  return Buffer.from(out as ArrayBuffer);
}

// ── PDF ──────────────────────────────────────────────────────────────────────
const M = 40;
// A4 minus both margins is 515.28pt and the widths must stay inside it, or the Balance
// column runs off the right edge. The Excel keeps a Type column; the PDF drops it, because
// Particulars already says what each line is and the width buys a readable description.
const COLS = [
  { key: 'date', label: 'Date', w: 56, align: 'left' as const },
  { key: 'ref', label: 'Reference', w: 82, align: 'left' as const },
  { key: 'particulars', label: 'Particulars', w: 183, align: 'left' as const },
  { key: 'debit', label: 'Debit', w: 62, align: 'right' as const },
  { key: 'credit', label: 'Credit', w: 62, align: 'right' as const },
  { key: 'balance', label: 'Balance', w: 70, align: 'right' as const },
];

export async function statementToPdf(st: Statement): Promise<Buffer> {
  const doc = new PDFDocument({ size: 'A4', margin: M });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const right = doc.page.width - M;
  /**
   * pdfkit wraps rather than clips, and a wrapped cell overlaps the row below it, so every
   * cell is shortened to what fits before it is drawn. One row is always one line high.
   */
  const clip = (text: string, width: number): string => {
    if (doc.widthOfString(text) <= width) return text;
    let out = text;
    while (out.length > 1 && doc.widthOfString(`${out}…`) > width) out = out.slice(0, -1);
    return `${out}…`;
  };
  const row = (cells: string[], opts: { bold?: boolean; size?: number } = {}) => {
    doc.font(opts.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(opts.size ?? 8.5);
    const y = doc.y;
    let x = M;
    COLS.forEach((c, i) => {
      doc.text(clip(cells[i] ?? '', c.w - 6), x, y, { width: c.w - 6, align: c.align, lineBreak: false });
      x += c.w;
    });
    doc.y = y + 13;
  };
  const rule = () => {
    doc.moveTo(M, doc.y).lineTo(right, doc.y).lineWidth(0.5).strokeColor('#CCCCCC').stroke();
    doc.y += 4;
  };
  const header = () => {
    row(COLS.map((c) => c.label), { bold: true });
    rule();
  };
  /**
   * pdfkit does not paginate a hand-drawn table, so the table breaks its own pages and
   * repeats its header. `withHeader` is false once the table is finished — otherwise the
   * ageing block starts a page under a column header it has no rows for.
   */
  const space = (need = 20, withHeader = true) => {
    if (doc.y + need > doc.page.height - M - 20) { doc.addPage(); if (withHeader) header(); }
  };

  doc.font('Helvetica-Bold').fontSize(16).fillColor('#111111').text('Account statement', M, M);
  doc.moveDown(0.3);
  doc.fontSize(11).text(st.distributor.name + (st.distributor.code ? `  (${st.distributor.code})` : ''));
  doc.font('Helvetica').fontSize(9).fillColor('#444444');
  const meta = [
    st.distributor.gstin ? `GSTIN ${st.distributor.gstin}` : '',
    st.distributor.contact_name || '',
    st.distributor.contact_mobile ? `Mobile ${st.distributor.contact_mobile}` : '',
    st.distributor.region || '',
  ].filter(Boolean).join('   ');
  if (meta) doc.text(meta);
  doc.text(st.period.from ? `Period ${dmy(st.period.from)} to ${dmy(st.period.to)}` : `As on ${dmy(st.period.to)}`);
  doc.text(`Generated ${dmy(st.generated_at)}   All amounts in Rs.`);
  doc.fillColor('#111111');
  doc.moveDown(0.8);

  header();
  // With no `from`, the carry-forward is itself the first line of the table, so a separate
  // opening row would just read 0.00 above it.
  if (st.period.from) row(['', '', 'Opening balance', '', '', inr(st.opening_balance)]);
  for (const l of st.lines) {
    space();
    row([
      dmy(l.date), l.ref, l.particulars,
      l.debit ? inr(l.debit) : '', l.credit ? inr(l.credit) : '', inr(l.balance),
    ]);
  }
  if (st.lines.length === 0) {
    doc.font('Helvetica-Oblique').fontSize(9).fillColor('#666666')
      .text('No transactions in this period.', M, doc.y).fillColor('#111111');
    doc.y += 10;
  }
  space(40);
  rule();
  row(['', '', 'Total', inr(st.totals.debit), inr(st.totals.credit), ''], { bold: true });
  // The label already says which way the balance runs, so the figure prints unsigned —
  // "15,06,957.00 Dr" does not fit the Balance column and would be clipped.
  row(['', '', st.totals.closing_balance < 0 ? 'Balance in credit' : 'Balance due', '', '', inr(Math.abs(st.totals.closing_balance))], { bold: true });

  space(100, false);
  doc.moveDown(1.2);
  doc.font('Helvetica-Bold').fontSize(10).text('Ageing of what is still due', M, doc.y);
  doc.moveDown(0.3);
  doc.font('Helvetica').fontSize(9);
  for (const [key, label] of AGEING_ROWS) {
    const y = doc.y;
    doc.text(label, M, y, { width: 160, lineBreak: false });
    doc.text(inr(st.ageing[key]), M + 160, y, { width: 100, align: 'right', lineBreak: false });
    doc.y = y + 12;
  }
  const y0 = doc.y;
  doc.font('Helvetica-Bold').text('Oldest unpaid bill', M, y0, { width: 160, lineBreak: false });
  doc.text(`${st.oldest_due_days} days`, M + 160, y0, { width: 100, align: 'right', lineBreak: false });
  doc.y = y0 + 12;
  if (st.distributor.credit_limit) {
    const y1 = doc.y;
    doc.font('Helvetica').text('Credit limit', M, y1, { width: 160, lineBreak: false });
    doc.text(inr(st.distributor.credit_limit), M + 160, y1, { width: 100, align: 'right', lineBreak: false });
    doc.y = y1 + 12;
  }

  doc.end();
  return done;
}
