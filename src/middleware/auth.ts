import { Response, NextFunction } from 'express';
import { supabaseAdmin } from '../lib/supabase';
import { currentProjectKey, verifyProjectToken, adminClientFor } from '../lib/projects';
import { AuthRequest, UserRole } from '../types';
import { DEMO_ORG_ID, DEMO_USER_ID, isDemo } from '../utils/demoData';
import { verifyDemoSession, legacyDemoEnabled } from '../lib/demoSession';
import { unauthorized, forbidden } from '../utils/response';
import { logger } from '../lib/logger';
import { resolveEntitlements } from '../lib/entitlements';
import { isPlatformOperator, enforcedUnlessOff } from '../lib/tenantScope';
import { checkClientAccess } from '../lib/clientAccess';
import { classifyAuthError } from '../lib/authRefresh';

// In-memory profile cache. Keyed by token (so a refreshed token re-validates).
// TTL is min(5 min, JWT exp). Eliminates 3 sequential round-trips per request:
//   1. supabaseAdmin.auth.getUser  → Supabase gotrue
//   2. SELECT users WHERE id=...
//   3. SELECT user_module_permissions + user_city_assignments
type CachedAuth = {
  expiresAt: number;
  user: AuthRequest['user'];
};
const AUTH_CACHE_TTL_MS = 5 * 60 * 1000;
const AUTH_CACHE_MAX = 5000; // soft cap; FIFO drop on overflow
const authCache = new Map<string, CachedAuth>();

// Single demo account. When the caller signs in as this email, requireAuth
// promotes the user object to the same shape the placeholder-token bypass
// produces (super_admin role + DEMO_ORG_ID + full module permissions) so the
// downstream demo middleware (demoCrm, demoExtensions, isDemo) treats them
// as the demo user across every module.
const DEMO_EMAIL = 'demo@kinematic.com';

// Platform master admin. This ONE account may impersonate any user in its
// Supabase project and drive the dashboard as them (their org / client /
// role / data scope / permissions). The gate is the REAL caller's email —
// see maybeImpersonateUser below. Security-sensitive: keep it a single
// hard-coded email, never a role, so a mis-set role can't grant it.
export const MASTER_ADMIN_EMAIL = 's@kinematicapp.com';

// Demo mode grants super_admin via a guessable static token / email and is a
// finding for any pen-test (SECURITY_AUDIT_2026-07.md H-1). It is scoped to the
// sentinel DEMO_ORG_ID (fixture data only), but we still make it secure-by-default:
// DISABLED in production unless an operator explicitly opts in with DEMO_MODE=on.
// In non-production it stays on for developer convenience.
// NOTE for ops: if the live customer-facing demo login relies on this in prod,
// set DEMO_MODE=on on the production server — otherwise demo login is rejected.
// DEMO_MODE=signed keeps only the signed, expiring demo sessions (see lib/demoSession).
const DEMO_MODE_ENABLED = legacyDemoEnabled();

// Permissions/role payload applied to the demo account. Kept identical to
// the placeholder-token branch below so the two paths produce equivalent
// req.user objects.
const DEMO_PERMISSIONS = [
  'dashboard', 'analytics', 'users', 'attendance', 'zones', 'inventory',
  'form_builder', 'reports', 'broadcast', 'broadcasts', 'grievances',
  'wms', 'warehouse', 'clients', 'management', 'settings', 'skus', 'assets',
  'crm', 'distribution', 'planograms', 'route_plans', 'visit_logs',
  'campaigns', 'leaderboard', 'notifications', 'sos', 'candidates',
  'learning', 'manpower', 'work_activity', 'audit', 'integrations',
  'hr',
];

function cacheGet(token: string): AuthRequest['user'] | null {
  const hit = authCache.get(token);
  if (!hit) return null;
  if (hit.expiresAt < Date.now()) {
    authCache.delete(token);
    return null;
  }
  return hit.user;
}

function cacheSet(token: string, user: AuthRequest['user'], jwtExpSec?: number) {
  if (authCache.size >= AUTH_CACHE_MAX) {
    // FIFO eviction — drop the oldest insertion order key
    const firstKey = authCache.keys().next().value;
    if (firstKey !== undefined) authCache.delete(firstKey);
  }
  const ttl = jwtExpSec
    ? Math.min(AUTH_CACHE_TTL_MS, jwtExpSec * 1000 - Date.now())
    : AUTH_CACHE_TTL_MS;
  if (ttl <= 0) return;
  authCache.set(token, { user, expiresAt: Date.now() + ttl });
}

const ORG_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Super-admin "Login as client": when a super_admin sends an X-Org-Id that
// differs from their own org, scope THIS request to that org (impersonation).
// Returns a CLONE so the token-keyed auth cache is never polluted — the cached
// entry always holds the real profile org. Gated strictly to super_admin; for
// every other role org always comes from the profile, so this is a no-op.
// Normal super-admin traffic sends their own org (X-Org-Id === own) → no-op.
export function maybeImpersonate(user: AuthRequest['user'], req: AuthRequest): AuthRequest['user'] {
  if (!user || (user as { role?: string }).role !== 'super_admin') return user;
  const raw = req.headers['x-org-id'];
  const target = Array.isArray(raw) ? raw[0] : raw;
  if (!target || !ORG_UUID_RE.test(target) || target === (user as { org_id?: string }).org_id) return user;
  // Only the named platform operators may act as another org. Any other super_admin (a tenant's own, or an account
  // that was promoted) has the header ignored; IMPERSONATE_OPERATOR_ONLY=off falls back to logging it only.
  if (!isPlatformOperator(user as { role?: string; email?: string; client_id?: string })) {
    const deny = enforcedUnlessOff('IMPERSONATE_OPERATOR_ONLY');
    logger.warn(`[authz-${deny ? 'deny' : 'shadow'}] non-operator super_admin ${(user as { id?: string }).id} acting as org ${target}`);
    if (deny) return user;
  }
  logger.info(`[Auth] super_admin acting as org ${target}`);
  // `acting_as_org` marks the clone as a request made on another org's behalf, so a module that must never run in that
  // state (HRMS holds personal data) can refuse it; the token-keyed cache entry never carries it.
  return { ...(user as object), org_id: target, acting_as_org: true } as unknown as AuthRequest['user'];
}

// Per-request memo of client_id → org_id for the scoped-viewer org-derive
// below, keyed by project so two projects can't share a client→org mapping.
const viewerClientOrgCache = new Map<string, Promise<string | null>>();
function lookupClientOrg(clientId: string): Promise<string | null> {
  const key = `${currentProjectKey()}:${clientId}`;
  const hit = viewerClientOrgCache.get(key);
  if (hit) return hit;
  const p = (async () => {
    try {
      const { data } = await adminClientFor(currentProjectKey())
        .from('clients').select('org_id').eq('id', clientId).maybeSingle();
      return ((data as { org_id?: string } | null)?.org_id) ?? null;
    } catch { return null; }
  })();
  viewerClientOrgCache.set(key, p);
  return p;
}

/**
 * Scoped cross-tenant VIEWER support for NON-super_admins.
 *
 * A user with users.viewer_org_ids may VIEW a fixed allow-list of other orgs —
 * and nothing else. When such a user carries an X-Client-Id whose client lives
 * in an allowed org (or their own home org), we repoint req.user.org_id to that
 * org so every downstream org scope (orgId(req), clientScope, scopeOwnOrg)
 * targets the viewed tenant; the strict X-Client-Id filter keeps real isolation
 * inside it. A client outside the allow-list is ignored (org unchanged → the
 * mismatched client id then yields no rows, so nothing leaks).
 *
 * We also CAP the viewer's enabled_modules to its role's permitted modules,
 * because a client_id-null user otherwise resolves to "all modules"
 * (entitlements.ts) and would sail past every requireModule() gate. With the cap
 * a Lead-Viewer role (permissions=['crm', 'crm_*']) is confined to CRM.
 *
 * No-op for anyone without viewer_org_ids, and for super_admin (which has its
 * own broader maybeImpersonate path). Returns a CLONE — never mutates the cached
 * profile object.
 */
async function maybeDeriveViewerOrg(user: AuthRequest['user'], req: AuthRequest): Promise<AuthRequest['user']> {
  const u = user as (AuthRequest['user'] & {
    viewer_org_ids?: string[]; role?: string; org_id?: string;
    role_permissions?: string[]; enabled_modules?: string[];
  }) | undefined;
  if (!u || u.role === 'super_admin') return user;
  const allow = Array.isArray(u.viewer_org_ids) ? u.viewer_org_ids : [];
  if (allow.length === 0) return user;

  // Cap modules to the viewer's role permissions (keeps requireModule gates
  // meaningful despite the client_id-null "all modules" default).
  const cappedModules = Array.isArray(u.role_permissions) && u.role_permissions.length > 0
    ? (u.enabled_modules || []).filter((m) => u.role_permissions!.includes(m))
    : u.enabled_modules;

  // Derive the viewed org from the picked client, if that client is in scope.
  let org = u.org_id as string;
  const raw = req.headers['x-client-id'];
  const clientId = Array.isArray(raw) ? raw[0] : raw;
  if (clientId && ORG_UUID_RE.test(clientId.trim())) {
    const clientOrg = await lookupClientOrg(clientId.trim());
    if (clientOrg && (clientOrg === u.org_id || allow.includes(clientOrg))) org = clientOrg;
  }

  if (org === u.org_id && cappedModules === u.enabled_modules) return user;
  return { ...(u as object), org_id: org, enabled_modules: cappedModules } as AuthRequest['user'];
}

import { pickCompany } from '../lib/companyPick';

/**
 * Resolve a user's effective org-role context as the UNION of their PRIMARY
 * role (users.org_role_id) and every ADDITIONAL role in the user_roles join
 * table.
 *
 * Multiple roles per user: a user may now hold several org_roles. Their module
 * access is the union of all roles' `permissions` (read) and `permissions_write`
 * sets, and the union of every role's `assigned_cities`. The PRIMARY role still
 * governs the DISPLAYED designation (`name`) and the `data_scope` — secondary
 * roles only ADD module permissions / city reach, they never change the user's
 * data-visibility scope. This keeps a single-role user's resolution byte-for-byte
 * identical to the pre-multi-role behaviour (the one role IS the primary).
 *
 * Returns the exact five fields both auth paths stamp onto req.user:
 *   role_assigned_cities, org_role_data_scope, org_role_name,
 *   role_permissions, role_permissions_write.
 * `permissions` / `permissions_write` stay undefined when NO role configured one
 * (NULL column), so rbac.ts's hasRoleGovernedPerms() legacy fallback is preserved.
 */
export async function resolveRoleContext(
  userId: string,
  primaryRoleId: string | null | undefined,
  client: typeof supabaseAdmin = supabaseAdmin,
): Promise<{
  role_assigned_cities: string[];
  org_role_data_scope: 'own' | 'team' | 'all';
  org_role_name?: string;
  role_permissions?: string[];
  role_permissions_write?: string[];
}> {
  const ctx = {
    role_assigned_cities: [] as string[],
    org_role_data_scope: 'all' as 'own' | 'team' | 'all',
    org_role_name: undefined as string | undefined,
    role_permissions: undefined as string[] | undefined,
    role_permissions_write: undefined as string[] | undefined,
  };

  // Collect the primary role id plus any additional role ids from user_roles.
  const roleIds: string[] = [];
  if (primaryRoleId) roleIds.push(primaryRoleId);
  try {
    const { data: extra } = await client.from('user_roles').select('org_role_id').eq('user_id', userId);
    for (const r of (extra ?? []) as Array<{ org_role_id: string }>) {
      if (r.org_role_id && !roleIds.includes(r.org_role_id)) roleIds.push(r.org_role_id);
    }
  } catch {
    // user_roles may not exist yet (pre-migration) — fall back to the primary role only.
  }

  if (roleIds.length === 0) return ctx;

  const { data: rows } = await client
    .from('org_roles')
    .select('id, name, assigned_cities, data_scope, permissions, permissions_write')
    .in('id', roleIds)
    .is('deleted_at', null);
  if (!rows || rows.length === 0) return ctx;

  const byId = new Map<string, any>();
  for (const r of rows as any[]) byId.set(r.id, r);

  // UNION module permissions + assigned cities across every role.
  const permSet = new Set<string>();
  const writeSet = new Set<string>();
  const citySet = new Set<string>();
  let anyPerms = false;
  let anyWrite = false;
  for (const r of rows as any[]) {
    if (Array.isArray(r.permissions)) { anyPerms = true; for (const p of r.permissions) if (p) permSet.add(p); }
    if (Array.isArray(r.permissions_write)) { anyWrite = true; for (const p of r.permissions_write) if (p) writeSet.add(p); }
    if (Array.isArray(r.assigned_cities)) for (const c of r.assigned_cities) if (c) citySet.add(c);
  }
  ctx.role_assigned_cities = Array.from(citySet);
  if (anyPerms) ctx.role_permissions = Array.from(permSet);
  if (anyWrite) ctx.role_permissions_write = Array.from(writeSet);

  // PRIMARY role governs the displayed designation + data scope (unchanged for
  // single-role users). Fall back to the first resolved role only when there is
  // no primary (an additional-only assignment — unusual but defensive).
  const primary = (primaryRoleId && byId.get(primaryRoleId)) || (rows as any[])[0];
  if (primary) {
    if (typeof primary.name === 'string') ctx.org_role_name = primary.name;
    if (primary.data_scope === 'own' || primary.data_scope === 'team') ctx.org_role_data_scope = primary.data_scope;
  }

  return ctx;
}

// Impersonation profile cache — keyed `impersonate:<project>:<targetId>`.
// Separate from the token-keyed authCache so an impersonated identity is
// NEVER written under the master's real token. Short TTL like authCache.
const impersonateCache = new Map<string, CachedAuth>();

/**
 * Build the full `req.user` context for an arbitrary user id — the same
 * shape requireAuth's cold path produces (profile + module permissions +
 * assigned city names + entitlements + org-role name/data_scope/permissions).
 * Used to load an IMPERSONATION TARGET. Returns null when the user is
 * missing or deactivated. Deliberately omits the demo-elevation and
 * act_org_id overlays — those are the master's own concerns, not the
 * target's.
 */
export async function buildUserContext(userId: string): Promise<AuthRequest['user'] | null> {
  const [profileRes, permsRes, citiesRes, companiesRes] = await Promise.all([
    supabaseAdmin
      .from('users')
      .select('id, org_id, client_id, name, email, mobile, role, zone_id, supervisor_id, fcm_token, is_active, is_read_only, viewer_org_ids, active_session_id, active_session_device, org_role_id')
      .eq('id', userId)
      .single(),
    supabaseAdmin.from('user_module_permissions').select('module_id').eq('user_id', userId),
    supabaseAdmin.from('user_city_assignments').select('city_id, cities!city_id(name)').eq('user_id', userId),
    supabaseAdmin.from('user_companies').select('client_id').eq('user_id', userId),
  ]);

  if (profileRes.error || !profileRes.data) return null;
  const profile = profileRes.data;
  if (!profile.is_active) return null;
  if (profile.role) profile.role = profile.role.toLowerCase();

  const entitlements = await resolveEntitlements({
    role: profile.role,
    clientId: profile.client_id,
    orgId: profile.org_id,
  });

  const userCityIds: string[] = [];
  const userCityNames: string[] = [];
  for (const row of (citiesRes.data || []) as Array<{ city_id: string; cities: { name?: string } | { name?: string }[] | null }>) {
    if (row.city_id) userCityIds.push(row.city_id);
    const rel = Array.isArray(row.cities) ? row.cities[0] : row.cities;
    if (rel?.name) userCityNames.push(rel.name);
  }

  // Union the primary role (users.org_role_id) with any additional roles in
  // user_roles. Single-role users resolve exactly as before.
  const roleCtx = await resolveRoleContext(userId, profile.org_role_id);
  const roleAssignedCities = roleCtx.role_assigned_cities;
  const orgRoleDataScope = roleCtx.org_role_data_scope;
  const orgRoleName = roleCtx.org_role_name;
  const rolePermissions = roleCtx.role_permissions;
  const rolePermissionsWrite = roleCtx.role_permissions_write;

  return {
    ...profile,
    permissions: permsRes.data?.map((p) => p.module_id) || [],
    company_client_ids: ((companiesRes.data || []) as Array<{ client_id: string }>).map((r) => r.client_id),
    assigned_cities: userCityIds,
    assigned_city_names: userCityNames,
    role_assigned_cities: roleAssignedCities,
    org_role_data_scope: orgRoleDataScope,
    org_role_name: orgRoleName,
    role_permissions: rolePermissions,
    role_permissions_write: rolePermissionsWrite,
    enabled_modules: entitlements.enabled_modules,
    enabled_packages: entitlements.enabled_packages,
    entitlements_strict: entitlements.strict === true,
  } as AuthRequest['user'];
}

/**
 * Master-admin USER impersonation overlay. When the REAL caller is the
 * platform master admin AND sends a valid `X-Impersonate-User-Id`, swap
 * `req.user` to that target's full context so the whole dashboard behaves
 * as them. Returns a NEW object (never mutates the cached master profile).
 * Fails closed to the master's own identity if the target can't be loaded.
 * Gated strictly on the real caller's email — a non-master sending the
 * header is a no-op.
 */
async function maybeImpersonateUser(user: AuthRequest['user'], req: AuthRequest): Promise<AuthRequest['user']> {
  if (!user || (user as { email?: string }).email?.toLowerCase() !== MASTER_ADMIN_EMAIL) return user;
  const raw = req.headers['x-impersonate-user-id'];
  const targetId = Array.isArray(raw) ? raw[0] : raw;
  if (!targetId || !ORG_UUID_RE.test(targetId) || targetId === (user as { id?: string }).id) return user;

  const cacheKey = `impersonate:${currentProjectKey()}:${targetId}`;
  // Small dedicated cache (mirrors authCache TTL semantics).
  const hit = impersonateCache.get(cacheKey);
  let target: AuthRequest['user'] | null = hit && hit.expiresAt >= Date.now() ? hit.user : null;
  if (!target) {
    target = await buildUserContext(targetId);
    if (!target) {
      logger.warn(`[Auth] master ${(user as { email?: string }).email} tried to impersonate missing/inactive user ${targetId}`);
      return user; // fail closed to the master's own identity
    }
    impersonateCache.set(cacheKey, { user: target, expiresAt: Date.now() + AUTH_CACHE_TTL_MS });
  }

  logger.info(`[Auth] master ${(user as { id?: string }).id} impersonating user ${targetId}`);
  return {
    ...(target as object),
    impersonated_by: {
      id: (user as { id?: string }).id,
      email: (user as { email?: string }).email,
    },
  } as unknown as AuthRequest['user'];
}

/** Invalidate every cached profile for a user — call this on role/permission changes. */
export function invalidateAuthCache(predicate?: (u: AuthRequest['user']) => boolean) {
  if (!predicate) { authCache.clear(); return; }
  for (const [token, entry] of authCache) {
    if (predicate(entry.user)) authCache.delete(token);
  }
}

// Token verification — three paths in order of preference, all scoped to the
// CURRENT request's Supabase project (resolved from AsyncLocalStorage):
//   1. Asymmetric (RS256/ES256) via the project's JWKS — modern Signing Keys.
//   2. Symmetric HS256 via the project's legacy shared secret.
//      (Both are configured per project in lib/projects from {,KINEMATIC_}
//       DATA_API_JWKS_URL / DATA_API_JWT_SECRET; jose caches + rotates JWKS.)
//   3. Network fallback to supabaseAdmin.auth.getUser for the current project —
//      if local verify is unavailable OR rejects. Slower but always correct,
//      and supabaseAdmin already points at the current project's gotrue.
// A token minted by one project will NOT verify against another project's
// keys, so cross-project token confusion fails closed.
// Sentinel: we could not tell whether the token is valid (GoTrue unreachable / 5xx / rate-limited). Callers answer
// 503 — NOT 401 — so the mobile apps keep the session instead of treating a server blip as a dead token.
const AUTH_UNAVAILABLE = Symbol('AUTH_UNAVAILABLE');

async function verifyToken(token: string): Promise<{ sub: string; exp?: number; email?: string; act_org_id?: string; ro?: boolean } | null | typeof AUTH_UNAVAILABLE> {
  const projectKey = currentProjectKey();

  // 1 + 2. Local verification against this project's keys.
  const result = await verifyProjectToken(projectKey, token);
  if (result?.payload?.sub) {
    const p = result.payload as { email?: string; act?: boolean; act_org_id?: string; ro?: boolean };
    return {
      sub: result.payload.sub,
      exp: result.payload.exp,
      email: p.email,
      // Super-admin "Login as client" impersonation claim (minted by
      // POST /clients/:id/impersonate, signed with this project's HS256 secret).
      act_org_id: p.act === true && typeof p.act_org_id === 'string' ? p.act_org_id : undefined,
      // Master-admin READ-ONLY user mirror claim (minted by
      // POST /auth/impersonate/start). Forces a look-but-don't-touch session.
      ro: p.ro === true ? true : undefined,
    };
  }

  // 3. Network fallback (slow but always correct), against this project's gotrue.
  try {
    const { data, error } = await supabaseAdmin.auth.getUser(token);
    if (error) return classifyAuthError(error) === 'unavailable' ? AUTH_UNAVAILABLE : null;
    if (!data?.user) return null;
    return { sub: data.user.id, email: data.user.email ?? undefined };
  } catch (e: any) {
    logger.error(`[Auth] supabase.auth.getUser exception: ${e.message}`);
    return AUTH_UNAVAILABLE;
  }
}

function authUnavailable(res: Response, why: string) {
  logger.warn(`[Auth] ${why} — answering 503 so clients keep their session`);
  return res.status(503).set('Retry-After', '5').json({
    success: false,
    error: 'Sign-in service is temporarily unavailable. Please retry.',
    code: 'AUTH_UNAVAILABLE',
  });
}

/**
 * Single-device login enforcement (mobile only).
 *
 * Mobile clients identify themselves via the X-Kinematic-Platform header
 * ("android" or "ios"). On a mobile request, if the user row has an
 * active_session_id set, the request's X-Session-Id header must match.
 * Mismatch → 401 with `code: 'DEVICE_REPLACED'`, telling the mobile to
 * clear local credentials and force-logout.
 *
 * Returns true if the request should be REJECTED (handler will send 401).
 * Returns false when the request is allowed to continue (no enforcement,
 * or session matches).
 *
 * Three scenarios that fall through (no rejection):
 *   - Non-mobile platform (web dashboard, server-to-server): not enforced.
 *   - User has never logged in via the new build (active_session_id IS NULL).
 *   - User has logged out (clear_user_session set active_session_id to NULL).
 */
// Clients that deliberately share logins across reps, or run one account on
// several devices (e.g. Rajkamal's field team on a handful of shared accounts).
// For these, single-active-session enforcement is disabled so a second login
// doesn't instantly kick the other device with DEVICE_REPLACED (which the apps
// treat as a hard logout). Every other tenant keeps one-device security.
// Override via MULTI_SESSION_CLIENT_IDS (comma-separated client UUIDs); defaults
// to Rajkamal Jewellers.
const MULTI_SESSION_CLIENT_IDS = new Set(
  (process.env.MULTI_SESSION_CLIENT_IDS || '0490f34d-d9a3-4f39-99e2-8f3adba8c583')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
);

function rejectIfStaleSession(req: AuthRequest, res: Response, user: AuthRequest['user']): boolean {
  const platform = String(req.headers['x-kinematic-platform'] || '').toLowerCase();
  if (platform !== 'android' && platform !== 'ios') return false;

  // Multi-session clients (shared accounts) are exempt — never kick the device.
  const clientId = String((user as any)?.client_id || '').toLowerCase();
  if (clientId && MULTI_SESSION_CLIENT_IDS.has(clientId)) return false;

  const activeSessionId = (user as any)?.active_session_id as string | null | undefined;
  if (!activeSessionId) return false;

  const headerSessionId = String(req.headers['x-session-id'] || '').trim();
  if (headerSessionId && headerSessionId === activeSessionId) return false;

  // A request that carries NO session id is not evidence that another device took over — it is a client that holds no
  // id: a build whose reset-password / login response never delivered one (the iOS reset flow never sent the
  // platform header, so the server could not issue it one, while users.active_session_id still held the id of an
  // earlier login because iOS sign-out never calls /auth/logout), or one that lost it. Treating that as
  // DEVICE_REPLACED force-logged the user out the moment they opened the app after a password reset.
  // The check protects against a DIFFERENT id (a newer login elsewhere); omitting the platform header already bypasses
  // enforcement entirely, so rejecting the missing-id case bought no security, only false sign-outs.
  if (!headerSessionId) {
    logger.info(`[Auth] mobile request without X-Session-Id allowed user=${(user as any)?.id} platform=${platform}`);
    return false;
  }

  // Mismatch — a newer login took over: kick the device.
  logger.warn(`[Auth] DEVICE_REPLACED user=${(user as any)?.id} platform=${platform} reason=mismatch`);
  // Also nuke this user from the auth cache
  // so the next request (from any device using the same cached entry)
  // re-fetches a fresh profile instead of hitting the same stale row.
  invalidateAuthCache((u) => u?.id === user?.id);

  const deviceLabel = (user as any)?.active_session_device || 'another device';
  res.status(401).json({
    success: false,
    error: 'DEVICE_REPLACED',
    code: 'DEVICE_REPLACED',
    message: `Your account was just signed in on ${deviceLabel}. This device has been signed out.`,
    device: deviceLabel,
  });
  return true;
}

// Express 4 does not catch a rejected async middleware: an unexpected throw (a DB/network error in the profile,
// entitlement or client lookups below) left the request hanging until the client timed out. Answer 503 instead.
export async function requireAuth(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    await authenticate(req, res, next);
  } catch (e) {
    logger.error(`[Auth] requireAuth failed unexpectedly: ${(e as Error)?.message || e}`);
    if (!res.headersSent) authUnavailable(res, 'unexpected auth error');
  }
}

async function authenticate(req: AuthRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    return unauthorized(res, 'Missing or invalid Authorization header');
  }

  const token = authHeader.split(' ')[1].replace(/['"]+/g, '').trim();

  // --- DEMO TOKEN BYPASS ---
  // A signed, expiring demo session (lib/demoSession) or, while DEMO_MODE=on, the legacy fixed token.
  const isLegacyDemo = DEMO_MODE_ENABLED && token === 'demo-token-jwt-placeholder';
  if (isLegacyDemo || verifyDemoSession(token)) {
    if (isLegacyDemo) logger.warn(`[Auth] Legacy fixed demo token accepted from ${req.ip} (deprecated: use /auth/demo-session)`);
    req.user = {
      id: DEMO_USER_ID,
      org_id: DEMO_ORG_ID,
      client_id: null,
      name: 'Demo Admin',
      email: DEMO_EMAIL,
      role: 'super_admin',
      is_active: true,
      permissions: DEMO_PERMISSIONS,
      assigned_cities: [],
      // Demo super_admin sees every module/package (resolveEntitlements bypasses).
      enabled_modules: [],
      enabled_packages: []
    } as any;
    req.accessToken = token;
    return next();
  }

  // Cache key is scoped by project so two projects' tokens (which are signed
  // by different keys and never collide anyway) can never share a profile.
  const cacheKey = `${currentProjectKey()}:${token}`;

  // Hot path — cache hit avoids both JWT verification AND profile lookup.
  const cached = cacheGet(cacheKey);
  if (cached) {
    if (rejectIfStaleSession(req, res, cached)) return;
    req.user = pickCompany(await maybeImpersonateUser(await maybeDeriveViewerOrg(maybeImpersonate(cached, req), req), req), req.headers['x-client-id']);
    req.accessToken = token;
    return next();
  }

  const verified = await verifyToken(token);
  if (verified === AUTH_UNAVAILABLE) return authUnavailable(res, 'token verification unavailable');
  if (!verified) return unauthorized(res, 'Invalid or expired token');

  // Cold path — fetch profile + permissions + cities in parallel (was sequential).
  // The cities join also resolves the city NAME because downstream RBAC
  // filters CRM records by name (crm_leads.city/contacts.city are text columns).
  const [profileRes, permsRes, citiesRes, companiesRes] = await Promise.all([
    supabaseAdmin
      .from('users')
      .select('id, org_id, client_id, name, email, mobile, role, zone_id, supervisor_id, fcm_token, is_active, is_read_only, viewer_org_ids, active_session_id, active_session_device, org_role_id')
      .eq('id', verified.sub)
      .single(),
    supabaseAdmin.from('user_module_permissions').select('module_id').eq('user_id', verified.sub),
    supabaseAdmin.from('user_city_assignments').select('city_id, cities!city_id(name)').eq('user_id', verified.sub),
    supabaseAdmin.from('user_companies').select('client_id').eq('user_id', verified.sub),
  ]);

  if (profileRes.error || !profileRes.data) {
    logger.error(`[Auth] Profile lookup failed for ${verified.sub}: ${profileRes.error?.message || 'not found'}`);
    // PGRST116 = "0 rows" from .single(): the user really has no profile -> 401. ANY other error (network,
    // pool exhaustion, PostgREST 5xx) says nothing about the user and used to be reported as 401 too, which the
    // apps handle as an expired session.
    if (profileRes.error && profileRes.error.code !== 'PGRST116') return authUnavailable(res, 'profile lookup failed');
    return unauthorized(res, 'User profile not found');
  }

  const profile = profileRes.data;
  if (!profile.is_active) return forbidden(res, 'Account is deactivated');

  if (profile.role) profile.role = profile.role.toLowerCase();

  // --- DEMO EMAIL ELEVATION ---
  // The dashboard already short-circuits demo@kinematic.com on the client and
  // never hits the network — but a few endpoints (live-tracking, admin form
  // submissions) bypass the client mock and call us directly. When they do,
  // we still need isDemo() to be true so the demo middleware serves fixtures
  // instead of querying the empty demo-org rows. Promote to the same payload
  // the placeholder-token bypass produces above.
  const callerEmail = (verified.email || profile.email || '').toLowerCase();
  const isDemoEmail = DEMO_MODE_ENABLED && callerEmail === DEMO_EMAIL;
  if (isDemoEmail) {
    profile.org_id = DEMO_ORG_ID;
    profile.role = 'super_admin';
    logger.info(`[Auth] Demo email elevation applied for ${callerEmail} (sub=${verified.sub})`);
  }

  // Super-admin "Login as client": the impersonation token carries act_org_id.
  // Scope this whole session to that org so data + entitlements resolve there.
  // Gated to super_admin; the token is minted only by the super-admin-only
  // /clients/:id/impersonate endpoint and signed with the project secret. The
  // result is cached under the (unique) impersonation token, so the real
  // token's cached identity is never affected.
  if (verified.act_org_id && profile.role === 'super_admin') {
    logger.info(`[Auth] super_admin ${profile.id} impersonating org ${verified.act_org_id}`);
    profile.org_id = verified.act_org_id;
  }

  // Master-admin READ-ONLY user mirror: the token minted by
  // /auth/impersonate/start carries `ro:true`. Its identity IS the target user
  // (an EXACT mirror of their dashboard), but we force the session read-only so
  // the readOnlyGuard mounted on the V1 catch-all blocks every write. The
  // target's own users.is_read_only is almost always false — this override is
  // what makes "view as user" look-but-don't-touch. It does NOT change what the
  // target can SEE, only what this session can change.
  if (verified.ro) {
    profile.is_read_only = true;
    // Non-persisted marker: this session is a read-only impersonation MIRROR
    // (distinct from a standalone read-only "Lead Viewer" account). The /auth
    // session routes bypass the V1 readOnlyGuard, so the /auth/me + change-
    // password controllers use this flag to stop the mirror mutating the
    // TARGET's own account. It never blocks a genuine read-only account.
    (profile as { impersonation_read_only?: boolean }).impersonation_read_only = true;
  }

  // Client-level gate (mirrors the /auth/login check): block a user whose
  // client has been deactivated or whose trial has ended — so an
  // already-issued session is cut on its next request, not just new logins.
  // Exempt super_admins and users with no client_id (platform/org operators).
  if (profile.role !== 'super_admin') {
    const clientAccess = await checkClientAccess(profile.client_id);
    if (clientAccess.blocked) {
      logger.warn(`[Auth] Access blocked for user ${profile.id}: client ${profile.client_id} ${clientAccess.reason}`);
      return forbidden(res, clientAccess.message);
    }
  }

  const entitlements = await resolveEntitlements({
    role: profile.role,
    clientId: profile.client_id,
    orgId: profile.org_id,
  });

  // City NAMES from the user_city_assignments join — used by CRM list
  // queries because crm_leads.city / crm_contacts.city are TEXT (names).
  const userCityIds: string[] = [];
  const userCityNames: string[] = [];
  for (const row of (citiesRes.data || []) as Array<{ city_id: string; cities: { name?: string } | { name?: string }[] | null }>) {
    if (row.city_id) userCityIds.push(row.city_id);
    const rel = Array.isArray(row.cities) ? row.cities[0] : row.cities;
    if (rel?.name) userCityNames.push(rel.name);
  }

  // The hierarchy role caps the user's city access — load its assigned_cities
  // (text[] of names) so getEffectiveCityNames() can intersect them with the
  // user's own list. Skipped when the user has no hierarchy role attached.
  // Also fetches `data_scope` (own | team | all) which drives per-user
  // visibility filters on activities — see activityVisibilityScope() in
  // crm.routes.ts. Most tenants run users at system_role=sub_admin
  // regardless of their actual seniority, so the system-role check
  // alone isn't enough to scope frontline reps to their own data.
  // org_roles.permissions (read) / permissions_write are the source of truth the
  // Roles UI configures. We load them so requireModuleAccess() can gate reads vs
  // writes per module instead of relying on the looser client-entitlement check.
  // A user may hold MULTIPLE roles (primary users.org_role_id + additional rows
  // in user_roles); resolveRoleContext unions their module permissions and
  // assigned cities. The primary role still drives name + data_scope, so a
  // single-role user resolves exactly as before.
  const roleCtx = await resolveRoleContext(verified.sub, profile.org_role_id);
  const roleAssignedCities = roleCtx.role_assigned_cities;
  const orgRoleDataScope = roleCtx.org_role_data_scope;
  const orgRoleName = roleCtx.org_role_name;
  const rolePermissions = roleCtx.role_permissions;
  const rolePermissionsWrite = roleCtx.role_permissions_write;

  const user = {
    ...profile,
    permissions: isDemoEmail ? DEMO_PERMISSIONS : (permsRes.data?.map(p => p.module_id) || []),
    company_client_ids: ((companiesRes.data || []) as Array<{ client_id: string }>).map((r) => r.client_id),
    assigned_cities: userCityIds,
    assigned_city_names: userCityNames,
    role_assigned_cities: roleAssignedCities,
    org_role_data_scope: orgRoleDataScope,
    org_role_name: orgRoleName,
    role_permissions: rolePermissions,
    role_permissions_write: rolePermissionsWrite,
    enabled_modules: entitlements.enabled_modules,
    enabled_packages: entitlements.enabled_packages,
    entitlements_strict: entitlements.strict === true,
  } as AuthRequest['user'];

  // Session check happens AFTER we have the fresh profile (with the
  // current active_session_id straight from the DB). Cached entries hit
  // the same check above against the cached value — which is invalidated
  // on every session rotation via invalidateAuthCache(), so cache hits
  // can't ride a stale session_id past this gate.
  if (rejectIfStaleSession(req, res, user)) return;

  cacheSet(cacheKey, user, verified.exp);
  req.user = pickCompany(await maybeImpersonateUser(await maybeDeriveViewerOrg(maybeImpersonate(user, req), req), req), req.headers['x-client-id']);
  req.accessToken = token;
  next();
}

export function requireRole(...roles: UserRole[]) {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (isDemo(req.user)) return next();
    const userRole = req.user.role?.toLowerCase();
    const allowedRoles = roles.map(r => r.toLowerCase());
    
    if (!allowedRoles.includes(userRole)) {
      return forbidden(res, `Requires one of: ${roles.join(', ')}`);
    }
    next();
  };
}

// Roles that may see a team (not just themselves). Exported so handlers that are
// open to every authenticated user but widen the scope for managers (e.g. the
// attendance summary) use the SAME list as requireSupervisorOrAbove.
export const SUPERVISOR_OR_ABOVE_ROLES: UserRole[] = ['super_admin', 'admin', 'main_admin', 'sub_admin', 'client', 'city_manager', 'supervisor'];

export function requireSupervisorOrAbove(req: AuthRequest, res: Response, next: NextFunction) {
  return requireRole(...SUPERVISOR_OR_ABOVE_ROLES)(req, res, next);
}

export function requireAdminOrAbove(req: AuthRequest, res: Response, next: NextFunction) {
  return requireRole('super_admin', 'admin', 'main_admin', 'client', 'city_manager')(req, res, next);
}

// The single "tenant admin" predicate — a user who may VIEW and EDIT every
// record in their tenant (reports / leads / activities) regardless of who
// created or owns it. Collapses the historically-divergent admin role lists
// (leads edit was system-tier only, activities used a wider set) into one rule
// so "an admin can edit everything" means the same thing everywhere.
// super_admin/admin/main_admin/sub_admin are system-tier; `client` is the
// per-tenant owner account (e.g. the Spark & Ray admin); city_manager runs a
// city. Deeper data_scope='own' / hierarchy limits still apply where enforced.
export const TENANT_ADMIN_ROLES: UserRole[] = ['super_admin', 'admin', 'main_admin', 'sub_admin', 'client', 'city_manager'];
export function isTenantAdmin(user: { role?: string | null } | null | undefined): boolean {
  const r = (user?.role ?? '').toLowerCase();
  return (TENANT_ADMIN_ROLES as string[]).includes(r);
}

/**
 * Why a user may not use a module, or null when they may. Shared by requireModule and
 * requireAnyModule so both apply exactly the same entitlement + RBAC rules.
 */
export function moduleRefusal(user: NonNullable<AuthRequest['user']>, moduleName: string): string | null {
  const role = user.role?.toLowerCase();
  const permissions = user.permissions || [];
  const entitlements = user.enabled_modules || [];

  if (role === 'super_admin') return null;
  // Entitlement gate: client must have purchased/been-granted the module. A strict list is complete, so an empty
  // one denies too (Client Management ticks are the whole story).
  if ((entitlements.length > 0 || user.entitlements_strict === true) && !entitlements.includes(moduleName)) {
    return `Module not enabled for your account: ${moduleName}`;
  }
  // Per-user RBAC inside a client: legacy permissions array still respected.
  if (permissions.includes(moduleName)) return null;
  // If no per-user permissions exist (admin/main_admin defaults), entitlement is sufficient.
  if (entitlements.includes(moduleName)) return null;

  return `Unauthorized: Missing ${moduleName} module`;
}

export function requireModule(moduleName: string) {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user) return unauthorized(res);
    const why = moduleRefusal(req.user, moduleName);
    return why ? forbidden(res, why) : next();
  };
}

/** Passes when ANY of the modules is allowed (products belong to both 'skus' and 'distribution_pricing'). */
export function requireAnyModule(moduleNames: string[]) {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user) return unauthorized(res);
    const reasons = moduleNames.map(m => moduleRefusal(req.user!, m));
    return reasons.some(r => r === null) ? next() : forbidden(res, reasons[0] ?? 'Forbidden');
  };
}
