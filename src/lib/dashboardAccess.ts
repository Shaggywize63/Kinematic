import { getClientSettings } from './clientFlags';

/**
 * Per-client allow-list for the WEB DASHBOARD.
 *
 * Some tenants want the dashboard reserved for head office while the whole
 * field team keeps the mobile app. KOF is the first: of 21 seats only the
 * Managing Director, the AGM, the Deputy Manager - EDP and the Executive -
 * EDP should be able to open the web dashboard; the Marketing Officers and
 * ISRs are app-only.
 *
 * Configured as `clients.settings.dashboard_allowed_user_ids`, a list of user
 * ids. Ids rather than emails so that correcting a typo'd address — and KOF
 * has one, `sumankof@gamil.com` — can never silently revoke someone's access.
 *
 * **Absent, malformed or empty means no restriction.** That is deliberate:
 * every tenant that has not opted in must be completely unaffected, and a
 * failed settings read must not lock a tenant out of its own dashboard.
 *
 * Two exemptions that a tenant's own list can never override, so support
 * access cannot be lost:
 *   - `super_admin`, the platform master;
 *   - a login with no `client_id` — a platform or org operator rather than a
 *     member of the tenant.
 *
 * Scope of the guard: this is enforced on the dashboard login surface, keyed
 * off the `platform: 'web'` the dashboard sends. It stops a field rep from
 * signing in to the dashboard; it is not a permission boundary, because the
 * same account can still reach the API directly. What a user may *do* once
 * authenticated is still decided by their role and module permissions.
 */

export interface DashboardLoginCandidate {
  id: string;
  role?: string | null;
  client_id?: string | null;
}

export interface DashboardAccessDecision {
  allowed: boolean;
  /** True when this client has an allow-list at all — useful for logging. */
  restricted: boolean;
}

/** Normalises the stored value into a set of ids, tolerating anything odd. */
export function parseAllowedIds(raw: unknown): Set<string> {
  if (!Array.isArray(raw)) return new Set();
  return new Set(
    raw
      .filter((v): v is string => typeof v === 'string')
      .map((v) => v.trim().toLowerCase())
      .filter(Boolean),
  );
}

/** The pure decision, so it can be unit-tested without touching the DB. */
export function decideDashboardAccess(
  user: DashboardLoginCandidate,
  allowedIds: Set<string>,
): DashboardAccessDecision {
  const restricted = allowedIds.size > 0;
  if (!restricted) return { allowed: true, restricted: false };

  const role = String(user.role || '').trim().toLowerCase();
  if (role === 'super_admin') return { allowed: true, restricted: true };
  if (!user.client_id) return { allowed: true, restricted: true };

  return { allowed: allowedIds.has(String(user.id || '').trim().toLowerCase()), restricted: true };
}

/**
 * Whether this user may sign in to the web dashboard. Never throws: a lookup
 * failure reads as "no restriction configured" via getClientSettings.
 */
export async function canAccessDashboard(user: DashboardLoginCandidate): Promise<DashboardAccessDecision> {
  const settings = await getClientSettings(user.client_id);
  return decideDashboardAccess(user, parseAllowedIds(settings['dashboard_allowed_user_ids']));
}
