/**
 * Scoped API keys for the "Zapier / Make" marketplace card's inbound half —
 * a client pastes the key into "Webhooks by Zapier" (or Make's HTTP module)
 * as a Bearer token so their own Zap/Scenario can call back into Kinematic
 * (e.g. look up a lead). See webhooks.service.ts for the outbound trigger
 * half. Same opaque-token / hash-only-at-rest pattern as the MCP OAuth
 * store (lib/oauth/store.ts) — the raw key is NEVER persisted, only its
 * SHA-256 hash, and it is returned to the caller exactly once, at creation.
 */
import crypto from 'crypto';
import { supabaseAdmin } from '../../../lib/supabase';
import { adminClientFor, resolveProjectForApiKeyHashAsync } from '../../../lib/projects';

const KEY_PREFIX = 'kin_live_';

function sha256(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export interface ApiKeyRow {
  id: string;
  org_id: string;
  client_id: string | null;
  label: string;
  key_prefix: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export async function listKeys(orgId: string, clientId: string | null): Promise<ApiKeyRow[]> {
  let q = supabaseAdmin.from('crm_api_keys')
    .select('id, org_id, client_id, label, key_prefix, created_at, last_used_at, revoked_at')
    .eq('org_id', orgId).is('revoked_at', null).order('created_at', { ascending: false });
  if (clientId) q = q.or(`client_id.is.null,client_id.eq.${clientId}`);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return (data ?? []) as ApiKeyRow[];
}

/** Create a key — returns the RAW key once. It is never retrievable again. */
export async function createKey(orgId: string, clientId: string | null, label: string, userId?: string): Promise<{ id: string; key: string }> {
  const raw = `${KEY_PREFIX}${crypto.randomBytes(24).toString('base64url')}`;
  const { data, error } = await supabaseAdmin.from('crm_api_keys').insert({
    org_id: orgId,
    client_id: clientId,
    label,
    key_prefix: raw.slice(0, 16),
    key_hash: sha256(raw),
    created_by: userId ?? null,
  }).select('id').single();
  if (error) throw new Error(error.message);
  return { id: (data as { id: string }).id, key: raw };
}

export async function revokeKey(orgId: string, id: string): Promise<void> {
  await supabaseAdmin.from('crm_api_keys').update({ revoked_at: new Date().toISOString() })
    .eq('org_id', orgId).eq('id', id);
}

export interface ResolvedKey { project: string; org_id: string; client_id: string | null; key_id: string }

/**
 * Resolve a presented `kin_live_...` key to its tenant project + org/client
 * scope, or null. Callers (publicApi.routes.ts) carry no
 * X-Kinematic-Project header — this IS the lookup that determines which
 * tenant database the rest of the request runs against, so unlike every
 * other read in this file it can't rely on supabaseAdmin's ambient project
 * context: it has to find that context first, via
 * resolveProjectForApiKeyHashAsync (probes each known project for the hash).
 */
export async function resolveKey(raw: string): Promise<ResolvedKey | null> {
  if (!raw.startsWith(KEY_PREFIX)) return null;
  const hash = sha256(raw);
  const project = await resolveProjectForApiKeyHashAsync(hash);
  if (!project) return null;
  const { data, error } = await adminClientFor(project).from('crm_api_keys')
    .select('id, org_id, client_id, revoked_at')
    .eq('key_hash', hash)
    .maybeSingle();
  if (error || !data) return null;
  const row = data as { id: string; org_id: string; client_id: string | null; revoked_at: string | null };
  if (row.revoked_at) return null;
  void adminClientFor(project).from('crm_api_keys').update({ last_used_at: new Date().toISOString() }).eq('id', row.id);
  return { project, org_id: row.org_id, client_id: row.client_id, key_id: row.id };
}
