/**
 * Google Drive attach/browse — "pick a file from Drive and attach it to a
 * lead / contact / deal / account" (App Integrations & Marketplace plan).
 *
 * Rides the same Google OAuth app as Calendar/Gmail (GOOGLE_OAUTH_CLIENT_ID/
 * SECRET + the same registered GOOGLE_OAUTH_REDIRECT_URI, distinguished at
 * the shared /integrations/google/callback by the state JWT's `kind`), but
 * is its own connection with its own scope and token row
 * (user_google_drive_integrations) — same shape as Gmail's relationship to
 * Calendar; see gmail.service.ts's docstring for why each Google product
 * gets its own row rather than reusing another's token.
 *
 * Scope is deliberately `drive.file` ONLY — never `drive` or
 * `drive.readonly`. `drive.file` means this app can only ever see a file
 * the user explicitly picked through Google's own Picker UI (or a file this
 * app created); it can never list or read the rest of their Drive. That
 * keeps this out of Google's broader sensitive-scope review for anything
 * beyond the narrow "per-file access granted by the user" verification
 * track, and means a leaked access token exposes nothing but the handful of
 * files a rep chose to attach.
 *
 * The actual "browse" UI is the frontend's job: the dashboard loads the
 * Google Picker JS API directly in the browser using the access token this
 * service hands it (getPickerToken) plus a Drive/Picker API key — Kinematic's
 * backend never lists Drive contents itself. Once the rep picks a file, the
 * frontend posts its id/name/link back to our own /crm/drive-attachments —
 * that's the only Drive data this backend ever stores.
 */
import { supabaseAdmin } from '../../lib/supabase';

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_AUTH_URL  = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';

const SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/userinfo.email',
].join(' ');

function clientId(): string {
  const v = process.env.GOOGLE_OAUTH_CLIENT_ID;
  if (!v) throw new Error('GOOGLE_OAUTH_CLIENT_ID is not configured');
  return v;
}
function clientSecret(): string {
  const v = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  if (!v) throw new Error('GOOGLE_OAUTH_CLIENT_SECRET is not configured');
  return v;
}
function redirectUri(): string {
  // Reuses Calendar/Gmail's redirect URI on purpose — see module docstring.
  const v = process.env.GOOGLE_OAUTH_REDIRECT_URI;
  if (!v) throw new Error('GOOGLE_OAUTH_REDIRECT_URI is not configured');
  return v;
}

/** The Picker also needs a browser API key (separate from the OAuth client
 *  secret — a referrer-restricted key, safe to ship to the frontend). Kept
 *  here so the dashboard can ask the backend whether Drive is fully usable
 *  (OAuth app AND Picker key) rather than hardcoding the key client-side. */
function pickerApiKey(): string | undefined {
  return process.env.GOOGLE_PICKER_API_KEY;
}

export function isConfigured(): boolean {
  return !!(process.env.GOOGLE_OAUTH_CLIENT_ID
    && process.env.GOOGLE_OAUTH_CLIENT_SECRET
    && process.env.GOOGLE_OAUTH_REDIRECT_URI);
}

/** Whether the Picker itself can run (needs the browser API key on top of
 *  the OAuth app). Connect can still happen without it; browsing can't. */
export function pickerConfigured(): boolean {
  return isConfigured() && !!pickerApiKey();
}

/** Build the Google consent URL for the Drive scope. `state` is a signed
 *  JWT (kind: 'drive_oauth') the route layer creates. */
export function buildAuthUrl(state: string): string {
  const params = new URLSearchParams({
    client_id: clientId(),
    redirect_uri: redirectUri(),
    response_type: 'code',
    scope: SCOPES,
    access_type: 'offline',        // ← needed to get a refresh_token
    prompt: 'consent',              // ← forces refresh_token even on re-connect
    state,
    include_granted_scopes: 'true',
  });
  return `${GOOGLE_AUTH_URL}?${params.toString()}`;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  scope: string;
  token_type: string;
}

async function exchangeCode(code: string): Promise<TokenResponse> {
  const body = new URLSearchParams({
    code,
    client_id: clientId(),
    client_secret: clientSecret(),
    redirect_uri: redirectUri(),
    grant_type: 'authorization_code',
  });
  const r = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!r.ok) {
    const text = await r.text();
    throw new Error(`Google token exchange failed: ${r.status} ${text}`);
  }
  return r.json() as Promise<TokenResponse>;
}

async function fetchEmail(accessToken: string): Promise<string> {
  const r = await fetch(GOOGLE_USERINFO_URL, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!r.ok) throw new Error(`Google userinfo failed: ${r.status}`);
  const j = await r.json() as { email?: string };
  return j.email || '';
}

/** Finish the OAuth handshake: exchange code → tokens, fetch the user's
 *  Google email for display, upsert into user_google_drive_integrations. */
export async function completeOAuth(
  userId: string,
  orgId: string,
  code: string,
): Promise<{ email: string }> {
  const tokens = await exchangeCode(code);
  const { data: existing } = await supabaseAdmin
    .from('user_google_drive_integrations')
    .select('refresh_token')
    .eq('user_id', userId)
    .maybeSingle();

  const refresh = tokens.refresh_token || existing?.refresh_token;
  if (!refresh) {
    throw new Error('Google did not return a refresh_token — disconnect first, then retry');
  }
  const email = await fetchEmail(tokens.access_token);
  const expiresAt = new Date(Date.now() + (tokens.expires_in - 30) * 1000);

  const row = {
    user_id: userId,
    org_id: orgId,
    google_email: email,
    access_token: tokens.access_token,
    refresh_token: refresh,
    token_expires_at: expiresAt.toISOString(),
    scopes: tokens.scope,
    updated_at: new Date().toISOString(),
  };
  if (existing) {
    await supabaseAdmin.from('user_google_drive_integrations').update(row).eq('user_id', userId);
  } else {
    await supabaseAdmin.from('user_google_drive_integrations').insert(row);
  }
  return { email };
}

interface IntegrationRow {
  user_id: string;
  google_email: string;
  access_token: string;
  refresh_token: string;
  token_expires_at: string;
}

async function getIntegration(userId: string): Promise<IntegrationRow | null> {
  const { data } = await supabaseAdmin
    .from('user_google_drive_integrations')
    .select('user_id, google_email, access_token, refresh_token, token_expires_at')
    .eq('user_id', userId)
    .maybeSingle();
  return data as IntegrationRow | null;
}

async function refreshAccessToken(row: IntegrationRow): Promise<string> {
  const body = new URLSearchParams({
    client_id: clientId(),
    client_secret: clientSecret(),
    refresh_token: row.refresh_token,
    grant_type: 'refresh_token',
  });
  const r = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!r.ok) {
    const text = await r.text();
    if (r.status === 400 && /invalid_grant/i.test(text)) {
      await supabaseAdmin.from('user_google_drive_integrations').delete().eq('user_id', row.user_id);
      throw new Error('Google Drive connection expired or was revoked — please reconnect.');
    }
    throw new Error(`Google token refresh failed: ${r.status} ${text}`);
  }
  const j = await r.json() as TokenResponse;
  const expiresAt = new Date(Date.now() + (j.expires_in - 30) * 1000);
  await supabaseAdmin.from('user_google_drive_integrations').update({
    access_token: j.access_token,
    token_expires_at: expiresAt.toISOString(),
    updated_at: new Date().toISOString(),
  }).eq('user_id', row.user_id);
  return j.access_token;
}

async function getValidAccessToken(row: IntegrationRow): Promise<string> {
  if (new Date(row.token_expires_at).getTime() > Date.now()) return row.access_token;
  return refreshAccessToken(row);
}

/** Read the public connection status for a user — "Connected as
 *  alice@example.com" vs "Not connected", plus whether the Picker itself
 *  can run (needs GOOGLE_PICKER_API_KEY on top of the OAuth app). */
export async function getStatus(userId: string): Promise<{ connected: boolean; email?: string; pickerReady: boolean }> {
  const row = await getIntegration(userId);
  return {
    connected: !!row,
    email: row?.google_email,
    pickerReady: pickerConfigured(),
  };
}

/** A fresh access token (refreshed if needed) scoped to drive.file, for the
 *  dashboard to hand the Google Picker JS API. Null if not connected. */
export async function getPickerToken(userId: string): Promise<{ access_token: string; api_key: string } | null> {
  const row = await getIntegration(userId);
  if (!row) return null;
  const apiKey = pickerApiKey();
  if (!apiKey) return null;
  const access_token = await getValidAccessToken(row);
  return { access_token, api_key: apiKey };
}

/** Disconnect — revoke the refresh token with Google (best-effort) and
 *  drop the row. */
export async function disconnect(userId: string): Promise<void> {
  const row = await getIntegration(userId);
  if (!row) return;
  try {
    await fetch(`${GOOGLE_REVOKE_URL}?token=${encodeURIComponent(row.refresh_token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });
  } catch { /* swallow — local delete still happens */ }
  await supabaseAdmin.from('user_google_drive_integrations').delete().eq('user_id', userId);
}
