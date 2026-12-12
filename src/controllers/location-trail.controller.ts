/**
 * GET /api/v1/users/:id/location-trail?date=YYYY-MM-DD&types=HEARTBEAT,CHECK_IN
 *
 * Returns the day's GPS pings for a single FE so the dashboard's live-
 * tracking page can draw a breadcrumb polyline. Reads from the existing
 * `work_activity` table (populated by PATCH /users/status on every
 * 10-min HEARTBEAT and on every CHECK_IN / CHECK_OUT / FORM_SUBMIT).
 *
 * Org-scoped — supervisors / managers / admins can only see FEs within
 * their org. The :id in the URL must belong to req.user.org_id; the
 * query filter enforces that.
 *
 * `types` is comma-separated; defaults to HEARTBEAT,CHECK_IN,CHECK_OUT
 * so the trail starts and ends at the day's attendance points. Caller
 * can narrow to HEARTBEAT to skip the bookends.
 */
import { Response } from 'express';
import { supabaseAdmin } from '../lib/supabase';
import { summarizeTrail } from '../lib/trailThin';
import { AuthRequest } from '../types';
import { asyncHandler, AppError } from '../utils';

const DEFAULT_TYPES = ['HEARTBEAT', 'CHECK_IN', 'CHECK_OUT', 'FORM_SUBMIT'];

export const getUserLocationTrail = asyncHandler<AuthRequest>(async (req: AuthRequest, res: Response) => {
  const targetUserId = req.params.id;
  // Field force is India-based (IST = UTC+05:30, no DST). Default "today" and the
  // day window below are both computed in IST so a normal daytime shift isn't
  // split across two UTC days (00:00–05:30 IST falls in the previous UTC day).
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const istToday = new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(0, 10);
  const date = (req.query.date as string | undefined) || istToday;
  const typesParam = (req.query.types as string | undefined) ?? '';
  const types = typesParam.trim()
    ? typesParam.split(',').map((t) => t.trim().toUpperCase()).filter(Boolean)
    : DEFAULT_TYPES;

  // Validate the date param to keep the query predicate sane.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new AppError(400, 'date must be YYYY-MM-DD', 'VALIDATION_ERROR');
  }

  const start = `${date}T00:00:00.000+05:30`;
  const end   = `${date}T23:59:59.999+05:30`;

  const { data, error } = await supabaseAdmin
    .from('work_activity')
    .select('lat, lng, battery_percentage, captured_at, activity_type, is_mock, is_suspect, accuracy_m')
    .eq('org_id', req.user!.org_id)
    .eq('user_id', targetUserId)
    .in('activity_type', types)
    .gte('captured_at', start)
    .lte('captured_at', end)
    .order('captured_at', { ascending: true })
    // Cap at 5000 pings per day per user — at 10-min cadence a full 24h shift
    // produces ~144 pings, so 5000 is a comfortable ceiling that also defends
    // against runaway clients pinging at 1Hz.
    .limit(5000);

  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  // Two-stage tidy before the map draws (and road-snaps) the trail:
  //  1. drop untrustworthy fixes — spoofed (is_mock), impossible-speed (is_suspect) and coarse
  //     low-accuracy ones. A device sending "approximate location" reports a km-scale radius, so the
  //     raw points wander across the city and road-snapping invents a route through places the rep
  //     never visited. (This is what made Phoolchand Kori's trail show streets he wasn't on.)
  //  2. collapse duplicates — older Android builds stored the same fix many times a second; collapse
  //     those (and 0,0 "no fix" rows) so the map and the CSV show real pings, not thousands of copies.
  //
  // `meta` reports what was removed and why. An empty `data` used to be indistinguishable from "the
  // rep never moved" — the map simply drew nothing — which is exactly how a rep whose phone was stuck
  // on approximate location went unnoticed. `data` keeps its original array shape, so this is purely
  // additive for existing callers.
  const { points, meta } = summarizeTrail(data ?? []);
  res.status(200).json({ success: true, message: 'Location trail fetched', data: points, meta });
});
