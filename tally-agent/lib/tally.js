'use strict';
const { clean, blocks, child, xmlEscape, decode } = require('./xml');

/** POST raw XML to Tally and return the text body. Throws a friendly Error when Tally is unreachable. */
async function tallyPost(tallyUrl, xml, timeoutMs = 60000) {
  let res;
  try {
    res = await fetch(tallyUrl, {
      method: 'POST', headers: { 'Content-Type': 'text/xml; charset=utf-8' }, body: xml,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const code = e.cause && e.cause.code;
    if (code === 'ECONNREFUSED' || code === 'ECONNRESET') {
      throw new Error('Cannot connect to Tally. Open Tally and enable F1 > Settings > Connectivity > Client/Server ("TallyPrime acts as" = Both, port 9000).');
    }
    throw new Error(`Tally connection failed: ${e.message}`);
  }
  const body = clean(await res.text());
  if (!res.ok) throw new Error(`Tally HTTP ${res.status}: ${body.slice(0, 300)}`);
  return body;
}

function collectionRequest({ id, type, fetch: fields, company }) {
  return `<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>${id}</ID></HEADER>
<BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>${company ? `<SVCURRENTCOMPANY>${xmlEscape(company)}</SVCURRENTCOMPANY>` : ''}</STATICVARIABLES>
<TDL><TDLMESSAGE><COLLECTION NAME="${id}" ISMODIFY="No"><TYPE>${type}</TYPE><FETCH>${fields.join(',')}</FETCH></COLLECTION></TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>`;
}

const nameOf = b => b.attrs.NAME || child(b.inner, 'NAME') || '';

async function listCompanies(url) {
  const xml = await tallyPost(url, collectionRequest({ id: 'KinCompanies', type: 'Company', fetch: ['Name'] }));
  return blocks(xml, 'COMPANY').map(nameOf).filter(Boolean);
}

async function listLedgers(url, company) {
  const xml = await tallyPost(url, collectionRequest({ id: 'KinLedgers', type: 'Ledger', company,
    fetch: ['Name', 'Parent', 'GUID', 'MailingName', 'Address', 'LedStateName', 'PinCode', 'PartyGSTIN', 'Email', 'LedgerPhone', 'LedgerMobile', 'LedgerContact', 'CreditLimit', 'BillCreditPeriod', 'OpeningBalance', 'ClosingBalance'] }));
  return blocks(xml, 'LEDGER').map(b => {
    const addr = blocks(b.inner, 'ADDRESS').map(a => decode(a.inner).trim()).filter(Boolean);
    return {
      name: nameOf(b), parent: child(b.inner, 'PARENT'), tally_guid: child(b.inner, 'GUID'),
      gstin: child(b.inner, 'PARTYGSTIN'), state: child(b.inner, 'LEDSTATENAME'), pincode: child(b.inner, 'PINCODE'),
      email: child(b.inner, 'EMAIL'), phone: child(b.inner, 'LEDGERMOBILE') || child(b.inner, 'LEDGERPHONE'),
      contact: child(b.inner, 'LEDGERCONTACT'), address: addr.join(', '),
      credit_limit: parseAmount(child(b.inner, 'CREDITLIMIT')),
      credit_period_days: parseInt(child(b.inner, 'BILLCREDITPERIOD'), 10) || 0,
      // Balances keep their sign: for a Sundry Debtor, Dr (positive) is what the
      // party owes us and Cr (negative) is an advance. Kinematic carries the
      // closing balance forward as the dealer's opening balance.
      opening_balance: parseSignedAmount(child(b.inner, 'OPENINGBALANCE')),
      closing_balance: parseSignedAmount(child(b.inner, 'CLOSINGBALANCE')),
    };
  }).filter(l => l.name);
}

async function listGroups(url, company) {
  const xml = await tallyPost(url, collectionRequest({ id: 'KinGroups', type: 'Group', company, fetch: ['Name', 'Parent'] }));
  return blocks(xml, 'GROUP').map(b => ({ name: nameOf(b), parent: child(b.inner, 'PARENT') })).filter(g => g.name);
}

async function listVoucherTypes(url, company) {
  const xml = await tallyPost(url, collectionRequest({ id: 'KinVT', type: 'VoucherType', company, fetch: ['Name'] }));
  return blocks(xml, 'VOUCHERTYPE').map(nameOf).filter(Boolean);
}

async function listStockItems(url, company) {
  const xml = await tallyPost(url, collectionRequest({ id: 'KinItems', type: 'StockItem', company,
    fetch: ['Name', 'GUID', 'Parent', 'Category', 'BaseUnits', 'PartNumber', 'HSNDetails', 'GSTDetails', 'StandardPriceList', 'MRPDetails'] }));
  return blocks(xml, 'STOCKITEM').map(b => {
    const rates = blocks(b.inner, 'RATEDETAILS.LIST').map(r => ({ head: child(r.inner, 'GSTRATEDUTYHEAD'), rate: parseFloat(child(r.inner, 'GSTRATE')) || 0 }));
    const igst = rates.find(r => /integrated|igst/i.test(r.head));
    const cgst = rates.find(r => /central|cgst/i.test(r.head));
    return {
      name: nameOf(b), tally_guid: child(b.inner, 'GUID'), category: child(b.inner, 'CATEGORY'),
      stock_group: child(b.inner, 'PARENT'), unit: child(b.inner, 'BASEUNITS'), part_number: child(b.inner, 'PARTNUMBER'),
      hsn_code: child(b.inner, 'HSNCODE') || child(b.inner, 'HSN'),
      gst_rate: igst ? igst.rate : cgst ? cgst.rate * 2 : 0,
      ...stockItemPrices(b.inner),
    };
  }).filter(i => i.name);
}

/** The number at the start of a Tally rate such as "1450.00/KG" (0 when absent). */
function rateNumber(s) {
  const n = parseFloat(String(s || '').replace(/,/g, '').trim());
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0;
}

/**
 * Selling rate and MRP of a stock item: the most recent entry of its standard selling price list
 * and of its MRP details. Either is left out when Tally has none, so an absent price is never 0.
 */
function stockItemPrices(inner) {
  const latest = (entries) => entries
    .filter(e => e.value > 0)
    .sort((a, b) => String(b.date).localeCompare(String(a.date)))[0];
  const std = latest(blocks(inner, 'STANDARDPRICELIST.LIST').map(e => ({ date: child(e.inner, 'DATE'), value: rateNumber(child(e.inner, 'RATE')) })));
  const mrps = [];
  for (const m of blocks(inner, 'MRPDETAILS.LIST')) {
    const date = child(m.inner, 'FROMDATE') || child(m.inner, 'DATE');
    const rates = blocks(m.inner, 'MRPRATEDETAILS.LIST').map(r => rateNumber(child(r.inner, 'MRPRATE')));
    const direct = rateNumber(child(m.inner, 'MRPRATE'));
    const value = rates.find(v => v > 0) || direct;
    mrps.push({ date, value });
  }
  const mrp = latest(mrps);
  const out = {};
  if (std) out.rate = std.value;
  if (mrp) out.mrp = mrp.value;
  return out;
}

/**
 * Export vouchers for the status fetch-back (two-way order sync). Only vouchers we
 * pushed carry a REMOTEID of the form KIN-ORD-/KIN-INV-/KIN-RET-/KIN-PAY-<uuid>, so the rest
 * are filtered out here and never leave the PC. Returns the Tally state (cancelled or
 * present) + voucher number / masterid so the server can reconcile against our events.
 */
async function listVouchers(url, company) {
  const xml = await tallyPost(url, collectionRequest({ id: 'KinVouchers', type: 'Voucher', company,
    fetch: ['RemoteId', 'VoucherNumber', 'VoucherTypeName', 'Date', 'IsCancelled', 'MasterId', 'GUID'] }));
  return blocks(xml, 'VOUCHER').map(b => {
    const remote_id = (b.attrs.REMOTEID || child(b.inner, 'REMOTEID') || '').trim();
    const cancelled = /^yes$/i.test(child(b.inner, 'ISCANCELLED') || '');
    return {
      remote_id,
      voucher_no: child(b.inner, 'VOUCHERNUMBER'),
      vch_type: child(b.inner, 'VOUCHERTYPENAME'),
      date: child(b.inner, 'DATE'),
      master_id: child(b.inner, 'MASTERID') || b.attrs.REMOTEID || '',
      is_cancelled: cancelled,
    };
  }).filter(v => /^KIN-(ORD|INV|RET|PAY)-/i.test(v.remote_id));
}

function parseAmount(s) {
  const n = parseFloat(String(s).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? Math.abs(n) : 0;
}

/**
 * An amount that keeps its sign. Tally writes a credit balance either as a leading
 * minus ("-1200.00") or with a trailing "Cr" ("1200.00 Cr"), and a debit plainly or
 * with "Dr". A credit is negative here, so a Sundry Debtor's positive balance always
 * means "the party owes us".
 */
function parseSignedAmount(s) {
  const raw = String(s ?? '').trim();
  if (!raw) return 0;
  const isCr = /\bcr\b/i.test(raw);
  const n = parseFloat(raw.replace(/[^0-9.\-]/g, ''));
  if (!Number.isFinite(n)) return 0;
  return isCr ? -Math.abs(n) : n;
}

/** Ledgers whose parent chain reaches "Sundry Debtors" (customers / dealers / distributors). */
function partiesFrom(ledgers, groups) {
  const parentOf = new Map(groups.map(g => [g.name.toLowerCase(), (g.parent || '').toLowerCase()]));
  const isDebtor = g => {
    for (let cur = (g || '').toLowerCase(), i = 0; cur && i < 20; cur = parentOf.get(cur), i++) {
      if (cur === 'sundry debtors') return true;
    }
    return false;
  };
  return ledgers.filter(l => l.tally_guid && isDebtor(l.parent));
}

/**
 * Parse a Tally import response.
 * `tolerateExisting` is for master pushes (ledgers / stock items / units / stock groups): Tally
 * reports "already exists" as an error, but for a master that means the goal is met, so it is
 * success. It only counts as success when EVERY error is an "already exists" one, so a real error
 * on the stock item cannot hide behind an "already exists" on its unit or group.
 * CANCELLED / DELETED count as done too (a Cancel of a voucher reports nothing under CREATED).
 */
function parseImportResponse(xml, opts = {}) {
  const tag = n => { const m = new RegExp(`<${n}>([^<]*)</${n}>`, 'i').exec(xml); return m ? m[1].trim() : null; };
  const num = n => parseInt(tag(n) || '0', 10) || 0;
  const created = num('CREATED');
  const altered = num('ALTERED');
  const done = created + altered + num('CANCELLED') + num('DELETED') + num('COMBINED');
  const errors = num('ERRORS');
  const lineErrors = [];
  const re = /<LINEERROR>([^<]*)<\/LINEERROR>/gi;
  for (let m = re.exec(xml); m; m = re.exec(xml)) lineErrors.push(m[1].trim());
  const lineError = lineErrors.find(e => !/already exists/i.test(e)) || lineErrors[0] || tag('DESC');
  const lastVchId = tag('LASTVCHID');
  const onlyExisting = lineErrors.length > 0 && lineErrors.every(e => /already exists/i.test(e));
  if (opts.tolerateExisting && onlyExisting && errors <= lineErrors.length) return { ok: true, note: lineErrors[0] };
  if (errors > 0 || (done === 0 && lineError)) return { ok: false, error: lineError || 'Tally rejected the request' };
  if (done < 1 && !lastVchId) return { ok: false, error: 'Tally accepted the request but created nothing' };
  return { ok: true, tally_voucher_id: lastVchId || undefined };
}

module.exports = { stockItemPrices, parseSignedAmount, tallyPost, listCompanies, listLedgers, listGroups, listVoucherTypes, listStockItems, listVouchers, partiesFrom, parseImportResponse };
