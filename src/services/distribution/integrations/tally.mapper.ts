/**
 * Tally XML voucher mapper.
 *
 * Translates Kinematic invoice / payment / return rows into the XML
 * voucher format Tally Prime accepts via its HTTP/XML interface (port
 * 9000 by default on the Tally PC).
 *
 * Lazy render — called from the public agent-polling endpoint when the
 * bridge agent fetches pending jobs. Source data is joined to the latest
 * source rows at render time so any post-create amendments (e.g. status
 * change on a payment) are reflected.
 *
 * Covered:
 *   • Sales Voucher   (invoices)   — GST splits + optional inventory lines
 *   • Receipt Voucher (payments)   — bill allocations against the original invoice
 *   • Credit Note     (returns)    — sales-return debit + party credit
 *   • Sales Order     (orders)     — inventory lines, order tracking
 *   • Ledger master   (distributors as Sundry Debtors) — Create and Alter (edit sync)
 *   • Stock item      (SKUs)
 *
 * Direction: this module renders OUR rows → Tally XML (push). The return
 * direction (pull masters, pull voucher/order status) is handled by the agent
 * export + the onboarding controller's agentMasters/agentVouchers endpoints.
 */
import { supabaseAdmin } from '../../../lib/supabase';
import { xmlEscape, tallyDate, tallyAttrDate, amt, envelope } from './tally.xml';
import { buildInventoryLines, buildOrderInventoryLines, unresolvedLines, buildDistributorLedger, buildStockItem, type StockName, type LineItem, type OrderLineItem } from './tally.inventory';
import { renderCrmInvoice } from './tally.crmMapper';

export type EventKind = 'invoice' | 'payment' | 'return' | 'credit_note' | 'order' | 'master_ledger' | 'master_ledger_update' | 'master_stock_item' | 'crm_invoice';
/** What a push does to the Tally object: first push, push an edit, or cancel the voucher. */
export type EventAction = 'create' | 'alter' | 'cancel';

export interface TallyIntegrationConfig {
  company_name?: string;                  // Tally company name (SVCURRENTCOMPANY)
  sales_ledger_name?: string;             // default 'Sales Account'
  cash_ledger_name?: string;              // default 'Cash'
  bank_ledger_name?: string;              // optional override per-mode
  cgst_ledger_name?: string;              // default 'CGST @9%' (Tally convention varies)
  sgst_ledger_name?: string;              // default 'SGST @9%'
  igst_ledger_name?: string;              // default 'IGST @18%'
  cess_ledger_name?: string;              // default 'Cess'
  credit_note_ledger_name?: string;       // default 'Sales Returns'
  round_off_ledger_name?: string;         // default 'Round Off'
  // Opt-in outbound features (all default off; set from the dashboard's Set up & sync screen).
  sync_orders?: boolean;                  // push approved orders as Sales Orders
  auto_create_ledgers?: boolean;          // push new distributors as Sundry Debtor ledgers
  auto_create_stock_items?: boolean;      // push new products as stock items
  /** Tally voucher type names, for companies with their own (e.g. "Sales-Seeds"). Defaults: Sales / Sales Order / Receipt / Credit Note. */
  sales_voucher_type?: string;
  sales_order_voucher_type?: string;
  receipt_voucher_type?: string;
  credit_note_voucher_type?: string;
  /** Which orders become Sales Orders: 'approved' (default) or every order once 'placed'. */
  order_sync_trigger?: 'approved' | 'placed';
  /** Stock items go under a stock group named after the product category (default on). */
  use_stock_groups?: boolean;
  /** Taxability recorded for a 0% GST product (default 'Exempt'; seeds are exempt). */
  zero_rate_taxability?: 'Exempt' | 'Nil Rated';
  /** Push CRM won deals to Tally as Sales Vouchers (ledger-only; see tally.crmMapper.ts). Default off. */
  sync_crm_deals?: boolean;
}

interface IntegrationRow {
  id: string;
  org_id: string;
  config: TallyIntegrationConfig;
}

// ── Ledger-name resolution ─────────────────────────────────────────────────────────────

/**
 * Look up the Tally ledger name for a distributor. Priority:
 *   1. distribution_external_party_map.external_name (admin override)
 *   2. distribution_tally_masters (ledger matched/imported via master pull)
 *   3. distributors.tally_ledger_name (admin override on distributor row)
 *   4. distributors.legal_name (sensible default)
 */
export async function partyLedger(integration_id: string, distributor_id: string): Promise<string> {
  const { data: mapping } = await supabaseAdmin
    .from('distribution_external_party_map')
    .select('external_name')
    .eq('integration_id', integration_id)
    .eq('ref_table', 'distributors')
    .eq('ref_id', distributor_id)
    .maybeSingle();
  if (mapping?.external_name) return mapping.external_name as string;

  // Ledger matched/imported through the Tally master-pull (exact Tally spelling).
  const { data: pulled } = await supabaseAdmin
    .from('distribution_tally_masters')
    .select('name')
    .eq('integration_id', integration_id)
    .eq('kind', 'party')
    .eq('matched_ref_id', distributor_id)
    .in('status', ['matched', 'imported'])
    .limit(1)
    .maybeSingle();
  if (pulled?.name) return pulled.name as string;

  const { data: dist } = await supabaseAdmin
    .from('distributors')
    .select('tally_ledger_name, legal_name, name')
    .eq('id', distributor_id)
    .maybeSingle();
  return (dist?.tally_ledger_name as string | null)
    ?? (dist?.legal_name as string | null)
    ?? (dist?.name as string | null)
    ?? `Unknown Party (${distributor_id.slice(0, 8)})`;
}

const nonBlank = (v: string | undefined, d: string) => (typeof v === 'string' && v.trim() ? v.trim() : d);

/**
 * A GST / cess ledger left blank means "not used" (a company selling only exempt goods, e.g. seeds,
 * has none). Posting tax to a blank ledger is refused with a clear message instead of a Tally error.
 */
function taxLedger(name: string, value: number, label: string): string {
  if (!value) return '';
  if (!name.trim()) throw new Error(`${label} carries tax but no Tally ledger is set for it. Set it under Tally ledgers & voucher types.`);
  return name;
}

/** Default ledger-name resolver with per-integration config override. */
export function defaults(cfg: TallyIntegrationConfig) {
  return {
    sales:        cfg.sales_ledger_name        ?? 'Sales Account',
    cash:         cfg.cash_ledger_name         ?? 'Cash',
    bank:         cfg.bank_ledger_name         ?? 'Bank',
    cgst:         cfg.cgst_ledger_name         ?? 'CGST',
    sgst:         cfg.sgst_ledger_name         ?? 'SGST',
    igst:         cfg.igst_ledger_name         ?? 'IGST',
    cess:         cfg.cess_ledger_name         ?? 'Cess',
    credit_note:  cfg.credit_note_ledger_name  ?? 'Sales Returns',
    round_off:    cfg.round_off_ledger_name    ?? 'Round Off',
    vt_sales:       nonBlank(cfg.sales_voucher_type, 'Sales'),
    vt_sales_order: nonBlank(cfg.sales_order_voucher_type, 'Sales Order'),
    vt_receipt:     nonBlank(cfg.receipt_voucher_type, 'Receipt'),
    vt_credit_note: nonBlank(cfg.credit_note_voucher_type, 'Credit Note'),
  };
}

// ── Stock item resolution ────────────────────────────────────────────────────────────────────
/**
 * Map sku_id -> the exact Tally stock item name + unit, for products linked through "Pull from
 * Tally" (distribution_tally_masters, status matched/imported). Products without a pulled link
 * are deliberately absent: we never guess a stock item name Tally may not have.
 */
export async function resolveStockNames(integration_id: string, skuIds: string[]): Promise<Map<string, StockName>> {
  const out = new Map<string, StockName>();
  if (skuIds.length === 0) return out;
  const { data } = await supabaseAdmin
    .from('distribution_tally_masters')
    .select('name, data, matched_ref_id')
    .eq('integration_id', integration_id)
    .eq('kind', 'stock_item')
    .in('status', ['matched', 'imported'])
    .in('matched_ref_id', skuIds);
  for (const m of (data as Array<{ name: string; data: Record<string, unknown> | null; matched_ref_id: string }> | null) ?? []) {
    const unit = String(m.data?.unit ?? '').trim();
    if (m.matched_ref_id && unit) out.set(m.matched_ref_id, { name: m.name, unit });
  }
  // Products Kinematic itself created in Tally (a synced stock-item push) are linked too: we know
  // the exact name and unit we sent, so orders and invoices can use them without a manual pull.
  const rest = skuIds.filter(id => !out.has(id));
  if (rest.length > 0) {
    const { data: pushed } = await supabaseAdmin.from('distribution_integration_events')
      .select('ref_id').eq('integration_id', integration_id).eq('ref_table', 'skus')
      .eq('kind', 'master_stock_item').eq('status', 'synced').in('ref_id', rest);
    const pushedIds = ((pushed ?? []) as Array<{ ref_id: string }>).map(r => r.ref_id);
    if (pushedIds.length > 0) {
      const [{ data: skus }, { data: exts }] = await Promise.all([
        supabaseAdmin.from('skus').select('id, name, unit, tally_stock_item_name').in('id', pushedIds),
        supabaseAdmin.from('product_distribution_ext').select('sku_id, uom').in('sku_id', pushedIds),
      ]);
      const uomBy = new Map(((exts ?? []) as Array<{ sku_id: string; uom: string | null }>).map(e => [e.sku_id, e.uom]));
      for (const k of (skus ?? []) as Array<{ id: string; name: string; unit: string | null; tally_stock_item_name: string | null }>) {
        const name = (k.tally_stock_item_name || k.name || '').trim();
        out.set(k.id, { name, unit: stockUnit(k.unit, uomBy.get(k.id)) });
      }
    }
  }
  return out;
}

/** The unit a product is pushed with (and therefore known by in Tally). */
export function stockUnit(skuUnit: string | null | undefined, extUom: string | null | undefined): string {
  return (String(skuUnit ?? '').trim() || String(extUom ?? '').trim() || 'Nos');
}

// ── Cancel / alter by voucher number ─────────────────────────────────────────────────────────
/**
 * Cancel a voucher Kinematic pushed earlier. Tally finds it by type + date + voucher number: the
 * number Tally reported back (status pull) when known, else the Kinematic document number we sent.
 * A cancelled voucher stays in Tally's day book marked cancelled, with no accounting effect.
 */
export function cancelVoucherXml(vchType: string, voucherNo: string, dateIso: string | null | undefined, narration: string): string {
  return `          <VOUCHER DATE="${xmlEscape(tallyAttrDate(dateIso))}" TAGNAME="Voucher Number" TAGVALUE="${xmlEscape(voucherNo)}" VCHTYPE="${xmlEscape(vchType)}" ACTION="Cancel">
            <NARRATION>${xmlEscape(narration)}</NARRATION>
          </VOUCHER>`;
}

/** Opening tag of a voucher: Create carries our REMOTEID; Alter finds the existing voucher by number. */
function voucherOpen(action: EventAction, vchType: string, remoteId: string, voucherNo: string, dateIso: string | null | undefined): string {
  if (action === 'alter') {
    return `<VOUCHER DATE="${xmlEscape(tallyAttrDate(dateIso))}" TAGNAME="Voucher Number" TAGVALUE="${xmlEscape(voucherNo)}" VCHTYPE="${xmlEscape(vchType)}" ACTION="Alter">`;
  }
  return `<VOUCHER REMOTEID="${xmlEscape(remoteId)}" VCHTYPE="${xmlEscape(vchType)}" ACTION="Create">`;
}

/** Totals check before anything is posted: taxable + taxes + round-off must equal the grand total. */
export function checkTotals(label: string, t: { taxable_value?: unknown; cgst?: unknown; sgst?: unknown; igst?: unknown; cess?: unknown; round_off?: unknown; grand_total?: unknown }): void {
  const n = (v: unknown) => Number(v ?? 0) || 0;
  const sum = n(t.taxable_value) + n(t.cgst) + n(t.sgst) + n(t.igst) + n(t.cess) + n(t.round_off);
  const diff = Math.round((sum - n(t.grand_total)) * 100) / 100;
  if (Math.abs(diff) > 0.05) {
    throw new Error(`${label} not sent: taxable value + GST + round-off (${amt(sum)}) does not match the total (${amt(n(t.grand_total))}). Correct the document in Kinematic.`);
  }
}

// ── Render: invoice → Sales Voucher ─────────────────────────────────────────────────────────
export async function renderInvoice(integration: IntegrationRow, invoice_id: string, action: EventAction = 'create'): Promise<string> {
  const cfg = defaults(integration.config ?? {});
  const company = integration.config?.company_name ?? 'Default Company';

  const { data: inv } = await supabaseAdmin.from('invoices')
    .select('id, invoice_no, distributor_id, issued_at, irn, eway_bill_no, is_reverse_charge, taxable_value, cgst, sgst, igst, cess, round_off, grand_total')
    .eq('id', invoice_id).maybeSingle();
  if (!inv) throw new Error(`invoice ${invoice_id} not found`);

  if (action === 'cancel') {
    const no = (await tallyVoucherNo('invoices', invoice_id)) || (inv.invoice_no as string);
    return envelope(company, cancelVoucherXml(cfg.vt_sales, no, inv.issued_at as string, `Invoice ${inv.invoice_no} cancelled in Kinematic`));
  }
  checkTotals(`Invoice ${inv.invoice_no}`, inv);

  const party = await partyLedger(integration.id, inv.distributor_id as string);
  const date = tallyDate(inv.issued_at as string);
  const remoteId = `KIN-INV-${inv.id}`;

  // Build ledger entry list. Tally convention:
  //   Party (Sundry Debtors): DR — ISDEEMEDPOSITIVE=Yes, AMOUNT=negative-grand-total
  //   Sales:                  CR — ISDEEMEDPOSITIVE=No,  AMOUNT=positive-taxable
  //   CGST/SGST/IGST/Cess:    CR — ISDEEMEDPOSITIVE=No,  AMOUNT=positive
  //   Round off:              CR — sign depends on direction
  // Item invoice: when every line resolves to a stock item pulled from Tally (and the lines add up),
  // the sales amount rides on the inventory lines (their accounting allocation) so stock moves in Tally.
  // Otherwise the voucher stays ledger-only exactly as before.
  const { data: itemRows } = await supabaseAdmin.from('invoice_items')
    .select('sku_id, qty, unit_price, taxable_value, is_free_good, uom').eq('invoice_id', invoice_id).order('line_no');
  const lineItems = (itemRows as LineItem[] | null) ?? [];
  const stockNames = await resolveStockNames(integration.id, Array.from(new Set(lineItems.map(i => i.sku_id))));
  const inventory = buildInventoryLines(lineItems, stockNames, cfg.sales, Number(inv.taxable_value));

  const entries: string[] = [];

  // Party
  entries.push(`          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>${xmlEscape(party)}</LEDGERNAME>
            <ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>
            <AMOUNT>-${amt(inv.grand_total)}</AMOUNT>
          </ALLLEDGERENTRIES.LIST>`);

  // Sales (ledger-only mode)
  if (!inventory && Number(inv.taxable_value) > 0) {
    entries.push(`          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>${xmlEscape(cfg.sales)}</LEDGERNAME>
            <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
            <AMOUNT>${amt(inv.taxable_value)}</AMOUNT>
          </ALLLEDGERENTRIES.LIST>`);
  }

  // Taxes
  const tax = (ledgerName: string, value: number) => {
    if (!value || value === 0) return;
    const name = taxLedger(ledgerName, value, `Invoice ${inv.invoice_no}`);
    entries.push(`          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>${xmlEscape(name)}</LEDGERNAME>
            <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
            <AMOUNT>${amt(value)}</AMOUNT>
          </ALLLEDGERENTRIES.LIST>`);
  };
  tax(cfg.cgst, Number(inv.cgst));
  tax(cfg.sgst, Number(inv.sgst));
  tax(cfg.igst, Number(inv.igst));
  tax(cfg.cess, Number(inv.cess));

  // Round off (Tally accepts signed amounts here; CR positive, DR negative)
  if (Number(inv.round_off) !== 0) {
    entries.push(`          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>${xmlEscape(cfg.round_off)}</LEDGERNAME>
            <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
            <AMOUNT>${amt(inv.round_off)}</AMOUNT>
          </ALLLEDGERENTRIES.LIST>`);
  }

  const voucher = `          <VOUCHER REMOTEID="${xmlEscape(remoteId)}" VCHTYPE="${xmlEscape(cfg.vt_sales)}" ACTION="Create">
            <DATE>${date}</DATE>
            <NARRATION>Invoice ${xmlEscape(inv.invoice_no)}${inv.irn ? ` · IRN ${xmlEscape(inv.irn)}` : ''}${inv.eway_bill_no ? ` · E-way ${xmlEscape(inv.eway_bill_no)}` : ''}${inv.is_reverse_charge ? ' · Reverse charge' : ''}</NARRATION>
            <VOUCHERTYPENAME>${xmlEscape(cfg.vt_sales)}</VOUCHERTYPENAME>
            <VOUCHERNUMBER>${xmlEscape(inv.invoice_no)}</VOUCHERNUMBER>
            <PARTYLEDGERNAME>${xmlEscape(party)}</PARTYLEDGERNAME>
            <REFERENCE>${xmlEscape(inv.invoice_no)}</REFERENCE>${inventory ? `
            <ISINVOICE>Yes</ISINVOICE>` : ''}
${entries.join('\n')}${inventory ? `\n${inventory.xml}` : ''}
          </VOUCHER>`;

  return envelope(company, voucher);
}

// ── Payment bill allocations (pure; exported for tests) ──────────────────────────────────────
export interface PaymentAllocationEntry {
  invoice_id?: string;
  invoice_no?: string | null;
  amount?: number;
}

/**
 * BILLALLOCATIONS.LIST XML for a Receipt voucher.
 *
 *   - Each entry becomes an "Agst Ref" row named by its invoice_no; when the entry
 *     has none, `invoiceNoById` (resolved from invoice_id) supplies it.
 *   - Entries with no resolvable invoice number, and any part of the payment
 *     amount not covered by the entries, are emitted as ONE "On Account" row so
 *     the allocations sum to the voucher amount (an empty <NAME/> is never emitted).
 *   - No entries at all => a single On Account row for the full amount (legacy).
 */
export function buildPaymentBillAllocations(
  apps: PaymentAllocationEntry[],
  paymentAmount: number,
  invoiceNoById: Map<string, string> = new Map(),
): string {
  const rows: string[] = [];
  let allocated = 0;
  for (const a of apps ?? []) {
    const amount = Number(a?.amount ?? 0);
    if (!(amount > 0)) continue;
    const name = String(a?.invoice_no ?? '').trim() || (a?.invoice_id ? invoiceNoById.get(a.invoice_id) ?? '' : '');
    if (!name) continue;                       // unresolved -> falls into the On Account remainder
    allocated += amount;
    rows.push(`              <BILLALLOCATIONS.LIST>
                <NAME>${xmlEscape(name)}</NAME>
                <BILLTYPE>Agst Ref</BILLTYPE>
                <AMOUNT>${amt(amount)}</AMOUNT>
              </BILLALLOCATIONS.LIST>`);
  }
  const remainder = Math.round((Number(paymentAmount ?? 0) - allocated) * 100) / 100;
  if (rows.length === 0 || remainder > 0.005) {
    rows.push(`              <BILLALLOCATIONS.LIST>
                <NAME>On Account</NAME>
                <BILLTYPE>On Account</BILLTYPE>
                <AMOUNT>${amt(rows.length === 0 ? paymentAmount : remainder)}</AMOUNT>
              </BILLALLOCATIONS.LIST>`);
  }
  return rows.join('\n');
}

// ── Render: payment → Receipt Voucher ─────────────────────────────────────────────────────────
export async function renderPayment(integration: IntegrationRow, payment_id: string, action: EventAction = 'create'): Promise<string> {
  const cfg = defaults(integration.config ?? {});
  const company = integration.config?.company_name ?? 'Default Company';

  const { data: p } = await supabaseAdmin.from('payments')
    .select('id, payment_no, distributor_id, mode, amount, reference, received_at, applied_to_invoices, status')
    .eq('id', payment_id).maybeSingle();
  if (!p) throw new Error(`payment ${payment_id} not found`);

  if (action === 'cancel') {
    const no = (await tallyVoucherNo('payments', payment_id)) || (p.payment_no as string);
    const why = p.status === 'bounced' ? 'bounced' : 'cancelled';
    return envelope(company, cancelVoucherXml(cfg.vt_receipt, no, p.received_at as string, `Payment ${p.payment_no} ${why} in Kinematic`));
  }

  const party = await partyLedger(integration.id, p.distributor_id as string);
  const date = tallyDate(p.received_at as string);
  const remoteId = `KIN-PAY-${p.id}`;

  // Bank vs Cash ledger based on payment mode.
  const debitLedger = p.mode === 'cash' ? cfg.cash : cfg.bank;

  // Bill allocations — if the payment row carries `applied_to_invoices`,
  // emit one BILLALLOCATIONS row per invoice. Older rows (and rows written by
  // clients that only sent invoice_id) have no `invoice_no` on the entry, so it
  // is resolved from the invoices table by invoice_id; an entry whose invoice
  // can't be resolved, plus any unallocated remainder, goes On Account so the
  // allocations always add up to the party credit.
  const apps: PaymentAllocationEntry[] = Array.isArray(p.applied_to_invoices) ? (p.applied_to_invoices as PaymentAllocationEntry[]) : [];
  const missingIds = Array.from(new Set(
    apps.filter(a => a && a.invoice_id && !String(a.invoice_no ?? '').trim()).map(a => a.invoice_id as string),
  ));
  const invoiceNoById = new Map<string, string>();
  if (missingIds.length > 0) {
    const { data: invRows } = await supabaseAdmin.from('invoices')
      .select('id, invoice_no').eq('org_id', integration.org_id).in('id', missingIds);
    for (const r of (invRows as Array<{ id: string; invoice_no: string | null }> | null) ?? []) {
      if (r.invoice_no) invoiceNoById.set(r.id, r.invoice_no);
    }
  }
  const billAllocations = buildPaymentBillAllocations(apps, Number(p.amount), invoiceNoById);

  const voucher = `          <VOUCHER REMOTEID="${xmlEscape(remoteId)}" VCHTYPE="${xmlEscape(cfg.vt_receipt)}" ACTION="Create">
            <DATE>${date}</DATE>
            <NARRATION>Payment ${xmlEscape(p.payment_no)} · ${xmlEscape(paymentModeLabel(p.mode as string))}${p.reference ? ` · ${p.mode === 'cheque' ? 'Cheque no' : 'UTR/Ref'} ${xmlEscape(p.reference)}` : ''}</NARRATION>
            <VOUCHERTYPENAME>${xmlEscape(cfg.vt_receipt)}</VOUCHERTYPENAME>
            <VOUCHERNUMBER>${xmlEscape(p.payment_no)}</VOUCHERNUMBER>
            <REFERENCE>${xmlEscape(p.reference ?? p.payment_no)}</REFERENCE>
            <ALLLEDGERENTRIES.LIST>
              <LEDGERNAME>${xmlEscape(debitLedger)}</LEDGERNAME>
              <ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>
              <AMOUNT>-${amt(p.amount)}</AMOUNT>
            </ALLLEDGERENTRIES.LIST>
            <ALLLEDGERENTRIES.LIST>
              <LEDGERNAME>${xmlEscape(party)}</LEDGERNAME>
              <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
              <AMOUNT>${amt(p.amount)}</AMOUNT>
${billAllocations}
            </ALLLEDGERENTRIES.LIST>
          </VOUCHER>`;

  return envelope(company, voucher);
}

// ── Render: return → Credit Note ─────────────────────────────────────────────────────────────
export async function renderReturn(integration: IntegrationRow, return_id: string, action: EventAction = 'create'): Promise<string> {
  const cfg = defaults(integration.config ?? {});
  const company = integration.config?.company_name ?? 'Default Company';

  const { data: r } = await supabaseAdmin.from('returns')
    .select('id, return_no, distributor_id, original_invoice_id, reason_code, total_value, cgst, sgst, igst, cess, created_at')
    .eq('id', return_id).maybeSingle();
  if (!r) throw new Error(`return ${return_id} not found`);

  if (action === 'cancel') {
    const no = (await tallyVoucherNo('returns', return_id)) || (r.return_no as string);
    return envelope(company, cancelVoucherXml(cfg.vt_credit_note, no, r.created_at as string, `Return ${r.return_no} cancelled in Kinematic`));
  }
  if (!(Number(r.total_value) > 0)) throw new Error(`Return ${r.return_no} not sent: its value is zero.`);

  // Original invoice number for the BILLALLOCATIONS reference.
  let originalInvoiceNo = '';
  if (r.original_invoice_id) {
    const { data: orig } = await supabaseAdmin.from('invoices')
      .select('invoice_no').eq('id', r.original_invoice_id).maybeSingle();
    originalInvoiceNo = (orig?.invoice_no as string | undefined) ?? '';
  }

  const party = await partyLedger(integration.id, r.distributor_id as string);
  const date = tallyDate(r.created_at as string);
  const remoteId = `KIN-RET-${r.id}`;

  // Credit Note: sales-returns DEBITED, party CREDITED.
  const taxableValue = Number(r.total_value)
    - Number(r.cgst ?? 0) - Number(r.sgst ?? 0) - Number(r.igst ?? 0) - Number(r.cess ?? 0);

  const entries: string[] = [];
  // Sales Returns debit
  if (taxableValue > 0) {
    entries.push(`            <ALLLEDGERENTRIES.LIST>
              <LEDGERNAME>${xmlEscape(cfg.credit_note)}</LEDGERNAME>
              <ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>
              <AMOUNT>-${amt(taxableValue)}</AMOUNT>
            </ALLLEDGERENTRIES.LIST>`);
  }
  // GST debits (reverse the original output tax)
  const taxDebit = (ledgerName: string, value: number) => {
    if (!value || value === 0) return;
    const name = taxLedger(ledgerName, value, `Return ${r.return_no}`);
    entries.push(`            <ALLLEDGERENTRIES.LIST>
              <LEDGERNAME>${xmlEscape(name)}</LEDGERNAME>
              <ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>
              <AMOUNT>-${amt(value)}</AMOUNT>
            </ALLLEDGERENTRIES.LIST>`);
  };
  taxDebit(cfg.cgst, Number(r.cgst));
  taxDebit(cfg.sgst, Number(r.sgst));
  taxDebit(cfg.igst, Number(r.igst));
  taxDebit(cfg.cess, Number(r.cess));

  // Party credit
  const billAllocations = originalInvoiceNo
    ? `              <BILLALLOCATIONS.LIST>
                <NAME>${xmlEscape(originalInvoiceNo)}</NAME>
                <BILLTYPE>Agst Ref</BILLTYPE>
                <AMOUNT>${amt(r.total_value)}</AMOUNT>
              </BILLALLOCATIONS.LIST>`
    : `              <BILLALLOCATIONS.LIST>
                <NAME>On Account</NAME>
                <BILLTYPE>On Account</BILLTYPE>
                <AMOUNT>${amt(r.total_value)}</AMOUNT>
              </BILLALLOCATIONS.LIST>`;

  entries.push(`            <ALLLEDGERENTRIES.LIST>
              <LEDGERNAME>${xmlEscape(party)}</LEDGERNAME>
              <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
              <AMOUNT>${amt(r.total_value)}</AMOUNT>
${billAllocations}
            </ALLLEDGERENTRIES.LIST>`);

  const voucher = `          <VOUCHER REMOTEID="${xmlEscape(remoteId)}" VCHTYPE="${xmlEscape(cfg.vt_credit_note)}" ACTION="Create">
            <DATE>${date}</DATE>
            <NARRATION>Return ${xmlEscape(r.return_no)}${r.reason_code ? ` · ${xmlEscape(r.reason_code)}` : ''}${originalInvoiceNo ? ` · against ${xmlEscape(originalInvoiceNo)}` : ''}</NARRATION>
            <VOUCHERTYPENAME>${xmlEscape(cfg.vt_credit_note)}</VOUCHERTYPENAME>
            <VOUCHERNUMBER>${xmlEscape(r.return_no)}</VOUCHERNUMBER>
            <PARTYLEDGERNAME>${xmlEscape(party)}</PARTYLEDGERNAME>
            <REFERENCE>${xmlEscape(originalInvoiceNo || r.return_no)}</REFERENCE>
${entries.join('\n')}
          </VOUCHER>`;

  return envelope(company, voucher);
}

// ── Render: order → Sales Order ──────────────────────────────────────────────────────────────
/**
 * Sales Order voucher: items with list rate, item/scheme discount % and free goods, plus the GST
 * ledgers (CGST/SGST or IGST, cess) and round-off, so the order total in Tally matches Kinematic.
 * Every line must be linked to a Tally stock item (pulled from Tally, or created by Kinematic's
 * product push); otherwise a clear error names the products to link.
 *   alter  -> the order was edited in Kinematic after it was sent: Tally's voucher is updated.
 *   cancel -> the order was cancelled in Kinematic: Tally's voucher is cancelled.
 */
export async function renderOrder(integration: IntegrationRow, order_id: string, action: EventAction = 'create'): Promise<string> {
  const cfg = defaults(integration.config ?? {});
  const company = integration.config?.company_name ?? 'Default Company';

  const { data: o } = await supabaseAdmin.from('orders')
    .select('id, order_no, distributor_id, placed_at, taxable_value, cgst, sgst, igst, cess, round_off, grand_total, notes')
    .eq('id', order_id).maybeSingle();
  if (!o) throw new Error(`order ${order_id} not found`);
  const tallyNo = action === 'create' ? null : await tallyVoucherNo('orders', order_id);
  const voucherNo = tallyNo || (o.order_no as string);

  if (action === 'cancel') {
    return envelope(company, cancelVoucherXml(cfg.vt_sales_order, voucherNo, o.placed_at as string, `Order ${o.order_no} cancelled in Kinematic`));
  }
  checkTotals(`Order ${o.order_no}`, o);

  const { data: itemRows } = await supabaseAdmin.from('order_items')
    .select('sku_id, sku_name, sku_code, qty, unit_price, discount_pct, discount_amt, taxable_value, is_free_good, uom').eq('order_id', order_id).order('line_no');
  const items = (itemRows as Array<OrderLineItem & { sku_name?: string | null; sku_code?: string | null }> | null) ?? [];
  const names = await resolveStockNames(integration.id, Array.from(new Set(items.map(i => i.sku_id))));
  const date = tallyDate(o.placed_at as string);
  const lines = buildOrderInventoryLines(items, names, cfg.sales, Number(o.taxable_value), () => `
            <BATCHALLOCATIONS.LIST>
              <GODOWNNAME>Main Location</GODOWNNAME>
              <BATCHNAME>Primary Batch</BATCHNAME>
              <ORDERNO>${xmlEscape(o.order_no)}</ORDERNO>
              <TRACKINGNUMBER>Not Applicable</TRACKINGNUMBER>
              <ORDERDUEDATE>${date}</ORDERDUEDATE>
            </BATCHALLOCATIONS.LIST>`);
  if (!lines) {
    const missing = unresolvedLines(items, names);
    throw new Error(missing.length
      ? `Sales order not sent: these products are not in Tally yet: ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? '…' : ''}. Use "Send all products to Tally" or "Pull from Tally" in Set up & sync.`
      : 'Sales order not sent: its lines do not add up to the order total.');
  }

  const party = await partyLedger(integration.id, o.distributor_id as string);
  const ledger = (name: string, value: number) => (!value ? '' : `
            <ALLLEDGERENTRIES.LIST>
              <LEDGERNAME>${xmlEscape(name === cfg.round_off ? name : taxLedger(name, value, `Order ${o.order_no}`))}</LEDGERNAME>
              <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
              <AMOUNT>${amt(value)}</AMOUNT>
            </ALLLEDGERENTRIES.LIST>`);
  const voucher = `          ${voucherOpen(action, cfg.vt_sales_order, `KIN-ORD-${o.id}`, voucherNo, o.placed_at as string)}
            <DATE>${date}</DATE>
            <NARRATION>Order ${xmlEscape(o.order_no)}${o.notes ? ` · ${xmlEscape(o.notes)}` : ''}</NARRATION>
            <VOUCHERTYPENAME>${xmlEscape(cfg.vt_sales_order)}</VOUCHERTYPENAME>
            <VOUCHERNUMBER>${xmlEscape(voucherNo)}</VOUCHERNUMBER>
            <PARTYLEDGERNAME>${xmlEscape(party)}</PARTYLEDGERNAME>
            <REFERENCE>${xmlEscape(o.order_no)}</REFERENCE>
            <ISINVOICE>No</ISINVOICE>
            <ALLLEDGERENTRIES.LIST>
              <LEDGERNAME>${xmlEscape(party)}</LEDGERNAME>
              <ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>
              <AMOUNT>-${amt(o.grand_total)}</AMOUNT>
            </ALLLEDGERENTRIES.LIST>${ledger(cfg.cgst, Number(o.cgst))}${ledger(cfg.sgst, Number(o.sgst))}${ledger(cfg.igst, Number(o.igst))}${ledger(cfg.cess, Number(o.cess))}${ledger(cfg.round_off, Number(o.round_off))}
${lines.xml}
          </VOUCHER>`;
  return envelope(company, voucher);
}

// ── Render: dealer → Sundry Debtor ledger (Create for new, Alter for an edit) ──────────────────
export async function renderMasterLedger(integration: IntegrationRow, distributor_id: string, action: 'Create' | 'Alter' = 'Create'): Promise<string> {
  const company = integration.config?.company_name ?? 'Default Company';
  const { data: d } = await supabaseAdmin.from('distributors')
    .select('name, code, pan, legal_name, gstin, state_code, address, contact_mobile, email, credit_limit, payment_terms_days')
    .eq('id', distributor_id).maybeSingle();
  if (!d) throw new Error(`distributor ${distributor_id} not found`);
  // Same name the vouchers will use for this dealer, so invoices find the ledger we create.
  const ledgerName = await partyLedger(integration.id, distributor_id);
  return envelope(company, buildDistributorLedger(d as never, ledgerName, action), 'All Masters');
}

// ── Render: product → stock item (Create for new, Alter for an edit) ────────────────────────
export async function renderMasterStockItem(integration: IntegrationRow, sku_id: string, action: 'Create' | 'Alter' = 'Create'): Promise<string> {
  const company = integration.config?.company_name ?? 'Default Company';
  const { data: k } = await supabaseAdmin.from('skus')
    .select('id, org_id, client_id, name, sku_code, category, unit, price, tally_stock_item_name').eq('id', sku_id).maybeSingle();
  if (!k) throw new Error(`sku ${sku_id} not found`);
  const { data: ext } = await supabaseAdmin.from('product_distribution_ext')
    .select('hsn_code, gst_rate, cess_rate, uom, mrp').eq('sku_id', sku_id).maybeSingle();
  const itemName = ((k.tally_stock_item_name as string | null) || (k.name as string)).trim();
  const sellingRate = await sellingRateFor(k as { id: string; org_id: string; client_id: string | null; price: number | null }, ext as { mrp?: number | null } | null);
  return envelope(company, buildStockItem({
    name: k.name as string,
    sku_code: k.sku_code as string | null,
    category: k.category as string | null,
    unit: stockUnit(k.unit as string | null, (ext as { uom?: string | null } | null)?.uom),
    hsn_code: (ext as { hsn_code?: string | null } | null)?.hsn_code ?? null,
    gst_rate: (ext as { gst_rate?: number | null } | null)?.gst_rate ?? 0,
    cess_rate: (ext as { cess_rate?: number | null } | null)?.cess_rate ?? 0,
    selling_rate: sellingRate,
  }, itemName, {
    action,
    useStockGroup: integration.config?.use_stock_groups !== false,
    zeroRateTaxability: integration.config?.zero_rate_taxability === 'Nil Rated' ? 'Nil Rated' : 'Exempt',
  }), 'All Masters');
}

/**
 * Selling rate pushed as Tally's standard selling price: the product's price on the newest active
 * price list of its company (the rate dealers are billed at), else the product price, else MRP.
 */
export async function sellingRateFor(k: { id: string; org_id: string; client_id: string | null; price?: number | null }, ext: { mrp?: number | null } | null): Promise<number> {
  const { data } = await supabaseAdmin.from('price_list_items')
    .select('base_price, price_lists!inner(org_id, client_id, is_active, updated_at)')
    .eq('sku_id', k.id).eq('price_lists.org_id', k.org_id).eq('price_lists.is_active', true).limit(50);
  const rows = ((data ?? []) as unknown as Array<{ base_price: number | string | null; price_lists: { client_id: string | null; updated_at: string | null } | null }>)
    .filter(r => Number(r.base_price) > 0 && (!k.client_id || !r.price_lists?.client_id || r.price_lists.client_id === k.client_id))
    .sort((a, b) => String(b.price_lists?.updated_at ?? '').localeCompare(String(a.price_lists?.updated_at ?? '')));
  if (rows.length > 0) return Number(rows[0].base_price);
  if (Number(k.price) > 0) return Number(k.price);
  return Number(ext?.mrp ?? 0) || 0;
}

/** Voucher number Tally reported for a document (status pull), if any; '' when unknown or the column is missing. */
async function tallyVoucherNo(table: 'orders' | 'invoices' | 'returns' | 'payments', id: string): Promise<string> {
  const { data, error } = await supabaseAdmin.from(table).select('tally_voucher_no').eq('id', id).maybeSingle();
  if (error || !data) return '';
  return String((data as { tally_voucher_no?: string | null }).tally_voucher_no ?? '').trim();
}

const PAYMENT_MODE_LABEL: Record<string, string> = { cash: 'Cash', upi: 'UPI', cheque: 'Cheque', neft: 'NEFT', rtgs: 'RTGS', imps: 'IMPS', card: 'Card', bank_transfer: 'Bank transfer', credit_note: 'Credit note' };
export const paymentModeLabel = (mode: string | null | undefined): string => PAYMENT_MODE_LABEL[String(mode ?? '').toLowerCase()] ?? String(mode ?? '');

// ── Dispatcher ────────────────────────────────────────────────────────────────────────────────
export async function renderTallyXml(
  integration: IntegrationRow,
  kind: EventKind,
  ref_id: string,
  action: EventAction = 'create',
): Promise<string> {
  if (kind === 'invoice')  return renderInvoice(integration, ref_id, action);
  if (kind === 'payment')  return renderPayment(integration, ref_id, action);
  if (kind === 'return' || kind === 'credit_note') return renderReturn(integration, ref_id, action);
  if (kind === 'order')              return renderOrder(integration, ref_id, action);
  if (kind === 'master_ledger')         return renderMasterLedger(integration, ref_id, action === 'alter' ? 'Alter' : 'Create');
  if (kind === 'master_ledger_update')  return renderMasterLedger(integration, ref_id, 'Alter');
  if (kind === 'master_stock_item')  return renderMasterStockItem(integration, ref_id, action === 'alter' ? 'Alter' : 'Create');
  if (kind === 'crm_invoice')        return renderCrmInvoice(integration, ref_id, action);
  throw new Error(`Unsupported Tally event kind: ${kind}`);
}
