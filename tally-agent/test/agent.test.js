'use strict';
// Runs the real agent code against a fake Tally (XML over HTTP) and a fake Kinematic API.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const A = require('../lib/agent');
const T = require('../lib/tally');
const { partiesFrom } = T;

const listen = (handler) => new Promise(r => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => r(s)); });
const body = (req) => new Promise(r => { let b = ''; req.on('data', c => b += c); req.on('end', () => r(b)); });
const url = (s) => `http://127.0.0.1:${s.address().port}`;

const FAKE_TALLY = {
  KinCompanies: '<ENVELOPE><BODY><DATA><COLLECTION><COMPANY NAME="Gomant Traders &amp; Co" RESERVEDNAME=""><NAME>Gomant Traders &amp; Co</NAME></COMPANY></COLLECTION></DATA></BODY></ENVELOPE>',
  KinGroups: '<ENVELOPE><COLLECTION><GROUP NAME="Sundry Debtors"><PARENT></PARENT></GROUP><GROUP NAME="Dealers"><PARENT>Sundry Debtors</PARENT></GROUP><GROUP NAME="Sales Accounts"><PARENT></PARENT></GROUP></COLLECTION></ENVELOPE>',
  KinLedgers: `<ENVELOPE><COLLECTION>
    <LEDGER NAME="Sharma Traders"><GUID>g-1</GUID><PARENT>Dealers</PARENT><PARTYGSTIN>27ABCDE1234F1Z5</PARTYGSTIN><LEDSTATENAME>Maharashtra</LEDSTATENAME><ADDRESS.LIST><ADDRESS>12 Market Rd</ADDRESS><ADDRESS>Pune</ADDRESS></ADDRESS.LIST><CREDITLIMIT>50000</CREDITLIMIT><BILLCREDITPERIOD>30 Days</BILLCREDITPERIOD></LEDGER>
    <LEDGER NAME="Sales Account"><GUID>g-2</GUID><PARENT>Sales Accounts</PARENT></LEDGER>
    <LEDGER NAME="Cash"><GUID>g-3</GUID><PARENT>Cash-in-Hand&#4;</PARENT></LEDGER></COLLECTION></ENVELOPE>`,
  KinVT: '<ENVELOPE><COLLECTION><VOUCHERTYPE NAME="Sales"/><VOUCHERTYPE NAME="Receipt"></VOUCHERTYPE></COLLECTION></ENVELOPE>',
  KinItems: `<ENVELOPE><COLLECTION><STOCKITEM NAME="TMT Bar 12mm"><GUID>s-1</GUID><BASEUNITS>Kgs</BASEUNITS><PARTNUMBER>TMT12</PARTNUMBER>
    <GSTDETAILS.LIST><STATEWISEDETAILS.LIST><RATEDETAILS.LIST><GSTRATEDUTYHEAD>Central Tax</GSTRATEDUTYHEAD><GSTRATE>9</GSTRATE></RATEDETAILS.LIST><RATEDETAILS.LIST><GSTRATEDUTYHEAD>Integrated Tax</GSTRATEDUTYHEAD><GSTRATE>18</GSTRATE></RATEDETAILS.LIST></STATEWISEDETAILS.LIST></GSTDETAILS.LIST>
    <HSNDETAILS.LIST><HSNCODE>7214</HSNCODE></HSNDETAILS.LIST></STOCKITEM></COLLECTION></ENVELOPE>`,
};

async function fakeTally(extra = {}) {
  const imports = [];
  const s = await listen(async (req, res) => {
    const b = await body(req);
    const id = /<ID>(\w+)<\/ID>/.exec(b);
    res.setHeader('Content-Type', 'text/xml');
    if (id) return res.end(FAKE_TALLY[id[1]]);
    imports.push(b);
    res.end(extra.importResponse || '<RESPONSE><CREATED>1</CREATED><ERRORS>0</ERRORS><LASTVCHID>77</LASTVCHID></RESPONSE>');
  });
  s.imports = imports;
  return s;
}

test('parses Tally collections: entities, control chars, nested lists', async () => {
  const tally = await fakeTally();
  const u = url(tally);
  assert.deepStrictEqual(await T.listCompanies(u), ['Gomant Traders & Co']);
  const ledgers = await T.listLedgers(u, 'x');
  assert.strictEqual(ledgers.length, 3);
  const sharma = ledgers[0];
  assert.deepStrictEqual([sharma.gstin, sharma.address, sharma.credit_limit, sharma.credit_period_days], ['27ABCDE1234F1Z5', '12 Market Rd, Pune', 50000, 30]);
  assert.strictEqual(ledgers[2].parent, 'Cash-in-Hand');                       // &#4; stripped
  const groups = await T.listGroups(u, 'x');
  assert.deepStrictEqual(partiesFrom(ledgers, groups).map(l => l.name), ['Sharma Traders']);   // via Dealers -> Sundry Debtors
  const [item] = await T.listStockItems(u, 'x');
  assert.deepStrictEqual([item.hsn_code, item.gst_rate, item.unit, item.part_number], ['7214', 18, 'Kgs', 'TMT12']);
  tally.close();
});

test('reports a friendly error when Tally is not running', async () => {
  const s = await listen(() => {}); const dead = url(s); s.close();
  const p = await A.collectProfile({ tally_url: dead }, null);
  assert.strictEqual(p.tally_reachable, false);
  assert.match(p.tally_error, /Client\/Server/);
});

test('cycle: sends profile, runs pull_masters + create-ledgers commands, runs jobs, reports results', async () => {
  const tally = await fakeTally();
  const seen = { profile: [], masters: [], cmdResults: [], results: [] };
  let polled = 0;
  const api = await listen(async (req, res) => {
    const b = await body(req);
    const path = new URL(req.url, 'http://x').pathname;
    const j = (o) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
    if (req.method === 'GET') {
      polled++;
      return j({ ok: true, company_name: 'Gomant Traders & Co',
        jobs: [{ event_id: 'e1', kind: 'invoice', ref_id: 'r1', xml_payload: '<ENVELOPE>voucher</ENVELOPE>' }],
        commands: [{ id: 'c1', type: 'pull_masters' }, { id: 'c2', type: 'tally_xml', label: 'create_ledgers', xml: '<ENVELOPE>ledgers</ENVELOPE>' }, { id: 'c3', type: 'future_thing' }] });
    }
    const parsed = JSON.parse(b);
    if (path.endsWith('/profile')) seen.profile.push(parsed);
    else if (path.endsWith('/masters')) seen.masters.push(parsed);
    else if (path.endsWith('/command-result')) seen.cmdResults.push(parsed);
    else if (path.endsWith('/result')) seen.results.push(parsed);
    j({ ok: true });
  });
  const cfg = { tally_url: url(tally), polling_endpoint: `${url(api)}/api/v1/integrations/tally/jobs/abc?key=k`, report_endpoint: `${url(api)}/api/v1/integrations/tally/jobs/abc/result?key=k` };
  const logs = [];
  const ctx = A.newContext(cfg, m => logs.push(m));

  await A.cycle(ctx);
  assert.ok(seen.profile.length >= 1);
  assert.strictEqual(seen.profile[0].tally_reachable, true);
  assert.strictEqual(seen.profile[0].current_company, 'Gomant Traders & Co');
  assert.ok(seen.profile[0].ledgers.some(l => l.name === 'Sales Account'));
  assert.strictEqual(seen.profile[0].party_count, 1);

  assert.deepStrictEqual(seen.masters.map(m => [m.kind, m.items.length, m.final]), [['stock_item', 1, false], ['party', 1, true]]);
  assert.strictEqual(seen.masters[1].items[0].gstin, '27ABCDE1234F1Z5');

  assert.deepStrictEqual(seen.cmdResults.map(r => [r.command_id, r.ok]), [['c1', true], ['c2', true], ['c3', false]]);
  assert.match(seen.cmdResults[2].error, /Unknown command/);
  assert.ok(tally.imports.some(x => x.includes('ledgers')));                    // create-ledgers XML reached Tally
  assert.deepStrictEqual(seen.results.map(r => [r.event_id, r.ok, r.tally_voucher_id]), [['e1', true, '77']]);

  // The same command id is never executed twice, even if the server re-sends it before the ack lands.
  const before = seen.cmdResults.length;
  await A.cycle(ctx);
  assert.strictEqual(seen.cmdResults.length, before);
  assert.strictEqual(polled, 2);
  tally.close(); api.close();
});

test('parseImportResponse surfaces Tally line errors', () => {
  assert.deepStrictEqual(T.parseImportResponse('<RESPONSE><CREATED>0</CREATED><ERRORS>1</ERRORS><LINEERROR>Ledger \'X\' does not exist</LINEERROR></RESPONSE>'),
    { ok: false, error: "Ledger 'X' does not exist" });
  assert.strictEqual(T.parseImportResponse('<RESPONSE><CREATED>1</CREATED><LASTVCHID>5</LASTVCHID></RESPONSE>').ok, true);
});

test('master pushes treat "already exists" as done; vouchers still fail on it', () => {
  const exists = "<RESPONSE><CREATED>0</CREATED><ERRORS>1</ERRORS><LINEERROR>Ledger 'Sharma' already exists!</LINEERROR></RESPONSE>";
  assert.strictEqual(T.parseImportResponse(exists, { tolerateExisting: true }).ok, true);
  assert.strictEqual(T.parseImportResponse(exists).ok, false);
  // unit already exists but the stock item itself was created: still success for masters
  const partial = "<RESPONSE><CREATED>1</CREATED><ERRORS>1</ERRORS><LINEERROR>Unit 'Kgs' already exists!</LINEERROR></RESPONSE>";
  assert.strictEqual(T.parseImportResponse(partial, { tolerateExisting: true }).ok, true);
  // a real master error is still an error
  const bad = "<RESPONSE><CREATED>0</CREATED><ERRORS>1</ERRORS><LINEERROR>Group 'Foo' does not exist</LINEERROR></RESPONSE>";
  assert.strictEqual(T.parseImportResponse(bad, { tolerateExisting: true }).ok, false);
});

test('parseImportResponse: a cancel counts as done, and "already exists" only excuses itself', () => {
  assert.strictEqual(T.parseImportResponse('<RESPONSE><CREATED>0</CREATED><CANCELLED>1</CANCELLED><ERRORS>0</ERRORS></RESPONSE>').ok, true);
  assert.strictEqual(T.parseImportResponse('<RESPONSE><ALTERED>1</ALTERED><ERRORS>0</ERRORS></RESPONSE>').ok, true);
  // Unit and group already exist, but the stock item itself failed: must NOT be reported as success.
  const masked = '<RESPONSE><CREATED>0</CREATED><ERRORS>3</ERRORS><LINEERROR>Unit \'PKT\' already exists</LINEERROR><LINEERROR>Stock Group \'Carrot\' already exists</LINEERROR><LINEERROR>Could not set GST rate</LINEERROR></RESPONSE>';
  const r = T.parseImportResponse(masked, { tolerateExisting: true });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, 'Could not set GST rate');
  const allExist = '<RESPONSE><CREATED>1</CREATED><ERRORS>2</ERRORS><LINEERROR>Unit \'PKT\' already exists</LINEERROR><LINEERROR>Stock Group \'Carrot\' already exists</LINEERROR></RESPONSE>';
  assert.strictEqual(T.parseImportResponse(allExist, { tolerateExisting: true }).ok, true);
});

test('stock item prices: latest standard selling rate and MRP; absent stays absent', () => {
  const inner = `<NAME>Takii - Carrot - F1 Hyb - 1173 (100g)</NAME>
    <STANDARDPRICELIST.LIST><DATE>20240401</DATE><RATE>1,250.00/PKTS</RATE></STANDARDPRICELIST.LIST>
    <STANDARDPRICELIST.LIST><DATE>20251001</DATE><RATE>1450.00/PKTS</RATE></STANDARDPRICELIST.LIST>
    <MRPDETAILS.LIST><FROMDATE>20251001</FROMDATE><MRPRATEDETAILS.LIST><STATENAME>Any</STATENAME><MRPRATE>1800.00/PKTS</MRPRATE></MRPRATEDETAILS.LIST></MRPDETAILS.LIST>`;
  assert.deepStrictEqual(T.stockItemPrices(inner), { rate: 1450, mrp: 1800 });
  assert.deepStrictEqual(T.stockItemPrices('<NAME>Ash Gourd</NAME>'), {});
});

// ── Sales-invoice pull-through (client feedback item 8) ─────────────────────
// Invoices raised in Tally itself have to reach the dealer's Marketing Executive.
// Everything the connector must get right happens on this PC: the window, the
// voucher-type filter, and above all NOT sending back the invoices Kinematic pushed.
const SALES_VOUCHERS = `<ENVELOPE><COLLECTION>
  <VOUCHER REMOTEID="" VCHTYPE="Sales"><DATE>20261114</DATE><VOUCHERNUMBER>S/1042</VOUCHERNUMBER><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
    <PARTYLEDGERNAME>Sharma Traders</PARTYLEDGERNAME><MASTERID>8801</MASTERID><GUID>v-1</GUID><ISCANCELLED>No</ISCANCELLED>
    <NARRATION>Seed order</NARRATION><REFERENCE>PO-9</REFERENCE>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>Sharma Traders</LEDGERNAME><AMOUNT>-11800.00</AMOUNT></ALLLEDGERENTRIES.LIST>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>Sales Account</LEDGERNAME><AMOUNT>10000.00</AMOUNT></ALLLEDGERENTRIES.LIST>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>Output IGST</LEDGERNAME><AMOUNT>1800.00</AMOUNT></ALLLEDGERENTRIES.LIST>
    <ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>TMT Bar 12mm</STOCKITEMNAME><BILLEDQTY>10 Kgs</BILLEDQTY><RATE>1000.00/Kgs</RATE><AMOUNT>-10000.00</AMOUNT></ALLINVENTORYENTRIES.LIST>
  </VOUCHER>
  <VOUCHER REMOTEID="KIN-INV-11111111-1111-4111-8111-111111111111" VCHTYPE="Sales"><DATE>20261115</DATE><VOUCHERNUMBER>S/1043</VOUCHERNUMBER><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
    <PARTYLEDGERNAME>Sharma Traders</PARTYLEDGERNAME><MASTERID>8802</MASTERID><ISCANCELLED>No</ISCANCELLED>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>Sharma Traders</LEDGERNAME><AMOUNT>-5000.00</AMOUNT></ALLLEDGERENTRIES.LIST>
  </VOUCHER>
  <VOUCHER VCHTYPE="Receipt"><DATE>20261116</DATE><VOUCHERNUMBER>R/7</VOUCHERNUMBER><VOUCHERTYPENAME>Receipt</VOUCHERTYPENAME>
    <PARTYLEDGERNAME>Sharma Traders</PARTYLEDGERNAME><MASTERID>8803</MASTERID>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>Sharma Traders</LEDGERNAME><AMOUNT>4000.00</AMOUNT></ALLLEDGERENTRIES.LIST>
  </VOUCHER>
  <VOUCHER VCHTYPE="GST Sales"><DATE>20261117</DATE><VOUCHERNUMBER>GS/4</VOUCHERNUMBER><VOUCHERTYPENAME>GST Sales</VOUCHERTYPENAME>
    <PARTYLEDGERNAME>Verma Agro</PARTYLEDGERNAME><MASTERID>8804</MASTERID><ISCANCELLED>Yes</ISCANCELLED>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>Verma Agro</LEDGERNAME><AMOUNT>-2360.00</AMOUNT></ALLLEDGERENTRIES.LIST>
  </VOUCHER>
  <VOUCHER VCHTYPE="Sales"><DATE>20261118</DATE><VOUCHERNUMBER>S/1044</VOUCHERNUMBER><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
    <PARTYLEDGERNAME>Verma Agro</PARTYLEDGERNAME><MASTERID>8805</MASTERID><ISOPTIONAL>Yes</ISOPTIONAL>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>Verma Agro</LEDGERNAME><AMOUNT>-999.00</AMOUNT></ALLLEDGERENTRIES.LIST>
  </VOUCHER>
</COLLECTION></ENVELOPE>`;

async function tallyWithSales() {
  const imports = [];
  const requests = [];
  const s = await listen(async (req, res) => {
    const b = await body(req);
    requests.push(b);
    const id = /<ID>(\w+)<\/ID>/.exec(b);
    res.setHeader('Content-Type', 'text/xml');
    if (id && id[1] === 'KinSalesVouchers') return res.end(SALES_VOUCHERS);
    if (id) return res.end(FAKE_TALLY[id[1]]);
    imports.push(b);
    res.end('<RESPONSE><CREATED>1</CREATED><ERRORS>0</ERRORS></RESPONSE>');
  });
  s.imports = imports; s.requests = requests;
  return s;
}

test('listSalesVouchers: only real sales bills, never the ones Kinematic pushed', async () => {
  const tally = await tallyWithSales();
  const rows = await T.listSalesVouchers(url(tally), 'Gomant Traders & Co', { from: '2026-11-01', to: '2026-11-30' });

  // S/1043 is ours (KIN-INV-...), R/7 is a receipt, S/1044 is an optional voucher.
  assert.deepStrictEqual(rows.map(r => r.voucher_no), ['S/1042', 'GS/4']);

  const inv = rows[0];
  assert.deepStrictEqual(
    [inv.master_id, inv.date, inv.party_name, inv.amount, inv.is_cancelled, inv.vch_type],
    ['8801', '2026-11-14', 'Sharma Traders', 11800, false, 'Sales'],
  );
  assert.strictEqual(inv.narration, 'Seed order');
  assert.strictEqual(inv.reference, 'PO-9');
  assert.deepStrictEqual(inv.items, [{ name: 'TMT Bar 12mm', qty: '10 Kgs', rate: '1000.00/Kgs', amount: 10000 }]);

  // "GST Sales" matches the default /sales/i, and a cancelled bill is reported as cancelled
  // rather than dropped — the dealer's dues have to come back down.
  assert.deepStrictEqual([rows[1].vch_type, rows[1].is_cancelled, rows[1].amount], ['GST Sales', true, 2360]);

  // The window reached Tally as SVFROMDATE / SVTODATE, or Tally would export the whole book.
  const req = tally.requests.find(r => r.includes('KinSalesVouchers'));
  assert.match(req, /<SVFROMDATE>20261101<\/SVFROMDATE><SVTODATE>20261130<\/SVTODATE>/);
  tally.close();
});

test('listSalesVouchers: the voucher-type pattern is configurable from the server', async () => {
  const tally = await tallyWithSales();
  const only = await T.listSalesVouchers(url(tally), 'c', { from: '2026-11-01', to: '2026-11-30', typePattern: '^GST Sales$' });
  assert.deepStrictEqual(only.map(r => r.voucher_no), ['GS/4']);
  tally.close();
});

test('voucherAmount: the party leg wins, then the credit legs, then <AMOUNT>', () => {
  const party = '<ALLLEDGERENTRIES.LIST><LEDGERNAME>P</LEDGERNAME><AMOUNT>-1180.00</AMOUNT></ALLLEDGERENTRIES.LIST>';
  const sales = '<ALLLEDGERENTRIES.LIST><LEDGERNAME>Sales</LEDGERNAME><AMOUNT>1000.00</AMOUNT></ALLLEDGERENTRIES.LIST>';
  const gst = '<ALLLEDGERENTRIES.LIST><LEDGERNAME>IGST</LEDGERNAME><AMOUNT>180.00</AMOUNT></ALLLEDGERENTRIES.LIST>';
  assert.strictEqual(T.voucherAmount(party + sales + gst, 'P'), 1180);
  assert.strictEqual(T.voucherAmount(sales + gst, 'P'), 1180);                 // party leg absent
  assert.strictEqual(T.voucherAmount('<AMOUNT>-750.00</AMOUNT>', 'P'), 750);   // nothing but the header amount
  // A voucher carrying BOTH list spellings must not have its legs counted twice.
  const both = sales + gst + '<LEDGERENTRIES.LIST><LEDGERNAME>Sales</LEDGERNAME><AMOUNT>1000.00</AMOUNT></LEDGERENTRIES.LIST>';
  assert.strictEqual(T.voucherAmount(both, 'P'), 1180);
});

test('isoDate accepts every shape Tally writes, and nothing else', () => {
  assert.strictEqual(T.isoDate('20261114'), '2026-11-14');
  assert.strictEqual(T.isoDate('2026-11-14T00:00:00Z'), '2026-11-14');
  assert.strictEqual(T.isoDate('5-Apr-2026'), '2026-04-05');
  assert.strictEqual(T.isoDate('rubbish'), '');
  assert.strictEqual(T.isoDate(''), '');
});

test('cycle: pull_invoices posts the window and the vouchers to Kinematic', async () => {
  const tally = await tallyWithSales();
  const posts = [];
  let sent = false;
  const api = await listen(async (req, res) => {
    const b = await body(req);
    const path = new URL(req.url, 'http://x').pathname;
    const j = (o) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
    if (req.method === 'GET') {
      const commands = sent ? [] : [{ id: 'c9', type: 'pull_invoices', from: '2026-11-01', to: '2026-11-30' }];
      sent = true;
      return j({ ok: true, company_name: 'Gomant Traders & Co', jobs: [], commands });
    }
    posts.push({ path, body: JSON.parse(b) });
    j({ ok: true });
  });
  const cfg = { tally_url: url(tally), polling_endpoint: `${url(api)}/api/v1/integrations/tally/jobs/abc?key=k`, report_endpoint: `${url(api)}/api/v1/integrations/tally/jobs/abc/result?key=k` };
  const ctx = A.newContext(cfg, () => {});
  await A.cycle(ctx);

  const inv = posts.filter(p => p.path.endsWith('/invoices'));
  assert.strictEqual(inv.length, 1);
  assert.deepStrictEqual([inv[0].body.from, inv[0].body.to, inv[0].body.final], ['2026-11-01', '2026-11-30', true]);
  assert.strictEqual(inv[0].body.company, 'Gomant Traders & Co');
  assert.deepStrictEqual(inv[0].body.items.map(i => i.voucher_no), ['S/1042', 'GS/4']);

  const ack = posts.find(p => p.path.endsWith('/command-result'));
  assert.deepStrictEqual([ack.body.command_id, ack.body.ok], ['c9', true]);
  tally.close(); api.close();
});

test('pull_invoices with no window defaults to the last 30 days and still reports in', async () => {
  const tally = await tallyWithSales();
  const posts = [];
  const api = await listen(async (req, res) => {
    const b = await body(req);
    const j = (o) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
    if (req.method === 'GET') return j({ ok: true, jobs: [], commands: [] });
    posts.push({ path: new URL(req.url, 'http://x').pathname, body: JSON.parse(b) });
    j({ ok: true });
  });
  const cfg = { tally_url: url(tally), polling_endpoint: `${url(api)}/api/v1/integrations/tally/jobs/abc?key=k`, report_endpoint: `${url(api)}/x` };
  await A.pullInvoices(A.newContext(cfg, () => {}), 'Gomant Traders & Co', {});

  const [post] = posts.filter(p => p.path.endsWith('/invoices'));
  const days = (Date.parse(post.body.to) - Date.parse(post.body.from)) / 86400000;
  assert.strictEqual(days, 30);
  assert.strictEqual(post.body.final, true);
  tally.close(); api.close();
});
