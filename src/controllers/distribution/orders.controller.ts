import { pickPriceList, isCompanyScoped } from '../../services/distribution/priceListPicker';
import { Response } from 'express';
import { z } from 'zod';
import { supabaseAdmin } from '../../lib/supabase';
import { fetchRelated } from '../../lib/relations';
import { insertOrderWithFreeNo } from '../../services/distribution/orderNumber';
import { AuthRequest } from '../../types';
import { asyncHandler, ok, created, badRequest, notFound, conflict, forbidden, isDemo } from '../../utils';
import { audit } from '../../utils/audit';
import * as incentives from '../../services/distribution/incentive.service';
import { priceCart, haversineMeters, PricerError, CartLineInput } from '../../services/order-pricer';
import { applySchemes, SCHEME_ENGINE_VERSION } from '../../services/scheme-engine';
import { isOurUploadUrl } from '../../utils/upload-signer';
import { summariseTotals } from '../../services/tax';
import { getDemoOrder, getDemoOrderList } from '../../utils/demoDistribution';
import { notify } from '../../services/notify';
import { sendReportCsv, csvDateOnly, type ReportColumn } from '../../utils/reportCsv';
import { withSlipColumns, packColumns, ratePerKg, quantityInKg } from '../../utils/packSize';

// Roles allowed to place an order on behalf of a field user (admin/dashboard
// order entry). A field_executive always books in their own name, whatever the
// body says, so a rep can never plant an order on a colleague.
const CAN_ASSIGN_ROLES = new Set([
  'super_admin', 'admin', 'main_admin', 'sub_admin', 'city_manager', 'supervisor', 'client',
]);
// Roles a dashboard-created order may be assigned to (the field users who work the
// beat). Tenants differ on the label — some use `field_executive`, others
// `executive` — so both count everywhere a "field rep" is meant.
const FIELD_USER_ROLES = ['field_executive', 'executive'];
const isFieldRole = (role: unknown): boolean => FIELD_USER_ROLES.includes(String(role));

// Admin-tier roles (mirrors TENANT_ADMIN_ROLES / isTenantAdmin in
// middleware/auth) — kept local to avoid importing the auth middleware into this
// hot path. A `supervisor` is deliberately NOT here: only true admins skip
// approval. An order BOOKED BY one of these roles is treated as pre-authorised.
const ADMIN_TIER_ROLES = new Set([
  'super_admin', 'admin', 'main_admin', 'sub_admin', 'client', 'city_manager',
]);

// Clients where an order BOOKED BY AN ADMIN is created already `approved`,
// skipping the placed→approved step (per the client's request: "if a sale is
// added by an admin there should be no approval"). Vanrakshak is included by
// default; add more client UUIDs via ADMIN_ORDER_AUTOAPPROVE_CLIENT_IDS
// (comma-separated). Tata and every other tenant are UNAFFECTED — they keep the
// normal approval step. Field reps (`executive`) and supervisors are never
// auto-approved, whatever the client.
const VANRAKSHAK_CLIENT_ID = '4413a585-cce9-473e-a7b0-793650427ace';
const ADMIN_ORDER_AUTOAPPROVE_CLIENT_IDS = new Set<string>(
  [VANRAKSHAK_CLIENT_ID, ...(process.env.ADMIN_ORDER_AUTOAPPROVE_CLIENT_IDS || '').split(',')]
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
);

/** True when this client auto-approves admin-booked sales (Vanrakshak + env list). */
export function clientAutoApprovesAdminSales(clientId?: string | null): boolean {
  return !!clientId && ADMIN_ORDER_AUTOAPPROVE_CLIENT_IDS.has(String(clientId).toLowerCase());
}

/** True when THIS user booking an order should have it auto-approved on create. */
function adminOrderAutoApproves(user: { role?: string | null; client_id?: string | null }): boolean {
  return ADMIN_TIER_ROLES.has(String(user.role ?? '').toLowerCase())
    && clientAutoApprovesAdminSales(user.client_id);
}

// Clients where a Book Order may carry ad-hoc CUSTOM line items (a typed product
// name + manual price + qty + GST%, NOT resolved from the catalogue/price list)
// and/or a typed-in dealer name. Vanrakshak by default; extend via
// CUSTOM_ORDER_CLIENT_IDS (comma-separated UUIDs). Every other tenant keeps the
// catalogue-only order flow unchanged.
const CUSTOM_ORDER_CLIENT_IDS = new Set<string>(
  [VANRAKSHAK_CLIENT_ID, ...(process.env.CUSTOM_ORDER_CLIENT_IDS || '').split(',')]
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
);

/** True when this client may add custom/ad-hoc order lines + typed dealers. */
export function clientAllowsCustomOrders(clientId?: string | null): boolean {
  return !!clientId && CUSTOM_ORDER_CLIENT_IDS.has(String(clientId).toLowerCase());
}

/**
 * Resolve a dealer the rep typed by NAME to a distributor id — reusing an
 * existing dealer of the same name (so dealer reporting/stock stay linked) or
 * creating a lightweight one. Only used for custom-order-enabled clients.
 * `distributors.code` is NOT NULL + unique per org, so a created dealer gets a
 * generated code.
 */
async function resolveOrCreateDealer(
  user: { org_id: string; client_id?: string | null; id: string },
  dealerName: string,
): Promise<{ id: string } | { error: string }> {
  const name = dealerName.trim();
  if (!name) return { error: 'Dealer name is empty' };
  let q = supabaseAdmin.from('distributors').select('id')
    .eq('org_id', user.org_id).ilike('name', name).eq('is_active', true);
  if (user.client_id) q = q.eq('client_id', user.client_id);
  const { data: existing } = await q.order('created_at', { ascending: true }).limit(1).maybeSingle();
  if (existing?.id) return { id: existing.id };
  const code = `DLR-${Date.now().toString(36).toUpperCase()}${Math.floor(Math.random() * 1000)}`;
  const { data: created, error } = await supabaseAdmin.from('distributors').insert({
    org_id: user.org_id, client_id: user.client_id ?? null, name, code,
    customer_class: 'distributor', is_active: true, created_by: user.id,
  }).select('id').single();
  if (error || !created) return { error: error?.message || 'Could not create dealer' };
  return { id: created.id };
}

/**
 * Resolve who an order is booked for. A field_executive is always themselves.
 * An admin/supervisor/client may pass `salesman_id` to assign the order to a
 * field user; the target is validated to be an active field user in the same
 * org (and, for a client-scoped creator, the same client). Returns the creator
 * when no explicit assignee is given.
 */
async function resolveAssignee(user: any, salesmanId?: string): Promise<{ id: string; assigned: boolean } | { error: string }> {
  if (isFieldRole(user.role)) return { id: user.id, assigned: false };
  if (!salesmanId || salesmanId === user.id) return { id: user.id, assigned: false };
  if (!CAN_ASSIGN_ROLES.has(String(user.role))) return { error: 'You are not allowed to assign orders to other users' };
  const { data: target } = await supabaseAdmin.from('users')
    .select('id, role, is_active, client_id, org_id')
    .eq('id', salesmanId).eq('org_id', user.org_id).maybeSingle();
  if (!target) return { error: 'Assigned field user not found in your organisation' };
  if (target.is_active === false) return { error: 'Assigned field user is inactive' };
  if (!FIELD_USER_ROLES.includes(String(target.role))) return { error: 'Orders can only be assigned to a field user' };
  // A client-scoped admin may only assign within their own client.
  if (user.client_id && target.client_id && target.client_id !== user.client_id) {
    return { error: 'Assigned field user belongs to a different client' };
  }
  return { id: salesmanId, assigned: true };
}

const lineSchema = z.object({
  sku_id: z.string().uuid(),
  qty: z.number().int().positive(),
  uom: z.string().optional(),
});

// Ad-hoc / custom line: a typed product name + manual price + qty + GST%, not
// resolved from the catalogue. GST is applied on the manual price (intra-state →
// CGST+SGST, inter-state → IGST), matching the catalogue lines' tax treatment.
const customLineSchema = z.object({
  product_name: z.string().trim().min(1).max(200),
  qty: z.number().int().positive(),
  unit_price: z.number().nonnegative(),
  gst_rate: z.number().min(0).max(100).default(0),
  uom: z.string().max(20).optional(),
});

const orderInputSchema = z.object({
  // Either an outlet (retail/beat model) or a distributor (dealer-direct model,
  // e.g. Solar Seeds) must be supplied. A dealer-direct order carries no outlet;
  // the dealer IS the customer, so outlet_id is null and the catalogue/pricing is
  // resolved straight from the distributor's customer_class/region.
  outlet_id: z.string().uuid().optional(),
  distributor_id: z.string().uuid().optional(),
  visit_id: z.string().uuid().optional(),
  // Admin/dashboard only: assign the order to a field user. Ignored (self) for a
  // field_executive. Validated in resolveAssignee().
  salesman_id: z.string().uuid().optional(),
  items: z.array(lineSchema).max(200).default([]),
  // Ad-hoc custom lines (custom-order-enabled clients only). Merged into the
  // order alongside any catalogue `items`.
  custom_items: z.array(customLineSchema).max(200).optional(),
  // Dealer typed by name instead of picking an existing distributor
  // (custom-order-enabled clients only); resolved/created server-side.
  dealer_name: z.string().trim().max(200).optional(),
  gps: z.object({ lat: z.number(), lng: z.number() }).optional(),
  notes: z.string().max(500).optional(),
  // Photo of the paper order slip the rep is keying in from. Validated against
  // the signed-upload flow below — an unchecked URL here would let a caller
  // hang arbitrary content off an order every approver opens.
  order_copy_url: z.string().url().max(1000).optional(),
  client_total: z.number().optional(),
}).refine((d) => Boolean(d.outlet_id || d.distributor_id || (d.dealer_name && d.dealer_name.trim())), {
  message: 'A dealer is required (outlet, distributor, or dealer name)',
  path: ['distributor_id'],
}).refine((d) => (d.items?.length || 0) + (d.custom_items?.length || 0) >= 1, {
  message: 'At least one item (catalogue or custom) is required',
  path: ['items'],
});

// ── List + detail (admin/dashboard) ─────────────────────────────────────────
export const list = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, getDemoOrderList());
  const status = req.query.status as string | undefined;
  const distributorId = req.query.distributor_id as string | undefined;
  const salesmanId = req.query.salesman_id as string | undefined;
  const outletId = req.query.outlet_id as string | undefined;
  const from = req.query.from as string | undefined;
  const to = req.query.to as string | undefined;

  let q = supabaseAdmin.from('orders')
    .select('*, order_items(*)')
    .eq('org_id', user.org_id)
    .order('placed_at', { ascending: false })
    .limit(Math.min(parseInt(req.query.limit as string) || 50, 200));

  if (status) q = q.eq('status', status);
  if (distributorId) q = q.eq('distributor_id', distributorId);
  if (salesmanId) q = q.eq('salesman_id', salesmanId);
  if (outletId) q = q.eq('outlet_id', outletId);
  if (from) q = q.gte('placed_at', from);
  if (to) q = q.lte('placed_at', to);

  const { data, error } = await q;
  if (error) return badRequest(res, error.message);
  ok(res, data);
});

// ── Orders report / export (admin) ──────────────────────────────────────────
// Shares the exact filters of `list` (status / distributor / salesman / outlet /
// date range). Default emits a downloadable CSV; `?format=json` returns
// { columns, rows, count } for inline display. One order per row with resolved
// outlet / salesman / distributor names so the CSV is readable on its own.
export const report = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  const status = req.query.status as string | undefined;
  const distributorId = req.query.distributor_id as string | undefined;
  const salesmanId = req.query.salesman_id as string | undefined;
  const outletId = req.query.outlet_id as string | undefined;
  const from = req.query.from as string | undefined;
  const to = req.query.to as string | undefined;

  let q = supabaseAdmin.from('orders')
    .select('*, order_items(id)')
    .eq('org_id', user.org_id)
    .order('placed_at', { ascending: false })
    .limit(Math.min(parseInt(req.query.limit as string) || 5000, 10000));
  if (status) q = q.eq('status', status);
  if (distributorId) q = q.eq('distributor_id', distributorId);
  if (salesmanId) q = q.eq('salesman_id', salesmanId);
  if (outletId) q = q.eq('outlet_id', outletId);
  if (from) q = q.gte('placed_at', from);
  if (to) q = q.lte('placed_at', to);

  const { data, error } = await q;
  if (error) return badRequest(res, error.message);
  const rows = (data || []) as any[];

  // Resolve ids → names in bulk (best-effort; missing relations leave a blank).
  const [outlets, salesmen, distributors] = await Promise.all([
    fetchRelated('stores', rows.map((r) => r.outlet_id), 'name'),
    fetchRelated('users', rows.map((r) => r.salesman_id), 'name'),
    fetchRelated('distributors', rows.map((r) => r.distributor_id), 'name'),
  ]);
  const nameOf = (m: Map<string, Record<string, unknown>>, id: unknown): string =>
    (id && (m.get(String(id))?.name as string)) || '';

  const cols: Array<ReportColumn<any>> = [
    { label: 'Order No', get: (r) => r.order_no },
    { label: 'Date', get: (r) => csvDateOnly(r.placed_at) },
    { label: 'Status', get: (r) => r.status },
    { label: 'Outlet', get: (r) => nameOf(outlets, r.outlet_id) },
    { label: 'Field User', get: (r) => nameOf(salesmen, r.salesman_id) },
    { label: 'Distributor', get: (r) => nameOf(distributors, r.distributor_id) },
    { label: 'Items', get: (r) => (Array.isArray(r.order_items) ? r.order_items.length : 0) },
    { label: 'Subtotal', get: (r) => r.subtotal },
    { label: 'Discount', get: (r) => r.discount_total },
    { label: 'Scheme', get: (r) => r.scheme_total },
    { label: 'Taxable', get: (r) => r.taxable_value },
    { label: 'CGST', get: (r) => r.cgst },
    { label: 'SGST', get: (r) => r.sgst },
    { label: 'IGST', get: (r) => r.igst },
    { label: 'Cess', get: (r) => r.cess },
    { label: 'Grand Total', get: (r) => r.grand_total },
  ];
  sendReportCsv(req, res, 'orders', cols, rows);
});

export const get = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, getDemoOrder());
  const { data, error } = await supabaseAdmin.from('orders')
    .select('*, order_items(*)')
    .eq('id', req.params.id).eq('org_id', user.org_id).maybeSingle();
  if (error) return badRequest(res, error.message);
  if (!data) return notFound(res, 'Order not found');
  // The seller (distributor), so the mobile "Print Bill" receipt can show the company name + GSTIN on the
  // header, not just the outlet. Looked up by id rather than embedded through a foreign key: not every
  // tenant database has a constraint from orders.distributor_id, and a missing one used to fail the whole
  // order detail with "Could not find a relationship ...". Same shape as the embed (null when absent).
  const sellers = await fetchRelated('distributors', [(data as { distributor_id?: unknown }).distributor_id],
    'name, gstin, address, state_code, place_of_supply');
  // The order slip is written in kilograms (VARIETY / PKG / QTY / RATE per kg),
  // so every line carries its derived pack columns. Derived on read from the
  // `sku_name` the line snapshotted, which is why an order keeps the pack size
  // it was taken at even after Tally renames the item.
  ok(res, {
    ...data,
    order_items: withSlipColumns((data as { order_items?: any[] }).order_items),
    distributor: sellers.get(String((data as { distributor_id?: unknown }).distributor_id)) ?? null,
  });
});

// ── Approve ─────────────────────────────────────────────────────────────────
export const approve = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, { id: req.params.id, status: 'approved' });
  const { data: before } = await supabaseAdmin.from('orders').select('*')
    .eq('id', req.params.id).eq('org_id', user.org_id).maybeSingle();
  if (!before) return notFound(res, 'Order not found');
  if (before.status !== 'placed') return conflict(res, `Cannot approve from status=${before.status}`);
  // The read above already verified org membership, but a write without
  // .eq('org_id', ...) would race / be IDOR-vulnerable if a concurrent
  // request changed org assignment between the two queries. Re-scope.
  const { data, error } = await supabaseAdmin.from('orders')
    .update({ status: 'approved', approved_by: user.id, approved_at: new Date().toISOString() })
    .eq('id', req.params.id).eq('org_id', user.org_id).select().single();
  if (error) return badRequest(res, error.message);
  await audit(req, 'order.approve', 'orders', data.id, before, data);
  // Accrue the rep's incentive, if this client has a rule that earns on approval. Fire-and-forget
  // on purpose: an incentive problem must never fail an order approval, and the UNIQUE(order_id)
  // guard means a retry cannot double-pay.
  incentives.accrueInBackground(data);
  ok(res, data, 'Order approved');
});

// ── Cancel ──────────────────────────────────────────────────────────────────
export const cancel = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, { id: req.params.id, status: 'cancelled' });
  const reason = (req.body?.reason || '').toString().slice(0, 500);
  const { data: before } = await supabaseAdmin.from('orders').select('*')
    .eq('id', req.params.id).eq('org_id', user.org_id).maybeSingle();
  if (!before) return notFound(res, 'Order not found');
  if (['invoiced', 'partially_invoiced', 'cancelled'].includes(before.status)) {
    return conflict(res, `Cannot cancel from status=${before.status}`);
  }
  // Salesman can cancel only their own placed orders.
  if (isFieldRole(user.role) && before.salesman_id !== user.id) {
    return forbidden(res, 'Cannot cancel another FE\'s order');
  }
  const { data, error } = await supabaseAdmin.from('orders')
    .update({ status: 'cancelled', cancelled_by: user.id, cancelled_at: new Date().toISOString(), cancel_reason: reason })
    .eq('id', req.params.id).eq('org_id', user.org_id).select().single();
  if (error) return badRequest(res, error.message);
  await audit(req, 'order.cancel', 'orders', data.id, before, data);
  // An order that already earned its incentive (earn_on = 'placed' or 'approved') must give it
  // back. Reversed, not deleted, so the clawback stays visible in the ledger.
  incentives.reverseInBackground(data.id, reason || 'Order cancelled');
  ok(res, data, 'Order cancelled');
});

// ── Preview / Create (used by both salesman + dashboard) ────────────────────
// Exported so the distribution AI "Place in Orders" path can reuse the exact
// same outlet → distributor → customer_class/place_of_supply resolution the
// salesman order-create uses (no divergent pricing context).
export async function buildPriceContext(user: any, outletId?: string | null, distributorId?: string) {
  // Outlet is optional: dealer-direct orders (a distributor is the customer) pass
  // no outlet, so there is no store row, no outlet_distribution_ext, no geofence
  // and no outlet ledger — pricing resolves straight from the distributor.
  let outlet: any = null;
  let ext: any = null;
  if (outletId) {
    const { data: o } = await supabaseAdmin.from('stores')
      .select('id, name, lat, lng, city_id')
      .eq('id', outletId).eq('org_id', user.org_id).maybeSingle();
    if (!o) throw new PricerError('OUTLET_NOT_FOUND', 'Outlet not found');
    outlet = o;
    const { data: e } = await supabaseAdmin.from('outlet_distribution_ext')
      .select('*').eq('outlet_id', outletId).maybeSingle();
    ext = e;
  }

  const distId = distributorId || ext?.assigned_distributor_id;
  if (!distId) throw new PricerError('NO_DISTRIBUTOR', outletId ? 'No distributor assigned to outlet' : 'distributor_id required');

  const { data: dist } = await supabaseAdmin.from('distributors')
    .select('id, name, credit_limit, state_code, place_of_supply, region, customer_class, is_active')
    .eq('id', distId).eq('org_id', user.org_id).maybeSingle();
  if (!dist) throw new PricerError('NO_DISTRIBUTOR', 'Distributor not found');
  if (dist.is_active === false) throw new PricerError('DIST_INACTIVE', 'Distributor is inactive');

  const customer_class = ext?.customer_class || dist.customer_class || 'GT';
  const place_of_supply = ext?.state_code || dist.place_of_supply || dist.state_code || null;

  // Credit context. Beat orders use the outlet's advisory ledger mirror
  // (outlet_distribution_ext.credit_limit/current_balance). Dealer-direct orders
  // have no outlet ledger, so fall back to the distributor's own credit_limit with
  // a 0 balance (advisory only — the hard block still lives at invoice-issue).
  const credit = ext ?? (dist.credit_limit != null
    ? { credit_limit: dist.credit_limit, current_balance: 0 }
    : null);

  return { outlet, ext, credit, distributor: dist, customer_class, place_of_supply };
}

/**
 * Order-time credit surfacing. The hard block lives at invoice-issue (the ledger
 * DR post raises CREDIT_LIMIT_EXCEEDED); this is a *soft* signal computed from
 * the outlet's advisory `credit_limit`/`current_balance` (same fields
 * cart-suggest returns) so the cart can warn the rep BEFORE placing. Never
 * blocks placement. `status`: na (no limit set) | ok | warning (>=90% of limit)
 * | exceeded (projected over limit).
 */
export function computeCredit(ext: any, orderValue: number) {
  const rawLimit = ext?.credit_limit;
  const creditLimit = rawLimit != null && Number(rawLimit) > 0 ? Number(rawLimit) : null;
  const currentBalance = Number(ext?.current_balance || 0);
  const projected = Math.round((currentBalance + orderValue) * 100) / 100;
  if (creditLimit == null) {
    return {
      credit_limit: null, current_balance: currentBalance, order_value: orderValue,
      projected_balance: projected, available: null, utilization_pct: null,
      status: 'na' as const,
    };
  }
  const available = Math.round((creditLimit - currentBalance) * 100) / 100;
  let status: 'ok' | 'warning' | 'exceeded';
  if (projected > creditLimit) status = 'exceeded';
  else if (projected >= creditLimit * 0.9) status = 'warning';
  else status = 'ok';
  return {
    credit_limit: creditLimit, current_balance: currentBalance, order_value: orderValue,
    projected_balance: projected, available, utilization_pct: Math.round((projected / creditLimit) * 100),
    status,
  };
}

export const preview = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  const parsed = orderInputSchema.safeParse(req.body);
  if (!parsed.success) return badRequest(res, 'Validation failed', parsed.error.errors);
  if (isDemo(user)) {
    const order = getDemoOrder();
    return ok(res, { lines: order.items, totals: { subtotal: order.subtotal, taxable_value: order.taxable_value, cgst: order.cgst, sgst: order.sgst, igst: order.igst, cess: order.cess, grand_total: order.grand_total, discount_total: order.discount_total, round_off: 0 }, applied_schemes: [], price_list_version: 1, intra_state: true, credit: computeCredit({ credit_limit: 50000, current_balance: 12000 }, order.grand_total) });
  }

  try {
    const ctx = await buildPriceContext(user, parsed.data.outlet_id, parsed.data.distributor_id);
    const items = parsed.data.items as CartLineInput[];
    const result = await priceCart(items, {
      org_id: user.org_id,
      client_id: user.client_id,
      company_scoped: isCompanyScoped(user),
      customer_class: ctx.customer_class,
      region: ctx.distributor.region,
      distributor_state_code: ctx.distributor.state_code,
      outlet_state_code: ctx.ext?.state_code || null,
      place_of_supply: ctx.place_of_supply,
    });
    // Apply schemes (M3) then re-aggregate totals.
    const schemeOut = await applySchemes(result.lines, {
      org_id: user.org_id,
      client_id: user.client_id ?? null,
      customer_class: ctx.customer_class,
      date: new Date().toISOString().slice(0, 10),
      outlet_id: parsed.data.outlet_id,
      intra_state: result.intra_state,
      brand_ids: [],
    });
    const totals = summariseTotals(schemeOut.lines, { roundOff: true });
    const credit = computeCredit(ctx.credit, totals.grand_total);
    ok(res, { ...result, lines: withSlipColumns(schemeOut.lines), applied_schemes: schemeOut.applied, totals, scheme_total: schemeOut.scheme_total, credit });
  } catch (e: any) {
    if (e instanceof PricerError) return conflict(res, `${e.code}: ${e.message}`);
    throw e;
  }
});

// ── Browsable priced catalogue (order entry) ────────────────────────────────
// Resolves the outlet's active price list (same resolution as the pricer) and
// returns EVERY orderable SKU on it with price / MOQ / uom / mrp, so the cart
// (mobile browse-all, dashboard order entry) isn't limited to the reorder
// suggestions. Reads outlet_id from the route param (salesman) or ?outlet_id=
// (dashboard). Also returns the outlet credit context (order_value 0).
// Build the priced catalogue rows for a set of price-list items. The SKU and
// product-ext lookups are CHUNKED: one `.in('id', skuIds)` with many UUIDs makes a
// long query string that the Kinematic Supabase rejects, so the lookup silently
// returned no rows and every sku_name / mrp / uom came back blank (the Solar Seeds
// 318-SKU list hit this; smaller lists never did). Measured against the live stack:
// 318 ids -> 414, 150/100 ids -> 502, 50 ids -> 200, so batch at 50 (comfortably
// under the limit). Falls back to the skus row (unit / price) when a
// product_distribution_ext row is missing, so uom and MRP still render.
const CATALOGUE_IN_CHUNK = 50;
async function buildCatalogueItems(priceItems: any[]) {
  const skuIds: string[] = (priceItems || []).map((p: any) => p.sku_id);
  const batches: string[][] = [];
  for (let i = 0; i < skuIds.length; i += CATALOGUE_IN_CHUNK) batches.push(skuIds.slice(i, i + CATALOGUE_IN_CHUNK));

  const extMap = new Map<string, any>();
  const skuMap = new Map<string, any>();
  await Promise.all(batches.map(async (ids) => {
    const [{ data: prodExt }, { data: skuRows }] = await Promise.all([
      supabaseAdmin.from('product_distribution_ext')
        .select('sku_id, hsn_code, gst_rate, uom, pack_size, mrp, is_active').in('sku_id', ids),
      supabaseAdmin.from('skus').select('id, name, sku_code, category, unit, price').in('id', ids),
    ]);
    (prodExt || []).forEach((p: any) => extMap.set(p.sku_id, p));
    (skuRows || []).forEach((s: any) => skuMap.set(s.id, s));
  }));

  return (priceItems || [])
    .filter((pi: any) => { const e: any = extMap.get(pi.sku_id); return !e || e.is_active !== false; })
    .map((pi: any) => {
      const e: any = extMap.get(pi.sku_id);
      const s: any = skuMap.get(pi.sku_id);
      // PKG, and what one kilogram of it costs at the listed price — the rep is
      // picking from a slip whose RATE column is per kg while the pack on the
      // shelf is 10 g, and doing that division in their head is the mistake the
      // handwritten slips kept making.
      const pack = packColumns(s?.name);
      return {
        sku_id: pi.sku_id,
        sku_name: s?.name || null,
        sku_code: s?.sku_code || null,
        category: s?.category || null,
        uom: e?.uom || s?.unit || 'PCS',
        pack_size: e?.pack_size || 1,
        ...pack,
        rate_per_kg: ratePerKg(Number(pi.base_price), quantityInKg(1, pack.pack_grams)),
        mrp: Number(e?.mrp || s?.price || 0),
        base_price: Number(pi.base_price),
        min_qty: pi.min_qty ?? null,
        max_qty: pi.max_qty ?? null,
        gst_rate: Number(e?.gst_rate || 0),
      };
    })
    .sort((a, b) =>
      (a.category || '').localeCompare(b.category || '') ||
      (a.sku_name || '').localeCompare(b.sku_name || ''));
}

// Core catalogue resolution shared by the outlet route and the dealer-direct
// (distributor) route. Pass exactly one of outletId / distributorId.
async function resolveCatalogue(
  user: any,
  target: { outletId?: string | null; distributorId?: string | null },
) {
  const ctx = await buildPriceContext(user, target.outletId, target.distributorId || undefined);
  const region = ctx.distributor.region || 'ALL';
  const priceList = await pickPriceList({
    org_id: user.org_id, customer_class: ctx.customer_class, region,
    client_id: user.client_id, company_scoped: isCompanyScoped(user), select: 'id, version',
  });

  const credit = computeCredit(ctx.credit, 0);
  if (!priceList) {
    return { items: [], price_list_id: null, price_list_version: null, customer_class: ctx.customer_class, credit };
  }

  const { data: priceItems } = await supabaseAdmin.from('price_list_items')
    .select('sku_id, base_price, min_qty, max_qty').eq('price_list_id', priceList.id);
  const items = await buildCatalogueItems(priceItems || []);

  return { items, price_list_id: priceList.id, price_list_version: priceList.version, customer_class: ctx.customer_class, credit };
}

// Dealer-direct catalogue: GET /salesman/distributors/:id/catalogue (route param)
// or ?distributor_id= on the admin catalogue. Prices every orderable SKU for the
// dealer's own customer_class/region — no outlet involved.
export const distributorCatalogue = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  const distributorId = (req.params.id || (req.query.distributor_id as string) || '').trim();
  if (!distributorId) return badRequest(res, 'distributor_id required');
  if (isDemo(user)) return ok(res, { items: [], price_list_id: null, price_list_version: null, credit: computeCredit({ credit_limit: 50000, current_balance: 0 }, 0) });
  try {
    ok(res, await resolveCatalogue(user, { distributorId }));
  } catch (e: any) {
    if (e instanceof PricerError) return conflict(res, `${e.code}: ${e.message}`);
    throw e;
  }
});

export const catalogue = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  // Admin catalogue accepts a dealer-direct target too (?distributor_id=).
  const distributorId = (req.query.distributor_id as string || '').trim();
  const outletId = (req.params.id || (req.query.outlet_id as string) || '').trim();
  if (!outletId && !distributorId) return badRequest(res, 'outlet_id or distributor_id required');
  if (isDemo(user)) return ok(res, { items: [], price_list_id: null, price_list_version: null, credit: computeCredit({ credit_limit: 50000, current_balance: 12000 }, 0) });

  try {
    if (!outletId && distributorId) {
      return ok(res, await resolveCatalogue(user, { distributorId }));
    }
    const ctx = await buildPriceContext(user, outletId);
    const region = ctx.distributor.region || 'ALL';
    const priceList = await pickPriceList({
      org_id: user.org_id, customer_class: ctx.customer_class, region,
      client_id: user.client_id, company_scoped: isCompanyScoped(user), select: 'id, version',
    });

    const credit = computeCredit(ctx.credit, 0);
    if (!priceList) {
      return ok(res, { items: [], price_list_id: null, price_list_version: null, customer_class: ctx.customer_class, credit });
    }

    const { data: priceItems } = await supabaseAdmin.from('price_list_items')
      .select('sku_id, base_price, min_qty, max_qty').eq('price_list_id', priceList.id);
    const items = await buildCatalogueItems(priceItems || []);

    ok(res, { items, price_list_id: priceList.id, price_list_version: priceList.version, customer_class: ctx.customer_class, credit });
  } catch (e: any) {
    if (e instanceof PricerError) return conflict(res, `${e.code}: ${e.message}`);
    throw e;
  }
});

export const create = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  const parsed = orderInputSchema.safeParse(req.body);
  if (!parsed.success) return badRequest(res, 'Validation failed', parsed.error.errors);
  if (isDemo(user)) {
    const order = getDemoOrder();
    return created(res, order, 'Order placed (Demo)');
  }

  // The order-copy photo must have come out of our own signed-upload flow.
  // Anything else is a URL a caller chose, shown to every approver who opens
  // the order.
  if (parsed.data.order_copy_url && !isOurUploadUrl(parsed.data.order_copy_url, user.org_id, 'order_copy')) {
    return badRequest(res, 'That order photo was not uploaded through this app. Take the photo again from the order screen.');
  }

  // Custom-order feature gate (a typed dealer and/or ad-hoc custom line items).
  const wantsCustom = Boolean(parsed.data.dealer_name && parsed.data.dealer_name.trim())
    || (parsed.data.custom_items?.length ?? 0) > 0;
  if (wantsCustom && !clientAllowsCustomOrders(user.client_id)) {
    return badRequest(res, 'Custom orders (typed dealer / ad-hoc items) are not enabled for this client');
  }

  // A rep may type a dealer name instead of picking a distributor: resolve it to
  // an existing dealer of that name or create a lightweight one (keeps dealer
  // reporting linked). Only reached for custom-order-enabled clients.
  let distributorId = parsed.data.distributor_id;
  if (!distributorId && !parsed.data.outlet_id && parsed.data.dealer_name?.trim()) {
    const dealer = await resolveOrCreateDealer(user, parsed.data.dealer_name);
    if ('error' in dealer) return badRequest(res, dealer.error);
    distributorId = dealer.id;
  }

  let ctx; let priced; let schemeOut;
  try {
    ctx = await buildPriceContext(user, parsed.data.outlet_id, distributorId);
    const items = parsed.data.items as CartLineInput[];
    priced = await priceCart(items, {
      org_id: user.org_id,
      client_id: user.client_id,
      company_scoped: isCompanyScoped(user),
      customer_class: ctx.customer_class,
      region: ctx.distributor.region,
      distributor_state_code: ctx.distributor.state_code,
      outlet_state_code: ctx.ext?.state_code || null,
      place_of_supply: ctx.place_of_supply,
    });
    schemeOut = await applySchemes(priced.lines, {
      org_id: user.org_id,
      client_id: user.client_id ?? null,
      customer_class: ctx.customer_class,
      date: new Date().toISOString().slice(0, 10),
      outlet_id: parsed.data.outlet_id,
      intra_state: priced.intra_state,
      brand_ids: [],
    });
    // Replace pricer lines + recompute totals after scheme application.
    priced.lines = schemeOut.lines;
    priced.totals = summariseTotals(schemeOut.lines, { roundOff: true });
  } catch (e: any) {
    if (e instanceof PricerError) return conflict(res, `${e.code}: ${e.message}`);
    throw e;
  }

  // ── Ad-hoc / custom line items ──────────────────────────────────────────────
  // Typed product name + manual price + qty + GST%. GST is applied on the manual
  // price with the same intra/inter-state split the catalogue lines use. These
  // carry no sku_id, so they are never price-list priced and never deduct stock.
  const customItemRows: Array<Record<string, unknown>> = [];
  const rawCustom = parsed.data.custom_items ?? [];
  if (rawCustom.length > 0) {
    const r2 = (n: number) => Math.round(n * 100) / 100;
    const intra = priced.intra_state !== false; // default intra-state (CGST+SGST)
    let lineNo = Array.isArray(priced.lines) ? priced.lines.length : 0;
    let addTaxable = 0, addCgst = 0, addSgst = 0, addIgst = 0, addTotal = 0;
    for (const c of rawCustom) {
      const taxable = r2(c.unit_price * c.qty);
      const rate = c.gst_rate || 0;
      const taxAmt = r2(taxable * rate / 100);
      const cgst = intra ? r2(taxAmt / 2) : 0;
      const sgst = intra ? r2(taxAmt - cgst) : 0; // keep cgst+sgst == taxAmt exactly
      const igst = intra ? 0 : taxAmt;
      const total = r2(taxable + cgst + sgst + igst);
      lineNo += 1;
      customItemRows.push({
        sku_id: null, sku_name: c.product_name, sku_code: null, hsn_code: null,
        qty: c.qty, uom: c.uom || 'PCS', pack_size: 1, unit_price: c.unit_price, mrp: 0,
        discount_pct: 0, discount_amt: 0, scheme_id: null, scheme_version: null,
        is_free_good: false, taxable_value: taxable, gst_rate: rate,
        cgst, sgst, igst, cess: 0, total, price_list_version: 0, line_no: lineNo,
        is_custom: true,
      });
      addTaxable += taxable; addCgst += cgst; addSgst += sgst; addIgst += igst; addTotal += total;
    }
    priced.totals.subtotal = r2(priced.totals.subtotal + addTaxable);
    priced.totals.taxable_value = r2(priced.totals.taxable_value + addTaxable);
    priced.totals.cgst = r2(priced.totals.cgst + addCgst);
    priced.totals.sgst = r2(priced.totals.sgst + addSgst);
    priced.totals.igst = r2(priced.totals.igst + addIgst);
    priced.totals.grand_total = r2(priced.totals.grand_total + addTotal);
  }

  // Anti-tamper: client total must match server within ₹0.01. This guards
  // catalogue prices (which the client must not alter). Custom lines carry
  // user-entered prices the server recomputes authoritatively from the same
  // values, so skip the check when any custom line is present — client/server
  // per-line rounding can differ by a paisa and must not reject a legit order.
  if (typeof parsed.data.client_total === 'number' && customItemRows.length === 0) {
    if (Math.abs(parsed.data.client_total - priced.totals.grand_total) > 0.01) {
      return conflict(res, `PRICE_MISMATCH: server=${priced.totals.grand_total} client=${parsed.data.client_total}`);
    }
  }

  // Geofence check.
  let geofence_passed: boolean | null = null;
  let geofence_distance_m: number | null = null;
  if (parsed.data.gps && ctx.outlet && (ctx.outlet as any).lat && (ctx.outlet as any).lng) {
    const ext: any = ctx.ext;
    const radius = ext?.geofence_radius_m || 100;
    geofence_distance_m = haversineMeters(
      parsed.data.gps.lat, parsed.data.gps.lng,
      Number((ctx.outlet as any).lat), Number((ctx.outlet as any).lng),
    );
    geofence_passed = geofence_distance_m <= radius;
  }

  // Salesman caps.
  if (isFieldRole(user.role)) {
    const { data: ext } = await supabaseAdmin.from('salesman_ext').select('*').eq('user_id', user.id).maybeSingle();
    if (ext) {
      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);
      if (ext.single_order_cap_value > 0 && priced.totals.grand_total > Number(ext.single_order_cap_value)) {
        return forbidden(res, `Single order exceeds your cap of ₹${ext.single_order_cap_value}`);
      }
      if (ext.daily_order_cap_value > 0) {
        const { data: today } = await supabaseAdmin.from('orders')
          .select('grand_total').eq('salesman_id', user.id).eq('org_id', user.org_id)
          .gte('placed_at', todayStart.toISOString()).neq('status', 'cancelled');
        const used = (today || []).reduce((s: number, o: any) => s + Number(o.grand_total || 0), 0);
        if (used + priced.totals.grand_total > Number(ext.daily_order_cap_value)) {
          return forbidden(res, `Daily order cap (₹${ext.daily_order_cap_value}) exceeded`);
        }
      }
    }
  }

  // Resolve the field user this order is booked for (self for a rep; an
  // admin/supervisor/client may assign it to a field user via salesman_id).
  const assignee = await resolveAssignee(user, parsed.data.salesman_id);
  if ('error' in assignee) return badRequest(res, assignee.error);

  // Generate order_no (date-stamped per org).
  const { data: orderNoRow } = await supabaseAdmin.rpc('gen_order_no', { p_org: user.org_id });
  const orderNo = orderNoRow || `ORD-${Date.now()}`;

  const idemKey = (req.headers['idempotency-key'] || req.headers['x-idempotency-key']) as string | undefined;

  // Auto-approve: an admin booking a sale for an auto-approve client (Vanrakshak)
  // skips the placed→approved step — the order is created already `approved`.
  const nowIso = new Date().toISOString();
  const autoApprove = adminOrderAutoApproves(user);

  const orderRow: any = {
    org_id: user.org_id,
    client_id: user.client_id ?? null,
    order_no: orderNo,
    outlet_id: parsed.data.outlet_id ?? null,
    distributor_id: ctx.distributor.id,
    salesman_id: assignee.id,
    route_visit_id: parsed.data.visit_id ?? null,
    status: autoApprove ? 'approved' : 'placed',
    placed_at: nowIso,
    approved_by: autoApprove ? user.id : null,
    approved_at: autoApprove ? nowIso : null,
    gps_lat: parsed.data.gps?.lat ?? null,
    gps_lng: parsed.data.gps?.lng ?? null,
    geofence_passed,
    geofence_distance_m,
    device_meta: { user_agent: req.headers['user-agent'] || null },
    price_list_id: priced.price_list_id,
    price_list_version: priced.price_list_version,
    customer_class: ctx.customer_class,
    place_of_supply: ctx.place_of_supply,
    is_reverse_charge: false,
    subtotal: priced.totals.subtotal,
    discount_total: priced.totals.discount_total,
    scheme_total: schemeOut.scheme_total,
    taxable_value: priced.totals.taxable_value,
    cgst: priced.totals.cgst,
    sgst: priced.totals.sgst,
    igst: priced.totals.igst,
    cess: priced.totals.cess,
    round_off: priced.totals.round_off,
    grand_total: priced.totals.grand_total,
    notes: parsed.data.notes ?? null,
    order_copy_url: parsed.data.order_copy_url ?? null,
    idempotency_key: idemKey ?? null,
    created_by: user.id,
  };

  const { data: order, error } = await insertOrderWithFreeNo(orderRow, user.org_id);
  if (error) {
    if (error.code === '23505') return conflict(res, 'Duplicate order (idempotency or order_no)');
    return badRequest(res, error.message);
  }

  const itemRows = priced.lines.map((l) => ({
    order_id: order.id,
    sku_id: l.sku_id,
    sku_name: l.sku_name,
    sku_code: l.sku_code,
    hsn_code: l.hsn_code,
    qty: l.qty,
    uom: l.uom,
    pack_size: l.pack_size,
    unit_price: l.unit_price,
    mrp: l.mrp,
    discount_pct: l.discount_pct,
    discount_amt: l.discount_amt,
    scheme_id: l.scheme_id,
    scheme_version: l.scheme_version,
    is_free_good: l.is_free_good,
    taxable_value: l.taxable_value,
    gst_rate: l.gst_rate,
    cgst: l.cgst,
    sgst: l.sgst,
    igst: l.igst,
    cess: l.cess,
    total: l.total,
    price_list_version: l.price_list_version,
    line_no: l.line_no,
  }));
  // Append any ad-hoc custom lines (typed product + manual price), stamped with
  // this order's id. They already carry the full order_items column shape.
  const allItemRows = [...itemRows, ...customItemRows.map((c) => ({ ...c, order_id: order.id }))];
  const { error: itemsErr } = await supabaseAdmin.from('order_items').insert(allItemRows);
  if (itemsErr) return badRequest(res, itemsErr.message);

  // Persist scheme application proof (one row per applied scheme).
  if (schemeOut.applied.length) {
    await supabaseAdmin.from('scheme_application_log').insert(
      schemeOut.applied.map((a) => ({
        org_id: user.org_id,
        order_id: order.id,
        scheme_id: a.scheme_id,
        scheme_version: a.scheme_version,
        engine_version: SCHEME_ENGINE_VERSION,
        inputs: a.inputs,
        outputs: a.outputs,
      }))
    );
  }

  await audit(req, 'order.create', 'orders', order.id, null, { ...order, items_count: itemRows.length });

  // Notify the assigned field user when an admin/supervisor booked the order for
  // them (never notify a rep about their own order). Best-effort: notify() is
  // gated by the client's enabled kinds and never throws, so it can't fail the
  // order. The per-minute dispatch-pushes cron fans the row out to FCM/APNs.
  if (assignee.assigned) {
    const targetName = (ctx.outlet as any)?.name || (ctx.distributor as any)?.name;
    const outletName = targetName ? ` for ${targetName}` : '';
    await notify({
      orgId: user.org_id,
      userId: assignee.id,
      kind: 'order_assigned',
      title: 'New order assigned',
      body: `Order ${orderNo}${outletName} (₹${priced.totals.grand_total}) was assigned to you.`,
      data: { order_id: order.id, order_no: orderNo, outlet_id: parsed.data.outlet_id ?? null },
    });
  }

  if (autoApprove) {
    // The order was created already `approved`, so mirror the Approve endpoint's
    // side-effects: accrue any approval-time incentive (rule-gated + idempotent
    // via UNIQUE(order_id), so safe here) and record the approval in the audit log.
    await audit(req, 'order.approve', 'orders', order.id,
      { status: 'placed' }, { status: 'approved', approved_by: user.id, approved_at: nowIso });
    incentives.accrueInBackground(order);
  }

  const { data: full } = await supabaseAdmin.from('orders')
    .select('*, order_items(*)').eq('id', order.id).single();
  created(res,
    full ? { ...full, order_items: withSlipColumns((full as { order_items?: any[] }).order_items) } : full,
    autoApprove ? 'Order placed & approved' : 'Order placed');
});
