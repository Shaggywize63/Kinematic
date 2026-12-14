import { Response } from 'express';
import { z } from 'zod';
import { supabaseAdmin } from '../../lib/supabase';
import { AuthRequest } from '../../types';
import { asyncHandler, ok, created, badRequest, notFound, conflict, isDemo } from '../../utils';
import { audit } from '../../utils/audit';
import { getDemoPriceLists } from '../../utils/demoDistribution';

const priceListSchema = z.object({
  name: z.string().min(1),
  // The pricer looks a list up by the DEALER's own customer_class, and that vocabulary is
  // per tenant ('distributor', 'GOMANT', 'GT', …), not a fixed five. The column is text;
  // an enum here made it impossible to create a list for the classes actually in use —
  // Solar Seeds' own list is 'distributor'.
  customer_class: z.string().min(1).max(64).default('GT'),
  region: z.string().default('ALL'),
  valid_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  valid_to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

// A sheet of prices names the product by its code, not by a UUID an admin cannot type.
// Either identifies the SKU; a code is resolved against this org's SKUs below.
const itemSchema = z.object({
  sku_id: z.string().uuid().optional(),
  sku_code: z.string().min(1).max(64).optional(),
  base_price: z.coerce.number().nonnegative(),
  min_qty: z.coerce.number().int().positive().default(1),
  max_qty: z.coerce.number().int().positive().optional(),
}).refine((i) => !!(i.sku_id || i.sku_code), { message: 'give a sku_id or a sku_code' });

const bulkItemsSchema = z.object({
  items: z.array(itemSchema).min(1).max(2000),
  /** An active list prices FUTURE orders only — placed orders keep the price they stored —
   *  but changing it is still a deliberate act, so it has to be asked for. */
  allow_active: z.boolean().optional(),
});

/** base_price / min_qty / max_qty on one already-priced row. */
const itemPatchSchema = z.object({
  base_price: z.coerce.number().nonnegative().optional(),
  min_qty: z.coerce.number().int().positive().optional(),
  max_qty: z.coerce.number().int().positive().nullable().optional(),
  allow_active: z.boolean().optional(),
}).refine((p) => p.base_price !== undefined || p.min_qty !== undefined || p.max_qty !== undefined,
  { message: 'nothing to change' });

/** The list, or a 404/409 reason. Editing an active list needs allow_active. */
async function loadEditable(orgId: string, id: string, allowActive: boolean | undefined) {
  const { data: pl } = await supabaseAdmin.from('price_lists').select('id, is_active, customer_class, region, version, name')
    .eq('id', id).eq('org_id', orgId).maybeSingle();
  if (!pl) return { pl: null as null, reason: 'notFound' as const };
  if (pl.is_active && !allowActive) {
    return { pl: null as null, reason: 'active' as const };
  }
  return { pl: pl as { id: string; is_active: boolean; customer_class: string; region: string; version: number; name: string }, reason: null };
}

const ACTIVE_MSG = 'This price list is active. Pass allow_active to change prices on it (placed orders keep the price they stored), or clone it to a new version.';

export const list = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, getDemoPriceLists());
  const { data, error } = await supabaseAdmin.from('price_lists')
    .select('*').eq('org_id', user.org_id).order('valid_from', { ascending: false });
  if (error) return badRequest(res, error.message);
  ok(res, data);
});

export const get = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, { ...getDemoPriceLists()[0], items: [] });
  const { data: pl, error: e1 } = await supabaseAdmin.from('price_lists').select('*')
    .eq('id', req.params.id).eq('org_id', user.org_id).maybeSingle();
  if (e1) return badRequest(res, e1.message);
  if (!pl) return notFound(res, 'Price list not found');
  const { data: items } = await supabaseAdmin.from('price_list_items').select('*')
    .eq('price_list_id', req.params.id).order('created_at');
  // Carry the product's name and code, so the editor shows "Hybrid Maize · SS-MZ-01"
  // rather than a UUID nobody can read, and a CSV export round-trips by code.
  const skuIds = [...new Set((items ?? []).map((i: { sku_id: string }) => i.sku_id))];
  const skuMap = new Map<string, { name: string | null; sku_code: string | null }>();
  for (let from = 0; from < skuIds.length; from += 500) {
    const { data: skus } = await supabaseAdmin.from('skus').select('id, name, sku_code')
      .in('id', skuIds.slice(from, from + 500));
    for (const sk of (skus ?? []) as Array<{ id: string; name: string | null; sku_code: string | null }>) {
      skuMap.set(sk.id, { name: sk.name, sku_code: sk.sku_code });
    }
  }
  ok(res, {
    ...pl,
    items: (items ?? []).map((i: Record<string, unknown>) => ({
      ...i,
      sku_name: skuMap.get(String(i.sku_id))?.name ?? null,
      sku_code: skuMap.get(String(i.sku_id))?.sku_code ?? null,
    })),
  });
});

export const create = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return created(res, { id: 'demo-pl-new', ...req.body, version: 1 });
  const parsed = priceListSchema.safeParse(req.body);
  if (!parsed.success) return badRequest(res, 'Validation failed', parsed.error.errors);

  // Auto-bump version for an existing (customer_class, region) tuple.
  const { data: prev } = await supabaseAdmin.from('price_lists')
    .select('version')
    .eq('org_id', user.org_id)
    .eq('customer_class', parsed.data.customer_class)
    .eq('region', parsed.data.region)
    .order('version', { ascending: false }).limit(1).maybeSingle();
  const nextVersion = (prev?.version ?? 0) + 1;

  const { data, error } = await supabaseAdmin.from('price_lists').insert({
    ...parsed.data,
    org_id: user.org_id,
    client_id: user.client_id ?? null,
    version: nextVersion,
    is_active: false, // activate via /activate
    created_by: user.id,
  }).select().single();
  if (error) return badRequest(res, error.message);
  await audit(req, 'price_list.create', 'price_lists', data.id, null, data);
  created(res, data, 'Price list created');
});

export const bulkAddItems = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return created(res, { accepted: req.body?.items?.length || 0, rejected: [] });
  const parsed = bulkItemsSchema.safeParse(req.body);
  if (!parsed.success) return badRequest(res, 'Validation failed', parsed.error.errors);
  const { pl, reason } = await loadEditable(user.org_id, req.params.id, parsed.data.allow_active);
  if (reason === 'notFound') return notFound(res, 'Price list not found');
  if (reason === 'active') return conflict(res, ACTIVE_MSG);

  // Resolve every sku_code the sheet used to a SKU in THIS org. An unknown code is
  // reported as a rejected row rather than failing the whole upload.
  const codes = [...new Set(parsed.data.items
    .map(i => i.sku_code?.trim()).filter((c): c is string => !!c))];
  const codeMap = new Map<string, string>();
  for (let from = 0; from < codes.length; from += 500) {
    const { data: skus } = await supabaseAdmin.from('skus').select('id, sku_code')
      .eq('org_id', user.org_id).in('sku_code', codes.slice(from, from + 500));
    for (const sk of (skus ?? []) as Array<{ id: string; sku_code: string | null }>) {
      if (sk.sku_code) codeMap.set(sk.sku_code.trim().toLowerCase(), sk.id);
    }
  }

  const rejected: Array<{ row: number; sku_code?: string; sku_id?: string; reason: string }> = [];
  const rows: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  parsed.data.items.forEach((i, idx) => {
    const skuId = i.sku_id ?? (i.sku_code ? codeMap.get(i.sku_code.trim().toLowerCase()) : undefined);
    if (!skuId) { rejected.push({ row: idx + 1, sku_code: i.sku_code, reason: 'no SKU with that code in this organisation' }); return; }
    if (seen.has(skuId)) { rejected.push({ row: idx + 1, sku_code: i.sku_code, sku_id: skuId, reason: 'the same SKU is priced twice in this file' }); return; }
    seen.add(skuId);
    rows.push({
      price_list_id: req.params.id, sku_id: skuId, base_price: i.base_price,
      min_qty: i.min_qty, ...(i.max_qty === undefined ? {} : { max_qty: i.max_qty }),
    });
  });
  if (!rows.length) return badRequest(res, 'No row named a SKU this organisation has', rejected);

  const { data, error } = await supabaseAdmin.from('price_list_items')
    .upsert(rows, { onConflict: 'price_list_id,sku_id' }).select();
  if (error) return badRequest(res, error.message);
  await audit(req, 'price_list.bulk_items', 'price_lists', req.params.id, null,
    { count: rows.length, rejected: rejected.length, on_active: !!pl?.is_active });
  created(res, { accepted: data?.length || 0, rejected }, 'Items added');
});

/** Change one already-priced row. The editor saves a cell with this. */
export const updateItem = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, { id: req.params.itemId, ...req.body });
  const parsed = itemPatchSchema.safeParse(req.body);
  if (!parsed.success) return badRequest(res, 'Validation failed', parsed.error.errors);
  const { pl, reason } = await loadEditable(user.org_id, req.params.id, parsed.data.allow_active);
  if (reason === 'notFound') return notFound(res, 'Price list not found');
  if (reason === 'active') return conflict(res, ACTIVE_MSG);

  const { allow_active: _ignored, ...patch } = parsed.data;
  const { data: before } = await supabaseAdmin.from('price_list_items').select('*')
    .eq('id', req.params.itemId).eq('price_list_id', req.params.id).maybeSingle();
  if (!before) return notFound(res, 'That product is not on this price list');
  const { data, error } = await supabaseAdmin.from('price_list_items')
    .update(patch).eq('id', req.params.itemId).eq('price_list_id', req.params.id)
    .select().single();
  if (error) return badRequest(res, error.message);
  await audit(req, 'price_list.item_update', 'price_list_items', data.id, before, { ...data, on_active: !!pl?.is_active });
  ok(res, data, 'Price updated');
});

/** Take a product off the list. It can then no longer be ordered (SKU_NOT_PRICED). */
export const removeItem = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, { id: req.params.itemId });
  const allowActive = req.body?.allow_active === true || req.query?.allow_active === 'true';
  const { reason } = await loadEditable(user.org_id, req.params.id, allowActive);
  if (reason === 'notFound') return notFound(res, 'Price list not found');
  if (reason === 'active') return conflict(res, ACTIVE_MSG);

  const { data: before } = await supabaseAdmin.from('price_list_items').select('*')
    .eq('id', req.params.itemId).eq('price_list_id', req.params.id).maybeSingle();
  if (!before) return notFound(res, 'That product is not on this price list');
  const { error } = await supabaseAdmin.from('price_list_items')
    .delete().eq('id', req.params.itemId).eq('price_list_id', req.params.id);
  if (error) return badRequest(res, error.message);
  await audit(req, 'price_list.item_remove', 'price_list_items', req.params.itemId, before, null);
  ok(res, { id: req.params.itemId }, 'Product removed from this price list');
});

/**
 * Copy a list to a new draft version of the same class + region, items and all.
 * This is how a price revision is prepared without touching the list that is
 * pricing today's orders: edit the copy, then activate it.
 */
export const clone = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return created(res, { id: 'demo-pl-clone', version: 2 });
  const { data: src } = await supabaseAdmin.from('price_lists').select('*')
    .eq('id', req.params.id).eq('org_id', user.org_id).maybeSingle();
  if (!src) return notFound(res, 'Price list not found');

  const { data: prev } = await supabaseAdmin.from('price_lists')
    .select('version').eq('org_id', user.org_id)
    .eq('customer_class', src.customer_class).eq('region', src.region)
    .order('version', { ascending: false }).limit(1).maybeSingle();
  const nextVersion = (prev?.version ?? 0) + 1;

  const name = typeof req.body?.name === 'string' && req.body.name.trim()
    ? req.body.name.trim().slice(0, 200) : `${src.name} v${nextVersion}`;
  const { data: copy, error } = await supabaseAdmin.from('price_lists').insert({
    name, customer_class: src.customer_class, region: src.region,
    valid_from: typeof req.body?.valid_from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.body.valid_from)
      ? req.body.valid_from : new Date().toISOString().slice(0, 10),
    valid_to: src.valid_to ?? null,
    org_id: user.org_id, client_id: src.client_id ?? user.client_id ?? null,
    version: nextVersion, is_active: false, created_by: user.id,
  }).select().single();
  if (error) return badRequest(res, error.message);

  // Copy the prices across in pages — a full catalogue can be thousands of rows.
  let copied = 0;
  for (let from = 0; from < 50_000; from += 1000) {
    const { data: page } = await supabaseAdmin.from('price_list_items')
      .select('sku_id, base_price, min_qty, max_qty')
      .eq('price_list_id', req.params.id).order('sku_id').range(from, from + 999);
    const rows = page ?? [];
    if (rows.length) {
      const { error: insErr } = await supabaseAdmin.from('price_list_items')
        .insert(rows.map((r: Record<string, unknown>) => ({ ...r, price_list_id: copy.id })));
      if (insErr) return badRequest(res, `Copied the list but not its prices: ${insErr.message}`);
      copied += rows.length;
    }
    if (rows.length < 1000) break;
  }
  await audit(req, 'price_list.clone', 'price_lists', copy.id, src, { ...copy, copied_items: copied });
  created(res, { ...copy, copied_items: copied }, `Version ${nextVersion} created with ${copied} price${copied === 1 ? '' : 's'}`);
});

export const activate = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, { id: req.params.id, is_active: true });
  const { data: pl } = await supabaseAdmin.from('price_lists').select('*')
    .eq('id', req.params.id).eq('org_id', user.org_id).maybeSingle();
  if (!pl) return notFound(res, 'Price list not found');

  // Deactivate any other active list for the same (customer_class, region).
  await supabaseAdmin.from('price_lists')
    .update({ is_active: false, updated_at: new Date().toISOString() })
    .eq('org_id', user.org_id)
    .eq('customer_class', pl.customer_class)
    .eq('region', pl.region)
    .eq('is_active', true);

  const { data, error } = await supabaseAdmin.from('price_lists')
    .update({ is_active: true, updated_at: new Date().toISOString() })
    .eq('id', req.params.id).select().single();
  if (error) return badRequest(res, error.message);
  await audit(req, 'price_list.activate', 'price_lists', data.id, pl, data);
  ok(res, data, 'Price list activated');
});
