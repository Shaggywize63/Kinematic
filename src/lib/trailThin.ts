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

/** Why a trail came back with no drawable points, when we can name a single dominant cause. */
export type TrailEmptyReason = 'no_pings' | 'coarse_location' | 'mock_location' | 'no_fix';

export interface TrailMeta {
  /** Raw pings read for the day before any tidying. */
  total: number;
  /** Points actually returned (what the map draws). */
  kept: number;
  dropped: {
    mock: number;
    suspect: number;
    /** Fixes coarser than TRAIL_ACCURACY_LIMIT_M — "approximate location" devices. */
    coarse: number;
    /** Repeated identical heartbeats collapsed into one per window. */
    duplicate: number;
    /** Null/0,0 coordinates — "no fix", not a position. */
    no_fix: number;
  };
  /** Accuracy spread (metres) of the pings dropped as coarse, so the UI can say "±5 km". */
  coarse_accuracy_m: { min: number; max: number } | null;
  /** Set only when `kept` is 0, naming the dominant cause so the UI can explain the blank map. */
  empty_reason: TrailEmptyReason | null;
  /** The threshold applied, so the UI never hard-codes it. */
  accuracy_limit_m: number;
}

/** True for a row whose coordinates can't be plotted at all (null, non-finite, or 0,0). */
function hasNoFix(r: TrailRow): boolean {
  const lat = Number(r.lat);
  const lng = Number(r.lng);
  return r.lat == null || r.lng == null || !Number.isFinite(lat) || !Number.isFinite(lng) || isNullIsland(lat, lng);
}

/**
 * The same two-stage tidy the Live Trailing endpoint applies, but it also reports WHAT it removed.
 *
 * A trail that comes back empty is otherwise indistinguishable from "the rep never moved": the map
 * just draws nothing. That cost a day of debugging when a rep's iPhone was set to "approximate
 * location" and every one of his fixes carried a 4-8 km radius, so all of them were (correctly)
 * discarded. The counts here let the dashboard say which it is instead of showing a blank map.
 */
export function summarizeTrail<T extends TrailRow>(rows: T[]): { points: T[]; meta: TrailMeta } {
  const dropped = { mock: 0, suspect: 0, coarse: 0, duplicate: 0, no_fix: 0 };
  const coarse: number[] = [];
  const trusted: T[] = [];

  for (const r of rows) {
    if (r.is_mock === true) { dropped.mock++; continue; }
    if (r.is_suspect === true) { dropped.suspect++; continue; }
    const acc = r.accuracy_m == null ? null : Number(r.accuracy_m);
    if (acc != null && Number.isFinite(acc) && acc > TRAIL_ACCURACY_LIMIT_M) {
      dropped.coarse++;
      coarse.push(acc);
      continue;
    }
    trusted.push(r);
  }

  // Stage 2 reuses collapseDuplicatePings so the drawn trail is byte-for-byte what it was before.
  // It removes exactly two things, so the split is derivable rather than re-implemented here.
  const points = collapseDuplicatePings(trusted);
  dropped.no_fix = trusted.filter(hasNoFix).length;
  dropped.duplicate = Math.max(0, trusted.length - dropped.no_fix - points.length);

  let empty_reason: TrailEmptyReason | null = null;
  if (points.length === 0) {
    if (rows.length === 0) empty_reason = 'no_pings';
    else {
      // Name the single biggest reason the day produced nothing drawable.
      const ranked: Array<[TrailEmptyReason, number]> = [
        ['coarse_location', dropped.coarse],
        ['mock_location', dropped.mock + dropped.suspect],
        ['no_fix', dropped.no_fix],
      ];
      ranked.sort((a, b) => b[1] - a[1]);
      empty_reason = ranked[0][1] > 0 ? ranked[0][0] : 'no_pings';
    }
  }

  return {
    points,
    meta: {
      total: rows.length,
      kept: points.length,
      dropped,
      coarse_accuracy_m: coarse.length
        ? { min: Math.round(Math.min(...coarse)), max: Math.round(Math.max(...coarse)) }
        : null,
      empty_reason,
      accuracy_limit_m: TRAIL_ACCURACY_LIMIT_M,
    },
  };
}
