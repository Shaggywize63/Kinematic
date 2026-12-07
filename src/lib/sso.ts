import { getProjectConfig, isKnownProject } from './projects';

// ── SSO (Phase 4 of the integrations plan) ──────────────────────────────
// Self-hosted GoTrue already accepts external OAuth provider config out of
// the box; nothing in GoTrue itself needs new code, only its own env (the
// provider's client id/secret) — an infra step, done per project by ops.
// This module is the single place that decides WHICH project/provider
// combinations the backend will actually hand a browser off to.
export const SSO_PROVIDERS = ['google', 'microsoft'] as const;
export type SsoProvider = typeof SSO_PROVIDERS[number];

export function isSsoProvider(value: string): value is SsoProvider {
  return (SSO_PROVIDERS as readonly string[]).includes(value);
}

// Per-tenant, not global — CLAUDE.md's default-tenant rule means Tata needs
// an explicit yes before its own GoTrue OAuth app registrations are
// provisioned, so this allow-list defaults to Kinematic ONLY. Set
// SSO_ENABLED_PROJECTS to widen it once that's been decided.
const ENABLED_PROJECTS = new Set(
  (process.env.SSO_ENABLED_PROJECTS || 'kinematic')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
);

export function isSsoProjectAllowed(project: string): boolean {
  return isKnownProject(project) && ENABLED_PROJECTS.has(project.toLowerCase());
}

// Per-provider on/off so ops can enable Google before Microsoft's Entra app
// is registered (or vice versa) with no code change. Both default OFF — SSO
// is an opt-in second login path, never a surprise new one.
const PROVIDER_ENV_FLAG: Record<SsoProvider, string> = {
  google: 'SSO_GOOGLE_ENABLED',
  microsoft: 'SSO_MICROSOFT_ENABLED',
};

export function isSsoProviderEnabled(project: string, provider: SsoProvider): boolean {
  if (!isSsoProjectAllowed(project)) return false;
  return (process.env[PROVIDER_ENV_FLAG[provider]] || '').trim().toLowerCase() === 'true';
}

/**
 * The URL that hands the browser to this project's own GoTrue /authorize for
 * `provider`. GoTrue runs the Google/Microsoft consent dance itself and
 * redirects the browser to `redirect_to` with the session in the URL
 * FRAGMENT (its implicit flow) — a fragment is never sent to a server, so
 * `redirect_to` must be a DASHBOARD page (which reads it client-side and
 * posts the token to POST /auth/sso/:provider/complete), never a backend
 * route.
 */
export function buildSsoAuthorizeUrl(project: string, provider: SsoProvider, dashboardUrl: string): string {
  const cfg = getProjectConfig(project);
  const base = cfg.url.replace(/\/$/, '');
  const redirectTo = `${dashboardUrl.replace(/\/$/, '')}/login/sso-callback?project=${encodeURIComponent(project)}&provider=${encodeURIComponent(provider)}`;
  return `${base}/auth/v1/authorize?provider=${encodeURIComponent(provider)}&redirect_to=${encodeURIComponent(redirectTo)}`;
}
