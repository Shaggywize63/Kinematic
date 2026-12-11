import { Response } from 'express';
import { z } from 'zod';
import { supabaseAdmin } from '../../lib/supabase';
import { AuthRequest } from '../../types';
import { asyncHandler, ok, created, badRequest, notFound, isDemo } from '../../utils';
import { audit } from '../../utils/audit';
import { getDemoDistributors, getDemoLedger } from '../../utils/demoDistribution';

const distributorSchema = z.object({
  name: z.string().min(1),
  code: z.string().min(1).max(32),
  legal_name: z.string().optional(),
  gstin: z.string().regex(/^[0-9A-Z]{15}$/).optional(),
  pan: z.string().regex(/^[A-Z]{5}[0-9]{4}[A-Z]$/).optional(),
  state_code: z.string().regex(/^\d{2}$/).optional(),
  place_of_supply: z.string().optional(),
  address: z.record(z.any()).optional(),
  contact_name: z.string().optional(),
  contact_mobile: z.string().optional(),
  email: z.string().email().optional(),
  credit_limit: z.number().nonnegative().optional(),
  payment_terms_days: z.number().int().nonnegative().optional(),
  customer_class: z.enum(['super_stockist', 'distributor', 'wholesaler']).optional(),
  assigned_brands: z.array(z.string().uuid()).optional(),
  region: z.string().optional(),
  city_id: z.string().uuid().optional(),
  salesman_id: z.string().uuid().nullable().optional(),  // the sales rep this dealer belongs to
  is_active: z.boolean().optional(),
});

/** Search name, code, legal name, GSTIN and city. Characters that are PostgREST filter syntax are
 *  stripped so a typed comma or bracket can never change the filter. */
export function dealerSearchTerm(raw: unknown): string {
  return String(raw ?? '').trim().replace(/[%,()*\\:"]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
}
function dealerSearchFilter(q: string): string {
  return ['name', 'code', 'legal_name', 'gstin'].map(c => `${c}.ilike.*${q}*`).concat(`address->>city.ilike.*${q}*`).join(',');
}

export const list = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, getDemoDistributors());
  const q = dealerSearchTerm(req.query.q);
  const isActive = req.query.is_active as string | undefined;
  // PostgREST returns at most 1,000 rows per request, so the full dealer book (Solar Seeds has
  // ~1,300 after importing its Tally ledgers) is read page by page.
  const PAGE = 1000;
  const rows: unknown[] = [];
  for (let from = 0; from < 50_000; from += PAGE) {
    let qb = supabaseAdmin.from('distributors').select('*').eq('org_id', user.org_id).order('name').order('id');
    if (q) qb = qb.or(dealerSearchFilter(q));
    if (isActive === 'true') qb = qb.eq('is_active', true);
    if (isActive === 'false') qb = qb.eq('is_active', false);
    const { data, error } = await qb.range(from, from + PAGE - 1);
    if (error) return badRequest(res, error.message);
    rows.push(...(data ?? []));
    if (!data || data.length < PAGE) break;
  }
  ok(res, rows);
});

export const get = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, getDemoDistributors()[0]);
  const { data, error } = await supabaseAdmin.from('distributors').select('*')
    .eq('id', req.params.id).eq('org_id', user.org_id).maybeSingle();
  if (error) return badRequest(res, error.message);
  if (!data) return notFound(res, 'Distributor not found');
  ok(res, data);
});

// Dealers assigned to the calling sales rep — their "my dealers" list (mobile app).
/**
 * Whether this client hands every rep its whole dealer book instead of scoping by
 * `distributors.salesman_id`. Stored per client at
 * `clients.settings.distribution.dealers_visible_to_all_reps`.
 *
 * Defaults to FALSE on purpose, and is deliberately NOT inferred from "this rep has no
 * dealers assigned": Solar Seeds assigns every one of its 269 dealers to a rep AND still
 * has 17 active reps with none, so an inferred fallback would quietly hand those reps the
 * entire book. A tenant that does not assign dealers at all opts in explicitly instead.
 */
async function dealersVisibleToAllReps(clientId: string | null | undefined): Promise<boolean> {
  if (!clientId) return false;
  try {
    const { data } = await supabaseAdmin.from('clients').select('settings').eq('id', clientId).maybeSingle();
    const settings = (data as { settings?: { distribution?: { dealers_visible_to_all_reps?: unknown } } } | null)?.settings;
    return settings?.distribution?.dealers_visible_to_all_reps === true;
  } catch {
    // A missing/unreadable settings blob must never widen what a rep can see.
    return false;
  }
}

export const myDistributors = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, getDemoDistributors());
  const allReps = await dealersVisibleToAllReps(user.client_id);
  const search = dealerSearchTerm(req.query.q ?? req.query.search);
  // Paged: PostgREST stops at 1,000 rows, and a whole-book client has more dealers than that.
  const PAGE = 1000;
  const rows: unknown[] = [];
  for (let from = 0; from < 50_000; from += PAGE) {
    let q = supabaseAdmin.from('distributors').select('*')
      .eq('org_id', user.org_id).eq('is_active', true);
    if (allReps) {
      // Unassigned model: every rep sees the client's whole dealer book. Still hard-scoped to
      // the rep's OWN client, so this can never reach past their tenant.
      if (user.client_id) q = q.eq('client_id', user.client_id);
    } else {
      q = q.eq('salesman_id', user.id);
    }
    if (search) q = q.or(dealerSearchFilter(search));
    const { data, error } = await q.order('name').order('id').range(from, from + PAGE - 1);
    if (error) return badRequest(res, error.message);
    rows.push(...(data ?? []));
    if (!data || data.length < PAGE) break;
  }
  ok(res, rows);
});

export const create = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return created(res, { id: 'demo-new-dist', ...req.body });
  const parsed = distributorSchema.safeParse(req.body);
  if (!parsed.success) return badRequest(res, 'Validation failed', parsed.error.errors);
  const { data, error } = await supabaseAdmin.from('distributors').insert({
    ...parsed.data,
    org_id: user.org_id,
    client_id: user.client_id ?? null,
    created_by: user.id,
  }).select().single();
  if (error) return badRequest(res, error.message);
  await audit(req, 'distributor.create', 'distributors', data.id, null, data);
  created(res, data, 'Distributor created');
});

// ── Bulk import (dealer upload) ──────────────────────────────────────────────
// Accepts { rows: [...] } parsed from the dashboard's CSV upload. Numbers arrive
// as strings from a spreadsheet, so this schema coerces them; empty cells are
// dropped before validation. Rows are validated individually and a per-row
// report is returned so the admin can fix and re-upload only the failures.
const EMPTY = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
const importRowSchema = z.object({
  code: z.string().min(1).max(32),
  name: z.string().min(1),
  legal_name: z.string().optional(),
  gstin: z.string().regex(/^[0-9A-Z]{15}$/, 'GSTIN must be 15 chars').optional(),
  pan: z.string().regex(/^[A-Z]{5}[0-9]{4}[A-Z]$/, 'PAN format invalid').optional(),
  state_code: z.string().regex(/^\d{2}$/, 'state_code must be 2 digits').optional(),
  place_of_supply: z.string().optional(),
  contact_name: z.string().optional(),
  contact_mobile: z.string().optional(),
  email: z.string().email('email invalid').optional(),
  credit_limit: z.coerce.number().nonnegative().optional(),
  payment_terms_days: z.coerce.number().int().nonnegative().optional(),
  customer_class: z.enum(['super_stockist', 'distributor', 'wholesaler']).optional(),
  region: z.string().optional(),
  salesman_id: z.string().uuid().optional(),   // assigned sales rep (or give sales_rep_email instead)
  address: z.record(z.any()).optional(),
});

export const bulkImport = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  const rowsIn: unknown[] = Array.isArray((req.body as { rows?: unknown[] })?.rows) ? (req.body as { rows: unknown[] }).rows : [];
  if (rowsIn.length === 0) return badRequest(res, 'Body must be { rows: [ … ] } with at least one row');
  if (rowsIn.length > 2000) return badRequest(res, 'Too many rows — import at most 2000 at a time');
  if (isDemo(user)) return ok(res, { created: 0, skipped: 0, total: rowsIn.length, errors: [] });

  const errors: Array<{ row: number; code?: string; reason: string }> = [];
  const valid: Array<{ d: z.infer<typeof importRowSchema>; repEmail?: string }> = [];
  const seen = new Set<string>();

  rowsIn.forEach((raw, i) => {
    const rowNo = i + 1;
    const r = (raw ?? {}) as Record<string, unknown>;
    // Normalise: trim strings, drop empties, compose address from flat columns, uppercase code/gstin/pan.
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) {
      if (['address_line1', 'address_line2', 'city', 'pincode'].includes(k)) continue;
      if (!EMPTY(v)) clean[k] = typeof v === 'string' ? v.trim() : v;
    }
    if (typeof clean.code === 'string') clean.code = clean.code.toUpperCase();
    if (typeof clean.gstin === 'string') clean.gstin = clean.gstin.toUpperCase();
    if (typeof clean.pan === 'string') clean.pan = clean.pan.toUpperCase();
    const addr: Record<string, unknown> = {};
    for (const key of ['address_line1', 'address_line2', 'city', 'pincode'] as const) {
      if (!EMPTY(r[key])) addr[key.replace('address_', '')] = String(r[key]).trim();
    }
    if (Object.keys(addr).length) clean.address = addr;

    const repEmail = typeof clean.sales_rep_email === 'string' ? clean.sales_rep_email.trim().toLowerCase() : undefined;
    const parsed = importRowSchema.safeParse(clean);
    if (!parsed.success) { errors.push({ row: rowNo, code: typeof clean.code === 'string' ? clean.code : undefined, reason: parsed.error.errors.map(e => `${e.path.join('.')}: ${e.message}`).join('; ') }); return; }
    const key = parsed.data.code.toLowerCase();
    if (seen.has(key)) { errors.push({ row: rowNo, code: parsed.data.code, reason: 'duplicate code within this file' }); return; }
    seen.add(key);
    valid.push({ d: parsed.data, repEmail });
  });

  // Resolve any sales_rep_email columns to a user id in this org (so dealers can be
  // assigned to a rep straight from the sheet). Unresolvable emails become per-row errors.
  const repEmails = [...new Set(valid.map(v => v.repEmail).filter((e): e is string => !!e))];
  const repMap = new Map<string, string>();
  if (repEmails.length) {
    const { data: reps } = await supabaseAdmin.from('users').select('id, email').eq('org_id', user.org_id).in('email', repEmails);
    for (const r of (reps ?? []) as Array<{ id: string; email: string }>) repMap.set(r.email.toLowerCase(), r.id);
  }

  // Skip codes that already exist in this org (so re-uploading the same file is safe).
  let skipped = 0;
  if (valid.length) {
    const { data: existing } = await supabaseAdmin.from('distributors')
      .select('code').eq('org_id', user.org_id).in('code', valid.map(v => v.d.code));
    const existingSet = new Set((existing ?? []).map((e: { code: string }) => e.code.toLowerCase()));
    const toInsert: Record<string, unknown>[] = [];
    for (const { d, repEmail } of valid) {
      if (existingSet.has(d.code.toLowerCase())) { skipped++; errors.push({ code: d.code, reason: 'already exists — skipped' } as { row: number; code?: string; reason: string }); continue; }
      let salesman_id = d.salesman_id ?? null;
      if (repEmail) {
        const id = repMap.get(repEmail);
        if (!id) { errors.push({ code: d.code, reason: `sales_rep_email not found: ${repEmail}` } as { row: number; code?: string; reason: string }); continue; }
        salesman_id = id;
      }
      toInsert.push({
        ...d,
        salesman_id,
        customer_class: d.customer_class ?? 'distributor',
        place_of_supply: d.place_of_supply ?? d.state_code,
        address: d.address ?? {},
        org_id: user.org_id,
        client_id: user.client_id ?? null,
        created_by: user.id,
      });
    }
    if (toInsert.length) {
      const { data, error } = await supabaseAdmin.from('distributors').insert(toInsert).select('id');
      if (error) return badRequest(res, `Import failed while inserting: ${error.message}`);
      await audit(req, 'distributor.bulk_import', 'distributors', null, null, { created: data?.length ?? 0, skipped, errorCount: errors.length });
      return ok(res, { created: data?.length ?? 0, skipped, total: rowsIn.length, errors });
    }
  }
  return ok(res, { created: 0, skipped, total: rowsIn.length, errors });
});

export const update = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, { id: req.params.id, ...req.body });
  const parsed = distributorSchema.partial().safeParse(req.body);
  if (!parsed.success) return badRequest(res, 'Validation failed', parsed.error.errors);
  const { data: before } = await supabaseAdmin.from('distributors').select('*')
    .eq('id', req.params.id).eq('org_id', user.org_id).maybeSingle();
  if (!before) return notFound(res, 'Distributor not found');
  const { data, error } = await supabaseAdmin.from('distributors')
    .update({ ...parsed.data, updated_at: new Date().toISOString() })
    .eq('id', req.params.id).eq('org_id', user.org_id)
    .select().single();
  if (error) return badRequest(res, error.message);
  await audit(req, 'distributor.update', 'distributors', data.id, before, data);
  ok(res, data, 'Distributor updated');
});

export const remove = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, { id: req.params.id });
  const { data: before } = await supabaseAdmin.from('distributors').select('*')
    .eq('id', req.params.id).eq('org_id', user.org_id).maybeSingle();
  if (!before) return notFound(res, 'Distributor not found');
  const { error } = await supabaseAdmin.from('distributors')
    .update({ is_active: false, updated_at: new Date().toISOString() })
    .eq('id', req.params.id).eq('org_id', user.org_id);
  if (error) return badRequest(res, error.message);
  await audit(req, 'distributor.deactivate', 'distributors', req.params.id, before, { ...before, is_active: false });
  ok(res, { id: req.params.id, is_active: false }, 'Distributor deactivated');
});

// ── Receivables ageing (Wave D) ──────────────────────────────────────────────
// Real AR ageing: apply each distributor's cleared payments FIFO against its
// invoices oldest-first; the unpaid remainder of each invoice is aged by the
// invoice's issue date into 0-30 / 31-60 / 61-90 / 90+ buckets. Replaces the
// former zeros stub. Bounced/cancelled/failed payments do not reduce dues.
const DAY_MS = 86_400_000;
type Ageing = { '0_30': number; '31_60': number; '61_90': number; '90_plus': number };
const emptyAgeing = (): Ageing => ({ '0_30': 0, '31_60': 0, '61_90': 0, '90_plus': 0 });
const DEAD_PAYMENT = new Set(['bounced', 'cancelled', 'failed', 'reversed']);

export type DistBilling = {
  distributor_id: string; invoiced_value: number; paid_value: number;
  outstanding: number; ageing: Ageing; oldest_due_days: number;
};

async function computeBilling(orgId: string, distributorId?: string): Promise<Map<string, DistBilling>> {
  let invQ = supabaseAdmin.from('invoices')
    .select('distributor_id, issued_at, grand_total')
    .eq('org_id', orgId).not('distributor_id', 'is', null).neq('status', 'cancelled').limit(10000);
  if (distributorId) invQ = invQ.eq('distributor_id', distributorId);
  let payQ = supabaseAdmin.from('payments')
    .select('distributor_id, amount, status, bounced_at')
    .eq('org_id', orgId).not('distributor_id', 'is', null).limit(10000);
  if (distributorId) payQ = payQ.eq('distributor_id', distributorId);
  const [{ data: invoices }, { data: payments }] = await Promise.all([invQ, payQ]);

  const invByDist = new Map<string, { issued_at: string; grand_total: number }[]>();
  for (const iv of (invoices as any[]) || []) {
    const arr = invByDist.get(iv.distributor_id) || [];
    arr.push({ issued_at: iv.issued_at, grand_total: Number(iv.grand_total) || 0 });
    invByDist.set(iv.distributor_id, arr);
  }
  const paidByDist = new Map<string, number>();
  for (const p of (payments as any[]) || []) {
    if (p.bounced_at || DEAD_PAYMENT.has((p.status || '').toLowerCase())) continue;
    paidByDist.set(p.distributor_id, (paidByDist.get(p.distributor_id) || 0) + (Number(p.amount) || 0));
  }

  const now = Date.now();
  const out = new Map<string, DistBilling>();
  const dists = new Set<string>([...invByDist.keys(), ...paidByDist.keys()]);
  for (const d of dists) {
    const invs = (invByDist.get(d) || []).sort((a, b) => (a.issued_at || '').localeCompare(b.issued_at || ''));
    let pool = paidByDist.get(d) || 0;
    const invoicedValue = invs.reduce((s, i) => s + i.grand_total, 0);
    const ageing = emptyAgeing();
    let outstanding = 0, oldestDue = 0;
    for (const iv of invs) {
      const applied = Math.min(pool, iv.grand_total);
      pool -= applied;
      const unpaid = iv.grand_total - applied;
      if (unpaid <= 0) continue;
      outstanding += unpaid;
      const ageDays = iv.issued_at ? Math.floor((now - new Date(iv.issued_at).getTime()) / DAY_MS) : 0;
      if (ageDays > oldestDue) oldestDue = ageDays;
      if (ageDays <= 30) ageing['0_30'] += unpaid;
      else if (ageDays <= 60) ageing['31_60'] += unpaid;
      else if (ageDays <= 90) ageing['61_90'] += unpaid;
      else ageing['90_plus'] += unpaid;
    }
    const round2 = (n: number) => Math.round(n * 100) / 100;
    out.set(d, {
      distributor_id: d, invoiced_value: round2(invoicedValue), paid_value: round2(paidByDist.get(d) || 0),
      outstanding: round2(outstanding),
      ageing: { '0_30': round2(ageing['0_30']), '31_60': round2(ageing['31_60']), '61_90': round2(ageing['61_90']), '90_plus': round2(ageing['90_plus']) },
      oldest_due_days: oldestDue,
    });
  }
  return out;
}

// ── Ledger / billing summary (per distributor) ───────────────────────────────
export const billingSummary = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, { open_orders: 8, dispatched: 3, invoiced: 12, paid: 5, ageing: getDemoLedger().ageing });
  const distributorId = req.params.id;

  const { data: orders } = await supabaseAdmin
    .from('orders').select('status')
    .eq('org_id', user.org_id).eq('distributor_id', distributorId);
  const counts = (orders || []).reduce((acc: Record<string, number>, o: any) => {
    acc[o.status] = (acc[o.status] || 0) + 1;
    return acc;
  }, {});

  const billing = (await computeBilling(user.org_id, distributorId)).get(distributorId);
  const { data: distRow } = await supabaseAdmin.from('distributors')
    .select('credit_limit').eq('id', distributorId).eq('org_id', user.org_id).maybeSingle();
  const creditLimit = Number((distRow as any)?.credit_limit) || 0;
  const outstanding = billing?.outstanding || 0;

  ok(res, {
    open_orders: (counts.placed || 0) + (counts.approved || 0),
    invoiced: (counts.invoiced || 0) + (counts.partially_invoiced || 0),
    cancelled: counts.cancelled || 0,
    invoiced_value: billing?.invoiced_value || 0,
    paid_value: billing?.paid_value || 0,
    outstanding,
    credit_limit: creditLimit,
    credit_available: creditLimit > 0 ? Math.round((creditLimit - outstanding) * 100) / 100 : null,
    credit_utilization_pct: creditLimit > 0 ? Math.round((outstanding / creditLimit) * 1000) / 10 : null,
    oldest_due_days: billing?.oldest_due_days || 0,
    ageing: billing?.ageing || emptyAgeing(),
  });
});

// ── GET /distribution/distributors/ageing — portfolio receivables ────────────
export const ageingPortfolio = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, { rows: [], summary: { outstanding: 0, ageing: emptyAgeing(), over_limit: 0 } });

  const billing = await computeBilling(user.org_id);
  const { data: dists } = await supabaseAdmin.from('distributors')
    .select('id, name, code, credit_limit, payment_terms_days, region').eq('org_id', user.org_id).limit(5000);

  const rows = ((dists as any[]) || []).map((d) => {
    const b = billing.get(d.id);
    const outstanding = b?.outstanding || 0;
    const creditLimit = Number(d.credit_limit) || 0;
    return {
      distributor_id: d.id, distributor_name: d.name, code: d.code || null, region: d.region || null,
      credit_limit: creditLimit, payment_terms_days: d.payment_terms_days ?? null,
      invoiced_value: b?.invoiced_value || 0, paid_value: b?.paid_value || 0,
      outstanding, ageing: b?.ageing || emptyAgeing(), oldest_due_days: b?.oldest_due_days || 0,
      credit_utilization_pct: creditLimit > 0 ? Math.round((outstanding / creditLimit) * 1000) / 10 : null,
      over_limit: creditLimit > 0 && outstanding > creditLimit,
    };
  }).filter((r) => r.outstanding > 0 || r.invoiced_value > 0)
    .sort((a, b) => b.outstanding - a.outstanding);

  const summary = rows.reduce((acc, r) => {
    acc.outstanding += r.outstanding;
    acc.ageing['0_30'] += r.ageing['0_30']; acc.ageing['31_60'] += r.ageing['31_60'];
    acc.ageing['61_90'] += r.ageing['61_90']; acc.ageing['90_plus'] += r.ageing['90_plus'];
    if (r.over_limit) acc.over_limit += 1;
    return acc;
  }, { outstanding: 0, ageing: emptyAgeing(), over_limit: 0 });
  summary.outstanding = Math.round(summary.outstanding * 100) / 100;

  ok(res, { rows, summary });
});
