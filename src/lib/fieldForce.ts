/**
 * Who counts as "the field force" — the people a tenant expects to see on the
 * live map, on the attendance board and in the Field Force directory.
 *
 * Two tenant shapes exist and they must both work:
 *
 *  - **Preset-role tenants** mark their reps `executive` / `field_executive`
 *    and their managers `admin` / `sub_admin`.
 *  - **Hierarchy-RBAC tenants** (KOF, ByteBack) put EVERY seat on the generic
 *    `sub_admin` preset and separate them only by their designation's
 *    `data_scope`: `own` = field rep, `team` = supervisor, `all` = office.
 *
 * Filtering on the preset alone therefore returns NOBODY for a hierarchy
 * tenant. That is not hypothetical: KOF has 19 working seats and not one row
 * with `role = 'executive'`, so `getAttendanceToday` returned an empty board
 * and the Field Force page listed 0 of 21 while the whole team was in the
 * field. Every surface that asks "who are the field people?" must come
 * through this module instead of writing its own `.eq('role', 'executive')`.
 *
 * `includeManagers` is the per-client `live_tracking_includes_managers` flag.
 * A tenant whose managers work the patch alongside the team — KOF's Marketing
 * Officers supervise the ISRs *and* run their own dealer calls — wants the
 * whole roster counted. It is off by default, so a preset-role tenant keeps
 * exactly the reps-only set it has always had.
 */

/**
 * Presets that mean "not a field rep by preset alone". A seat on one of these
 * is placed by its designation scope, not by the preset.
 */
const ADMIN_TIER_PRESETS = new Set(['sub_admin', 'admin', 'main_admin', 'super_admin', 'client']);

/** Legacy presets that mean "field rep" outright, whatever the designation says. */
const FIELD_PRESETS = new Set(['executive', 'field_executive']);

/** Presets that mean "supervisor" outright. */
const SUPERVISOR_PRESETS = new Set(['supervisor', 'city_manager']);

/**
 * The columns every caller needs for the predicates below. Selecting the
 * designation relation is what makes a hierarchy tenant resolvable at all.
 */
export const FIELD_FORCE_USER_SELECT =
  'id, name, employee_id, role, is_active, city, zone_id, org_role_id, org_role:org_roles!org_role_id(name, data_scope)';

export interface FieldForceUser {
  id?: string;
  role?: string | null;
  /** PostgREST returns an embedded one-to-one as an object, or an array on some shapes. */
  org_role?: { name?: string | null; data_scope?: string | null } | { name?: string | null; data_scope?: string | null }[] | null;
}

/** The designation's data scope, flattening PostgREST's object-or-array embed. */
export function dataScopeOf(u: FieldForceUser): string | null {
  const rel = Array.isArray(u.org_role) ? u.org_role[0] : u.org_role;
  return rel?.data_scope ?? null;
}

/** The designation's display name, if the seat has one. */
export function designationOf(u: FieldForceUser): string | null {
  const rel = Array.isArray(u.org_role) ? u.org_role[0] : u.org_role;
  return rel?.name ?? null;
}

export type FieldForceTier = 'field' | 'supervisor' | 'office';

/**
 * Which tier a seat sits in, for labelling and grouping in the UI.
 *
 * Note what this CANNOT do: for KOF, Marketing Officer (a supervisor in the
 * field) and Deputy Manager - Marketing (head office) are both `data_scope:
 * 'team'`. No rule over role + scope can separate them, which is why "should
 * this person be tracked?" is answered by the client's own flag rather than
 * inferred here.
 */
export function fieldForceTier(u: FieldForceUser): FieldForceTier {
  const role = String(u.role || '').trim().toLowerCase();
  if (FIELD_PRESETS.has(role)) return 'field';
  if (SUPERVISOR_PRESETS.has(role)) return 'supervisor';

  const scope = dataScopeOf(u);
  if (scope === 'own') return 'field';
  if (scope === 'team') return 'supervisor';
  if (scope === 'all') return 'office';

  // No designation: an admin-tier preset is office, anything else is a rep.
  return ADMIN_TIER_PRESETS.has(role) ? 'office' : 'field';
}

/**
 * The narrow set: field reps only. This is the rule `getUserPerformance` has
 * used successfully for hierarchy tenants — the legacy presets OR a
 * designation scoped to `own`. It deliberately does NOT include a seat whose
 * designation is missing, so a preset-role tenant's set is unchanged.
 */
export function isFieldRep(u: FieldForceUser): boolean {
  const role = String(u.role || '').trim().toLowerCase();
  return FIELD_PRESETS.has(role) || dataScopeOf(u) === 'own';
}

/**
 * The live-map rule, unchanged from what `getLiveLocations` has always
 * applied — kept here verbatim so the map, the attendance board and the
 * directory cannot drift apart again.
 *
 * The platform master is never tracked. With the flag off, the preset admin
 * roles are dropped and so is any admin-tier preset whose designation is
 * team- or org-wide, so a manager never shows as a dot on the field map;
 * field reps and a seat with no designation are kept.
 */
export function isTrackedOnLiveMap(u: FieldForceUser, includeManagers: boolean): boolean {
  const role = String(u.role || '').trim().toLowerCase();
  if (role === 'super_admin') return false;
  if (includeManagers) return true;
  if (role === 'admin') return false;
  const scope = dataScopeOf(u);
  return !(ADMIN_TIER_PRESETS.has(role) && (scope === 'team' || scope === 'all'));
}

/**
 * Who belongs on the attendance board.
 *
 * With the flag ON the board matches the live map exactly — if a supervisor is
 * a dot on the map, their check-in has to be on the board too, which is the
 * whole point of asking for both. With the flag OFF it stays the narrow
 * field-rep set, so no existing tenant's board silently grows.
 */
export function isOnAttendanceBoard(u: FieldForceUser, includeManagers: boolean): boolean {
  return includeManagers ? isTrackedOnLiveMap(u, true) : isFieldRep(u);
}
