import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { supabaseAdmin } from '../lib/supabase';
import { isLiveTrackingDisabled, requiresOpenShift, shouldLogOffShift } from '../lib/liveTracking';
import { isDuplicateHeartbeat, isNullIsland } from '../lib/heartbeatGuard';
import { resolvePingCapturedAt } from '../lib/pingCapturedAt';
import { clearEmailProjectCache } from '../lib/projects';
import { asyncHandler, sendSuccess, sendPaginated, getPagination, AppError, todayDate, isoDate, parseAppDate, ok, isUUID, scopeOwnOrg } from '../utils';
import { AuthRequest } from '../types';
import { logger } from '../lib/logger';
import { routedData } from '../lib/notificationRoute';
import { DEMO_ORG_ID, isDemo, getMockZones, getMockClients, getMockSecurityAlerts, getMockUsers, getMockGrievances } from '../utils/demoData';
import * as hierarchy from '../services/crm/hierarchy.service';
import { fieldForceScopeIds } from '../services/supervisor-scope.service';
import { normalizeMobile, newUserContactProblem } from '../lib/userContact';
import { userAccessRows, modulePermissionsForNewUser } from '../lib/userAccessRows';
import { clientGrantedModuleIds } from '../lib/entitlements';
import { assertMayManageUser, assertMayAssignRole, assertUserReachable } from '../lib/userGuard';
import { allowedFlags, isProjectDisabled } from '../services/notificationPolicy';
import { isPlatformOperator, usesStrictTenantScope } from '../lib/tenantScope';
import { invalidateAuthCache } from '../middleware/auth';
import { queueSeatCharge } from '../services/clientBilling.service';

// VISIT LOGS
export const getVisitLogs = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!
  // Normalise to YYYY-MM-DD: visit_logs.date is a real DATE column, so the
  // legacy DD--MM--YYYY that todayDate() returns (and that the mobile app may
  // send as ?date=) must be converted or Postgres rejects it ("date/time field
  // value out of range").
  const date = parseAppDate((req.query.date as string) || todayDate())
  let query = supabaseAdmin
    .from('visit_logs')
    .select('*, visitor:visitor_id(id, name, role), executive:executive_id(id, name, zone_id, zones!zone_id(name))')
    .eq('date', date);

  const targetCid = isUUID(req.query.client_id as string) ? (req.query.client_id as string) : user.client_id;
  query = scopeOwnOrg(query, user.org_id, targetCid);
  if (user.role === 'executive') query = query.eq('executive_id', user.id);
  if (user.role === 'supervisor') query = query.eq('visitor_id', user.id);
  const { data, error } = await query
  if (error) throw new AppError(500, error.message, 'DB_ERROR')
  sendSuccess(res, data)
})

export const createVisitLog = asyncHandler<AuthRequest>(async (req, res) => {
  const { executive_id, rating, remarks, photo_url, latitude, longitude } = req.body
  const user = req.user!
  const { data, error } = await supabaseAdmin.from('visit_logs')
    .insert({ 
      org_id: user.org_id, 
      client_id: user.client_id,
      executive_id: executive_id || user.id, 
      visitor_id: user.id, 
      zone_id: user.zone_id,
      date: parseAppDate(todayDate()),
      visited_at: new Date().toISOString(),
      rating, 
      remarks: remarks || null, 
      photo_url: photo_url || null, 
      latitude: latitude || null, 
      longitude: longitude || null 
    })
    .select().single()
  if (error) throw new AppError(500, error.message, 'DB_ERROR')
  sendSuccess(res, data, 'Visit logged', 201)
})

// GRIEVANCES
export const submitGrievance = asyncHandler<AuthRequest>(async (req, res) => {
  const { category, against_role, incident_date, description, is_anonymous } = req.body
  const user = req.user!
  const { data, error } = await supabaseAdmin.from('grievances')
    .insert({ 
      org_id: user.org_id, 
      client_id: user.client_id,
      submitted_by: user.id, 
      category, 
      against_role: against_role || null, 
      incident_date: incident_date || null, 
      description, 
      is_anonymous: is_anonymous || false, 
      status: 'submitted' 
    })
    .select('id, reference_no, status, created_at').single()
  if (error) throw new AppError(500, error.message, 'DB_ERROR')
  sendSuccess(res, data, 'Grievance submitted. HR will review within 48 hours.', 201)
})

export const getMyGrievances = asyncHandler<AuthRequest>(async (req, res) => {
  const { data, error } = await supabaseAdmin.from('grievances')
    .select('id, reference_no, category, status, created_at, resolution')
    .eq('submitted_by', req.user!.id).eq('is_anonymous', false)
    .order('created_at', { ascending: false })
  if (error) throw new AppError(500, error.message, 'DB_ERROR')
  sendSuccess(res, data)
})

export const getAllGrievances = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!
  if (isDemo(user)) return ok(res, getMockGrievances());
  const { status } = req.query
  const { page, limit, offset } = getPagination(
    parseInt(req.query.page as string) || 1,
    parseInt(req.query.limit as string) || 20
  )
  let query = supabaseAdmin.from('grievances')
    .select('*, submitted_by_user:submitted_by(id, name, zone_id)', { count: 'exact' });

  const targetCid = isUUID(req.query.client_id as string) ? (req.query.client_id as string) : user.client_id;
  query = scopeOwnOrg(query, user.org_id, targetCid);
  if (status) query = query.eq('status', status as string);
  const { data, error, count } = await query
  if (error) throw new AppError(500, error.message, 'DB_ERROR')
  sendPaginated(res, data || [], count || 0, page, limit)
})

export const updateGrievance = asyncHandler<AuthRequest>(async (req, res) => {
  const { status, resolution } = req.body
  let query = supabaseAdmin.from('grievances')
    .update({ status, resolution: resolution || null, reviewed_by: req.user!.id, reviewed_at: new Date().toISOString() })
    .eq('id', req.params.id);

  const targetCid = req.user!.client_id;
  query = scopeOwnOrg(query, req.user!.org_id, targetCid);
  const { data, error } = await query.select().single()
  if (error) throw new AppError(500, error.message, 'DB_ERROR')
  sendSuccess(res, data, 'Grievance updated')
})

// LEARNING CENTER
export const getMaterials = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!
  const { data, error } = await supabaseAdmin.from('learning_materials')
    .select('*, learning_progress(is_completed, progress_pct, completed_at, last_accessed)')
    .eq('org_id', user.org_id).eq('is_active', true).contains('target_roles', [user.role])
    .order('published_at', { ascending: false })
  if (error) throw new AppError(500, error.message, 'DB_ERROR')
  const enriched = (data || []).map((m: any) => ({ ...m, my_progress: m.learning_progress?.[0] || null, learning_progress: undefined }))
  sendSuccess(res, enriched)
})

export const updateProgress = asyncHandler<AuthRequest>(async (req, res) => {
  const { progress_pct, is_completed } = req.body
  const user = req.user!
  const { data, error } = await supabaseAdmin.from('learning_progress')
    .upsert({ material_id: req.params.id, user_id: user.id, org_id: user.org_id, progress_pct: progress_pct || 0, is_completed: is_completed || false, completed_at: is_completed ? new Date().toISOString() : null, last_accessed: new Date().toISOString() }, { onConflict: 'material_id,user_id' })
    .select().single()
  if (error) throw new AppError(500, error.message, 'DB_ERROR')
  sendSuccess(res, data, 'Progress updated')
})

export const createMaterial = asyncHandler<AuthRequest>(async (req, res) => {
  const { title, description, category, type, file_url, thumbnail_url, duration_min, page_count, target_roles, is_mandatory } = req.body
  const user = req.user!
  const { data, error } = await supabaseAdmin.from('learning_materials')
    .insert({ org_id: user.org_id, title, description: description || null, category: category || null, type, file_url, thumbnail_url: thumbnail_url || null, duration_min: duration_min || null, page_count: page_count || null, target_roles: target_roles || ['executive'], is_mandatory: is_mandatory || false, created_by: user.id, published_at: new Date().toISOString() })
    .select().single()
  if (error) throw new AppError(500, error.message, 'DB_ERROR')
  sendSuccess(res, data, 'Material created', 201)
})

// NOTIFICATIONS
export const getNotifications = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!
  const { page, limit, offset } = getPagination(
    parseInt(req.query.page as string) || 1,
    parseInt(req.query.limit as string) || 20
  )
  const { data, error, count } = await supabaseAdmin.from('notifications')
    .select('*', { count: 'exact' }).eq('user_id', user.id)
    .order('created_at', { ascending: false }).range(offset, offset + limit - 1)
  if (error) throw new AppError(500, error.message, 'DB_ERROR')
  // Every row carries `data.kind` so a tap in the in-app list routes exactly like
  // a tap on the push (see lib/notificationRoute.ts).
  let rows = (data || []).map((n: any) => ({ ...n, data: routedData(n) }))
  // The in-app list follows the same notification policy as the push (services/notificationPolicy.ts): a project or
  // client with a kind switched off does not see it in the bell either.
  const allowed = await allowedFlags(rows.map((n: any) => ({ orgId: user.org_id, kind: n.data.kind })))
  rows = rows.filter((_: unknown, i: number) => allowed[i])
  // A client without the Notifications module (a complete entitlement list that lacks it) has no in-app notifications.
  if (user.entitlements_strict === true && !(user.enabled_modules ?? []).includes('notifications') && (user.role || '').toLowerCase() !== 'super_admin') rows = []
  sendPaginated(res, rows, isProjectDisabled() || rows.length === 0 && (data || []).length > 0 ? 0 : (count || 0), page, limit)
})

export const markRead = asyncHandler<AuthRequest>(async (req, res) => {
  const { ids } = req.body
  let query = supabaseAdmin.from('notifications')
    .update({ is_read: true, read_at: new Date().toISOString() }).eq('user_id', req.user!.id)
  if (ids && ids !== 'all') query = query.in('id', ids)
  const { error } = await query
  if (error) throw new AppError(500, error.message, 'DB_ERROR')
  sendSuccess(res, null, 'Marked as read')
})

// USERS
export const getUsers = asyncHandler(async (req: AuthRequest, res: Response, next: NextFunction) => {
  const user = req.user!
  if (isDemo(user)) {
    const mock = getMockUsers();
    const { page, limit, offset } = getPagination(
      parseInt(req.query.page as string) || 1,
      parseInt(req.query.limit as string) || 100
    );
    const search = (req.query.search as string || '').toLowerCase();
    let filtered = mock;
    if (search) {
      filtered = mock.filter(u => 
        u.name.toLowerCase().includes(search) || 
        u.employee_id.toLowerCase().includes(search)
      );
    }
    const data = filtered.slice(offset, offset + limit);
    return sendSuccess(res, data, 'Success', 200);
  }
  
  // Lead/deal assignment picker: the client admin (role `client`) and the field executives need the people
  // list for owner / assignee / deal-people dropdowns, but are not allowed the full directory. They get a
  // minimal projection of their OWN client's active users — no phones, permissions or attendance. Every other
  // caller is untouched. This used to be gated on isB2bClient(), which only covers Spark (and whichever extra
  // ids B2B_LEAD_CLIENT_IDS adds) — but every client's CRM dashboard calls this same ?scope=assignable picker
  // for its "assign to" dropdown, not just the connected-B2B tenants, so any other client's non-directory
  // caller (e.g. a client-role admin like Mr. Water's) got a 403 and an "assign to" list that silently showed
  // no users. The gate is now just "caller is pinned to a client + org", matching how every other client-id
  // filter in this file already scopes a non-directory caller to their own tenant.
  const callerRole = String(user.role ?? '').toLowerCase();
  const directoryRoles = ['admin', 'super_admin', 'supervisor', 'hr'];
  if (String(req.query.scope) === 'assignable' && !directoryRoles.includes(callerRole)) {
    if (!isUUID(user.client_id) || !user.org_id) throw new AppError(403, 'Requires one of: admin, super_admin, supervisor, hr', 'FORBIDDEN');
    const { data: people, error: peopleErr } = await supabaseAdmin.from('users')
      .select('id, name, email, role')
      .eq('org_id', user.org_id).eq('client_id', user.client_id as string)
      .eq('is_active', true).is('deleted_at', null)
      .order('name').limit(500);
    if (peopleErr) throw new AppError(500, peopleErr.message, 'DB_ERROR');
    return sendSuccess(res, people ?? [], 'Success', 200);
  }

  const { role: filterRole, zone_id, is_active, client_id } = req.query;
  // Dashboard's api.ts auto-attaches the active client picker as the
  // X-Client-Id header on every request. Honour it as a fallback so the
  // CRM Settings → Team Members page (and any other consumer that doesn't
  // pass ?client_id=…) gets scoped to the picked tenant for platform
  // admins. Header is advisory: client-pinned users are still constrained
  // to their own JWT client_id below.
  const headerClientId = (req.headers['x-client-id'] as string | undefined) || undefined;
  const { page, limit, offset } = getPagination(
    parseInt(req.query.page as string) || 1,
    parseInt(req.query.limit as string) || 100
  );

  // Join the hierarchy role's name so the Team Members / Admins lists can
  // show a real designation (Business Manager, Consumer Champion, etc.)
  // instead of leaking internal preset roles. Stamped on each row as
  // `org_role_name` below.
  // `data_scope` is joined alongside the designation name so consumers (e.g. the
  // dashboard Users directory) can tell a FIELD rep (data_scope 'own') from a
  // manager/admin ('team'/'all') even in hierarchy-RBAC tenants where everyone
  // shares the generic 'sub_admin' preset role.
  let query = supabaseAdmin.from('users').select('*, org_role:org_roles!org_role_id(name, data_scope)', { count: 'exact' })
    // Hide soft-deleted users (deleteUser sets deleted_at) from the directory.
    .is('deleted_at', null);

  const isPrivileged = ['super_admin', 'admin', 'hr', 'city_manager', 'sub_admin', 'main_admin', 'client'].includes(user.role?.toLowerCase());

  // Scope EVERY user list to the caller's current org — including super_admins.
  // A super_admin who needs another org's team switches into that org
  // (X-Org-Id / Login-as), which repoints user.org_id here, so they still see
  // it on demand. Previously super_admins bypassed this filter and therefore
  // saw every org's users in the whole project — a cross-tenant leak (e.g. a
  // per-client super_admin like BMW's seeing Kinematic + Demo users).
  if (user.org_id) {
    query = query.eq('org_id', user.org_id);
  }

  if (isUUID(user.client_id)) {
    // Client-pinned users (including privileged admins of a client) only
    // see their own client's users. Platform-level admins (client_id=null)
    // were previously leaking in via an OR clause — they showed up as
    // assignable in every client's CRM, which doesn't match how CRM
    // ownership actually works.
    query = query.eq('client_id', user.client_id);
  } else if (isUUID(client_id as string)) {
    // Explicit ?client_id= query param wins over the header.
    query = query.eq('client_id', client_id as string);
  } else if (isUUID(headerClientId)) {
    // Global client picker — sent as X-Client-Id by dashboard api.ts.
    // Without this fallback, a super_admin browsing "Tata Tiscon" would
    // see every user in the org because no client filter was applied.
    query = query.eq('client_id', headerClientId);
  }
  // else: platform admin with no picker selection → see all users.

  if (zone_id) query = query.eq('zone_id', zone_id as string);
  if (is_active !== undefined) query = query.eq('is_active', is_active === 'true');
  if (user.role === 'supervisor') query = query.eq('supervisor_id', user.id);

  if (user.role === 'city_manager' && user.assigned_cities?.length) {
    query = query.in('city', user.assigned_cities);
  }

  // Hierarchy-scoped visibility, for the OWNER / ASSIGNEE PICKERS ONLY: a
  // caller should not be offered their own managers to assign work to. Walks
  // the org_roles tree from the user's org_role_id up via parent_id, collects
  // every ancestor role id, then excludes users whose org_role_id sits in that
  // set. Platform-tier users (super_admin / admin) bypass — they need to see
  // everyone for support / oversight.
  //
  // It must NOT apply to the FULL-DIRECTORY callers — the Users directory, CRM
  // Settings → Team Members, HR, and the CRM reports, which all omit ?scope=.
  // Those are management screens behind their own module permission, and a
  // directory that silently drops the people above you in the tree is a
  // directory with holes in it: on KOF (every seat on the generic `sub_admin` /
  // `client` preset, separated only by org-role data_scope) the Users page hid
  // the Managing Director, the AGM - HRD & Marketing and the Deputy Manager -
  // EDP from everyone below them — e.g. the Executive - EDP seat saw 18 of 21
  // colleagues and had no way to tell that three were missing.
  //
  // The pickers keep it, and keep it on its own: ?scope=assignable from a
  // non-directory role returns early above with its own minimal list, and both
  // picker scopes additionally narrow to the caller's subtree (maybeSubtreeOwnerIds
  // / fieldForceScopeIds) for tenants opted into hierarchy RBAC.
  const isPickerCall = ['assignable', 'field_filter'].includes(String(req.query.scope));
  if (isPickerCall && user.role !== 'super_admin' && user.role !== 'admin' && (user as any).org_role_id) {
    const myRoleId = (user as any).org_role_id as string;
    // One fetch of the org's roles; walk in memory. Depth is typically <10
    // so this is faster + simpler than chained DB lookups.
    const { data: roleRows } = await supabaseAdmin
      .from('org_roles')
      .select('id, parent_id')
      .eq('org_id', user.org_id);
    const parentMap = new Map<string, string | null>();
    for (const r of (roleRows || []) as Array<{ id: string; parent_id: string | null }>) {
      parentMap.set(r.id, r.parent_id);
    }
    const ancestors = new Set<string>();
    let cursor: string | null = parentMap.get(myRoleId) ?? null;
    // Cap iterations defensively against malformed cycles.
    for (let i = 0; i < 20 && cursor && !ancestors.has(cursor); i++) {
      ancestors.add(cursor);
      cursor = parentMap.get(cursor) ?? null;
    }
    if (ancestors.size > 0) {
      const ids = Array.from(ancestors).join(',');
      query = query.not('org_role_id', 'in', `(${ids})`);
    }
  }

  // Owner/assignee-dropdown scoping for hierarchy-RBAC tenants. When a CRM
  // owner or assignee picker requests ?scope=assignable, restrict the returned
  // users to exactly the set the caller may own/assign to — their org-role
  // subtree (self + descendants) when data_scope='team', themselves when
  // 'own', and everyone (no restriction) when 'all'. This makes the owner
  // filter match the leads the caller can actually see, so e.g. a Consumer
  // Champion Manager stops seeing peers/managers (Distributor, CRM Admin, …)
  // who aren't in their team.
  //
  // Purely additive and safe by default: maybeSubtreeOwnerIds returns null
  // for every client WITHOUT hierarchy RBAC (the flag off — Kinematic and any
  // non-opted-in tenant), so they are unaffected; and the Team Members
  // directory omits the param, so its full-directory view is unchanged.
  if (String(req.query.scope) === 'assignable') {
    const visibleOwnerIds = await hierarchy.maybeSubtreeOwnerIds(req);
    if (visibleOwnerIds) {
      // Belt-and-suspenders: always keep the caller so a manager can self-assign.
      const ids = visibleOwnerIds.includes(user.id) ? visibleOwnerIds : [user.id, ...visibleOwnerIds];
      query = query.in('id', ids);
    }
  }

  // Filter-dropdown callers (Work Activities / Attendance executive pickers, etc.)
  // pass ?scope=field_filter. Two effects, both scoped to these callers so the
  // admin directories / HR pages / reports — which OMIT the param — keep their
  // full, inactive-inclusive views:
  //   1. Exclude deactivated users — a filter must never offer a deactivated rep
  //      (their historical data still surfaces in reports via the data endpoints).
  //   2. Restrict a supervisor-scoped manager to their own team via
  //      fieldForceScopeIds (self + supervisor subtree). Returns null for admins,
  //      staff domains, data_scope='all', and every non-opted-in tenant, so those
  //      callers get no id restriction (see everyone).
  if (String(req.query.scope) === 'field_filter') {
    query = query.eq('is_active', true);
    const ffIds = await fieldForceScopeIds(req);
    if (ffIds) {
      const ids = ffIds.includes(user.id) ? ffIds : [user.id, ...ffIds];
      query = query.in('id', ids);
    }
  }

  query = query.order('name').range(offset, offset + limit - 1);

  const { data, error, count } = await query;
  if (error) throw new AppError(500, error.message, 'DB_ERROR');

  const userIds = (data || []).map((u: any) => u.id);
  // UTC year-month for kini_usage rows. Mirrors kiniQuota.service.ts so
  // the sum here matches the gate's view.
  const monthNow = (() => {
    const d = new Date();
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  })();
  const [attRes, permRes, cityRes, kiniRes] = await Promise.all([
    userIds.length > 0
      ? supabaseAdmin.from('attendance').select('user_id, total_hours, status, checkin_at').eq('date', parseAppDate(todayDate())).in('user_id', userIds)
      : { data: [] },
    userIds.length > 0
      ? supabaseAdmin.from('user_module_permissions').select('user_id, module_id').in('user_id', userIds)
      : { data: [] },
    // Join `user_city_assignments` so the Team Members table can show
    // each user's assigned cities (count + names) without an N+1. The
    // nested `cities!city_id(name)` resolves the city name in one round
    // trip — falls back to bare id if the FK can't resolve.
    userIds.length > 0
      ? supabaseAdmin.from('user_city_assignments').select('user_id, city_id, cities!city_id(name)').in('user_id', userIds)
      : { data: [] },
    // KINI AI usage for the current month — summed across platforms per
    // user so admins can see "X / 20" in the Team Members table.
    userIds.length > 0
      ? supabaseAdmin.from('kini_usage').select('user_id, query_count').in('user_id', userIds).eq('month', monthNow)
      : { data: [] }
  ]);

  const attMap = new Map((attRes.data || []).map((a: any) => [a.user_id, a]));
  const permMap = new Map<string, string[]>();
  (permRes.data || []).forEach((p: any) => {
    const list = permMap.get(p.user_id) || [];
    list.push(p.module_id);
    permMap.set(p.user_id, list);
  });
  // city_id list AND name list — frontend uses ids for edit, names for
  // the table column.
  const cityIdMap = new Map<string, string[]>();
  const cityNameMap = new Map<string, string[]>();
  (cityRes.data || []).forEach((c: any) => {
    const ids = cityIdMap.get(c.user_id) || [];
    ids.push(c.city_id);
    cityIdMap.set(c.user_id, ids);
    const cityRel = Array.isArray(c.cities) ? c.cities[0] : c.cities;
    if (cityRel?.name) {
      const names = cityNameMap.get(c.user_id) || [];
      names.push(cityRel.name);
      cityNameMap.set(c.user_id, names);
    }
  });

  // KINI usage (current month) summed across platforms per user.
  const kiniUsedMap = new Map<string, number>();
  for (const r of (kiniRes.data || []) as Array<{ user_id: string; query_count: number | null }>) {
    kiniUsedMap.set(r.user_id, (kiniUsedMap.get(r.user_id) ?? 0) + (r.query_count ?? 0));
  }
  // Per-user cap — defaults to env (KINI_MONTHLY_QUERY_CAP) or 20 if unset.
  // Org/client overrides via org_settings.kini_user_monthly_query_limit are
  // honoured at request-time by kiniQuota.service.ts; we only need a display
  // value here so we don't fan out one settings query per row.
  const KINI_USER_CAP = (() => {
    const env = Number(process.env.KINI_MONTHLY_QUERY_CAP);
    return Number.isFinite(env) && env > 0 ? Math.floor(env) : 20;
  })();

  const now = new Date().getTime();
  const enrichedData = (data || []).map((u: any) => {
    if (u.zones && Array.isArray(u.zones)) u.zones = u.zones[0];
    const att: any = attMap.get(u.id);
    if (att) {
      u.hours_worked = att.total_hours || (att.status === 'checked_in' && att.checkin_at ? Math.max(0, now - new Date(att.checkin_at).getTime()) / 3600000 : 0);
      u.is_checked_in = att.status === 'checked_in';
    } else {
      u.hours_worked = 0; u.is_checked_in = false;
    }
    u.permissions = permMap.get(u.id) || [];
    u.assigned_cities = cityIdMap.get(u.id) || [];
    u.assigned_city_names = cityNameMap.get(u.id) || [];
    u.kini_used_this_month = kiniUsedMap.get(u.id) ?? 0;
    u.kini_monthly_cap = KINI_USER_CAP;
    return u;
  });

  let filteredData = enrichedData;
  if (filterRole) {
    const target = (filterRole as string).toLowerCase().replace(/-/g, '_');
    filteredData = enrichedData.filter((u: any) => {
      const uRole = (u.role || '').toLowerCase().replace(/-/g, '_');
      return uRole === target || (target === 'field_executive' && uRole === 'executive');
    });
  }

  return sendPaginated(res, filteredData, count || 0, page, limit);
});




export const getUserById = asyncHandler<AuthRequest>(async (req, res) => {
  const { data, error } = await supabaseAdmin.from('users')
    .select('*, zones!zone_id(name)')
    .eq('id', req.params.id).eq('org_id', req.user!.org_id).single()
  if (error) throw new AppError(500, error.message, 'DB_ERROR')
  if (!data) throw new AppError(404, 'User not found', 'NOT_FOUND')
  sendSuccess(res, data)
})

// DELETE /users/:id — soft-delete. Sets deleted_at + deactivates + clears the
// active session so the account disappears from the directory and can no longer
// sign in. Soft (not hard) so the user's owned leads / deals / activities aren't
// orphaned. Admins may remove users in their own org only; a plain admin can't
// remove a super_admin, and nobody can delete themselves.
export const deleteUser = asyncHandler<AuthRequest>(async (req, res) => {
  const actor = req.user!
  const { id } = req.params
  if (!isUUID(id)) throw new AppError(400, 'Invalid user id', 'VALIDATION_ERROR')
  if (id === actor.id) throw new AppError(400, 'You cannot delete your own account.', 'SELF_DELETE')

  const { data: target, error } = await supabaseAdmin.from('users')
    .select('id, org_id, role, name').eq('id', id).single()
  if (error || !target) throw new AppError(404, 'User not found', 'NOT_FOUND')
  if (target.org_id !== actor.org_id) throw new AppError(403, 'User is not in your organisation.', 'FORBIDDEN')
  if (String(target.role).toLowerCase() === 'super_admin' && String(actor.role).toLowerCase() !== 'super_admin') {
    throw new AppError(403, 'Only a super admin can delete a super admin.', 'FORBIDDEN')
  }

  const { error: uerr } = await supabaseAdmin.from('users')
    .update({ deleted_at: new Date().toISOString(), is_active: false, active_session_id: null })
    .eq('id', id)
  if (uerr) throw new AppError(500, uerr.message, 'DB_ERROR')
  return ok(res, { id, deleted: true }, `${target.name || 'User'} deleted`)
})

// Active-user cap (per-org, opt-in via org_settings 'limits.max_active_users').
// Internal/staff domains are exempt and never count toward the limit.
const ACTIVE_CAP_BYPASS_DOMAINS = new Set([
  'kinematicapp.com', 'horizontechstudio.com', 'kinematic.com', 'kaiyotechnologylabs.com',
]);
function emailDomainOf(email?: string | null): string {
  return String(email || '').split('@')[1]?.toLowerCase().trim() || '';
}
async function assertActiveUserCap(orgId: string | null | undefined, email?: string | null, excludeUserId?: string): Promise<void> {
  if (!orgId) return;
  if (ACTIVE_CAP_BYPASS_DOMAINS.has(emailDomainOf(email))) return; // exempt staff domains
  const { data: setting } = await supabaseAdmin
    .from('org_settings').select('value').eq('org_id', orgId).eq('key', 'limits.max_active_users').maybeSingle();
  const limit = parseInt(String((setting as { value?: unknown } | null)?.value ?? ''), 10);
  if (!Number.isFinite(limit) || limit <= 0) return; // no cap configured for this org
  const { data: activeUsers } = await supabaseAdmin
    .from('users').select('id, email').eq('org_id', orgId).eq('is_active', true);
  const counted = (activeUsers || []).filter(
    u => u.id !== excludeUserId && !ACTIVE_CAP_BYPASS_DOMAINS.has(emailDomainOf(u.email)));
  if (counted.length >= limit) {
    throw new AppError(400, `You've reached your plan limit of ${limit} user${limit === 1 ? '' : 's'}. Please contact the Kinematic team to upgrade your plan (or deactivate a user before adding another).`, 'USER_LIMIT_REACHED');
  }
}

/**
 * The full set of modules a caller effectively has — used by the sub_admin
 * privilege-escalation guard on user create/update. A caller's access comes
 * from three places and the guard must honour ALL of them, or a role-based
 * admin (whose modules live on their org_role, not in user_module_permissions)
 * is falsely told they "do not have" modules they plainly do:
 *   - permissions            → explicit user_module_permissions grants
 *   - role_permissions       → read modules inherited from their org_role
 *   - role_permissions_write → write modules inherited from their org_role
 *
 * Bug this fixes: Hema (sub_admin + "CRM Admin" org_role) had
 * explicit_permissions=['crm'] only; her CRM modules all live on the role.
 * Assigning a hierarchy role that inherits crm_leads/…/leave was rejected as
 * "Cannot assign modules you do not have" even though her role grants each one.
 */
function callerModuleSet(user: { permissions?: string[]; role_permissions?: string[]; role_permissions_write?: string[] }): Set<string> {
  return new Set<string>([
    ...(user.permissions || []),
    ...(user.role_permissions || []),
    ...(user.role_permissions_write || []),
  ])
}

export const createUser = asyncHandler<AuthRequest>(async (req, res) => {
  const { name, mobile: rawMobile, password, app_password, role, zone_id, supervisor_id, employee_id, joined_date, city, email, org_role_id } = req.body
  const admin = req.user!

  // Validate required fields. A mobile number is optional; the person must be able to sign in,
  // so one of mobile / email is required, and a mobile that is given must be 10 digits.
  if (!name || !password) {
    throw new AppError(400, 'name and password are required', 'VALIDATION_ERROR')
  }
  assertMayAssignRole(admin, typeof role === 'string' ? role : undefined, null, 'createUser')
  const mobile = normalizeMobile(rawMobile)
  const contactProblem = newUserContactProblem({ mobile, email })
  if (contactProblem) throw new AppError(400, contactProblem, 'VALIDATION_ERROR')
  // Password policy (≥10 chars, no common/sequenced/repeated patterns).
  const pol = require('../middleware/security').validatePassword(password)
  if (!pol.ok) throw new AppError(400, pol.reason, 'WEAK_PASSWORD')
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (email && !emailRegex.test(email)) {
    throw new AppError(400, 'Please provide a valid email address', 'VALIDATION_ERROR')
  }

  // Normalize the login email to lowercase. GoTrue lowercases auth.users.email,
  // so storing a capitalized value in public.users.email leaves the two diverged
  // — and the login project-resolver (resolveProjectForEmailAsync) looks the
  // email up case-sensitively after lowercasing its input, so a capitalized
  // profile row is never found and the login misroutes to the fallback tenant
  // and is rejected as "Invalid credentials". Keep both sides lowercase.
  const normEmail = email ? String(email).trim().toLowerCase() : '';

  // New users are created active — enforce the org's active-user cap.
  await assertActiveUserCap(admin.org_id, normEmail || email);

  // Check for duplication. Scope to the caller's org (this was a cross-org
  // existence oracle) and strip PostgREST filter metacharacters from the
  // interpolated values so neither can break out of the .or() predicate.
  // SECURITY_AUDIT_2026-07.md finding M-2.
  const safeMobile = mobile ? mobile.replace(/[(),"\\]/g, '') : '';
  const safeEmail = normEmail ? normEmail.replace(/[(),"\\]/g, '') : '';
  const dupFilter = [safeMobile && `mobile.eq.${safeMobile}`, safeEmail && `email.eq.${safeEmail}`].filter(Boolean).join(',');
  const { data: existingUser } = dupFilter
    ? await supabaseAdmin
        .from('users')
        .select('id, name, mobile, email')
        .eq('org_id', admin.org_id)
        .or(dupFilter)
        .maybeSingle()
    : { data: null };

  if (existingUser) {
    if (mobile && existingUser.mobile === mobile) throw new AppError(400, `Mobile ${mobile} is already registered with ${existingUser.name}`, 'DUPLICATE_ERROR');
    if (email && existingUser.email?.toLowerCase() === email.toLowerCase().trim()) throw new AppError(400, `Email ${email} is already registered with ${existingUser.name}`, 'DUPLICATE_ERROR');
  }

  const authEmail = normEmail || `${mobile}@kinematic.app`

  // 1. Create Supabase Auth user
  const { data: authData, error: authErr } = await supabaseAdmin.auth.admin.createUser({
    email: authEmail,
    password,
    email_confirm: true,
    user_metadata: { name, mobile, role: role || 'executive' },
  })

  if (authErr) {
    const msg = authErr.message.toLowerCase().includes('already')
      ? (normEmail ? `Email ${normEmail} is already registered` : `Mobile ${mobile} is already registered`)
      : authErr.message
    throw new AppError(400, msg, 'AUTH_ERROR')
  }

  const authId = authData.user.id

    // Stamp the new user with the correct tenant. Priority:
    //   1. Explicit client_id in the request body (e.g. bulk import API).
    //   2. X-Client-Id header — the global picker set by dashboard api.ts.
    //      Without this, a platform admin browsing "Tata Tiscon" would
    //      create users with client_id=null and they'd never show up in
    //      that client's scoped lists.
    //   3. Admin's own client_id (client-pinned admins).
    //   4. null (platform-level user, rare).
    const headerClientId = req.headers['x-client-id'] as string | undefined;
    const pickedClientId =
      isUUID(req.body.client_id as string) ? (req.body.client_id as string)
      : isUUID(headerClientId)              ? headerClientId
      : (admin.client_id || null);

    const userData: any = {
      id:            authId,
      org_id:        admin.org_id,
      client_id:     pickedClientId,
      name:          name.trim(),
      mobile,                       // null when none was given (column is nullable — migrations/users_mobile_optional.sql)
      email:         normEmail || null,
      role:          role || 'executive',
      // Hierarchy role drives module access via org_roles.permissions; the
      // legacy `role` column above only governs requireRole() route tiers.
      // Both need to be set so the new user inherits the right scope.
      org_role_id:   isUUID(org_role_id as string) ? org_role_id : null,
      zone_id:       zone_id       || null,
      supervisor_id: supervisor_id || null,
      employee_id:   employee_id   || null,
      joined_date:   joined_date   || null,
      city:          city          || null,
      is_active:     true,
    }

    // NOTE: We do NOT set app_password in the users table because the column does not exist.
    // The Supabase Auth password (handled above) IS the app password.

    const { data, error } = await supabaseAdmin.from('users')
      .insert(userData)
      .select('*, zones!zone_id(name)')
      .single()

  // A failed insert used to be ignored: the sign-in account created above stayed behind with no
  // profile and the caller was told "User created". Undo it and say what went wrong.
  if (error || !data) {
    await supabaseAdmin.auth.admin.deleteUser(authId)
    if (error?.code === '23502' && /mobile/i.test(error.message)) {
      throw new AppError(409, 'This database still requires a mobile number. Apply migrations/users_mobile_optional.sql first.', 'MOBILE_OPTIONAL_NOT_ENABLED')
    }
    if (error?.code === '23505') throw new AppError(400, 'A user with this mobile number or email already exists', 'DUPLICATE_ERROR')
    throw new AppError(500, `Could not create the user: ${error?.message ?? 'no row returned'}`, 'DB_ERROR')
  }

  // The email now lives in this project — drop any stale login-routing cache.
  if (normEmail) clearEmailProjectCache(normEmail);

  const { permissions, assigned_cities } = req.body

  // 4. Privilege-escalation guard for sub_admins — runs BEFORE writing any
  // rows, so a rejected request leaves nothing behind but the auth user we
  // then delete. The caller's effective modules span explicit grants AND their
  // org_role's inherited read/write permissions (callerModuleSet); checking
  // only the explicit user_module_permissions set falsely rejected role-based
  // admins whose modules live on the org_role (e.g. Hema / "CRM Admin", whose
  // explicit grants are just ['crm']).
  if (admin.role === 'sub_admin' && Array.isArray(permissions)) {
    const adminModules = callerModuleSet(admin)
    const unauthorized = permissions.filter((p: string) => !adminModules.has(p))
    if (unauthorized.length > 0) {
      await supabaseAdmin.auth.admin.deleteUser(authId)
      throw new AppError(403, `Cannot assign modules you do not have: ${unauthorized.join(', ')}`, 'FORBIDDEN')
    }
  }

  // 5. Save permissions and city assignments — one insert each. Neither table has an org_id
  // column (just user_id + module_id / city_id), so the old inserts that stamped one were rejected
  // by PostgREST; with the result never checked, the user was created without the modules and
  // cities the admin picked. Write the real columns, and if either insert fails undo the whole
  // creation (the profile delete cascades to any rows already written) and say what failed.
  // A client-bound user created with neither a designation nor a module list starts on the client's own
  // granted modules, not on "no list" (which the dashboard reads as the client's whole entitlement,
  // including every always-on universal module). Derived from the client's grants, so it comes after the
  // escalation guard above, which only checks what the caller chose. See modulePermissionsForNewUser.
  const hasOrgRole = isUUID(org_role_id as string)
  const clientGrants = pickedClientId && !hasOrgRole ? await clientGrantedModuleIds(pickedClientId) : []
  const startingModules = modulePermissionsForNewUser(permissions, { hasOrgRole, clientGrants })

  const { permissionRows, cityRows } = userAccessRows(authId, startingModules, assigned_cities)
  const writes = [
    permissionRows.length ? { what: 'module permissions', run: supabaseAdmin.from('user_module_permissions').insert(permissionRows) } : null,
    cityRows.length ? { what: 'city assignments', run: supabaseAdmin.from('user_city_assignments').insert(cityRows) } : null,
  ].filter((w): w is NonNullable<typeof w> => w !== null)
  const outcomes = await Promise.all(writes.map((w) => w.run))
  const failedAt = outcomes.findIndex((o) => o.error)
  if (failedAt >= 0) {
    const err = outcomes[failedAt].error!
    await supabaseAdmin.from('users').delete().eq('id', authId)
    await supabaseAdmin.auth.admin.deleteUser(authId)
    const badRef = err.code === '23503' // unknown module / city id
    throw new AppError(badRef ? 400 : 500, `Could not save the user's ${writes[failedAt].what}: ${err.message}`, badRef ? 'VALIDATION_ERROR' : 'DB_ERROR')
  }

  // A newly-created seat may be billed mid-cycle, pro-rated — see
  // clientBilling.service.ts. No-op for clients without a per-seat price set.
  await queueSeatCharge(pickedClientId, authId, name.trim());

  // Report what was actually saved (the caller's list, or the client's modules when none was given).
  sendSuccess(res, { ...data, permissions: permissionRows.map((r) => r.module_id), assigned_cities: assigned_cities || [] }, 'User created', 201)
})

export const updateUser = asyncHandler<AuthRequest>(async (req, res) => {
  // Who may be edited at all (org / client ownership / super_admin / self-promotion) is decided before anything is
  // written, including the GoTrue password change below, which used to run for whatever id the URL carried.
  await assertMayManageUser(req.user!, req.params.id, 'updateUser')
  assertMayAssignRole(req.user!, typeof req.body.role === 'string' ? req.body.role : undefined, req.params.id, 'updateUser')

  // `org_role_id` is allowed here so admins can reassign the hierarchy role
  // (and the modules it inherits) without having to delete + recreate. The
  // column exists on `users`; missing it from this list silently dropped
  // every hierarchy change posted from the dashboard.
  // base_lat / base_lng / geofence_radius_m: the FE's per-user attendance
  // geofence location (set from the Field Executives edit form). Omitting them
  // here silently dropped every location update, so geofence attendance could
  // never be configured.
  const allowed = ['name', 'mobile', 'zone_id', 'supervisor_id', 'is_active', 'employee_id', 'city', 'email', 'avatar_url', 'role', 'client_id', 'org_role_id', 'base_lat', 'base_lng', 'geofence_radius_m']
  const updates: any = {}
  for (const key of allowed) {
    if (req.body[key] !== undefined && req.body[key] !== '') {
      updates[key] = req.body[key]
    }
  }

  // Reactivation must also lift a prior soft-delete. The DELETE path stamps
  // `deleted_at` (+ is_active:false); flipping is_active back on without clearing
  // deleted_at leaves the user hidden from the admin directory (which filters
  // soft-deleted rows), so admins re-create them — spawning duplicate rows that
  // then break the mobile-number login lookup. Clearing it here keeps a
  // reactivated user whole.
  if (updates.is_active === true) updates.deleted_at = null

  // 1. Mobile Format Validation
  if (updates.mobile && !/^\d{10}$/.test(updates.mobile)) {
    throw new AppError(400, 'Mobile number must be exactly 10 digits', 'VALIDATION_ERROR')
  }
  // 2. Email Validation
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (updates.email && !emailRegex.test(updates.email)) {
    throw new AppError(400, 'Please provide a valid email address', 'VALIDATION_ERROR')
  }
  // Normalize to lowercase so the stored profile email matches GoTrue's
  // (lowercased) auth.users.email and the login project-resolver can find it.
  // This value flows straight into the DB update, the dedup check and the
  // GoTrue email mirror below, so normalizing it here fixes all three.
  if (typeof updates.email === 'string') updates.email = updates.email.trim().toLowerCase();

  // 3. Duplication Check
  if (updates.mobile || updates.email) {
    let orQuery = '';
    if (updates.mobile) orQuery += `mobile.eq.${updates.mobile}`;
    if (updates.email) orQuery += (orQuery ? ',' : '') + `email.eq.${updates.email.trim()}`;

    const { data: existingUser } = await supabaseAdmin
      .from('users')
      .select('id, name, mobile, email')
      .neq('id', req.params.id)
      .or(orQuery)
      .maybeSingle();

    if (existingUser) {
      if (updates.mobile && existingUser.mobile === updates.mobile) throw new AppError(400, `Mobile ${updates.mobile} is already registered with ${existingUser.name}`, 'DUPLICATE_ERROR');
      if (updates.email && existingUser.email?.toLowerCase() === updates.email.toLowerCase().trim()) throw new AppError(400, `Email ${updates.email} is already registered with ${existingUser.name}`, 'DUPLICATE_ERROR');
    }
  }

  // Sync app_password with Supabase Auth if provided
  if (req.body.app_password) {
    const pw = req.body.app_password.trim()
    const pol = require('../middleware/security').validatePassword(pw)
    if (!pol.ok) throw new AppError(400, `App password rejected: ${pol.reason}`, 'WEAK_PASSWORD')

    try {
      const { error: authErr } = await supabaseAdmin.auth.admin.updateUserById(req.params.id, { password: pw })
      if (authErr) throw new AppError(400, `Auth password update failed: ${authErr.message}`, 'AUTH_ERROR')
      // NOTE: We do NOT update app_password in the users table because the column does not exist.
      // The Supabase Auth password IS the app password.
    } catch (e: any) {
      if (e instanceof AppError) throw e
      throw new AppError(500, `Auth identity update crashed: ${e.message}`, 'AUTH_CRASH')
    }
  }

  // Only run DB update if there's something to update
  if (Object.keys(updates).length === 0 && !req.body.app_password) {
    return sendSuccess(res, null, 'Nothing to update')
  }

  // Activating a user must respect the org's active-user cap (staff exempt).
  // Also remembers whether this is a genuine reactivation (was inactive before),
  // so a redundant is_active:true on an already-active user doesn't double-bill.
  let reactivatingClientId: string | null = null
  if (updates.is_active === true) {
    const { data: target } = await supabaseAdmin.from('users').select('org_id, email, client_id, is_active').eq('id', req.params.id).maybeSingle()
    if (target) {
      await assertActiveUserCap((target as { org_id?: string }).org_id, (updates.email ?? (target as { email?: string }).email), req.params.id)
      if ((target as { is_active?: boolean }).is_active !== true) reactivatingClientId = (target as { client_id?: string | null }).client_id ?? null
    }
  }

  try {
    let data: any[] | null = null;
    
    if (Object.keys(updates).length > 0) {
      const query = supabaseAdmin.from('users').update(updates).eq('id', req.params.id)
      if (req.user?.role !== 'super_admin' && req.user?.role !== 'admin') {
        query.eq('org_id', req.user!.org_id)
        if (isUUID(req.user?.client_id)) query.eq('client_id', req.user!.client_id)
      }
      const { data: dbData, error } = await query.select()
      if (error) throw new AppError(500, `DB update failed: ${error.message}`, 'DB_ERROR')
      if (!dbData || dbData.length === 0) throw new AppError(404, 'User not found or no permission', 'NOT_FOUND')
      data = dbData;
    } else {
      // If we are here, it means app_password was updated but no profile fields changed
      const { data: userData } = await supabaseAdmin.from('users').select('*').eq('id', req.params.id).single()
      data = [userData];
    }

    // Mirror an email change (or a reactivation) into Supabase Auth. Only the
    // password was ever synced to GoTrue here; editing a user's email — or
    // adding one to a mobile-only account — left users.email and
    // auth.users.email diverged, so the next mobile login resolves the (new)
    // users.email and GoTrue rejects it as "Invalid credentials". Re-mirroring
    // fixes new edits and, because it also runs on reactivation, repairs an
    // already-broken user the moment an admin toggles them back on. Best-effort:
    // the profile write already succeeded, so a sync failure is logged, not thrown.
    const syncedEmail = (data?.[0] as any)?.email as string | undefined
    if (syncedEmail && (updates.email !== undefined || updates.is_active === true)) {
      try {
        const { error: authEmailErr } = await supabaseAdmin.auth.admin.updateUserById(
          req.params.id,
          { email: syncedEmail, email_confirm: true },
        )
        if (authEmailErr) logger.warn(`[updateUser] GoTrue email sync failed for ${req.params.id}: ${authEmailErr.message}`)
      } catch (e: any) {
        logger.warn(`[updateUser] GoTrue email sync crashed for ${req.params.id}: ${e?.message || e}`)
      }
    }

    const targetUserId = req.params.id
    const { permissions, assigned_cities } = req.body

    // Sync Permissions
    if (permissions && Array.isArray(permissions)) {
      // Privilege escalation check
      if (req.user?.role === 'sub_admin') {
        const adminModules = callerModuleSet(req.user)
        const unauthorized = permissions.filter((p: string) => !adminModules.has(p))
        if (unauthorized.length > 0) throw new AppError(403, `Cannot assign modules you do not have: ${unauthorized.join(', ')}`, 'FORBIDDEN')
      }
      
      await supabaseAdmin.from('user_module_permissions').delete().eq('user_id', targetUserId)
      if (permissions.length > 0) {
        const pData = permissions.map((p: string) => ({ user_id: targetUserId, module_id: p }))
        await supabaseAdmin.from('user_module_permissions').insert(pData)
      }
    }

    // Sync Cities
    if (assigned_cities && Array.isArray(assigned_cities)) {
      await supabaseAdmin.from('user_city_assignments').delete().eq('user_id', targetUserId)
      if (assigned_cities.length > 0) {
        const cData = assigned_cities.map((c: string) => ({ user_id: targetUserId, city_id: c }))
        await supabaseAdmin.from('user_city_assignments').insert(cData)
      }
    }
    
    // A reactivated seat may be billed mid-cycle, pro-rated — no-op for
    // clients without a per-seat price set, and for an already-active user.
    if (reactivatingClientId) await queueSeatCharge(reactivatingClientId, targetUserId, (data[0] as { name?: string })?.name || 'Reactivated user')

    sendSuccess(res, { ...data[0], permissions, assigned_cities }, 'User updated')
  } catch (e: any) {
    if (e instanceof AppError) throw e
    throw new AppError(500, `DB update crashed: ${e.message}`, 'DB_CRASH')
  }
})

// ========================================================================
// Multiple roles per user (additive).
//
// A user's PRIMARY role stays on users.org_role_id (set via createUser/
// updateUser). ADDITIONAL roles live in the user_roles join table. Effective
// module permissions are the UNION of every role, resolved in middleware/auth.ts
// (resolveRoleContext). These endpoints list / add / remove / replace a user's
// ADDITIONAL roles. A user with no user_roles rows is unchanged (single-role).
// ========================================================================

// Load an org_role assignable to a user in `orgId` (and `targetClientId`), or
// throw 404 so role ids can't be probed cross-tenant. Both the target client's
// own roles and org-level (client_id NULL) roles qualify — mirroring
// roles.routes scopedSelect's client + org-default visibility.
async function loadAssignableRole(orgId: string, targetClientId: string | null, roleId: string) {
  if (!isUUID(roleId)) throw new AppError(400, 'Invalid role id', 'VALIDATION_ERROR');
  const { data, error } = await supabaseAdmin
    .from('org_roles')
    .select('id, name, color, data_scope, permissions, permissions_write, client_id')
    .eq('id', roleId)
    .eq('org_id', orgId)
    .is('deleted_at', null)
    .maybeSingle();
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  const row = data as { id: string; client_id: string | null } | null;
  if (!row) throw new AppError(404, 'Role not found', 'NOT_FOUND');
  // Hard tenant isolation: a client-scoped role only applies to that client's users.
  if (row.client_id && targetClientId && row.client_id !== targetClientId) {
    throw new AppError(404, 'Role not found', 'NOT_FOUND');
  }
  return row as { id: string; name: string | null; color: string | null; data_scope: string | null; permissions: string[] | null; permissions_write: string[] | null; client_id: string | null };
}

// GET /users/:id/roles — the user's PRIMARY role + every ADDITIONAL role.
export const listUserRoles = asyncHandler<AuthRequest>(async (req, res) => {
  await assertUserReachable(req.user!, req.params.id, 'listUserRoles');
  const { data: u } = await supabaseAdmin.from('users').select('org_role_id').eq('id', req.params.id).maybeSingle();
  const primaryId = ((u as { org_role_id?: string | null } | null)?.org_role_id) ?? null;
  const { data: extra } = await supabaseAdmin.from('user_roles').select('org_role_id').eq('user_id', req.params.id);
  const extraIds = ((extra ?? []) as Array<{ org_role_id: string }>).map((r) => r.org_role_id).filter(Boolean);
  const ids = Array.from(new Set([primaryId, ...extraIds].filter(Boolean))) as string[];
  let roleRows: Array<{ id: string }> = [];
  if (ids.length) {
    const { data: rows } = await supabaseAdmin
      .from('org_roles')
      .select('id, name, color, data_scope, permissions, permissions_write')
      .in('id', ids)
      .is('deleted_at', null);
    roleRows = (rows ?? []) as Array<{ id: string }>;
  }
  const byId = new Map(roleRows.map((r) => [r.id, r]));
  const roles = ids.map((id) => ({ ...(byId.get(id) ?? { id }), is_primary: id === primaryId }));
  sendSuccess(res, { user_id: req.params.id, primary_role_id: primaryId, roles });
});

// POST /users/:id/roles  { org_role_id } — add ONE additional role (idempotent).
export const addUserRole = asyncHandler<AuthRequest>(async (req, res) => {
  const target = await assertMayManageUser(req.user!, req.params.id, 'addUserRole');
  if (!target.org_id) throw new AppError(400, 'User has no org', 'VALIDATION_ERROR');
  const roleId = (req.body?.org_role_id ?? req.body?.role_id) as string;
  const role = await loadAssignableRole(target.org_id, target.client_id ?? null, roleId);
  // The PRIMARY role is never duplicated in the join table.
  const { data: u } = await supabaseAdmin.from('users').select('org_role_id').eq('id', req.params.id).maybeSingle();
  if (((u as { org_role_id?: string | null } | null)?.org_role_id) === role.id) {
    return sendSuccess(res, { user_id: req.params.id, org_role_id: role.id, primary: true }, 'Already the primary role');
  }
  const { error } = await supabaseAdmin.from('user_roles').upsert(
    { user_id: req.params.id, org_role_id: role.id, org_id: target.org_id, client_id: target.client_id ?? null, created_by: req.user?.id ?? null },
    { onConflict: 'user_id,org_role_id', ignoreDuplicates: true },
  );
  if (error) throw new AppError(500, `Could not assign role: ${error.message}`, 'DB_ERROR');
  invalidateAuthCache((cu) => (cu as { id?: string } | undefined)?.id === req.params.id);
  sendSuccess(res, { user_id: req.params.id, org_role_id: role.id }, 'Role assigned', 201);
});

// DELETE /users/:id/roles/:roleId — remove ONE additional role (primary unaffected).
export const removeUserRole = asyncHandler<AuthRequest>(async (req, res) => {
  const target = await assertMayManageUser(req.user!, req.params.id, 'removeUserRole');
  if (!target.org_id) throw new AppError(400, 'User has no org', 'VALIDATION_ERROR');
  const roleId = req.params.roleId;
  if (!isUUID(roleId)) throw new AppError(400, 'Invalid role id', 'VALIDATION_ERROR');
  const { error } = await supabaseAdmin
    .from('user_roles')
    .delete()
    .eq('user_id', req.params.id)
    .eq('org_role_id', roleId)
    .eq('org_id', target.org_id);
  if (error) throw new AppError(500, `Could not remove role: ${error.message}`, 'DB_ERROR');
  invalidateAuthCache((cu) => (cu as { id?: string } | undefined)?.id === req.params.id);
  sendSuccess(res, { user_id: req.params.id, org_role_id: roleId }, 'Role removed');
});

// PUT /users/:id/roles  { org_role_ids: [...] } — REPLACE the additional-role set.
export const setUserRoles = asyncHandler<AuthRequest>(async (req, res) => {
  const target = await assertMayManageUser(req.user!, req.params.id, 'setUserRoles');
  if (!target.org_id) throw new AppError(400, 'User has no org', 'VALIDATION_ERROR');
  const ids = Array.isArray(req.body?.org_role_ids) ? req.body.org_role_ids : null;
  if (!ids) throw new AppError(400, 'org_role_ids must be an array', 'VALIDATION_ERROR');
  const { data: u } = await supabaseAdmin.from('users').select('org_role_id').eq('id', req.params.id).maybeSingle();
  const primaryId = ((u as { org_role_id?: string | null } | null)?.org_role_id) ?? null;
  const unique = Array.from(new Set((ids as unknown[]).filter((x): x is string => typeof x === 'string')));
  const toStore: string[] = [];
  for (const rid of unique) {
    const role = await loadAssignableRole(target.org_id, target.client_id ?? null, rid); // 404s a bad/foreign id
    if (role.id !== primaryId) toStore.push(role.id);
  }
  // Replace: clear this user's additional roles, then insert the validated set.
  const del = await supabaseAdmin.from('user_roles').delete().eq('user_id', req.params.id).eq('org_id', target.org_id);
  if (del.error) throw new AppError(500, `Could not clear roles: ${del.error.message}`, 'DB_ERROR');
  if (toStore.length) {
    const rows = toStore.map((rid) => ({ user_id: req.params.id, org_role_id: rid, org_id: target.org_id, client_id: target.client_id ?? null, created_by: req.user?.id ?? null }));
    const ins = await supabaseAdmin.from('user_roles').insert(rows);
    if (ins.error) throw new AppError(500, `Could not set roles: ${ins.error.message}`, 'DB_ERROR');
  }
  invalidateAuthCache((cu) => (cu as { id?: string } | undefined)?.id === req.params.id);
  sendSuccess(res, { user_id: req.params.id, org_role_ids: toStore }, 'Roles updated');
});

export const resetUserPassword = asyncHandler<AuthRequest>(async (req, res) => {
  const { password } = req.body
  if (!password || password.length < 6) {
    throw new AppError(400, 'Password must be at least 6 characters', 'VALIDATION_ERROR')
  }
  await assertMayManageUser(req.user!, req.params.id, 'resetUserPassword')
  const { error: authErr } = await supabaseAdmin.auth.admin.updateUserById(req.params.id, { password })
  if (authErr) throw new AppError(500, authErr.message, 'AUTH_ERROR')
  invalidateAuthCache((u) => u?.id === req.params.id)

  sendSuccess(res, { message: 'Password reset successfully' })
})

// POST /api/v1/users/:id/send-password-reset — admin-triggered password
// recovery email. Mints a one-time recovery link (Supabase Auth) and emails
// it to the user, who then sets their own new password via the reset page.
// Reuses the same service the self-service /auth/forgot-password endpoint uses.
export const sendUserPasswordReset = asyncHandler<AuthRequest>(async (req, res) => {
  await assertMayManageUser(req.user!, req.params.id, 'sendUserPasswordReset')
  const { data: u } = await supabaseAdmin
    .from('users')
    .select('email')
    .eq('id', req.params.id)
    .maybeSingle()
  if (!u?.email) throw new AppError(404, 'User not found or has no email on file', 'NOT_FOUND')
  const passwordReset = require('../services/auth/passwordReset.service')
  await passwordReset.requestReset(u.email)
  sendSuccess(res, { message: `Password recovery email sent to ${u.email}` })
})

// ZONES
export const getZones = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  if (isDemo(user)) return ok(res, getMockZones());
  
  let query = supabaseAdmin.from('zones')
    .select('*').eq('is_active', true);

  const targetCid = isUUID(req.query.client_id as string) ? (req.query.client_id as string) : user.client_id;
  query = scopeOwnOrg(query, user.org_id, targetCid);

  if (user.role === 'city_manager' && user.assigned_cities?.length) {
    query = query.in('city', user.assigned_cities);
  }

  const { data, error } = await query.order('name');
  if (error) throw new AppError(500, error.message, 'DB_ERROR')
  sendSuccess(res, data)
})

export const createZone = asyncHandler<AuthRequest>(async (req, res) => {
  const { name, city, city_id, state, meeting_lat, meeting_lng, meeting_address, geofence_radius } = req.body
  const user = req.user!
  const targetClientId = user.client_id || req.body.client_id || null

  // Check for duplication before insert to provide better error or bypass constraint
  const { data: existing } = await supabaseAdmin.from('zones')
    .select('id')
    .eq('org_id', user.org_id)
    .eq('name', name)
    .filter('client_id', targetClientId ? 'eq' : 'is', targetClientId || null)
    .maybeSingle()

  if (existing) {
    throw new AppError(400, `Zone with name "${name}" already exists.`, 'DUPLICATE_ERROR')
  }

  const { data, error } = await supabaseAdmin.from('zones')
    .insert({ 
      org_id: user.org_id, 
      client_id: targetClientId,
      name, city, city_id, state, 
      meeting_lat: meeting_lat || 0.0, 
      meeting_lng: meeting_lng || 0.0, 
      meeting_address: meeting_address || '', 
      geofence_radius: geofence_radius || 100 
    })
    .select().single()
  if (error) throw new AppError(500, error.message, 'DB_ERROR')
  sendSuccess(res, data, 'Zone created', 201)
})

export const updateZone = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  const { id } = req.params;
  const { name, city, city_id, state, meeting_lat, meeting_lng, meeting_address, geofence_radius, is_active } = req.body;
  
  const updates = { 
    name, city, city_id, state, 
    meeting_lat: meeting_lat != null ? meeting_lat : 0.0, 
    meeting_lng: meeting_lng != null ? meeting_lng : 0.0, 
    meeting_address: meeting_address || '', 
    geofence_radius: geofence_radius || 100,
    is_active,
    updated_at: new Date().toISOString() 
  };
  
  let query = supabaseAdmin.from('zones').update(updates).eq('id', id);
  const targetCid = user.client_id;
  query = scopeOwnOrg(query, user.org_id, targetCid);
  
  const { data, error } = await query.select().single();
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  if (!data) throw new AppError(404, 'Zone not found or no permission', 'NOT_FOUND');
  sendSuccess(res, data, 'Zone updated');
});

export const deleteZone = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  const { id } = req.params;
  
  let query = supabaseAdmin.from('zones').delete().eq('id', id);
  const targetCid = user.client_id;
  query = scopeOwnOrg(query, user.org_id, targetCid);
  
  const { error } = await query;
  if (error) {
    if (error.code === '23503') throw new AppError(400, 'Cannot delete zone: users are assigned to it.', 'REFERENTIAL_INTEGRITY');
    throw new AppError(500, error.message, 'DB_ERROR');
  }
  sendSuccess(res, { deleted: true }, 'Zone deleted');
});

// ANALYTICS
export const getDashboardSummary = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!
  // Normalise to YYYY-MM-DD — attendance.date is a DATE column and this value
  // is also interpolated into the form_submissions timestamp range below.
  const date = parseAppDate((req.query.date as string) || todayDate())
  const targetCid = isUUID(req.query.client_id as string) ? (req.query.client_id as string) : user.client_id;
  const applyFilter = (q: any) => scopeOwnOrg(q, user.org_id, targetCid);

  let attQ = applyFilter(supabaseAdmin.from('attendance').select('user_id, status', { count: 'exact' })).eq('date', date)
  let subQ = applyFilter(supabaseAdmin.from('form_submissions').select('id, is_converted', { count: 'exact' })).gte('submitted_at', date + 'T00:00:00+05:30').lte('submitted_at', date + 'T23:59:59+05:30')
  let sosQ = applyFilter(supabaseAdmin.from('sos_alerts').select('id', { count: 'exact', head: true })).eq('status', 'active')

  const [attRes, subRes, sosRes] = await Promise.all([attQ, subQ, sosQ])

  const totalEngagements = subRes.count || 0
  const totalTff = (subRes.data || []).filter((s: any) => s.is_converted).length
  sendSuccess(res, {
    date,
    executives_checked_in: attRes.count || 0,
    executives_active: (attRes.data || []).filter((a: any) => a.status !== 'checked_out').length,
    total_engagements: totalEngagements,
    total_tff: totalTff,
    tff_rate: totalEngagements > 0 ? Math.round((totalTff / totalEngagements) * 100) : 0,
    active_sos_alerts: sosRes.count || 0,
  })
})

export const getActivityFeed = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!
  const targetCid = isUUID(req.query.client_id as string) ? (req.query.client_id as string) : user.client_id;
  const applyFilter = (q: any) => scopeOwnOrg(q, user.org_id, targetCid);

  let aQ = applyFilter(supabaseAdmin.from('attendance').select('id, user_id, status, checkin_at, checkout_at, checkin_selfie_url, checkout_selfie_url, users!attendance_user_id_fkey(name, zones(name))'));
  let fQ = applyFilter(supabaseAdmin.from('form_submissions').select('id, user_id, submitted_at, is_converted, outlet_name, users!user_id(name)'));
  let sQ = applyFilter(supabaseAdmin.from('sos_alerts').select('id, user_id, created_at, status, users!user_id(name)'));

  const [attRes, subRes, sosRes] = await Promise.all([
    aQ.order('checkin_at', { ascending: false }).limit(10),
    fQ.order('submitted_at', { ascending: false }).limit(10),
    sQ.order('created_at', { ascending: false }).limit(5),
  ]);
  const feed = [
    ...(attRes.data || []).map((a: any) => ({ 
      type: 'attendance', 
      event: a.status === 'checked_in' || a.status === 'on_break' ? 'Check-in' : 'Check-out',
      user: a.users?.name, 
      zone: a.users?.zones?.name, 
      time: a.status === 'checked_out' ? a.checkout_at : a.checkin_at, 
      id: a.id,
      photo_url: a.status === 'checked_out' ? a.checkout_selfie_url : a.checkin_selfie_url
    })),
    ...(subRes.data || []).map((s: any) => ({ type: 'form', event: 'Form submitted' + (s.is_converted ? ' ✓ TFF' : ''), user: s.users?.name, outlet: s.outlet_name, time: s.submitted_at, id: s.id })),
    ...(sosRes.data || []).map((s: any) => ({ type: 'sos', event: 'SOS Alert', user: s.users?.name, status: s.status, time: s.created_at, id: s.id })),
  ].sort((a, b) => new Date(b.time).getTime() - new Date(a.time).getTime()).slice(0, 20)
  sendSuccess(res, feed)
})

export const createSOS = asyncHandler<AuthRequest>(async (req, res) => {
  const { latitude, longitude, remarks } = req.body
  const user = req.user!
  
  const { data, error } = await supabaseAdmin.from('sos_alerts')
    .insert({
      org_id: user.org_id,
      client_id: user.client_id,
      user_id: user.id,
      latitude,
      longitude,
      remarks: remarks || 'Emergency SOS triggered from app',
      status: 'active'
    })
    .select().single()

  if (error) throw new AppError(500, error.message, 'DB_ERROR')
  
  // Note: In a real app, we'd trigger push notifications/SMS to supervisors here
  
  sendSuccess(res, data, 'SOS Alert sent to supervisors', 201)
})

export const resolveSOS = asyncHandler<AuthRequest>(async (req, res) => {
  const { resolution } = req.body
  let query = supabaseAdmin.from('sos_alerts')
    .update({ 
      status: 'resolved', 
      resolution: resolution || 'Resolved by admin',
      resolved_at: new Date().toISOString(),
      resolved_by: req.user!.id
    })
    .eq('id', req.params.id);

  const targetCid = req.user!.client_id;
  query = scopeOwnOrg(query, req.user!.org_id, targetCid);
  const { data, error } = await query.select().single()

  if (error) throw new AppError(500, error.message, 'DB_ERROR')
  sendSuccess(res, data, 'SOS Alert resolved')
})

export const updateUserStatus = asyncHandler<AuthRequest>(async (req, res) => {
  const { latitude, longitude, battery_percentage, battery, activity_type, device_model, device_brand, os_version,
          is_mock, location_accuracy_m, location_precise, captured_at } = req.body;
  const user = req.user!;

  // Defence-in-depth kill switch — even if a stale build keeps pinging,
  // we don't persist the row. 204 (no content) so the client stops
  // retrying. App-side gating in iOS + Android stops the pings at the
  // source.
  if (user.client_id && await isLiveTrackingDisabled(user.client_id)) {
    res.status(204).end();
    return;
  }

  // Bug Fix: 0.0 is a valid coordinate but falsy in JS.
  if (latitude === undefined || longitude === undefined) {
    throw new AppError(400, 'Latitude and longitude are required', 'VALIDATION_ERROR');
  }

  const kind = activity_type || 'HEARTBEAT';

  // Offline ping queue: a client flushing fixes it captured in a no-signal zone replays each with its
  // original `captured_at`. Resolve what we do with it (see lib/pingCapturedAt):
  //  - live     → stamp now, update the live position as always;
  //  - backfill → stamp at the original time, trail HISTORY ONLY (never move the live position/last-seen);
  //  - drop     → too stale to store; ACK so the client dequeues it.
  const pingTime = resolvePingCapturedAt(captured_at, Date.now());
  if (pingTime.kind === 'drop') { sendSuccess(res, null, 'Status updated'); return; }
  const isBackfill = pingTime.kind === 'backfill';

  // Repeat of the exact fix this user just sent (see lib/heartbeatGuard): acknowledge, store nothing.
  // The in-memory dedupe only guards the live stream; a flushed backfill ping is historical and must
  // never be swallowed by it (distinct capture times, replayed in a burst).
  if (kind === 'HEARTBEAT' && !isBackfill && isDuplicateHeartbeat(user.id, latitude, longitude)) {
    sendSuccess(res, null, 'Status updated');
    return;
  }
  // 0,0 means "no fix" (the app sends it for login events). Keep the battery/device sync but never let it
  // overwrite the rep's real last position or refresh the "last seen" time.
  const hasFix = !isNullIsland(latitude, longitude);

  // `rowCapturedAt` is when the fix was taken (now for a live ping, the original time for a backfill);
  // `liveNow` is wall-clock now, used only for the user's "last seen" on a live ping.
  const rowCapturedAt = pingTime.iso;
  const liveNow = new Date().toISOString();
  // Bug Fix: 0% battery is valid.
  const batteryLevel = battery !== undefined ? battery : (battery_percentage !== undefined ? battery_percentage : null);
  
  // The open shift (checked in, not checked out). Location is stored only while one exists — see requiresOpenShift.
  // Today or yesterday (IST): a shift that started before midnight is still open until it is checked out.
  const sinceDate = isoDate(new Date(Date.now() - 86_400_000));
  // A live ping is stored only while a shift is OPEN. A backfilled ping may arrive after the rep has
  // already checked out (they reconnected, then the queue flushed), so for backfill we match the most
  // recent checked-in shift in the window even if it has since been closed — the fix belongs to it.
  let attQuery = supabaseAdmin
    .from('attendance')
    .select('id')
    .eq('user_id', user.id)
    .gte('date', sinceDate)
    .not('checkin_at', 'is', null);
  if (!isBackfill) attQuery = attQuery.is('checkout_at', null);
  const { data: att } = await attQuery
    .order('date', { ascending: false })
    .limit(1)
    .maybeSingle();
  const storeLocation = hasFix && (!!att || !requiresOpenShift(user));
  if (hasFix && !storeLocation && shouldLogOffShift(user.id)) {
    logger.info(`[tracking] ignored a location ping from ${user.id} (${user.role ?? '-'}): no open shift (not checked in, or already checked out)`);
  }

  // Run the user update and the previous-fix lookup concurrently.
  //
  // A BACKFILL ping is history only: it must not touch the users row at all. Writing last_* / battery /
  // location_status from a stale fix would snap the live map and "last seen" backwards to where the rep
  // was when they lost signal — the opposite of what the queue is for. So for backfill we skip the user
  // update, and skip the teleport check (its previous-fix lookup returns the LATEST row, which is newer
  // than a backfilled fix, so the speed math is meaningless).
  const [userUpdate, prevPingResult] = await Promise.all([
    isBackfill
      ? Promise.resolve({ error: null })
      : supabaseAdmin
          .from('users')
          .update({
            ...(storeLocation && { last_latitude: latitude, last_longitude: longitude, last_location_updated_at: liveNow }),
            battery_percentage: batteryLevel,
            device_model: device_model || undefined,
            device_brand: device_brand || undefined,
            os_version: os_version || undefined,
            // A real fix arrived, so location is on. The "off since" timestamp
            // (location_status_updated_at) is set by the location-status endpoint
            // on an off-transition and isn't shown while status is 'on', so we
            // don't touch it here — keeping the heartbeat a single write.
            ...(hasFix && { location_status: 'on' }),
            ...(location_precise !== undefined && { location_precise: !!location_precise })
          })
          .eq('id', user.id),

    // Previous fix — for the server-side teleport / impossible-speed check (live pings only).
    storeLocation && !isBackfill
      ? supabaseAdmin
          .from('work_activity')
          .select('lat, lng, captured_at')
          .eq('user_id', user.id)
          .order('captured_at', { ascending: false })
          .limit(1)
          .maybeSingle()
      : Promise.resolve({ data: null })
  ]);

  if (userUpdate.error) throw new AppError(500, userUpdate.error.message, 'DB_ERROR');

  // Location-integrity: flag a ping that "moves" faster than any ground travel
  // (>100 m/s ≈ 360 km/h over >500 m) vs the previous fix — a classic GPS
  // jump / spoof. Combined with the client-reported mock flag + accuracy, this
  // gives the dashboard a per-ping trust signal. Additive; never blocks the ping.
  let isSuspect: boolean | null = null;
  let suspectReason: string | null = null;
  const prev = prevPingResult.data as { lat: number | null; lng: number | null; captured_at: string | null } | null;
  if (prev?.lat != null && prev?.lng != null && prev?.captured_at) {
    const R = 6371000, toRad = (d: number) => (d * Math.PI) / 180;
    const dLat = toRad(latitude - prev.lat), dLng = toRad(longitude - prev.lng);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(prev.lat)) * Math.cos(toRad(latitude)) * Math.sin(dLng / 2) ** 2;
    const meters = 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
    const secs = (new Date(rowCapturedAt).getTime() - new Date(prev.captured_at).getTime()) / 1000;
    if (secs > 1 && meters / secs > 100 && meters > 500) {
      isSuspect = true;
      suspectReason = `teleport ${Math.round(meters)}m in ${Math.round(secs)}s (~${Math.round((meters / secs) * 3.6)} km/h)`;
    }
  }

  // 2. Insert into work_activity for history tracking (+ integrity signals) — only for a position we are tracking.
  if (!storeLocation) { sendSuccess(res, null, 'Status updated'); return; }
  await supabaseAdmin.from('work_activity').insert({
    org_id: user.org_id,
    client_id: user.client_id,
    user_id: user.id,
    attendance_id: att?.id || null,
    activity_type: kind,
    lat: latitude,
    lng: longitude,
    battery_percentage: batteryLevel,
    device_model: device_model || null,
    device_brand: device_brand || null,
    os_version: os_version || null,
    captured_at: rowCapturedAt,
    ...(is_mock !== undefined && { is_mock: !!is_mock }),
    ...(location_accuracy_m !== undefined && { accuracy_m: location_accuracy_m }),
    ...(isSuspect !== null && { is_suspect: isSuspect, suspect_reason: suspectReason })
  });

  sendSuccess(res, null, 'Status updated');
});

// CLIENTS
export const getClients = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!

  let query = supabaseAdmin.from('clients')
    .select('id, name')
    .eq('is_active', true)
    .order('name')

  // Scoped cross-tenant VIEWER (non-super_admin with users.viewer_org_ids):
  // the picker must list ONLY the orgs they may view (home + allow-list), never
  // every tenant. This narrowing wins over the management all-access below.
  const viewerOrgs = Array.isArray(user.viewer_org_ids) ? user.viewer_org_ids.filter(Boolean) : []
  const isViewer = viewerOrgs.length > 0 && user.role?.toLowerCase() !== 'super_admin'

  // Platform admins and management roles can see all client names for dashboard attribution
  const isManagement = ['admin', 'super_admin', 'main_admin', 'sub_admin', 'platform_admin', 'hr', 'city_manager', 'supervisor'].includes(user.role?.toLowerCase())
  if (isViewer) {
    query = query.in('org_id', Array.from(new Set([user.org_id, ...viewerOrgs])))
  } else if (isUUID(user.client_id)) {
    // A CLIENT-PINNED caller only ever sees their own client — checked before
    // the role branches below, because a client's own staff legitimately hold
    // management roles (Aadinath runs on one `admin` + seven `sub_admin`
    // logins). Those roles used to fall through to the management branch and,
    // whenever strict tenant scope was off for the request, returned EVERY
    // active client on the platform: the Activity Management "Client
    // Organization" picker listed all 17 customers to a single customer's
    // staff. The JWT pins client_id, so this cannot be widened by a header or
    // query param, and it holds on every project including Tata `default` —
    // no client's staff has any business reading another client's name.
    query = query.eq('id', user.client_id)
  } else if (!isManagement) {
    query = query.eq('org_id', user.org_id)
  } else if (usesStrictTenantScope() && !isPlatformOperator(user) && isUUID(user.org_id)) {
    // Org-per-client projects: an admin sees their own org's clients (and the ones their org owns), not every
    // customer's name. The platform operator keeps the full list; the Tata `default` project keeps its historical
    // all-clients list (its super-admins rely on it).
    query = query.or(`org_id.eq.${user.org_id},owner_org_id.eq.${user.org_id}`)
  }

  const { data, error } = await query
  if (error) throw new AppError(500, error.message, 'DB_ERROR')
  sendSuccess(res, data)
})

// MOTIVATION QUOTES
export const getDailyQuote = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!
  // Fetch the most recent quote for the organization
  let data = null
  try {
    const { data: quoteData, error } = await supabaseAdmin.from('motivation_quotes')
      .select('quote, author')
      .eq('org_id', user.org_id)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    
    if (!error) data = quoteData
  } catch (e) {
    console.error('[Fallback] Motivation quotes table check failed')
  }

  // Fallback if no quote exists or table is missing
  const fallback = { quote: "Success is not final, failure is not fatal: it is the courage to continue that counts.", author: "Winston Churchill" }
  sendSuccess(res, data || fallback)
})

export const upsertQuote = asyncHandler<AuthRequest>(async (req, res) => {
  const { quote, author } = req.body
  const user = req.user!
  
  if (!quote) throw new AppError(400, 'Quote content is required', 'VALIDATION_ERROR')

  const { data, error } = await supabaseAdmin.from('motivation_quotes')
    .insert({ org_id: user.org_id, quote, author: author || 'Anonymous', created_by: user.id })
    .select().single()

  if (error) throw new AppError(500, error.message, 'DB_ERROR')
  sendSuccess(res, data, 'Quote updated successfully', 201)
})

// SECURITY ALERTS

// Validator. Apps post here every time their pre-flight detector
// trips; the schema is intentionally tight so a compromised client
// can't seed arbitrary `type` values into the dashboard's filter chips
// or push fake metadata through to the notification body.
const securityAlertSchema = z.object({
  type: z.enum(['MOCK_LOCATION', 'VPN_DETECTED']),
  action: z.string().min(1).max(100),
  lat: z.number().min(-90).max(90).optional().nullable(),
  lng: z.number().min(-180).max(180).optional().nullable(),
  metadata: z.record(z.any()).optional(),
});

export const logSecurityAlert = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!;
  const parsed = securityAlertSchema.safeParse(req.body);
  if (!parsed.success) {
    throw new AppError(400, 'Validation failed', 'VALIDATION_ERROR');
  }
  const { type, action, lat, lng, metadata } = parsed.data;

  const { data, error } = await supabaseAdmin.from('security_alerts')
    .insert({
      org_id: user.org_id,
      client_id: user.client_id,
      user_id: user.id,
      type,
      action,
      lat: lat ?? null,
      lng: lng ?? null,
      metadata: metadata ?? {},
    })
    .select()
    .single();

  if (error) {
    throw new AppError(500, `Failed to log alert: ${error.message}`, 'DB_ERROR');
  }

  // Manager notification fan-out. Mirrors the SOS controller's pattern:
  // (1) start with the rep's direct supervisor, (2) add every
  // city_manager / admin / sub_admin / main_admin in the same org as
  // a safety net so an absent line manager doesn't leave a violation
  // unseen. Notifications go into the `notifications` table; the
  // dispatch cron picks them up and pushes via FCM/APNs.
  // Best-effort: a failure here MUST NOT break the alert insert —
  // the audit row is the source of truth, the notification is just
  // the courtesy ping.
  try {
    const usersToNotify: string[] = [];
    if ((user as any).supervisor_id) usersToNotify.push((user as any).supervisor_id);

    const { data: managers } = await supabaseAdmin
      .from('users')
      .select('id')
      .eq('org_id', user.org_id)
      .in('role', ['city_manager', 'admin', 'sub_admin', 'main_admin']);

    (managers || []).forEach((m: { id: string }) => {
      if (m.id !== user.id && !usersToNotify.includes(m.id)) usersToNotify.push(m.id);
    });

    if (usersToNotify.length) {
      const friendly = type === 'VPN_DETECTED' ? 'VPN connection' : 'mock GPS location';
      const repName = (user as any).name || 'A field executive';
      const notifInserts = usersToNotify.map((uid) => ({
        org_id: user.org_id,
        user_id: uid,
        type: 'security_alert' as const,
        title: `Security alert — ${repName}`,
        body: `${repName} attempted ${action} with ${friendly} detected. The action was blocked on-device.`,
        data: {
          alert_id: data.id,
          exec_id: user.id,
          exec_name: repName,
          violation: type,
          action,
          lat: lat ?? null,
          lng: lng ?? null,
        },
      }));
      await supabaseAdmin.from('notifications').insert(notifInserts);
    }

    logger.warn(`SECURITY ALERT — User: ${(user as any).name} (${user.id}), Type: ${type}, Action: ${action}`);
  } catch (notifyErr) {
    logger.warn(`[security_alert] notify fan-out failed: ${(notifyErr as Error).message}`);
  }

  sendSuccess(res, data, 'Alert logged', 201);
});


export const getSecurityAlerts = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = req.user!
  
  const { page, limit, offset } = getPagination(
    parseInt(req.query.page as string) || 1,
    parseInt(req.query.limit as string) || 20
  )

  let query = supabaseAdmin.from('security_alerts')
    .select('*, user:user_id(id, name, employee_id, role, zone_id, zones(name))', { count: 'exact' })
    .eq('org_id', user.org_id)
    .order('created_at', { ascending: false })

  if (isUUID(user.client_id)) query = query.eq('client_id', user.client_id)

  const { data, error, count } = await query.range(offset, offset + limit - 1)
  sendPaginated(res, data || [], count || 0, page, limit)
})
