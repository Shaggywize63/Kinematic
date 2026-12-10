import {
  fieldForceTier, isFieldRep, isTrackedOnLiveMap, isOnAttendanceBoard, dataScopeOf, designationOf,
} from '../src/lib/fieldForce';

/** A hierarchy-RBAC seat: every KOF user is `sub_admin` plus a designation. */
const kof = (name: string, scope: string | null) => ({
  id: name, role: 'sub_admin', org_role: { name, data_scope: scope },
});
/** A preset-role seat, as a tenant like Tata has. */
const preset = (role: string) => ({ id: role, role, org_role: null });

describe('dataScopeOf / designationOf', () => {
  it('reads the embed whether PostgREST returns an object or an array', () => {
    expect(dataScopeOf({ org_role: { data_scope: 'team' } })).toBe('team');
    expect(dataScopeOf({ org_role: [{ data_scope: 'own' }] })).toBe('own');
    expect(designationOf({ org_role: [{ name: 'Marketing Officer' }] })).toBe('Marketing Officer');
  });
  it('is null, not undefined, for a seat with no designation', () => {
    expect(dataScopeOf({ role: 'sub_admin' })).toBeNull();
    expect(designationOf({ role: 'sub_admin' })).toBeNull();
  });
});

describe('fieldForceTier', () => {
  it('places KOF’s real designations', () => {
    expect(fieldForceTier(kof('ISR - Salesman', 'own'))).toBe('field');
    expect(fieldForceTier(kof('Marketing Officer', 'team'))).toBe('supervisor');
    expect(fieldForceTier(kof('Senior Marketing Officer', 'team'))).toBe('supervisor');
    expect(fieldForceTier(kof('Managing Director', 'all'))).toBe('office');
    expect(fieldForceTier(kof('Deputy Manager - EDP', 'all'))).toBe('office');
  });
  it('honours the legacy presets whatever the designation says', () => {
    expect(fieldForceTier(preset('executive'))).toBe('field');
    expect(fieldForceTier(preset('field_executive'))).toBe('field');
    expect(fieldForceTier(preset('supervisor'))).toBe('supervisor');
    expect(fieldForceTier(preset('city_manager'))).toBe('supervisor');
    expect(fieldForceTier({ role: 'executive', org_role: { data_scope: 'all' } })).toBe('field');
  });
  it('treats an undesignated admin preset as office and anything else as field', () => {
    expect(fieldForceTier(preset('sub_admin'))).toBe('office');
    expect(fieldForceTier(preset('client'))).toBe('office');
    expect(fieldForceTier({ id: 'x', role: 'hr' })).toBe('field');
  });
});

describe('isFieldRep — the narrow set', () => {
  it('keeps reps and excludes every supervisor and office seat', () => {
    expect(isFieldRep(kof('ISR - Salesman', 'own'))).toBe(true);
    expect(isFieldRep(preset('executive'))).toBe(true);
    expect(isFieldRep(preset('field_executive'))).toBe(true);
    expect(isFieldRep(kof('Marketing Officer', 'team'))).toBe(false);
    expect(isFieldRep(kof('Managing Director', 'all'))).toBe(false);
  });
  it('excludes an undesignated seat, so a preset-role tenant’s set is unchanged', () => {
    expect(isFieldRep(preset('sub_admin'))).toBe(false);
  });
});

describe('isTrackedOnLiveMap — unchanged from the original getLiveLocations rule', () => {
  it('never tracks the platform master, flag either way', () => {
    expect(isTrackedOnLiveMap(preset('super_admin'), false)).toBe(false);
    expect(isTrackedOnLiveMap(preset('super_admin'), true)).toBe(false);
  });
  it('with the flag off, drops the manager tier but keeps reps', () => {
    expect(isTrackedOnLiveMap(kof('ISR - Salesman', 'own'), false)).toBe(true);
    expect(isTrackedOnLiveMap(kof('Marketing Officer', 'team'), false)).toBe(false);
    expect(isTrackedOnLiveMap(kof('Managing Director', 'all'), false)).toBe(false);
    expect(isTrackedOnLiveMap(preset('admin'), false)).toBe(false);
  });
  it('with the flag off, keeps an admin-tier preset that has no designation', () => {
    // This is why kof@kinematicapp.com (role `client`, no designation) was the
    // one non-rep already appearing on KOF's map before the flag was set.
    expect(isTrackedOnLiveMap(preset('client'), false)).toBe(true);
    expect(isTrackedOnLiveMap(preset('sub_admin'), false)).toBe(true);
  });
  it('with the flag on, keeps the whole roster bar the master', () => {
    for (const scope of ['own', 'team', 'all', null]) {
      expect(isTrackedOnLiveMap(kof('x', scope), true)).toBe(true);
    }
    expect(isTrackedOnLiveMap(preset('admin'), true)).toBe(true);
  });
});

describe('isOnAttendanceBoard', () => {
  it('matches the live map when the flag is on — a dot on the map is a row on the board', () => {
    const roster = [
      kof('ISR - Salesman', 'own'), kof('Marketing Officer', 'team'),
      kof('Senior Marketing Officer', 'team'), kof('Managing Director', 'all'), preset('client'),
    ];
    for (const u of roster) {
      expect(isOnAttendanceBoard(u, true)).toBe(isTrackedOnLiveMap(u, true));
    }
  });
  it('stays the narrow field-rep set when the flag is off, so no tenant’s board grows', () => {
    expect(isOnAttendanceBoard(preset('executive'), false)).toBe(true);
    expect(isOnAttendanceBoard(kof('ISR - Salesman', 'own'), false)).toBe(true);
    // Broader than isFieldRep on the map, but NOT on the board:
    expect(isTrackedOnLiveMap(preset('sub_admin'), false)).toBe(true);
    expect(isOnAttendanceBoard(preset('sub_admin'), false)).toBe(false);
    expect(isOnAttendanceBoard(kof('Marketing Officer', 'team'), false)).toBe(false);
  });
  it('puts all 19 of KOF’s designated seats on the board once the flag is on', () => {
    const kofRoster = [
      ...Array(10).fill(0).map(() => kof('ISR - Salesman', 'own')),
      ...Array(3).fill(0).map(() => kof('Marketing Officer', 'team')),
      ...Array(2).fill(0).map(() => kof('Senior Marketing Officer', 'team')),
      kof('Deputy Manager - Marketing', 'team'), kof('Executive - EDP', 'team'),
      kof('Managing Director', 'all'), kof('Deputy Manager - EDP', 'all'),
    ];
    expect(kofRoster).toHaveLength(19);
    expect(kofRoster.filter((u) => isOnAttendanceBoard(u, true))).toHaveLength(19);
    // and only the 10 ISRs before the flag was set
    expect(kofRoster.filter((u) => isOnAttendanceBoard(u, false))).toHaveLength(10);
  });
});
