import { Response, NextFunction } from 'express';
import { AuthRequest } from '../types';
import { runWithProject, isKnownProject, fallbackProjectKey, resolveProjectForIntegrationAsync, resolveProjectForTokenAsync, resolveProjectForCaptureTokenAsync, resolveProjectForEmailTrackingTokenAsync, resolveProjectForTallyIntegrationAsync, resolveProjectForTallyPairingAsync, verifyProjectToken } from '../lib/projects';
import { hashPairingCode, normalisePairingCode } from '../services/distribution/integrations/tally.onboarding';
import { looksLikeDemoSession } from '../lib/demoSession';

// Reads the X-Kinematic-Project header and runs the remainder of the request
// inside that project's AsyncLocalStorage context, so supabase / supabaseAdmin
// / getUserClient and the JWT verifier all resolve to the correct Supabase
// project.
//
// When the header is absent or unknown we don't immediately give up to the
// default: an authenticated caller's bearer token already pins it to exactly
// one project (a token verifies against only its own project's signing keys),
// so we recover the project from the token itself. This rescues every mobile
// client whose session was established before the login-time project lookup
// ran (token restored from the keychain on cold start, no header sent) — which
// otherwise falls back to the default (Tata) project and sees nothing from any
// non-default tenant. resolveProjectForTokenAsync probes ONLY non-default
// projects and is fail-closed, so a default-project (Tata) token matches
// nothing and still falls through to fallbackProjectKey() — Tata routing is
// byte-for-byte unchanged, exactly as the header-only path was.
//
// fallbackProjectKey() remains the final fallback (a missing header AND no
// token-derived project): in PRODUCTION always the Tata 'default' project, so
// server-to-server calls and unauthenticated surfaces keep working as before.
// Only outside production can it default to Kinematic (DEV_DEFAULT_PROJECT).
export async function withProject(req: AuthRequest, _res: Response, next: NextFunction) {
  const header = String(req.headers['x-kinematic-project'] || '').trim().toLowerCase();
  let project = isKnownProject(header) ? header : '';

  // Recover the project from the bearer token when the header is missing/unknown,
  // OR when a KNOWN header was sent but the token does not verify against it. The
  // latter rescues a stale/wrong header — e.g. an older mobile session pinned to
  // 'default' — which would otherwise route a valid non-default (Kinematic) token
  // to the wrong project and 401 EVERY request (observed: tenant users stuck on
  // "Couldn't load your forms" while a freshly-logged-in admin, sending the right
  // header, worked). The token is authoritative: it verifies against exactly one
  // project's signing keys. Impersonation / login-as tokens verify against the
  // header the client sends (minted with that project's secret), so a matching
  // header passes the check below and is never second-guessed.
  const auth = req.headers.authorization;
  const token = (typeof auth === 'string' && auth.startsWith('Bearer '))
    ? auth.slice('Bearer '.length).replace(/['"]+/g, '').trim()
    : '';
  // Demo tokens (the placeholder, or a signed demo session) belong to no project — skip and fall back.
  if (token && token !== 'demo-token-jwt-placeholder' && !looksLikeDemoSession(token)) {
    let headerTokenOk = false;
    if (project) {
      try { headerTokenOk = !!(await verifyProjectToken(project, token))?.payload?.sub; }
      catch { /* header's project can't verify this token — recover below */ }
    }
    if (!headerTokenOk) {
      try {
        const fromToken = await resolveProjectForTokenAsync(token);
        if (fromToken) project = fromToken;
      } catch { /* unresolved — fall through to the default below */ }
    }
  }

  if (!project) project = fallbackProjectKey();
  (req as AuthRequest & { projectKey?: string }).projectKey = project;
  runWithProject(project, () => next());
}

// Routes an unauthenticated integration surface (the hosted form `/f/:id` and
// the inbound webhook `/…/webhook/:provider/:id`) to whichever project owns the
// integration `:id`, instead of the header/default. These callers send no auth
// and no project header, so without this every non-default-project integration
// 404s ("Form not found") or silently drops its leads. Resolution is a DB probe
// (async, TTL-cached); the remainder of the request runs inside that project's
// AsyncLocalStorage context so supabaseAdmin & friends hit the right database.
export async function withIntegrationProject(req: AuthRequest, _res: Response, next: NextFunction) {
  const id = String(req.params.id || '').trim();
  const project = await resolveProjectForIntegrationAsync(id);
  (req as AuthRequest & { projectKey?: string }).projectKey = project;
  runWithProject(project, () => next());
}

// Routes the unauthenticated consumer-capture surface
// (`/api/v1/distribution/capture/:token`) to whichever project owns the outlet
// capture token, instead of the header/default. The consumer's browser sends no
// auth and no project header, so without this a Kinematic-tenant outlet's token
// would fall back to the default (Tata) project and 404. Resolution is a DB probe
// (async, TTL-cached); the remainder runs inside that project's context so
// supabaseAdmin hits the right database. Applied at ROUTE level (not the mount)
// so `:token` is in scope.
export async function withCaptureProject(req: AuthRequest, _res: Response, next: NextFunction) {
  const token = String(req.params.token || '').trim();
  const project = await resolveProjectForCaptureTokenAsync(token);
  (req as AuthRequest & { projectKey?: string }).projectKey = project;
  runWithProject(project, () => next());
}

// Routes the unauthenticated email-tracking surface (open pixel, click
// redirector — `/crm/emails/track/{open,click}/:token`) to whichever project
// holds the message's `crm_email_logs` row. The recipient's mail client sends no
// auth and no project header, so without this every Kinematic-tenant open/click
// was looked up in the default (Tata) database, found nothing, and was silently
// dropped. Applied at ROUTE level so `:token` is in scope.
export async function withEmailTrackingProject(req: AuthRequest, _res: Response, next: NextFunction) {
  const token = String(req.params.token || '').trim();
  const project = await resolveProjectForEmailTrackingTokenAsync(token);
  (req as AuthRequest & { projectKey?: string }).projectKey = project;
  runWithProject(project, () => next());
}

// Same, for the public unsubscribe link, whose token arrives as `?t=`
// (a GET from the footer link, or an RFC 8058 one-click POST from Gmail/Yahoo).
export async function withEmailUnsubscribeProject(req: AuthRequest, _res: Response, next: NextFunction) {
  const token = String((req.query as Record<string, unknown>)?.t ?? '').trim();
  const project = await resolveProjectForEmailTrackingTokenAsync(token);
  (req as AuthRequest & { projectKey?: string }).projectKey = project;
  runWithProject(project, () => next());
}

// Routes the Tally bridge agent's id-scoped calls (`/integrations/tally/jobs/:id[/...]`) to
// whichever project owns that integration. The agent sends no auth and no project header.
export async function withTallyIntegrationProject(req: AuthRequest, _res: Response, next: NextFunction) {
  const project = await resolveProjectForTallyIntegrationAsync(String(req.params.id || '').trim());
  (req as AuthRequest & { projectKey?: string }).projectKey = project;
  runWithProject(project, () => next());
}

// Same for `/integrations/tally/pair`, which has no id: the one-time pairing code in the body
// identifies the project (a malformed code just falls through to the default project, whose
// handler answers 400/404 itself).
export async function withTallyPairProject(req: AuthRequest, _res: Response, next: NextFunction) {
  const code = normalisePairingCode((req.body as { code?: unknown } | undefined)?.code);
  const project = code.length === 6 ? await resolveProjectForTallyPairingAsync(hashPairingCode(code)) : fallbackProjectKey();
  (req as AuthRequest & { projectKey?: string }).projectKey = project;
  runWithProject(project, () => next());
}
