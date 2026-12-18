/**
 * Offers — what a scheme IS, in words, and whether it is running today.
 *
 * Client feedback item 4: "Active promotional schemes and trade offers must be
 * regularly updated." Two things were missing for that to be possible.
 *
 * 1. Nothing said whether a scheme was still running. `schemes.is_active` only
 *    records that a version has not been superseded or retired by hand — the
 *    four seeded schemes in the database are all `is_active = true` and all
 *    expired in August. A list that calls those "active" is exactly how a
 *    scheme goes stale without anyone noticing, so the real state is derived
 *    from the validity window instead and reported as `status`.
 *
 * 2. A rep standing in front of a dealer had no way to read the scheme at all:
 *    `rules` is type-specific jsonb that only the engine and the web builder
 *    understood. The sentence is therefore built HERE, server-side, so the web
 *    dashboard, iOS and Android all quote a scheme identically and a new rule
 *    shape does not have to be re-implemented three times.
 *
 * The wording mirrors `schemeToText` / `targetingToText` in the dashboard's
 * SchemeBuilder, which is the component that writes these rules.
 */

export type SchemeStatus = 'live' | 'scheduled' | 'expired' | 'retired';

export interface SchemeRow {
  id: string;
  code: string;
  name: string;
  type: string;
  targeting: any;
  rules: any;
  priority: number;
  stackable: boolean;
  valid_from: string | null;
  valid_to: string | null;
  version: number;
  is_active: boolean;
  /**
   * The offer artwork, as a public URL from our own upload flow.
   *
   * Declared rather than left to the index signature because every read here
   * is `select('*')` and `decorateScheme` spreads the row, so this is what the
   * apps are promised: a scheme with no photo has it null, never absent.
   */
  image_url?: string | null;
  [k: string]: unknown;
}

export interface DecoratedScheme extends SchemeRow {
  /** Derived from the validity window AND is_active — not a stored column. */
  status: SchemeStatus;
  /** Whole days until `valid_to` (0 = ends today). Null when it never ends. */
  days_left: number | null;
  /** Days until `valid_from` for a scheme that has not started yet. */
  days_until_start: number | null;
  /** True for a live scheme ending within a week — the "renew me" signal. */
  ending_soon: boolean;
  /** What the offer gives, in one sentence. */
  summary: string;
  /** Who it applies to, in one phrase. */
  audience: string;
}

export const today = (): string => new Date().toISOString().slice(0, 10);

/** Whole days from `a` to `b`, both YYYY-MM-DD. Negative when `b` is earlier. */
export function dayDiff(a: string, b: string): number {
  const ms = Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`);
  return Math.round(ms / 86_400_000);
}

/**
 * The state a trade-marketing user actually means.
 *
 * `retired` wins over the dates: a version superseded by a newer one, or
 * retired by hand, is history whatever its window says. Only then do the dates
 * decide, so "active" can no longer mean "nobody has got around to it".
 */
export function schemeStatus(s: Pick<SchemeRow, 'is_active' | 'valid_from' | 'valid_to'>, on = today()): SchemeStatus {
  if (!s.is_active) return 'retired';
  const from = (s.valid_from || '').slice(0, 10);
  const to = (s.valid_to || '').slice(0, 10);
  if (from && from > on) return 'scheduled';
  if (to && to < on) return 'expired';
  return 'live';
}

const inr = (n: number): string =>
  `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

/**
 * One sentence describing what the scheme gives. `skuName` resolves a SKU id;
 * an unknown id falls back to a short form rather than an empty gap, so a
 * scheme whose SKU was deleted still reads.
 */
export function schemeSummary(s: Pick<SchemeRow, 'type' | 'rules'>, skuName: (id: string) => string): string {
  const r = s.rules || {};
  if (s.type === 'QPS') {
    const tgt = skuName(r.target_sku_id);
    const slabs: string[] = (r.slabs || []).map(
      (x: any) => `buy ${x.min_qty} → get ${x.free_qty} ${x.free_sku_id ? skuName(x.free_sku_id) : tgt} free`,
    );
    return `On ${tgt}: ${slabs.join('; ') || 'no slabs'}.`;
  }
  if (s.type === 'SLAB_DISCOUNT') {
    const ids: string[] = r.sku_ids || [];
    const on = ids.length ? ids.map(skuName).join(', ') : 'all cart items';
    const slabs: string[] = (r.slabs || []).map((x: any) => `${x.min_qty}+ units → ${x.percent}% off`);
    return `On ${on}: ${slabs.join('; ') || 'no slabs'}.`;
  }
  if (s.type === 'BXGY') {
    const cap = r.max_per_order ? ` (max ${r.max_per_order} sets/order)` : '';
    return `Buy ${r.buy_qty} × ${skuName(r.buy_sku)} → get ${r.get_qty} × ${skuName(r.get_sku)} free${cap}.`;
  }
  if (s.type === 'VALUE_DISCOUNT') {
    const cut = Number(r.flat_amount) > 0 ? inr(Number(r.flat_amount)) : `${r.percent}%`;
    return `Cart value ≥ ${inr(Number(r.min_value || 0))} → ${cut} off.`;
  }
  if (s.type === 'ANNOUNCEMENT') {
    // No rule to describe — the office's own words, or nothing rather than a
    // sentence we invented for it. The artwork carries the rest.
    const note = typeof r.note === 'string' ? r.note.trim() : '';
    return note || 'See the offer card.';
  }
  return '—';
}

/** Who the scheme applies to, in one phrase. */
export function schemeAudience(s: Pick<SchemeRow, 'targeting'>): string {
  const t = s.targeting || {};
  const parts: string[] = [];
  const classes: unknown[] = Array.isArray(t.customer_classes) ? t.customer_classes : [];
  const outlets: unknown[] = Array.isArray(t.outlet_ids) ? t.outlet_ids : [];
  if (classes.length) parts.push(`Customer types: ${classes.join(', ')}`);
  if (outlets.length) parts.push(`${outlets.length} specific outlet${outlets.length === 1 ? '' : 's'}`);
  return parts.length ? parts.join(' · ') : 'All outlets and customer types';
}

/** Every SKU id a scheme's rules mention, so names can be fetched in one query. */
export function skuIdsIn(s: Pick<SchemeRow, 'type' | 'rules'>): string[] {
  const r = s.rules || {};
  const out: string[] = [];
  const push = (v: unknown) => { if (typeof v === 'string' && v) out.push(v); };
  push(r.target_sku_id);
  push(r.buy_sku);
  push(r.get_sku);
  if (Array.isArray(r.sku_ids)) r.sku_ids.forEach(push);
  if (Array.isArray(r.slabs)) r.slabs.forEach((x: any) => push(x?.free_sku_id));
  return Array.from(new Set(out));
}

/** The "ends within a week" window that marks a live scheme as needing attention. */
export const ENDING_SOON_DAYS = 7;

export function decorateScheme(
  s: SchemeRow,
  skuName: (id: string) => string,
  on = today(),
): DecoratedScheme {
  const status = schemeStatus(s, on);
  const to = (s.valid_to || '').slice(0, 10);
  const from = (s.valid_from || '').slice(0, 10);
  const days_left = to ? dayDiff(on, to) : null;
  return {
    ...s,
    status,
    days_left,
    days_until_start: status === 'scheduled' && from ? dayDiff(on, from) : null,
    ending_soon: status === 'live' && days_left !== null && days_left <= ENDING_SOON_DAYS,
    summary: schemeSummary(s, skuName),
    audience: schemeAudience(s),
  };
}

/**
 * Does this scheme target the given dealer? Mirrors `targetingMatches` in the
 * scheme engine so "what a rep is shown" and "what the order actually prices"
 * cannot drift apart: an offer the rep cannot honour is worse than none.
 */
export function targetsOutlet(
  s: Pick<SchemeRow, 'targeting'>,
  ctx: { outlet_id?: string | null; customer_class?: string | null },
): boolean {
  const t = s.targeting || {};
  const classes: string[] = Array.isArray(t.customer_classes) ? t.customer_classes : [];
  const outlets: string[] = Array.isArray(t.outlet_ids) ? t.outlet_ids : [];
  if (classes.length && ctx.customer_class && !classes.includes(ctx.customer_class)) return false;
  if (outlets.length && ctx.outlet_id && !outlets.includes(ctx.outlet_id)) return false;
  return true;
}
