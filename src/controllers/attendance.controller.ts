import { Request, Response } from 'express';
import { z } from 'zod';
import { supabaseAdmin, getUserClient } from '../lib/supabase';
import { AuthRequest } from '../types';
import { asyncHandler, AppError, ok, created, badRequest, conflict, notFound, forbidden, sendSuccess, todayDate, dbToday, isoDate, isUUID, scopeOwnOrg, parseAppDate, formatAppDate } from '../utils';
import { isWithinGeofence } from '../lib/haversine';
import { DEMO_ORG_ID, isDemo, getMockAttendanceToday, getMockAttendanceHistory } from '../utils/demoData';
import { getPagination } from '../utils/pagination';
import { shapeAttendanceHistory } from '../lib/attendanceHistory';
import { logger } from '../lib/logger';
import { getTravelRemarks } from '../services/travelRemark.service';
import { odometerForReport, odometerForUsers } from '../services/expenses/odometerTrip.service';
import { fieldForceScopeIds } from '../services/supervisor-scope.service';
import { SUPERVISOR_OR_ABOVE_ROLES } from '../middleware/auth';
import {
  decideCapturedAt, validateSummaryRange, buildAttendanceSummary, resolveAttendanceRules, istDateOf, isValidYmd,
  selfieRequiredForRole,
  type CapturedAtDecision, type AttendanceRules,
} from '../services/attendanceRules.service';
import {
  annotateLate, rulesForClient, rulesForClients, readRulesForViewer, clientIdOfUser,
} from '../services/attendanceRules.store';
import { buildDayTravel } from '../services/travel.service';
import { dayTravel, dbTravelFetchers } from '../services/travel.store';
import { clampMinHaltMinutes } from '../services/haltDetection';
import {
  emptyDailyReport, emptyTeamReportRow, getDailyReport as assembleDailyReport, getTeamReport,
  sortTeamReportRows, TEAM_REPORT_MAX_USERS,
  reportPlacePoints, stampPlaceNames, teamPlacePoints, stampTeamPlaceNames,
  type ReportUser, type TeamReportMember,
} from '../services/dailyReport.service';
import { resolvePlaceNames, placeCell } from '../services/placeNames.store';
import { hasTransportModeValue, trackTransportModeOn, validateTransportMode } from '../services/transportMode.service';
import { annotateTransportLabels, transportModesForUser } from '../services/transportMode.store';
import { resolveTenantScope } from '../lib/tenantScope';
import { assertUserReachable } from '../lib/userGuard';
import { openCheckinSession, closeOpenSession, dayMinutes, attachSessions } from '../services/attendanceSessions.service';

const checkinSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  selfie_url: z.string().url().optional(),
  activity_id: z.string().uuid().optional(),
  zone_id: z.string().uuid().optional(),
  battery_percentage: z.number().optional(),
  // Face-recognition attendance (module 'face_attendance'): the on-device 1:1
  // match result. Optional — absent for clients without the module.
  face_score: z.number().min(0).max(1).optional(),
  face_verified: z.boolean().optional(),
  face_model_id: z.string().max(128).optional(),
  // Location integrity (module-independent): client mock-GPS flag + accuracy.
  is_mock: z.boolean().optional(),
  location_accuracy_m: z.number().optional(),
  // Offline capture (client rule allow_offline_checkin + Idempotency-Key): the
  // moment the rep actually punched. See decideCapturedAt for when it is honoured.
  captured_at: z.string().optional(),
});

const checkoutSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  selfie_url: z.string().url().optional(),
  face_score: z.number().min(0).max(1).optional(),
  face_verified: z.boolean().optional(),
  face_model_id: z.string().max(128).optional(),
  is_mock: z.boolean().optional(),
  location_accuracy_m: z.number().optional(),
  captured_at: z.string().optional(),
});

// ── Offline capture ────────────────────────────────────────────────────────

/** A punch stamped further back than this is "backdated": it must not overwrite the rep's live position. */
const BACKDATED_PUNCH_MS = 5 * 60_000;

const hasIdempotencyKey = (req: AuthRequest): boolean => {
  const raw = req.headers['idempotency-key'] ?? req.headers['x-idempotency-key'];
  const key = Array.isArray(raw) ? raw[0] : raw;
  return typeof key === 'string' && key.trim().length > 0;
};

/**
 * Decide whether the optional body `captured_at` replaces server time for this
 * punch. The client's `allow_offline_checkin` rule is only looked up when the
 * request could possibly qualify (captured_at AND Idempotency-Key present), so
 * ordinary punches cost nothing extra.
 */
async function resolveCapture(
  req: AuthRequest, kind: 'checkin' | 'checkout', extra: { attendanceDate?: string; notBeforeMs?: number | null },
): Promise<CapturedAtDecision> {
  const capturedAt = (req.body ?? {}).captured_at;
  const hasKey = hasIdempotencyKey(req);
  const present = capturedAt !== undefined && capturedAt !== null && capturedAt !== '';
  const allowOffline = present && hasKey
    ? (await rulesForClient(req.user?.client_id)).rules.allow_offline_checkin
    : false;
  const decision = decideCapturedAt({ capturedAt, nowMs: Date.now(), allowOffline, hasIdempotencyKey: hasKey, kind, ...extra });
  if (present && !decision.used) {
    logger.info(`[Attendance] captured_at ignored for ${kind} user=${req.user?.id}: ${decision.reason}`);
  }
  return decision;
}

/**
 * Is a selfie mandatory for this punch? Delegates to the pure
 * `selfieRequiredForRole` (which honours `selfie_required` and the opt-in
 * `selfie_required_all_roles`). Unconfigured clients, a missing client and any
 * lookup failure read as the defaults (selfie required for executives).
 */
async function selfieRequiredForPunch(role: string | null | undefined, clientId: string | null | undefined): Promise<boolean> {
  return selfieRequiredForRole(role, (await rulesForClient(clientId)).rules);
}

const isBackdated = (d: CapturedAtDecision): boolean =>
  d.used && !!d.at && Date.now() - d.at.getTime() > BACKDATED_PUNCH_MS;

// POST /api/v1/attendance/checkin
export const checkin = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  if (isDemo(user)) return created(res, { id: 'demo-att-id', status: 'checked_in', checkin_at: new Date().toISOString() }, 'Checked in successfully (Demo)');
  
  const { latitude, longitude, selfie_url, activity_id, zone_id, battery_percentage,
          face_score, face_verified, face_model_id, is_mock, location_accuracy_m, transport_mode } = req.body;
  const { date: passedDate } = req.query as Record<string, string>;
  const today = isoDate(new Date());

  // Enforce DD--MM--YYYY parsing
  const attendanceDate = parseAppDate(passedDate || today);

  // Check-in is geo-stamped by design: a check-in with no fix can't be trusted
  // or geofenced, so we reject it with a machine-readable code the apps use to
  // prompt "Turn on location to check in" and deep-link to Settings.
  if (latitude == null || longitude == null) return badRequest(res, 'Turn on location to check in.', { code: 'LOCATION_REQUIRED' });

  // Idempotency + zone fetch run in parallel — neither depends on the other.
  // Saves ~150-300ms vs. sequential awaits on a typical Supabase round-trip.
  const resolvedZoneId = zone_id || user.zone_id;
  const [existingResult, zoneResult, feResult] = await Promise.all([
    supabaseAdmin
      .from('attendance')
      .select('*, breaks(*)')
      .eq('user_id', user.id)
      .eq('date', attendanceDate)
      .maybeSingle(),
    resolvedZoneId
      ? supabaseAdmin
          .from('zones')
          .select('meeting_lat, meeting_lng, geofence_radius, name')
          .eq('id', resolvedZoneId)
          .maybeSingle()                                    // was .single() — would throw on missing row
      : Promise.resolve({ data: null, error: null }),
    // The FE's own configured base location (set per user in the dashboard).
    // When present it geofences attendance against THIS point (and enforces it).
    supabaseAdmin
      .from('users')
      .select('base_lat, base_lng, geofence_radius_m')
      .eq('id', user.id)
      .maybeSingle(),
  ]);

  const existing = existingResult.data;

  // A shift already OPEN today (checked_in / on_break): a repeat tap is idempotent —
  // return the open record rather than 409-ing a double-punch, exactly as before.
  if (existing && existing.status !== 'checked_out') {
    logger.info(`[Attendance] user=${user.id} already has an open shift for ${attendanceDate}. Returning existing.`);
    const existingRecord = enrichWithHours(existing);
    await annotateLate([existingRecord], user.client_id);
    await annotateTransportLabels([existingRecord], { orgId: user.org_id, clientId: user.client_id });
    await attachSessions(existingRecord, user.id);
    ok(res, existingRecord);
    return;
  }

  // existing && status === 'checked_out' → the rep checked out earlier and is checking
  // in again: multiple check-in/out per day. We REOPEN today's attendance row (the daily
  // rollup — keeping its first check-in) and record a fresh session below, instead of
  // inserting a second daily row. Selfie / geofence / transport are still enforced below
  // exactly as for a first check-in.
  const isReopen = !!existing;

  // Enforce the selfie — for field executives always, and for every role when
  // the client opts in with `selfie_required_all_roles`. Skipped only when the
  // client set `selfie_required:false` (a GPS-only punch). The rule is looked up
  // only when a selfie is actually missing.
  if (!selfie_url && await selfieRequiredForPunch(user.role, user.client_id)) {
    badRequest(res, 'Selfie is mandatory for check-in', { code: 'SELFIE_REQUIRED' });
    return;
  }

  // Resolve the expected location: the FE's own base location takes priority
  // (and is ENFORCED); otherwise fall back to the assigned zone (distance is
  // only recorded, never enforced — zones frequently default to 0,0).
  let distanceMetres = 0;
  const fe = feResult.data as { base_lat?: number | null; base_lng?: number | null; geofence_radius_m?: number | null } | null;
  const hasFeFence = !!fe && fe.base_lat != null && fe.base_lng != null && (fe.geofence_radius_m ?? 0) > 0;

  if (hasFeFence) {
    const { withinFence, distanceMetres: dist } = isWithinGeofence(
      latitude, longitude, fe!.base_lat!, fe!.base_lng!, fe!.geofence_radius_m!
    );
    distanceMetres = dist;
    if (!withinFence) {
      badRequest(
        res,
        `You are about ${Math.round(dist)}m from your assigned location. Move within ${fe!.geofence_radius_m}m to check in.`
      );
      return;
    }
  } else if (zoneResult.data) {
    const { distanceMetres: dist } = isWithinGeofence(
      latitude, longitude,
      zoneResult.data.meeting_lat, zoneResult.data.meeting_lng,
      zoneResult.data.geofence_radius
    );
    distanceMetres = dist;
  }

  // Mode of transport (opt-in: the client's `track_transport_mode` rule). The `transport_mode` column is
  // written ONLY when that rule is on AND the request supplies a mode — never otherwise, so a project
  // without the column keeps working for every other client. The rule is only looked up when a mode was
  // actually sent. A mode this client no longer offers (an admin changed the policy's vehicles while a punch
  // sat in the phone's offline queue) must NEVER cost the rep their punch: the check-in goes through and the
  // mode is simply not stored (PATCH /attendance/transport-mode, which answers 400, is how it is set later).
  let transportMode: string | undefined;
  if (hasTransportModeValue(transport_mode) && trackTransportModeOn((await rulesForClient(user.client_id)).rules)) {
    const { modes, resolved } = await transportModesForUser(user);
    const check = validateTransportMode(transport_mode, resolved ? modes : null);
    if ('error' in check) {
      logger.warn(`[Attendance] ignoring transport_mode on check-in for user=${user.id}: ${check.error}`);
    } else {
      transportMode = check.mode;
    }
  }

  // Offline capture: honour the rep's own punch time only when the client allows it
  // (see decideCapturedAt); otherwise this is server time, exactly as before.
  const capture = await resolveCapture(req, 'checkin', { attendanceDate });
  const checkinAt = capture.at ?? new Date();

  // Race-safe insert: if a parallel request beat us to it, the (user_id, date)
  // unique constraint will trigger the conflict path and we return the
  // existing row instead of throwing.
  const checkinRow: Record<string, unknown> = {
    user_id: user.id,
    org_id: user.org_id,
    client_id: user.client_id,
    zone_id: resolvedZoneId,
    activity_id,
    date: attendanceDate,
    status: 'checked_in',
    checkin_at: checkinAt.toISOString(),
    checkin_lat: latitude,
    checkin_lng: longitude,
    checkin_selfie_url: selfie_url,
    checkin_distance_m: distanceMetres,
    // Face-match result (only sent when the client has face_attendance on).
    ...(face_verified !== undefined && { checkin_face_verified: face_verified }),
    ...(face_score !== undefined && { checkin_face_score: face_score }),
    ...(face_model_id !== undefined && { face_model_id }),
    // Location-integrity signals (client-reported mock GPS + fix accuracy).
    ...(is_mock !== undefined && { checkin_is_mock: is_mock }),
    ...(location_accuracy_m !== undefined && { checkin_accuracy_m: location_accuracy_m }),
  };
  const saveCheckin = (row: Record<string, unknown>) => supabaseAdmin
    .from('attendance')
    .upsert(row, { onConflict: 'user_id,date', ignoreDuplicates: false })
    .select('*, breaks(*)')
    .single();

  // Reopen patch for a re-check-in: flip the daily row back on-shift and clear the
  // prior checkout, WITHOUT touching its first check-in (the rollup keeps the day's
  // first punch). `withTransport` lets us retry without the column if it's absent.
  const saveReopen = (withTransport: boolean) => supabaseAdmin
    .from('attendance')
    .update({
      status: 'checked_in',
      checkout_at: null,
      checkout_selfie_url: null,
      ...(activity_id !== undefined && { activity_id }),
      ...(resolvedZoneId != null && { zone_id: resolvedZoneId }),
      ...(withTransport && transportMode !== undefined && { transport_mode: transportMode }),
    })
    .eq('id', existing!.id)
    .select('*, breaks(*)')
    .single();

  let data: any, error: any;
  if (isReopen) {
    ({ data, error } = await saveReopen(true));
    if (error && transportMode !== undefined && /transport_mode/i.test(error.message ?? '')) {
      logger.warn(`[Attendance] transport_mode column missing; reopened user=${user.id} without it: ${error.message}`);
      ({ data, error } = await saveReopen(false));
    }
  } else {
    ({ data, error } = await saveCheckin(transportMode === undefined ? checkinRow : { ...checkinRow, transport_mode: transportMode }));
    if (error && transportMode !== undefined && /transport_mode/i.test(error.message ?? '')) {
      // The client turned the rule on but this project has no `attendance.transport_mode` column yet
      // (migrations/attendance_transport_mode.sql not applied here). The punch itself must not fail.
      logger.warn(`[Attendance] transport_mode column missing; checked user=${user.id} in without it: ${error.message}`);
      ({ data, error } = await saveCheckin(checkinRow));
    }
  }

  if (error) { badRequest(res, error.message); return; }

  // Record THIS punch as an open session on top of the daily row. Best-effort:
  // the daily row is already written and authoritative.
  await openCheckinSession({
    attendanceId: data.id,
    userId: user.id,
    orgId: user.org_id,
    clientId: user.client_id ?? null,
    date: attendanceDate,
    checkinAt: checkinAt.toISOString(),
    punch: { latitude, longitude, selfie_url, distance_m: distanceMetres, is_mock, accuracy_m: location_accuracy_m, transport_mode: transportMode },
  });

  // Respond IMMEDIATELY. The two follow-up writes below are pure telemetry
  // (work_activity log + last-known-location for the live tracking map);
  // the FE app doesn't need them in the response. Saves another
  // 200-400ms of perceived latency on the mobile check-in flow.
  const checkinRecord = enrichWithHours(data);
  await annotateLate([checkinRecord], user.client_id);
  await annotateTransportLabels([checkinRecord], { orgId: user.org_id, clientId: user.client_id });
  await attachSessions(checkinRecord, user.id);
  created(res, checkinRecord, 'Checked in successfully');

  // This punch's own time — equals data.checkin_at on a first check-in; on a re-check-in
  // the daily row keeps the day's FIRST check-in, so use the live punch for telemetry.
  const punchAtIso = checkinAt.toISOString();

  // Fire-and-forget telemetry. Errors are logged but never returned.
  Promise.all([
    supabaseAdmin.from('work_activity').insert({
      org_id: user.org_id,
      client_id: user.client_id,
      user_id: user.id,
      attendance_id: data.id,
      activity_type: 'CHECK_IN',
      lat: latitude,
      lng: longitude,
      captured_at: punchAtIso,
    }),
    // A backdated (offline-synced) punch must not overwrite a fresher live position.
    isBackdated(capture) ? Promise.resolve() : supabaseAdmin.from('users').update({
      last_latitude: latitude,
      last_longitude: longitude,
      battery_percentage: battery_percentage !== undefined ? battery_percentage : undefined,
      last_location_updated_at: punchAtIso,
    }).eq('id', user.id),
  ]).catch((err) => {
    logger.warn(`[Attendance] post-checkin telemetry failed for user=${user.id}: ${err?.message || err}`);
  });
});

// POST /api/v1/attendance/checkout
export const checkout = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, { id: 'demo-att-id', status: 'checked_out', checkout_at: new Date().toISOString() }, 'Checked out successfully (Demo)');

  const { latitude, longitude, selfie_url, face_score, face_verified, face_model_id,
          is_mock, location_accuracy_m } = req.body;
  const { date: passedDate } = req.query as Record<string, string>;
  const today = isoDate(new Date());
  const attendanceDate = parseAppDate(passedDate || today);

  // 1. Try to find record for the specific date
  let { data: record, error: findError } = await supabaseAdmin
    .from('attendance')
    .select('*')
    .eq('user_id', user.id)
    .eq('date', attendanceDate)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  // 2. FALLBACK: If no record for today, search for the most recent OPEN shift (Overnight Support)
  if (!record && !passedDate) {
    logger.info(`[Attendance] No record for today, checking for open shifts for user ${user.id}`);
    const { data: openShifts } = await supabaseAdmin
      .from('attendance')
      .select('*')
      .eq('user_id', user.id)
      .in('status', ['checked_in', 'on_break'])
      .order('created_at', { ascending: false })
      .limit(1);

    if (openShifts && openShifts.length > 0) {
      record = openShifts[0];
      logger.info(`[Attendance] Found overnight shift from ${record.date}`);
    }
  }

  if (findError) { badRequest(res, findError.message); return; }
  if (!record) { badRequest(res, 'No check-in found. Please check in first.'); return; }

  // The rep's currently-open session for this shift's day (multiple check-in/out).
  const { data: openSession } = await supabaseAdmin
    .from('attendance_sessions')
    .select('id, checkin_at')
    .eq('user_id', user.id)
    .eq('date', record.date)
    .eq('status', 'open')
    .order('seq', { ascending: false })
    .limit(1)
    .maybeSingle();

  // Fully closed for the day: the rollup says checked out AND no session is open.
  if (record.status === 'checked_out' && !openSession) { conflict(res, 'Already checked out for this shift'); return; }

  // Enforce the selfie (executives always; every role when the client opts in
  // with `selfie_required_all_roles`; skipped when `selfie_required:false`).
  if (!selfie_url && await selfieRequiredForPunch(user.role, user.client_id)) {
    badRequest(res, 'Selfie is mandatory for check-out', { code: 'SELFIE_REQUIRED' });
    return;
  }

  // Offline capture (see decideCapturedAt); a checkout can never precede the punch it
  // closes — the open session's check-in when there is one, else the day's check-in.
  const sessionCheckinMs = openSession?.checkin_at
    ? Date.parse(openSession.checkin_at as string)
    : (record.checkin_at ? Date.parse(record.checkin_at) : null);
  const capture = await resolveCapture(req, 'checkout', { notBeforeMs: sessionCheckinMs });
  const checkoutTime = capture.at ?? new Date();

  // Close the open session (if any) and roll the day's worked minutes up into the
  // daily attendance row. Sessions-tracked day → SUM of closed sessions (excludes
  // the gaps between punches); legacy day with no sessions → the single
  // check-in → check-out span, exactly as before. Break minutes are subtracted once.
  await closeOpenSession({
    userId: user.id,
    date: record.date,
    checkoutAt: checkoutTime.toISOString(),
    punch: { latitude, longitude, selfie_url, is_mock, accuracy_m: location_accuracy_m },
  });
  const { sum: sessionSum, count: sessionCount } = await dayMinutes(user.id, record.date);
  const grossMinutes = sessionCount > 0
    ? sessionSum
    : Math.round((checkoutTime.getTime() - new Date(record.checkin_at!).getTime()) / 60000);
  const workingMinutes = grossMinutes - (record.break_minutes || 0);

  const { data: updatedRecord, error } = await supabaseAdmin
    .from('attendance')
    .update({
      status: 'checked_out',
      checkout_at: checkoutTime.toISOString(),
      checkout_lat: latitude,
      checkout_lng: longitude,
      checkout_selfie_url: selfie_url,
      working_minutes: Math.max(0, workingMinutes),
      total_hours: Number((Math.max(0, workingMinutes) / 60).toFixed(2)),
      ...(face_verified !== undefined && { checkout_face_verified: face_verified }),
      ...(face_score !== undefined && { checkout_face_score: face_score }),
      ...(face_model_id !== undefined && { face_model_id }),
      // Location-integrity signals (client-reported mock GPS + fix accuracy).
      ...(is_mock !== undefined && { checkout_is_mock: is_mock }),
      ...(location_accuracy_m !== undefined && { checkout_accuracy_m: location_accuracy_m }),
    })
    .eq('id', record.id)
    .select('*, breaks(*)')
    .single();

  if (error) { badRequest(res, error.message); return; }

  // Respond first; telemetry follows.
  const checkoutRecord = enrichWithHours(updatedRecord);
  await annotateLate([checkoutRecord], user.client_id);
  await annotateTransportLabels([checkoutRecord], { orgId: user.org_id, clientId: user.client_id });
  await attachSessions(checkoutRecord, user.id);
  ok(res, checkoutRecord, 'Checked out successfully');

  // Fire-and-forget: work_activity log + clear live location.
  Promise.all([
    supabaseAdmin.from('work_activity').insert({
      org_id: user.org_id,
      client_id: user.client_id,
      user_id: user.id,
      attendance_id: record.id,
      activity_type: 'CHECK_OUT',
      lat: latitude,
      lng: longitude,
      captured_at: updatedRecord.checkout_at,
    }),
    // A backdated (offline-synced) checkout must not blank the rep's current live position.
    isBackdated(capture) ? Promise.resolve() : supabaseAdmin.from('users').update({
      last_latitude: null,
      last_longitude: null,
      last_location_updated_at: updatedRecord.checkout_at,
    }).eq('id', user.id),
  ]).catch((err) => {
    logger.warn(`[Attendance] post-checkout telemetry failed for user=${user.id}: ${err?.message || err}`);
  });
});

// POST /api/v1/attendance/break/start
export const startBreak = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  if (isDemo(user)) return created(res, { status: 'on_break' }, 'Break started (Demo)');

  const today = isoDate(new Date());
  // Unified lookup: today or most recent open shift
  let { data: record } = await supabaseAdmin
    .from('attendance')
    .select('id, status')
    .eq('user_id', user.id)
    .eq('date', today)
    .maybeSingle();

  if (!record) {
    const { data: open } = await supabaseAdmin
      .from('attendance')
      .select('id, status')
      .eq('user_id', user.id)
      .eq('status', 'checked_in')
      .order('created_at', { ascending: false })
      .limit(1);
    if (open?.length) record = open[0];
  }

  if (!record) { badRequest(res, 'No active shift found to start break'); return; }
  if (record.status !== 'checked_in') { conflict(res, 'Cannot start break in current status'); return; }

  await supabaseAdmin.from('attendance').update({ status: 'on_break' }).eq('id', record.id);
  const { error } = await supabaseAdmin.from('breaks').insert({
    attendance_id: record.id,
    user_id: user.id,
    started_at: new Date().toISOString()
  });

  if (error) { badRequest(res, error.message); return; }
  const { data: updated } = await supabaseAdmin.from('attendance').select('*, breaks(*)').eq('id', record.id).single();
  const startedRecord = enrichWithHours(updated);
  await annotateLate([startedRecord], user.client_id);
  await annotateTransportLabels([startedRecord], { orgId: user.org_id, clientId: user.client_id });
  created(res, startedRecord, 'Break started');
});

// POST /api/v1/attendance/break/end
export const endBreak = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, { status: 'checked_in' }, 'Break ended (Demo)');

  const today = isoDate(new Date());
  let { data: record } = await supabaseAdmin
    .from('attendance')
    .select('id, status, break_minutes')
    .eq('user_id', user.id)
    .eq('date', today)
    .maybeSingle();

  if (!record) {
    const { data: open } = await supabaseAdmin
      .from('attendance')
      .select('id, status, break_minutes')
      .eq('user_id', user.id)
      .eq('status', 'on_break')
      .order('created_at', { ascending: false })
      .limit(1);
    if (open?.length) record = open[0];
  }

  if (!record) { badRequest(res, 'No active break shift found'); return; }
  if (record.status !== 'on_break') { conflict(res, 'Not currently on break'); return; }

  const { data: openBreak } = await supabaseAdmin
    .from('breaks')
    .select('id, started_at')
    .eq('attendance_id', record.id)
    .is('ended_at', null)
    .single();

  if (!openBreak) { badRequest(res, 'No open break found'); return; }

  const endTime = new Date();
  const breakMins = Math.round((endTime.getTime() - new Date(openBreak.started_at).getTime()) / 60000);

  await supabaseAdmin.from('breaks').update({ ended_at: endTime.toISOString() }).eq('id', openBreak.id);
  await supabaseAdmin.from('attendance').update({
    status: 'checked_in',
    break_minutes: (record.break_minutes || 0) + breakMins,
  }).eq('id', record.id);

  const { data: updated } = await supabaseAdmin.from('attendance').select('*, breaks(*)').eq('id', record.id).single();
  const endedRecord = enrichWithHours(updated);
  await annotateLate([endedRecord], user.client_id);
  await annotateTransportLabels([endedRecord], { orgId: user.org_id, clientId: user.client_id });
  ok(res, endedRecord, 'Break ended');
});

const enrichWithHours = (r: any) => {
  if (r && r.total_hours == null && r.checkin_at) {
    const start = new Date(r.checkin_at).getTime();
    let end: number;

    if (r.status === 'checked_out' && r.checkout_at) {
      end = new Date(r.checkout_at).getTime();
    } else if (r.status === 'checked_in' || r.status === 'on_break') {
      end = new Date().getTime();
    } else {
      return r;
    }

    let durationMs = end - start;
    if (durationMs < 0) durationMs += 24 * 60 * 60 * 1000;
    const hours = (durationMs / 3600000) - ((r.break_minutes || 0) / 60);
    r.total_hours = parseFloat(Math.max(0, hours).toFixed(2));
  }
  return r;
};

export const getToday = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, getMockAttendanceHistory(isoDate(new Date()))[0]);
  const todayStr = parseAppDate((req.query.date as string) || todayDate());

  let { data, error } = await supabaseAdmin
    .from('attendance')
    .select('*, breaks(*)')
    .eq('user_id', user.id)
    .eq('date', todayStr)
    .order('created_at', { ascending: false });

  if ((!data || data.length === 0) && !error) {
    const { data: active } = await supabaseAdmin
      .from('attendance')
      .select('*, breaks(*)')
      .eq('user_id', user.id)
      .in('status', ['checked_in', 'on_break'])
      .order('created_at', { ascending: false })
      .limit(1);
    if (active?.length) data = active;
  }

  if (error) { badRequest(res, error.message); return; }
  let record = (data && data.length > 0) ? data[0] : null;

  if (data && data.length > 1) {
    const toDelete = data.slice(1).map(r => r.id);
    supabaseAdmin.from('attendance').delete().in('id', toDelete);
  }

  const todayRecord = enrichWithHours(record);
  await annotateLate([todayRecord], user.client_id);
  await annotateTransportLabels([todayRecord], { orgId: user.org_id, clientId: user.client_id });
  if (todayRecord) await attachSessions(todayRecord, user.id);
  ok(res, todayRecord);
});

export const getHistory = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, shapeAttendanceHistory(getMockAttendanceHistory(isoDate(new Date())), 3, 1, 20));
  const { page, limit, from, to } = getPagination(req.query.page as string, req.query.limit as string);
  const { data, error, count } = await supabaseAdmin
    .from('attendance')
    .select('*, breaks(*)', { count: 'exact' })
    .eq('user_id', user.id)
    .order('date', { ascending: false })
    .range(from, to);

  if (error) { badRequest(res, error.message); return; }
  const results = (data || []).map(enrichWithHours);
  await annotateLate(results, user.client_id);
  await annotateTransportLabels(results, { orgId: user.org_id, clientId: user.client_id });
  ok(res, shapeAttendanceHistory(results, count || 0, page, limit));
});

/**
 * Who a manager's team-attendance view covers — shared by the team list and the
 * summary so both apply the SAME visibility rules.
 *
 *  - client-bound callers (client_id pinned in the JWT) are NEVER cross-org;
 *  - otherwise the picked client comes from X-Client-Id, then ?client_id=;
 *  - `isGlobal` = a Tata platform operator with no client picked (cross-org view); never anyone else;
 *  - `scopeOrgId` is the picked client's org (so acting-as-ClientA never shows
 *    ClientB's rows), else the caller's own org;
 *  - `scopeIds` = supervisor-hierarchy restriction (opt-in per client), null = none.
 *
 * A header / query-picked client must belong to (or be owned by) the caller's
 * org, or the caller must be a platform operator — otherwise 404.
 */
interface TeamAttendanceScope {
  isGlobal: boolean;
  isClientBound: boolean;
  pickedClientId: string | null;
  scopeOrgId: string;
  scopeIds: string[] | null;
}

async function resolveTeamAttendanceScope(req: AuthRequest): Promise<TeamAttendanceScope> {
  const user = req.user!;
  const { client_id } = req.query as Record<string, string>;

  // One org's attendance per request on every project — the caller's own org, or the client they picked and may
  // use (see lib/tenantScope). Only the Tata platform operators keep the aggregated "All clients" view; an admin,
  // a client-role user or a name containing "sagar" no longer does.
  const s = await resolveTenantScope(req, client_id);
  const scopeIds = await fieldForceScopeIds(req);
  return {
    isGlobal: s.isGlobal, isClientBound: s.isClientBound, pickedClientId: s.pickedClientId,
    scopeOrgId: (s.scopeOrgId ?? user.org_id) as string, scopeIds,
  };
}

export const getTeamToday = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, getMockAttendanceToday(isoDate(new Date())).executives);
  // Accept both `f`/`t` and `from`/`to` as aliases for the date range
  const { f, t, from, to, zone_id, user_id, fe_id } = req.query as Record<string, string>;
  const rangeFrom = f || from;
  const rangeTo   = t || to;

  const { isGlobal, pickedClientId, scopeOrgId, scopeIds } = await resolveTeamAttendanceScope(req);

  let query = supabaseAdmin
    .from('attendance')
    .select(`
      *,
      users:user_id(name, employee_id, city, role, zone_id, zones!zone_id(name))
    `);

  // Date Filtering: Strict range
  query = query.gte('date', parseAppDate(rangeFrom)).lte('date', parseAppDate(rangeTo));

  // Auth / Org Filtering
  if (!isGlobal) query = scopeOwnOrg(query, scopeOrgId, pickedClientId ?? undefined);

  if (scopeIds) query = query.in('user_id', scopeIds);

  // Additional Property Filters
  if (isUUID(zone_id)) query = query.eq('zone_id', zone_id);
  if (isUUID(user_id) || isUUID(fe_id)) {
    query = query.eq('user_id', user_id || fe_id);
  }

  // Cap response size — even a 30-day range across 500 FEs would otherwise
  // return 15k+ rows and lock the dashboard table.
  const { data, error } = await query
    .order('date', { ascending: false })
    .order('checkin_at', { ascending: true, nullsFirst: false })
    .limit(2000);

  if (error) { badRequest(res, error.message); return; }
  const rows = (data || []).map(enrichWithHours);
  // `late` per row, using each row's own client's rules (a global view spans clients).
  await annotateLate(rows, pickedClientId);
  await annotateTransportLabels(rows, { orgId: scopeOrgId, clientId: pickedClientId });
  ok(res, rows);
});

/**
 * Add `late` to a row an admin override returns. Override rows can carry no
 * client_id (the upsert doesn't stamp one), so fall back to the admin's client,
 * then to the row owner's client.
 */
async function annotateOverrideLate(row: any, adminClientId?: string | null): Promise<void> {
  if (!row?.checkin_at) return;
  const fallback = row.client_id ?? adminClientId ?? await clientIdOfUser(row.user_id);
  await annotateLate([row], fallback);
}

/** `transport_label` for a row an admin override returns (no query unless the row carries a mode). */
async function annotateOverrideTransport(row: any, admin: { org_id: string; client_id?: string | null }): Promise<void> {
  if (!row?.transport_mode) return;
  await annotateTransportLabels([row], { orgId: row.org_id ?? admin.org_id, clientId: row.client_id ?? admin.client_id ?? null });
}

// Admin override selfie handling. The override form (dashboard) lets an admin
// set OR remove a check-in / check-out selfie. A non-empty string is the new
// URL; an empty string or null clears it. We only touch the column when the
// client actually sends the key, so callers that omit it never clobber an
// existing selfie. `emptySelfieToNull` maps the clear-intent values to null.
export const emptySelfieToNull = (v: unknown): string | null =>
  (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
export const applyOverrideSelfies = (body: Record<string, unknown>, target: Record<string, unknown>): void => {
  if ('checkin_selfie_url' in body)  target.checkin_selfie_url  = emptySelfieToNull(body.checkin_selfie_url);
  if ('checkout_selfie_url' in body) target.checkout_selfie_url = emptySelfieToNull(body.checkout_selfie_url);
};

export const overrideAttendance = asyncHandler<AuthRequest>(async (req, res) => {
  const admin = req.user!;
  const { user_id, date, status, override_reason, checkin_at, checkout_at, notes } = req.body;
  // The upsert below stamps the caller's org on the row, so the user must be one the caller can reach — otherwise
  // another tenant's attendance row would be rewritten and moved into this org.
  await assertUserReachable(admin, user_id, 'overrideAttendance');

  let total_hours: number | null = null;
  if (checkin_at && checkout_at) {
    let ciMs = new Date(checkin_at).getTime();
    let coMs = new Date(checkout_at).getTime();
    if (coMs < ciMs) coMs += 24 * 60 * 60 * 1000;
    total_hours = parseFloat(Math.min(Math.max((coMs - ciMs) / 3_600_000, 0), 24).toFixed(2));
  }

  const payload: any = {
    status,
    checkin_at: checkin_at || null,
    checkout_at: checkout_at || null,
    ...(total_hours !== null && { total_hours }),
    notes,
    override_reason: override_reason || 'Admin override',
    override_by: admin.id,
    is_regularised: true,
  };
  applyOverrideSelfies(req.body, payload);

  const { data, error } = await supabaseAdmin.from('attendance').upsert({
    user_id, date, org_id: admin.org_id, ...payload
  }, { onConflict: 'user_id,date' }).select().single();

  if (error) { badRequest(res, error.message); return; }
  await annotateOverrideLate(data, admin.client_id);
  await annotateOverrideTransport(data, admin);
  created(res, data, 'Attendance saved');
});

export const updateAttendanceOverride = asyncHandler<AuthRequest>(async (req, res) => {
  const admin = req.user!;
  const { status, override_reason, checkin_at, checkout_at, notes } = req.body;

  const { data: existing } = await supabaseAdmin.from('attendance').select('user_id').eq('id', req.params.id).maybeSingle();
  if (!existing?.user_id) { badRequest(res, 'Attendance record not found'); return; }
  await assertUserReachable(admin, existing.user_id as string, 'updateAttendanceOverride');

  const update: Record<string, unknown> = { status, checkin_at, checkout_at, notes, override_reason, override_by: admin.id, is_regularised: true };
  applyOverrideSelfies(req.body, update);

  const { data: updated, error } = await supabaseAdmin
    .from('attendance')
    .update(update)
    .eq('id', req.params.id)
    .select().single();

  if (error) { badRequest(res, error.message); return; }
  await annotateOverrideLate(updated, admin.client_id);
  await annotateOverrideTransport(updated, admin);
  ok(res, updated, 'Attendance updated');
});

// GET /api/v1/attendance/rules
// The resolved attendance rules for the caller's client (read-only, any
// authenticated user). The apps read this for shift times and to know whether
// offline check-in is allowed. `configured:false` = legacy behaviour (defaults shown).
// `transport_modes` is the picker for the mode of transport: the signed-in user's expense-policy
// vehicles, then public transport and other. It is [] (and costs no policy read) unless the client's
// `track_transport_mode` rule is on.
export const getAttendanceRules = asyncHandler<AuthRequest>(async (req, res) => {
  const resolved = await readRulesForViewer(req);
  const transport_modes = trackTransportModeOn(resolved.rules) ? (await transportModesForUser(req.user!)).modes : [];
  ok(res, { configured: resolved.configured, rules: resolved.rules, transport_modes });
});

// ── Mode of transport ──────────────────────────────────────────────────────

// PATCH /api/v1/attendance/transport-mode   { mode: "<id>", date?: "YYYY-MM-DD" }
// Sets (or changes) the mode of transport on the CALLER'S OWN attendance row for an IST day (default
// today). Opt-in: a client whose `track_transport_mode` rule is off gets a 400 and nothing is written.
// 400 too for an unknown mode (see transportMode.service.ts) or when there is no attendance row that
// day. Returns the updated attendance row (with `transport_label`).
export const setTransportMode = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;

  let date = istDateOf(Date.now()) as string;
  if (body.date !== undefined && body.date !== null && body.date !== '') {
    if (typeof body.date !== 'string' || !isValidYmd(body.date)) { badRequest(res, 'date must be a date in YYYY-MM-DD format'); return; }
    date = body.date;
  }
  if (!hasTransportModeValue(body.mode)) { badRequest(res, 'mode is required'); return; }

  if (isDemo(user)) { ok(res, { id: 'demo-att-id', date, transport_mode: body.mode }, 'Mode of transport updated (Demo)'); return; }

  if (!trackTransportModeOn((await rulesForClient(user.client_id)).rules)) {
    badRequest(res, 'Mode of transport is not enabled for your organisation', { code: 'TRANSPORT_MODE_DISABLED' });
    return;
  }
  const { modes, resolved } = await transportModesForUser(user);
  const check = validateTransportMode(body.mode, resolved ? modes : null);
  if ('error' in check) { badRequest(res, check.error); return; }

  const { data: record, error: findError } = await supabaseAdmin
    .from('attendance')
    .select('id')
    .eq('user_id', user.id)
    .eq('date', date)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (findError && findError.code !== 'PGRST116') { badRequest(res, findError.message); return; }   // PGRST116 = no such row
  if (!record) { badRequest(res, `No attendance found for ${date}. Check in first.`); return; }

  const { data: updated, error } = await supabaseAdmin
    .from('attendance')
    .update({ transport_mode: check.mode })
    .eq('id', record.id)
    .eq('user_id', user.id)
    .select('*, breaks(*)')
    .single();
  if (error) {
    badRequest(res, /transport_mode/i.test(error.message ?? '') ? 'Mode of transport is not available on this project yet' : error.message);
    return;
  }

  const updatedRecord = enrichWithHours(updated);
  await annotateLate([updatedRecord], user.client_id);
  await annotateTransportLabels([updatedRecord], { orgId: user.org_id, clientId: user.client_id });
  ok(res, updatedRecord, 'Mode of transport updated');
});

// ── Summary ────────────────────────────────────────────────────────────────

const PAGE = 1000;                       // PostgREST returns at most 1000 rows per request
const ID_CHUNK = 100;                    // keeps `in.(…)` URLs short
const MAX_ROSTER = 1000;
const MAX_PAGES_PER_CHUNK = 40;

function chunk<T>(xs: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

/** Read every page of a ranged query (a plain `.limit()` would silently stop at 1000 rows). */
async function fetchAllPages<T>(build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>): Promise<T[]> {
  const out: T[] = [];
  for (let page = 0; page < MAX_PAGES_PER_CHUNK; page++) {
    const { data, error } = await build(page * PAGE, page * PAGE + PAGE - 1);
    if (error) throw new AppError(500, error.message, 'DB_ERROR');
    const rows = data ?? [];
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
  logger.warn(`[Attendance] summary read hit the ${MAX_PAGES_PER_CHUNK}-page cap; result may be truncated`);
  return out;
}

interface RosterUser {
  id: string; name: string | null; role?: string | null; created_at?: string | null; client_id?: string | null;
  org_role?: { data_scope?: string | null } | Array<{ data_scope?: string | null }> | null;
}

const FIELD_ROLES = new Set(['executive', 'field_executive']);
const isFieldRep = (u: RosterUser): boolean => {
  const scope = Array.isArray(u.org_role) ? u.org_role[0]?.data_scope : u.org_role?.data_scope;
  return FIELD_ROLES.has(String(u.role ?? '').toLowerCase()) || scope === 'own';
};

// GET /api/v1/attendance/summary?from=YYYY-MM-DD&to=YYYY-MM-DD[&user_id=]
// Per-user present / late / half-day / on-leave / absent counts over a range
// (≤62 days). Visibility mirrors the team attendance list: managers and admins
// see their team (same client / org / supervisor-subtree scope), a rep only
// ever gets themself. See buildAttendanceSummary for the counting rules.
export const getAttendanceSummary = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  const range = validateSummaryRange(req.query.from, req.query.to);
  if ('error' in range) { badRequest(res, range.error); return; }
  const { from, to } = range;

  const rawUserId = req.query.user_id;
  if (rawUserId !== undefined && rawUserId !== '' && (typeof rawUserId !== 'string' || !isUUID(rawUserId))) {
    badRequest(res, 'user_id must be a valid UUID');
    return;
  }
  const wantedUserId = typeof rawUserId === 'string' && rawUserId ? rawUserId : null;

  const todayIst = istDateOf(Date.now()) as string;      // IST calendar day, not the server's
  if (isDemo(user)) {
    const demo = buildAttendanceSummary({ from, to, todayIst, rules: resolveAttendanceRules(null).rules, users: [], attendance: [], leaves: [] });
    ok(res, demo);
    return;
  }

  const isManager = SUPERVISOR_OR_ABOVE_ROLES.includes(((user.role || '').toLowerCase()) as any);
  if (!isManager && wantedUserId && wantedUserId !== user.id) { forbidden(res, 'You can only view your own attendance summary'); return; }

  // ── roster: who the caller may see ──
  let userQ = supabaseAdmin
    .from('users')
    .select('id, name, role, created_at, client_id, org_role:org_roles!org_role_id(data_scope)')
    .eq('is_active', true)
    .is('deleted_at', null);
  let scopeClientId: string | null = user.client_id ?? null;
  if (isManager) {
    const scope = await resolveTeamAttendanceScope(req);
    // A platform caller with no client picked is held to their own org — a
    // cross-org roster x 62 days is never what a summary wants.
    userQ = userQ.eq('org_id', scope.isGlobal ? user.org_id : scope.scopeOrgId);
    if (scope.pickedClientId) userQ = userQ.eq('client_id', scope.pickedClientId);
    if (scope.scopeIds) userQ = userQ.in('id', scope.scopeIds);
    if (wantedUserId) userQ = userQ.eq('id', wantedUserId);
    scopeClientId = scope.pickedClientId;
  } else {
    userQ = userQ.eq('id', user.id);
  }
  const { data: userRows, error: userErr } = await userQ.limit(MAX_ROSTER);
  if (userErr) { badRequest(res, userErr.message); return; }
  const candidates = (userRows ?? []) as unknown as RosterUser[];
  if (candidates.length >= MAX_ROSTER) logger.warn(`[Attendance] summary roster hit the ${MAX_ROSTER}-user cap`);

  // ── attendance + approved leave for the roster, over the capped range ──
  const effectiveTo = to < todayIst ? to : todayIst;
  const ids = candidates.map((u) => u.id);
  type AttRow = { user_id: string; date: string; status: string | null; checkin_at: string | null };
  type LeaveRow = { user_id: string; from_date: string; to_date: string; half_day_start: boolean | null; half_day_end: boolean | null };
  const attendance: AttRow[] = [];
  const leaves: LeaveRow[] = [];
  if (effectiveTo >= from) {
    for (const part of chunk(ids, ID_CHUNK)) {
      attendance.push(...await fetchAllPages<AttRow>((a, b) =>
        supabaseAdmin.from('attendance').select('user_id, date, status, checkin_at')
          .in('user_id', part).gte('date', from).lte('date', effectiveTo)
          .order('date', { ascending: true }).order('user_id', { ascending: true }).range(a, b) as any));
      leaves.push(...await fetchAllPages<LeaveRow>((a, b) =>
        supabaseAdmin.from('leave_requests').select('user_id, from_date, to_date, half_day_start, half_day_end')
          .in('user_id', part).eq('status', 'approved').lte('from_date', effectiveTo).gte('to_date', from)
          .order('from_date', { ascending: true }).order('user_id', { ascending: true }).range(a, b) as any));
    }
  }

  // A manager with no punches in the range isn't a rep; keep field reps, plus anyone who actually punched.
  const punched = new Set(attendance.map((r) => r.user_id));
  const roster = isManager ? candidates.filter((u) => isFieldRep(u) || punched.has(u.id) || u.id === wantedUserId) : candidates;

  // ── rules: each user's own client, falling back to the scope's client ──
  const clientRules = await rulesForClients([scopeClientId, ...roster.map((u) => u.client_id)]);
  const defaults = resolveAttendanceRules(null);
  const rulesOf = (clientId: string | null | undefined): AttendanceRules =>
    ((clientId && clientRules.get(clientId)) || (scopeClientId && clientRules.get(scopeClientId)) || defaults).rules;
  const clientOfUser = new Map(roster.map((u) => [u.id, u.client_id ?? null] as const));

  ok(res, buildAttendanceSummary({
    from, to, todayIst,
    rules: rulesOf(scopeClientId),
    rulesForUser: (id) => rulesOf(clientOfUser.get(id) ?? scopeClientId),
    users: roster.map((u) => ({ id: u.id, name: u.name, created_at: u.created_at })),
    attendance,
    leaves,
  }));
});

// ── Distance travelled ─────────────────────────────────────────────────────

/** `date` (default today IST), `user_id` and `min_halt_minutes` of the travel / daily-report endpoints. */
type TravelQuery = { date: string; wantedUserId: string | null; minHaltMinutes: number | undefined } | { error: string };

function parseTravelQuery(req: AuthRequest, nowMs: number): TravelQuery {
  const rawDate = req.query.date;
  let date = istDateOf(nowMs) as string;
  if (rawDate !== undefined && rawDate !== '') {
    if (typeof rawDate !== 'string' || !isValidYmd(rawDate)) return { error: 'date must be a date in YYYY-MM-DD format' };
    date = rawDate;
  }

  const rawUserId = req.query.user_id;
  if (rawUserId !== undefined && rawUserId !== '' && (typeof rawUserId !== 'string' || !isUUID(rawUserId))) {
    return { error: 'user_id must be a valid UUID' };
  }
  const wantedUserId = typeof rawUserId === 'string' && rawUserId ? rawUserId : null;

  // Optional halt length, clamped to 3..120 minutes; a value that is not a number is a mistake, not a default.
  const rawMin = req.query.min_halt_minutes;
  let minHaltMinutes: number | undefined;
  if (rawMin !== undefined && rawMin !== '') {
    if (typeof rawMin !== 'string' || !Number.isFinite(Number(rawMin))) return { error: 'min_halt_minutes must be a number of minutes' };
    minHaltMinutes = clampMinHaltMinutes(rawMin);
  }
  return { date, wantedUserId, minHaltMinutes };
}

type VisibleUserFailure = { status: 400 | 403 | 404; error: string };
type VisibleUser = { row: Record<string, any>; orgId: string } | VisibleUserFailure;

/**
 * Another person's row (`columns` of `users`) when the caller may look at them: a manager / admin, with
 * the person inside the caller's org (and picked client, and supervisor subtree when that scoping is on)
 * — exactly the visibility the team attendance list / summary use. A rep gets 403; someone outside the
 * scope is 404 (never a hint that they exist).
 */
async function findVisibleUser(req: AuthRequest, wantedUserId: string, columns: string, forbiddenMessage: string): Promise<VisibleUser> {
  const user = req.user!;
  const isManager = SUPERVISOR_OR_ABOVE_ROLES.includes(((user.role || '').toLowerCase()) as any);
  if (!isManager) return { status: 403, error: forbiddenMessage };
  const scope = await resolveTeamAttendanceScope(req);
  const scopeOrg = scope.isGlobal ? user.org_id : scope.scopeOrgId;
  let q: any = supabaseAdmin.from('users').select(columns).eq('id', wantedUserId).eq('org_id', scopeOrg).is('deleted_at', null);
  if (scope.pickedClientId) q = q.eq('client_id', scope.pickedClientId);
  if (scope.scopeIds) q = q.in('id', scope.scopeIds);
  const { data: target, error } = await q.maybeSingle();
  if (error && error.code !== 'PGRST116') return { status: 400, error: error.message };   // PGRST116 = no such row
  if (!target) return { status: 404, error: 'User not found' };
  return { row: target as unknown as Record<string, any>, orgId: scopeOrg };
}

function sendLookupFailure(res: Response, f: VisibleUserFailure): void {
  if (f.status === 403) forbidden(res, f.error);
  else if (f.status === 404) notFound(res, f.error);
  else badRequest(res, f.error);
}

// GET /api/v1/attendance/travel?date=YYYY-MM-DD[&user_id=<uuid>][&min_halt_minutes=3..120]
// The kilometres a person travelled on an IST day: the legs between their attendance check-in, each
// form visit (check-in → check-out) and the attendance check-out (or "now" while the shift is open),
// measured on the GPS trail and falling back to the straight line when the trail is missing; plus the
// places they stopped (`halts`, at least `min_halt_minutes` long, default 10). See
// services/travel.service.ts for the definition. `date` defaults to today (IST); `user_id` to the
// caller. Someone else's travel needs the visibility the team attendance list uses: managers and
// admins within their org / client / supervisor scope — a rep gets 403. No attendance that day is
// a 200 with attendance_id null and zero km.
export const getTravel = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  const nowMs = Date.now();

  const q = parseTravelQuery(req, nowMs);
  if ('error' in q) { badRequest(res, q.error); return; }
  const { date, wantedUserId, minHaltMinutes } = q;

  if (isDemo(user)) {
    ok(res, buildDayTravel({ date, userId: wantedUserId ?? user.id, attendance: null, visits: [], trail: [], nowMs }));
    return;
  }

  let targetId: string = user.id;
  let orgId: string = user.org_id;
  if (wantedUserId && wantedUserId !== user.id) {
    const found = await findVisibleUser(req, wantedUserId, 'id', 'You can only view your own travel');
    if ('error' in found) { sendLookupFailure(res, found); return; }
    targetId = wantedUserId;
    orgId = found.orgId;
  }

  ok(res, await dayTravel(targetId, date, { orgId, nowMs, minHaltMinutes }));
});

// ── Daily travel report ────────────────────────────────────────────────────

// GET /api/v1/attendance/daily-report?date=YYYY-MM-DD[&user_id=<uuid>][&min_halt_minutes=3..120]
// One person's day for a manager (or themself) to read: the shift, mode of transport, total km and legs,
// customer visits (arrival / departure), halts, the route to draw (<= 600 points) and a summary. It is
// the SAME computation as GET /attendance/travel (services/dailyReport.service.ts only lays it out).
// Who may see whom is exactly /travel's rule; a day with no attendance is a 200 with empty arrays and
// `shift.attendance_id: null`.
export const getDailyReport = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  const nowMs = Date.now();

  const q = parseTravelQuery(req, nowMs);
  if ('error' in q) { badRequest(res, q.error); return; }
  const { date, wantedUserId, minHaltMinutes } = q;

  if (isDemo(user)) {
    ok(res, emptyDailyReport(date, { id: wantedUserId ?? user.id, name: user.name ?? null, employee_id: null, role: user.role ?? null }, nowMs));
    return;
  }

  const columns = 'id, name, employee_id, role, client_id';
  let targetId: string = user.id;
  let orgId: string = user.org_id;
  let info: Record<string, any> | null = null;
  if (wantedUserId && wantedUserId !== user.id) {
    const found = await findVisibleUser(req, wantedUserId, columns, 'You can only view your own travel report');
    if ('error' in found) { sendLookupFailure(res, found); return; }
    targetId = wantedUserId;
    orgId = found.orgId;
    info = found.row;
  } else {
    const { data } = await (supabaseAdmin.from('users').select(columns).eq('id', user.id).maybeSingle() as any);
    info = (data as Record<string, any> | null) ?? null;
  }
  const isSelf = targetId === user.id;
  const reportUser: ReportUser = {
    id: targetId,
    name: info?.name ?? (isSelf ? user.name ?? null : null),
    employee_id: info?.employee_id ?? null,
    role: info?.role ?? (isSelf ? user.role ?? null : null),
  };

  const report = await assembleDailyReport(dbTravelFetchers(orgId, { fullAttendanceRow: true }), {
    userId: targetId, date, user: reportUser, nowMs, minHaltMinutes,
  });

  // The mode's label comes from the person's own expense policy (their vehicle names); only looked up
  // when a vehicle mode is actually recorded.
  if (report.transport.mode) {
    const [labelled] = await annotateTransportLabels(
      [{ user_id: targetId, org_id: orgId, client_id: info?.client_id ?? user.client_id ?? null, transport_mode: report.transport.mode } as { transport_mode: string; transport_label?: unknown }],
      { orgId, clientId: info?.client_id ?? user.client_id ?? null },
    );
    if (typeof labelled?.transport_label === 'string') report.transport.label = labelled.transport_label;
  }

  // Name every point the timeline shows (check-in / check-out, each leg end, halts, visits) ONCE, here on the
  // server, in one consistent language — so every viewer sees the same name instead of each browser geocoding
  // the point in its own Google locale. Best-effort: resolvePlaceNames never throws, and an unnamed point just
  // keeps its coordinates (the dashboard then falls back to its own, now language-pinned, lookup).
  try {
    const names = await resolvePlaceNames(reportPlacePoints(report));
    if (names.size) stampPlaceNames(report, (lat, lng) => names.get(placeCell(lat, lng)) ?? null);
  } catch (e) {
    logger.warn(`[daily-report] place-name resolution skipped for user=${targetId}: ${(e as Error)?.message || e}`);
  }

  // The rep's own words for the day: their "daily travel remark" form, read beside the
  // GPS timeline. Never throws — a missing remark leaves the array empty.
  report.remarks = await getTravelRemarks(targetId, date, info?.client_id ?? user.client_id ?? null);

  // What the vehicle itself says: opening / closing km, the photo of each reading and where it was taken.
  // The GPS total is measured from the trail; this is the figure the travel claim is paid on, so a manager
  // verifying a day wants both side by side. Best-effort — a day with no reading leaves it null.
  try {
    report.odometer = await odometerForReport(orgId, targetId, date);
  } catch (e) {
    logger.warn(`[daily-report] odometer skipped for user=${targetId}: ${(e as Error)?.message || e}`);
  }

  ok(res, report);
});

// GET /api/v1/attendance/daily-report/team?date=YYYY-MM-DD[&min_halt_minutes=3..120]
// One row per person the caller may see — the team attendance list's scoping (org, picked client,
// supervisor subtree; a platform caller with no client picked is held to their own org), manager roles
// only. At most 300 people, computed 5 at a time from the same travel service as the single-person
// report.
//
// EVERYONE in scope is listed, not only the people who punched in: somebody with no attendance that day
// comes back as a zero row (no check-in, no distance, no visits) so the report says they did not punch in
// instead of leaving them out. Built only from attendance rows, the table silently answered a different
// question from the one it is read for, and on a tenant whose office tier does not check in — KOF's
// Managing Director, AGM and both EDP seats — it dropped them from the day entirely with nothing on the
// page to say so.
export const getDailyReportTeam = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  const nowMs = Date.now();

  const q = parseTravelQuery(req, nowMs);
  if ('error' in q) { badRequest(res, q.error); return; }
  const { date, minHaltMinutes } = q;

  if (isDemo(user)) { ok(res, { date, rows: [] }); return; }

  const scope = await resolveTeamAttendanceScope(req);
  const scopeOrg = scope.isGlobal ? user.org_id : scope.scopeOrgId;

  let query: any = supabaseAdmin
    .from('attendance')
    .select('*, users:user_id(name, employee_id, role)')
    .eq('date', date)
    .not('checkin_at', 'is', null);
  query = scopeOwnOrg(query, scopeOrg, scope.pickedClientId ?? undefined);
  if (scope.scopeIds) query = query.in('user_id', scope.scopeIds);

  const { data, error } = await query
    .order('checkin_at', { ascending: true })
    .limit(TEAM_REPORT_MAX_USERS);
  if (error) { badRequest(res, error.message); return; }
  const attRows = (data ?? []) as Array<Record<string, any>>;
  if (attRows.length >= TEAM_REPORT_MAX_USERS) {
    logger.warn(`[Attendance] daily-report/team hit the ${TEAM_REPORT_MAX_USERS}-person cap for ${date}; the list may be truncated`);
  }

  // One attendance row per person (the table is unique on user + date; this just guards a duplicate).
  const seen = new Set<string>();
  const members: TeamReportMember[] = [];
  for (const r of attRows) {
    if (!r.user_id || seen.has(r.user_id)) continue;
    seen.add(r.user_id);
    const u = Array.isArray(r.users) ? r.users[0] : r.users;
    members.push({ user_id: r.user_id, name: u?.name ?? null, employee_id: u?.employee_id ?? null, attendance: r as any });
  }

  // Mode labels from each person's own policy — one policy read per org/client, and only if any row has a mode.
  await annotateTransportLabels(attRows as any[], { orgId: scopeOrg, clientId: scope.pickedClientId });
  const labelOf = new Map(attRows.filter((r) => r.transport_label).map((r) => [r.user_id as string, r.transport_label as string] as const));

  const withShift = await getTeamReport(dbTravelFetchers(scopeOrg), members, {
    date, nowMs, minHaltMinutes,
    modeLabel: (userId) => labelOf.get(userId) ?? null,
  });

  // Everybody else in scope, as a zero row. Same scoping as the attendance query above, so the two can
  // never disagree about who the day covers. Deactivated and soft-deleted people are left out (their
  // history still shows on the data endpoints), and so is the platform master seat — `super_admin` is
  // Kinematic's own login, not one of the tenant's employees, exactly as the live map excludes it.
  // Tenant admins and supervisors ARE listed: on a hierarchy-RBAC tenant they sit on the same generic
  // preset as the reps, and a report that hides the managers is the bug this fixes.
  let peopleQuery: any = supabaseAdmin
    .from('users')
    .select('id, name, employee_id')
    .eq('is_active', true)
    .is('deleted_at', null)
    .not('role', 'in', '(super_admin)');
  peopleQuery = scopeOwnOrg(peopleQuery, scopeOrg, scope.pickedClientId ?? undefined);
  if (scope.scopeIds) peopleQuery = peopleQuery.in('id', scope.scopeIds);
  const { data: peopleRaw, error: peopleErr } = await peopleQuery.order('name').limit(TEAM_REPORT_MAX_USERS);
  if (peopleErr) logger.warn(`[daily-report/team] roster read failed for ${date}: ${peopleErr.message}`);

  const punched = new Set(withShift.map((r) => r.user_id));
  const absent = ((peopleRaw ?? []) as Array<{ id: string; name?: string | null; employee_id?: string | null }>)
    .filter((u) => u?.id && !punched.has(u.id))
    // The 300-person cap covers the whole table, and it spends its places on the people who actually
    // moved first: a day's report may be short of a name, but never short of a journey.
    .slice(0, Math.max(0, TEAM_REPORT_MAX_USERS - withShift.length))
    .map((u) => emptyTeamReportRow(u));
  const rows = sortTeamReportRows([...withShift, ...absent]);

  // Name both punches of every member, the same way and from the same cache as the single-person
  // report, so the team table and its CSV say WHERE each day started and ended rather than only how
  // far it went. Two points per person, heavily repeated (one depot serves a whole team), so this is
  // a few lookups at most. Best-effort: an unnamed punch keeps its coordinates.
  try {
    const names = await resolvePlaceNames(teamPlacePoints(rows));
    if (names.size) stampTeamPlaceNames(rows, (lat, lng) => names.get(placeCell(lat, lng)) ?? null);
  } catch (e) {
    logger.warn(`[daily-report/team] place-name resolution skipped for ${date}: ${(e as Error)?.message || e}`);
  }

  // The day's odometer for everyone in the table, in ONE query, so a manager can see opening / closing km
  // beside the GPS distance without opening each person's day. Best-effort, like the place names.
  try {
    const odo = await odometerForUsers(scopeOrg, rows.map((r) => r.user_id), date);
    for (const r of rows) {
      const d = odo.get(r.user_id);
      if (!d) continue;
      r.opening_km = d.opening_km;
      r.closing_km = d.closing_km;
      r.odometer_km = d.distance_km;
    }
  } catch (e) {
    logger.warn(`[daily-report/team] odometer skipped for ${date}: ${(e as Error)?.message || e}`);
  }

  ok(res, { date, rows });
});
