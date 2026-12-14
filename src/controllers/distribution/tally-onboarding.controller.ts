/**
 * Zero-config onboarding for the Tally connector.
 *
 * Admin side (JWT, admin-only, mounted under /distribution/integrations/:id/...):
 *   pairing code, readiness checklist, "create missing ledgers", "pull masters",
 *   review + import of the pulled stock items / parties.
 * Agent side (public routes, per-integration agent key via ?key=):
 *   pair (code -> config), profile, masters, command-result.
 */
import { Request, Response } from 'express';
import crypto from 'crypto';
import { supabaseAdmin } from '../../lib/supabase';
import { AuthRequest } from '../../types';
import { asyncHandler, ok, badRequest, notFound } from '../../utils';
import { logger } from '../../lib/logger';
import { audit } from '../../utils/audit';
import { verifyAgentSecret } from './integrations.controller';
import { scopeIntegrations } from '../../lib/companyVisibility';
import { ensureCompanyPriceList, tallyPrice } from '../../services/distribution/companyPriceList';
import { pinnedCompany } from '../../services/distribution/integrations/enqueue.poller';
import {
  PAIRING_TTL_MS, publicApiBase, generatePairingCode, hashPairingCode, normalisePairingCode,
  computeHealth, missingLedgers, buildCreateLedgersXml,
  sanitiseMaster, matchParty, matchStockItem, cleanGstin, partyCode, resolveCompanyName, LATEST_CONNECTOR_VERSION, connectorOlderThan,
  tallyOpeningBalance,
  type TallyProfile, type MasterKind, type MatchCandidate,
} from '../../services/distribution/integrations/tally.onboarding';
import type { TallyIntegrationConfig } from '../../services/distribution/integrations/tally.mapper';
import {
  MAX_INVOICES_PER_POST, emptySummary, invoiceNotification, mergeSummary, normalizeVoucher,
  upsertPulledInvoices, type PullSummary, type RawVoucher,
} from '../../services/distribution/integrations/tally.invoicePull';
import { notify } from '../../services/notify';

/** GUIDs per existence lookup (each ~45 chars; keeps the PostgREST URL well under its limit). */
const MASTER_LOOKUP_CHUNK = 40;
const MAX_MASTERS_PER_POST = 500;
const isUuid = (s: unknown): s is string =>
  typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

interface Command {
  id: string; type: 'pull_masters' | 'pull_vouchers' | 'pull_invoices' | 'tally_xml'; label?: string; xml?: string;
  /** pull_invoices: the window (YYYY-MM-DD) and what counts as a sales voucher in this company. */
  from?: string; to?: string; voucher_type_pattern?: string;
}

async function loadTallyIntegration(org_id: string, id: string, user?: { client_id?: string | null; company_client_ids?: string[] }) {
  if (!isUuid(id)) return null;
  const { data } = await scopeIntegrations(supabaseAdmin.from('distribution_integrations')
    .select('id, org_id, provider, config, last_seen_at, agent_version, tally_profile, tally_profile_at, pending_commands, last_command_result, master_sync_requested_at, last_master_sync_at, agent_last_error, agent_last_error_at, last_invoice_pull')
    .eq('id', id).eq('org_id', org_id).eq('provider', 'tally'), user).maybeSingle();
  return data as null | {
    id: string; org_id: string; config: TallyIntegrationConfig; last_seen_at: string | null; agent_version: string | null;
    tally_profile: TallyProfile | null; tally_profile_at: string | null; pending_commands: Command[] | null;
    last_command_result: unknown; master_sync_requested_at: string | null; last_master_sync_at: string | null;
    agent_last_error: string | null; agent_last_error_at: string | null;
    last_invoice_pull: (PullSummary & { from?: string | null; to?: string | null; company?: string | null; at?: string }) | null;
  };
}

/** Queue a command, replacing any not-yet-acked command of the same type + label. */
async function queueCommand(integrationId: string, current: Command[] | null, cmd: Command) {
  const kept = (current ?? []).filter(c => !(c.type === cmd.type && (c.label ?? '') === (cmd.label ?? '')));
  await supabaseAdmin.from('distribution_integrations').update({ pending_commands: [...kept, cmd] }).eq('id', integrationId);
}

// ── Admin ───────────────────────────────────────────────────────────────────

export const createPairingCode = asyncHandler<AuthRequest>(async (req, res) => {
  const integ = await loadTallyIntegration(req.user!.org_id, req.params.id, req.user);
  if (!integ) return notFound(res, 'Tally integration not found');
  const code = generatePairingCode();
  const expires = new Date(Date.now() + PAIRING_TTL_MS).toISOString();
  const { error } = await supabaseAdmin.from('distribution_integrations')
    .update({ pairing_code_hash: hashPairingCode(code), pairing_expires_at: expires }).eq('id', integ.id);
  if (error) return badRequest(res, error.message);
  return ok(res, { code, expires_at: expires, server_url: publicApiBase() });
});

export const getHealth = asyncHandler<AuthRequest>(async (req, res) => {
  const integ = await loadTallyIntegration(req.user!.org_id, req.params.id, req.user);
  if (!integ) return notFound(res, 'Tally integration not found');
  const health = computeHealth({ agentSeenAt: integ.last_seen_at, profile: integ.tally_profile, config: integ.config ?? {} });

  // Exact counts per kind and status. Reading the rows themselves stopped at PostgREST's
  // 1,000-row page, so a company with 1,292 parties showed at most 1,000.
  const counts: Record<string, Record<string, number>> = { stock_item: {}, party: {} };
  await Promise.all((['stock_item', 'party'] as const).flatMap(kind => (['new', 'matched', 'imported', 'ignored'] as const).map(async status => {
    const { count } = await supabaseAdmin.from('distribution_tally_masters').select('id', { count: 'exact', head: true })
      .eq('integration_id', integ.id).eq('kind', kind).eq('status', status);
    if (count) counts[kind][status] = count;
  })));
  return ok(res, {
    ...health,
    agent_version: integ.agent_version,
    latest_agent_version: LATEST_CONNECTOR_VERSION,
    agent_update_available: connectorOlderThan(integ.agent_version, LATEST_CONNECTOR_VERSION),
    last_seen_at: integ.last_seen_at,
    profile: integ.tally_profile ? {
      companies: integ.tally_profile.companies ?? [], current_company: integ.tally_profile.current_company ?? null,
      stock_item_count: integ.tally_profile.stock_item_count ?? null, party_count: integ.tally_profile.party_count ?? null,
    } : null,
    master_counts: counts,
    last_master_sync_at: integ.last_master_sync_at,
    master_sync_pending: !!integ.master_sync_requested_at,
    pending_commands: (integ.pending_commands ?? []).length,
    last_command_result: integ.last_command_result,
    // What the connector itself last reported it couldn't do (shown on the dashboard so
    // the client's exact error is visible without touching their PC).
    agent_last_error: integ.agent_last_error,
    agent_last_error_at: integ.agent_last_error_at,
    // What the last "pull the invoices raised in Tally" run brought back (item 8), so the
    // admin can see the window, the counts and which parties matched no dealer.
    last_invoice_pull: integ.last_invoice_pull ?? null,
    invoice_pull_supported: !connectorOlderThan(integ.agent_version, '0.5.4'),
  });
});

export const createMissingLedgers = asyncHandler<AuthRequest>(async (req, res) => {
  const integ = await loadTallyIntegration(req.user!.org_id, req.params.id, req.user);
  if (!integ) return notFound(res, 'Tally integration not found');
  const company = integ.config?.company_name?.trim();
  if (!company) return badRequest(res, 'Choose the Tally company first');
  if (!integ.tally_profile) return badRequest(res, 'The connector has not reported yet');
  const missing = missingLedgers(integ.config ?? {}, integ.tally_profile);
  if (missing.length === 0) return ok(res, { queued: 0, ledgers: [] });
  const cmd: Command = { id: crypto.randomUUID(), type: 'tally_xml', label: 'create_ledgers', xml: buildCreateLedgersXml(company, missing) };
  await queueCommand(integ.id, integ.pending_commands, cmd);
  return ok(res, { queued: missing.length, ledgers: missing.map(m => m.name) });
});

export const requestMasterPull = asyncHandler<AuthRequest>(async (req, res) => {
  const integ = await loadTallyIntegration(req.user!.org_id, req.params.id, req.user);
  if (!integ) return notFound(res, 'Tally integration not found');
  const cmd: Command = { id: crypto.randomUUID(), type: 'pull_masters' };
  await queueCommand(integ.id, integ.pending_commands, cmd);
  await supabaseAdmin.from('distribution_integrations')
    .update({ master_sync_requested_at: new Date().toISOString() }).eq('id', integ.id);
  return ok(res, { queued: true });
});

/** Queue a "pull voucher/order status from Tally" command (the fetch-back half of 2-way order sync). */
export { connectorOlderThan };


export const requestVoucherPull = asyncHandler<AuthRequest>(async (req, res) => {
  const integ = await loadTallyIntegration(req.user!.org_id, req.params.id, req.user);
  if (!integ) return notFound(res, 'Tally integration not found');
  // Status pull arrived in connector 0.4.0; an older one answers "Unknown command pull_vouchers".
  if (connectorOlderThan(integ.agent_version, '0.4.0')) {
    return badRequest(res, `The connector on the Tally PC is version ${integ.agent_version}; pulling order status needs 0.4.0 or later. Click "Download connector" in Set up & sync on that PC and run it (enter the new pairing code it asks for).`);
  }
  const cmd: Command = { id: crypto.randomUUID(), type: 'pull_vouchers' };
  await queueCommand(integ.id, integ.pending_commands, cmd);
  return ok(res, { queued: true });
});

/**
 * Queue a "pull the sales invoices raised in Tally" command (client feedback item 8).
 *
 * The window and the voucher-type pattern are sent WITH the command rather than compiled
 * into the connector, so widening either never needs the Tally PC to be updated again.
 */
const PULL_DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_PULL_DAYS = 400;

export const requestInvoicePull = asyncHandler<AuthRequest>(async (req, res) => {
  const integ = await loadTallyIntegration(req.user!.org_id, req.params.id, req.user);
  if (!integ) return notFound(res, 'Tally integration not found');
  if (connectorOlderThan(integ.agent_version, '0.5.4')) {
    return badRequest(res, `The connector on the Tally PC is version ${integ.agent_version ?? 'unknown'}; pulling invoices raised in Tally needs 0.5.4 or later. Click "Download connector" in Set up & sync, run it on that PC and enter the new pairing code.`);
  }
  const body = (req.body ?? {}) as { from?: unknown; to?: unknown; days?: unknown };
  const to = typeof body.to === 'string' && body.to ? body.to : new Date().toISOString().slice(0, 10);
  const days = Math.min(Math.max(Number(body.days) || 30, 1), MAX_PULL_DAYS);
  const from = typeof body.from === 'string' && body.from
    ? body.from
    : new Date(Date.parse(`${to}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
  if (!PULL_DAY.test(from) || !PULL_DAY.test(to)) return badRequest(res, 'from and to must be YYYY-MM-DD');
  if (from > to) return badRequest(res, 'from must not be after to');
  const span = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
  if (span > MAX_PULL_DAYS) {
    return badRequest(res, `That window is ${Math.round(span)} days. Pull at most ${MAX_PULL_DAYS} days at a time — a wider export can take Tally minutes and time the connector out.`);
  }

  // Blank means "whatever looks like a sales bill" (the connector's default), so a company
  // using "GST Sales" or "Tax Invoice" is covered by setting this once.
  const pattern = typeof integ.config?.sales_voucher_type === 'string' && integ.config.sales_voucher_type.trim()
    ? `^${integ.config.sales_voucher_type.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`
    : undefined;

  const cmd: Command = {
    id: crypto.randomUUID(), type: 'pull_invoices', label: `${from}..${to}`,
    from, to, ...(pattern ? { voucher_type_pattern: pattern } : {}),
  };
  await queueCommand(integ.id, integ.pending_commands, cmd);
  await audit(req, 'tally.invoice_pull', 'distribution_integrations', integ.id, null, { from, to });
  return ok(res, { queued: true, from, to });
});

/**
 * The bills the last pulls brought back, newest first.
 *
 * `?unmatched=1` narrows to the ones whose Tally party matched no dealer, which is the list
 * an admin acts on: linking the party in Review & import makes the bill show on that dealer's
 * statement and reach their rep on the next pull.
 */
export const listPulledInvoices = asyncHandler<AuthRequest>(async (req, res) => {
  const integ = await loadTallyIntegration(req.user!.org_id, req.params.id, req.user);
  if (!integ) return notFound(res, 'Tally integration not found');
  const limit = Math.min(Math.max(Number(req.query.limit ?? 50) || 50, 1), 200);
  let q = supabaseAdmin.from('tally_invoices')
    .select('id, distributor_id, salesman_id, voucher_no, voucher_type, party_name, voucher_date, amount, is_cancelled, reference, pulled_at')
    .eq('integration_id', integ.id);
  if (req.query.unmatched === '1' || req.query.unmatched === 'true') q = q.is('distributor_id', null);
  const { data, error } = await q.order('voucher_date', { ascending: false, nullsFirst: false })
    .order('pulled_at', { ascending: false }).limit(limit);
  // A tenant that has not run the migration has no table; say so rather than 500ing.
  if (error) return badRequest(res, error.message);
  return ok(res, data ?? []);
});

export const listMasters = asyncHandler<AuthRequest>(async (req, res) => {
  const integ = await loadTallyIntegration(req.user!.org_id, req.params.id, req.user);
  if (!integ) return notFound(res, 'Tally integration not found');
  const kind = req.query.kind === 'party' ? 'party' : 'stock_item';
  const limit = Math.min(Math.max(Number(req.query.limit ?? 100) || 100, 1), 500);
  const offset = Math.max(Number(req.query.offset ?? 0) || 0, 0);
  let q = supabaseAdmin.from('distribution_tally_masters')
    .select('id, kind, tally_guid, name, data, status, matched_ref_id, match_method, last_seen_at', { count: 'exact' })
    .eq('integration_id', integ.id).eq('kind', kind);
  const status = req.query.status as string | undefined;
  if (status && ['new', 'matched', 'imported', 'ignored'].includes(status)) q = q.eq('status', status);
  const term = String(req.query.q ?? '').trim().replace(/[%,()]/g, ' ');
  if (term) q = q.ilike('name', `%${term}%`);
  const { data, error, count } = await q.order('name').range(offset, offset + limit - 1);
  if (error) return badRequest(res, error.message);
  return ok(res, { items: data ?? [], total: count ?? 0 });
});

/** body: { kind, action: 'import'|'ignore'|'link', ids?: uuid[], all_new?: boolean, link_to?: uuid } */
export const actOnMasters = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  const integ = await loadTallyIntegration(user.org_id, req.params.id, user);
  if (!integ) return notFound(res, 'Tally integration not found');
  const { action, ids, all_new, link_to } = req.body as { kind?: string; action?: string; ids?: unknown[]; all_new?: boolean; link_to?: string };
  const kind: MasterKind = req.body.kind === 'party' ? 'party' : 'stock_item';
  if (!['import', 'ignore', 'link'].includes(action ?? '')) return badRequest(res, 'action must be import, ignore or link');

  let q = supabaseAdmin.from('distribution_tally_masters').select('*')
    .eq('integration_id', integ.id).eq('kind', kind);
  if (all_new) q = q.eq('status', 'new').limit(2000);
  else {
    const good = (ids ?? []).filter(isUuid);
    if (good.length === 0) return badRequest(res, 'ids required');
    q = q.in('id', good.slice(0, 500));
  }
  const { data: rows, error } = await q;
  if (error) return badRequest(res, error.message);
  const items = rows ?? [];
  const now = new Date().toISOString();

  if (action === 'ignore') {
    await supabaseAdmin.from('distribution_tally_masters').update({ status: 'ignored', updated_at: now })
      .in('id', items.map(i => i.id as string)).neq('status', 'imported');
    return ok(res, { updated: items.length });
  }

  if (action === 'link') {
    if (items.length !== 1 || !isUuid(link_to)) return badRequest(res, 'link needs exactly one item and link_to');
    const table = kind === 'party' ? 'distributors' : 'skus';
    const { data: target } = await supabaseAdmin.from(table).select('id').eq('id', link_to).eq('org_id', user.org_id).maybeSingle();
    if (!target) return notFound(res, 'Link target not found');
    // One Kinematic record maps to one Tally master (the voucher mapper picks the first).
    await supabaseAdmin.from('distribution_tally_masters').update({ status: 'new', matched_ref_id: null, match_method: null })
      .eq('integration_id', integ.id).eq('kind', kind).eq('matched_ref_id', link_to);
    await supabaseAdmin.from('distribution_tally_masters')
      .update({ status: 'matched', matched_ref_id: link_to, match_method: 'manual', updated_at: now }).eq('id', items[0].id as string);
    return ok(res, { updated: 1 });
  }

  // import — records land under the Tally connection's own company when it is pinned to one
  const pinned = pinnedCompany(integ.config as Record<string, unknown> | null);
  const companyId = pinned ?? user.client_id ?? null;
  // Only a connection pinned to a company feeds that company's price list (other imports are unchanged).
  const priceListId = pinned && kind === 'stock_item' ? await ensureCompanyPriceList(user.org_id, pinned, user.id) : null;
  const results = { created: 0, unpriced: 0, failed: [] as Array<{ name: string; error: string }> };
  for (const it of items) {
    if (it.status === 'imported' || it.status === 'matched') continue;
    const d = (it.data ?? {}) as Record<string, unknown>;
    let refId: string | null = null; let errMsg: string | null = null;
    if (kind === 'party') {
      const gstin = cleanGstin(d.gstin);
      const days = Number(d.credit_period_days);
      // What the dealer already owed in Tally, carried forward so Kinematic does
      // not start them at zero. Null (an older connector that sends no balance)
      // leaves the column at its 0 default.
      const openingBalance = tallyOpeningBalance(d);
      const dealerRow = {
        org_id: user.org_id, client_id: companyId, created_by: user.id,
        name: it.name, code: partyCode(it.tally_guid as string), legal_name: it.name,
        gstin, pan: gstin ? gstin.slice(2, 12) : null, state_code: gstin ? gstin.slice(0, 2) : null,
        contact_name: (d.contact as string) || null, contact_mobile: (d.phone as string) || null, email: (d.email as string) || null,
        address: { line1: d.address ?? '', city: d.city ?? '', state: d.state ?? '', pincode: d.pincode ?? '' },
        credit_limit: Number(d.credit_limit) > 0 ? Number(d.credit_limit) : 0,
        payment_terms_days: Number.isFinite(days) && days > 0 ? Math.floor(days) : 0,
        customer_class: 'distributor', is_active: true,
        ...(openingBalance === null ? {} : {
          opening_balance: openingBalance,
          opening_balance_as_on: now.slice(0, 10),
          opening_balance_source: 'tally',
          opening_balance_at: now,
        }),
        // This dealer came FROM Tally — mark it in-sync so the enqueue poller doesn't
        // immediately push it back up as an "edit" (two-way loop guard).
        tally_synced_at: now,
      };
      // `tally_synced_at` comes with the two-way-sync migration and the opening-balance
      // columns with distributor_opening_balance.sql; on a database without either, the
      // dealer still imports — just without the loop guard / carried-forward balance.
      let ins = await supabaseAdmin.from('distributors').insert(dealerRow).select('id').single();
      if (ins.error && /tally_synced_at|opening_balance/i.test(ins.error.message)) {
        const { tally_synced_at: _g, opening_balance: _b, opening_balance_as_on: _d,
                opening_balance_source: _s, opening_balance_at: _t, ...core } = dealerRow as Record<string, unknown>;
        ins = await supabaseAdmin.from('distributors').insert(core).select('id').single();
      }
      const row = ins.data; const e = ins.error;
      refId = row?.id ?? null; errMsg = e?.message ?? null;
    } else {
      const { data: row, error: e } = await supabaseAdmin.from('skus').insert({
        org_id: user.org_id, client_id: companyId,
        sku_code: (d.part_number as string) || `TLY-${(it.tally_guid as string).slice(-8).toUpperCase()}`,
        name: it.name, unit: (d.unit as string) || 'PCS', category: (d.category as string) || null,
        tally_stock_item_name: it.name,       // exact Tally spelling, used by vouchers
      }).select('id').single();
      refId = row?.id ?? null; errMsg = e?.message ?? null;
      if (refId) {
        const { error: e2 } = await supabaseAdmin.from('product_distribution_ext').insert({
          sku_id: refId, org_id: user.org_id, client_id: companyId,
          hsn_code: (d.hsn_code as string) || null, gst_rate: Number(d.gst_rate) || 0,
          uom: (d.unit as string) || 'PCS', mrp: Number(d.mrp) || Number(d.rate) || 0, is_active: true,
        });
        if (e2) errMsg = `Created the product but not its tax details: ${e2.message}`;
        if (priceListId) {
          const price = tallyPrice(d);
          if (price === null) results.unpriced++;
          else {
            const { error: e3 } = await supabaseAdmin.from('price_list_items').insert({ price_list_id: priceListId, sku_id: refId, base_price: price });
            if (e3 && !errMsg) errMsg = `Created the product but not its price: ${e3.message}`;
          }
        }
      }
    }
    if (refId) {
      await supabaseAdmin.from('distribution_tally_masters')
        .update({ status: 'imported', matched_ref_id: refId, match_method: 'created', updated_at: now }).eq('id', it.id as string);
      results.created++;
    }
    if (errMsg) results.failed.push({ name: it.name as string, error: errMsg });
  }
  return ok(res, results);
});

/**
 * POST /:id/apply-balances — carry Tally's ledger balances onto dealers that are
 * ALREADY linked.
 *
 * The import path above sets the opening balance only for a dealer it creates. A
 * tenant that linked its ledgers before this existed (Solar Seeds linked ~3,300)
 * would otherwise have to re-import everything to get its balances, so this walks
 * the linked party masters and writes the balance each one reports.
 *
 * Idempotent: re-running after a fresh pull refreshes the figures. A master whose
 * ledger reports no balance is skipped rather than zeroed, so a dealer whose
 * balance was typed in by hand is never wiped by an older connector.
 */
export const applyMasterBalances = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  const integ = await loadTallyIntegration(user.org_id, req.params.id, user);
  if (!integ) return notFound(res, 'Tally integration not found');
  const asOn = typeof req.body?.as_on === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.body.as_on)
    ? req.body.as_on : new Date().toISOString().slice(0, 10);
  // Only overwrite a figure that came from Tally before, unless asked to.
  const overwriteManual = req.body?.overwrite_manual === true;

  const now = new Date().toISOString();
  const PAGE = 1000;
  let applied = 0, skipped = 0, failed = 0;
  for (let from = 0; from < 50_000; from += PAGE) {
    const { data: rows, error } = await supabaseAdmin.from('distribution_tally_masters')
      .select('name, data, matched_ref_id')
      .eq('integration_id', integ.id).eq('kind', 'party')
      .in('status', ['matched', 'imported']).not('matched_ref_id', 'is', null)
      .order('tally_guid').range(from, from + PAGE - 1);
    if (error) return badRequest(res, error.message);
    const page = rows ?? [];
    for (const m of page) {
      const balance = tallyOpeningBalance(m.data as Record<string, unknown> | null);
      if (balance === null) { skipped++; continue; }
      let q = supabaseAdmin.from('distributors')
        .update({
          opening_balance: balance, opening_balance_as_on: asOn,
          opening_balance_source: 'tally', opening_balance_at: now, updated_at: now,
        })
        .eq('id', m.matched_ref_id as string).eq('org_id', user.org_id);
      if (!overwriteManual) q = q.or('opening_balance_source.is.null,opening_balance_source.eq.tally');
      const { error: upErr } = await q;
      if (upErr) {
        // A database without the migration fails every row the same way — stop rather than loop.
        if (/opening_balance/i.test(upErr.message)) {
          return badRequest(res, 'Opening-balance columns are missing. Apply migrations/distributor_opening_balance.sql first.');
        }
        failed++;
      } else applied++;
    }
    if (page.length < PAGE) break;
  }
  await audit(req, 'tally.apply_balances', 'distribution_integrations', integ.id, null, { applied, skipped, failed, as_on: asOn });
  ok(res, { applied, skipped_no_balance: skipped, failed, as_on: asOn },
    applied > 0 ? `Carried ${applied} dealer balances over from Tally` : 'No dealer balances to carry over — pull masters with connector 0.5.3 or newer first');
});

// ── Agent (public, ?key=) ───────────────────────────────────────────────────

/** Exchange a one-time pairing code for the agent's config. Single use. */
export const agentPair = asyncHandler<Request>(async (req, res) => {
  const norm = normalisePairingCode(req.body?.code);
  if (norm.length !== 6) { res.status(400).json({ ok: false, error: 'Enter the 6-character code from the dashboard' }); return; }
  const hash = hashPairingCode(norm);
  // Clear-and-return in one statement so a code can never be redeemed twice.
  const { data: integ } = await supabaseAdmin.from('distribution_integrations')
    .update({ pairing_code_hash: null, pairing_expires_at: null })
    .eq('pairing_code_hash', hash).gt('pairing_expires_at', new Date().toISOString()).eq('provider', 'tally')
    .select('id, agent_secret, config').maybeSingle();
  if (!integ) { res.status(404).json({ ok: false, error: 'That code is invalid or has expired. Generate a new one in the dashboard.' }); return; }
  const base = publicApiBase();
  res.status(200).json({
    ok: true,
    config: {
      integration_id: integ.id,
      agent_secret: integ.agent_secret,
      polling_endpoint: `${base}/api/v1/integrations/tally/jobs/${integ.id}?key=${integ.agent_secret}`,
      report_endpoint: `${base}/api/v1/integrations/tally/jobs/${integ.id}/result?key=${integ.agent_secret}`,
      tally_url: 'http://localhost:9000',
      poll_interval_seconds: 30,
    },
    company_name: (integ.config as TallyIntegrationConfig | null)?.company_name ?? null,
  });
});

/**
 * Connector self-report (public, routed by the pairing code like /pair). When the connector
 * can't finish pairing (bad/expired code, Tally unreachable, startup fault) it posts the reason
 * here, keyed by the code, so the dashboard shows the client's exact error — we can diagnose
 * without touching the client's PC. Best-effort: always 200 so the connector never loops on it,
 * and the code is matched even if expired (it is the shared secret) but is never consumed here.
 */
export const agentPairDiag = asyncHandler<Request>(async (req, res) => {
  const norm = normalisePairingCode(req.body?.code);
  if (norm.length === 6) {
    const stage = (typeof req.body?.stage === 'string' ? req.body.stage : 'pair').slice(0, 40);
    const error = (typeof req.body?.error === 'string' ? req.body.error : 'unknown').slice(0, 500);
    await supabaseAdmin.from('distribution_integrations')
      .update({ agent_last_error: `[${stage}] ${error}`, agent_last_error_at: new Date().toISOString() })
      .eq('pairing_code_hash', hashPairingCode(norm)).eq('provider', 'tally');
  }
  res.status(200).json({ ok: true });
});

async function authAgent(req: Request, res: Response) {
  const id = req.params.id;
  if (!isUuid(id)) { res.status(404).json({ ok: false, error: 'unknown integration' }); return null; }
  const { data: integ } = await supabaseAdmin.from('distribution_integrations')
    .select('id, org_id, client_id, provider, status, agent_secret, config, pending_commands').eq('id', id).maybeSingle();
  if (!integ || integ.provider !== 'tally') { res.status(404).json({ ok: false, error: 'unknown integration' }); return null; }
  if (!verifyAgentSecret(req, integ.agent_secret as string | null)) { res.status(403).json({ ok: false, error: 'bad agent key' }); return null; }
  return integ as { id: string; org_id: string; client_id: string | null; config: TallyIntegrationConfig; pending_commands: Command[] | null };
}

export const agentProfile = asyncHandler<Request>(async (req, res) => {
  const integ = await authAgent(req, res); if (!integ) return;
  const b = req.body ?? {};
  const str = (v: unknown, n = 200) => (typeof v === 'string' ? v.slice(0, n) : undefined);
  const strs = (v: unknown, max = 50) => (Array.isArray(v) ? v.filter(x => typeof x === 'string').slice(0, max).map(x => (x as string).slice(0, 200)) : undefined);
  const profile: TallyProfile = {
    tally_reachable: !!b.tally_reachable,
    tally_error: str(b.tally_error, 400),
    companies: strs(b.companies),
    current_company: str(b.current_company) ?? null,
    ledgers: Array.isArray(b.ledgers)
      ? b.ledgers.slice(0, 5000).filter((l: any) => l && typeof l.name === 'string').map((l: any) => ({ name: l.name.slice(0, 200), parent: str(l.parent) }))
      : undefined,
    voucher_types: strs(b.voucher_types, 100),
    stock_item_count: Number.isFinite(b.stock_item_count) ? Number(b.stock_item_count) : undefined,
    party_count: Number.isFinite(b.party_count) ? Number(b.party_count) : undefined,
  };
  const upd: Record<string, unknown> = {
    tally_profile: profile, tally_profile_at: new Date().toISOString(),
    agent_version: str(b.agent_version, 40) ?? null, last_seen_at: new Date().toISOString(),
  };
  // A short company name ("SOLAR SEEDS") that matches exactly one open company in Tally
  // ("SOLAR SEEDS - (2024 To 2027)") is corrected to Tally's exact name, so vouchers reach it.
  const configured = (integ.config?.company_name ?? '').trim();
  const exact = resolveCompanyName(configured, profile.companies);
  if (configured && exact && exact !== configured) {
    upd.config = { ...(integ.config ?? {}), company_name: exact };
    logger.info({ integration_id: integ.id, from: configured, to: exact }, 'tally: company name matched to the open Tally company');
  }
  await supabaseAdmin.from('distribution_integrations').update(upd).eq('id', integ.id);
  res.status(200).json({ ok: true });
});

/**
 * Fill product prices from Tally where Kinematic has none: the company price list gets Tally's
 * selling rate (else MRP), and the product's own price gets the MRP (else the rate). A price
 * already set in Kinematic is never overwritten. Only for a connection pinned to a company,
 * because the price list belongs to that company.
 */
export async function fillTallyPrices(
  integ: { id: string; org_id: string; config: TallyIntegrationConfig | null },
  items: Array<{ sku_id: string; data: Record<string, unknown> }>,
): Promise<{ list_filled: number; product_filled: number }> {
  const out = { list_filled: 0, product_filled: 0 };
  const pinned = pinnedCompany(integ.config as Record<string, unknown> | null);
  const withPrice = items.filter(i => tallyPrice(i.data) !== null);
  if (!pinned || withPrice.length === 0) return out;
  const priceListId = await ensureCompanyPriceList(integ.org_id, pinned);
  const CHUNK = 40;
  for (let i = 0; i < withPrice.length; i += CHUNK) {
    const part = withPrice.slice(i, i + CHUNK);
    const ids = part.map(p => p.sku_id);
    if (priceListId) {
      const { data: rows } = await supabaseAdmin.from('price_list_items').select('id, sku_id, base_price')
        .eq('price_list_id', priceListId).in('sku_id', ids);
      const bySku = new Map(((rows ?? []) as Array<{ id: string; sku_id: string; base_price: number | string | null }>).map(r => [r.sku_id, r]));
      for (const p of part) {
        const price = tallyPrice(p.data)!;
        const row = bySku.get(p.sku_id);
        if (!row) {
          const { error } = await supabaseAdmin.from('price_list_items').insert({ price_list_id: priceListId, sku_id: p.sku_id, base_price: price });
          if (!error) out.list_filled++;
        } else if (!(Number(row.base_price) > 0)) {
          const { error } = await supabaseAdmin.from('price_list_items').update({ base_price: price }).eq('id', row.id);
          if (!error) out.list_filled++;
        }
      }
    }
    const { data: skus } = await supabaseAdmin.from('skus').select('id, price').eq('org_id', integ.org_id).in('id', ids);
    for (const k of (skus ?? []) as Array<{ id: string; price: number | string | null }>) {
      if (Number(k.price) > 0) continue;
      const d = part.find(p => p.sku_id === k.id)?.data ?? {};
      const mrp = Number(d.mrp) > 0 ? Number(d.mrp) : tallyPrice(d);
      if (mrp && mrp > 0) {
        const { error } = await supabaseAdmin.from('skus').update({ price: Math.round(mrp * 100) / 100 }).eq('id', k.id);
        if (!error) out.product_filled++;
      }
    }
  }
  return out;
}

export const agentMasters = asyncHandler<Request>(async (req, res) => {
  const integ = await authAgent(req, res); if (!integ) return;
  const kind: MasterKind | null = req.body?.kind === 'stock_item' ? 'stock_item' : req.body?.kind === 'party' ? 'party' : null;
  if (!kind) { res.status(400).json({ ok: false, error: 'kind must be stock_item or party' }); return; }
  const rawItems: unknown[] = Array.isArray(req.body?.items) ? req.body.items.slice(0, MAX_MASTERS_PER_POST) : [];
  // One row per Tally GUID: a batch that repeats a GUID must not collide with itself on insert.
  const byGuid = new Map<string, NonNullable<ReturnType<typeof sanitiseMaster>>>();
  for (const it of rawItems.map(sanitiseMaster)) if (it) byGuid.set(it.tally_guid, it);
  const items = Array.from(byGuid.values());
  const now = new Date().toISOString();

  if (items.length > 0) {
    // Existing rows keep their status/match; only data + last_seen are refreshed.
    // Tally GUIDs are ~45 characters, so the lookup goes in small chunks: a whole batch in one
    // .in() overruns PostgREST's URL limit, the lookup fails, every row then looks new and the
    // insert of a second pull collides with the first (HTTP 500 on /masters).
    const have = new Set<string>();
    const linkedSku = new Map<string, string>();   // tally_guid -> sku_id, for products already linked
    const guids = items.map(i => i.tally_guid);
    for (let i = 0; i < guids.length; i += MASTER_LOOKUP_CHUNK) {
      const { data: existing, error: lookErr } = await supabaseAdmin.from('distribution_tally_masters')
        .select('tally_guid, status, matched_ref_id').eq('integration_id', integ.id).eq('kind', kind).in('tally_guid', guids.slice(i, i + MASTER_LOOKUP_CHUNK));
      if (lookErr) { logger.error({ integration_id: integ.id, err: lookErr.message }, 'tally masters lookup failed'); res.status(500).json({ ok: false, error: 'lookup failed' }); return; }
      for (const e of existing ?? []) {
        have.add(e.tally_guid as string);
        if (kind === 'stock_item' && e.matched_ref_id && (e.status === 'matched' || e.status === 'imported')) linkedSku.set(e.tally_guid as string, e.matched_ref_id as string);
      }
    }
    const fresh = items.filter(i => !have.has(i.tally_guid));
    const known = items.filter(i => have.has(i.tally_guid));

    for (const it of known) {
      const { tally_guid, name, ...data } = it;
      await supabaseAdmin.from('distribution_tally_masters')
        .update({ name, data, last_seen_at: now, updated_at: now })
        .eq('integration_id', integ.id).eq('kind', kind).eq('tally_guid', tally_guid);
    }

    // Prices Tally reports for products that are already linked fill the gaps in Kinematic.
    if (kind === 'stock_item' && linkedSku.size > 0) {
      const priced = known.filter(it => linkedSku.has(it.tally_guid))
        .map(it => ({ sku_id: linkedSku.get(it.tally_guid)!, data: it as unknown as Record<string, unknown> }));
      try { await fillTallyPrices(integ, priced); }
      catch (e) { logger.warn({ integration_id: integ.id, err: (e as Error).message }, 'tally price fill skipped'); }
    }

    if (fresh.length > 0) {
      // Auto-match against what the org already has, so most rows arrive pre-linked.
      const table = kind === 'party' ? 'distributors' : 'skus';
      const cols = kind === 'party' ? 'id, name, legal_name, gstin' : 'id, name, sku_code';
      const { data: cand } = await supabaseAdmin.from(table).select(cols).eq('org_id', integ.org_id).limit(10000);
      const candidates = (cand ?? []) as unknown as MatchCandidate[];
      const { data: taken } = await supabaseAdmin.from('distribution_tally_masters')
        .select('matched_ref_id').eq('integration_id', integ.id).eq('kind', kind).not('matched_ref_id', 'is', null).limit(20000);
      const used = new Set((taken ?? []).map(t => t.matched_ref_id as string));
      const rows = fresh.map(it => {
        const { tally_guid, name, ...data } = it;
        const m = kind === 'party' ? matchParty({ name, gstin: data.gstin }, candidates.filter(c => !used.has(c.id)))
                                   : matchStockItem({ name, part_number: data.part_number }, candidates.filter(c => !used.has(c.id)));
        if (m) used.add(m.id);
        return {
          org_id: integ.org_id, integration_id: integ.id, kind, tally_guid, name, data,
          status: m ? 'matched' : 'new', matched_ref_id: m?.id ?? null, match_method: m?.method ?? null, last_seen_at: now,
        };
      });
      // ignoreDuplicates: a row stored by an overlapping pull is kept as it is (never a 500).
      const { error } = await supabaseAdmin.from('distribution_tally_masters')
        .upsert(rows, { onConflict: 'integration_id,kind,tally_guid', ignoreDuplicates: true });
      if (error) { logger.error({ integration_id: integ.id, err: error.message }, 'tally masters insert failed'); res.status(500).json({ ok: false, error: 'store failed' }); return; }
    }
  }

  if (req.body?.final === true) {
    await supabaseAdmin.from('distribution_integrations')
      .update({ last_master_sync_at: now, master_sync_requested_at: null }).eq('id', integ.id);
  }
  res.status(200).json({ ok: true, received: items.length });
});

/**
 * Agent reports vouchers exported from Tally — the fetch-back half of two-way order sync.
 * Each voucher carries the REMOTEID we stamped on push (KIN-ORD-/KIN-INV-/KIN-RET-<uuid>);
 * we match it back to our push event and record the Tally status (present | cancelled) plus
 * the Tally voucher id/number. For orders the status is also surfaced on the order row so the
 * dashboard/app can show "Synced to Tally / Cancelled in Tally". Never clobbers the event's
 * own push lifecycle status.
 */
const REMOTE_PREFIX: Record<string, string> = { 'KIN-ORD-': 'orders', 'KIN-INV-': 'invoices', 'KIN-RET-': 'returns', 'KIN-PAY-': 'payments', 'KIN-CRMDEAL-': 'crm_deals' };
export const agentVouchers = asyncHandler<Request>(async (req, res) => {
  const integ = await authAgent(req, res); if (!integ) return;
  const rawItems: unknown[] = Array.isArray(req.body?.items) ? req.body.items.slice(0, MAX_MASTERS_PER_POST) : [];
  const now = new Date().toISOString();
  let matched = 0;

  for (const raw of rawItems) {
    const it = (raw ?? {}) as Record<string, unknown>;
    const remoteId = String(it.remote_id ?? it.remoteid ?? '').trim();
    if (!remoteId) continue;
    let ref_table: string | null = null; let ref_id: string | null = null;
    for (const [p, t] of Object.entries(REMOTE_PREFIX)) {
      if (remoteId.toUpperCase().startsWith(p)) { ref_table = t; ref_id = remoteId.slice(p.length); break; }
    }
    if (!ref_table || !isUuid(ref_id)) continue;

    const isCancelled = it.is_cancelled === true || String(it.is_cancelled ?? '').toLowerCase() === 'yes';
    const tallyStatus = isCancelled ? 'cancelled' : 'present';
    const voucherId = typeof it.master_id === 'string' ? it.master_id.slice(0, 100)
      : (typeof it.voucher_id === 'string' ? it.voucher_id.slice(0, 100) : null);
    const voucherNo = typeof it.voucher_no === 'string' ? it.voucher_no.slice(0, 100) : null;

    const evUpdate: Record<string, unknown> = { tally_status: tallyStatus, tally_checked_at: now };
    if (voucherId) evUpdate.tally_voucher_id = voucherId;
    const { data: evs } = await supabaseAdmin.from('distribution_integration_events')
      .update(evUpdate)
      .eq('integration_id', integ.id).eq('ref_table', ref_table).eq('ref_id', ref_id).select('id');
    if (!(evs ?? []).length) continue;     // not pushed through THIS connection: never touch the row (other companies' connections share the org)
    matched++;

    // Write the Tally voucher number and state back onto the document itself. Invoices, returns
    // and payments gained these columns in migrations/tally_full_sync.sql; an error (column not
    // there yet) is ignored so the pull still completes for orders.
    await supabaseAdmin.from(ref_table)
      .update({ tally_status: tallyStatus, tally_voucher_no: voucherNo, tally_checked_at: now })
      .eq('id', ref_id).eq('org_id', integ.org_id);
  }
  res.status(200).json({ ok: true, received: rawItems.length, matched });
});

/**
 * The connector's sales-voucher pull (client feedback item 8). Vouchers Kinematic pushed are
 * already filtered out on the PC, so everything that arrives here was raised in Tally itself.
 *
 * Batched like /masters: `final: true` closes the pull and writes the summary onto the
 * connection, which is what the dashboard shows. Each batch is additive, so a connector that
 * dies halfway leaves the bills it did send rather than nothing.
 */
export const agentInvoices = asyncHandler<Request>(async (req, res) => {
  const integ = await authAgent(req, res); if (!integ) return;
  const b = (req.body ?? {}) as { items?: unknown; final?: unknown; from?: unknown; to?: unknown; company?: unknown };
  const raw: unknown[] = Array.isArray(b.items) ? b.items.slice(0, MAX_INVOICES_PER_POST) : [];
  const rows = raw.map((r) => normalizeVoucher((r ?? {}) as RawVoucher)).filter((r): r is NonNullable<typeof r> => !!r);

  let summary: PullSummary;
  let created: Awaited<ReturnType<typeof upsertPulledInvoices>>['created'] = [];
  try {
    const out = await upsertPulledInvoices(integ, rows);
    summary = out.summary;
    created = out.created;
  } catch (e) {
    const msg = (e as Error).message?.slice(0, 500) ?? 'could not store pulled invoices';
    await supabaseAdmin.from('distribution_integrations')
      .update({ last_error: msg, agent_last_error: msg, agent_last_error_at: new Date().toISOString() })
      .eq('id', integ.id);
    res.status(500).json({ ok: false, error: msg });
    return;
  }
  // A voucher the connector sent but that carried no party or master id is counted, so a
  // pull that silently drops rows is visible rather than looking like a clean run.
  summary.received = raw.length;

  // Tell each rep ONCE, when the bill first arrives — not again on every re-pull of the
  // window, and never for a cancelled voucher. Best-effort: notify() never throws.
  for (const inv of created) {
    if (!inv.salesman_id) continue;
    const { title, body } = invoiceNotification(inv);
    await notify({
      orgId: integ.org_id, userId: inv.salesman_id, title, body,
      kind: 'tally_invoice',
      data: { distributor_id: inv.distributor_id, voucher_no: inv.voucher_no, amount: inv.amount },
    });
  }

  // Earlier batches of THIS pull are folded in; a previous pull's numbers are not, which is
  // what `batch_token` separates (the window identifies the run).
  const token = `${String(b.from ?? '')}..${String(b.to ?? '')}`;
  const prev = ((await supabaseAdmin.from('distribution_integrations')
    .select('last_invoice_pull').eq('id', integ.id).maybeSingle()).data?.last_invoice_pull ?? null) as
    (PullSummary & { batch_token?: string }) | null;
  const total = mergeSummary(prev && prev.batch_token === token ? prev : emptySummary(), summary);
  await supabaseAdmin.from('distribution_integrations').update({
    last_invoice_pull: {
      ...total, batch_token: token,
      from: typeof b.from === 'string' ? b.from.slice(0, 10) : null,
      to: typeof b.to === 'string' ? b.to.slice(0, 10) : null,
      company: typeof b.company === 'string' ? b.company.slice(0, 200) : null,
      at: new Date().toISOString(),
    },
  }).eq('id', integ.id);
  // The running total closes the pull; mid-pull the connector only needs this batch back.
  res.status(200).json({ ok: true, ...(b.final === true ? total : summary) });
});

export const agentCommandResult = asyncHandler<Request>(async (req, res) => {
  const integ = await authAgent(req, res); if (!integ) return;
  const { command_id, ok: success, error } = req.body as { command_id?: string; ok?: boolean; error?: string };
  if (!isUuid(command_id)) { res.status(400).json({ ok: false, error: 'command_id required' }); return; }
  const remaining = (integ.pending_commands ?? []).filter(c => c.id !== command_id);
  const done = (integ.pending_commands ?? []).find(c => c.id === command_id);
  await supabaseAdmin.from('distribution_integrations').update({
    pending_commands: remaining,
    last_command_result: { command_id, type: done?.type ?? null, label: done?.label ?? null, ok: !!success, error: success ? null : String(error ?? 'failed').slice(0, 500), at: new Date().toISOString() },
    ...(success ? {} : { last_error: String(error ?? 'command failed').slice(0, 500) }),
  }).eq('id', integ.id);
  res.status(200).json({ ok: true });
});
