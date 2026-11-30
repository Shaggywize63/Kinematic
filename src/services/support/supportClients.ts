/**
 * Raising a ticket on a client's behalf.
 *
 * When a platform operator (s@kinematicapp.com and the other allow-listed emails) reports something a client
 * told them about, the ticket must belong to the CLIENT, not to the operator — otherwise the client never
 * sees it in their own Help & Support list and every email goes back to Kinematic.
 *
 * So the operator picks a client, and this module turns that choice into the same `Requester` shape a
 * logged-in customer produces. The ticket then behaves exactly like one the client raised themselves: it
 * lands in their list, their contact gets the confirmation and every status change, and a reply from them
 * reopens it.
 *
 * Who counts as "the client" for an email, in order:
 *   1. the contact stored on the client record (`clients.email` / `contact_person` / `phone`) — what the
 *      account manager actually maintains;
 *   2. failing that, the client's longest-standing active admin user.
 * Other active client admins are CC'd, capped, so the whole account hears without the list becoming a
 * mailing list.
 *
 * Everything here is operator-only; the controller enforces that before calling in.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '../../lib/logger';
import { CLIENT_ADMIN_ROLES } from '../clientAdmins.service';

/** How many other client admins ride along on the confirmation. */
export const MAX_CC = 4;

export interface SupportClient {
  id: string;
  name: string;
  org_id: string | null;
  project_key: string | null;
  contact_name: string | null;
  contact_email: string | null;
  contact_phone: string | null;
  /** False when nothing on file can be emailed — the picker says so rather than failing at send time. */
  contactable: boolean;
  /** Where the contact came from, so the UI can be honest about it. */
  contact_source: 'client_record' | 'client_admin' | 'none';
}

const clean = (v: unknown, max = 200): string => String(v ?? '').replace(/\u0000/g, '').trim().slice(0, max);
const isEmail = (v: unknown): boolean => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean(v));

interface ClientRow {
  id: string; name: string | null; org_id: string | null; is_active: boolean | null;
  contact_person: string | null; email: string | null; phone: string | null;
  data_project_key: string | null; settings: { deleted_at?: unknown } | null;
}

interface AdminRow { id: string; client_id: string | null; name: string | null; email: string | null; mobile: string | null; created_at: string | null }

/** Live clients only: `status`/`is_active` off or a soft-delete flag in settings means gone. */
const isLive = (c: ClientRow): boolean => c.is_active !== false && !c.settings?.deleted_at;

/**
 * Every client an operator may raise a ticket for, with the contact that would be emailed.
 *
 * `db` is the support project's admin client — the same project the `clients` table and the operator's own
 * session live in. One query for the clients and one for their admins, never one per row.
 */
export async function listSupportClients(db: SupabaseClient, fallbackProject: string): Promise<SupportClient[]> {
  const { data, error } = await db
    .from('clients')
    .select('id, name, org_id, is_active, contact_person, email, phone, data_project_key, settings')
    .order('name');
  if (error) throw new Error(error.message);

  const live = ((data ?? []) as ClientRow[]).filter(isLive);
  if (!live.length) return [];

  // Admins for the clients that need a fallback contact.
  const needsFallback = live.filter((c) => !isEmail(c.email)).map((c) => c.id);
  const adminsByClient = new Map<string, AdminRow[]>();
  if (needsFallback.length) {
    const { data: admins, error: adminErr } = await db
      .from('users')
      .select('id, client_id, name, email, mobile, created_at')
      .in('client_id', needsFallback)
      .in('role', [...CLIENT_ADMIN_ROLES])
      .eq('is_active', true)
      .is('deleted_at', null)
      .order('created_at', { ascending: true });
    if (adminErr) logger.warn(`[support] client admin lookup failed: ${adminErr.message}`);
    for (const a of (admins ?? []) as AdminRow[]) {
      if (!a.client_id) continue;
      const list = adminsByClient.get(a.client_id) ?? [];
      list.push(a);
      adminsByClient.set(a.client_id, list);
    }
  }

  const out: SupportClient[] = live.map((c) => {
    const fromRecord = isEmail(c.email);
    const admin = (adminsByClient.get(c.id) ?? []).find((a) => isEmail(a.email));
    const email = fromRecord ? clean(c.email) : admin ? clean(admin.email) : null;
    return {
      id: c.id,
      name: clean(c.name) || 'Unnamed client',
      org_id: c.org_id,
      project_key: clean(c.data_project_key) || fallbackProject,
      contact_name: fromRecord ? (clean(c.contact_person) || null) : (admin ? clean(admin.name) || null : null),
      contact_email: email,
      contact_phone: fromRecord ? (clean(c.phone) || null) : (admin ? clean(admin.mobile) || null : null),
      contactable: !!email,
      contact_source: fromRecord ? 'client_record' : admin ? 'client_admin' : 'none',
    };
  });
  // Sorted here as well as in the query: the picker is a long list an operator scans by name, so the order
  // has to hold whatever the backend returns.
  return out.sort((a, b) => a.name.localeCompare(b.name, 'en'));
}

export interface ClientRequester {
  project_key: string | null;
  org_id: string | null;
  org_name: string | null;
  /** The client admin the in-app notification goes to, when there is one. */
  user_id: string | null;
  name: string | null;
  phone: string | null;
  email: string | null;
  /** Other client admins to copy on the confirmation. */
  cc: string[];
  client: SupportClient;
}

/**
 * One client as a ticket requester. Returns null when the id is not a live client, so the caller answers
 * "not found" rather than raising a ticket against nothing.
 */
export async function requesterFromClient(
  db: SupabaseClient,
  clientId: string,
  fallbackProject: string,
): Promise<ClientRequester | null> {
  const clients = await listSupportClients(db, fallbackProject);
  const client = clients.find((c) => c.id === clientId);
  if (!client) return null;

  // The admin whose account the in-app notification should land on, plus the others to CC.
  const { data: admins } = await db
    .from('users')
    .select('id, client_id, name, email, mobile, created_at')
    .eq('client_id', client.id)
    .in('role', [...CLIENT_ADMIN_ROLES])
    .eq('is_active', true)
    .is('deleted_at', null)
    .order('created_at', { ascending: true });

  const adminList = ((admins ?? []) as AdminRow[]).filter((a) => isEmail(a.email));
  const primary = adminList[0] ?? null;
  const cc = adminList
    .map((a) => clean(a.email).toLowerCase())
    .filter((e) => e && e !== clean(client.contact_email).toLowerCase())
    .slice(0, MAX_CC);

  return {
    project_key: client.project_key,
    org_id: client.org_id,
    org_name: client.name,
    user_id: primary?.id ?? null,
    name: client.contact_name ?? primary?.name ?? null,
    phone: client.contact_phone ?? primary?.mobile ?? null,
    email: client.contact_email,
    cc,
    client,
  };
}
