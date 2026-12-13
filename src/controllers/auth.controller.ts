import { Request, Response } from 'express';
import { z } from 'zod';
import { supabase, supabaseAdmin, getUserClient } from '../lib/supabase';
import { AuthRequest } from '../types';
import { mintDemoSession, demoSessionsEnabled } from '../lib/demoSession';
import { ok, created, badRequest, unauthorized, forbidden, serverError, isDemo } from '../utils';
import { asyncHandler } from '../utils/asyncHandler';
import { logger } from '../lib/logger';
import { DEMO_ORG_ID, DEMO_USER_ID } from '../utils/demoData';
import { resolveEntitlements } from '../lib/entitlements';
import { deriveAppUi } from '../lib/appItems';
import { invalidateAuthCache } from '../middleware/auth';
import { resolveProjectForEmailAsync, currentProjectKey, listProjectKeys, anonClientFor, runWithProject, adminClientFor } from '../lib/projects';
import { performRefresh, forgetRefreshReplay } from '../lib/authRefresh';
import { rotateDeviceSession, buildDeviceLabel } from '../lib/deviceSession';
import { checkClientAccess } from '../lib/clientAccess';
import { canAccessDashboard } from '../lib/dashboardAccess';
import * as passwordReset from '../services/auth/passwordReset.service';
import { SSO_PROVIDERS, isSsoProvider, isSsoProjectAllowed, isSsoProviderEnabled, buildSsoAuthorizeUrl } from '../lib/sso';
import { normalizeLoginIdentifier } from '../utils/loginIdentifier';

// GET /api/v1/auth/project-for-email?email=...
// Pre-login lookup so the web dashboard (single URL, multiple Supabase
// projects) can stamp the correct X-Kinematic-Project header on the login
// request. Data-driven: routes to whichever project's users table holds the
// email (the org the user actually lives in), not a hardcoded domain. No auth
// required; unknown emails resolve to the default project, so it's safe to call.
export const projectForEmail = asyncHandler<Request>(async (req, res) => {
  const email = String((req.query.email as string) || '').trim();
  return ok(res, { project: await resolveProjectForEmailAsync(email) });
});

const loginSchema = z.object({
  // Accept either email or mobile number (or mobile@kinematic.app constructed by app).
  // Normalised first: a phone keyboard slips a space after the full stop
  // ("name@gmail. com") or on either end, and GoTrue then answers "Invalid
  // login credentials", which reads to the rep as a wrong password.
  email: z.string().min(6).transform(normalizeLoginIdentifier),
  password: z.string().min(6),
  fcm_token: z.string().optional(),
  device_id: z.string().optional(),
  // Mobile-only device metadata used for the single-device-login feature.
  // The triple is stitched into a human-readable label stored on
  // users.active_session_device so the kicked device sees a friendly
  // "Your account was signed in on Realme 12 Pro" message.
  device_model: z.string().optional(),
  device_brand: z.string().optional(),
  os_version: z.string().optional(),
  platform: z.enum(['android', 'ios', 'web']).optional(),
});

const refreshSchema = z.object({
  refresh_token: z.string().min(1),
});

function headerStr(req: Request, name: string): string | undefined {
  const v = req.headers[name];
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === 'string' && s.trim() ? s.trim() : undefined;
}

// Default FE location-ping cadence in seconds. Used when org_settings has
// no override row for the requesting user's org. 600s = 10 min, which
// matches the LocationTrackingService default on Android.
const DEFAULT_LOCATION_PING_INTERVAL_SECONDS = 600;

async function getLocationPingIntervalSeconds(orgId: string | null | undefined): Promise<number> {
  if (!orgId) return DEFAULT_LOCATION_PING_INTERVAL_SECONDS;
  const { data } = await supabaseAdmin
    .from('org_settings')
    .select('value')
    .eq('org_id', orgId)
    .eq('key', 'location_ping_interval_seconds')
    .maybeSingle();
  // org_settings.value is a JSONB column; the seed stores it as a bare
  // number (e.g. 600), but historically some keys have been stored as
  // { value: 600 } objects. Accept both shapes.
  const raw = (data as any)?.value;
  if (typeof raw === 'number' && raw > 0) return raw;
  if (raw && typeof raw === 'object' && typeof raw.value === 'number' && raw.value > 0) return raw.value;
  return DEFAULT_LOCATION_PING_INTERVAL_SECONDS;
}

// Resolves the org's B2B/B2C mode so mobile + dashboard can hide irrelevant
// input fields. crm_settings is now keyed by (org_id, client_id) — prefer
// the user's own per-client row, fall back to the org-default row, then to
// 'both' when neither exists. Without this fallback chain, a user pinned
// to a client whose row hasn't been saved yet would always see 'both'.
type BusinessType = 'b2b' | 'b2c' | 'both';
async function getCrmBusinessType(orgId: string | null | undefined, clientId: string | null | undefined): Promise<BusinessType> {
  if (!orgId) return 'both';
  if (clientId) {
    const { data } = await supabaseAdmin
      .from('crm_settings')
      .select('business_type')
      .eq('org_id', orgId).eq('client_id', clientId)
      .maybeSingle();
    const v = (data as any)?.business_type;
    if (v === 'b2b' || v === 'b2c' || v === 'both') return v;
  }
  const { data } = await supabaseAdmin
    .from('crm_settings')
    .select('business_type')
    .eq('org_id', orgId).is('client_id', null)
    .maybeSingle();
  const v = (data as any)?.business_type;
  return v === 'b2b' || v === 'b2c' || v === 'both' ? v : 'both';
}

// Per-client app-UI customization set from Client Management: which side-menu
// items, bottom tabs and CRM-More destinations are shown/hidden in the mobile
// apps. Stored on clients.settings.app_ui and surfaced here (and on login) so
// the apps drive their nav from it — falling back to their built-in default
// gate for any id not present, so absent config = today's behavior.
async function getClientAppUiConfig(clientId: string | null | undefined): Promise<Record<string, unknown>> {
  if (!clientId) return {};
  try {
    const { data } = await supabaseAdmin
      .from('clients')
      .select('settings')
      .eq('id', clientId)
      .maybeSingle();
    const settings = (data as any)?.settings;
    const cfg = settings && typeof settings === 'object' ? (settings as any).app_ui : null;
    return cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {};
  } catch { return {}; }
}

// ── SSO (Phase 4 of the integrations plan) ──────────────────────────────
// Scope for this first cut: WEB DASHBOARD ONLY (mobile stays password-only
// — see the plan's open questions) and, per CLAUDE.md's default-tenant
// rule, the `kinematic` project only (see lib/sso.ts). Flow:
//   1. GET  /auth/sso/:provider/start    → 302 to this project's own GoTrue
//      /authorize, which runs the OAuth dance itself.
//   2. GoTrue redirects the BROWSER (not us) to the dashboard's
//      /login/sso-callback with the session in the URL fragment — a
//      fragment never reaches a server, hence the dashboard page reads it
//      client-side and POSTs the access_token here.
//   3. POST /auth/sso/:provider/complete verifies that token against the
//      SAME project's GoTrue, matches the email against an EXISTING users
//      row (no auto-create — an admin must invite the user first), and
//      returns the same login payload shape /auth/login does.

// GET /api/v1/auth/sso/providers?project=kinematic
export const ssoProviders = asyncHandler<Request>(async (req, res) => {
  const project = String(req.query.project || '').trim().toLowerCase() || 'kinematic';
  const data: Record<string, boolean> = {};
  for (const p of SSO_PROVIDERS) data[p] = isSsoProviderEnabled(project, p);
  return ok(res, data);
});

// GET /api/v1/auth/sso/:provider/start?project=kinematic
export const ssoStart = (req: Request, res: Response) => {
  const provider = String(req.params.provider || '').toLowerCase();
  const project = String(req.query.project || '').trim().toLowerCase() || 'kinematic';
  const dashUrl = process.env.DASHBOARD_URL || 'http://localhost:3000';
  const loginUrl = `${dashUrl.replace(/\/$/, '')}/login`;
  if (!isSsoProvider(provider) || !isSsoProviderEnabled(project, provider)) {
    return res.redirect(`${loginUrl}?sso_error=not_enabled`);
  }
  return res.redirect(buildSsoAuthorizeUrl(project, provider, dashUrl));
};

const ssoCompleteSchema = z.object({
  access_token: z.string().min(10),
  refresh_token: z.string().optional(),
  expires_at: z.number().optional(),
});

// POST /api/v1/auth/sso/:provider/complete?project=kinematic
export const ssoComplete = asyncHandler<Request>(async (req, res) => {
  const provider = String(req.params.provider || '').toLowerCase();
  const project = String(req.query.project || (req.body as { project?: unknown })?.project || '').trim().toLowerCase() || 'kinematic';
  if (!isSsoProvider(provider) || !isSsoProjectAllowed(project) || !isSsoProviderEnabled(project, provider)) {
    return forbidden(res, 'SSO is not enabled for this provider/tenant.');
  }
  const body = ssoCompleteSchema.safeParse(req.body);
  if (!body.success) return badRequest(res, 'Validation failed', body.error.errors);

  return runWithProject(project, async () => {
    const admin = adminClientFor(project);
    const { data: gtUser, error: gtErr } = await admin.auth.getUser(body.data.access_token);
    if (gtErr || !gtUser?.user?.email) {
      return unauthorized(res, 'Invalid SSO session. Please try signing in again.');
    }
    const email = gtUser.user.email.toLowerCase();

    // No auto-create: an admin must have already invited this email, per the
    // plan's provisioning rule. Soft-deleted rows don't count as an account.
    const { data: userProfile, error: profileError } = await admin
      .from('users')
      .select('id, org_id, client_id, name, email, role, is_active, is_read_only, must_change_password, org_role_id, organisations!org_id(name)')
      .eq('email', email)
      .is('deleted_at', null)
      .maybeSingle();

    if (profileError || !userProfile) {
      logger.warn(`[Auth] SSO login via ${provider} for ${email} — no matching account in project ${project}`);
      return res.status(403).json({
        success: false,
        error: `No Kinematic account found for ${email}. Ask your admin to invite you first.`,
        code: 'SSO_NO_ACCOUNT',
      });
    }
    if (!userProfile.is_active) return unauthorized(res, 'Account is deactivated. Contact your admin.');

    if (userProfile.role !== 'super_admin') {
      const clientAccess = await checkClientAccess(userProfile.client_id);
      if (clientAccess.blocked) {
        return res.status(403).json({
          success: false,
          error: clientAccess.message,
          code: clientAccess.reason === 'trial_ended' ? 'TRIAL_ENDED' : 'CLIENT_INACTIVE',
        });
      }
    }

    const { data: permsData } = await admin.from('user_module_permissions').select('module_id').eq('user_id', userProfile.id);
    let permissions = permsData?.map((p) => p.module_id) || [];
    let orgRoleDataScope: string | null = null;
    let orgRoleName: string | null = null;
    if (userProfile.org_role_id) {
      const { data: roleRow } = await admin.from('org_roles').select('permissions, data_scope, name').eq('id', userProfile.org_role_id).single();
      if (Array.isArray(roleRow?.permissions)) permissions = (roleRow!.permissions as string[]).filter(Boolean);
      orgRoleDataScope = (roleRow as { data_scope?: string | null } | null)?.data_scope ?? null;
      orgRoleName = (roleRow as { name?: string | null } | null)?.name ?? null;
    }

    const { data: cityRows } = await admin.from('user_city_assignments').select('cities!city_id(name)').eq('user_id', userProfile.id);
    const assignedCityNames = ((cityRows || []) as Array<{ cities: { name?: string } | { name?: string }[] | null }>)
      .map((row) => (Array.isArray(row.cities) ? row.cities[0] : row.cities)?.name)
      .filter((n): n is string => !!n);

    const entitlements = await resolveEntitlements({ role: userProfile.role, clientId: userProfile.client_id, orgId: userProfile.org_id });
    const locationPingIntervalSeconds = await getLocationPingIntervalSeconds(userProfile.org_id);
    const businessType = await getCrmBusinessType(userProfile.org_id, userProfile.client_id);
    const appUiConfig = deriveAppUi(await getClientAppUiConfig(userProfile.client_id), entitlements);

    logger.info(`[Auth] SSO login via ${provider} for ${email} (project=${project})`);

    return ok(res, {
      access_token: body.data.access_token,
      refresh_token: body.data.refresh_token ?? null,
      expires_at: body.data.expires_at ?? null,
      session_id: null,
      user: {
        ...userProfile,
        org_name: (userProfile as { organisations?: { name?: string } | null }).organisations?.name ?? null,
        permissions,
        assigned_city_names: assignedCityNames,
        enabled_modules: entitlements.enabled_modules,
        enabled_packages: entitlements.enabled_packages,
        entitlements_strict: entitlements.strict === true,
        location_ping_interval_seconds: locationPingIntervalSeconds,
        business_type: businessType,
        app_ui_config: appUiConfig,
        org_role_data_scope: orgRoleDataScope,
        org_role_name: orgRoleName,
        active_session_id: null,
        sso_provider: provider,
      },
    });
  });
});

// The demo account's profile, shared by the demo branch of /login and /demo-session.
const demoUser = () => ({
  id: DEMO_USER_ID,
  org_id: DEMO_ORG_ID,
  client_id: null,
  name: 'Demo Admin',
  email: 'demo@kinematic.com',
  role: 'super_admin',
  is_active: true,
  business_type: 'both',
  permissions: [
    'dashboard', 'analytics', 'users', 'attendance', 'zones', 'inventory',
    'form_builder', 'reports', 'broadcast', 'broadcasts', 'grievances',
    'wms', 'warehouse', 'clients', 'management', 'settings', 'skus', 'assets',
    'crm', 'distribution', 'planograms', 'route_plans', 'visit_logs',
    'campaigns', 'leaderboard', 'notifications', 'sos', 'candidates',
    'learning', 'manpower', 'work_activity', 'audit', 'integrations',
    'hr',
    // FFM Reports hub — new module so the dashboard nav surfaces
    // /dashboard/ffm-reports for the demo account.
    'ffm_reports',
  ]
});

// POST /api/v1/auth/demo-session
// The public demo login: no credentials, a signed token that expires (DEMO_SESSION_TTL_S).
// 404 when demo sessions are off, so the route reveals nothing in a production without DEMO_MODE.
export const demoSession = asyncHandler<Request>(async (_req, res) => {
  const session = demoSessionsEnabled() ? mintDemoSession() : null;
  if (!session) return res.status(404).json({ success: false, error: 'Not found' });
  return ok(res, { ...session, user: demoUser() });
});

// POST /api/v1/auth/login
export const login = asyncHandler<Request>(async (req, res) => {
  const body = loginSchema.safeParse(req.body);
  if (!body.success) return badRequest(res, 'Validation failed', body.error.errors);

  let { email, password, fcm_token, device_id, device_model, device_brand, os_version, platform } = body.data;

  // Mobile platform is inferred from the explicit `platform` field OR the
  // X-Kinematic-Platform header the mobile auth interceptor stamps.
  const headerPlatform = String(req.headers['x-kinematic-platform'] || '').toLowerCase();
  const effectivePlatform = platform || (headerPlatform === 'android' || headerPlatform === 'ios' ? headerPlatform : undefined);
  const isMobileLogin = effectivePlatform === 'android' || effectivePlatform === 'ios';

  // --- DEMO LOGIN BYPASS ---
  // Both passwords route to the canned fixtures path. org_id=demo-org-999
  // makes every controller return its pre-built mock payload via isDemo(user).
  if (
    email.trim() === 'demo@kinematic.com' &&
    (password === 'kinematic-demo-2024' || password === 'Demo@1234')
  ) {
    logger.info('Restoring Demo Admin access via bypass');
    // Prefer a signed, expiring demo session; the fixed placeholder only while DEMO_MODE=on allows it.
    const session = mintDemoSession();
    return ok(res, {
      access_token: session?.access_token ?? 'demo-token-jwt-placeholder',
      refresh_token: 'demo-refresh-token-placeholder',
      expires_at: session?.expires_at ?? Math.floor(Date.now() / 1000) + 3600,
      // No session_id on demo — single-device enforcement skipped for the
      // shared demo account (multiple people demo at once).
      user: demoUser(),
    });
  }


  // If login identifier is a mobile number or an @kinematic.app email, resolve to real email
  const isMobile = /^\d{10,15}$/.test(email.trim());
  const isAppEmail = email.endsWith('@kinematic.app');

  if (isMobile || isAppEmail) {
    const mobile = isMobile ? email.trim() : email.replace('@kinematic.app', '').trim();
    // The @kinematic.app local-part is not digit-validated upstream; ensure only
    // digits reach the interpolated PostgREST .or() so it cannot break out of the
    // predicate. This runs pre-auth. SECURITY_AUDIT_2026-07.md finding M-1.
    if (!/^\d{6,15}$/.test(mobile)) {
      return res.status(401).json({ success: false, error: 'No account found for this mobile number. Contact your admin.' });
    }
    const { data: userLookup } = await supabaseAdmin
      .from('users')
      .select('email, mobile, is_active, deleted_at')
      // Ignore soft-deleted rows and prefer the active one. A leftover
      // soft-deleted duplicate (e.g. a user deactivated then re-created)
      // otherwise makes .single() throw, masking a valid login as
      // "No account found for this mobile number".
      .or(`mobile.eq.${mobile},mobile.eq.+91${mobile},mobile.eq.0${mobile}`)
      .is('deleted_at', null)
      .order('is_active', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!userLookup) {
      return res.status(401).json({ success: false, error: 'No account found for this mobile number. Contact your admin.' });
    }

    // If no real email set, fallback to internal mobile@kinematic.app format
    const resolvedEmail = userLookup.email || `${userLookup.mobile}@kinematic.app`;
    logger.info(`Resolved ${email} → ${resolvedEmail}`);
    email = resolvedEmail;
  }

  // Sign in directly with email + password via Supabase Auth
  console.log(`[DEBUG] Attempting login for ${email}...`);
  let { data: session, error: signInError } = await supabase.auth.signInWithPassword({
    email,
    password,
  });

  if (signInError) {
    console.error(`[DEBUG] Auth error for ${email}: ${signInError.message}`);
  }

  if (signInError || !session?.session) {
    // If standard login fails, check for app_password in users table
    const { data: userProfile } = await supabaseAdmin
      .from('users')
      .select('id, role')
      .eq('email', email)
      .single();

    if (userProfile && false) { // Skip app_password check for now
      logger.info(`Valid app_password login for email: ${email}`);
      
      // Use magiclink OTP to sign the user in without their main password
      const { data: linkData, error: linkError } = await supabaseAdmin.auth.admin.generateLink({
        type: 'magiclink',
        email,
      });

      if (!linkError && linkData?.properties?.email_otp) {
        const { data: otpData, error: otpError } = await supabase.auth.verifyOtp({
          email,
          token: linkData.properties.email_otp,
          type: 'magiclink',
        });

        if (!otpError && otpData?.session) {
          session = otpData as any;
        } else {
          logger.error(`Failed to verify OTP for app_password login: ${otpError?.message}`);
        }
      } else {
        logger.error(`Failed to generate link for app_password login: ${linkError?.message}`);
      }
    }
  }

  if (!session?.session) {
    logger.warn(`Failed login attempt for email: ${email} — ${signInError?.message}`);
    return res.status(401).json({ success: false, error: signInError?.message || 'Invalid credentials', code: signInError?.status });
  }

  // Fetch user profile from users table using the auth user id
  console.log(`[DEBUG] Fetching profile for user ID: ${session.user.id}`);
  const { data: userProfile, error: profileError } = await supabaseAdmin
    .from('users')
    .select('id, org_id, client_id, name, email, role, is_active, is_read_only, must_change_password, org_role_id, organisations!org_id(name)')
    .eq('id', session.user.id)
    .single();

  if (profileError || !userProfile) {
    console.error(`[DEBUG] Profile fetch error for ${email}: ${profileError?.message || 'Not found'}`);
    return unauthorized(res, 'User profile not found');
  }
  if (!userProfile.is_active) {
    console.warn(`[DEBUG] Account deactivated for ${email}`);
    return unauthorized(res, 'Account is deactivated. Contact your admin.');
  }

  // Client-level gate: a client whose trial has ended, or that was manually
  // deactivated, blocks ALL of its users from signing in. Platform operators
  // (super_admin, and users with no client_id) are never client-gated.
  if (userProfile.role !== 'super_admin') {
    const clientAccess = await checkClientAccess(userProfile.client_id);
    if (clientAccess.blocked) {
      logger.warn(`[Auth] Login blocked for ${email}: client ${userProfile.client_id} ${clientAccess.reason}`);
      return res.status(403).json({
        success: false,
        error: clientAccess.message,
        code: clientAccess.reason === 'trial_ended' ? 'TRIAL_ENDED' : 'CLIENT_INACTIVE',
      });
    }
  }

  // Dashboard allow-list (opt-in per client): a tenant can reserve the web
  // dashboard for head office while the field team keeps the mobile app.
  //
  // Keyed off an EXPLICIT `platform: 'web'` from the dashboard, never off
  // "this doesn't look like mobile". An old installed app build that predates
  // the X-Kinematic-Platform header must never be mistaken for a browser and
  // have a field rep locked out of the app mid-shift — so this fails open for
  // anything that does not positively identify itself as the dashboard.
  if (effectivePlatform === 'web') {
    const access = await canAccessDashboard(userProfile);
    if (!access.allowed) {
      logger.warn(`[Auth] Dashboard login refused for ${email} — not on this client's dashboard allow-list`);
      return res.status(403).json({
        success: false,
        error: 'This account is for the mobile app. Ask your administrator for dashboard access.',
        code: 'DASHBOARD_ACCESS_DENIED',
      });
    }
  }

  // Fetch permissions separately (Bypass join relationship requirements)
  const { data: permsData } = await supabaseAdmin
    .from('user_module_permissions')
    .select('module_id')
    .eq('user_id', userProfile.id);

  // Granular module grants: prefer the user's org_role permissions (the source
  // of truth the Roles UI configures); fall back to the legacy per-user list
  // only when no role is attached. This MUST mirror /auth/me — the dashboard's
  // landing-route picker (landingRouteFor) and the sidebar gate both read
  // `permissions`. A role-only account with no user_module_permissions rows
  // (e.g. a scoped "Lead Viewer") would otherwise log in with an EMPTY set and
  // get bounced to the field-force overview instead of its CRM home.
  let permissions = permsData?.map(p => p.module_id) || [];
  // Also surface the org-role's data_scope + name on login (mirrors /auth/me),
  // so the dashboard's stored profile can tell managers (data_scope
  // 'team'/'all') from field reps ('own') without a separate /auth/me refresh —
  // the Activities admin gates edit/delete on this.
  let orgRoleDataScope: string | null = null;
  let orgRoleName: string | null = null;
  if (userProfile.org_role_id) {
    const { data: roleRow } = await supabaseAdmin
      .from('org_roles').select('permissions, data_scope, name').eq('id', userProfile.org_role_id).single();
    if (Array.isArray(roleRow?.permissions)) {
      permissions = (roleRow!.permissions as string[]).filter(Boolean);
    }
    orgRoleDataScope = (roleRow as { data_scope?: string | null } | null)?.data_scope ?? null;
    orgRoleName = (roleRow as { name?: string | null } | null)?.name ?? null;
  }
  console.log(`[DEBUG] Login successful for ${email}. Permissions: ${permissions.length}`);

  // City NAMES the user is assigned to (resolved from user_city_assignments
  // → cities.name). The CRM city-scope picker in the dashboard reads this
  // off the stored login profile to show ONLY the user's assigned cities;
  // without it the picker falls back to listing every tenant city. Mirrors
  // the same resolution the auth middleware does for /auth/me.
  const { data: cityRows } = await supabaseAdmin
    .from('user_city_assignments')
    .select('cities!city_id(name)')
    .eq('user_id', userProfile.id);
  const assignedCityNames = ((cityRows || []) as Array<{ cities: { name?: string } | { name?: string }[] | null }>)
    .map((row) => (Array.isArray(row.cities) ? row.cities[0] : row.cities)?.name)
    .filter((n): n is string => !!n);

  // Resolve module entitlements (per-client SKU + universal modules).
  const entitlements = await resolveEntitlements({
    role: userProfile.role,
    clientId: userProfile.client_id,
    orgId: userProfile.org_id,
  });

  // Update FCM token and device ID if provided
  if (fcm_token || device_id) {
    await supabaseAdmin
      .from('users')
      .update({ ...(fcm_token && { fcm_token }), ...(device_id && { device_id }) })
      .eq('id', userProfile.id);
  }

  // ── Single-device session rotation (mobile only) ──────────────────
  // Generates a fresh session UUID, overwrites users.active_session_id,
  // and invalidates the in-memory auth cache so any previously-cached
  // entry for the prior device gets re-validated on its next request
  // (which will then hit the DEVICE_REPLACED branch in requireAuth).
  //
  // Web/dashboard logins skip this so admins can keep multi-browser
  // sessions; only fresh-installed mobile clients send platform=android
  // or platform=ios in the login body (or via X-Kinematic-Platform).
  let issuedSessionId: string | null = null;
  if (isMobileLogin) {
    const deviceLabel = buildDeviceLabel({
      // The apps send the device metadata as X-Device-* headers (body fields are accepted too).
      model:    device_model || headerStr(req, 'x-device-model'),
      brand:    device_brand || headerStr(req, 'x-device-brand'),
      os:       os_version   || headerStr(req, 'x-os-version'),
      platform: effectivePlatform,
    });
    // rotateDeviceSession only returns an id the database really stored (supabase-js RPCs resolve
    // `{ error }` instead of throwing — see lib/deviceSession.ts). On failure it returns null and login
    // still succeeds without single-device enforcement, instead of handing out an id that can never match.
    issuedSessionId = await rotateDeviceSession(supabaseAdmin as any, userProfile.id, deviceLabel);
    // Burn the cache so the OTHER (now-stale) device's cached profile entry can't ride the previous
    // session_id through middleware.
    invalidateAuthCache((u) => u?.id === userProfile.id);
    if (issuedSessionId) logger.info(`[Auth] Rotated session for ${userProfile.id} → ${issuedSessionId} (${deviceLabel})`);
  }

  const locationPingIntervalSeconds = await getLocationPingIntervalSeconds(userProfile.org_id);
  const businessType = await getCrmBusinessType(userProfile.org_id, userProfile.client_id);
  const appUiConfig = deriveAppUi(await getClientAppUiConfig(userProfile.client_id), entitlements);

  return ok(res, {
    access_token: session.session.access_token,
    refresh_token: session.session.refresh_token,
    expires_at: session.session.expires_at,
    session_id: issuedSessionId,
    user: {
      ...userProfile,
      // Flat org name so clients (esp. iOS Profile) can show the organisation's
      // NAME instead of falling back to the org_id UUID. `organisations` is the
      // embedded join above; expose it as a simple string.
      org_name: (userProfile as { organisations?: { name?: string } | null }).organisations?.name ?? null,
      permissions,
      assigned_city_names: assignedCityNames,
      enabled_modules: entitlements.enabled_modules,
      enabled_packages: entitlements.enabled_packages,
      entitlements_strict: entitlements.strict === true,
      location_ping_interval_seconds: locationPingIntervalSeconds,
      business_type: businessType,
      app_ui_config: appUiConfig,
      org_role_data_scope: orgRoleDataScope,
      org_role_name: orgRoleName,
      active_session_id: issuedSessionId,
    },
  });
});

// POST /api/v1/auth/forgot-password
// Public. Always returns 200 with {ok:true} — never reveals whether
// the email is registered. The work happens server-side: if a user
// row matches, the service mints a Supabase recovery token and
// delivers a branded email via the existing sendEmail() pipeline.
// Reps see "If this email is on file, a reset link is on its way."
// regardless of result, so an attacker can't walk a wordlist.
// Same keyboard-space normalisation as login: a reset mail must not be lost
// because the address arrived as "name@gmail. com".
const forgotPasswordSchema = z.object({ email: z.string().min(6).transform(normalizeLoginIdentifier) });
export const forgotPassword = asyncHandler<Request>(async (req, res) => {
  const body = forgotPasswordSchema.safeParse(req.body);
  if (!body.success) return badRequest(res, 'Email is required');
  // Fire-and-forget on the application thread is fine — the service
  // already swallows every failure (and logs internally). Awaiting
  // it makes the controller deterministic in tests + keeps response
  // latency under 1s on a healthy Resend round-trip.
  await passwordReset.requestReset(body.data.email);
  return ok(res, { ok: true }, 'If this email is on file, a reset link has been sent');
});

// POST /api/v1/auth/reset-password
// Public. Verifies the Supabase recovery token, updates the password,
// then signs the user in WITH THE NEW PASSWORD so the response carries
// a fresh access_token + refresh_token. The client saves that session
// and lands the user straight on the dashboard / home — no second
// trip through the login screen.
const resetPasswordSchema = z.object({
  email: z.string().min(6),
  token: z.string().min(6),
  password: z.string().min(6),
});
export const resetPassword = asyncHandler<Request>(async (req, res) => {
  const body = resetPasswordSchema.safeParse(req.body);
  if (!body.success) return badRequest(res, 'Validation failed', body.error.errors);

  const result = await passwordReset.verifyAndReset(
    body.data.email,
    body.data.token,
    body.data.password,
  );
  if (!result.success || !result.session) {
    return res.status(400).json({ success: false, error: result.error || 'Reset failed', code: 'RESET_FAILED' });
  }

  // Build the auto-login payload. Mirrors the /auth/login response
  // shape (subset thereof) so clients can call saveSession() / the
  // iOS Session.save helper with no special-casing. Permissions /
  // entitlements / city assignments are NOT bundled here — the
  // client will call /auth/me on its next protected request to
  // hydrate the full profile, which is the same path /auth/refresh
  // already relies on.
  const { data: userProfile } = await supabaseAdmin
    .from('users')
    .select('id, org_id, client_id, name, email, role, is_active')
    .eq('id', result.session.user_id)
    .single();

  // A reset via the emailed recovery link is a deliberate password change, so
  // the user should not be forced to change it again on the next login.
  await supabaseAdmin.from('users').update({ must_change_password: false }).eq('id', result.session.user_id);

  // A reset on a phone is a fresh sign-in on that device, so it must claim the single-device session exactly
  // like /auth/login does. Without this the response carried no session_id while users.active_session_id
  // kept whatever an earlier login stored; the device then sent no X-Session-Id and the very next request
  // came back 401 DEVICE_REPLACED — "reset my password, got signed straight out".
  const platformHeader = String(req.headers['x-kinematic-platform'] || '').toLowerCase();
  let issuedSessionId: string | null = null;
  if (platformHeader === 'android' || platformHeader === 'ios') {
    issuedSessionId = await rotateDeviceSession(
      supabaseAdmin as any,
      result.session.user_id,
      buildDeviceLabel({
        model: headerStr(req, 'x-device-model'),
        brand: headerStr(req, 'x-device-brand'),
        os: headerStr(req, 'x-os-version'),
        platform: platformHeader,
      }),
    );
    invalidateAuthCache((u) => u?.id === result.session!.user_id);
  }

  return ok(res, {
    access_token: result.session.access_token,
    refresh_token: result.session.refresh_token,
    expires_at: result.session.expires_at,
    session_id: issuedSessionId,
    user: userProfile || { id: result.session.user_id, email: result.session.email },
  }, 'Password updated');
});

// POST /api/v1/auth/change-password
// Authenticated. Two callers:
//  * the forced "change password on first login" flow (users.must_change_password
//    is true): only new_password is needed — the user just signed in with the temporary one;
//  * a voluntary change from Settings: current_password is REQUIRED and verified, so an
//    unattended or stolen session cannot silently take the account over.
// Clears must_change_password so clients stop gating the session on it.
//
// Failures use 400 with a machine-readable `code` (never 401 — the mobile apps read a 401 as
// "session expired" and sign the user out): CURRENT_PASSWORD_REQUIRED, INVALID_CURRENT_PASSWORD,
// SAME_PASSWORD, or the password-policy / PASSWORD_UPDATE_FAILED reasons below.
const changePasswordSchema = z.object({
  new_password: z.string().min(6),
  current_password: z.string().max(200).optional(),
});
export const changePassword = asyncHandler<AuthRequest>(async (req, res) => {
  if (!req.user) return unauthorized(res);
  // A read-only impersonation mirror must not change the target's password.
  if ((req.user as { impersonation_read_only?: boolean }).impersonation_read_only) {
    return forbidden(res, 'This is a read-only view and cannot change this user’s password.');
  }
  const body = changePasswordSchema.safeParse(req.body);
  if (!body.success) return badRequest(res, 'Validation failed', body.error.errors);

  // The shared demo account must never have its password changed from a demo session.
  if (isDemo(req.user)) return ok(res, { ok: true }, 'Password updated');

  // Same strength policy the admin create-user path enforces.
  const pol = require('../middleware/security').validatePassword(body.data.new_password);
  if (!pol.ok) return badRequest(res, pol.reason || 'Password does not meet the requirements');

  // Forced first-login change: no current password to check. Anything else must prove it.
  const { data: flagRow } = await supabaseAdmin
    .from('users').select('must_change_password').eq('id', req.user.id).maybeSingle();
  const forced = (flagRow as { must_change_password?: boolean } | null)?.must_change_password === true;
  if (!forced) {
    const current = body.data.current_password ?? '';
    if (!current) {
      return res.status(400).json({ success: false, error: 'Enter your current password.', code: 'CURRENT_PASSWORD_REQUIRED' });
    }
    if (current === body.data.new_password) {
      return res.status(400).json({ success: false, error: 'Your new password must be different from the current one.', code: 'SAME_PASSWORD' });
    }
    // Verify against GoTrue using the account's real sign-in email (users.email, or the
    // synthetic <mobile>@kinematic.app for mobile-only users) — the same identity login uses.
    const { data: authUser } = await supabaseAdmin.auth.admin.getUserById(req.user.id);
    const signInEmail = authUser?.user?.email;
    if (!signInEmail) return serverError(res);
    const { error: verifyErr } = await supabase.auth.signInWithPassword({ email: signInEmail, password: current });
    if (verifyErr) {
      if (verifyErr.status === 429) {
        return res.status(429).json({ success: false, error: 'Too many attempts. Please wait a few minutes and try again.', code: 'TOO_MANY_REQUESTS' });
      }
      logger.warn(`change-password: wrong current password for ${req.user.id}`);
      return res.status(400).json({ success: false, error: 'Your current password is incorrect.', code: 'INVALID_CURRENT_PASSWORD' });
    }
  }

  const { error: authErr } = await supabaseAdmin.auth.admin.updateUserById(req.user.id, {
    password: body.data.new_password,
  });
  if (authErr) {
    // Surface GoTrue's real reason instead of a blanket 500. The most common
    // rejection here is leaked-password protection (HIBP), which 422s a
    // breached/common password that passed our own validatePassword() checks
    // (those don't consult a breach DB). Masking it as "internal server error"
    // left users on the forced first-login change screen with no idea they just
    // needed a stronger, unique password. Pass the 4xx + message through.
    const status = authErr.status && authErr.status >= 400 && authErr.status < 500 ? authErr.status : 400;
    logger.warn(`change-password rejected for ${req.user.id}: ${authErr.status ?? '—'} ${authErr.message}`);
    return res.status(status).json({
      success: false,
      error: authErr.message || 'Could not update password. Please choose a different, stronger one.',
      code: (authErr as { code?: string }).code || 'PASSWORD_UPDATE_FAILED',
    });
  }

  await supabaseAdmin.from('users').update({ must_change_password: false }).eq('id', req.user.id);
  invalidateAuthCache((u) => u?.id === req.user!.id);
  return ok(res, { ok: true }, 'Password updated');
});

// POST /api/v1/auth/refresh
//
// Contract the mobile apps depend on (they sign the user OUT on a 4xx here and keep the session on anything else):
//   200  fresh session
//   401  the refresh token is DEFINITIVELY dead (unknown / expired / already used / revoked) — sign out
//   503  we could not find out (GoTrue down, timeout, 5xx, rate-limited) — keep the session, retry later
// The 503 body is deliberately NOT a JSON object: already-installed Android builds parse the body as
// `{success, data}` and treat `success:false` as a dead session even on a 5xx, so a JSON error object
// would sign them out. A plain-text body fails their parse and is (correctly) treated as transient.
export const refresh = asyncHandler<Request>(async (req, res) => {
  const body = refreshSchema.safeParse(req.body);
  if (!body.success) return badRequest(res, 'refresh_token is required');

  const outcome = await performRefresh(body.data.refresh_token, currentProjectKey(), {
    refreshOnProject: (project, refresh_token) => anonClientFor(project).auth.refreshSession({ refresh_token }) as any,
    allProjects: () => listProjectKeys(),
  });

  if (outcome.kind === 'ok') {
    return ok(res, {
      access_token: outcome.session.access_token,
      refresh_token: outcome.session.refresh_token,
      expires_at: outcome.session.expires_at,
      // Which project minted the session (differs from the request's routing when the client had no/old header).
      project: outcome.project,
    });
  }
  if (outcome.kind === 'rejected') {
    logger.info(`[Auth] refresh rejected: ${outcome.message}`);
    return res.status(401).json({ success: false, error: 'Invalid or expired refresh token', code: 'INVALID_REFRESH_TOKEN' });
  }
  logger.warn(`[Auth] refresh unavailable (client keeps its session): ${outcome.reason}`);
  res.status(503).set('Retry-After', '5').type('text/plain').send('AUTH_UNAVAILABLE: the sign-in service is busy, try again shortly');
});

// POST /api/v1/auth/logout
// POST /api/v1/auth/logout
export const logout = asyncHandler<AuthRequest>(async (req, res) => {
  if (req.accessToken) {
    const client = getUserClient(req.accessToken);
    await client.auth.signOut();
  }
  // Clear BOTH push tokens (FCM + APNs) + active session on logout.
  // Clearing the session makes the next login from any device a "first
  // login" — no kicked device, no DEVICE_REPLACED toast — which is the
  // right UX when the user explicitly signed out themselves.
  //
  // Clearing apns_token here (not just fcm_token) is a tenant-isolation
  // fix: an iOS device that logs out of user A and into user B must stop
  // receiving A's pushes. Leaving apns_token behind left the physical
  // device registered against the previous user, so that user's team
  // pushes (e.g. new-lead alerts) kept landing on a device now signed in
  // as someone in a different org — a cross-tenant push leak.
  if (req.user) {
    forgetRefreshReplay(req.user.id);
    await supabaseAdmin.from('users').update({ fcm_token: null, apns_token: null }).eq('id', req.user.id);
    try {
      await supabaseAdmin.rpc('clear_user_session', { p_user_id: req.user.id });
      invalidateAuthCache((u) => u?.id === req.user!.id);
    } catch (e: any) {
      logger.warn(`[Auth] clear_user_session failed for ${req.user.id}: ${e?.message || e}`);
    }
  }
  return ok(res, null, 'Logged out successfully');
});

// GET /api/v1/auth/me
// GET /api/v1/auth/me
export const me = asyncHandler<AuthRequest>(async (req, res) => {
  if (!req.user) return unauthorized(res);

  const { data, error } = await supabaseAdmin
    .from('users')
    .select(`
      id, org_id, client_id, name, mobile, email, role, employee_id,
      zone_id, supervisor_id, city, state, avatar_url, org_role_id,
      is_active, is_read_only, joined_date, created_at, must_change_password,
      zones!zone_id(id, name, city, meeting_lat, meeting_lng, geofence_radius),
      organisations!org_id(id, name, logo_url),
      org_role:org_roles!org_role_id(id, name, permissions, permissions_write, data_scope)
    `)
    .eq('id', req.user.id)
    .single();

  if (error) return serverError(res);

  // Legacy per-user grants — used only as a fallback when the user has no
  // org_role attached.
  const { data: permsData } = await supabaseAdmin
    .from('user_module_permissions')
    .select('module_id')
    .eq('user_id', req.user.id);

  const userModulePerms = permsData?.map(p => p.module_id) || [];

  // The org_role is the source of truth the Roles UI configures. When the user
  // has one, expose its read grants as `permissions` (so the dashboard nav hides
  // modules the role omits) plus `permissions_write` for write-action gating.
  // Users without a role fall back to the legacy per-user permission list — this
  // keeps existing admin accounts (no granular role) behaving as before.
  const orgRole = (data as any)?.org_role as
    | { permissions?: string[]; permissions_write?: string[]; name?: string; data_scope?: string }
    | null
    | undefined;
  const hasRole = !!(data as any)?.org_role_id && Array.isArray(orgRole?.permissions);
  const permissions = hasRole ? (orgRole!.permissions as string[]) : userModulePerms;
  const permissions_write = hasRole ? (orgRole!.permissions_write ?? []) : userModulePerms;

  const entitlements = await resolveEntitlements({
    role: (data as any)?.role,
    clientId: (data as any)?.client_id,
    orgId: (data as any)?.org_id,
  });

  const locationPingIntervalSeconds = await getLocationPingIntervalSeconds((data as any)?.org_id);
  const businessType = await getCrmBusinessType((data as any)?.org_id, (data as any)?.client_id);
  const appUiConfig = deriveAppUi(await getClientAppUiConfig((data as any)?.client_id), entitlements);

  const result = {
    ...data,
    permissions,
    permissions_write,
    // Flatten the joined org_role so mobile clients (which decode
    // `org_role_name` / `org_role_data_scope` as flat keys) can read
    // them without walking the nested object. Without these, the
    // Champion gate on iOS / Android was always reading nil — so
    // Lead Analytics + the full manager-tier Reports view leaked
    // back into Consumer Champion sessions despite the role being
    // set correctly server-side.
    org_role_name: orgRole?.name ?? null,
    org_role_data_scope: orgRole?.data_scope ?? null,
    // Flat org name for clients (esp. iOS Profile) so they show the org's NAME
    // rather than the org_id UUID. Sourced from the organisations!org_id join
    // in the select above.
    org_name: (data as { organisations?: { name?: string } | null })?.organisations?.name ?? null,
    enabled_modules: entitlements.enabled_modules,
    enabled_packages: entitlements.enabled_packages,
    // True when enabled_modules is the COMPLETE list (empty = nothing). Clients treat an empty list as "unknown, show
    // the defaults" only when this is false/absent.
    entitlements_strict: entitlements.strict === true,
    location_ping_interval_seconds: locationPingIntervalSeconds,
    business_type: businessType,
    // Per-client app-UI customization (menu / bottom-tab / CRM-More visibility)
    // set from Client Management. The apps apply each id as an override on top
    // of their built-in default gate; {} means "use defaults everywhere".
    app_ui_config: appUiConfig,
    // Surface the user's city scope so the dashboard can render a city
    // picker. `assigned_city_names` is the user-level cap (resolved from
    // user_city_assignments → cities.name in auth middleware). Empty
    // array = no per-user restriction; the picker source then falls back
    // to the tenant's full city list. Mirrors the fields the auth
    // middleware already loaded onto req.user.
    assigned_cities: req.user.assigned_cities ?? [],
    assigned_city_names: (req.user as any).assigned_city_names ?? [],
    role_assigned_cities: (req.user as any).role_assigned_cities ?? [],
  };
  return ok(res, result);
});

// PATCH /api/v1/auth/me — lets the authenticated user update their own
// profile fields without going through the admin-gated /users/:id route.
// Intentionally narrow allow-list: only avatar_url + name today. Other
// fields (role, mobile, employee_id, etc.) stay admin-only because they
// affect access control or routing.
export const updateMe = asyncHandler<AuthRequest>(async (req, res) => {
  if (!req.user) return unauthorized(res);
  // A read-only impersonation mirror must not mutate the target's own profile.
  // (The /auth routes bypass the V1 readOnlyGuard, so we gate it here.)
  if ((req.user as { impersonation_read_only?: boolean }).impersonation_read_only) {
    return forbidden(res, 'This is a read-only view and cannot change this user’s profile.');
  }
  const allowed = ['avatar_url', 'name'] as const;
  const updates: Record<string, unknown> = {};
  for (const key of allowed) {
    const v = (req.body as Record<string, unknown>)[key];
    // null is meaningful (clears the avatar); '' is treated as no-op so
    // an empty form field doesn't blow away an existing value.
    if (v !== undefined && v !== '') updates[key] = v;
  }
  if (Object.keys(updates).length === 0) {
    return ok(res, { updated: false });
  }
  const { data, error } = await supabaseAdmin
    .from('users')
    .update(updates)
    .eq('id', req.user.id)
    .select('id, name, avatar_url, email, role, org_id')
    .single();
  if (error) return serverError(res);
  return ok(res, data);
});
