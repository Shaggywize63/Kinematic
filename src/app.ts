import 'dotenv/config';
import { oauthStateSecret } from './lib/oauthState';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import compression from 'compression';
import morgan from 'morgan';
import { rateLimit } from 'express-rate-limit';
import aiRouter from './routes/ai.routes';
import kiniRoutes from './routes/kini.routes';
import leadNbaRoutes from './routes/crm/lead-nba.routes';
import leadUpdatesRoutes from './routes/crm/lead-updates.routes';
import leadRoutingRoutes from './routes/crm/lead-routing.routes';
import coldLeadRiskRoutes from './routes/crm/cold-lead-risk.routes';
import leadPrequalRoutes from './routes/crm/lead-prequal.routes';
import leadEnrichmentRoutes from './routes/crm/lead-enrichment.routes';
import leadDuplicatesRoutes from './routes/crm/lead-duplicates.routes';
import leadSentimentRoutes from './routes/crm/lead-sentiment.routes';
import pipelineAnomaliesRoutes from './routes/crm/pipeline-anomalies.routes';
import outreachSequencesRoutes from './routes/crm/outreach-sequences.routes';
import voiceOfCustomerRoutes from './routes/crm/voice-of-customer.routes';

import { logger } from './lib/logger';
import { notFoundHandler } from './middleware/errorHandler';
import { requireAuth } from './middleware/auth';
import { readOnlyGuard } from './middleware/readOnly';
import { withDemoIndustry } from './middleware/withDemoIndustry';
import { withProject, withIntegrationProject } from './middleware/withProject';
import { auditAll } from './middleware/auditAll';
import auditLogRoutes from './routes/auditLog.routes';
import {
  corsOrigin, helmetConfig, requestId, sanitiseError,
  prototypePoll, strictJson, perRouteLimit, loginLimiter,
} from './middleware/security';
import { demoExtensionsMiddleware } from './utils/demoExtensions';

// Routes
import authRoutes         from './routes/auth.routes';
import attendanceRoutes   from './routes/attendance.routes';
import leaveRoutes        from './routes/leave.routes';
import expensesRoutes     from './routes/expenses.routes';
import formsRoutes        from './routes/forms.routes';
import builderRoutes      from './routes/builder.routes';
import stockRoutes        from './routes/stock.routes';
import broadcastRoutes    from './routes/broadcast.routes';
import sosRoutes          from './routes/sos.routes';
import leaderboardRoutes  from './routes/leaderboard.routes';
import notifRoutes        from './routes/notifications.routes';
import learningRoutes     from './routes/learning.routes';
import grievanceRoutes    from './routes/grievance.routes';
import analyticsRoutes    from './routes/analytics.routes';
import visitlogRoutes     from './routes/visitlog.routes';
import uploadRoutes       from './routes/upload.routes';
import mediaRoutes        from './routes/media.routes';
import wmsRoutes          from './routes/wms.routes';
import usersRoutes        from './routes/users.routes';
import zonesRoutes        from './routes/zones.routes';
import rolesRoutes        from './routes/roles.routes';
import routePlanRoutes    from './routes/route-plan.routes';
import candidatesRouter   from './routes/candidates.routes';
import incentiveRoutes    from './routes/incentive.routes';
import activityMappingRoutes from './routes/activity-mapping.routes';
import clientRoutes          from './routes/client.routes';
import environmentsRoutes    from './routes/environments.routes';
import miscRoutes            from './routes/misc.routes';
import announcementRoutes    from './routes/announcements.routes';
import planogramRoutes       from './routes/planogram.routes';
import integrationsRoutes        from './routes/integrations.routes';
import messagingRoutes           from './routes/messaging.routes';
import integrationsPublicRoutes  from './routes/integrations-public.routes';
import distIntegrationsRoutes    from './routes/distribution/integrations.routes';
import developerApiRoutes        from './routes/crm/developerApi.routes';
import publicApiRoutes           from './routes/publicApi.routes';
import tallyAgentPublicRoutes    from './routes/tally-agent-public.routes';
import capturePublicRoutes       from './routes/distribution/capture-public.routes';
import kioskPublicRoutes        from './routes/kiosk-public.routes';
import distCaptureAdminRoutes    from './routes/distribution/capture-admin.routes';
import kiniPublicRoutes          from './routes/kini-public.routes';
import supportPublicRoutes       from './routes/support-public.routes';
import supportRoutes             from './routes/support.routes';
import onboardingRoutes          from './routes/onboarding.routes';
import appVersionRoutes          from './routes/app-version.routes';
import orgSettingsRoutes         from './routes/org-settings.routes';
import cronRoutes                from './routes/cron.routes';
import { startTallyEnqueuePoller } from './services/distribution/integrations/enqueue.poller';

// Other management routes (available, now mounted)
import activitiesRoutes   from './routes/activities.routes';
import assetsRoutes       from './routes/assets.routes';
import citiesRoutes       from './routes/cities.routes';
import managementRoutes   from './routes/management.routes';
import mcpConnectorRoutes from './routes/mcpConnector.routes';
import adminBillingRoutes from './routes/admin-billing.routes';
import broadcastEntitlementRoutes from './routes/broadcastEntitlement.routes';
import emailCampaignEntitlementRoutes from './routes/emailCampaignEntitlement.routes';
import skusRoutes         from './routes/skus.routes';
import storesRoutes       from './routes/stores.routes';
import companiesRoutes    from './routes/companies.routes';
import warehouseRoutes    from './routes/warehouse.routes';

// Distribution module
import distControlTowerRoutes  from './routes/distribution/control-tower.routes';
import distStagesRoutes        from './routes/distribution/stages.routes';
import distAiRoutes            from './routes/distribution/ai.routes';
import distBrandsRoutes        from './routes/distribution/brands.routes';
import distDistributorsRoutes  from './routes/distribution/distributors.routes';
import distIncentivesRoutes    from './routes/distribution/incentives.routes';
import distPriceListsRoutes    from './routes/distribution/price-lists.routes';
import distOrdersRoutes        from './routes/distribution/orders.routes';
import distSalesmanRoutes      from './routes/distribution/salesman.routes';
import distUploadsRoutes       from './routes/distribution/uploads.routes';
import distInvoicesRoutes      from './routes/distribution/invoices.routes';
import distReportsRoutes       from './routes/distribution/reports.routes';
import distClosingStockRoutes  from './routes/distribution/closing-stock.routes';
import distCollectionTargetsRoutes from './routes/distribution/collection-targets.routes';
import distDispatchesRoutes    from './routes/distribution/dispatches.routes';
import distDeliveriesRoutes    from './routes/distribution/deliveries.routes';
import distPaymentsRoutes      from './routes/distribution/payments.routes';
import distLedgerRoutes        from './routes/distribution/ledger.routes';
import distSchemesRoutes       from './routes/distribution/schemes.routes';
import distPromotionsRoutes    from './routes/distribution/promotions.routes';
import distStockRoutes         from './routes/distribution/stock.routes';
import { batchesRouter as distBatchesRoutes, receivingRouter as distReceivingRoutes } from './routes/distribution/batches.routes';
import distVanRoutes           from './routes/distribution/van.routes';
import distDamageRoutes        from './routes/distribution/damage.routes';
import distClaimsRoutes        from './routes/distribution/claims.routes';
import distReconRoutes         from './routes/distribution/reconciliation.routes';
import distReturnsRoutes       from './routes/distribution/returns.routes';
import distSecondaryRoutes     from './routes/distribution/secondary-sales.routes';
// Last-mile distribution: tertiary sales (retailer → consumer) + consumer
// registrations (which auto-create CRM leads). Closes the visibility gap
// where brand owners track product all the way to the distributor but
// lose sight after that.
import distTertiaryRoutes      from './routes/distribution/tertiary-sales.routes';
import distConsumerRegRoutes   from './routes/distribution/consumer-registrations.routes';
import distGstinRoutes         from './routes/distribution/gstin.routes';
import organisationsRoutes     from './routes/organisations.routes';
import crmRoutes               from './routes/crm.routes';
import financeRoutes           from './routes/finance.routes';
import financePublicRoutes     from './routes/finance-public.routes';
import hrmsRoutes              from './routes/hrms.routes';
import hrmsSelfRoutes          from './routes/hrmsSelf.routes';
import whatsappWebhookPublicRoutes from './routes/crm/whatsapp-webhook-public.routes';
import oauthRoutes             from './routes/oauth.routes';
import { authorizationServerMetadata } from './controllers/oauth.controller';
import { requireOAuth }         from './middleware/oauthAuth';
import { mcpHandler, protectedResourceMetadata } from './mcp/server';
import { AuthRequest }          from './types';
import verifiedSendersRoutes   from './routes/crm/verified-senders.routes';
import verifiedSendersPublicRoutes from './routes/crm/verified-senders-public.routes';
import emailAlertsRoutes       from './routes/crm/email-alerts.routes';
import emailTrackingRoutes     from './routes/crm/email-tracking.routes';
import emailUnsubscribeRoutes  from './routes/crm/email-unsubscribe.routes';

const app = express();

// ── Request correlation (per-request UUID, echoed in X-Request-Id) ──
app.use(requestId);

// ── Security headers (strict CSP + HSTS preload + Permissions-Policy) ──
app.use(helmet(helmetConfig));
app.set('trust proxy', 1);

// ── CORS allowlist (env-driven, no more open `cb(null,true)`) ──
// Public lead-capture endpoints (embed.js + the matching webhook POST)
// need to allow ANY origin so customers can paste them on their own
// sites. Mount this BEFORE the env-driven cors() so the global
// allowlist doesn't block the cross-origin POST that the embed makes.
import * as path from 'path';
app.get('/embed.js', cors({ origin: '*' }), function (_req, res) {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  // Short cache so brand-tweaks ship within an hour without a version bump.
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.sendFile(path.join(__dirname, '..', 'public', 'embed.js'));
});

// ── Hosted lead-capture form ─────────────────────────────────────
// Zero-code option for clients who don't have / can't edit a website.
// They share https://<api>/f/<integration_id>?key=<webhook_secret> as
// a link or QR — visitors land on a clean Kinematic-branded page that
// posts directly to the integration's webhook. Same dedup + scope as
// every other inbound surface.
app.get('/f/:id', cors({ origin: '*' }), withIntegrationProject, async function (req, res, next) {
  try {
    const { supabaseAdmin } = await import('./lib/supabase');
    const integrationId = String(req.params.id || '').trim();
    const key = String(req.query.key || '').trim();
    if (!integrationId || !key) {
      res.status(400).type('text/html').send('<h2 style="font-family:sans-serif">Invalid form link</h2>');
      return;
    }
    const { data: integration } = await supabaseAdmin.from('crm_lead_source_integrations')
      .select('id, label, provider, webhook_secret, status, config')
      .eq('id', integrationId)
      .maybeSingle();
    if (!integration || integration.webhook_secret !== key || integration.status === 'disabled') {
      res.status(404).type('text/html').send('<h2 style="font-family:sans-serif">Form not found</h2>');
      return;
    }
    const providerSlug = String(integration.provider).replace(/_/g, '-');
    const webhookBase = `${req.protocol}://${req.get('host')}`;
    const webhookUrl = `${webhookBase}/api/v1/integrations/webhook/${providerSlug}/${integration.id}?key=${encodeURIComponent(key)}`;
    const embedUrl   = `${webhookBase}/embed.js`;

    // Per-form presentation is authored in the dashboard Form Designer and
    // persisted on the integration row as `config.form`. Every field is
    // optional — anything unset falls back to the sensible default, so legacy
    // forms (config.form absent) render exactly as they did before.
    const ALLOWED_FIELDS = ['name', 'email', 'phone', 'city', 'company', 'message'];
    const esc = (v: unknown) =>
      String(v ?? '')
        .replace(/&/g, '&amp;').replace(/"/g, '&quot;')
        .replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const formCfg = ((integration as { config?: { form?: Record<string, unknown> } }).config?.form) ?? {};

    // Fields accept either ["name","phone"] or [{ key, required }] — keep the
    // author's order, drop anything not whitelisted, de-dup, and fall back to
    // the classic default set when nothing valid was configured.
    const rawFields = Array.isArray((formCfg as { fields?: unknown }).fields)
      ? (formCfg as { fields: unknown[] }).fields : [];
    const seen = new Set<string>();
    const orderedKeys: string[] = [];
    const requiredKeys: string[] = [];
    for (const f of rawFields) {
      const rec = (f && typeof f === 'object') ? (f as { key?: unknown; required?: unknown }) : null;
      const k = String(rec ? rec.key : f).trim().toLowerCase();
      if (!ALLOWED_FIELDS.includes(k) || seen.has(k)) continue;
      seen.add(k); orderedKeys.push(k);
      if (rec && rec.required === true) requiredKeys.push(k);
    }
    const fieldsAttr   = (orderedKeys.length ? orderedKeys : ['name', 'email', 'phone', 'city', 'message']).join(',');
    const requiredAttr = requiredKeys.join(',');

    const cfg = formCfg as {
      title?: unknown; description?: unknown; primary_color?: unknown;
      success_message?: unknown; submit_label?: unknown; redirect_url?: unknown;
    };
    const title       = esc(cfg.title || integration.label || 'Get a callback');
    const description = esc(cfg.description || '');
    const primary     = /^#[0-9a-fA-F]{6}$/.test(String(cfg.primary_color || '')) ? String(cfg.primary_color) : '#E01E2C';
    const success     = esc(cfg.success_message || '');
    const submitLabel = esc(cfg.submit_label || '');
    // Only allow http(s) redirects so a stored value can't become a javascript: sink.
    const redirect    = /^https?:\/\//i.test(String(cfg.redirect_url || '')) ? esc(cfg.redirect_url) : '';

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${title}</title>
  <style>
    html,body{margin:0;padding:0;background:#F3F4F6;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:#111827;}
    .wrap{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;}
    .card{max-width:440px;width:100%;background:#fff;border-radius:14px;box-shadow:0 6px 30px rgba(0,0,0,0.08);padding:8px;}
    footer{margin-top:14px;font-size:11px;color:#6B7280;text-align:center;}
  </style>
</head>
<body>
  <main class="wrap">
    <div class="card">
      <div data-kinematic-form="${esc(webhookUrl)}"
           data-title="${title}"${description ? `\n           data-description="${description}"` : ''}
           data-primary-color="${primary}"
           data-fields="${fieldsAttr}"${requiredAttr ? `\n           data-required="${requiredAttr}"` : ''}${success ? `\n           data-success="${success}"` : ''}${submitLabel ? `\n           data-submit-label="${submitLabel}"` : ''}${redirect ? `\n           data-redirect="${redirect}"` : ''}></div>
    </div>
  </main>
  <script src="${esc(embedUrl)}" async></script>
</body>
</html>`);
  } catch (e) { next(e); }
});

// Wildcard CORS specifically for the inbound webhook path. The endpoint
// authenticates per request via the `?key=<webhook_secret>` query param,
// so opening it to all origins is intentional — anyone with the URL is
// already authorised.
app.use('/api/v1/integrations/webhook', cors({ origin: '*' }));

// Wildcard CORS for the public consumer-capture endpoints. They are hit
// cross-origin from the outlet QR landing page and carry no credentials — the
// `:token` in the URL is the only authorisation — so opening them to all origins
// is intentional. Placed BEFORE the strict allowlist so the preflight succeeds.
app.use('/api/v1/distribution/capture', cors({ origin: '*' }));

// Strict CORS for the dashboard/app API surface — origin must be allowlisted.
const STRICT_CORS = {
  origin: corsOrigin,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type', 'Authorization', 'Idempotency-Key', 'X-Idempotency-Key',
    'x-org-id', 'x-client-id', 'X-Org-Id', 'X-Client-Id', 'X-Request-Id',
    'X-Kinematic-Project', 'x-kinematic-project',
    // Master-admin user impersonation (see maybeImpersonateUser in
    // middleware/auth.ts). Must be allowlisted or the browser's CORS
    // preflight drops it and impersonation silently no-ops.
    'X-Impersonate-User-Id', 'x-impersonate-user-id',
    // Demo-mode industry theming header (see withDemoIndustry middleware)
    // sent by the dashboard. Must be allowlisted or the browser's CORS
    // preflight rejects EVERY request (login included) for any session
    // that has a demo industry active.
    'X-Demo-Industry', 'x-demo-industry',
  ],
  maxAge: 600,
};

// Public OAuth 2.0 + MCP endpoints must NOT be gated by the dashboard CORS
// allowlist: they're hit cross-origin by external connectors (ChatGPT/Claude)
// and by the login/consent form, whose Origin is the API's OWN host — which is
// deliberately not in the dashboard allowlist. corsOrigin hard-rejects those
// with a 500, so reflect any origin for these public paths instead.
const PUBLIC_CORS = {
  origin: true,
  credentials: false,
  methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  maxAge: 600,
};
function isPublicAuthPath(p: string): boolean {
  return p === '/mcp' || p.startsWith('/oauth') || p.startsWith('/.well-known/');
}
app.use(cors((req, cb) => {
  const p = (req as express.Request).path || '';
  cb(null, isPublicAuthPath(p) ? PUBLIC_CORS : STRICT_CORS);
}));

// ── Global rate limiting (broad ceiling). Per-route caps are applied below. ──
const limiter = rateLimit({
  windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '900000', 10),
  max: parseInt(process.env.RATE_LIMIT_MAX || '5000', 10),
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, _next, options) => {
    logger.warn(`Rate limit exceeded for IP: ${req.ip}, Path: ${req.path}`);
    res.status(options.statusCode).json({
      success: false,
      error: 'Too many requests. Please slow down.',
      code: 'TOO_MANY_REQUESTS',
      request_id: (req as any).id,
    });
  },
});

app.use('/api', limiter);
// NOTE: loginLimiter is mounted AFTER express.json() below — its keyGenerator
// reads req.body.email, which is undefined until the body is parsed. Mounting it
// here (pre-parse) silently degraded it to an IP-only limiter. See SECURITY_AUDIT
// finding R-1.

// ── HTTP logging ─────────────────────────────────────
// Redact secrets/tokens that ride in query strings (e.g. /f/:id?key=…,
// /crm/unsubscribe?t=…) before they land in the persistent access log.
// SECURITY_AUDIT finding P-1.
const REDACT_QS = /([?&](?:key|t|token|secret|password|access_token|refresh_token|api_key|apikey|sig|signature)=)[^&#]*/gi;
morgan.token('safeurl', (req: any) => String(req.originalUrl || req.url || '').replace(REDACT_QS, '$1[REDACTED]'));
const COMBINED_SAFE =
  ':remote-addr - :remote-user [:date[clf]] ":method :safeurl HTTP/:http-version" :status :res[content-length] ":referrer" ":user-agent"';
app.use(morgan(COMBINED_SAFE, {
  stream: { write: (msg) => logger.http(msg.trim()) },
  skip: (req) => req.path === '/health',
}));

// ── Body parsing & misc ────────────────────────────────────
app.use(compression({ threshold: 1024 }));   // skip gzip on payloads <1KB — saves CPU on small JSON
// Stash the raw request body on `req.rawBody` so webhook providers can verify
// HMAC signatures (e.g. Meta Lead Ads' X-Hub-Signature-256 is a sha256 of the
// literal POST bytes — re-stringifying parsed JSON would break the digest).
// Kept only for the request lifetime; bounded by each parser's own limit.
const stashRawBody = (req: express.Request, _res: express.Response, buf: Buffer) => {
  (req as unknown as { rawBody?: Buffer }).rawBody = buf;
};
// Default JSON cap is 2 MB. The planogram shelf-capture and brand-image "parse"
// endpoints, though, carry a full photo inline as base64 (`image_base64`, ~1.33×
// the file size) — a normal phone photo blows past 2 MB and 413s "request entity
// too large". Give just those two paths a much larger cap; every other route
// keeps the 2 MB limit so the rawBody buffer stays bounded on the general path.
const standardJson  = express.json({ limit: '2mb',  strict: true, verify: stashRawBody });
const largeImageJson = express.json({ limit: '25mb', strict: true, verify: stashRawBody });
const LARGE_JSON_SUFFIXES = ['/planograms/captures', '/planograms/parse'];
app.use((req, res, next) =>
  (LARGE_JSON_SUFFIXES.some((s) => req.path.endsWith(s)) ? largeImageJson : standardJson)(req, res, next),
);
app.use(express.urlencoded({ extended: false, limit: '256kb' }));
app.use('/api/v1/auth/login', loginLimiter);                   // composite (IP + email) brute-force throttle — after body parse so req.body.email is available
app.use(strictJson);                                            // mutating routes must send JSON
app.use(prototypePoll);                                         // block __proto__ / constructor injection
app.use(auditAll);                                              // log every state change after the response finishes
app.use(withProject);                                           // route each request to its Supabase project (X-Kinematic-Project; default → single project)
app.use(withDemoIndustry);                                      // demo-only: pick the industry vertical fixture set (X-Demo-Industry; default → generic)

// ── Health check ───────────────────────────────────
app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'kinematic-api',
    version: '1.0.4-reports-embed-fix',
    timestamp: new Date().toISOString(),
  });
});

// ── API routes ─────────────────────────────────────
const V1 = '/api/v1';

import { requireModule, enforceCityScope } from './middleware/rbac';
import { moduleGate } from './middleware/moduleGate';

// ── Public webhook ingestion (NO auth) ───────────────────────
// Mounted BEFORE the auth-catch-all below so provider webhooks
// (web-form, generic, Meta, Google Ads) can post without a JWT. Each
// integration is identified by `:id` in the URL and verified via the
// per-integration secret (URL key or HMAC, depending on provider).
// Mirrors the WhatsApp webhook pattern at /crm/webhooks/whatsapp.
// Mounted at `${V1}/integrations` (not `/integrations/webhook`) so the
// router can also expose the dedicated inbound-email relay at the exact
// `/api/v1/integrations/inbound-email/relay` path the SES/Lambda relay
// posts to; the router itself keeps the `/webhook/:provider/:id` prefix on
// the pre-existing routes, so those public URLs are unchanged. This mount
// still runs before the `requireAuth, integrationsRoutes` mount further
// below, and its routes' literal first segments ("webhook",
// "inbound-email") never collide with that router's `:id`-shaped paths.
app.use(`${V1}/integrations`, integrationsPublicRoutes);

// Mobile parity (Phase 5 of the integrations plan): the iOS/Android apps
// have no `/dashboard/...` to land on after consent, so their `return` is
// instead the app's own registered URL scheme (`kinematic://`), which the
// OS hands straight back to the app — never through a server. Validated
// against this EXACT host so the authorize endpoints (integrations.routes.ts)
// can't be turned into an open redirect by an arbitrary `kinematic://` value.
const MOBILE_OAUTH_RETURN_RE = /^kinematic:\/\/integrations-connected(\?[a-zA-Z0-9=&_.-]*)?$/;
function isMobileOAuthReturn(ret: string): boolean {
  return MOBILE_OAUTH_RETURN_RE.test(ret);
}
// `ret` is already a complete URL for the mobile case — unlike the web
// `/dashboard/...` case, it must NOT be prefixed with dashUrl.
function resolveOAuthBack(dashUrl: string, defaultBack: string, ret: string | null): string {
  if (!ret) return defaultBack;
  return isMobileOAuthReturn(ret) ? ret : `${dashUrl}${ret}`;
}

// Public Google OAuth callback — Google redirects without an auth
// header so this MUST be mounted before the requireAuth gate. The
// state JWT carries the user id, so we still verify identity.
//
// Also serves Gmail sync's AND Google Drive's OAuth round-trips (kind:
// 'gmail_oauth' / 'drive_oauth'): both ride the same Google OAuth app
// (GOOGLE_OAUTH_CLIENT_ID/SECRET/REDIRECT_URI) as Calendar — they just
// request different scopes — so they reuse this exact already-registered
// redirect URI rather than needing their own callback path + a second
// Google Cloud Console registration. The integrations are otherwise
// unrelated: separate token tables (user_google_integrations /
// user_gmail_integrations / user_google_drive_integrations), separate
// connect/disconnect, dispatched purely by the state JWT's `kind`.
app.get(`${V1}/integrations/google/callback`, async (req, res, next) => {
  try {
    const { default: jwt } = await import('jsonwebtoken');
    const dashUrl = process.env.DASHBOARD_URL || 'http://localhost:3000';
    // Where to land after consent. Default: the Activities calendar view (where
    // the calendar banner lives). A `ret` path in the state (in-app /dashboard/
    // only) overrides it — used by the email-campaign composer's Connect button.
    const defaultBack = `${dashUrl}/dashboard/crm/activities?layout=calendar`;
    const withParam = (base: string, k: string, v: string) =>
      `${base}${base.includes('?') ? '&' : '?'}${k}=${encodeURIComponent(v)}`;
    const code  = String(req.query.code || '');
    const state = String(req.query.state || '');
    const err   = String(req.query.error || '');
    const secret = oauthStateSecret();
    let payload: { uid: string; oid: string; pk?: string; kind: string; ret?: string } | null = null;
    if (state) { try { payload = jwt.verify(state, secret) as typeof payload; } catch { payload = null; } }
    const ret = payload && typeof payload.ret === 'string'
      && (payload.ret.startsWith('/dashboard/') || isMobileOAuthReturn(payload.ret))
      ? payload.ret : null;
    // Drive's own default landing (no `ret`) is the Marketplace's Productivity
    // section, not the calendar view — there's no Drive-specific banner yet.
    const isGmail = payload?.kind === 'gmail_oauth';
    const isDrive = payload?.kind === 'drive_oauth';
    const driveDefaultBack = `${dashUrl}/dashboard/crm/settings/integrations#productivity`;
    const back = resolveOAuthBack(dashUrl, isDrive ? driveDefaultBack : defaultBack, ret);
    const svc = isDrive
      ? await import('./services/integrations/googleDrive.service')
      : isGmail
        ? await import('./services/integrations/gmail.service')
        : await import('./services/integrations/googleCalendar.service');
    if (!svc.isConfigured()) {
      return res.redirect(withParam(isDrive ? driveDefaultBack : defaultBack, 'error', 'not_configured'));
    }
    if (err) return res.redirect(withParam(back, 'error', err));
    if (!code || !state) return res.redirect(withParam(back, 'error', 'missing_params'));
    if (!payload || (payload.kind !== 'google_oauth' && payload.kind !== 'gmail_oauth' && payload.kind !== 'drive_oauth') || !payload.uid || !payload.oid) {
      return res.redirect(withParam(back, 'error', 'invalid_state'));
    }
    // This callback carries no X-Kinematic-Project header (it's a raw Google
    // redirect), so we MUST set the project context explicitly before the write.
    // Prefer the project pinned into the state at authorize time; fall back to
    // resolving it from the user id for links minted before that pin existed.
    const { runWithProject, isKnownProject, resolveProjectForUserIdAsync } = await import('./lib/projects');
    const projectKey = payload.pk && isKnownProject(payload.pk)
      ? payload.pk
      : await resolveProjectForUserIdAsync(payload.uid);
    const { email } = await runWithProject(projectKey, () => svc.completeOAuth(payload!.uid, payload!.oid, code));
    return res.redirect(withParam(back, 'connected', email));
  } catch (e) { next(e); }
});

// Public Microsoft OAuth callback — mirrors the Google callback above
// exactly (same unauthenticated-redirect constraint, same state-JWT
// project pinning). See outlookCalendar.service.ts for what differs under
// the hood between the two providers.
app.get(`${V1}/integrations/outlook/callback`, async (req, res, next) => {
  try {
    const { default: jwt } = await import('jsonwebtoken');
    const { completeOAuth, isConfigured } = await import('./services/integrations/outlookCalendar.service');
    const { runWithProject, isKnownProject, resolveProjectForUserIdAsync } = await import('./lib/projects');
    const dashUrl = process.env.DASHBOARD_URL || 'http://localhost:3000';
    const defaultBack = `${dashUrl}/dashboard/crm/activities?layout=calendar`;
    const withParam = (base: string, k: string, v: string) =>
      `${base}${base.includes('?') ? '&' : '?'}${k}=${encodeURIComponent(v)}`;
    if (!isConfigured()) {
      return res.redirect(withParam(defaultBack, 'error', 'not_configured'));
    }
    const code  = String(req.query.code || '');
    const state = String(req.query.state || '');
    const err   = String(req.query.error || '');
    const secret = oauthStateSecret();
    let payload: { uid: string; oid: string; pk?: string; kind: string; ret?: string } | null = null;
    if (state) { try { payload = jwt.verify(state, secret) as typeof payload; } catch { payload = null; } }
    const ret = payload && typeof payload.ret === 'string'
      && (payload.ret.startsWith('/dashboard/') || isMobileOAuthReturn(payload.ret))
      ? payload.ret : null;
    const back = resolveOAuthBack(dashUrl, defaultBack, ret);
    if (err) return res.redirect(withParam(back, 'error', err));
    if (!code || !state) return res.redirect(withParam(back, 'error', 'missing_params'));
    if (!payload || payload.kind !== 'outlook_oauth' || !payload.uid || !payload.oid) {
      return res.redirect(withParam(back, 'error', 'invalid_state'));
    }
    const projectKey = payload.pk && isKnownProject(payload.pk)
      ? payload.pk
      : await resolveProjectForUserIdAsync(payload.uid);
    const { email } = await runWithProject(projectKey, () => completeOAuth(payload!.uid, payload!.oid, code));
    return res.redirect(withParam(back, 'connected', email));
  } catch (e) { next(e); }
});

// ── Public Tally bridge-agent endpoints (NO auth) ────────────────────
// The Windows bridge agent running on the distributor's PC polls these
// to fetch pending Tally jobs and report back results. Per-integration
// agent_secret in `?key=` verifies identity (constant-time compared in
// the controller). Mounted BEFORE the auth catch-all so the agent never
// needs a JWT.
app.use(`${V1}/integrations/tally`, tallyAgentPublicRoutes);

// ── Public Developer API (Zapier / Make marketplace card) ───────────
// Authenticates by Bearer kin_live_... key, not a session JWT — mounted
// before the auth catch-all for the same reason the Tally bridge-agent
// routes are. See routes/publicApi.routes.ts.
app.use(`${V1}/public-api`, publicApiRoutes);

// ── Public consumer self-registration capture (NO auth) ──────────────
// A consumer scans an outlet's QR (or opens its wa.me link) and lands on a
// no-login page that POSTs here. The `:token` in the path is the outlet's
// capture secret — the route resolves the outlet (and its Supabase project) from
// it, then reuses the consumer-registration pipeline (tertiary sale + CRM lead).
// Per-IP rate-limited in the router. Mounted BEFORE the requireAuth catch-all.
app.use(`${V1}/distribution/capture`, capturePublicRoutes);

// ── Site-kiosk punch (NO user JWT) ───────────────────────────────────
// A shared tablet at a factory gate cannot sign in as the master admin. It
// authenticates with a per-device token in X-Kiosk-Token (32 random bytes,
// stored only as a SHA-256 hash) and the worker's own four-digit PIN (stored
// only as a salted scrypt hash). The token also carries the tenant and the
// site, so no header can punch into another company's attendance; the time and
// the verdict are the server's, never the tablet's. Per-IP rate-limited in the
// router, with a per-person lockout in the database. Mounted BEFORE the
// requireAuth catch-all.
app.use(`${V1}/kiosk`, kioskPublicRoutes);

// ── Public KINI website-chatbot ingestion (NO user JWT) ──────────────
// The marketing website's kini-chat.php proxy POSTs each conversation
// turn here to store the transcript + create a lead. Authenticated by a
// shared secret (KINI_WEB_CHAT_KEY) checked in the controller. Mounted
// BEFORE the auth catch-all so it never needs a Supabase JWT.
app.use(`${V1}/kini/public`, kiniPublicRoutes);
// KINI WhatsApp bot → support tickets (shared KINI key, checked in the controller).
app.use(`${V1}/support/public`, supportPublicRoutes);
// Public invoice/quote share links — token in the path is the credential, so this
// must sit BEFORE the global requireAuth gate below.
app.use(`${V1}/finance/public`, financePublicRoutes);

// ── Public app-version check (NO auth) ───────────────────────────────
// The mobile apps poll this on cold start to learn the latest / minimum
// supported build and prompt the user to update. Mounted BEFORE the
// requireAuth catch-all so a logged-out (or old, token-less) install can
// still learn it needs updating. See app-version.routes.ts.
app.use(`${V1}/app`, appVersionRoutes);

// ── Public planogram reference-pack images (NO auth) ─────────────
// Front-of-pack shots bundled with the API under public/planogram-refs
// are the per-SKU reference images shelf-recognition matches against
// (planograms.expected_skus[].ref_image_url). Served at a stable ROOT
// path (outside /api/v1, so the requireAuth catch-all never gates them)
// so those URLs resolve without a JWT. Long cache + immutable: the files
// are content-addressed by sku_id and only change on a redeploy.
app.use(
  '/assets/planogram-refs',
  express.static(path.join(process.cwd(), 'public', 'planogram-refs'), {
    maxAge: '7d',
    immutable: true,
    fallthrough: false,
  }),
);

// ── Internal cron endpoints (NO user JWT) ───────────────────────
// Invoked by pg_cron via a Supabase Edge Function. Each endpoint in
// this router enforces its own shared-secret bearer check (see
// requireEdgeSecret in cron.routes.ts) so unauthenticated callers get
// a 401 immediately. Mounted BEFORE the auth catch-all so requests
// don't get short-circuited by requireAuth (which would 401 on a
// missing Supabase JWT).
app.use(`${V1}/cron`, cronRoutes);

// ── OAuth 2.0 authorization server (NO user JWT) ─────────────────
// Powers "Connect your Kinematic account" for external assistants (ChatGPT
// Apps, Claude connectors) via the MCP server. Mounted at ROOT (outside
// /api/v1, so the auth catch-all never sees it) — /authorize + /token
// authenticate the user themselves and issue OAuth tokens; the MCP server
// (Phase 2) then validates those tokens with requireOAuth. The RFC 8414
// discovery document lets MCP clients find these endpoints automatically.
app.get('/.well-known/oauth-authorization-server', authorizationServerMetadata);
app.use('/oauth', oauthRoutes);

// ── MCP server (OAuth-protected) ─────────────────────────────────
// The Streamable-HTTP endpoint external assistants (ChatGPT Apps, Claude
// connectors) call once connected. requireOAuth validates the opaque token,
// hydrates req.user, and runs the request in the token's project; each tool
// then enforces scope ∩ RBAC + audit. RFC 9728 protected-resource metadata
// points clients at the authorization server so the OAuth flow can start.
const mcpPublicBase = (req: express.Request) =>
  (process.env.API_PUBLIC_URL || '').replace(/\/+$/, '') || `${req.protocol}://${req.get('host')}`;
// Meta Muse connector listing: domain-ownership file. Public, no auth; serves
// only the token Meta issued (any other token 404s).
const MUSE_CHALLENGE_TOKEN = 'e72cfc75030ebeac52237cc286098643c9978eaebae4faaceffefa77568ad6b8';
app.get('/.well-known/muse-challenge/:token', (req, res) => {
  if (req.params.token !== MUSE_CHALLENGE_TOKEN) return res.status(404).type('text/plain').send('Not found');
  res.type('text/plain').send(`muse-challenge=${MUSE_CHALLENGE_TOKEN}`);
});
app.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'],
  (req, res) => { res.json(protectedResourceMetadata(mcpPublicBase(req))); });
app.post('/mcp',
  express.json(),
  (req, res, next) => {
    // Diagnostic: record that /mcp was reached and the transport-relevant shape
    // (JSON-RPC method, whether a bearer arrived, and the Accept/Content-Type the
    // client sent — the MCP Streamable-HTTP transport is picky about Accept).
    const b = (req.body || {}) as { method?: unknown; id?: unknown };
    logger.info(`[mcp] POST reached: method=${typeof b.method === 'string' ? b.method : '(none)'} id=${b.id ?? '-'} hasAuth=${!!req.headers.authorization} accept="${req.headers.accept || ''}" content-type="${req.headers['content-type'] || ''}"`);
    res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${mcpPublicBase(req)}/.well-known/oauth-protected-resource"`);
    next();
  },
  requireOAuth(),
  (req, res) => { void mcpHandler(req as AuthRequest, res); });
// Stateless server: GET (SSE) / DELETE (session end) are not used.
app.all('/mcp', (_req, res) => { res.status(405).json({ error: 'method_not_allowed' }); });

// ── Demo intercept for non-CRM modules ──────────────────────────
// Mounted before the protected route handlers so demo-org requests get
// canned fixtures from demoExtensionsMiddleware instead of hitting empty
// database queries. /auth/* is excluded (those routes can't require auth —
// they're what *issues* tokens). CRM has its own demoCrmMiddleware on the
// CRM router; this middleware skips /crm/* paths internally so requests
// fall through to it.
//
// Performance note: requireAuth's profile cache makes the second invocation
// (from the per-route mounts below) a single map lookup, so the overhead
// here is negligible on the hot path.
app.use(V1, (req, res, next) => {
  const p = req.path;
  if (p === '/auth' || p.startsWith('/auth/')) return next();
  // Email open/click trackers are hit straight from a recipient's inbox
  // without any Bearer header — the 32-char token in the URL path is the
  // auth. Has to bypass the catch-all gate too, not just the inner /crm
  // mount, otherwise the global requireAuth here 401's the click before
  // it ever reaches the public router below.
  if (p.startsWith('/crm/emails/track/')) return next();
  // Same shape for the verified-sender confirmation link the recipient
  // clicks from the verification email. Token in path = auth.
  if (p.startsWith('/crm/verified-senders/verify/')) return next();
  // List-Unsubscribe handler — Gmail/Yahoo (RFC 8058) POST here with
  // no auth header; the 32-char token in ?t= is the auth.
  if (p === '/crm/unsubscribe') return next();
  // Meta WhatsApp webhook — Meta calls GET (challenge verify) and POST
  // (inbound messages / statuses) with NO Bearer header; the verify token
  // and the X-Hub-Signature-256 HMAC are the auth. Must bypass this global
  // gate so the public router (mounted below, before the /crm catch-all) can
  // handle it — otherwise every Meta call 401s here.
  if (p === '/crm/webhooks/whatsapp') return next();
  return requireAuth(req as any, res, next);
}, demoExtensionsMiddleware);

// Read-only account guard. Runs once here (req.user is populated by the
// catch-all above) so it applies to every protected /api/v1 route: blocks all
// writes for users flagged users.is_read_only, while leaving reads and the
// login-as/impersonate view-switch intact. No-op for everyone else.
app.use(V1, readOnlyGuard);

// A client sees only the modules ticked for it. Log-only until MODULE_GATE=enforce (see middleware/moduleGate.ts).
app.use(V1, moduleGate);

// Public/Auth routes (loginLimiter already applied at /auth/login above)
app.use(`${V1}/auth`,          perRouteLimit({ windowMs: 60_000, max: 30, skip: (req) => req.path === '/refresh' }), authRoutes); // /refresh has its own limits in auth.routes.ts

// Protected routes with RBAC
app.use(`${V1}/attendance`,    requireAuth, enforceCityScope, attendanceRoutes);
app.use(`${V1}/leave`,         requireAuth, leaveRoutes);
app.use(`${V1}/expenses`,      requireAuth, requireModule('field_expenses'), expensesRoutes);
app.use(`${V1}/forms`,         requireAuth, enforceCityScope, formsRoutes);
app.use(`${V1}/builder`,       requireAuth, builderRoutes);
app.use(`${V1}/stock`,         requireAuth, requireModule('inventory'), stockRoutes);
app.use(`${V1}/broadcast`,     requireAuth, broadcastRoutes);
app.use(`${V1}/sos`,           requireAuth, sosRoutes);
app.use(`${V1}/leaderboard`,   requireAuth, leaderboardRoutes);
app.use(`${V1}/notifications`, requireAuth, notifRoutes);
app.use(`${V1}/learning`,      requireAuth, learningRoutes);
app.use(`${V1}/grievances`,    requireAuth, requireModule('grievances'), grievanceRoutes);
app.use(`${V1}/support`,       supportRoutes); // Help & Support + the support inbox; every user, no module gate
app.use(`${V1}/onboarding`,    onboardingRoutes); // KINI-led client setup; the module check is the step list itself
app.use(`${V1}/analytics`,     requireAuth, enforceCityScope, analyticsRoutes);
app.use(`${V1}/visits`,        requireAuth, enforceCityScope, visitlogRoutes);
app.use(`${V1}/upload`,        requireAuth, uploadRoutes);
app.use(`${V1}/media`,         requireAuth, mediaRoutes);
app.use(`${V1}/warehouses`,    requireAuth, requireModule('inventory'), wmsRoutes);
app.use(`${V1}/users`,         requireAuth, requireModule('users'), usersRoutes);
app.use(`${V1}/zones`,         requireAuth, enforceCityScope, zonesRoutes);
app.use('/api/v1/candidates',  requireAuth, candidatesRouter);
app.use(`${V1}/roles`,         requireAuth, rolesRoutes);
// Daily unit-slab incentive. Module-gated like every other SKU: a client
// without `crm_incentives` gets a 403 rather than an empty plan, so the
// entitlement is the single switch for the feature on web and in the apps.
app.use(`${V1}/incentives`,    requireAuth, requireModule('crm_incentives'), incentiveRoutes);
app.use('/api/v1/ai',          requireAuth, aiRouter);
app.use(`${V1}/activity-mappings`, requireAuth, activityMappingRoutes);
app.use(`${V1}/clients`,           requireAuth, clientRoutes);
app.use(`${V1}/environments`,      requireAuth, environmentsRoutes);
app.use(`${V1}/misc`,              requireAuth, miscRoutes);
// Platform announcements (a message from Kinematic to our clients' admins). The router's own guard
// narrows this to the named cross-org operators — requireAuth alone is nowhere near enough here.
app.use(`${V1}/announcements`,      requireAuth, announcementRoutes);
app.use(`${V1}/planograms`,        planogramRoutes);

// Route plan (singular and plural alias)
app.use(`${V1}/route-plan`,    requireAuth, enforceCityScope, routePlanRoutes);
app.use(`${V1}/route-plans`,   requireAuth, enforceCityScope, routePlanRoutes);

// Other management mounts
app.use(`${V1}/activities`,    requireAuth, activitiesRoutes);
app.use(`${V1}/assets`,        requireAuth, requireModule('inventory'), assetsRoutes);
app.use(`${V1}/cities`,        requireAuth, citiesRoutes);
app.use(`${V1}/management`,    requireAuth, managementRoutes);
app.use(`${V1}/skus`,          requireAuth, requireModule('inventory'), skusRoutes);
app.use(`${V1}/stores`,        requireAuth, enforceCityScope, storesRoutes);
app.use(`${V1}/companies`,     requireAuth, companiesRoutes);
app.use(`${V1}/warehouse`,     requireAuth, requireModule('inventory'), warehouseRoutes);

// ── Org-level admin settings (location-ping cadence today; more to come) ──
app.use(`${V1}/org-settings`,  requireAuth, orgSettingsRoutes);

// ── Platform admin: AI-assistant / MCP connector entitlement (super-admin) ──
app.use(`${V1}/admin/mcp-connector`, requireAuth, mcpConnectorRoutes);

// ── Admin Billing: planogram vision API cost per client/period (admin-tier) ──
app.use(`${V1}/admin/billing`, requireAuth, adminBillingRoutes);

// ── Platform admin: WhatsApp Campaigns entitlement (super-admin) ──
app.use(`${V1}/admin/broadcast-entitlement`, requireAuth, broadcastEntitlementRoutes);

// ── Platform admin: Email Campaigns entitlement (super-admin) ──
app.use(`${V1}/admin/email-campaign-entitlement`, requireAuth, emailCampaignEntitlementRoutes);

// ── Distribution module ────────────────────────────────
app.use(`${V1}/distribution/control-tower`,  requireAuth, requireModule('distribution'),              distControlTowerRoutes);
app.use(`${V1}/distribution/stages`,         requireAuth, requireModule('distribution'),              distStagesRoutes);
app.use(`${V1}/distribution/ai`,             requireAuth, requireModule('distribution'),              distAiRoutes);
app.use(`${V1}/distribution/brands`,         requireAuth, requireModule('distribution_brands'),       distBrandsRoutes);
app.use(`${V1}/distribution/distributors`,   requireAuth, requireModule('distribution_distributors'), distDistributorsRoutes);
app.use(`${V1}/distribution/incentives`,     requireAuth, requireModule('distribution_incentives'),   distIncentivesRoutes);
app.use(`${V1}/distribution/price-lists`,    requireAuth, requireModule('distribution_pricing'),      distPriceListsRoutes);
app.use(`${V1}/distribution/orders`,         requireAuth, requireModule('distribution_orders'),       distOrdersRoutes);
app.use(`${V1}/distribution/invoices`,       requireAuth, requireModule('distribution_invoicing'),    distInvoicesRoutes);
app.use(`${V1}/distribution/reports`,        requireAuth, requireModule('reports'),                   distReportsRoutes);
app.use(`${V1}/distribution/closing-stock`,  requireAuth, requireModule('distribution_stock'),        distClosingStockRoutes);
app.use(`${V1}/distribution/collection-targets`, requireAuth, requireModule('reports'),               distCollectionTargetsRoutes);
app.use(`${V1}/distribution/dispatches`,     requireAuth, requireModule('distribution_invoicing'),    distDispatchesRoutes);
app.use(`${V1}/distribution/deliveries`,     requireAuth,                                              distDeliveriesRoutes);
app.use(`${V1}/distribution/payments`,       requireAuth, requireModule('distribution_payments'),     distPaymentsRoutes);
app.use(`${V1}/distribution/ledger`,         requireAuth, requireModule('distribution_ledger'),       distLedgerRoutes);
app.use(`${V1}/distribution/schemes`,        requireAuth, requireModule('distribution_schemes'),      distSchemesRoutes);
app.use(`${V1}/distribution/promotions`,     requireAuth, requireModule('distribution_promotions'),   distPromotionsRoutes);
app.use(`${V1}/distribution/stock`,          requireAuth, requireModule('distribution_stock'),        distStockRoutes);
app.use(`${V1}/distribution/receiving`,      requireAuth, requireModule('distribution_receiving'),    distReceivingRoutes);
app.use(`${V1}/distribution/batches`,        requireAuth, requireModule('distribution_batches'),      distBatchesRoutes);
app.use(`${V1}/distribution/van-loads`,      requireAuth, requireModule('distribution_van'),          distVanRoutes);
app.use(`${V1}/distribution/damage`,         requireAuth, requireModule('distribution_damage'),       distDamageRoutes);
app.use(`${V1}/distribution/claims`,         requireAuth, requireModule('distribution_claims'),       distClaimsRoutes);
app.use(`${V1}/distribution/reconciliation`, requireAuth, requireModule('distribution_reconciliation'), distReconRoutes);
app.use(`${V1}/distribution/returns`,        requireAuth, requireModule('distribution_returns'),      distReturnsRoutes);
app.use(`${V1}/distribution/secondary-sales`,requireAuth, requireModule('distribution_consumer'),     distSecondaryRoutes);
// Tertiary sales + consumer registrations gate on the same SKU as
// secondary sales (distribution_consumer) — the brand owner's customer-
// facing surface always travels as a single module purchase.
app.use(`${V1}/distribution/tertiary-sales`,         requireAuth, requireModule('distribution_consumer'), distTertiaryRoutes);
app.use(`${V1}/distribution/consumer-registrations`, requireAuth, requireModule('distribution_consumer'), distConsumerRegRoutes);
// Consumer-capture admin: mint/rotate per-outlet QR tokens + list outlets for
// the printable QR pack. Same module gate as the consumer surfaces. (The public
// capture endpoint the QR points at is mounted, unauthenticated, above.)
app.use(`${V1}/distribution/capture-admin`, requireAuth, requireModule('distribution_consumer'), distCaptureAdminRoutes);
// External-facing / abuse-prone endpoints get tighter per-route limits.
app.use(`${V1}/distribution/gstin`,          requireAuth, perRouteLimit({ windowMs: 60_000, max: 30 }),  distGstinRoutes);
app.use(`${V1}/organisations`,               requireAuth,                                                organisationsRoutes);
app.use(`${V1}/distribution/uploads`,        requireAuth, perRouteLimit({ windowMs: 60_000, max: 60 }),  distUploadsRoutes);
app.use(`${V1}/salesman`,                    requireAuth, enforceCityScope, perRouteLimit({ windowMs: 60_000, max: 120 }), distSalesmanRoutes);

// Distribution → accounting integrations (Tally + future). Authenticated
// admin CRUD only; the bridge agent uses the public /integrations/tally
// routes mounted above.
app.use(`${V1}/distribution/integrations`,   requireAuth,                                             distIntegrationsRoutes);

// ── CRM lead NBA + Updates timeline (mounted BEFORE the main CRM router) ───
// Express short-circuits at the first mount whose path prefix matches AND
// whose router responds. Non-matching /leads/* and /ai/* paths fall
// through to crmRoutes below, so the existing routes are untouched.
app.use(`${V1}/crm/ai/next-best-action/lead`, requireAuth, leadNbaRoutes);
app.use(`${V1}/crm/ai/lead-routing`, requireAuth, leadRoutingRoutes);
app.use(`${V1}/crm/ai/cold-lead-risk`, requireAuth, coldLeadRiskRoutes);
app.use(`${V1}/crm/ai/lead-prequal`, requireAuth, leadPrequalRoutes);
app.use(`${V1}/crm/ai/lead-enrichment`, requireAuth, leadEnrichmentRoutes);
app.use(`${V1}/crm/ai/lead-duplicates`, requireAuth, leadDuplicatesRoutes);
app.use(`${V1}/crm/ai/lead-sentiment`, requireAuth, leadSentimentRoutes);
app.use(`${V1}/crm/ai/pipeline-anomalies`, requireAuth, pipelineAnomaliesRoutes);
app.use(`${V1}/crm/ai/outreach-sequences`, requireAuth, outreachSequencesRoutes);
app.use(`${V1}/crm/ai/voice-of-customer`, requireAuth, voiceOfCustomerRoutes);
app.use(`${V1}/crm/leads`,                    requireAuth, leadUpdatesRoutes);
// Public verified-sender confirmation — split out from the auth-gated
// verified-senders router because the recipient clicking the link in their
// inbox has no Bearer token (the 48+ char token in the path IS the auth).
// MUST be mounted BEFORE the auth-gated /crm/verified-senders router below,
// otherwise that broader prefix matches /verify/:token first and its
// requireAuth 401s the click.
app.use(`${V1}/crm/verified-senders/verify`,  verifiedSendersPublicRoutes);
// Verified senders + email alerts — same prefix-before-catch-all pattern
// so /crm/verified-senders/:id doesn't fall into a stray /crm/:id handler.
app.use(`${V1}/crm/verified-senders`,         requireAuth, requireModule('crm_email'), verifiedSendersRoutes);
app.use(`${V1}/crm/email-alerts`,             requireAuth, requireModule('crm_email'), emailAlertsRoutes);

// Public email tracking — recipients click these from their inbox without
// an Authorization header. Mounted BEFORE the auth-gated crm router so
// the inbound click doesn't bounce on requireAuth. The token in the path
// IS the auth: it's a 32-char secret stamped onto the message at send time.
app.use(`${V1}/crm/emails/track`,             emailTrackingRoutes);

// Public unsubscribe — recipients (and Gmail/Yahoo on their behalf,
// via RFC 8058 one-click) hit this without an Authorization header.
// Same shape as the tracker: the 32-char token in `?t=` is the auth.
// Must be mounted BEFORE the auth-gated /crm router below.
app.use(`${V1}/crm/unsubscribe`,              emailUnsubscribeRoutes);

// Public Meta WhatsApp webhook — Meta calls it with NO Authorization header, so
// it MUST be mounted before the auth-gated /crm router below. It verifies the
// challenge with the global verify token and resolves the tenant from the
// payload's phone_number_id (see the router file).
app.use(`${V1}/crm/webhooks/whatsapp`, whatsappWebhookPublicRoutes);

// ── CRM module ──────────────────────────────────────
app.use(`${V1}/crm`, requireAuth, crmRoutes);
// Finance: master admin only; shareable per client via the non-universal `finance` module.
app.use(`${V1}/finance`, requireAuth, financeRoutes);
// HRMS (organisation + people): master admin only, never while impersonating. Gate lives in the router (requireHrmsAccess).
app.use(`${V1}/hrms`, requireAuth, hrmsRoutes);

// ── HRMS self-service: what a person may see about THEMSELVES ────────
// Deliberately NOT under /hrms, which is master-admin only (hrmsAccess) because
// it holds PANs, bank accounts and salaries for the whole company. A field rep
// is not an admin and must never be made one to see their own payslip, so this
// is a separate mount behind requireAuth alone, with its own tighter rule: the
// person is resolved from the TOKEN through the identity link, never from a
// parameter, so there is no id anywhere here that could read a colleague's pay.
// PAN and bank come back masked even to their owner, and only a frozen or paid
// payslip is visible. This is the surface the iOS and Android apps consume.
app.use(`${V1}/my/hrms`, requireAuth, hrmsSelfRoutes);

// ── KINI agentic v2 (flag-gated; legacy /crm/ai/chat untouched) ─────────────
// Per-tenant rollout is controlled by org_settings(key='kini_agentic_v2'),
// enforced inside each handler via gate(). Disabled tenants get a clean
// 403 KINI_V2_DISABLED and clients fall back to the legacy v1 chat path.
app.use(`${V1}/kini`, requireAuth, kiniRoutes);

// ── Lead-source integrations (admin CRUD) ──────────────────────────
// Public webhook ingestion lives above the auth catch-all; this is the
// authenticated admin surface for connect/list/edit/disconnect/events.
app.use(`${V1}/integrations`, requireAuth, integrationsRoutes);

// ── Developer API (Zapier / Make marketplace card) ──────────────────
// Admin CRUD for API keys + outbound webhook subscriptions. The keys this
// issues are verified over on /api/v1/public-api/* below, which is mounted
// OUTSIDE this requireAuth gate (it authenticates via its own Bearer key).
app.use(`${V1}/crm/developer`, requireAuth, developerApiRoutes);

// ── Messaging — DMs, team chat, @mentions, web-push subscriptions ─────────
// Scope enforcement (city ∩ hierarchy subtree) lives in the service layer.
app.use(`${V1}/messaging`, requireAuth, messagingRoutes);

// ── Activity Log (super-admin only) ────────────────────────────
app.use(`${V1}/audit-log`, requireAuth, auditLogRoutes);

// ── 404 + error handlers ──────────────────────────────────
app.use(notFoundHandler);
app.use(sanitiseError);                                         // no stacks/PII to client; log full detail server-side

// ── Background workers ───────────────────────────────────
if (process.env.NODE_ENV !== 'test' && process.env.DISABLE_TALLY_POLLER !== 'true') {
  startTallyEnqueuePoller();
}

export default app;
