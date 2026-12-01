/**
 * Pure builders for the item-level parts of Tally XML: inventory lines on Sales /
 * Sales Order vouchers, and master create messages for dealers (ledgers) and
 * products (stock items). No I/O so they are unit-testable.
 */
import { xmlEscape, amt } from './tally.xml';

export interface LineItem {
  sku_id: string;
  qty: number | string;
  unit_price?: number | string;
  taxable_value?: number | string;
  is_free_good?: boolean | null;
  uom?: string | null;
}
export interface StockName { name: string; unit: string }

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Inventory lines for an item-invoice. Returns null (=> caller falls back to the
 * ledger-only voucher) unless EVERY line resolves to a pulled Tally stock item with a
 * known unit AND the lines add up to `expectedTaxable` (within 5 paise), because a
 * voucher whose lines don't match its ledger totals is rejected by Tally.
 */
export function buildInventoryLines(
  items: LineItem[],
  names: Map<string, StockName>,
  salesLedger: string,
  expectedTaxable: number,
  extraPerLine: (item: LineItem) => string = () => '',
): { xml: string; total: number } | null {
  if (!items || items.length === 0) return null;
  let total = 0;
  const parts: string[] = [];
  for (const it of items) {
    const sn = names.get(it.sku_id);
    const qty = Number(it.qty);
    if (!sn || !sn.unit || !(qty > 0)) return null;
    const taxable = it.is_free_good ? 0 : Number(it.taxable_value ?? 0);
    total += taxable;
    const rate = qty > 0 ? Math.round((taxable / qty) * 10000) / 10000 : 0;
    parts.push(`          <ALLINVENTORYENTRIES.LIST>
            <STOCKITEMNAME>${xmlEscape(sn.name)}</STOCKITEMNAME>
            <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
            <RATE>${rate}/${xmlEscape(sn.unit)}</RATE>
            <AMOUNT>${amt(taxable)}</AMOUNT>
            <ACTUALQTY> ${qty} ${xmlEscape(sn.unit)}</ACTUALQTY>
            <BILLEDQTY> ${qty} ${xmlEscape(sn.unit)}</BILLEDQTY>${extraPerLine(it)}
            <ACCOUNTINGALLOCATIONS.LIST>
              <LEDGERNAME>${xmlEscape(salesLedger)}</LEDGERNAME>
              <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
              <AMOUNT>${amt(taxable)}</AMOUNT>
            </ACCOUNTINGALLOCATIONS.LIST>
          </ALLINVENTORYENTRIES.LIST>`);
  }
  total = round2(total);
  if (Math.abs(total - round2(Number(expectedTaxable))) > 0.05) return null;
  return { xml: parts.join('\n'), total };
}

/** An order line with the price and discount detail a Sales Order carries. */
export interface OrderLineItem extends LineItem {
  discount_pct?: number | string | null;
  discount_amt?: number | string | null;
}

/**
 * Inventory lines for a Sales Order. Like buildInventoryLines, but each line carries its list
 * RATE and the line's DISCOUNT % (item-wise + scheme discounts), with AMOUNT = the net taxable
 * value Kinematic computed, so Tally shows the same discount the dealer was given. A free good
 * is a zero-value line (rate 0) so its quantity still reaches Tally. Returns null if any line is
 * not linked to a stock item or the lines don't add up to `expectedTaxable`.
 */
export function buildOrderInventoryLines(
  items: OrderLineItem[],
  names: Map<string, StockName>,
  salesLedger: string,
  expectedTaxable: number,
  extraPerLine: (item: OrderLineItem) => string = () => '',
): { xml: string; total: number } | null {
  if (!items || items.length === 0) return null;
  let total = 0;
  const parts: string[] = [];
  for (const it of items) {
    const sn = names.get(it.sku_id);
    const qty = Number(it.qty);
    if (!sn || !sn.unit || !(qty > 0)) return null;
    const free = !!it.is_free_good;
    const taxable = free ? 0 : round2(Number(it.taxable_value ?? 0));
    total += taxable;
    const listRate = free ? 0 : Number(it.unit_price ?? 0);
    const gross = round2(listRate * qty);
    // Discount % that turns gross into the net taxable value (covers item and scheme discounts).
    const discPct = !free && gross > 0 && taxable < gross ? Math.round((1 - taxable / gross) * 10000) / 100 : 0;
    const rate = listRate > 0 ? Math.round(listRate * 10000) / 10000 : (qty > 0 ? Math.round((taxable / qty) * 10000) / 10000 : 0);
    parts.push(`          <ALLINVENTORYENTRIES.LIST>
            <STOCKITEMNAME>${xmlEscape(sn.name)}</STOCKITEMNAME>
            <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
            <RATE>${rate}/${xmlEscape(sn.unit)}</RATE>${discPct > 0 ? `
            <DISCOUNT>${discPct}</DISCOUNT>` : ''}
            <AMOUNT>${amt(taxable)}</AMOUNT>
            <ACTUALQTY> ${qty} ${xmlEscape(sn.unit)}</ACTUALQTY>
            <BILLEDQTY> ${qty} ${xmlEscape(sn.unit)}</BILLEDQTY>${extraPerLine(it)}
            <ACCOUNTINGALLOCATIONS.LIST>
              <LEDGERNAME>${xmlEscape(salesLedger)}</LEDGERNAME>
              <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
              <AMOUNT>${amt(taxable)}</AMOUNT>
            </ACCOUNTINGALLOCATIONS.LIST>
          </ALLINVENTORYENTRIES.LIST>`);
  }
  total = round2(total);
  if (Math.abs(total - round2(Number(expectedTaxable))) > 0.05) return null;
  return { xml: parts.join('\n'), total };
}

/** Lists the lines that could not be resolved to a Tally stock item (for a helpful error). */
export function unresolvedLines(
  items: Array<LineItem & { sku_name?: string | null; sku_code?: string | null }>,
  names: Map<string, StockName>,
): string[] {
  return items.filter(i => !names.get(i.sku_id)?.unit).map(i => i.sku_name || i.sku_code || i.sku_id);
}

// GST state codes -> the state names Tally uses in LEDSTATENAME.
export const GST_STATE_NAMES: Record<string, string> = {
  '01': 'Jammu & Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand',
  '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim',
  '12': 'Arunachal Pradesh', '13': 'Nagaland', '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura',
  '17': 'Meghalaya', '18': 'Assam', '19': 'West Bengal', '20': 'Jharkhand', '21': 'Odisha',
  '22': 'Chhattisgarh', '23': 'Madhya Pradesh', '24': 'Gujarat', '26': 'Dadra & Nagar Haveli and Daman & Diu',
  '27': 'Maharashtra', '29': 'Karnataka', '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu',
  '34': 'Puducherry', '35': 'Andaman & Nicobar Islands', '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh',
};

export interface DistributorForTally {
  name: string; code?: string | null; pan?: string | null; legal_name?: string | null; gstin?: string | null; state_code?: string | null;
  address?: Record<string, unknown> | null; contact_mobile?: string | null; email?: string | null;
  credit_limit?: number | string | null; payment_terms_days?: number | string | null;
}

/**
 * Ledger master (Sundry Debtors) for a Kinematic distributor. `ledgerName` is the
 * exact Tally name. `action` is 'Create' for a new dealer or 'Alter' to push an edit
 * to an existing ledger (same NAME → Tally matches and updates in place; the two-way
 * sync re-pushes as 'Alter' when a linked distributor is edited).
 */
export function buildDistributorLedger(d: DistributorForTally, ledgerName: string, action: 'Create' | 'Alter' = 'Create'): string {
  const gstin = (d.gstin || '').trim().toUpperCase();
  const state = d.state_code ? GST_STATE_NAMES[d.state_code] : undefined;
  const a = (d.address ?? {}) as Record<string, unknown>;
  const addrLines = [a.line1, a.city, a.pincode].map(x => String(x ?? '').trim()).filter(Boolean);
  const days = Number(d.payment_terms_days);
  const limit = Number(d.credit_limit);
  const pan = (d.pan || (gstin.length === 15 ? gstin.slice(2, 12) : '')).trim().toUpperCase();
  const code = (d.code || '').trim();
  return `          <LEDGER NAME="${xmlEscape(ledgerName)}" ACTION="${action}">
            <NAME>${xmlEscape(ledgerName)}</NAME>${aliasList(ledgerName, code)}
            <PARENT>Sundry Debtors</PARENT>
            <ISBILLWISEON>Yes</ISBILLWISEON>
            <MAILINGNAME>${xmlEscape(d.legal_name || ledgerName)}</MAILINGNAME>${addrLines.length ? `
            <ADDRESS.LIST>${addrLines.map(l => `
              <ADDRESS>${xmlEscape(l)}</ADDRESS>`).join('')}
            </ADDRESS.LIST>` : ''}${state ? `
            <LEDSTATENAME>${xmlEscape(state)}</LEDSTATENAME>` : ''}${a.pincode ? `
            <PINCODE>${xmlEscape(a.pincode)}</PINCODE>` : ''}
            <GSTREGISTRATIONTYPE>${gstin ? 'Regular' : 'Unregistered'}</GSTREGISTRATIONTYPE>${gstin ? `
            <PARTYGSTIN>${xmlEscape(gstin)}</PARTYGSTIN>` : ''}${/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan) ? `
            <INCOMETAXNUMBER>${xmlEscape(pan)}</INCOMETAXNUMBER>` : ''}${d.email ? `
            <EMAIL>${xmlEscape(d.email)}</EMAIL>` : ''}${d.contact_mobile ? `
            <LEDGERMOBILE>${xmlEscape(d.contact_mobile)}</LEDGERMOBILE>` : ''}${limit > 0 ? `
            <CREDITLIMIT>${amt(limit)}</CREDITLIMIT>` : ''}${days > 0 ? `
            <BILLCREDITPERIOD>${Math.floor(days)} Days</BILLCREDITPERIOD>` : ''}
          </LEDGER>`;
}

/**
 * The Kinematic code (dealer code / SKU code) as a Tally alias, so the record can be found in Tally
 * by the same code and a second push can never create a look-alike. Skipped when it equals the name.
 */
export function aliasList(name: string, code: string | null | undefined): string {
  const c = String(code ?? '').trim();
  if (!c || c.toLowerCase() === name.trim().toLowerCase()) return '';
  return `
            <LANGUAGENAME.LIST>
              <NAME.LIST TYPE="String">
                <NAME>${xmlEscape(name)}</NAME>
                <NAME>${xmlEscape(c)}</NAME>
              </NAME.LIST>
            </LANGUAGENAME.LIST>`;
}

export interface SkuForTally {
  name: string; sku_code?: string | null; category?: string | null; unit?: string | null;
  hsn_code?: string | null; gst_rate?: number | string | null; cess_rate?: number | string | null;
  selling_rate?: number | string | null;
}

export interface StockItemOptions {
  action?: 'Create' | 'Alter';
  /** Put the item under a stock group named after its category (the group is created if missing). */
  useStockGroup?: boolean;
  /** Taxability Tally records for a 0% product: seeds and most farm inputs are Exempt. */
  zeroRateTaxability?: 'Exempt' | 'Nil Rated';
}

// GST is in force from 1 Jul 2017: details "applicable from" then cover every voucher date.
const GST_FROM = '20170701';

/** GST block of a stock item: HSN + CGST/SGST/IGST (+ cess) rates, or the 0% taxability. */
export function gstDetails(hsn: string, rate: number, cess: number, zeroTaxability: string): string {
  const head = (h: string, r: number) => `
                <RATEDETAILS.LIST>
                  <GSTRATEDUTYHEAD>${h}</GSTRATEDUTYHEAD>
                  <GSTRATEVALUATIONTYPE>Based on Value</GSTRATEVALUATIONTYPE>
                  <GSTRATE>${r}</GSTRATE>
                </RATEDETAILS.LIST>`;
  const taxable = rate > 0;
  const half = Math.round((rate / 2) * 1000) / 1000;
  return `
            <GSTAPPLICABLE>&#4; Applicable</GSTAPPLICABLE>
            <GSTDETAILS.LIST>
              <APPLICABLEFROM>${GST_FROM}</APPLICABLEFROM>
              <CALCULATIONTYPE>On Value</CALCULATIONTYPE>${hsn ? `
              <HSNCODE>${xmlEscape(hsn)}</HSNCODE>` : ''}
              <TAXABILITY>${taxable ? 'Taxable' : xmlEscape(zeroTaxability)}</TAXABILITY>${taxable ? `
              <STATEWISEDETAILS.LIST>
                <STATENAME>&#4; Any</STATENAME>${head('CGST', half)}${head('SGST/UTGST', half)}${head('IGST', rate)}${cess > 0 ? head('Cess', cess) : ''}
              </STATEWISEDETAILS.LIST>` : ''}
            </GSTDETAILS.LIST>`;
}

/**
 * Unit, stock group and stock item masters for a Kinematic product. The unit and the group are
 * always "Create" (Tally's "already exists" counts as success for masters); the item itself is
 * Create for a new product or Alter to push an edit. Carries the SKU code (part number + alias),
 * HSN and GST rates, and the selling rate as Tally's standard selling price.
 */
export function buildStockItem(s: SkuForTally, itemName: string, opts: StockItemOptions = {}): string {
  const action = opts.action ?? 'Create';
  const unit = (s.unit || 'Nos').trim();
  const group = opts.useStockGroup ? String(s.category ?? '').trim() : '';
  const hsn = String(s.hsn_code ?? '').trim();
  const rate = Number(s.gst_rate ?? 0) || 0;
  const cess = Number(s.cess_rate ?? 0) || 0;
  const sell = Number(s.selling_rate ?? 0) || 0;
  const withGst = !!hsn || rate > 0;
  return `          <UNIT NAME="${xmlEscape(unit)}" ACTION="Create">
            <NAME>${xmlEscape(unit)}</NAME>
            <ISSIMPLEUNIT>Yes</ISSIMPLEUNIT>
          </UNIT>${group ? `
          <STOCKGROUP NAME="${xmlEscape(group)}" ACTION="Create">
            <NAME>${xmlEscape(group)}</NAME>
          </STOCKGROUP>` : ''}
          <STOCKITEM NAME="${xmlEscape(itemName)}" ACTION="${action}">
            <NAME>${xmlEscape(itemName)}</NAME>${aliasList(itemName, s.sku_code)}${group ? `
            <PARENT>${xmlEscape(group)}</PARENT>` : ''}${s.sku_code ? `
            <PARTNUMBER>${xmlEscape(s.sku_code)}</PARTNUMBER>` : ''}
            <BASEUNITS>${xmlEscape(unit)}</BASEUNITS>${withGst ? gstDetails(hsn, rate, cess, opts.zeroRateTaxability ?? 'Exempt') : ''}${sell > 0 ? `
            <STANDARDPRICELIST.LIST>
              <DATE>${GST_FROM}</DATE>
              <RATE>${amt(sell)}/${xmlEscape(unit)}</RATE>
            </STANDARDPRICELIST.LIST>` : ''}
          </STOCKITEM>`;
}
