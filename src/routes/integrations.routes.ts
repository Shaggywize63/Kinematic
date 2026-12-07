/**
 * Authenticated CRUD on lead-source integrations + per-user Google
 * Calendar OAuth handshake. Mounted at /api/v1/integrations AFTER the
 * global requireAuth middleware in app.ts.
 *
 * Google Calendar routes are declared BEFORE the /:id routes so that
 * "/google" / "/google/status" etc. don't accidentally match :id.
 */
import { Router, Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import {
  listIntegrations,
  getIntegration,
  createIntegration,
  updateIntegration,
  deleteIntegration,
  listIntegrationEvents,
  testIntegration,
} from '../controllers/crm/integrations.controller';
import {
  buildAuthUrl,
  completeOAuth,
  disconnect as disconnectGoogle,
  getStatus as getGoogleStatus,
  isConfigured as googleConfigured,
  pullEvents as pullGoogleEvents,
} from '../services/integrations/googleCalendar.service';
import {
  buildAuthUrl as buildOutlookAuthUrl,
  disconnect as disconnectOutlook,
  getStatus as getOutlookStatus,
  isConfigured as outlookConfigured,
  pullEvents as pullOutlookEvents,
} from '../services/integrations/outlookCalendar.service';
import {
  buildAuthUrl as buildGmailAuthUrl,
  disconnect as disconnectGmail,
  getStatus as getGmailStatus,
  isConfigured as gmailConfigured,
  pullThreads as pullGmailThreads,
} from '../services/integrations/gmail.service';
import {
  buildAuthUrl as buildMetaAuthUrl,
  isConfigured as metaConfigured,
} from '../services/integrations/metaOAuth.service';
import {
  buildAuthUrl as buildDriveAuthUrl,
  disconnect as disconnectDrive,
  getStatus as getDriveStatus,
  getPickerToken as getDrivePickerToken,
  isConfigured as driveConfigured,
} from '../services/integrations/googleDrive.service';
import { runIndiamartPull } from '../services/crm/integrations/indiamartPull.service';
import { AppError } from '../utils';
import { demoIntegrationsMiddleware } from '../utils/demoCrm';
import { currentProjectKey } from '../lib/projects';
import { moduleAccessAllowed } from '../middleware/rbac';
import { logger } from '../lib/logger';
import type { AuthRequest } from '../types';

const router = Router();

// Demo tenants short-circuit to canned integrations so the wizard,
// Google Calendar banner, and provider list have visible content.
router.use(demoIntegrationsMiddleware);

const wrap = (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => fn(req, res, next).catch(next);

function reqUser(req: Request): { id: string; org_id: string } {
  const r = req as Request & { user?: { id?: string; org_id?: string } };
  const id = r.user?.id;
  const org = r.user?.org_id;
  if (!id || !org) throw new AppError(401, 'Not authenticated', 'NO_USER');
  return { id, org_id: org };
}

function stateSecret(): string {
  return process.env.GOOGLE_OAUTH_STATE_SECRET
      || process.env.DATA_API_JWT_SECRET
      || 'dev-only-secret-replace-me';
}

// Mobile parity (Phase 5): the iOS/Android apps have no `/dashboard/...` to
// return to, so they pass the app's own URL scheme instead. Validated
// against this EXACT host (not just the `kinematic:` scheme) so `return`
// can't be turned into an open redirect to an arbitrary deep link.
const MOBILE_RETURN_RE = /^kinematic:\/\/integrations-connected(\?[a-zA-Z0-9=&_.-]*)?$/;

/** The optional `?return=` query param, restricted to an in-app /dashboard/
 *  path (web) or the mobile apps' own integrations-connected deep link —
 *  never an arbitrary URL, so this can't be used as an open redirect. */
function safeReturnPath(req: Request): string | undefined {
  const raw = req.query.return;
  if (typeof raw !== 'string') return undefined;
  if (raw.startsWith('/dashboard/') || MOBILE_RETURN_RE.test(raw)) return raw;
  return undefined;
}

// ── Google Calendar OAuth ────────────────────────────────────────────────
router.get('/google/authorize', wrap(async (req, res) => {
  if (!googleConfigured()) throw new AppError(500, 'Google OAuth is not configured', 'NOT_CONFIGURED');
  const u = reqUser(req);
  // Optional path/deep-link to return to after consent — see safeReturnPath.
  // Defaults (in the callback) to the Activities calendar view on web.
  const ret = safeReturnPath(req);
  // Sign user + org + PROJECT into the state so the callback can map the code
  // back to the right rep AND write the token into the right Supabase project.
  // The callback is an unauthenticated Google redirect with no project header,
  // so without pinning the project here it would default to Tata and strand a
  // non-default-tenant user's token in the wrong project. `pk` is captured from
  // this (authenticated) request's resolved project.
  const state = jwt.sign(
    { uid: u.id, oid: u.org_id, pk: currentProjectKey(), kind: 'google_oauth', ...(ret ? { ret } : {}) },
    stateSecret(),
    { expiresIn: '10m' },
  );
  res.json({ url: buildAuthUrl(state) });
}));

router.get('/google/status', wrap(async (req, res) => {
  const u = reqUser(req);
  if (!googleConfigured()) return res.json({ connected: false, configured: false });
  const s = await getGoogleStatus(u.id);
  res.json({ ...s, configured: true });
}));

router.delete('/google', wrap(async (req, res) => {
  const u = reqUser(req);
  await disconnectGoogle(u.id);
  res.status(204).end();
}));

// Pull the rep's recent + upcoming Google events into crm_activities
// (the inbound half of the two-way sync). Idempotent — the dashboard calls
// it when the activities view opens, and it can be triggered manually.
router.post('/google/sync', wrap(async (req, res) => {
  const u = reqUser(req);
  if (!googleConfigured()) return res.json({ connected: false, configured: false, imported: 0, updated: 0, cancelled: 0 });
  const status = await getGoogleStatus(u.id);
  if (!status.connected) return res.json({ connected: false, configured: true, imported: 0, updated: 0, cancelled: 0 });
  const counts = await pullGoogleEvents(u.org_id, u.id);
  res.json({ connected: true, configured: true, ...counts });
}));

// ── Outlook Calendar OAuth ───────────────────────────────────────────────
// Mirrors the Google Calendar block above exactly — same per-user, ungated
// (no requireModule) opt-in, same state-JWT pattern pinning the project so
// the unauthenticated Microsoft redirect callback can map back to the right
// tenant. See services/integrations/outlookCalendar.service.ts for what
// differs from Google under the hood.
router.get('/outlook/authorize', wrap(async (req, res) => {
  if (!outlookConfigured()) throw new AppError(500, 'Microsoft OAuth is not configured', 'NOT_CONFIGURED');
  const u = reqUser(req);
  const ret = safeReturnPath(req);
  const state = jwt.sign(
    { uid: u.id, oid: u.org_id, pk: currentProjectKey(), kind: 'outlook_oauth', ...(ret ? { ret } : {}) },
    stateSecret(),
    { expiresIn: '10m' },
  );
  res.json({ url: buildOutlookAuthUrl(state) });
}));

router.get('/outlook/status', wrap(async (req, res) => {
  const u = reqUser(req);
  if (!outlookConfigured()) return res.json({ connected: false, configured: false });
  const s = await getOutlookStatus(u.id);
  res.json({ ...s, configured: true });
}));

router.delete('/outlook', wrap(async (req, res) => {
  const u = reqUser(req);
  await disconnectOutlook(u.id);
  res.status(204).end();
}));

// Pull the rep's recent + upcoming Outlook events into crm_activities (the
// inbound half of the two-way sync). Idempotent, same trigger pattern as
// /google/sync.
router.post('/outlook/sync', wrap(async (req, res) => {
  const u = reqUser(req);
  if (!outlookConfigured()) return res.json({ connected: false, configured: false, imported: 0, updated: 0, cancelled: 0 });
  const status = await getOutlookStatus(u.id);
  if (!status.connected) return res.json({ connected: false, configured: true, imported: 0, updated: 0, cancelled: 0 });
  const counts = await pullOutlookEvents(u.org_id, u.id);
  res.json({ connected: true, configured: true, ...counts });
}));

// ── Gmail sync OAuth ─────────────────────────────────────────────────────
// A separate per-user connection from Google Calendar above — different
// scopes (gmail.readonly/gmail.metadata, not calendar.events), so a rep's
// existing Calendar connection does not imply Gmail is connected, and
// vice versa. Shares the same Google OAuth app/callback (kind:
// 'gmail_oauth' routes it in app.ts) — see gmail.service.ts.
router.get('/gmail/authorize', wrap(async (req, res) => {
  if (!gmailConfigured()) throw new AppError(500, 'Google OAuth is not configured', 'NOT_CONFIGURED');
  const u = reqUser(req);
  const ret = safeReturnPath(req);
  const state = jwt.sign(
    { uid: u.id, oid: u.org_id, pk: currentProjectKey(), kind: 'gmail_oauth', ...(ret ? { ret } : {}) },
    stateSecret(),
    { expiresIn: '10m' },
  );
  res.json({ url: buildGmailAuthUrl(state) });
}));

router.get('/gmail/status', wrap(async (req, res) => {
  const u = reqUser(req);
  if (!gmailConfigured()) return res.json({ connected: false, configured: false });
  const s = await getGmailStatus(u.id);
  res.json({ ...s, configured: true });
}));

router.delete('/gmail', wrap(async (req, res) => {
  const u = reqUser(req);
  await disconnectGmail(u.id);
  res.status(204).end();
}));

// Pull the rep's recent Gmail threads into crm_activities as logged
// `type: 'email'` activities. One-way (Gmail → CRM only) — there is no
// push counterpart, unlike /google/sync and /outlook/sync.
router.post('/gmail/sync', wrap(async (req, res) => {
  const u = reqUser(req);
  if (!gmailConfigured()) return res.json({ connected: false, configured: false, imported: 0, updated: 0 });
  const status = await getGmailStatus(u.id);
  if (!status.connected) return res.json({ connected: false, configured: true, imported: 0, updated: 0 });
  const counts = await pullGmailThreads(u.org_id, u.id);
  res.json({ connected: true, configured: true, ...counts });
}));

// ── Google Drive attach/browse ───────────────────────────────────────────
// Another separate per-user connection on the same Google OAuth app (kind:
// 'drive_oauth' routes it in app.ts) — see googleDrive.service.ts for the
// drive.file-only scope and why browsing itself also needs
// GOOGLE_PICKER_API_KEY on top of the OAuth app being configured.
router.get('/google-drive/authorize', wrap(async (req, res) => {
  if (!driveConfigured()) throw new AppError(500, 'Google OAuth is not configured', 'NOT_CONFIGURED');
  const u = reqUser(req);
  const ret = safeReturnPath(req);
  const state = jwt.sign(
    { uid: u.id, oid: u.org_id, pk: currentProjectKey(), kind: 'drive_oauth', ...(ret ? { ret } : {}) },
    stateSecret(),
    { expiresIn: '10m' },
  );
  res.json({ url: buildDriveAuthUrl(state) });
}));

router.get('/google-drive/status', wrap(async (req, res) => {
  const u = reqUser(req);
  if (!driveConfigured()) return res.json({ connected: false, configured: false, pickerReady: false });
  const s = await getDriveStatus(u.id);
  res.json({ ...s, configured: true });
}));

router.delete('/google-drive', wrap(async (req, res) => {
  const u = reqUser(req);
  await disconnectDrive(u.id);
  res.status(204).end();
}));

// A fresh access token for the Google Picker JS API to run client-side.
// Never exposes the refresh_token — only a short-lived access_token scoped
// to drive.file, refreshed on demand, plus the referrer-restricted Picker
// API key (safe to ship to the browser).
router.get('/google-drive/picker-token', wrap(async (req, res) => {
  const u = reqUser(req);
  if (!driveConfigured()) throw new AppError(500, 'Google OAuth is not configured', 'NOT_CONFIGURED');
  const token = await getDrivePickerToken(u.id);
  if (!token) throw new AppError(409, 'Connect Google Drive first.', 'NOT_CONNECTED');
  res.json(token);
}));

// ── Meta (Facebook) OAuth — "Connect with Facebook" for Lead Ads ────────
// Mirrors the Google Calendar authorize pattern above: sign user/org/
// project/client into the state JWT so the public, unauthenticated
// callback (app.ts — Meta redirects there with no auth header) can map
// the code back to the right tenant. See services/integrations/
// metaOAuth.service.ts for why this needs no per-user refresh token
// (Page tokens don't expire the way Google's access tokens do).
router.get('/meta/authorize', wrap(async (req, res) => {
  if (!metaConfigured()) throw new AppError(500, 'Meta OAuth is not configured', 'NOT_CONFIGURED');
  const u = reqUser(req);
  const headerCid = String(req.headers['x-client-id'] || '').trim();
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const client_id = UUID_RE.test(headerCid) ? headerCid : null;
  const state = jwt.sign(
    { uid: u.id, oid: u.org_id, pk: currentProjectKey(), cid: client_id, kind: 'meta_oauth' },
    stateSecret(),
    { expiresIn: '10m' },
  );
  res.json({ url: buildMetaAuthUrl(state) });
}));

// ── Lead-source integrations CRUD ────────────────────────────────────────
// These manage the org's lead-capture credentials (each integration's webhook_secret is the only credential on the
// public ingest endpoints), so they need the CRM-settings module like the rest of CRM configuration. Writes without
// it are refused; a read without it still works but carries no config or secret.
function integrationsGate(req: Request, res: Response, next: NextFunction) {
  const user = (req as AuthRequest).user;
  const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase());
  if (moduleAccessAllowed(user, 'crm_settings', isWrite)) return next();
  logger.warn(`[authz-deny] integrations ${req.method} ${req.path}: actor=${user?.id} (${user?.role})`);
  if (isWrite) return res.status(403).json({ success: false, error: "You don't have access to manage integrations." });
  res.locals.integrationsLimitedView = true;
  next();
}

router.get('/',               integrationsGate, listIntegrations);
router.post('/',              integrationsGate, createIntegration);
router.get('/:id',            integrationsGate, getIntegration);
router.patch('/:id',          integrationsGate, updateIntegration);
router.delete('/:id',         integrationsGate, deleteIntegration);
router.get('/:id/events',     integrationsGate, listIntegrationEvents);
router.post('/:id/test',      integrationsGate, testIntegration);

// Pull an IndiaMART integration on demand ("Sync now"), instead of waiting for
// the 5-minute scheduler. Also the way an admin backfills right after pasting a
// freshly generated Pull API Key.
//
// NOTE: this lives in the routes file rather than the controller on purpose —
// indiamartPull.service imports the controller's processInboundLeads, so a
// controller → service import here would close an import cycle.
//
// `force` skips the 5-minute floor. It is deliberately NOT the default: more
// than 5 hits in a minute makes IndiaMART block the customer's key for 15
// minutes, so a user leaning on the button must not be able to cause that.
router.post('/:id/sync', integrationsGate, wrap(async (req, res) => {
  const u = reqUser(req);
  const { supabaseAdmin } = await import('../lib/supabase');
  const { data } = await supabaseAdmin.from('crm_lead_source_integrations')
    .select('id, provider').eq('id', req.params.id).eq('org_id', u.org_id).maybeSingle();
  if (!data) throw new AppError(404, 'Integration not found', 'NOT_FOUND');
  if ((data as { provider: string }).provider !== 'indiamart') {
    throw new AppError(400, 'Manual sync is only available for IndiaMART integrations', 'NOT_SUPPORTED');
  }
  const result = await runIndiamartPull({ integrationId: req.params.id, force: req.body?.force === true });
  res.json({ success: true, data: result });
}));

export default router;
