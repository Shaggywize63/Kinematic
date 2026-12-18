import { Response } from 'express';
import { z } from 'zod';
import { supabaseAdmin } from '../../lib/supabase';
import { AuthRequest } from '../../types';
import { asyncHandler, ok, created, badRequest, notFound, isDemo } from '../../utils';
import { audit } from '../../utils/audit';
import { getDemoDistributors, getDemoLedger } from '../../utils/demoDistribution';
import {
  buildStatement, docsFrom, foldStatement, ageStatement, safeFilePart, Statement,
} from '../../services/distribution/statement.service';
import { statementToXlsx, statementToPdf } from '../../services/distribution/statementRender.service';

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
  // What the dealer owed before Kinematic. Normally carried over from Tally, but an
  // admin can type it in for a dealer that is not in Tally. Negative = the dealer
  // holds an advance with us.
  opening_balance: z.number().optional(),
  opening_balance_as_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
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
  const row: Record<string, unknown> = {
    ...parsed.data,
    org_id: user.org_id,
    client_id: user.client_id ?? null,
    created_by: user.id,
  };
  // A balance typed on the form is 'manual', so a later Tally carry-over leaves it alone.
  if (parsed.data.opening_balance !== undefined) {
    row.opening_balance_source = 'manual';
    row.opening_balance_at = new Date().toISOString();
  }
  const { data, error } = await supabaseAdmin.from('distributors').insert(row).select().single();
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

// ── Bulk opening-balance upload ─────────────────────────────────────────────
// The dealers are already here (3,000+ of them came over from Tally), so the CSV
// dealer import above skips every row as "already exists". This takes a sheet of
// name/code + balance and UPDATES the dealers that match, which is how a client
// loads its carry-forward figures without waiting for the connector on the Tally PC
// to be updated. A figure loaded this way is marked 'manual', so a later Tally
// carry-over leaves it alone unless the admin asks for the overwrite.
const balanceRowSchema = z.object({
  code: z.string().max(64).optional(),
  name: z.string().max(200).optional(),
  opening_balance: z.coerce.number(),
  as_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
}).refine((r) => !!(r.code || r.name), { message: 'give a code or a name' });

export const uploadOpeningBalances = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  const rowsIn: unknown[] = Array.isArray((req.body as { rows?: unknown[] })?.rows) ? (req.body as { rows: unknown[] }).rows : [];
  if (rowsIn.length === 0) return badRequest(res, 'Body must be { rows: [ … ] } with at least one row');
  if (rowsIn.length > 10_000) return badRequest(res, 'Too many rows — upload at most 10,000 at a time');
  if (isDemo(user)) return ok(res, { updated: 0, unmatched: [], ambiguous: [], errors: [], total: rowsIn.length });

  const defaultAsOn = typeof (req.body as { as_on?: unknown })?.as_on === 'string'
    && /^\d{4}-\d{2}-\d{2}$/.test((req.body as { as_on: string }).as_on)
    ? (req.body as { as_on: string }).as_on : new Date().toISOString().slice(0, 10);

  const errors: Array<{ row: number; reason: string }> = [];
  const wanted: Array<{ row: number; code?: string; name?: string; amount: number; asOn: string }> = [];
  rowsIn.forEach((raw, i) => {
    const r = (raw ?? {}) as Record<string, unknown>;
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) if (!EMPTY(v)) clean[k] = typeof v === 'string' ? v.trim() : v;
    const parsed = balanceRowSchema.safeParse(clean);
    if (!parsed.success) { errors.push({ row: i + 1, reason: parsed.error.errors.map(e => `${e.path.join('.') || 'row'}: ${e.message}`).join('; ') }); return; }
    wanted.push({
      row: i + 1, code: parsed.data.code, name: parsed.data.name,
      amount: Math.round(parsed.data.opening_balance * 100) / 100,
      asOn: parsed.data.as_on ?? defaultAsOn,
    });
  });
  if (!wanted.length) return ok(res, { updated: 0, unmatched: [], ambiguous: [], errors, total: rowsIn.length });

  // Index this org's dealers by code and by name. A name shared by two dealers is
  // reported rather than guessed — picking one silently would put a balance on the
  // wrong dealer's ledger.
  const byCode = new Map<string, string>();
  const byName = new Map<string, string | null>();          // null = the name is ambiguous
  const PAGE = 1000;
  for (let from = 0; from < 100_000; from += PAGE) {
    const { data, error } = await supabaseAdmin.from('distributors')
      .select('id, code, name').eq('org_id', user.org_id)
      .order('id').range(from, from + PAGE - 1);
    if (error) return badRequest(res, error.message);
    const page = (data ?? []) as Array<{ id: string; code: string | null; name: string | null }>;
    for (const d of page) {
      if (d.code) byCode.set(d.code.trim().toLowerCase(), d.id);
      const n = (d.name ?? '').trim().toLowerCase();
      if (n) byName.set(n, byName.has(n) ? null : d.id);
    }
    if (page.length < PAGE) break;
  }

  const unmatched: Array<{ row: number; code?: string; name?: string }> = [];
  const ambiguous: Array<{ row: number; name: string }> = [];
  const targets: Array<{ id: string; amount: number; asOn: string }> = [];
  for (const w of wanted) {
    const id = (w.code && byCode.get(w.code.trim().toLowerCase()))
      || (w.name ? byName.get(w.name.trim().toLowerCase()) : undefined);
    if (id === null) { ambiguous.push({ row: w.row, name: w.name! }); continue; }
    if (!id) { unmatched.push({ row: w.row, code: w.code, name: w.name }); continue; }
    targets.push({ id, amount: w.amount, asOn: w.asOn });
  }

  const now = new Date().toISOString();
  let updated = 0, failed = 0;
  const CONCURRENCY = 25;
  for (let i = 0; i < targets.length; i += CONCURRENCY) {
    const results = await Promise.all(targets.slice(i, i + CONCURRENCY).map(async (t) => supabaseAdmin
      .from('distributors')
      .update({
        opening_balance: t.amount, opening_balance_as_on: t.asOn,
        opening_balance_source: 'manual', opening_balance_at: now, updated_at: now,
      })
      .eq('id', t.id).eq('org_id', user.org_id)));
    for (const r of results) {
      if (!r.error) { updated++; continue; }
      // Without the migration every row fails the same way — say so once instead of 3,000 times.
      if (/opening_balance/i.test(r.error.message)) {
        return badRequest(res, 'Opening-balance columns are missing. Apply migrations/distributor_opening_balance.sql first.');
      }
      failed++;
    }
  }

  await audit(req, 'distributor.opening_balances_upload', 'distributors', null, null,
    { updated, failed, unmatched: unmatched.length, ambiguous: ambiguous.length, total: rowsIn.length, as_on: defaultAsOn });
  ok(res, {
    updated, failed, total: rowsIn.length, as_on: defaultAsOn,
    unmatched: unmatched.slice(0, 200), unmatched_count: unmatched.length,
    ambiguous: ambiguous.slice(0, 200), ambiguous_count: ambiguous.length,
    errors: errors.slice(0, 200), error_count: errors.length,
  }, `${updated} dealer balances updated`);
});

// ── Bulk rep assignment ─────────────────────────────────────────────────────
// The sibling of the opening-balance upload, and for the same reason: the dealers
// are already here (3,000+ came over from Tally), so the dealer import above skips
// every row as "already exists" and cannot set an owner. A client's territory list
// is a sheet of dealer + rep, and it changes every season, so this takes that sheet
// and UPDATES `salesman_id` on the dealers that match.
//
// Matching is deliberate rather than clever. A dealer is found by code, then by name
// (exact, then with punctuation and spacing ignored — Tally ledger names are typed by
// hand and "BD - UP-Jaunpur" and "BD-UP-Jaunpur" are the same dealer). A name that two
// dealers share is REPORTED, never guessed: putting a dealer under the wrong rep hides
// it from the right one and sends them someone else's statements. The rep side resolves
// by email, by name, or by an explicit id, with the same rule for a shared name.
const repRowSchema = z.object({
  code: z.string().max(64).optional(),
  name: z.string().max(200).optional(),
  salesman_id: z.string().uuid().optional(),
  sales_rep_email: z.string().max(200).optional(),
  rep_name: z.string().max(200).optional(),
}).refine((r) => !!(r.code || r.name), { message: 'give a dealer code or name' })
  .refine((r) => !!(r.salesman_id || r.sales_rep_email || r.rep_name),
    { message: 'give salesman_id, sales_rep_email or rep_name' });

/** Alphanumerics only, lowercased — so spacing and punctuation cannot miss a match. */
const nameKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

export const uploadRepAssignments = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  const rowsIn: unknown[] = Array.isArray((req.body as { rows?: unknown[] })?.rows) ? (req.body as { rows: unknown[] }).rows : [];
  if (rowsIn.length === 0) return badRequest(res, 'Body must be { rows: [ … ] } with at least one row');
  if (rowsIn.length > 10_000) return badRequest(res, 'Too many rows — upload at most 10,000 at a time');
  if (isDemo(user)) return ok(res, { updated: 0, unchanged: 0, total: rowsIn.length, unmatched: [], ambiguous: [], unknown_reps: [], errors: [] });

  const errors: Array<{ row: number; reason: string }> = [];
  const wanted: Array<{ row: number; code?: string; name?: string; repId?: string; repEmail?: string; repName?: string }> = [];
  rowsIn.forEach((raw, i) => {
    const r = (raw ?? {}) as Record<string, unknown>;
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) if (!EMPTY(v)) clean[k] = typeof v === 'string' ? v.trim() : v;
    const parsed = repRowSchema.safeParse(clean);
    if (!parsed.success) { errors.push({ row: i + 1, reason: parsed.error.errors.map(e => `${e.path.join('.') || 'row'}: ${e.message}`).join('; ') }); return; }
    wanted.push({
      row: i + 1, code: parsed.data.code, name: parsed.data.name,
      repId: parsed.data.salesman_id,
      repEmail: parsed.data.sales_rep_email?.toLowerCase(),
      repName: parsed.data.rep_name,
    });
  });
  if (!wanted.length) return ok(res, { updated: 0, unchanged: 0, total: rowsIn.length, unmatched: [], ambiguous: [], unknown_reps: [], errors });

  // ── resolve the reps ──────────────────────────────────────────────────────
  // Every user in the org, indexed by email and by name. A name two users share is
  // null here and reported, so "RAVI" is never silently assigned to one of two Ravis.
  const repByEmail = new Map<string, string>();
  const repByName = new Map<string, string | null>();
  const repLabel = new Map<string, string>();
  {
    const PAGE = 1000;
    for (let from = 0; from < 100_000; from += PAGE) {
      const { data, error } = await supabaseAdmin.from('users')
        .select('id, name, email').eq('org_id', user.org_id)
        .order('id').range(from, from + PAGE - 1);
      if (error) return badRequest(res, error.message);
      const page = (data ?? []) as Array<{ id: string; name: string | null; email: string | null }>;
      for (const u of page) {
        if (u.email) repByEmail.set(u.email.trim().toLowerCase(), u.id);
        const k = nameKey(u.name ?? '');
        if (k) repByName.set(k, repByName.has(k) ? null : u.id);
        repLabel.set(u.id, u.name || u.email || u.id);
      }
      if (page.length < PAGE) break;
    }
  }

  // ── index this client's dealers ───────────────────────────────────────────
  const byCode = new Map<string, string>();
  const byName = new Map<string, string | null>();          // null = shared by >1 dealer
  const byKey = new Map<string, string | null>();           // punctuation-insensitive
  const repOf = new Map<string, string | null>();           // dealer id → current salesman_id
  {
    const PAGE = 1000;
    for (let from = 0; from < 100_000; from += PAGE) {
      let q = supabaseAdmin.from('distributors')
        .select('id, code, name, salesman_id').eq('org_id', user.org_id);
      // A client admin may only retag their own dealers; an org-level admin (no client)
      // sees the whole book, the same rule the rep-facing dealer list uses.
      if (user.client_id) q = q.eq('client_id', user.client_id);
      const { data, error } = await q.order('id').range(from, from + PAGE - 1);
      if (error) return badRequest(res, error.message);
      const page = (data ?? []) as Array<{ id: string; code: string | null; name: string | null; salesman_id: string | null }>;
      for (const d of page) {
        if (d.code) byCode.set(d.code.trim().toLowerCase(), d.id);
        const n = (d.name ?? '').trim().toLowerCase();
        if (n) byName.set(n, byName.has(n) ? null : d.id);
        const k = nameKey(d.name ?? '');
        if (k) byKey.set(k, byKey.has(k) ? null : d.id);
        repOf.set(d.id, d.salesman_id);
      }
      if (page.length < PAGE) break;
    }
  }

  const unmatched: Array<{ row: number; code?: string; name?: string }> = [];
  const ambiguous: Array<{ row: number; name: string }> = [];
  const unknownReps: Array<{ row: number; rep: string; reason: string }> = [];
  const targets = new Map<string, { row: number; repId: string }>();   // dealer id → winning row
  const conflicts: Array<{ row: number; name?: string; code?: string }> = [];

  for (const w of wanted) {
    // rep first: an unresolvable rep must not look like an unmatched dealer
    let repId: string | undefined;
    if (w.repId) {
      if (!repLabel.has(w.repId)) { unknownReps.push({ row: w.row, rep: w.repId, reason: 'no user with that id in this organisation' }); continue; }
      repId = w.repId;
    } else if (w.repEmail) {
      repId = repByEmail.get(w.repEmail);
      if (!repId) { unknownReps.push({ row: w.row, rep: w.repEmail, reason: 'no user with that email' }); continue; }
    } else if (w.repName) {
      const hit = repByName.get(nameKey(w.repName));
      if (hit === null) { unknownReps.push({ row: w.row, rep: w.repName, reason: 'more than one user has that name — give sales_rep_email instead' }); continue; }
      if (!hit) { unknownReps.push({ row: w.row, rep: w.repName, reason: 'no user with that name' }); continue; }
      repId = hit;
    }
    if (!repId) { unknownReps.push({ row: w.row, rep: '—', reason: 'no rep given' }); continue; }

    const code = w.code?.trim().toLowerCase();
    const exact = w.name ? byName.get(w.name.trim().toLowerCase()) : undefined;
    const loose = w.name !== undefined && exact === undefined ? byKey.get(nameKey(w.name)) : undefined;
    const hit = (code && byCode.get(code)) ?? (exact !== undefined ? exact : loose);
    if (hit === null) { ambiguous.push({ row: w.row, name: w.name! }); continue; }
    if (!hit) { unmatched.push({ row: w.row, code: w.code, name: w.name }); continue; }

    // Two rows naming the same dealer under different reps: keep the first and say so,
    // rather than letting row order decide silently.
    const prior = targets.get(hit);
    if (prior && prior.repId !== repId) { conflicts.push({ row: w.row, code: w.code, name: w.name }); continue; }
    targets.set(hit, { row: w.row, repId });
  }

  // Rows that already name the right rep are counted, not written — re-uploading the
  // same sheet is then free and leaves updated_at alone.
  const writes: Array<{ id: string; repId: string }> = [];
  let unchanged = 0;
  for (const [id, t] of targets) {
    if (repOf.get(id) === t.repId) { unchanged++; continue; }
    writes.push({ id, repId: t.repId });
  }

  const now = new Date().toISOString();
  let updated = 0, failed = 0;
  const CONCURRENCY = 25;
  for (let i = 0; i < writes.length; i += CONCURRENCY) {
    const results = await Promise.all(writes.slice(i, i + CONCURRENCY).map(async (w) => supabaseAdmin
      .from('distributors')
      .update({ salesman_id: w.repId, updated_at: now })
      .eq('id', w.id).eq('org_id', user.org_id)));
    for (const r of results) { if (r.error) failed++; else updated++; }
  }

  // Per-rep tally, so the admin can check the sheet landed the way they read it.
  const perRep: Record<string, number> = {};
  for (const [, t] of targets) perRep[repLabel.get(t.repId) ?? t.repId] = (perRep[repLabel.get(t.repId) ?? t.repId] ?? 0) + 1;

  await audit(req, 'distributor.rep_assignments_upload', 'distributors', null, null,
    { updated, unchanged, failed, unmatched: unmatched.length, ambiguous: ambiguous.length,
      unknown_reps: unknownReps.length, conflicts: conflicts.length, total: rowsIn.length });
  ok(res, {
    updated, unchanged, failed, total: rowsIn.length,
    per_rep: perRep,
    unmatched: unmatched.slice(0, 200), unmatched_count: unmatched.length,
    ambiguous: ambiguous.slice(0, 200), ambiguous_count: ambiguous.length,
    unknown_reps: unknownReps.slice(0, 200), unknown_rep_count: unknownReps.length,
    conflicts: conflicts.slice(0, 200), conflict_count: conflicts.length,
    errors: errors.slice(0, 200), error_count: errors.length,
  }, `${updated} dealer${updated === 1 ? '' : 's'} assigned`);
});

export const update = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, { id: req.params.id, ...req.body });
  const parsed = distributorSchema.partial().safeParse(req.body);
  if (!parsed.success) return badRequest(res, 'Validation failed', parsed.error.errors);
  const { data: before } = await supabaseAdmin.from('distributors').select('*')
    .eq('id', req.params.id).eq('org_id', user.org_id).maybeSingle();
  if (!before) return notFound(res, 'Distributor not found');
  // A hand-typed balance is marked 'manual' so a later Tally carry-over leaves it alone.
  const patch: Record<string, unknown> = { ...parsed.data, updated_at: new Date().toISOString() };
  if (parsed.data.opening_balance !== undefined) {
    patch.opening_balance_source = 'manual';
    patch.opening_balance_at = new Date().toISOString();
  }
  const { data, error } = await supabaseAdmin.from('distributors')
    .update(patch)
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

/**
 * What each dealer already owed before Kinematic, carried over from Tally (see
 * migrations/distributor_opening_balance.sql). Without this every dealer reads as
 * owing nothing on day one and collections figures are meaningless.
 *
 * A database that has not run the migration yields an empty map, so outstanding
 * falls back to invoices-and-payments exactly as before.
 */
async function loadOpeningBalances(orgId: string, distributorId?: string): Promise<Map<string, { amount: number; as_on: string | null }>> {
  const out = new Map<string, { amount: number; as_on: string | null }>();
  let q = supabaseAdmin.from('distributors')
    .select('id, opening_balance, opening_balance_as_on')
    .eq('org_id', orgId).neq('opening_balance', 0).limit(50_000);
  if (distributorId) q = q.eq('id', distributorId);
  const { data, error } = await q;
  if (error) return out;                       // column not there yet — behave as before
  for (const d of (data as any[]) || []) {
    const amount = Number(d.opening_balance) || 0;
    if (amount !== 0) out.set(d.id, { amount, as_on: d.opening_balance_as_on ?? null });
  }
  return out;
}

async function computeBilling(orgId: string, distributorId?: string): Promise<Map<string, DistBilling>> {
  let invQ = supabaseAdmin.from('invoices')
    .select('distributor_id, issued_at, grand_total')
    .eq('org_id', orgId).not('distributor_id', 'is', null).neq('status', 'cancelled').limit(10000);
  if (distributorId) invQ = invQ.eq('distributor_id', distributorId);
  let payQ = supabaseAdmin.from('payments')
    .select('distributor_id, amount, status, bounced_at')
    .eq('org_id', orgId).not('distributor_id', 'is', null).limit(10000);
  if (distributorId) payQ = payQ.eq('distributor_id', distributorId);
  // Bills raised in TALLY itself and pulled through (client feedback item 8). Most clients
  // invoice from Tally, so without these a dealer's outstanding stops at the carry-forward.
  // A tenant whose database has not run migrations/tally_invoice_pull.sql has no such table;
  // the error yields no rows and billing is exactly what it was before.
  let tallyQ = supabaseAdmin.from('tally_invoices')
    .select('distributor_id, voucher_date, amount')
    .eq('org_id', orgId).not('distributor_id', 'is', null).eq('is_cancelled', false).limit(10000);
  if (distributorId) tallyQ = tallyQ.eq('distributor_id', distributorId);

  const [{ data: invoices }, { data: payments }, { data: tallyInvoices }, opening] = await Promise.all([
    invQ, payQ, tallyQ, loadOpeningBalances(orgId, distributorId),
  ]);

  const invByDist = new Map<string, { issued_at: string; grand_total: number }[]>();
  const addInvoice = (distId: string, issued_at: string, total: number) => {
    const arr = invByDist.get(distId) || [];
    arr.push({ issued_at, grand_total: total });
    invByDist.set(distId, arr);
  };
  for (const iv of (invoices as any[]) || []) {
    addInvoice(iv.distributor_id, iv.issued_at, Number(iv.grand_total) || 0);
  }
  for (const tv of (tallyInvoices as any[]) || []) {
    addInvoice(tv.distributor_id, tv.voucher_date ?? '', Number(tv.amount) || 0);
  }
  const paidByDist = new Map<string, number>();
  for (const p of (payments as any[]) || []) {
    if (p.bounced_at || DEAD_PAYMENT.has((p.status || '').toLowerCase())) continue;
    paidByDist.set(p.distributor_id, (paidByDist.get(p.distributor_id) || 0) + (Number(p.amount) || 0));
  }

  const now = Date.now();
  const out = new Map<string, DistBilling>();
  const dists = new Set<string>([...invByDist.keys(), ...paidByDist.keys(), ...opening.keys()]);
  for (const d of dists) {
    const invs = (invByDist.get(d) || []).sort((a, b) => (a.issued_at || '').localeCompare(b.issued_at || ''));
    let pool = paidByDist.get(d) || 0;
    const invoicedValue = invs.reduce((s, i) => s + i.grand_total, 0);
    // The carried-forward balance is the dealer's OLDEST open item: it settles first
    // out of what they have paid and ages from the date it was true as at. A credit
    // balance (an advance they already hold) instead adds to the pool.
    const ob = opening.get(d);
    if (ob && ob.amount < 0) pool += -ob.amount;
    if (ob && ob.amount > 0) {
      invs.unshift({ issued_at: ob.as_on ?? (invs[0]?.issued_at || ''), grand_total: ob.amount });
    }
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
  let { data: distRow } = await supabaseAdmin.from('distributors')
    .select('credit_limit, opening_balance, opening_balance_as_on, opening_balance_source')
    .eq('id', distributorId).eq('org_id', user.org_id).maybeSingle();
  if (!distRow) {                                   // database without the opening-balance migration
    ({ data: distRow } = await supabaseAdmin.from('distributors')
      .select('credit_limit').eq('id', distributorId).eq('org_id', user.org_id).maybeSingle());
  }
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
    // What this dealer owed before Kinematic, so the dashboard can show how much of
    // the outstanding is carried over from Tally rather than billed here.
    opening_balance: Number((distRow as any)?.opening_balance) || 0,
    opening_balance_as_on: (distRow as any)?.opening_balance_as_on ?? null,
    opening_balance_source: (distRow as any)?.opening_balance_source ?? null,
  });
});

// ── GET /distribution/distributors/ageing — portfolio receivables ────────────
export const ageingPortfolio = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, { rows: [], summary: { outstanding: 0, opening_balance: 0, ageing: emptyAgeing(), over_limit: 0 } });

  const billing = await computeBilling(user.org_id);
  const distQ = await supabaseAdmin.from('distributors')
    .select('id, name, code, credit_limit, payment_terms_days, region, opening_balance')
    .eq('org_id', user.org_id).limit(5000);
  let dists = distQ.data as any[] | null;
  if (!dists) {                                   // database without the opening-balance migration
    const legacy = await supabaseAdmin.from('distributors')
      .select('id, name, code, credit_limit, payment_terms_days, region').eq('org_id', user.org_id).limit(5000);
    dists = legacy.data as any[] | null;
  }

  const rows = ((dists as any[]) || []).map((d) => {
    const b = billing.get(d.id);
    const outstanding = b?.outstanding || 0;
    const creditLimit = Number(d.credit_limit) || 0;
    return {
      distributor_id: d.id, distributor_name: d.name, code: d.code || null, region: d.region || null,
      credit_limit: creditLimit, payment_terms_days: d.payment_terms_days ?? null,
      invoiced_value: b?.invoiced_value || 0, paid_value: b?.paid_value || 0,
      opening_balance: Number(d.opening_balance) || 0,
      outstanding, ageing: b?.ageing || emptyAgeing(), oldest_due_days: b?.oldest_due_days || 0,
      credit_utilization_pct: creditLimit > 0 ? Math.round((outstanding / creditLimit) * 1000) / 10 : null,
      over_limit: creditLimit > 0 && outstanding > creditLimit,
    };
  }).filter((r) => r.outstanding > 0 || r.invoiced_value > 0)
    .sort((a, b) => b.outstanding - a.outstanding);

  const summary = rows.reduce((acc, r) => {
    acc.outstanding += r.outstanding;
    // How much of the book is pre-Kinematic, so the dashboard can say "of which carried over".
    if (r.opening_balance > 0) acc.opening_balance += r.opening_balance;
    acc.ageing['0_30'] += r.ageing['0_30']; acc.ageing['31_60'] += r.ageing['31_60'];
    acc.ageing['61_90'] += r.ageing['61_90']; acc.ageing['90_plus'] += r.ageing['90_plus'];
    if (r.over_limit) acc.over_limit += 1;
    return acc;
  }, { outstanding: 0, opening_balance: 0, ageing: emptyAgeing(), over_limit: 0 });
  summary.outstanding = Math.round(summary.outstanding * 100) / 100;
  summary.opening_balance = Math.round(summary.opening_balance * 100) / 100;

  ok(res, { rows, summary });
});

// ── Account statement (item 7: "shareable in Excel / PDF format") ────────────
// GET /api/v1/distribution/distributors/:id/statement?from=&to=&format=json|xlsx|pdf
//
// One builder, three representations — see services/distribution/statement.service.ts. The
// dealer's own copy is the PDF; their accountant wants the Excel; the dashboard renders the
// JSON on screen so a rep can read the balance without downloading anything.
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export const statement = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  const format = String(req.query.format || 'json').toLowerCase();
  if (!['json', 'xlsx', 'pdf'].includes(format)) return badRequest(res, 'format must be json, xlsx or pdf');
  const from = req.query.from ? String(req.query.from) : null;
  const to = req.query.to ? String(req.query.to) : null;
  if (from && !DAY.test(from)) return badRequest(res, 'from must be YYYY-MM-DD');
  if (to && !DAY.test(to)) return badRequest(res, 'to must be YYYY-MM-DD');
  if (from && to && from > to) return badRequest(res, 'from must not be after to');

  // `include_orders` turns the money statement into the full account history the client
  // asked for: the same documents plus every order placed, as memo rows that carry no
  // debit or credit. It is opt-in so the dealer's own PDF stays a money document — an
  // order is not a bill and must not read like one on a statement a dealer is sent.
  const includeOrders = String(req.query.include_orders || '') === 'true';

  // The demo tenant renders the same way a real one does — otherwise "Download PDF" on the
  // demo account hands back a JSON body with a .pdf name.
  const st = isDemo(user)
    ? demoStatement(req.params.id, from, to)
    : await buildStatement(user.org_id, req.params.id, { from, to, clientId: user.client_id ?? null, includeOrders });
  if (!st) return notFound(res, 'Dealer not found');

  if (format === 'json') return ok(res, st);

  const base = `statement-${safeFilePart(st.distributor.code || st.distributor.name)}-${st.period.to}`;
  if (format === 'xlsx') {
    const buf = await statementToXlsx(st);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${base}.xlsx"`);
    return res.send(buf);
  }
  const buf = await statementToPdf(st);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${base}.pdf"`);
  return res.send(buf);
});

/** The demo tenant has no dealers of its own, so the statement is built from fixed rows. */
function demoStatement(id: string, from: string | null, to: string | null): Statement {
  const end = to || new Date().toISOString().slice(0, 10);
  const docs = docsFrom({
    opening: { amount: 125_000, as_on: '2026-04-01' },
    invoices: [
      { invoice_no: 'INV-1041', issued_at: '2026-10-12', grand_total: 86_400, status: 'issued' },
      { invoice_no: 'INV-1088', issued_at: '2026-11-05', grand_total: 142_300, status: 'issued' },
    ],
    payments: [
      { payment_no: 'PAY-0231', received_at: '2026-10-28', amount: 125_000, mode: 'rtgs', reference: 'UTR9912', status: 'cleared' },
      { payment_no: 'PAY-0266', received_at: '2026-11-20', amount: 60_000, mode: 'cheque', reference: '447812', status: 'pending' },
    ],
    returns: [{ return_no: 'RET-014', approved_at: '2026-11-08', total_value: 4_200, reason_code: 'damaged', status: 'credited' }],
  });
  const folded = foldStatement(docs, from, end);
  const aged = ageStatement(docs, end);
  return {
    distributor: {
      id, name: 'Demo Traders', code: 'DEMO-01', gstin: '29ABCDE1234F1Z5',
      contact_name: 'Demo Dealer', contact_mobile: '9000000000', email: null,
      region: 'South', credit_limit: 500_000, payment_terms_days: 30,
    },
    period: { from, to: end },
    ...folded,
    ageing: aged.ageing,
    oldest_due_days: aged.oldest_due_days,
    generated_at: new Date().toISOString(),
  };
}
