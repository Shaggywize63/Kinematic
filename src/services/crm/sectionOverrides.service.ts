/**
 * Per-client SECTION overrides — which cards a page shows, and what they are called.
 *
 * `field_overrides` already decides which built-in FIELDS a form shows. This is the same idea one level up: a
 * whole card on a detail page — Next best action, Product of interest, Score, Related deals — switched off or
 * relabelled for one client, from Client Management. Stored beside the fields, in
 * `crm_settings.config.section_overrides`, keyed `<surface>.<section>` -> { hidden?, label?, order? }.
 *
 * WHY IT IS NOT WRITTEN THROUGH THE ORDINARY SETTINGS ENDPOINT. `crm_settings` has a natural key of
 * (org_id, client_id), and `PUT /crm/settings` writes the row for `req.user.org_id` + X-Client-Id. In Client
 * Management the operator is NOT "acting as" the client, so their org_id is the OPERATOR's — the write would
 * land on (operator_org, client) while the client's own app reads (client_org, client). A different row. The
 * config would be saved, the UI would show it saved, and not one device would ever see it.
 *
 * So the operator path resolves the CLIENT's own organisation on the server and writes the row the client's
 * app will actually read. That resolution does NOT trust `clients.login_org_id`: it is written by
 * orgPerClient() and is null for most existing clients (26 of 28 on the live Kinematic tenant, Dec 2026). It
 * falls back to where that client's users actually live, which is the same membership question the HRMS org
 * guard asks and for the same reason — membership is the fact, the column is only a record of it.
 */
import { supabaseAdmin } from '../../lib/supabase';
import { AppError } from '../../utils';

export interface SectionOverride {
  hidden?: boolean;
  label?: string;
  order?: number;
}
export type SectionOverrides = Record<string, SectionOverride>;

/**
 * Every section key the server will store, with whether it may be hidden at all.
 *
 * An allowlist, not decoration: it stops a typo in the admin UI from writing a key no render site reads, which
 * would look like a saved setting that does nothing. Keep in step with the dashboard's SECTION_REGISTRY
 * (src/lib/crmSections.ts) and the two mobile resolvers — the key IS the contract between them.
 *
 * `locked` marks a section the page cannot do without: the lead's own header. It may be relabelled, never
 * hidden, because hiding it would leave a detail page with no indication of whose record it is.
 */
export const LEAD_DETAIL_SECTIONS: Array<{ key: string; locked?: boolean }> = [
  { key: 'lead_detail.header', locked: true },
  { key: 'lead_detail.lifecycle' },
  { key: 'lead_detail.actions' },
  { key: 'lead_detail.converted_to' },
  { key: 'lead_detail.next_best_action' },
  { key: 'lead_detail.alternate_numbers' },
  { key: 'lead_detail.b2c_profile' },
  { key: 'lead_detail.contacts' },
  { key: 'lead_detail.people' },
  { key: 'lead_detail.address' },
  { key: 'lead_detail.location' },
  { key: 'lead_detail.products' },
  { key: 'lead_detail.sample_invoices' },
  { key: 'lead_detail.recent_updates' },
  { key: 'lead_detail.suggest' },
  { key: 'lead_detail.record' },
  { key: 'lead_detail.score' },
  { key: 'lead_detail.related_deals' },
  { key: 'lead_detail.spark_deals' },
  { key: 'lead_detail.deals_rollup' },
  { key: 'lead_detail.activities' },
  { key: 'lead_detail.conversations' },
  { key: 'lead_detail.share' },
];

const SECTIONS = new Map(LEAD_DETAIL_SECTIONS.map((s) => [s.key, s]));

export const isKnownSection = (key: string): boolean => SECTIONS.has(key);
export const isLockedSection = (key: string): boolean => SECTIONS.get(key)?.locked === true;

// ── the client's own organisation ────────────────────────────────────────────

/**
 * The organisation whose `crm_settings` row this client's app reads.
 *
 * `login_org_id` when it is set, else the organisation holding that client's users. Both can be absent (a
 * client with no users yet), and the users can disagree with each other (a client whose people were split
 * across two orgs) — neither is guessed at: the caller is told which, because writing config to the wrong row
 * is exactly the silent failure this function exists to prevent.
 */
export async function resolveClientOrg(clientId: string): Promise<string> {
  const { data: client, error: ce } = await supabaseAdmin
    .from('clients').select('id, login_org_id').eq('id', clientId).maybeSingle();
  if (ce) throw new AppError(500, ce.message, 'CLIENT_LOOKUP_FAILED');
  if (!client) throw new AppError(404, 'No such client', 'CLIENT_NOT_FOUND');

  const stated = (client as { login_org_id?: string | null }).login_org_id;
  if (typeof stated === 'string' && stated) return stated;

  const { data: members, error: ue } = await supabaseAdmin
    .from('users').select('org_id').eq('client_id', clientId).limit(500);
  if (ue) throw new AppError(500, ue.message, 'CLIENT_ORG_LOOKUP_FAILED');

  const orgs = [...new Set(((members || []) as { org_id: string }[]).map((r) => String(r.org_id)).filter(Boolean))];
  if (orgs.length === 1) return orgs[0]!;
  if (orgs.length === 0) {
    throw new AppError(
      409,
      'This client has no organisation yet: it has no users and no login organisation, so there is no settings row for its apps to read. Add a user to the client first.',
      'CLIENT_ORG_UNKNOWN',
    );
  }
  throw new AppError(
    409,
    `This client's users are spread across ${orgs.length} organisations, so there is no single settings row to write. Set the client's login organisation first.`,
    'CLIENT_ORG_AMBIGUOUS',
  );
}

/**
 * May this caller configure this client? Their organisation must OWN the client account. The master admin
 * passes through `isMaster`. A role alone is not enough: every tenant has admins, and `admin` in one client's
 * organisation must not reach another client's configuration.
 */
export async function assertMayConfigureClient(
  callerOrgId: string,
  clientId: string,
  isMaster: boolean,
): Promise<void> {
  if (isMaster) return;
  const { data, error } = await supabaseAdmin
    .from('clients').select('id').eq('id', clientId).eq('owner_org_id', callerOrgId).limit(1);
  if (error) throw new AppError(500, error.message, 'CLIENT_OWNERSHIP_LOOKUP_FAILED');
  if (!((data || []) as unknown[]).length) {
    throw new AppError(403, 'That client is not managed by your organisation', 'FORBIDDEN');
  }
}

// ── read / write ─────────────────────────────────────────────────────────────

/** The settings row for (org, client), or null. Mirrors the settings controller's resolution. */
async function settingsRow(orgId: string, clientId: string) {
  const { data } = await supabaseAdmin
    .from('crm_settings').select('id, config')
    .eq('org_id', orgId).eq('client_id', clientId)
    .order('created_at', { ascending: true }).limit(1).maybeSingle();
  return (data as { id?: string; config?: Record<string, unknown> } | null) ?? null;
}

export async function getSectionOverrides(clientId: string): Promise<{ org_id: string; section_overrides: SectionOverrides }> {
  const orgId = await resolveClientOrg(clientId);
  const row = await settingsRow(orgId, clientId);
  const raw = (row?.config as { section_overrides?: unknown } | undefined)?.section_overrides;
  const section_overrides = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as SectionOverrides) : {};
  return { org_id: orgId, section_overrides };
}

/**
 * One override, validated. Unknown keys and a hide on a locked section are refused rather than dropped.
 *
 * Returns what to SET and what to CLEAR, which are genuinely different things under a per-key merge: a
 * property the patch never mentioned must keep its stored value, while one the admin emptied must lose it.
 * Collapsing the two (just omitting a blanked label from the result) means blanking the field to get the
 * built-in name back silently keeps the old name.
 */
function clean(key: string, value: unknown): { set: SectionOverride; clear: Array<keyof SectionOverride> } {
  if (!isKnownSection(key)) {
    throw new AppError(400, `Unknown section: ${key}`, 'UNKNOWN_SECTION');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError(400, `Override for ${key} must be an object`, 'BAD_OVERRIDE');
  }
  const v = value as Record<string, unknown>;
  const set: SectionOverride = {};
  const clear: Array<keyof SectionOverride> = [];

  if (v.hidden !== undefined) {
    if (v.hidden === null) { clear.push('hidden'); } else {
      if (typeof v.hidden !== 'boolean') throw new AppError(400, `${key}: hidden must be true or false`, 'BAD_OVERRIDE');
      if (v.hidden && isLockedSection(key)) {
        throw new AppError(400, `${key} cannot be hidden — the page needs it to show whose record it is`, 'SECTION_LOCKED');
      }
      set.hidden = v.hidden;
    }
  }
  if (v.label !== undefined) {
    if (v.label === null) { clear.push('label'); } else {
      if (typeof v.label !== 'string') throw new AppError(400, `${key}: label must be text`, 'BAD_OVERRIDE');
      const t = v.label.trim();
      if (t.length > 60) throw new AppError(400, `${key}: label is too long (60 characters)`, 'BAD_OVERRIDE');
      if (t) set.label = t;
      else clear.push('label');                 // blanked: go back to the built-in name
    }
  }
  if (v.order !== undefined) {
    if (v.order === null) { clear.push('order'); } else {
      if (typeof v.order !== 'number' || !Number.isFinite(v.order)) {
        throw new AppError(400, `${key}: order must be a number`, 'BAD_OVERRIDE');
      }
      set.order = Math.round(v.order);
    }
  }
  return { set, clear };
}

/**
 * Merge a patch into the client's section overrides and store it.
 *
 * Per-key merge, like the field overrides: the patch carries only what changed, so the admin UI can save one
 * toggle without resending the map. An entry whose cleaned value is EMPTY is deleted, which is how a section
 * goes back to its built-in default rather than being stored as `{}` forever.
 */
export async function setSectionOverrides(clientId: string, patch: Record<string, unknown>): Promise<{ org_id: string; section_overrides: SectionOverrides }> {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new AppError(400, 'section_overrides must be an object', 'BAD_PAYLOAD');
  }
  const orgId = await resolveClientOrg(clientId);
  const row = await settingsRow(orgId, clientId);
  const existing = (row?.config as { section_overrides?: SectionOverrides } | undefined)?.section_overrides || {};

  const next: SectionOverrides = { ...existing };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) { delete next[key]; continue; }   // explicit reset of the whole section
    const { set, clear } = clean(key, value);
    const merged: SectionOverride = { ...(next[key] || {}), ...set };
    for (const prop of clear) delete merged[prop];
    if (Object.keys(merged).length === 0) delete next[key];
    else next[key] = merged;
  }

  const config = { ...((row?.config as Record<string, unknown>) || {}), section_overrides: next };

  if (row?.id) {
    const { error } = await supabaseAdmin.from('crm_settings').update({ config }).eq('id', row.id);
    if (error) throw new AppError(500, error.message, 'SETTINGS_WRITE_FAILED');
  } else {
    // No row for (client_org, client) yet — the client's app would read the org-level row. Create the
    // client-specific one so the override has somewhere to live and the app resolves it first.
    const { error } = await supabaseAdmin
      .from('crm_settings').insert({ org_id: orgId, client_id: clientId, business_type: 'both', config });
    if (error) throw new AppError(500, error.message, 'SETTINGS_CREATE_FAILED');
  }
  return { org_id: orgId, section_overrides: next };
}
