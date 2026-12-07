/**
 * Gmail → CRM one-way sync (logging only).
 *
 * Reads a connected rep's Gmail threads and logs each one as a
 * `crm_activities` row (`type: 'email'`) when a participant's address
 * matches a lead/contact in the rep's own org. This rides the same
 * Google OAuth app as Calendar (GOOGLE_OAUTH_CLIENT_ID/SECRET, and the
 * same already-registered GOOGLE_OAUTH_REDIRECT_URI — distinguished at
 * the shared /integrations/google/callback by the state JWT's `kind`),
 * but is otherwise a separate connection: Gmail needs its own scopes
 * (gmail.readonly, gmail.metadata) that a rep's existing Calendar grant
 * doesn't carry, so it gets its own token row (user_gmail_integrations)
 * and its own connect/disconnect, independent of Calendar.
 *
 * One-way by design (Gmail → CRM only, per the integrations plan's
 * explicit write-direction decision) — logging an email thread must
 * never originate a real send from a CRM-side edit. There is no
 * pushActivity/deleteActivity here, unlike googleCalendar.service.ts /
 * outlookCalendar.service.ts.
 *
 * Only metadata is read and stored (subject, participant addresses,
 * thread id, timestamp, the list-view snippet) — never a full message
 * body. `gmail.metadata` doesn't expose bodies at all, and `gmail.readonly`
 * is used only to read the same snippet Gmail's own list view shows.
 * Smaller stored surface, smaller breach blast radius, and it keeps the
 * requested scopes honest.
 */
import { supabaseAdmin } from '../../lib/supabase';

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_AUTH_URL  = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';
const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1';

const SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.metadata',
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
  // Reuses Calendar's redirect URI on purpose — see module docstring.
  const v = process.env.GOOGLE_OAUTH_REDIRECT_URI;
  if (!v) throw new Error('GOOGLE_OAUTH_REDIRECT_URI is not configured');
  return v;
}

export function isConfigured(): boolean {
  return !!(process.env.GOOGLE_OAUTH_CLIENT_ID
    && process.env.GOOGLE_OAUTH_CLIENT_SECRET
    && process.env.GOOGLE_OAUTH_REDIRECT_URI);
}

/** Build the Google consent URL for the Gmail scopes. `state` is a signed
 *  JWT (kind: 'gmail_oauth') the route layer creates. */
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
  id_token?: string;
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
  const r = await fetch(GOOGLE_USERINFO_URL, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!r.ok) throw new Error(`Google userinfo failed: ${r.status}`);
  const j = await r.json() as { email?: string };
  return j.email || '';
}

/** Finish the OAuth handshake: exchange code → tokens, fetch the user's
 *  Gmail address for display, upsert into user_gmail_integrations. */
export async function completeOAuth(
  userId: string,
  orgId: string,
  code: string,
): Promise<{ email: string }> {
  const tokens = await exchangeCode(code);
  const { data: existing } = await supabaseAdmin
    .from('user_gmail_integrations')
    .select('refresh_token')
    .eq('user_id', userId)
    .maybeSingle();

  // Google may omit refresh_token on re-consent — prompt=consent above is
  // meant to prevent that, but if it still happens, reuse the existing
  // row's refresh_token rather than fail the reconnect.
  const refresh = tokens.refresh_token || existing?.refresh_token;
  if (!refresh) {
    throw new Error('Google did not return a refresh_token — disconnect first, then retry');
  }
  const email = await fetchEmail(tokens.access_token);
  const expiresAt = new Date(Date.now() + (tokens.expires_in - 30) * 1000);

  const row = {
    user_id: userId,
    org_id: orgId,
    gmail_email: email,
    access_token: tokens.access_token,
    refresh_token: refresh,
    token_expires_at: expiresAt.toISOString(),
    scopes: tokens.scope,
    updated_at: new Date().toISOString(),
  };
  if (existing) {
    await supabaseAdmin.from('user_gmail_integrations').update(row).eq('user_id', userId);
  } else {
    await supabaseAdmin.from('user_gmail_integrations').insert(row);
  }
  return { email };
}

interface IntegrationRow {
  user_id: string;
  gmail_email: string;
  access_token: string;
  refresh_token: string;
  token_expires_at: string;
}

async function getIntegration(userId: string): Promise<IntegrationRow | null> {
  const { data } = await supabaseAdmin
    .from('user_gmail_integrations')
    .select('user_id, gmail_email, access_token, refresh_token, token_expires_at')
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
      await supabaseAdmin.from('user_gmail_integrations').delete().eq('user_id', row.user_id);
      throw new Error('Gmail connection expired or was revoked — please reconnect Gmail.');
    }
    throw new Error(`Google token refresh failed: ${r.status} ${text}`);
  }
  const j = await r.json() as TokenResponse;
  const expiresAt = new Date(Date.now() + (j.expires_in - 30) * 1000);
  await supabaseAdmin.from('user_gmail_integrations').update({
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

/** Read the public connection status for a user — used by the dashboard
 *  to show "Connected as alice@example.com" or "Not connected". */
export async function getStatus(userId: string): Promise<{ connected: boolean; email?: string }> {
  const row = await getIntegration(userId);
  if (!row) return { connected: false };
  return { connected: true, email: row.gmail_email };
}

/** Disconnect — revoke the refresh token with Google (best-effort) and
 *  drop the row so subsequent syncs stop reading this rep's mail. */
export async function disconnect(userId: string): Promise<void> {
  const row = await getIntegration(userId);
  if (!row) return;
  try {
    await fetch(`${GOOGLE_REVOKE_URL}?token=${encodeURIComponent(row.refresh_token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });
  } catch { /* swallow — local delete still happens */ }
  await supabaseAdmin.from('user_gmail_integrations').delete().eq('user_id', userId);
}

// ── Thread pull (Gmail → CRM) ────────────────────────────────────────────
//
// Smallest useful scope first, per the integrations plan: a windowed
// re-scan (same shape as googleCalendar.service.ts's pullEvents, not the
// History API's watch+Pub/Sub push, which needs its own GCP topic and is
// deferred) over the rep's recent threads, matched to a lead/contact by
// participant address and deduped by threadId. A thread logs as ONE
// activity carrying its latest message — not one row per reply.

const IMPORT_WINDOW_DAYS = 14;
const MAX_THREADS_PER_RUN = 100;

export interface PullResult { imported: number; updated: number }

interface GmailHeader { name?: string; value?: string }
interface GmailMessage {
  id?: string;
  internalDate?: string;
  snippet?: string;
  payload?: { headers?: GmailHeader[] };
}
interface GmailThread {
  id?: string;
  messages?: GmailMessage[];
}

function headerValue(headers: GmailHeader[] | undefined, name: string): string {
  return headers?.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value || '';
}

// "Jane Doe <jane@acme.com>, other@x.com" → ['jane@acme.com', 'other@x.com']
function extractEmails(headerVal: string): string[] {
  const matches = headerVal.match(/[^\s<>,"]+@[^\s<>,"]+/g) || [];
  return [...new Set(matches.map((e) => e.toLowerCase()))];
}

async function gmailFetch(accessToken: string, path: string): Promise<Response> {
  return fetch(`${GMAIL_API_BASE}${path}`, { headers: { Authorization: `Bearer ${accessToken}` } });
}

/**
 * Pull the connected rep's recent Gmail threads into crm_activities. No-op
 * when Gmail isn't configured or the rep hasn't connected. Best-effort —
 * one thread failing to parse never aborts the run.
 */
export async function pullThreads(orgId: string, userId: string): Promise<PullResult> {
  const result: PullResult = { imported: 0, updated: 0 };
  if (!isConfigured()) return result;
  const row = await getIntegration(userId);
  if (!row) return result;
  // Tenant guard — never read/import against an org this integration
  // doesn't belong to.
  const { data: ok } = await supabaseAdmin
    .from('user_gmail_integrations')
    .select('user_id')
    .eq('user_id', userId)
    .eq('org_id', orgId)
    .maybeSingle();
  if (!ok) return result;

  // Fallback client scope for a matched thread whose lead/contact has no
  // client_id of its own (mirrors googleCalendar.service.ts's own fallback).
  const { data: u } = await supabaseAdmin
    .from('users')
    .select('client_id')
    .eq('id', userId)
    .maybeSingle();
  const fallbackClientId = (u as { client_id?: string | null } | null)?.client_id ?? null;

  try {
    const accessToken = await getValidAccessToken(row);
    const q = encodeURIComponent(`newer_than:${IMPORT_WINDOW_DAYS}d`);
    let pageToken: string | undefined;
    let seen = 0;
    do {
      const url = `/users/me/threads?q=${q}&maxResults=50${pageToken ? `&pageToken=${pageToken}` : ''}`;
      const r = await gmailFetch(accessToken, url);
      if (!r.ok) {
        console.warn('[gmail] thread list failed', r.status, await r.text());
        break;
      }
      const j = await r.json() as { threads?: { id: string }[]; nextPageToken?: string };
      for (const t of j.threads ?? []) {
        if (seen >= MAX_THREADS_PER_RUN) break;
        seen++;
        try {
          await pullOneThread(orgId, userId, fallbackClientId, accessToken, t.id, result);
        } catch (e) {
          console.warn('[gmail] thread sync failed', t.id, (e as Error).message);
        }
      }
      pageToken = seen < MAX_THREADS_PER_RUN ? j.nextPageToken : undefined;
    } while (pageToken);
  } catch (e) {
    console.warn('[gmail] pull failed', (e as Error).message);
  }
  return result;
}

interface MatchResult { leadId?: string; contactId?: string; clientId?: string | null }

/** Match a participant address to a lead/contact — scoped to orgId only.
 *  An address match alone isn't tenant-safe when several clients share one
 *  inbox provider, so every lookup is org-scoped before anything is written. */
async function findMatch(orgId: string, emails: string[]): Promise<MatchResult | null> {
  if (emails.length === 0) return null;
  const { data: lead } = await supabaseAdmin
    .from('crm_leads')
    .select('id, client_id')
    .eq('org_id', orgId)
    .in('email', emails)
    .is('deleted_at', null)
    .limit(1)
    .maybeSingle();
  if (lead) {
    const l = lead as { id: string; client_id?: string | null };
    return { leadId: l.id, clientId: l.client_id ?? null };
  }

  const { data: contact } = await supabaseAdmin
    .from('crm_contacts')
    .select('id, client_id')
    .eq('org_id', orgId)
    .in('email', emails)
    .limit(1)
    .maybeSingle();
  if (contact) {
    const c = contact as { id: string; client_id?: string | null };
    return { contactId: c.id, clientId: c.client_id ?? null };
  }

  return null;
}

async function pullOneThread(
  orgId: string,
  userId: string,
  fallbackClientId: string | null,
  accessToken: string,
  threadId: string,
  result: PullResult,
): Promise<void> {
  const r = await gmailFetch(
    accessToken,
    `/users/me/threads/${threadId}?format=metadata`
    + '&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc',
  );
  if (!r.ok) return;
  const thread = await r.json() as GmailThread;
  const messages = thread.messages ?? [];
  const last = messages[messages.length - 1];
  if (!last) return;

  const headers = last.payload?.headers;
  const participants = [
    ...extractEmails(headerValue(headers, 'From')),
    ...extractEmails(headerValue(headers, 'To')),
    ...extractEmails(headerValue(headers, 'Cc')),
  ];
  if (participants.length === 0) return;

  // Not every thread in the window is CRM-relevant — only log the ones
  // that actually touch a known lead/contact.
  const match = await findMatch(orgId, participants);
  if (!match) return;

  const subject = (headerValue(headers, 'Subject') || '(no subject)').slice(0, 500);
  const occurredAt = last.internalDate
    ? new Date(Number(last.internalDate)).toISOString()
    : new Date().toISOString();
  const snippet = (last.snippet || '').slice(0, 500) || null;

  const { data: existing } = await supabaseAdmin
    .from('crm_activities')
    .select('id')
    .eq('org_id', orgId)
    .eq('gmail_thread_id', threadId)
    .maybeSingle();

  if (existing) {
    await supabaseAdmin.from('crm_activities').update({
      subject,
      body: snippet,
      completed_at: occurredAt,
      updated_at: new Date().toISOString(),
    }).eq('id', (existing as { id: string }).id);
    result.updated++;
  } else {
    await supabaseAdmin.from('crm_activities').insert({
      org_id: orgId,
      client_id: match.clientId ?? fallbackClientId,
      type: 'email',
      subject,
      body: snippet,
      completed_at: occurredAt,
      status: 'completed',
      assigned_to: userId,
      owner_id: userId,
      lead_id: match.leadId ?? null,
      contact_id: match.contactId ?? null,
      gmail_thread_id: threadId,
    });
    result.imported++;
  }
}
