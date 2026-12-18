import { Response } from 'express';
import { z } from 'zod';
import { supabaseAdmin } from '../../lib/supabase';
import { AuthRequest } from '../../types';
import { asyncHandler, ok, created, badRequest, notFound, conflict, isDemo, isUUID } from '../../utils';
import { audit } from '../../utils/audit';
import { isOurUploadUrl } from '../../utils/upload-signer';
import { applySchemes } from '../../services/scheme-engine';
import { priceCart, CartLineInput } from '../../services/order-pricer';
import { getDemoSchemes } from '../../utils/demoDistribution';
import {
  DecoratedScheme, ENDING_SOON_DAYS, SchemeRow, SchemeStatus,
  decorateScheme, schemeStatus, skuIdsIn, targetsOutlet, today,
} from '../../services/distribution/offers.service';

const schemeSchema = z.object({
  code: z.string().min(1).max(48),
  name: z.string().min(1),
  // ANNOUNCEMENT carries no rule: it is an offer card the office circulates
  // (a launch, a price change, "stock available") that a rep shows a dealer.
  // The engine has no case for it, so it is listed and never applied.
  type: z.enum(['QPS', 'SLAB_DISCOUNT', 'BXGY', 'VALUE_DISCOUNT', 'ANNOUNCEMENT']),
  targeting: z.record(z.any()).default({}),
  rules: z.record(z.any()).default({}),
  priority: z.number().int().min(0).max(1000).default(100),
  stackable: z.boolean().default(false),
  valid_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  valid_to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  // The offer artwork. Clients circulate schemes as a card, not as prose, so
  // the picture travels with the scheme and is shown next to the derived
  // sentence rather than instead of it.
  image_url: z.string().url().max(1000).nullish(),
});

const imageSchema = z.object({ image_url: z.string().url().max(1000).nullable() });

/**
 * Confine a scheme query to what this caller's client may see.
 *
 * A scheme row carries `client_id`, but every read here filtered on `org_id`
 * alone — so in an org that serves several clients (Kinematic does), one
 * tenant's trade offers were listed, and priced, for all of them. A row with a
 * null `client_id` stays org-wide on purpose: that is what the shared seeded
 * schemes are. A caller with no client of their own (a platform admin) still
 * sees everything, which is what the Users directory does too.
 */
function scopeSchemes<T extends { or: (f: string) => T }>(q: T, clientId: string | null | undefined): T {
  return isUUID(clientId) ? q.or(`client_id.is.null,client_id.eq.${clientId}`) : q;
}

/**
 * Resolve the names of every SKU a batch of schemes mentions, in ONE query.
 *
 * A scheme's rules carry SKU ids, not names, so without this the sentence a
 * rep reads would be a uuid. Resolving per scheme would be a query per row;
 * resolving for the batch is one. An id with no row falls back to a short form
 * rather than an empty gap, so a scheme whose SKU was deleted still reads.
 */
async function skuNamer(orgId: string, schemes: Array<Pick<SchemeRow, 'type' | 'rules'>>) {
  const ids = Array.from(new Set(schemes.flatMap((s) => skuIdsIn(s))));
  const names = new Map<string, string>();
  if (ids.length) {
    const { data } = await supabaseAdmin.from('skus')
      .select('id, name, sku_code').eq('org_id', orgId).in('id', ids);
    for (const r of data || []) names.set(r.id, r.name || r.sku_code || r.id);
  }
  return (id: string) => names.get(id) || (id ? `${String(id).slice(0, 8)}…` : '—');
}

const STATUSES: SchemeStatus[] = ['live', 'scheduled', 'expired', 'retired'];

/**
 * GET /distribution/schemes
 *
 * Unfiltered, this still returns every scheme as it always did, so existing
 * callers are unaffected — but each row now carries its derived `status`,
 * `days_left`, `summary` and `audience`, and `counts` reports how many schemes
 * sit in each state. That count is the whole point of item 4: an admin opening
 * the page can see at a glance that four schemes expired in August and nothing
 * is live, which is the state this org was actually in.
 *
 * Filters: `status` (live | scheduled | expired | retired, comma-separated),
 * `on` (ask the question as at another date), `type`, `q` (code or name).
 */
export const list = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, getDemoSchemes());
  const { data, error } = await scopeSchemes(
    supabaseAdmin.from('schemes').select('*').eq('org_id', user.org_id), user.client_id,
  ).order('priority', { ascending: true });
  if (error) return badRequest(res, error.message);

  const on = typeof req.query.on === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.on)
    ? req.query.on : today();
  const rows = (data || []) as SchemeRow[];
  const name = await skuNamer(user.org_id, rows);
  let out: DecoratedScheme[] = rows.map((s) => decorateScheme(s, name, on));

  const counts = STATUSES.reduce((acc, st) => {
    acc[st] = out.filter((s) => s.status === st).length;
    return acc;
  }, {} as Record<SchemeStatus, number>);
  const endingSoon = out.filter((s) => s.ending_soon).length;

  const wanted = String(req.query.status || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (wanted.length) out = out.filter((s) => wanted.includes(s.status));
  if (typeof req.query.type === 'string' && req.query.type) out = out.filter((s) => s.type === req.query.type);
  const q = String(req.query.q || '').trim().toLowerCase();
  if (q) out = out.filter((s) => `${s.code} ${s.name}`.toLowerCase().includes(q));

  // `data` stays the plain array every existing caller already reads; the
  // roll-up rides alongside it so a client that ignores it is unaffected.
  res.status(200).json({ success: true, data: out, counts, ending_soon: endingSoon, ending_soon_days: ENDING_SOON_DAYS, as_on: on });
});

/**
 * GET /distribution/schemes/active — what is running TODAY.
 *
 * The rep-facing half of item 4. A field executive standing in front of a
 * dealer needs to answer "what offers are on right now", which no endpoint
 * could answer: the list returned retired versions and expired windows mixed
 * in, and the rules were jsonb only the engine could read.
 *
 * `outlet_id` narrows it to what THAT dealer qualifies for, using the same
 * targeting test the engine applies when it prices the order — so a rep is
 * never shown an offer the order would then refuse to honour. The dealer's
 * customer class is resolved from the outlet when not supplied, as in preview.
 */
export const active = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  const on = typeof req.query.on === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.on)
    ? req.query.on : today();
  if (isDemo(user)) return ok(res, getDemoSchemes());

  const outletId = typeof req.query.outlet_id === 'string' ? req.query.outlet_id : null;
  let customerClass = typeof req.query.customer_class === 'string' ? req.query.customer_class : null;
  if (outletId && !customerClass) {
    const { data: ext } = await supabaseAdmin.from('outlet_distribution_ext')
      .select('customer_class').eq('outlet_id', outletId).maybeSingle();
    customerClass = ext?.customer_class || null;
  }

  const { data, error } = await scopeSchemes(
    supabaseAdmin.from('schemes').select('*').eq('org_id', user.org_id).eq('is_active', true),
    user.client_id,
  ).order('priority', { ascending: true });
  if (error) return badRequest(res, error.message);

  // The window is filtered here rather than in the query: `valid_to` is
  // nullable, and a null-or-after comparison in PostgREST needs a second `or`
  // group whose AND semantics are easy to get subtly wrong. The active set per
  // org is small, so this is a handful of rows either way.
  const live = ((data || []) as SchemeRow[]).filter((s) => schemeStatus(s, on) === 'live');
  const scoped = live.filter((s) => targetsOutlet(s, { outlet_id: outletId, customer_class: customerClass }));
  const name = await skuNamer(user.org_id, scoped);
  res.status(200).json({
    success: true,
    data: scoped.map((s) => decorateScheme(s, name, on)),
    as_on: on, outlet_id: outletId, customer_class: customerClass,
  });
});

export const get = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, getDemoSchemes()[0]);
  const { data, error } = await supabaseAdmin.from('schemes').select('*')
    .eq('id', req.params.id).eq('org_id', user.org_id).maybeSingle();
  if (error) return badRequest(res, error.message);
  if (!data) return notFound(res, 'Scheme not found');
  ok(res, data);
});

export const create = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return created(res, { id: 'demo-scheme-new', ...req.body, version: 1 });
  const parsed = schemeSchema.safeParse(req.body);
  if (!parsed.success) return badRequest(res, 'Validation failed', parsed.error.errors);

  // Auto-bump version per code (editing means a NEW row, not an update).
  const { data: prev } = await supabaseAdmin.from('schemes')
    .select('version').eq('org_id', user.org_id).eq('code', parsed.data.code)
    .order('version', { ascending: false }).limit(1).maybeSingle();
  const nextVersion = (prev?.version ?? 0) + 1;

  const { data, error } = await supabaseAdmin.from('schemes').insert({
    ...parsed.data,
    org_id: user.org_id,
    client_id: user.client_id ?? null,
    version: nextVersion,
    is_active: true,
    created_by: user.id,
  }).select().single();
  if (error) return badRequest(res, error.message);

  // Older versions of the same code stay in the table but are deactivated.
  await supabaseAdmin.from('schemes')
    .update({ is_active: false, updated_at: new Date().toISOString() })
    .eq('org_id', user.org_id).eq('code', parsed.data.code)
    .lt('version', nextVersion);

  await audit(req, 'scheme.create', 'schemes', data.id, null, data);
  created(res, data, 'Scheme created (active)');
});

export const deactivate = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, { id: req.params.id, is_active: false });
  const { data: before } = await supabaseAdmin.from('schemes').select('*').eq('id', req.params.id).eq('org_id', user.org_id).maybeSingle();
  if (!before) return notFound(res, 'Scheme not found');
  const { data, error } = await supabaseAdmin.from('schemes').update({ is_active: false, updated_at: new Date().toISOString() }).eq('id', req.params.id).eq('org_id', user.org_id).select().single();
  if (error) return badRequest(res, error.message);
  await audit(req, 'scheme.deactivate', 'schemes', data.id, before, data);
  ok(res, data);
});

/**
 * POST /distribution/schemes/:id/extend — push the end date out.
 *
 * "Regularly updated" mostly means "this one is still running next month".
 * Doing that through Edit meant saving a NEW version, which retires the
 * current one and renumbers it — a whole new row and a new version number for
 * a date change, and a trade-marketing user re-keying every slab to get there.
 *
 * Changing the window in place is safe precisely because a priced order never
 * re-reads the scheme: `scheme_application_log` holds the inputs and outputs of
 * every application, and the order line pins (scheme_id, version), so history
 * shows what was actually given. Only future pricing changes, which is the
 * intent. A rule change is still a new version — that is what Edit is for.
 *
 * `valid_to: null` makes the scheme open-ended, which the window allows.
 */
const extendSchema = z.object({
  valid_to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
});
export const extend = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, { id: req.params.id, ...req.body });
  const parsed = extendSchema.safeParse(req.body);
  if (!parsed.success) return badRequest(res, 'Validation failed', parsed.error.errors);

  const { data: before } = await supabaseAdmin.from('schemes').select('*')
    .eq('id', req.params.id).eq('org_id', user.org_id).maybeSingle();
  if (!before) return notFound(res, 'Scheme not found');
  if (!before.is_active) {
    return conflict(res, 'This version is retired. Reopen it by saving a new version from Edit.');
  }
  const to = parsed.data.valid_to;
  const from = String(before.valid_from || '').slice(0, 10);
  if (to && from && to < from) {
    return badRequest(res, `The end date cannot be before the start date (${from}).`);
  }
  // An end date already in the past would "extend" a scheme into expiry, which
  // is a retire dressed up as a renewal — say so rather than silently doing it.
  if (to && to < today()) {
    return badRequest(res, 'That end date has already passed. Retire the scheme instead.');
  }

  const { data, error } = await supabaseAdmin.from('schemes')
    .update({ valid_to: to, updated_at: new Date().toISOString() })
    .eq('id', req.params.id).eq('org_id', user.org_id).select().single();
  if (error) return badRequest(res, error.message);
  await audit(req, 'scheme.extend', 'schemes', data.id, before, data);
  const name = await skuNamer(user.org_id, [data as SchemeRow]);
  ok(res, decorateScheme(data as SchemeRow, name), to ? `Running until ${to}` : 'Now open-ended');
});

/**
 * POST /distribution/schemes/:id/image — set or clear the offer artwork.
 *
 * Changing the picture in place, rather than through Edit, for the same reason
 * `extend` exists: Edit saves a NEW version and retires the current one, so
 * attaching a photo to a running scheme would renumber it and re-key every
 * slab. The artwork is presentation, not a pricing rule — no priced order
 * re-reads it — so there is nothing for a version to protect here.
 *
 * The URL must have come out of our own signed-upload flow. Without that check
 * this is a stored-content hole: anyone who can reach the endpoint could point
 * a scheme every rep in the org sees at an arbitrary host.
 */
export const setImage = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, { id: req.params.id, ...req.body });
  const parsed = imageSchema.safeParse(req.body);
  if (!parsed.success) return badRequest(res, 'Validation failed', parsed.error.errors);
  const url = parsed.data.image_url;
  if (url && !isOurUploadUrl(url, user.org_id, 'scheme')) {
    return badRequest(res, 'That image was not uploaded through this app. Upload it again from the scheme editor.');
  }

  const { data: before } = await supabaseAdmin.from('schemes').select('*')
    .eq('id', req.params.id).eq('org_id', user.org_id).maybeSingle();
  if (!before) return notFound(res, 'Scheme not found');

  const { data, error } = await supabaseAdmin.from('schemes')
    .update({ image_url: url, updated_at: new Date().toISOString() })
    .eq('id', req.params.id).eq('org_id', user.org_id).select().single();
  if (error) return badRequest(res, error.message);
  await audit(req, 'scheme.set_image', 'schemes', data.id, before, data);
  const name = await skuNamer(user.org_id, [data as SchemeRow]);
  ok(res, decorateScheme(data as SchemeRow, name), url ? 'Offer photo updated' : 'Offer photo removed');
});

// POST /api/v1/distribution/schemes/preview — dry-run a cart to see schemes applied.
const previewSchema = z.object({
  outlet_id: z.string().uuid(),
  customer_class: z.string().optional(),
  items: z.array(z.object({ sku_id: z.string().uuid(), qty: z.number().int().positive() })).min(1),
});
export const preview = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  const parsed = previewSchema.safeParse(req.body);
  if (!parsed.success) return badRequest(res, 'Validation failed', parsed.error.errors);
  if (isDemo(user)) return ok(res, { lines: [], applied_schemes: getDemoSchemes(), totals: { grand_total: 0 } });

  // Resolve customer_class from outlet if omitted.
  let cc = parsed.data.customer_class;
  if (!cc) {
    const { data: ext } = await supabaseAdmin.from('outlet_distribution_ext').select('customer_class').eq('outlet_id', parsed.data.outlet_id).maybeSingle();
    cc = ext?.customer_class || 'GT';
  }
  const priced = await priceCart(parsed.data.items as CartLineInput[], {
    org_id: user.org_id, customer_class: cc!, distributor_state_code: null, place_of_supply: null,
  });
  const schemeOut = await applySchemes(priced.lines, {
    org_id: user.org_id, client_id: user.client_id ?? null,
    customer_class: cc!, date: new Date().toISOString().slice(0, 10),
    outlet_id: parsed.data.outlet_id, intra_state: priced.intra_state, brand_ids: [],
  });
  ok(res, { lines: schemeOut.lines, applied_schemes: schemeOut.applied, scheme_total: schemeOut.scheme_total });
});
