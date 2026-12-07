/**
 * Outlook Calendar two-way sync — mirrors googleCalendar.service.ts's shape
 * and behavior exactly (see that file's header for the design rationale);
 * this header only calls out where Microsoft Graph genuinely differs.
 *
 * Each CRM user can OAuth their Microsoft work/school or personal account
 * once via the dashboard. After connection, every meeting / task activity
 * they own (or are assigned to) with a `due_at` set is mirrored into their
 * primary Outlook calendar. Update / delete on the CRM side keeps the same
 * event in sync (we stamp `crm_activities.outlook_event_id` on first push).
 *
 * Tokens live in `user_microsoft_integrations`. The access_token is short
 * lived (~1h); we refresh it on demand using the refresh_token. If a push
 * fails we swallow the error so CRM writes never get blocked by a calendar
 * hiccup — same as Google, the integration is a side-effect, never on the
 * critical path.
 *
 * Differences from Google worth knowing before touching this file:
 *  - Microsoft has no simple token-revoke endpoint comparable to Google's
 *    /revoke. Disconnect deletes the local row; the grant itself is only
 *    fully revoked if the user removes it from their Microsoft account's
 *    app permissions, or an org admin revokes it.
 *  - The pull side here re-scans a bounded window via /me/events (same
 *    windowed-rescan design as Google), NOT Graph's delta query. That means
 *    an event the rep deletes directly in Outlook simply stops appearing in
 *    future pulls — it does NOT soft-delete the already-imported CRM
 *    activity the way a Google cancellation does, because /me/events has no
 *    tombstone for deleted items (Graph's delta endpoint does, but that's a
 *    separate sync-token-based API deliberately left out of this first cut
 *    to keep phase 1 scoped — see the plan's Staged rollout).
 */
import { supabaseAdmin } from '../../lib/supabase';

const MS_AUTH_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize';
const MS_TOKEN_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/token';
const GRAPH_API_BASE = 'https://graph.microsoft.com/v1.0';

const SCOPES = [
  'offline_access', // ← needed to get a refresh_token
  'https://graph.microsoft.com/Calendars.ReadWrite',
  'https://graph.microsoft.com/User.Read',
].join(' ');

function clientId(): string {
  const v = process.env.MICROSOFT_OAUTH_CLIENT_ID;
  if (!v) throw new Error('MICROSOFT_OAUTH_CLIENT_ID is not configured');
  return v;
}
function clientSecret(): string {
  const v = process.env.MICROSOFT_OAUTH_CLIENT_SECRET;
  if (!v) throw new Error('MICROSOFT_OAUTH_CLIENT_SECRET is not configured');
  return v;
}
function redirectUri(): string {
  const v = process.env.MICROSOFT_OAUTH_REDIRECT_URI;
  if (!v) throw new Error('MICROSOFT_OAUTH_REDIRECT_URI is not configured');
  return v;
}

export function isConfigured(): boolean {
  return !!(process.env.MICROSOFT_OAUTH_CLIENT_ID
    && process.env.MICROSOFT_OAUTH_CLIENT_SECRET
    && process.env.MICROSOFT_OAUTH_REDIRECT_URI);
}

/** Build the Microsoft consent URL. `state` is a signed JWT the route layer
 *  creates carrying the user's id so the callback can map the returned code
 *  back to the right CRM user. */
export function buildAuthUrl(state: string): string {
  const params = new URLSearchParams({
    client_id: clientId(),
    redirect_uri: redirectUri(),
    response_type: 'code',
    response_mode: 'query',
    scope: SCOPES,
    state,
    prompt: 'consent', // forces a refresh_token even on re-connect, like Google
  });
  return `${MS_AUTH_URL}?${params.toString()}`;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  scope: string;
  token_type: string;
  error?: string;
  error_description?: string;
}

async function exchangeCode(code: string): Promise<TokenResponse> {
  const body = new URLSearchParams({
    code,
    client_id: clientId(),
    client_secret: clientSecret(),
    redirect_uri: redirectUri(),
    grant_type: 'authorization_code',
    scope: SCOPES,
  });
  const r = await fetch(MS_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const j = await r.json() as TokenResponse;
  if (!r.ok || j.error) {
    throw new Error(`Microsoft token exchange failed: ${r.status} ${j.error || ''} ${j.error_description || ''}`);
  }
  return j;
}

async function fetchEmail(accessToken: string): Promise<string> {
  const r = await fetch(`${GRAPH_API_BASE}/me?$select=mail,userPrincipalName,id`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!r.ok) throw new Error(`Graph /me failed: ${r.status}`);
  const j = await r.json() as { mail?: string; userPrincipalName?: string };
  return j.mail || j.userPrincipalName || '';
}

/** Finish the OAuth handshake: exchange code → tokens, fetch the user's
 *  Microsoft email for display, upsert into user_microsoft_integrations. */
export async function completeOAuth(
  userId: string,
  orgId: string,
  code: string,
): Promise<{ email: string }> {
  const tokens = await exchangeCode(code);
  // Microsoft may omit refresh_token on re-consent in some tenant configs —
  // same fallback as Google: reuse the existing row's refresh_token.
  const { data: existing } = await supabaseAdmin
    .from('user_microsoft_integrations')
    .select('refresh_token')
    .eq('user_id', userId)
    .maybeSingle();

  const refresh = tokens.refresh_token || existing?.refresh_token;
  if (!refresh) {
    throw new Error('Microsoft did not return a refresh_token — disconnect first, then retry');
  }
  const email = await fetchEmail(tokens.access_token);
  const expiresAt = new Date(Date.now() + (tokens.expires_in - 30) * 1000);

  const row = {
    user_id: userId,
    org_id: orgId,
    microsoft_email: email,
    access_token: tokens.access_token,
    refresh_token: refresh,
    token_expires_at: expiresAt.toISOString(),
    scopes: tokens.scope,
    updated_at: new Date().toISOString(),
  };
  if (existing) {
    await supabaseAdmin.from('user_microsoft_integrations').update(row).eq('user_id', userId);
  } else {
    await supabaseAdmin.from('user_microsoft_integrations').insert(row);
  }
  return { email };
}

interface IntegrationRow {
  user_id: string;
  microsoft_email: string;
  access_token: string;
  refresh_token: string;
  token_expires_at: string;
  calendar_id: string;
}

async function getIntegration(userId: string): Promise<IntegrationRow | null> {
  const { data } = await supabaseAdmin
    .from('user_microsoft_integrations')
    .select('user_id, microsoft_email, access_token, refresh_token, token_expires_at, calendar_id')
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
    scope: SCOPES,
  });
  const r = await fetch(MS_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const j = await r.json() as TokenResponse;
  if (!r.ok || j.error) {
    // A dead/expired/revoked refresh token (invalid_grant) can NEVER be
    // refreshed — the only remedy is re-consent. Drop the stale row so the
    // integration reads as disconnected, same as Google's handling.
    if (j.error === 'invalid_grant') {
      await supabaseAdmin.from('user_microsoft_integrations').delete().eq('user_id', row.user_id);
      throw new Error('Microsoft connection expired or was revoked — please reconnect Outlook.');
    }
    throw new Error(`Microsoft token refresh failed: ${r.status} ${j.error || ''} ${j.error_description || ''}`);
  }
  const expiresAt = new Date(Date.now() + (j.expires_in - 30) * 1000);
  await supabaseAdmin.from('user_microsoft_integrations').update({
    access_token: j.access_token,
    // Microsoft rotates refresh tokens on most refreshes — persist the new
    // one when present, or the next refresh will fail with invalid_grant.
    ...(j.refresh_token ? { refresh_token: j.refresh_token } : {}),
    token_expires_at: expiresAt.toISOString(),
    updated_at: new Date().toISOString(),
  }).eq('user_id', row.user_id);
  return j.access_token;
}

async function getValidAccessToken(row: IntegrationRow): Promise<string> {
  if (new Date(row.token_expires_at).getTime() > Date.now()) return row.access_token;
  return refreshAccessToken(row);
}

/** Read the public connection status for a user — used by the dashboard to
 *  show "Connected as alice@example.com" or "Not connected". */
export async function getStatus(userId: string): Promise<{ connected: boolean; email?: string }> {
  const row = await getIntegration(userId);
  if (!row) return { connected: false };
  return { connected: true, email: row.microsoft_email };
}

/** Disconnect — delete the row so subsequent activity writes stop pushing.
 *  There's no Google-style /revoke call here (see header); this is a local
 *  disconnect only. */
export async function disconnect(userId: string): Promise<void> {
  await supabaseAdmin.from('user_microsoft_integrations').delete().eq('user_id', userId);
}

// ── Activity push ────────────────────────────────────────────────────────

interface ActivityRow {
  id: string;
  type: string;
  subject?: string | null;
  body?: string | null;
  due_at?: string | null;
  completed_at?: string | null;
  duration_min?: number | null;
  owner_id?: string | null;
  assigned_to?: string | null;
  outlook_event_id?: string | null;
}

const PUSHABLE_TYPES = new Set(['meeting', 'task', 'call']);
const KINEMATIC_MARKER_SUFFIX = (id: string) => `[Synced from Kinematic CRM · activity ${id}]`;

function buildEventBody(a: ActivityRow): Record<string, unknown> {
  const start = a.due_at ? new Date(a.due_at) : new Date();
  const durMin = typeof a.duration_min === 'number' && a.duration_min > 0 ? a.duration_min : 30;
  const end = new Date(start.getTime() + durMin * 60_000);
  return {
    subject: a.subject || `Kinematic ${a.type}`,
    body: {
      contentType: 'text',
      content: (a.body ? `${a.body}\n\n` : '') + KINEMATIC_MARKER_SUFFIX(a.id),
    },
    start: { dateTime: start.toISOString(), timeZone: 'UTC' },
    end: { dateTime: end.toISOString(), timeZone: 'UTC' },
  };
}

/** Which user's calendar should this activity land on? Same precedence as
 *  Google: prefer the assignee, fall back to the owner. */
function targetUserId(a: ActivityRow): string | null {
  return a.assigned_to || a.owner_id || null;
}

async function graphFetch(accessToken: string, path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${GRAPH_API_BASE}${path}`, {
    ...init,
    headers: {
      ...(init.headers || {}),
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
  });
}

/** Push (create / update) an activity onto the target user's Outlook
 *  calendar. No-op when the user hasn't connected, when the type isn't
 *  pushable, or when due_at is missing. Returns the Graph event id on
 *  success so the caller can stamp it onto the activity row. */
export async function pushActivity(
  orgId: string,
  activity: ActivityRow,
): Promise<string | null> {
  if (!isConfigured()) return null;
  if (!PUSHABLE_TYPES.has(activity.type)) return null;
  if (!activity.due_at) return null;
  const uid = targetUserId(activity);
  if (!uid) return null;
  const row = await getIntegration(uid);
  if (!row) return null;
  // Belt-and-suspenders tenant check, same as Google.
  const { data: ok } = await supabaseAdmin
    .from('user_microsoft_integrations')
    .select('user_id')
    .eq('user_id', uid)
    .eq('org_id', orgId)
    .maybeSingle();
  if (!ok) return null;

  try {
    const accessToken = await getValidAccessToken(row);
    const body = buildEventBody(activity);

    if (activity.outlook_event_id) {
      const r = await graphFetch(accessToken,
        `/me/events/${encodeURIComponent(activity.outlook_event_id)}`,
        { method: 'PATCH', body: JSON.stringify(body) });
      if (r.ok) return activity.outlook_event_id;
      // 404 → event got deleted on Outlook's side. Fall through and recreate.
      if (r.status !== 404) return activity.outlook_event_id;
    }
    const r = await graphFetch(accessToken, '/me/events', { method: 'POST', body: JSON.stringify(body) });
    if (!r.ok) {
      const text = await r.text();
      console.warn('[outlookCalendar] create failed', r.status, text);
      return null;
    }
    const j = await r.json() as { id?: string };
    return j.id ?? null;
  } catch (e) {
    console.warn('[outlookCalendar] push failed', (e as Error).message);
    return null;
  }
}

/** Remove the calendar event when a CRM activity is deleted. Best-effort. */
export async function deleteActivity(
  orgId: string,
  activity: ActivityRow,
): Promise<void> {
  if (!isConfigured()) return;
  if (!activity.outlook_event_id) return;
  const uid = targetUserId(activity);
  if (!uid) return;
  const row = await getIntegration(uid);
  if (!row) return;
  try {
    const accessToken = await getValidAccessToken(row);
    await graphFetch(accessToken, `/me/events/${encodeURIComponent(activity.outlook_event_id)}`, { method: 'DELETE' });
  } catch (e) {
    console.warn('[outlookCalendar] delete failed', (e as Error).message);
  }
  void orgId;
}

// ── Activity pull (Outlook → CRM) ──────────────────────────────────────────
//
// Windowed re-scan, same design as Google: no sync token, just re-list a
// bounded window and UPSERT by outlook_event_id. See the header for the one
// real gap vs. Google — cancellations made directly in Outlook aren't
// detected by this endpoint (no tombstone on /me/events), so a CRM activity
// imported from Outlook is never auto-cancelled by this pull. Deleting it
// from the CRM side still deletes the Outlook event via deleteActivity above.

const IMPORT_WINDOW_PAST_DAYS = 1;
const IMPORT_WINDOW_FUTURE_DAYS = 60;
const KINEMATIC_MARKER = /\n*\[Synced from Kinematic CRM · activity [^\]]+\]\s*$/;

interface GraphEvent {
  id?: string;
  subject?: string;
  body?: { content?: string };
  start?: { dateTime?: string };
}

function cleanBody(content?: string | null): string | null {
  if (!content) return null;
  const cleaned = content.replace(KINEMATIC_MARKER, '').trim();
  return cleaned || null;
}

export interface PullResult { imported: number; updated: number; cancelled: number }

/**
 * Import a connected rep's recent + upcoming Outlook events into
 * crm_activities. Best-effort and idempotent — safe to call on every
 * activity page load and/or from a scheduler. No-op when Microsoft isn't
 * configured or the user hasn't connected. `cancelled` is always 0 here —
 * see the header's note on what this endpoint can't detect.
 */
export async function pullEvents(orgId: string, userId: string): Promise<PullResult> {
  const result: PullResult = { imported: 0, updated: 0, cancelled: 0 };
  if (!isConfigured()) return result;
  const row = await getIntegration(userId);
  if (!row) return result;
  const { data: ok } = await supabaseAdmin
    .from('user_microsoft_integrations')
    .select('user_id')
    .eq('user_id', userId)
    .eq('org_id', orgId)
    .maybeSingle();
  if (!ok) return result;

  const { data: u } = await supabaseAdmin
    .from('users')
    .select('client_id')
    .eq('id', userId)
    .maybeSingle();
  const clientId = (u as { client_id?: string | null } | null)?.client_id ?? null;

  try {
    const accessToken = await getValidAccessToken(row);
    const startDateTime = new Date(Date.now() - IMPORT_WINDOW_PAST_DAYS * 86_400_000).toISOString();
    const endDateTime = new Date(Date.now() + IMPORT_WINDOW_FUTURE_DAYS * 86_400_000).toISOString();

    let url = `/me/calendarView?startDateTime=${encodeURIComponent(startDateTime)}&endDateTime=${encodeURIComponent(endDateTime)}&$top=250&$select=id,subject,body,start`;
    let guard = 0;
    while (url && ++guard < 20) {
      const r = await graphFetch(accessToken, url);
      if (!r.ok) {
        console.warn('[outlookCalendar] pull list failed', r.status, await r.text());
        break;
      }
      const j = await r.json() as { value?: GraphEvent[]; '@odata.nextLink'?: string };
      for (const ev of j.value ?? []) {
        await upsertFromEvent(orgId, userId, clientId, ev, result);
      }
      const next = j['@odata.nextLink'];
      url = next ? next.replace(GRAPH_API_BASE, '') : '';
    }
  } catch (e) {
    console.warn('[outlookCalendar] pull failed', (e as Error).message);
  }
  return result;
}

async function upsertFromEvent(
  orgId: string,
  userId: string,
  clientId: string | null,
  ev: GraphEvent,
  result: PullResult,
): Promise<void> {
  if (!ev.id || !ev.start?.dateTime) return;
  const { data: existing } = await supabaseAdmin
    .from('crm_activities')
    .select('id, deleted_at')
    .eq('org_id', orgId)
    .eq('outlook_event_id', ev.id)
    .maybeSingle();
  const existingRow = existing as { id: string; deleted_at: string | null } | null;

  const subject = (ev.subject || 'Outlook event').slice(0, 500);
  const body = cleanBody(ev.body?.content);

  if (existingRow) {
    await supabaseAdmin.from('crm_activities').update({
      subject,
      body,
      due_at: ev.start.dateTime,
      updated_at: new Date().toISOString(),
    }).eq('id', existingRow.id);
    result.updated++;
  } else {
    await supabaseAdmin.from('crm_activities').insert({
      org_id: orgId,
      client_id: clientId,
      type: 'meeting',
      subject,
      body,
      due_at: ev.start.dateTime,
      status: 'planned',
      assigned_to: userId,
      owner_id: userId,
      outlook_event_id: ev.id,
    });
    result.imported++;
  }
}
