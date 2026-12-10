/**
 * Tidies a day's location trail before it is sent to the dashboard.
 *
 * Phones running an older Android build registered one more location listener on every app open /
 * login / check-in, so a single fix was sent 10+ times in the same second. Those rows are already in
 * work_activity (Rajkamal: one rep had 2,471 heartbeats today but only 169 distinct seconds and 24
 * distinct coordinates). The heartbeat guard now stops new ones; this stops the old ones from reaching
 * the Live Trailing map, which draws a marker per ping and froze the browser tab.
 *
 *  - A HEARTBEAT that repeats the previous kept HEARTBEAT's exact fix within DUPLICATE_WINDOW_MS is
 *    dropped (same rule as the write-side guard). A rep who stays put still gets a point every window,
 *    and a rep who moved is never touched.
 *  - CHECK_IN / CHECK_OUT / FORM_SUBMIT rows are attendance and visit evidence — always kept.
 *  - 0,0 ("no fix") is not a position; drawing it would pull the map to the Gulf of Guinea.
 */
import { DUPLICATE_WINDOW_MS, isNullIsland } from './heartbeatGuard';

export interface TrailRow {
  lat: number | null;
  lng: number | null;
  captured_at: string;
  activity_type?: string | null;
  /**
   * Per-ping GPS trust signals, written by misc.controller `updateUserStatus`. Older rows (and clients
   * that don't report them) leave them null/undefined — "unknown", which is never treated as untrustworthy.
   */
  is_mock?: boolean | null;
  is_suspect?: boolean | null;
  accuracy_m?: number | null;
}

/**
 * A fix whose reported accuracy radius exceeds this (metres) is a coarse network / cell-tower fallback,
 * not a real GPS position — its true location is anywhere inside a multi-km circle. Plotting it, and
 * especially road-snapping it on the Live Trailing map, invents a route through places the rep never
 * visited (a device sending "approximate location" instead of precise reports 4-8 km radii). 500 m keeps
 * normal urban GPS (typically <100 m, up to ~200-300 m indoors) and rejects the km-scale coarse fixes.
 */
export const TRAIL_ACCURACY_LIMIT_M = 500;

/**
 * True when a ping must not be drawn on the trail: client-reported mock/simulated GPS, a server-flagged
 * impossible-speed jump, or a fix too coarse to place the rep. A ping with no reported accuracy is kept
 * (unknown, not bad), matching how the rest of the travel pipeline treats mock/suspect.
 */
export function isUntrustworthyFix(row: TrailRow): boolean {
  if (row.is_mock === true || row.is_suspect === true) return true;
  const acc = row.accuracy_m == null ? null : Number(row.accuracy_m);
  return acc != null && Number.isFinite(acc) && acc > TRAIL_ACCURACY_LIMIT_M;
}

/** Drops spoofed / teleport / low-accuracy pings so the trail only draws fixes we can trust. Input is not mutated. */
export function dropUntrustworthyPings<T extends TrailRow>(rows: T[]): T[] {
  return rows.filter((r) => !isUntrustworthyFix(r));
}

/** `rows` must be ordered by captured_at ascending (the controller's query is). Input is not mutated. */
export function collapseDuplicatePings<T extends TrailRow>(rows: T[]): T[] {
  const out: T[] = [];
  let anchor: { at: number; lat: number; lng: number } | null = null;
  for (const r of rows) {
    const lat = Number(r.lat);
    const lng = Number(r.lng);
    if (r.lat == null || r.lng == null || !Number.isFinite(lat) || !Number.isFinite(lng) || isNullIsland(lat, lng)) continue;
    if (r.activity_type === 'HEARTBEAT') {
      const at = Date.parse(r.captured_at);
      if (anchor && at - anchor.at < DUPLICATE_WINDOW_MS && lat === anchor.lat && lng === anchor.lng) continue;
      // A duplicate never moves the anchor, so a stuck phone still yields one point per window.
      anchor = { at, lat, lng };
    }
    out.push(r);
  }
  return out;
}
