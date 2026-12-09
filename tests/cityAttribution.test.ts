import { buildCityResolver, groupAssignedCities } from '../src/services/analytics/cityAttribution';

describe('city attribution for the City-wise performance table', () => {
  it('uses the zone city first, so zone-based tenants are unchanged', () => {
    const resolve = buildCityResolver({
      users: [{ id: 'u1', zone_id: 'z1', city: 'Ignored' }],
      zoneCity: new Map([['z1', 'Jamshedpur']]),
      assignedCities: new Map(),
    });
    expect(resolve('u1')).toBe('Jamshedpur');
  });

  it('falls back to the city on the user row when the tenant has no zones', () => {
    const resolve = buildCityResolver({
      users: [{ id: 'u1', zone_id: null, city: 'Mysore' }],
      zoneCity: new Map(),
      assignedCities: new Map([['u1', ['Mysore', 'Kodagu']]]),
    });
    expect(resolve('u1')).toBe('Mysore');
  });

  it('uses a city assignment when the rep has exactly one and no city on the row', () => {
    const resolve = buildCityResolver({
      users: [{ id: 'u1', zone_id: null, city: null }],
      zoneCity: new Map(),
      assignedCities: new Map([['u1', ['Bhadravathi']]]),
    });
    expect(resolve('u1')).toBe('Bhadravathi');
  });

  it('refuses to pick one of several assigned cities, so totals are never multiplied', () => {
    const resolve = buildCityResolver({
      users: [{ id: 'u1', zone_id: null, city: null }],
      zoneCity: new Map(),
      assignedCities: new Map([['u1', ['Bengaluru', 'Mandya', 'Mysore']]]),
    });
    expect(resolve('u1')).toBeNull();
  });

  it('returns null for an unknown or missing user id', () => {
    const resolve = buildCityResolver({ users: [], zoneCity: new Map(), assignedCities: new Map() });
    expect(resolve('nobody')).toBeNull();
    expect(resolve(null)).toBeNull();
    expect(resolve(undefined)).toBeNull();
  });

  it('ignores a zone whose own city is blank and keeps looking', () => {
    const resolve = buildCityResolver({
      users: [{ id: 'u1', zone_id: 'z1', city: 'Hassan' }],
      zoneCity: new Map([['z1', null]]),
      assignedCities: new Map(),
    });
    expect(resolve('u1')).toBe('Hassan');
  });

  it('groups assignment rows into distinct city names per user', () => {
    const grouped = groupAssignedCities(
      [
        { user_id: 'u1', city_id: 'c1' },
        { user_id: 'u1', city_id: 'c2' },
        { user_id: 'u1', city_id: 'c1' },
        { user_id: 'u2', city_id: 'c2' },
        { user_id: 'u3', city_id: 'missing' },
      ],
      new Map([['c1', 'Mysore'], ['c2', 'Kodagu']]),
    );
    expect(grouped.get('u1')).toEqual(['Mysore', 'Kodagu']);
    expect(grouped.get('u2')).toEqual(['Kodagu']);
    expect(grouped.has('u3')).toBe(false);
  });
});
