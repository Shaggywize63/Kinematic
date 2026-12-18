import { Response, NextFunction } from 'express';
import { supabaseAdmin } from '../lib/supabase';
import { AuthRequest } from '../types';
import { ok, badRequest, todayDate, dbToday, toIST, isoDate, isUUID, scopeOwnOrg, formatAppDate, parseAppDate, getISTSearchRange } from '../utils';
import { asyncHandler } from '../utils/asyncHandler';
import { fieldForceScopeIds, trailingScopeIds } from '../services/supervisor-scope.service';
import { rulesForClients, lateFields } from '../services/attendanceRules.store';
import { annotateTransportLabels } from '../services/transportMode.store';
import { resolveLivePosition } from '../lib/livePosition';
import { logger } from '../lib/logger';
import { countUnreadAllowed, isNotificationEnabled } from '../services/notificationPolicy';
import { computeAttendanceFacts } from '../lib/attendanceFacts';
import { clientHasFlag } from '../lib/clientFlags';
import { getClientId } from '../lib/tenancy';
import { UNKNOWN_STORE_FALLBACK, buildFeedTitle, customerNamesBySubmission } from '../services/activityFeedTitle.service';
import { DEMO_ORG_ID, isDemo, getMockSummary, getMockTrends, getMockFeed, getMockHeatmap, getMockLocations, getMockAttendanceToday, getMockCityPerformance, getMockOutletCoverage, getMockMobileHome, getMockBroadcasts, getMockLearningMaterials } from '../utils/demoData';
import { buildCityResolver, groupAssignedCities } from '../services/analytics/cityAttribution';
import { isTrackedOnLiveMap, isOnAttendanceBoard, designationOf, dataScopeOf } from '../lib/fieldForce';
import { attendanceHeadcount, attendancePercent } from '../lib/attendanceHeadcount';

/* ─────────────────────────────────────────────────────────────
   HELPERS
───────────────────────────────────────────────────────────── */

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
export const getSummary = asyncHandler(async (req: AuthRequest, res: Response, next: NextFunction) => {
  const user = req.user!;
  const today = isoDate(toIST(new Date()));
  if (isDemo(user)) return ok(res, getMockSummary(today));

  const from = (req.query.from as string) || (req.query.date as string) || today;
  const to   = (req.query.to   as string) || (req.query.date as string) || today;
  const date = to; // For backwards compatibility

  // Combined concurrent fetch for independent counts to minimize sequential await overhead
  const targetCid = isUUID(req.query.client_id as string) ? (req.query.client_id as string) : user.client_id;

  // Always scope to the caller's own org; narrow to a client only within that org.
  const applyTenantFilter = (q: any) => scopeOwnOrg(q, user.org_id, targetCid);

  const [kpisRes, totalExecsRes, activeSosRes, openGrievancesRes, visitLogsRes] = await Promise.all([
    applyTenantFilter(supabaseAdmin.from('v_daily_kpis').select('*')).eq('date', to).single(),
    applyTenantFilter(supabaseAdmin.from('users').select('id', { count: 'exact', head: true })).eq('role', 'executive').eq('is_active', true),
    applyTenantFilter(supabaseAdmin.from('sos_alerts').select('id', { count: 'exact', head: true })).eq('status', 'active'),
    applyTenantFilter(supabaseAdmin.from('grievances').select('id', { count: 'exact', head: true })).eq('status', 'submitted'),
    applyTenantFilter(supabaseAdmin.from('visit_logs').select('id', { count: 'exact', head: true })).eq('date', date)
  ]);

  const kpis = kpisRes.data;
  const totalExecs = totalExecsRes.count || 0;
  const activeSos = activeSosRes.count || 0;
  const openGrievances = openGrievancesRes.count || 0;
  const totalVisits = visitLogsRes.count || 0;

  // Real-time metrics from form_submissions - Flattened for build stability
  let submissionsQuery = supabaseAdmin.from('form_submissions').select('id, is_converted, user_id, submitted_at, date', { count: 'exact' });
  submissionsQuery = applyTenantFilter(submissionsQuery);
  submissionsQuery = submissionsQuery.gte('submitted_at', `${from}T00:00:00+05:30`);
  submissionsQuery = submissionsQuery.lte('submitted_at', `${to}T23:59:59+05:30`);

  const userRole = (user.role || '').toLowerCase();
  const isFE = userRole.includes('executive');
  
  if (isFE) {
    submissionsQuery = submissionsQuery.eq('user_id', user.id);
  } else if (userRole === 'city_manager' && user.assigned_cities?.length) {
    // City Manager: Filter by assigned cities (using city field in users/zones)
    submissionsQuery = submissionsQuery.in('users.city', user.assigned_cities);
  }

  const { data: subs, count: subCount, error: subErr } = await submissionsQuery;
  const totalEngagements = subCount || 0;
  // User: TFF is the count of converted forms (8 vs 32)
  const totalTff = (subs || []).filter(s => s.is_converted).length;
  const tffRateRaw = totalEngagements > 0 ? (totalTff / totalEngagements) * 100 : 0;
  const tffRate = Math.round(tffRateRaw);

  // New Metrics: Days Worked & Leaves (Current Month)
  const now = toIST(new Date());
  const monthStartStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;

  let attendanceQuery = supabaseAdmin
    .from('attendance')
    .select('status, user_id, date, total_hours, checkin_at')
    .gte('date', from)
    .lte('date', to);

  attendanceQuery = applyTenantFilter(attendanceQuery);

  if (isFE) {
    attendanceQuery = attendanceQuery.eq('user_id', user.id);
  }

  const { data: attStats, error: attErr } = await attendanceQuery;

  const attArr = attStats || [];
  // Count distinct days worked in the current month
  const workedDaysSet = new Set(
    attArr
      .filter(a => a.status === 'present' || a.status === 'checked_out' || a.status === 'checked_in')
      .map(a => a.date)
  );
  const totalDaysWorked = workedDaysSet.size;
  const totalLeaves = attArr.filter(a => a.status === 'absent' || (a.status || '').toLowerCase().includes('leave')).length;

  // Calculate total hours worked (including real-time for active shifts)
  let totalHoursWorked = 0;
  attArr.forEach(a => {
    enrichWithHours(a);
    if (a.total_hours) totalHoursWorked += a.total_hours;
  });


  // Fetch top performers (Top 5 by TFF in range) - reverting to submitted_at for completeness
  let topPerfQuery = supabaseAdmin
    .from('form_submissions')
    .select('user_id, is_converted, submitted_at, users!user_id(name, zone_id, zones!zone_id(id, name))')
    .gte('submitted_at', `${from}T00:00:00+05:30`)
    .lte('submitted_at', `${to}T23:59:59+05:30`);
  
  topPerfQuery = applyTenantFilter(topPerfQuery);
  const { data: topPerf } = await topPerfQuery;

  const tpMap = new Map<string, { name: string; zone: string; tff: number }>();
  (topPerf || []).forEach((s) => {
    const u = s.users as any;
    if (!tpMap.has(s.user_id)) tpMap.set(s.user_id, { name: u?.name || 'Unknown', zone: u?.zones?.name || 'Unknown', tff: 0 });
    tpMap.get(s.user_id)!.tff++;
  });
  const topPerformers = Array.from(tpMap.values()).sort((a, b) => b.tff - a.tff).slice(0, 5);

  // Fetch zone performance (TFF vs Target)
  let zonesQuery = supabaseAdmin
    .from('zones')
    .select('id, name, tff_target');
  
  zonesQuery = applyTenantFilter(zonesQuery);
  const { data: zones } = await zonesQuery;

  const zpMap = new Map<string, { zone: string; tff: number; target: number }>();
  (zones || []).forEach((z) => zpMap.set(z.id, { zone: z.name, tff: 0, target: z.tff_target || 0 }));
  // Add unassigned bucket for users without a hub
  zpMap.set('unassigned', { zone: 'Unassigned', tff: 0, target: 0 });

  (topPerf || []).forEach((s) => {
    const u = s.users as any;
    const zoneId = u?.zone_id || u?.zones?.id;
    if (zoneId && zpMap.has(zoneId)) {
      zpMap.get(zoneId)!.tff++;
    } else {
      zpMap.get('unassigned')!.tff++;
    }
  });
  const zonePerformance = Array.from(zpMap.values()).filter(z => z.target > 0 || z.tff > 0);

  // Fallback for avg_attendance if the view is empty. The roster counts only role 'executive' while
  // attArr counts every attendance row, so on a client whose field staff hold another role this
  // ratio exceeds 1 — hence the cap below, and the 0 when there is no roster to divide by at all.
  const totalExecsCount = totalExecs || 0;
  const attendancePct = totalExecsCount > 0 ? Math.round((attArr.length / totalExecsCount) * 100) : 0;

  const kpisData = {
    total_tff: totalEngagements,
    total_engagements: totalEngagements,
    tff_rate: 100,
    avg_attendance: kpis?.avg_attendance || (attendancePct > 100 ? 100 : attendancePct),
    total_leaves: totalLeaves || 0,
    total_days_worked: totalDaysWorked || 0,
    total_hours_worked: +totalHoursWorked.toFixed(1),
    active_sos: activeSos || 0,
    open_grievances: openGrievances || 0,
  };

  return ok(res, {
    date,
    kpis: kpisData,
    top_performers: topPerformers,
    zone_performance: zonePerformance,
    total_executives: totalExecs || 0,
  });
});

/* ── GET /api/v1/analytics/tff-trends ─────────────────────── */
export const getTffTrends = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, getMockTrends());

  const from = (req.query.from as string) || isoDate(new Date(Date.now() - 7 * 86400000));
  const to   = (req.query.to   as string) || isoDate(new Date());

  const targetCid = isUUID(req.query.client_id as string) ? (req.query.client_id as string) : user.client_id;

  let trendQuery = supabaseAdmin
    .from('form_submissions')
    .select('submitted_at, is_converted')
    .gte('submitted_at', `${from}T00:00:00+05:30`)
    .lte('submitted_at', `${to}T23:59:59+05:30`);
  
  trendQuery = scopeOwnOrg(trendQuery, user.org_id, targetCid);
  const { data, error } = await trendQuery;

  if (error) return badRequest(res, error.message);

  const days: string[] = [];
  for (const d = new Date(from); d <= new Date(to); d.setDate(d.getDate() + 1)) {
    days.push(isoDate(new Date(d)));
  }

  const byDay: Record<string, { tff: number; engagements: number }> = {};
  days.forEach(d => byDay[d] = { tff: 0, engagements: 0 });

  (data || []).forEach(s => {
    const d = isoDate(toIST(new Date(s.submitted_at)));
    if (byDay[d]) {
      byDay[d].engagements++;
      if (s.is_converted) byDay[d].tff++;
    }
  });

  const trend = days.map(d => ({
    date: d,
    tff: byDay[d].engagements, // Use engagements for TFF to match 32 total
    engagements: byDay[d].engagements,
    label: d === isoDate(new Date()) ? 'Today' : new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })
  }));

  return ok(res, trend);
});

/* ── GET /api/v1/analytics/activity-feed ─────────────────── */
export const getActivityFeed = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, getMockFeed());

  const limit = Math.min(50, parseInt(req.query.limit as string || '20', 10));

  const userRole = (user.role || '').toLowerCase();
  // A field rep only ever sees their OWN activity; the client/team-wide feed is for managers and admins.
  // "Field rep" = an org role scoped to 'own', or the executive / field_executive legacy roles. Without
  // this gate an own-scope rep with a client_id saw EVERY colleague's submissions in the Home "Recent
  // Submissions" list (e.g. one eFocus rep seeing another's customer visits), because the feed scoped to
  // the whole client rather than the individual.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const dataScope = String((user as any).org_role_data_scope || '').toLowerCase();
  const ownScopeOnly = dataScope === 'own' || userRole === 'executive' || userRole === 'field_executive';

  let submissionQuery = supabaseAdmin
    .from('form_submissions')
    .select('id, submitted_at, is_converted, outlet_name, users!user_id(name, city), builder_forms:builder_forms!fk_submission_template(title)')
    .eq('org_id', user.org_id)
    .order('submitted_at', { ascending: false })
    .limit(limit);

  if (!ownScopeOnly && isUUID(user.client_id)) {
    submissionQuery = submissionQuery.or(`client_id.eq.${user.client_id},user_id.eq.${user.id}`);
  } else if (!ownScopeOnly && isUUID(req.query.client_id)) {
    submissionQuery = submissionQuery.eq('client_id', req.query.client_id as string);
  } else {
    // Field reps (own-scope) and any caller without a client see only their own submissions.
    submissionQuery = submissionQuery.eq('user_id', user.id);
  }

  const { data: submissions } = await submissionQuery;

  // Customer name for the card title (additive; best-effort — see feedCustomerNames). `null` means
  // the lookup failed, in which case the items carry no customer_name / title / subtitle at all.
  const customerNames = await feedCustomerNames((submissions || []).map((s) => s.id), limit);

  const feed = (submissions || []).map((s) => {
    const u = s.users as unknown as { name: string; city: string | null } | null;
    const f = s.builder_forms as unknown as { title: string } | null;
    const item = {
      id: s.id,
      outlet_name: s.outlet_name || UNKNOWN_STORE_FALLBACK,
      submitted_at: s.submitted_at,
      is_converted: s.is_converted,
      user: { name: u?.name || 'Unknown', zones: { city: u?.city || '', name: '' } },
      // Keep description/meta for potential web compatibility, but Android needs the above
      description: `${u?.name || 'Unknown'} submitted ${f?.title || 'Form'}`,
      form_name: f?.title || 'General Form',
    };
    if (!customerNames) return item;
    const customer_name = customerNames.get(s.id) ?? null;
    const { title, subtitle } = buildFeedTitle({ customerName: customer_name, outletName: s.outlet_name, formName: f?.title });
    return { ...item, customer_name, title, subtitle };
  }).sort((a, b) => new Date(b.submitted_at!).getTime() - new Date(a.submitted_at!).getTime());

  return ok(res, feed);
});

/** Hard ceiling on the extra query's IN list: the feed's own max `limit`. */
const FEED_MAX_LIMIT = 50;

/**
 * ONE extra read for the page's submissions: their answers (form_responses) with each question's label
 * (builder_questions), reduced to a customer name per submission id. The ids come from the already
 * scoped submissions query, so no further org/client scoping is needed; they are re-validated as UUIDs
 * and capped to the feed's limit (default 20, max 50) before going into the IN list.
 *
 * Returns null when the lookup could not be done (an error, or an exception) so the caller leaves the
 * new fields off — the feed itself must never fail because of this. Returns an empty map when there is
 * nothing to look up (no valid ids, no query issued).
 */
async function feedCustomerNames(ids: ReadonlyArray<unknown>, limit: number): Promise<Map<string, string | null> | null> {
  const cap = Number.isFinite(limit) && limit > 0 ? Math.min(limit, FEED_MAX_LIMIT) : FEED_MAX_LIMIT;
  const validIds = Array.from(new Set(ids.filter((id): id is string => typeof id === 'string' && isUUID(id)))).slice(0, cap);
  if (!validIds.length) return new Map();
  try {
    const { data, error } = await supabaseAdmin
      .from('form_responses')
      .select('submission_id, value_text, builder_questions(label)')
      .in('submission_id', validIds);
    if (error) {
      logger.warn(`[Analytics] activity-feed customer-name lookup failed: ${error.message}`);
      return null;
    }
    return customerNamesBySubmission(data as any[] | null);
  } catch (e: any) {
    logger.warn(`[Analytics] activity-feed customer-name lookup threw: ${e?.message || e}`);
    return null;
  }
}

/* ── GET /api/v1/analytics/hourly ────────────────────────── */
export const getHourly = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, getMockHeatmap().rows); // hourly matches heatmap rows format mostly
  const date = (req.query.date as string) || isoDate(toIST(new Date()));

  const targetCid = isUUID(req.query.client_id as string) ? (req.query.client_id as string) : user.client_id;

  let hourlyQuery = supabaseAdmin
    .from('form_submissions').select('submitted_at, is_converted')
    .gte('submitted_at', `${date}T00:00:00+05:30`).lte('submitted_at', `${date}T23:59:59+05:30`);
  
  hourlyQuery = scopeOwnOrg(hourlyQuery, user.org_id, targetCid);
  const { data, error } = await hourlyQuery;

  if (error) return badRequest(res, error.message);

  const hourly = Array.from({ length: 24 }, (_, h) => ({ hour: h, label: `${h.toString().padStart(2,'0')}:00`, engagements: 0, tff: 0 }));
  (data || []).forEach((s) => { const h = new Date(s.submitted_at).getHours(); hourly[h].engagements++; if (s.is_converted) hourly[h].tff++; });
  return ok(res, hourly.filter((h) => h.engagements > 0 || (h.hour >= 8 && h.hour <= 20)));
});

/* ── GET /api/v1/analytics/contact-heatmap ───────────────── */
export const getContactHeatmap = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, getMockHeatmap());
  
  
  // Strictly last 7 days for heatmap as requested
  const endStr   = isoDate(toIST(new Date()));
  const startStr = isoDate(new Date(toIST(new Date()).getTime() - 6 * 24 * 60 * 60 * 1000));

  const targetCid = isUUID(req.query.client_id as string) ? (req.query.client_id as string) : user.client_id;

  // Filter by 'date' column (YYYY-MM-DD) which is more reliable than submitted_at ISO strings in this app
  let heatmapQuery = supabaseAdmin
    .from('form_submissions')
    .select('submitted_at, is_converted, date')
    .gte('date', startStr)
    .lte('date', endStr);
  
  heatmapQuery = scopeOwnOrg(heatmapQuery, user.org_id, targetCid);
  const { data, error } = await heatmapQuery;

  if (error) return badRequest(res, error.message);

  const startDate = new Date(startStr);
  const endDate   = new Date(endStr);
  const daysArr   = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  
  // Dynamically build the grid based on the date range
  const grid: any[] = [];
  for (let i = 0; i <= 6; i++) {
    const d = new Date(startDate);
    d.setDate(d.getDate() + i);
    // Use manual formatting to avoid toISOString() timezone shift back to UTC
    const dateStr = `${d.getFullYear()}-${(d.getMonth() + 1).toString().padStart(2, '0')}-${d.getDate().toString().padStart(2, '0')}`;
    const iDay = (d.getDay() + 6) % 7; // Mon=0
    grid.push({
      date: dateStr,
      day: daysArr[iDay],
      hours: Array.from({ length: 24 }, (_, h) => ({ hour: h, count: 0 })),
      total: 0
    });
  }

  const hourCounts = new Array(24).fill(0);
  const dayCounts: Record<string, number> = {};
  daysArr.forEach(d => { dayCounts[d] = 0; });

  (data || []).forEach((s) => {
    // Convert to IST representation for correct bucket matching
    const ist = toIST(new Date(s.submitted_at));
    const dateStr = `${ist.getFullYear()}-${(ist.getMonth() + 1).toString().padStart(2, '0')}-${ist.getDate().toString().padStart(2, '0')}`;
    const hr = ist.getHours();
    
    const row = grid.find(g => g.date === dateStr);
    if (row) {
      row.hours[hr].count++;
      row.total++;
      hourCounts[hr]++;
      dayCounts[row.day]++;
    }
  });

  // Find peak hour and peak day
  let peakHr = 0; 
  let maxHrVal = 0;
  hourCounts.forEach((c, h) => {
    if (c > maxHrVal) {
      maxHrVal = c;
      peakHr = h;
    }
  });

  let peakDayName = '—';
  let maxDayVal = 0;
  Object.entries(dayCounts).forEach(([name, count]) => {
    if (count > maxDayVal) {
      maxDayVal = count;
      peakDayName = name;
    }
  });

  return ok(res, {
    rows: grid,
    summary: {
      peak_hour: maxHrVal > 0 ? `${peakHr.toString().padStart(2, '0')}:00` : '—',
      peak_hour_count: maxHrVal,
      peak_day: peakDayName,
      peak_day_count: maxDayVal,
      total_contacts: data?.length || 0
    }
  });
});

/* ── GET /api/v1/analytics/weekly-contacts ───────────────── */
/* Now supports ?from=YYYY-MM-DD&to=YYYY-MM-DD for date range  */
export const getWeeklyContacts = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, { days: getMockTrends(), total_tff: 1248, total_cc: 1560 });

  let from = req.query.from as string;
  let to   = req.query.to   as string;

  // Default: last 7 days
  if (!from || !to) {
    const days7 = Array.from({ length: 7 }, (_, i) => { const d = new Date(); d.setDate(d.getDate() - (6 - i)); return isoDate(d); });
    from = days7[0]; to = days7[6];
  }

  // Build date range array using stable local date generation
  const start = new Date(from + 'T00:00:00+05:30');
  const end = new Date(to + 'T23:59:59+05:30');
  const days: string[] = [];
  const curr = new Date(start);
  while (curr <= end) {
    days.push(isoDate(new Date(curr)));
    curr.setDate(curr.getDate() + 1);
  }

  let weeklyQuery = supabaseAdmin
    .from('form_submissions')
    .select('submitted_at, is_converted, date')
    .eq('org_id', user.org_id)
    .gte('submitted_at', `${from}T00:00:00+05:30`)
    .lte('submitted_at', `${to}T23:59:59+05:30`);
  
  if (isUUID(user.client_id)) {
    weeklyQuery = weeklyQuery.eq('client_id', user.client_id);
  } else if (isUUID(req.query.client_id as string)) {
    weeklyQuery = weeklyQuery.eq('client_id', req.query.client_id as string);
  }
  const { data, error } = await weeklyQuery;

  if (error) return badRequest(res, error.message);

  const byDay: Record<string, { engagements: number; tff: number }> = {};
  days.forEach((d) => { byDay[d] = { engagements: 0, tff: 0 }; });
  (data || []).forEach((s: any) => {
    // Ignore s.date as it may be UTC-grouped in DB. For the trend chart, strictly use IST derivation from timestamp.
    const ist = toIST(new Date(s.submitted_at));
    const d = isoDate(ist);
    if (byDay[d]) { 
      byDay[d].engagements++; 
      if (s.is_converted) byDay[d].tff++; 
    }
  });

  const result = days.map((d) => ({
    date: d,
    label: new Date(d + 'T00:00:00+05:30').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' }),
    short_label: new Date(d + 'T00:00:00+05:30').toLocaleDateString('en-IN', { weekday: 'short' }),
    engagements: byDay[d].engagements, 
    tff: byDay[d].engagements, // Use engagements for TFF to match 32 total
    tff_rate: 100,
  }));

  return ok(res, {
    days: result,
    total_engagements: result.reduce((s, d) => s + d.engagements, 0),
    total_tff: result.reduce((s, d) => s + d.engagements, 0),
  });
});

/* ── GET /api/v1/analytics/live-locations ────────────────── */
export const getLiveLocations = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, getMockLocations(todayDate()));
  // YYYY-MM-DD for the attendance.date (DATE column) filter below; raw
  // todayDate() is DD--MM--YYYY, which Postgres rejects.
  const today = parseAppDate(todayDate());

  const { city, city_id, zone_id, fe_id, user_id } = req.query as Record<string, string>;

  // Role-Agnostic Query: Fetch all users except strictly restricted ones (Admin/Client)
  // Fix: PostgREST .in/.not in expects a simple parenthesized list: (val1,val2,val3)
  //
  // Opt-in per client (`clients.settings.live_tracking_includes_managers`): a
  // tenant whose managers are in the field with the team — e.g. an Operation
  // Head who runs their own visits — wants them on the live map too. Off by
  // default, so every other tenant keeps the field-reps-only map this page has
  // always shown. The platform master (`super_admin`) is never tracked either way.
  //
  // Keyed off the EFFECTIVE client (JWT's client_id, else the X-Client-Id the
  // dashboard's client picker sends), not `user.client_id` alone. A platform
  // super_admin has no client_id, so `clientHasFlag(null, …)` is always false:
  // viewing an opted-in tenant through the picker silently fell back to the
  // field-reps-only map, which is why KOF showed 10 of its 21 seats to a
  // platform viewer while a tenant login saw them all.
  const trackingClientId = getClientId(req);
  const includeManagers = await clientHasFlag(trackingClientId, 'live_tracking_includes_managers');
  const restrictedRoles = includeManagers ? ['super_admin'] : ['admin', 'super_admin'];
  
  let execQuery = supabaseAdmin
    .from('users')
    .select('id, name, employee_id, role, org_role_id, org_role:org_roles!org_role_id(name, data_scope), battery_percentage, device_model, device_brand, os_version, last_latitude, last_longitude, last_location_updated_at, location_status, location_precise, location_status_updated_at, background_unrestricted, background_unrestricted_updated_at, zone_id, zones!zone_id(name, city, meeting_lat, meeting_lng)')
    .eq('org_id', user.org_id)
    // Deactivated / soft-deleted reps must never appear on the live map — a
    // stale last-known fix would otherwise keep an ex-employee as a dot.
    .eq('is_active', true)
    .is('deleted_at', null)
    .not('role', 'in', `(${restrictedRoles.join(',')})`);

  // Super Admin can see everyone; others are restricted by their own client_id
  if (isUUID(user.client_id) && user.role !== 'super_admin') {
    execQuery = execQuery.or(`client_id.eq.${user.client_id},client_id.is.null`);
  }
  
  if (isUUID(city)) execQuery = execQuery.eq('city', city);
  if (isUUID(city_id)) {
    const { data: cityData } = await supabaseAdmin.from('cities').select('name').eq('id', city_id).single();
    if (cityData?.name) execQuery = execQuery.eq('city', cityData.name);
  }
  
  if (isUUID(zone_id)) execQuery = execQuery.eq('zone_id', zone_id);
  if (isUUID(fe_id) || isUUID(user_id)) execQuery = execQuery.eq('id', fe_id || user_id);
  const { data: execsRaw, error: execErr } = await execQuery;

  if (execErr) return badRequest(res, execErr.message);

  // Live Trailing tracks FIELD reps (and their supervisors), never the
  // manager/admin tier. Preset admin roles ('admin','super_admin') are already
  // excluded above, but hierarchy-RBAC tenants (e.g. ByteBack) put managers on
  // the generic 'sub_admin' preset and separate them from field reps only by
  // their org_role data_scope ('team'/'all' = manager/admin, 'own' = field rep).
  // Drop admin-tier presets whose designation is team/org-wide so a manager
  // never shows as a dot on the field map; field reps ('own', or no designation)
  // and supervisors (preset 'supervisor') are kept.
  // The rule itself now lives in src/lib/fieldForce and is shared with the
  // attendance board, so the map and the board can no longer drift apart —
  // a supervisor who is a dot here is on the board too. Behaviour is
  // unchanged: see isTrackedOnLiveMap.
  let execs = (execsRaw || []).filter((u: any) => isTrackedOnLiveMap(u, includeManagers));

  // Supervisor-hierarchy scoping (opt-in per client): a team manager sees only
  // the field reps in their supervisor subtree. null = no restriction (every
  // other tenant, the master, and data_scope='all').
  const scopeIds = await trailingScopeIds(req as AuthRequest);
  if (scopeIds) {
    const allow = new Set(scopeIds);
    execs = execs.filter((u: any) => allow.has(u.id));
  }

  let attQuery = supabaseAdmin
    .from('attendance')
    .select('user_id, client_id, checkin_at, checkout_at, checkin_lat, checkin_lng, checkin_address, total_hours, status, is_regularised')
    .eq('org_id', user.org_id).eq('date', today);
  
  if (isUUID(user.client_id)) attQuery = attQuery.eq('client_id', user.client_id);
  const { data: att } = await attQuery;

  const attMap = new Map((att || []).map((a) => [a.user_id, a]));
  // Per-client attendance rules (opt-in): adds `late` to rows of configured clients only.
  const liveRules = await rulesForClients((att || []).filter((a: any) => a.checkin_at).map((a: any) => a.client_id ?? user.client_id));

  // Location-integrity: the most recent heartbeat's mock/teleport signals per
  // rep (populated by the GPS-spoof hardening). Pull the last 24h of pings for
  // this exec set ordered newest-first and keep the first (latest) per user, so
  // the live map can flag a spoofed / impossible-jump fix.
  const execIds = (execs || []).map((f: any) => f.id);
  const integrityByUser = new Map<string, any>();
  if (execIds.length) {
    const { data: pings } = await supabaseAdmin
      .from('work_activity')
      .select('user_id, is_mock, is_suspect, suspect_reason, accuracy_m, captured_at')
      .in('user_id', execIds)
      .gte('captured_at', new Date(Date.now() - 86400000).toISOString())
      .order('captured_at', { ascending: false })
      .limit(5000);
    for (const p of (pings || []) as any[]) {
      if (!integrityByUser.has(p.user_id)) integrityByUser.set(p.user_id, p);
    }
  }

  const locations = (execs || []).map((fe: any) => {
    const rec  = attMap.get(fe.id) as any;
    const zone = fe.zones as unknown as { name: string; city: string; meeting_lat: number; meeting_lng: number } | null;
    
    // Position precedence (live heartbeat → check-in point → zone meeting point)
    // and its provenance live in resolveLivePosition so they can be unit-tested.
    const pos = resolveLivePosition(fe, rec, zone);
    const lat = pos.lat;
    const lng = pos.lng;

    return {
      id: fe.id, 
      name: fe.name, 
      employee_id: fe.employee_id,
      role: fe.role,
      // The designation and its data_scope, so the dashboard can tell a field
      // rep from a supervisor in a hierarchy-RBAC tenant. Without these the
      // payload carried only the preset role — `sub_admin` for every KOF seat
      // — so the map had no way to split reps from the supervisors over them
      // and put all of them in one bucket.
      designation: designationOf(fe) ?? null,
      data_scope: dataScopeOf(fe) ?? null,
      battery_percentage: fe.battery_percentage,
      device_model: fe.device_model || null,
      device_brand: fe.device_brand || null,
      os_version: fe.os_version || null,
      zone_name: zone?.name || null,
      city: zone?.city || null,
      status: rec ? (rec.checkout_at ? 'checked_out' : (rec.status === 'on_break' ? 'on_break' : 'active')) : 'absent',
      checkin_at: rec?.checkin_at || null,
      checkout_at: rec?.checkout_at || null,
      lat,
      lng,
      // Where lat/lng came from ('live' | 'checkin' | 'zone' | null) and when it
      // was captured, so the map can label a stale/fallback pin honestly.
      location_source: pos.source,
      location_captured_at: pos.captured_at,
      // NOTE: this is the CHECK-IN address, not the rep's current position.
      address: rec?.checkin_address || null,
      total_hours: enrichWithHours(rec)?.total_hours || null,
      is_regularised: rec?.is_regularised || false,
      ...lateFields(rec, liveRules, user.client_id),
      last_location_updated_at: fe.last_location_updated_at || null,
      // Device location state so the map can tell "off" from "app closed" and
      // render the last fix as a clearly-stale point. Null on tenants/builds
      // that don't report it yet (treated as unknown by the dashboard).
      location_status: fe.location_status ?? null,
      location_precise: fe.location_precise ?? null,
      location_status_updated_at: fe.location_status_updated_at || null,
      // Whether the phone lets the app run unrestricted in the background. False is
      // the commonest reason a checked-in rep with location ON still goes quiet, so
      // the map can name that cause instead of listing possibilities. Null = the
      // build doesn't report it yet (NOT "restricted").
      background_unrestricted: fe.background_unrestricted ?? null,
      background_unrestricted_updated_at: fe.background_unrestricted_updated_at || null,
      // GPS-integrity signals from the latest heartbeat (null when the app
      // build doesn't send them / no ping in 24h).
      is_mock: integrityByUser.get(fe.id)?.is_mock ?? null,
      is_suspect: integrityByUser.get(fe.id)?.is_suspect ?? null,
      suspect_reason: integrityByUser.get(fe.id)?.suspect_reason ?? null,
      location_accuracy_m: integrityByUser.get(fe.id)?.accuracy_m ?? null,
    };
  });

  const active  = locations.filter((l) => l.status === 'active' || l.status === 'on_break').length;
  const out     = locations.filter((l) => l.status === 'checked_out').length;
  const absent  = locations.filter((l) => l.status === 'absent').length;
  const flagged = locations.filter((l) => l.is_mock === true || l.is_suspect === true).length;

  return ok(res, {
    date: today,
    // Whether this set includes the manager/office tier. The dashboard mirrors
    // the same rule when it decides which tiers to draw, so one flag governs
    // both ends instead of the page keeping a second, cruder guess.
    includes_managers: includeManagers,
    summary: { total: locations.length, active, checked_out: out, absent, flagged },
    locations,
  });
});

/* ── GET /api/v1/analytics/attendance-today ──────────────── */
export const getAttendanceToday = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, getMockAttendanceToday(isoDate(new Date())));
  const { city, city_id, zone_id, fe_id, user_id, date: passedDate } = req.query as Record<string, string>;
  const today = passedDate || isoDate(new Date());

  // Who belongs on the board is decided by src/lib/fieldForce, NOT by a
  // `role = 'executive'` filter. KOF has 19 working seats and not one of them
  // carries that preset — every rep is `sub_admin` with a designation — so
  // this query used to return an empty board for the entire tenant while the
  // whole team was checking in. Same trap as getCityPerformance had.
  //
  // With `live_tracking_includes_managers` on, the board matches the live map
  // (supervisors included); with it off it stays the narrow field-rep set, so
  // no existing tenant's board changes.
  // Effective client, as in getLiveLocations above: a platform viewer has no
  // client_id of their own, and the board must not narrow just because the
  // tenant was reached through the client picker.
  const attIncludeManagers = await clientHasFlag(getClientId(req), 'live_tracking_includes_managers');
  let execQuery = supabaseAdmin
    .from('users')
    .select('id, name, employee_id, zone_id, role, org_role:org_roles!org_role_id(name, data_scope), zones!zone_id(name)')
    .eq('org_id', user.org_id).eq('is_active', true)
    // A soft-deleted seat must never appear on the board — with the set now
    // broader than one preset, an ex-employee would otherwise show as absent.
    .is('deleted_at', null);

  if (isUUID(user.client_id)) {
    execQuery = execQuery.eq('client_id', user.client_id);
  } else if (isUUID(req.query.client_id as string)) {
    execQuery = execQuery.eq('client_id', req.query.client_id as string);
  }
  
  if (isUUID(city)) execQuery = execQuery.eq('city', city);
  if (isUUID(city_id)) {
    const { data: cityData } = await supabaseAdmin.from('cities').select('name').eq('id', city_id).single();
    if (cityData?.name) execQuery = execQuery.eq('city', cityData.name);
  }

  if (isUUID(zone_id)) execQuery = execQuery.eq('zone_id', zone_id);
  if (isUUID(fe_id) || isUUID(user_id)) execQuery = execQuery.eq('id', fe_id || user_id);
  const { data: execsRaw, error: execErr } = await execQuery;

  if (execErr) return badRequest(res, execErr.message);

  const execs = (execsRaw || []).filter((u: any) => isOnAttendanceBoard(u, attIncludeManagers));

  let attQuery = supabaseAdmin.from('attendance').select('*').eq('org_id', user.org_id).eq('date', today);
  if (isUUID(user.client_id)) {
    attQuery = attQuery.eq('client_id', user.client_id);
  } else if (isUUID(req.query.client_id as string)) {
    attQuery = attQuery.eq('client_id', req.query.client_id as string);
  }
  const { data: att } = await attQuery;

  const { data: brkData } = await supabaseAdmin
    .from('breaks').select('attendance_id, started_at, ended_at')
    .in('attendance_id', (att || []).map((a) => a.id));

  const attMap = new Map((att || []).map((a) => [a.user_id, a]));
  const brkMap = new Map<string, typeof brkData>();
  (brkData || []).forEach((b) => {
    if (!brkMap.has(b.attendance_id)) brkMap.set(b.attendance_id, []);
    brkMap.get(b.attendance_id)!.push(b);
  });

  // Per-client attendance rules (opt-in): adds `late` to rows of configured clients only.
  const todayRules = await rulesForClients((att || []).filter((a: any) => a.checkin_at).map((a: any) => a.client_id ?? user.client_id));

  const now = new Date().getTime();
  const rows = (execs || []).map((fe) => {
    const rec = attMap.get(fe.id) as any;
    const zone = fe.zones as unknown as { name: string } | null;
    const feBreaks = rec ? (brkMap.get(rec.id) || []) : [];
    let display_status: 'present' | 'absent' | 'regularised' | 'checked_out' | 'on_break' | 'on_leave' = 'absent';

    let total_hours = rec?.total_hours || 0;
    if (rec) {
      if (rec.status === 'on_leave') display_status = 'on_leave';
      else if (rec.is_regularised)   display_status = 'regularised';
      else if (rec.checkout_at)      display_status = 'checked_out';
      else if (rec.status === 'on_break') display_status = 'on_break';
      else                          display_status = 'present';

      enrichWithHours(rec);
      total_hours = rec.total_hours || 0;
    }
    return {
      id: fe.id, name: fe.name, employee_id: fe.employee_id,
      zone_name: zone?.name || null, display_status,
      checkin_at: rec?.checkin_at || null, checkout_at: rec?.checkout_at || null,
      total_hours: +total_hours.toFixed(1), working_minutes: rec?.working_minutes || null,
      break_minutes: rec?.break_minutes || null, break_count: feBreaks.length,
      checkin_lat: rec?.checkin_lat || null, checkin_lng: rec?.checkin_lng || null,
      checkin_address: rec?.checkin_address || null, is_regularised: rec?.is_regularised || false,
      ...lateFields(rec, todayRules, user.client_id),
    };
  });

  const summary = {
    total:       rows.length,
    present:     rows.filter((r) => r.display_status === 'present').length,
    on_break:    rows.filter((r) => r.display_status === 'on_break').length,
    checked_out: rows.filter((r) => r.display_status === 'checked_out').length,
    absent:      rows.filter((r) => r.display_status === 'absent').length,
    regularised: rows.filter((r) => r.display_status === 'regularised').length,
    on_leave:    rows.filter((r) => r.display_status === 'on_leave').length,
  };

  return ok(res, { date: today, summary, executives: rows });
});

/* ── GET /api/v1/analytics/outlet-coverage ───────────────── */
/* Unique outlets visited (based on FE check-ins + form submissions) */
export const getOutletCoverage = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, getMockOutletCoverage());
  const from  = (req.query.from  as string) || isoDate(new Date());
  const to    = (req.query.to    as string) || isoDate(new Date());

  // Only fetch essential fields for grouping to reduce data transfer & memory usage
  let formsQuery = supabaseAdmin
    .from('form_submissions')
    .select('outlet_name, is_converted, user_id, submitted_at, date, users!user_id(city)')
    .eq('org_id', user.org_id)
    .gte('submitted_at', `${from}T00:00:00+05:30`)
    .lte('submitted_at', `${to}T23:59:59+05:30`);
  
  if (isUUID(user.client_id)) {
    formsQuery = formsQuery.eq('client_id', user.client_id);
  } else if (isUUID(req.query.client_id as string)) {
    formsQuery = formsQuery.eq('client_id', req.query.client_id as string);
  }
  const { data: forms, error } = await formsQuery;

  if (error) return badRequest(res, error.message);

  // Count unique outlets & check-ins (unique FEs)
  const outletMap = new Map<string, { checkins_set: Set<string>; tff: number; city: string | null }>();
  (forms || []).forEach((f) => {
    const outlet = f.outlet_name || 'Unknown Outlet';
    const u = f.users as unknown as { city?: string } | null;
    const city = u?.city || null;
    if (!outletMap.has(outlet)) outletMap.set(outlet, { checkins_set: new Set(), tff: 0, city });
    const entry = outletMap.get(outlet)!;
    entry.tff++;
    if (f.user_id) entry.checkins_set.add(f.user_id);
  });

  const outlets = Array.from(outletMap.entries())
    .map(([name, d]) => {
      return { 
        name, 
        checkins: d.checkins_set.size, 
        tff: d.tff, 
        tff_rate: 100 // Default in table view for now
      };
    })
    .sort((a, b) => b.tff - a.tff);

  // Summary counts
  const totalEngage = (forms || []).length;
  const totalFEsVisited = new Set((forms || []).map(f => f.user_id)).size;

  return ok(res, {
    from, to,
    summary: { 
      total_outlets: outletMap.size, 
      total_checkins: totalFEsVisited,
      total_tff: totalEngage, // Set TFF to total submissions (32)
      total_engagements: totalEngage,
      tff_rate: 100
    },
    outlets: outlets.slice(0, 50),
    cities: [], // Placeholder if cities breakdown not needed here
  });
});

/* ── GET /api/v1/analytics/dashboard-init ────────────────── */
export const getDashboardInit = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  if (isDemo(user)) {
    const today = isoDate(new Date());
    return ok(res, { 
      attendance: getMockAttendanceToday(today).summary,
      kpis: getMockSummary(today).kpis,
      weekly: {
        days: getMockTrends(),
        total_tff: 1248,
        total_cc: 1560
      }
    });
  }

  const today = isoDate(toIST(new Date()));
  const sevenDaysAgo = isoDate(new Date(Date.now() - 6 * 86400000));

  // 1. Definition of all queries
  let attInitQuery = supabaseAdmin.from('attendance').select('user_id, status, is_regularised, checkout_at, checkin_at').eq('org_id', user.org_id).eq('date', today);
  // The roster comes back as IDS, not a bare count: "absent" is the roster members with no
  // attendance row, which cannot be worked out from two totals. See the headcount note below.
  let execInitQuery = supabaseAdmin.from('users').select('id').eq('org_id', user.org_id).eq('role', 'executive').eq('is_active', true);
  let kpisInitQuery = supabaseAdmin.from('v_daily_kpis').select('*').eq('org_id', user.org_id).eq('date', today);
  let grievanceInitQuery = supabaseAdmin.from('grievances').select('id', { count: 'exact', head: true }).eq('org_id', user.org_id).eq('status', 'submitted');
  let weekSubsInitQuery = supabaseAdmin.from('form_submissions').select('submitted_at').eq('org_id', user.org_id).gte('submitted_at', `${sevenDaysAgo}T00:00:00+05:30`);

  // 2. Application of client_id filter
  if (isUUID(user.client_id)) {
    attInitQuery = attInitQuery.eq('client_id', user.client_id);
    execInitQuery = execInitQuery.eq('client_id', user.client_id);
    kpisInitQuery = kpisInitQuery.eq('client_id', user.client_id);
    grievanceInitQuery = grievanceInitQuery.eq('client_id', user.client_id);
    weekSubsInitQuery = weekSubsInitQuery.eq('client_id', user.client_id);
  } else if (isUUID(req.query.client_id as string)) {
    const cid = req.query.client_id as string;
    attInitQuery = attInitQuery.eq('client_id', cid);
    execInitQuery = execInitQuery.eq('client_id', cid);
    kpisInitQuery = kpisInitQuery.eq('client_id', cid);
    grievanceInitQuery = grievanceInitQuery.eq('client_id', cid);
    weekSubsInitQuery = weekSubsInitQuery.eq('client_id', cid);
  }

  // 3. Parallel Execution
  const [attRes, execRes, kpiRes, griRes, weekRes] = await Promise.all([
    attInitQuery,
    execInitQuery,
    kpisInitQuery.maybeSingle(),
    grievanceInitQuery,
    weekSubsInitQuery
  ]);

  const att = attRes.data || [];
  const kpisView = kpiRes.data;

  // Who the Attendance card is counting (see lib/attendanceHeadcount): people, not two totals
  // subtracted from each other — which is how "Absent: -13" reached the card.
  const headcountOf = attendanceHeadcount(
    ((execRes.data ?? []) as Array<{ id: string }>).map((u) => u.id),
    att.map((a: any) => a.user_id),
  );
  const totalExecs = headcountOf.headcount;
  const openGrievances = griRes.count || 0;
  const weekSubs = weekRes.data || [];

  // 4. Calculations
  const attSummary = {
    total: totalExecs,
    present: att.filter(a => (a.status === 'checked_in' || a.status === 'present') && !a.checkout_at).length,
    on_break: att.filter(a => a.status === 'on_break').length,
    checked_out: att.filter(a => a.checkout_at).length,
    absent: headcountOf.absent,
    regularised: att.filter(a => a.is_regularised).length,
    on_leave: att.filter(a => a.status === 'on_leave').length,
    // Footer of the dashboard's Attendance card: today's first check-in, and how many came in after 10:00 am IST.
    ...computeAttendanceFacts(att),
  };

  const dayMap: Record<string, number> = {};
  for(let i=0; i<7; i++) {
    const d = isoDate(new Date(Date.now() - i * 86400000));
    dayMap[d] = 0;
  }
  weekSubs.forEach(s => {
    const d = isoDate(toIST(new Date(s.submitted_at)));
    if (dayMap[d] !== undefined) dayMap[d]++;
  });

  const weeklyDays = Object.entries(dayMap).map(([date, tff]) => ({
    date,
    label: new Date(date + 'T00:00:00+05:30').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' }),
    short_label: new Date(date + 'T00:00:00+05:30').toLocaleDateString('en-IN', { weekday: 'short' }),
    tff
  })).sort((a,b) => a.date.localeCompare(b.date));

  return ok(res, {
    attendance: attSummary,
    kpis: {
      total_tff: weekSubs.filter(s => isoDate(toIST(new Date(s.submitted_at))) === today).length,
      // Over the same headcount the card uses, and capped: an empty roster used to divide by 1 and
      // report 1300% for 13 check-ins.
      avg_attendance: kpisView?.avg_attendance ?? attendancePercent(headcountOf.attended, headcountOf.headcount),
      open_grievances: openGrievances
    },
    weekly: { days: weeklyDays, total_tff: weekSubs.length }
  });
});

/* ── GET /api/v1/analytics/mobile-home ───────────────────── */
export const getMobileHome = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, getMockMobileHome());
  const today = dbToday();
  const appToday = todayDate();
  console.log(`[MobileHome] User ${user.id} fetching home. Date=${today} (App Date: ${appToday})`);

  // 1. Today Attendance Status (Self-Healing Lookup)
  let { data: attRecords, error: attError } = await supabaseAdmin
    .from('attendance')
    .select('*, breaks(*)')
    .eq('user_id', user.id)
    .in('status', ['checked_in', 'on_break'])
    .order('created_at', { ascending: false });

  // Fallback to today specifically if no active session
  if (!attRecords || attRecords.length === 0) {
     const { data: todayRecords } = await supabaseAdmin
       .from('attendance')
       .select('*, breaks(*)')
       .eq('user_id', user.id)
       .eq('date', today)
       .order('created_at', { ascending: false });
     attRecords = todayRecords;
  }

  let attRecord = (attRecords && attRecords.length > 0) ? attRecords[0] : null;

  // More than one open row means a shift from an earlier day was never closed (the sweep closes those, but clients
  // that opt out of auto-checkout can have an overnight shift). This used to hard-delete every row but the newest on
  // a plain GET — irreversible loss of attendance/payroll records — so it now only reports the newest and leaves
  // the rest for the sweep / an admin to close.
  if (attRecords && attRecords.length > 1) {
     console.log(`[MobileHome] ${attRecords.length} open attendance rows for user ${user.id}; showing the newest, leaving the rest untouched`);
  }

  if (attRecord) {
    console.log(`[MobileHome] Found record for user ${user.id}: status=${attRecord.status}, date=${attRecord.date}`);
  }
  
  if (attError) console.log(`[MobileHome] Attendance Error: ${attError.message}`);
  console.log(`[MobileHome] Result: Found=${!!attRecord}, Id=${attRecord?.id}, Status=${attRecord?.status}`);
  
  // 2. Phase A — fan out every query that doesn't depend on userEmail.
  // The original code awaited each one serially, which added 600-900ms on
  // slow networks. They are all independent of each other.
  const istToday = today;

  let orgTffQuery = supabaseAdmin.from('form_submissions')
    .select('id', { count: 'exact', head: true })
    .eq('org_id', user.org_id)
    .gte('submitted_at', `${istToday}T00:00:00+05:30`)
    .lte('submitted_at', `${istToday}T23:59:59+05:30`);

  if (isUUID(user.client_id)) orgTffQuery = orgTffQuery.eq('client_id', user.client_id);

  const profilePromise = supabaseAdmin.from('users').select('email').eq('id', user.id).single();
  const actualSubsPromise = supabaseAdmin
    .from('form_submissions')
    .select('id, outlet_name, outlet_id, submitted_at, activity_id, check_in_at, check_out_at')
    .eq('user_id', user.id)
    .gte('submitted_at', `${today}T00:00:00+05:30`)
    .lte('submitted_at', `${today}T23:59:59+05:30`);
  // Same policy as the bell list, so the badge never counts what the list will not show (Tata, or a client with it off).
  const unreadPromise = countUnreadAllowed({ id: user.id, org_id: user.org_id }).then((count) => ({ count }));
  const quotePromise = supabaseAdmin
    .from('motivation_quotes')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  const broadcastPromise = supabaseAdmin
    .from('broadcast_questions')
    .select(`
      id, question, options, correct_option, is_urgent, deadline_at,
      status, target_roles, target_zone_ids, target_cities, created_at,
      broadcast_answers!left(id, selected, is_correct, answered_at)
    `)
    .eq('org_id', user.org_id)
    .eq('status', 'active')
    .contains('target_roles', [user.role])
    .eq('broadcast_answers.user_id', user.id)
    .order('is_urgent', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  const [orgTffRes, profileRes, actualSubsRes, unreadRes, quoteRes, broadcastRes] = await Promise.all([
    orgTffQuery,
    profilePromise,
    actualSubsPromise,
    unreadPromise,
    quotePromise,
    broadcastPromise,
  ]);

  const orgTffCount = orgTffRes.count;
  const profile = profileRes.data;
  const actualSubmissions = actualSubsRes.data;
  const unread = unreadRes.count;
  const quote = quoteRes.data;
  // The home broadcast banner is a "Broadcast" notification: it follows the same policy (Tata / a client with it off: none).
  const bq = (await isNotificationEnabled(user.org_id, 'broadcast')) ? broadcastRes.data : null;

  if (attRecord) {
    enrichWithHours(attRecord);
    (attRecord as any).tff_count = orgTffCount || 0;
    // Mode of transport (clients that ask for it at clock-in): the label for the id. No query unless the row carries a mode.
    await annotateTransportLabels([attRecord as any], { orgId: user.org_id, clientId: user.client_id });
  }

  // 3. Today's Route Plans (depends on userEmail from profile)
  const userEmail = profile?.email || user.email;

  const { start: startRange, end: endRange } = getISTSearchRange(parseAppDate(today));

  // Fetch planned activities (depends on userEmail). The email comes
  // from a DB-stored profile column that admin UIs can edit; without
  // escaping a crafted email like `x,fe_email.eq.someone-else@x.com`
  // smuggles a second predicate into the OR clause. We allow only the
  // RFC-5322-ish character set; anything else falls back to user_id
  // alone, which is JWT-derived and safe.
  const safeEmail = typeof userEmail === 'string' && /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(userEmail)
    ? userEmail
    : null;
  let { data: rawPlans } = await supabaseAdmin
    .from('v_route_plan_daily')
    .select('*')
    .or(`user_id.eq.${user.id}${safeEmail ? `,fe_email.ilike.${safeEmail}` : ''}`)
    .eq('plan_date', today);

  const visitedOutletNames = new Set((actualSubmissions || []).map(s => (s.outlet_name || '').toLowerCase().trim()));
  const visitedOutletIds   = new Set((actualSubmissions || []).map(s => s.outlet_id).filter(Boolean));

  const plans = (rawPlans || []).filter((v, i, a) => a.findIndex(t => t.id === v.id) === i);
  let routePlans = [];

  const storeMap: Record<string, any> = {};
  const nameToIdMap: Record<string, string> = {}; // Helper for name-based merging

  // 1. Process Planned Outlets (UUID primary)
  if (plans && plans.length > 0) {
    const planIds = plans.map(p => p.id);
    const { data: outlets } = await supabaseAdmin
      .from('v_route_outlet_detail')
      .select('*')
      .in('route_plan_id', planIds)
      .order('visit_order', { ascending: true });
    
    (outlets || []).forEach(o => {
      const sid = o.store_id || o.outlet_id;
      const sname = (o.store_name || '').toLowerCase().trim();
      
      const isActuallyVisitedByID = sid && visitedOutletIds.has(sid);
      const isActuallyVisitedByName = sname && visitedOutletNames.has(sname);
      const isActuallyVisited = isActuallyVisitedByID || isActuallyVisitedByName;

      if (!storeMap[sid]) {
        storeMap[sid] = { ...o, activities: [], status: isActuallyVisited ? 'visited' : (o.status || 'pending') };
        if (sname) nameToIdMap[sname] = sid; // Link name to UUID for merging
      }
      
      if (o.activity_id) {
        storeMap[sid].activities.push({
          id: o.activity_id,
          name: o.activity_name || "Assigned Task",
          plan_id: o.route_plan_id, // Important for App logic
          status: isActuallyVisited ? 'completed' : (o.status || 'pending')
        });
      }
    });
  }

  // 2. Inject Ad-hoc VISITS with cross-referencing & TIMING
  (actualSubmissions || []).forEach(s => {
    const sid = s.outlet_id;
    const sname = (s.outlet_name || '').toLowerCase().trim();
    
    // Find the master key (UUID preferred)
    const existingKey = (sid && storeMap[sid]) ? sid : (sname ? nameToIdMap[sname] : null);

    if (existingKey) {
      const target = storeMap[existingKey];
      target.status = 'visited';
      
      // Pivot Timing: Use earliest check-in and latest check-out
      if (s.check_in_at && (!target.check_in_at || new Date(s.check_in_at) < new Date(target.check_in_at))) {
        target.check_in_at = s.check_in_at;
      }
      if (s.check_out_at && (!target.check_out_at || new Date(s.check_out_at) > new Date(target.check_out_at))) {
        target.check_out_at = s.check_out_at;
      }

      if (target.activities.length === 0) {
        target.activities.push({ 
          id: s.activity_id || 'adhoc', 
          name: 'Form Submission', 
          status: 'completed' 
        });
      } else {
        target.activities.forEach((a: any) => a.status = 'completed');
      }
    } else if (sid || sname) {
      const key = sid || sname;
      storeMap[key] = {
        store_id: sid,
        store_name: s.outlet_name,
        status: 'visited',
        check_in_at: s.check_in_at,
        check_out_at: s.check_out_at,
        activities: [{ id: s.activity_id || 'adhoc', name: 'Form Submission', status: 'completed' }]
      };
      if (sname && !sid) nameToIdMap[sname] = sname;
    }
  });

  routePlans = [{
    id: "consolidated_daily_plan",
    plan_date: today,
    outlets: Object.values(storeMap)
  }];

  // Notifications, Quote, Broadcast were fetched above in Phase A's Promise.all.
  const b = bq as any;
  const alreadyAnswered = Array.isArray(b?.broadcast_answers) && b.broadcast_answers.length > 0;

  // `late` for a configured client's check-in (the key is omitted for everyone else).
  const homeLate = attRecord?.checkin_at
    ? lateFields(attRecord, await rulesForClients([(attRecord as any).client_id ?? user.client_id]), user.client_id)
    : {};

  // 7. Explicit mapping for Android stability
  const todayMapped = attRecord ? {
    id: attRecord.id,
    date: formatAppDate(attRecord.date),
    status: attRecord.status,
    checkin_at: attRecord.checkin_at,
    checkout_at: attRecord.checkout_at,
    total_hours: attRecord.total_hours,
    working_minutes: attRecord.working_minutes,
    checkin_lat: attRecord.checkin_lat,
    checkin_lng: attRecord.checkin_lng,
    checkin_selfie_url: attRecord.checkin_selfie_url,
    checkout_selfie_url: attRecord.checkout_selfie_url,
    breaks: attRecord.breaks || [],
    ...homeLate,
    // Without these the apps' Home refresh replaced the record they hold (which had the mode) with one that
    // did not, so "Travel mode not set" came back after every refresh even though the mode was saved.
    // Only present when a mode was recorded, so clients that never use it get the same payload as before.
    ...((attRecord as any).transport_mode
      ? { transport_mode: (attRecord as any).transport_mode, transport_label: (attRecord as any).transport_label ?? null }
      : {}),
  } : null;

  return ok(res, {
    today: todayMapped,
    summary: { tff_count: orgTffCount || 0 },
    routePlan: routePlans,
    unreadCount: unread || 0,
    quote: quote || null,
    broadcast: b ? { 
      id: b.id, 
      question: b.question, 
      is_urgent: b.is_urgent,
      already_answered: alreadyAnswered,
      options: b.options,
      deadline_at: b.deadline_at
    } : null,
    timestamp: new Date().toISOString()
  });
});

/* ── GET /api/v1/analytics/city-performance ─────────────── */
/* Zone+city-wise KPIs for date range */
export const getCityPerformance = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, { cities: getMockCityPerformance() });
  const from = (req.query.from as string) || isoDate(toIST(new Date()));
  const to   = (req.query.to   as string) || isoDate(toIST(new Date()));

  // Fetch zones with city info
  let zonesPerfQuery = supabaseAdmin.from('zones').select('id, name, city, meeting_lat, meeting_lng').eq('org_id', user.org_id);
  if (isUUID(user.client_id)) zonesPerfQuery = zonesPerfQuery.eq('client_id', user.client_id);
  const { data: zones } = await zonesPerfQuery;

  // Every active user of this tenant, not only role='executive'. A tenant whose
  // reps carry another legacy role (KOF's are 'sub_admin') matched nothing here,
  // so no submission could be attributed and the whole table read "Unknown" --
  // the same trap getUserPerformance below already works around.
  let usersPerfQuery = supabaseAdmin.from('users').select('id, name, city, zone_id').eq('org_id', user.org_id).eq('is_active', true);
  if (isUUID(user.client_id)) usersPerfQuery = usersPerfQuery.eq('client_id', user.client_id);
  const { data: tenantUsers } = await usersPerfQuery;

  // Fetch attendance in range
  let attPerfQuery = supabaseAdmin.from('attendance').select('user_id, zone_id, date, total_hours, checkin_at').eq('org_id', user.org_id).gte('date', from).lte('date', to);
  if (isUUID(user.client_id)) attPerfQuery = attPerfQuery.eq('client_id', user.client_id);
  const { data: att } = await attPerfQuery;

  // Fetch form submissions in range
  let formsPerfQuery = supabaseAdmin.from('form_submissions').select('user_id, is_converted, outlet_name, submitted_at').eq('org_id', user.org_id).gte('submitted_at', `${from}T00:00:00+05:30`).lte('submitted_at', `${to}T23:59:59+05:30`);
  if (isUUID(user.client_id)) formsPerfQuery = formsPerfQuery.eq('client_id', user.client_id);
  const { data: forms } = await formsPerfQuery;

  const zoneToCity = new Map<string, { city: string; lat: number | null; lng: number | null }>((zones || []).map((z: any) => [z.id, { city: z.city, lat: z.meeting_lat, lng: z.meeting_lng }]));

  // A tenant that does not use zones at all (KOF has none) keeps the rep's city
  // on the user row, and their full patch in user_city_assignments. Resolve ONE
  // city per user so a check-in is never counted in two cities: the zone's city
  // first (unchanged for zone-based tenants), then users.city, then a city
  // assignment only when the rep has exactly one.
  const userById = new Map((tenantUsers || []).map((u: any) => [u.id, u]));
  const tenantUserIds = (tenantUsers || []).map((u: any) => u.id);
  let assignedCities = new Map<string, string[]>();
  if (tenantUserIds.length) {
    const { data: ucas } = await supabaseAdmin
      .from('user_city_assignments').select('user_id, city_id').in('user_id', tenantUserIds);
    const cityIds = Array.from(new Set((ucas || []).map((r: any) => r.city_id).filter(Boolean)));
    const { data: cityRows } = cityIds.length
      ? await supabaseAdmin.from('cities').select('id, name').in('id', cityIds)
      : { data: [] as any[] };
    assignedCities = groupAssignedCities(
      (ucas || []) as any[],
      new Map((cityRows || []).map((c: any) => [c.id, c.name])),
    );
  }

  const cityOfUser = buildCityResolver({
    users: (tenantUsers || []) as any[],
    zoneCity: new Map(Array.from(zoneToCity.entries()).map(([id, z]) => [id, z.city])),
    assignedCities,
  });

  // Aggregate by city
  const cityAgg = new Map<string, {
    zones: Set<string>; fes: Set<string>; checkins: number;
    total_hours: number; engagements: number; tff: number; outlets: Set<string>;
    lat: number | null; lng: number | null;
  }>();


  // Aggregate attendance
  (att || []).forEach((a) => {
    const zInfo = zoneToCity.get(a.zone_id || '');
    const city = zInfo?.city || cityOfUser(a.user_id) || 'Unknown';
    if (!cityAgg.has(city)) cityAgg.set(city, { zones: new Set(), fes: new Set(), checkins: 0, total_hours: 0, engagements: 0, tff: 0, outlets: new Set(), lat: zInfo?.lat || null, lng: zInfo?.lng || null });
    const c = cityAgg.get(city)!;
    c.fes.add(a.user_id); c.checkins++;
    c.total_hours += a.total_hours || 0;
    if (a.zone_id) c.zones.add(a.zone_id);
  });

  // Aggregate forms
  (forms || []).forEach((f: any) => {
    const zoneId = (userById.get(f.user_id || '') as any)?.zone_id || '';
    const zInfo  = zoneToCity.get(zoneId);
    const city   = zInfo?.city || cityOfUser(f.user_id) || 'Unknown';
    if (!cityAgg.has(city)) cityAgg.set(city, { zones: new Set(), fes: new Set(), checkins: 0, total_hours: 0, engagements: 0, tff: 0, outlets: new Set(), lat: zInfo?.lat || null, lng: zInfo?.lng || null });
    const c = cityAgg.get(city)!;
    c.engagements++; if (f.is_converted) c.tff++;
    if (f.outlet_name) c.outlets.add(f.outlet_name);
  });

  const result = Array.from(cityAgg.entries()).map(([city, d]) => ({
    city, zones: d.zones.size, active_fes: d.fes.size, checkins: d.checkins,
    engagements: d.engagements, tff: d.engagements, // User: TFF = Total Form Filled
    tff_rate: 100, // or other calculation if needed
    unique_outlets: d.outlets.size,
    avg_hours: d.fes.size > 0 ? +(d.total_hours / d.fes.size).toFixed(1) : 0,
    lat: d.lat, lng: d.lng,
  })).sort((a, b) => b.engagements - a.engagements);

  return ok(res, { from, to, cities: result });
});

/* ── GET /api/v1/analytics/user-performance ─────────────── */
/* Per field-executive KPIs for a date range: check-ins, form submissions and
 * active days. Powers the ByteBack dashboard's User-wise performance table
 * (route-less, outlet-less tenants where city/outlet breakdowns are meaningless).
 * Scoped to the caller's org + client. Field execs are matched by the newer
 * org-role designation (data_scope='own') OR the legacy role, so tenants whose
 * reps are role='sub_admin' (ByteBack) are included, not just role='executive'. */
export const getUserPerformance = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, { from: '', to: '', users: [] });
  const from = (req.query.from as string) || isoDate(toIST(new Date()));
  const to   = (req.query.to   as string) || isoDate(toIST(new Date()));

  let usersQ = supabaseAdmin.from('users')
    .select('id, name, employee_id, role, is_active, org_role:org_roles!org_role_id(data_scope)')
    .eq('org_id', user.org_id).eq('is_active', true);
  if (isUUID(user.client_id)) usersQ = usersQ.eq('client_id', user.client_id);
  const { data: allUsers } = await usersQ;
  let fes = (allUsers || []).filter((u: any) =>
    u.role === 'executive' || u.role === 'field_executive' || u.org_role?.data_scope === 'own'
  );
  // Supervisor-hierarchy scoping (opt-in per client): a team manager sees only
  // the field reps in their supervisor subtree. null = no restriction.
  const scopeIds = await fieldForceScopeIds(req);
  if (scopeIds) {
    const allow = new Set(scopeIds);
    fes = fes.filter((u: any) => allow.has(u.id));
  }
  const feIds = new Set(fes.map((u: any) => u.id));

  let attQ = supabaseAdmin.from('attendance').select('user_id, date, total_hours')
    .eq('org_id', user.org_id).gte('date', from).lte('date', to);
  if (isUUID(user.client_id)) attQ = attQ.eq('client_id', user.client_id);
  const { data: att } = await attQ;

  let subQ = supabaseAdmin.from('form_submissions').select('user_id, submitted_at')
    .eq('org_id', user.org_id).gte('submitted_at', `${from}T00:00:00+05:30`).lte('submitted_at', `${to}T23:59:59+05:30`);
  if (isUUID(user.client_id)) subQ = subQ.eq('client_id', user.client_id);
  const { data: subs } = await subQ;

  type Agg = { checkins: number; activeDays: Set<string>; hours: number; submissions: number };
  const byUser = new Map<string, Agg>();
  const ensure = (id: string) => {
    if (!byUser.has(id)) byUser.set(id, { checkins: 0, activeDays: new Set(), hours: 0, submissions: 0 });
    return byUser.get(id)!;
  };
  (att || []).forEach((a: any) => {
    if (a.user_id && feIds.has(a.user_id)) { const g = ensure(a.user_id); g.checkins++; if (a.date) g.activeDays.add(a.date); g.hours += a.total_hours || 0; }
  });
  (subs || []).forEach((s: any) => {
    if (s.user_id && feIds.has(s.user_id)) { ensure(s.user_id).submissions++; }
  });

  const users = fes.map((u: any) => {
    const g = byUser.get(u.id);
    return {
      user_id: u.id, name: u.name, employee_id: u.employee_id || null,
      checkins: g?.checkins || 0, submissions: g?.submissions || 0,
      active_days: g?.activeDays.size || 0, total_hours: +((g?.hours) || 0).toFixed(1),
    };
  }).sort((a: any, b: any) => (b.submissions - a.submissions) || (b.checkins - a.checkins));

  return ok(res, { from, to, users });
});

export const getMobileBroadcasts = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, getMockBroadcasts());
  // Mobile app fallback to main broadcast list
  return ok(res, []);
});

export const getMobileLearning = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, getMockLearningMaterials());
  return ok(res, []);
});
