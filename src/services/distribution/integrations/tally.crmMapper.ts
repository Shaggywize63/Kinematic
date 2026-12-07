/**
 * CRM won-deal → Tally Sales Voucher (ledger-only).
 *
 * Reuses the Distribution module's Tally bridge-agent / event queue — a CRM-only
 * client gets Tally sync without a second connector or pairing code; see
 * enqueueForIntegration()'s `sync_crm_deals` block and renderTallyXml()'s
 * 'crm_invoice' case.
 *
 * No stock items: CRM products are not linked to Tally stock items the way
 * Distribution SKUs are (there is no CRM equivalent of "Pull from Tally" /
 * auto_create_stock_items), so every CRM sale posts ledger-only — the same
 * fallback renderInvoice uses when an invoice's lines aren't resolvable to a
 * Tally stock item.
 *
 * GST split (CGST+SGST vs IGST): decided from the buyer account's GSTIN
 * state-code (crm_accounts.gstin) against the seller's own registered
 * state_code (finance_settings, scoped by the deal's client — the same
 * org-wide company-settings table the Finance module's invoicing already
 * uses). An account with no GSTIN, or a seller with no state_code on file,
 * defaults to intra-state — src/services/tax.ts's existing safe default.
 */
import { supabaseAdmin } from '../../../lib/supabase';
import { xmlEscape, tallyDate, amt, envelope } from './tally.xml';
import { cancelVoucherXml, defaults as tallyDefaults, type EventAction, type TallyIntegrationConfig } from './tally.mapper';
import { computeLineTax, summariseTotals, isIntraState } from '../../tax';
import { parseGstin } from '../../../utils/gstin';

interface IntegrationRow { id: string; org_id: string; config: TallyIntegrationConfig }

/**
 * Tally ledger name for a CRM account. Priority:
 *   1. distribution_external_party_map.external_name (admin override, same
 *      generic ref_table/ref_id map the Distribution dealer ledger uses).
 *   2. crm_accounts.name.
 */
async function partyLedgerForAccount(integration_id: string, account_id: string): Promise<string> {
  const { data: mapping } = await supabaseAdmin
    .from('distribution_external_party_map')
    .select('external_name')
    .eq('integration_id', integration_id)
    .eq('ref_table', 'crm_accounts')
    .eq('ref_id', account_id)
    .maybeSingle();
  if (mapping?.external_name) return mapping.external_name as string;

  const { data: acc } = await supabaseAdmin.from('crm_accounts').select('name').eq('id', account_id).maybeSingle();
  return (acc?.name as string | null) ?? `Unknown Account (${account_id.slice(0, 8)})`;
}

/** The seller's own registered GST state-code, scoped like the Finance module's invoicing (org + client's own books). */
async function sellerStateCode(org_id: string, client_id: string | null): Promise<string | null> {
  let q = supabaseAdmin.from('finance_settings').select('state_code, gstin').eq('org_id', org_id);
  q = client_id ? q.eq('client_id', client_id) : q.is('client_id', null);
  const { data } = await q.maybeSingle();
  const row = data as { state_code?: string | null; gstin?: string | null } | null;
  if (row?.state_code) return row.state_code;
  return parseGstin(row?.gstin ?? null).state_code ?? null;
}

async function tallyVoucherNoForDeal(deal_id: string): Promise<string> {
  const { data } = await supabaseAdmin.from('crm_deals').select('tally_voucher_no').eq('id', deal_id).maybeSingle();
  return String((data as { tally_voucher_no?: string | null } | null)?.tally_voucher_no ?? '').trim();
}

export async function renderCrmInvoice(integration: IntegrationRow, deal_id: string, action: EventAction = 'create'): Promise<string> {
  const cfg = tallyDefaults(integration.config ?? {});
  const company = integration.config?.company_name ?? 'Default Company';

  const { data: deal } = await supabaseAdmin.from('crm_deals')
    .select('id, name, client_id, account_id, amount, actual_close_date, close_date')
    .eq('id', deal_id).maybeSingle();
  if (!deal) throw new Error(`CRM deal ${deal_id} not found`);

  const dealNo = `DEAL-${String(deal.id).slice(0, 8).toUpperCase()}`;
  const closeDate = (deal.actual_close_date as string | null) ?? (deal.close_date as string | null);
  const dealLabel = String(deal.name ?? dealNo);

  if (action === 'cancel') {
    const no = (await tallyVoucherNoForDeal(deal_id)) || dealNo;
    return envelope(company, cancelVoucherXml(cfg.vt_sales, no, closeDate, `Deal ${xmlEscape(dealLabel)} reopened or lost in Kinematic`));
  }

  if (!deal.account_id) throw new Error(`Deal ${dealLabel} has no account; cannot resolve a Tally party`);

  const [{ data: items }, { data: account }] = await Promise.all([
    supabaseAdmin.from('crm_deal_line_items').select('quantity, unit_price, discount_pct, tax_pct').eq('deal_id', deal_id),
    supabaseAdmin.from('crm_accounts').select('gstin').eq('id', deal.account_id).maybeSingle(),
  ]);

  const seller = await sellerStateCode(integration.org_id, (deal.client_id as string | null) ?? null);
  const buyer = parseGstin((account as { gstin?: string | null } | null)?.gstin ?? null);
  const intra = isIntraState(seller, buyer.valid ? buyer.state_code ?? null : null);

  const lineRows = (items ?? []) as Array<{ quantity: number | string | null; unit_price: number | string | null; discount_pct: number | string | null; tax_pct: number | string | null }>;
  const lines = lineRows.map((li) => {
    const gross = Number(li.quantity ?? 0) * Number(li.unit_price ?? 0);
    const taxable_value = Math.round(gross * (1 - Number(li.discount_pct ?? 0) / 100) * 100) / 100;
    return { taxable_value, ...computeLineTax({ taxable_value, gst_rate: Number(li.tax_pct ?? 0), cess_rate: 0 }, intra) };
  });
  // A deal with no line items (amount entered directly, no Products card used) still gets a voucher —
  // ledger-only, no GST, since no per-line rate was ever recorded to apply.
  const totals = lines.length > 0
    ? summariseTotals(lines, { roundOff: true })
    : summariseTotals([{ taxable_value: Number(deal.amount ?? 0), cgst: 0, sgst: 0, igst: 0, cess: 0, total: Number(deal.amount ?? 0) }], { roundOff: true });

  const party = await partyLedgerForAccount(integration.id, deal.account_id as string);
  const date = tallyDate(closeDate);
  const remoteId = `KIN-CRMDEAL-${deal.id}`;

  const entries: string[] = [];
  entries.push(`          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>${xmlEscape(party)}</LEDGERNAME>
            <ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>
            <AMOUNT>-${amt(totals.grand_total)}</AMOUNT>
          </ALLLEDGERENTRIES.LIST>`);

  if (totals.taxable_value > 0) {
    entries.push(`          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>${xmlEscape(cfg.sales)}</LEDGERNAME>
            <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
            <AMOUNT>${amt(totals.taxable_value)}</AMOUNT>
          </ALLLEDGERENTRIES.LIST>`);
  }

  const tax = (ledgerName: string, value: number) => {
    if (!value) return;
    if (!ledgerName.trim()) throw new Error(`Deal ${dealLabel} carries tax but no Tally ledger is set for it. Set it under Tally ledgers & voucher types.`);
    entries.push(`          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>${xmlEscape(ledgerName)}</LEDGERNAME>
            <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
            <AMOUNT>${amt(value)}</AMOUNT>
          </ALLLEDGERENTRIES.LIST>`);
  };
  tax(cfg.cgst, totals.cgst);
  tax(cfg.sgst, totals.sgst);
  tax(cfg.igst, totals.igst);

  if (totals.round_off) {
    entries.push(`          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>${xmlEscape(cfg.round_off)}</LEDGERNAME>
            <ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE>
            <AMOUNT>${amt(totals.round_off)}</AMOUNT>
          </ALLLEDGERENTRIES.LIST>`);
  }

  const voucher = `          <VOUCHER REMOTEID="${xmlEscape(remoteId)}" VCHTYPE="${xmlEscape(cfg.vt_sales)}" ACTION="Create">
            <DATE>${date}</DATE>
            <NARRATION>CRM deal ${xmlEscape(dealLabel)}</NARRATION>
            <VOUCHERTYPENAME>${xmlEscape(cfg.vt_sales)}</VOUCHERTYPENAME>
            <VOUCHERNUMBER>${xmlEscape(dealNo)}</VOUCHERNUMBER>
            <PARTYLEDGERNAME>${xmlEscape(party)}</PARTYLEDGERNAME>
            <REFERENCE>${xmlEscape(dealNo)}</REFERENCE>
${entries.join('\n')}
          </VOUCHER>`;

  return envelope(company, voucher);
}
