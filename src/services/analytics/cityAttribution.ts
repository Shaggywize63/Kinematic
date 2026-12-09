/**
 * Which city a rep's work is counted under, for the City-wise performance table.
 *
 * Tenants model geography in two different ways and both have to work:
 *   - zone-based (Tata and friends): the rep sits in a `zone`, and the zone
 *     carries the city. This was the ONLY path the report knew.
 *   - city-based (KOF): there are no zones at all. The rep's city is on the
 *     user row, and their full patch is in `user_city_assignments`.
 *
 * The second kind read "Unknown" on every row. The resolver below keeps the
 * zone path first, so zone-based tenants are untouched, then falls back.
 *
 * It deliberately returns ONE city per user. A rep who covers several cities
 * (a Deputy Manager over eleven districts) must not have a single check-in
 * counted once per city — that would multiply the tenant's totals.
 */

export interface CityAttributionUser {
  id: string;
  city?: string | null;
  zone_id?: string | null;
}

export interface CityResolverInput {
  /** Active users of the tenant. */
  users: CityAttributionUser[];
  /** zone id -> that zone's city name. */
  zoneCity: Map<string, string | null | undefined>;
  /** user id -> every city assigned to them, by name. */
  assignedCities: Map<string, string[]>;
}

/**
 * Builds the per-user lookup: the zone's city, else the city on the user row,
 * else a city assignment when (and only when) the rep has exactly one.
 * Returns null when nothing says — the caller decides what to label that.
 */
export function buildCityResolver(input: CityResolverInput): (userId?: string | null) => string | null {
  const byId = new Map(input.users.map((u) => [u.id, u]));
  return (userId?: string | null): string | null => {
    if (!userId) return null;
    const u = byId.get(userId);
    const viaZone = u?.zone_id ? input.zoneCity.get(u.zone_id) : null;
    if (viaZone) return viaZone;
    if (u?.city) return u.city;
    const assigned = input.assignedCities.get(userId);
    return assigned && assigned.length === 1 ? assigned[0] : null;
  };
}

/** Collapses `user_city_assignments` rows into user id -> distinct city names. */
export function groupAssignedCities(
  rows: { user_id: string; city_id: string }[],
  cityNameById: Map<string, string>,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const r of rows) {
    const name = cityNameById.get(r.city_id);
    if (!name) continue;
    const list = out.get(r.user_id) || [];
    if (!list.includes(name)) list.push(name);
    out.set(r.user_id, list);
  }
  return out;
}
