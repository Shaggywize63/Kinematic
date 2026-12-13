/**
 * Secret that signs the `state` JWT on the Google / Outlook / Meta OAuth round-trips.
 *
 * Outside production a fixed dev value is fine. In production a missing secret would make
 * `state` forgeable, so refuse instead of silently falling back to a known string.
 */
const DEV_FALLBACK = 'dev-only-secret-replace-me';

export function oauthStateSecret(): string {
  const s = process.env.GOOGLE_OAUTH_STATE_SECRET || process.env.DATA_API_JWT_SECRET;
  if (s) return s;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('OAuth state secret is not configured (set GOOGLE_OAUTH_STATE_SECRET or DATA_API_JWT_SECRET)');
  }
  return DEV_FALLBACK;
}
