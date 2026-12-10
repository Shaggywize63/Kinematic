import { decideDashboardAccess, parseAllowedIds } from '../src/lib/dashboardAccess';

const KOF_CLIENT = 'cfe0a95b-88a7-4985-bbe7-d095611abbd0';

// KOF's four head-office seats, as the user specified them.
const MD       = 'c604e286-9202-4983-998c-7e60d44a1e49'; // md@kof.coop
const AGM      = 'a1111111-1111-1111-1111-111111111111'; // ampatil@kof.coop
const DM_EDP   = 'b2222222-2222-2222-2222-222222222222'; // edp@kof.coop
const EXEC_EDP = 'c3333333-3333-3333-3333-333333333333'; // mail@kof.coop
const allowed = new Set([MD, AGM, DM_EDP, EXEC_EDP]);

// A field seat that must NOT reach the dashboard.
const ISR = '2b39fe6b-e039-4d03-b11c-85a80cf713be';

describe('parseAllowedIds', () => {
  it('reads a list of ids, lowercased and trimmed', () => {
    expect(parseAllowedIds([' AB-1 ', 'cd-2'])).toEqual(new Set(['ab-1', 'cd-2']));
  });
  it('is empty for anything that is not a list of strings', () => {
    for (const bad of [undefined, null, 'md@kof.coop', 42, {}, [1, 2], [null]]) {
      expect(parseAllowedIds(bad).size).toBe(0);
    }
  });
  it('drops blanks rather than matching a user with a blank id', () => {
    expect(parseAllowedIds(['', '   ', MD])).toEqual(new Set([MD]));
  });
});

describe('decideDashboardAccess', () => {
  it('lets everyone in when no allow-list is configured', () => {
    // Every tenant that has not opted in must be completely unaffected.
    const d = decideDashboardAccess({ id: ISR, role: 'sub_admin', client_id: 'other' }, new Set());
    expect(d).toEqual({ allowed: true, restricted: false });
  });

  it('admits KOF’s four named seats', () => {
    for (const id of [MD, AGM, DM_EDP, EXEC_EDP]) {
      expect(decideDashboardAccess({ id, role: 'sub_admin', client_id: KOF_CLIENT }, allowed).allowed).toBe(true);
    }
  });

  it('refuses a field rep, whatever their preset role', () => {
    expect(decideDashboardAccess({ id: ISR, role: 'sub_admin', client_id: KOF_CLIENT }, allowed).allowed).toBe(false);
    expect(decideDashboardAccess({ id: ISR, role: 'executive', client_id: KOF_CLIENT }, allowed).allowed).toBe(false);
    // `client` is a tenant role, not a platform one — it is NOT a free pass.
    expect(decideDashboardAccess({ id: ISR, role: 'client', client_id: KOF_CLIENT }, allowed).allowed).toBe(false);
  });

  it('never lets a tenant’s list lock out the platform master', () => {
    const d = decideDashboardAccess({ id: 'anyone', role: 'super_admin', client_id: KOF_CLIENT }, allowed);
    expect(d).toEqual({ allowed: true, restricted: true });
  });

  it('never lets a tenant’s list lock out an operator with no client', () => {
    expect(decideDashboardAccess({ id: 'op', role: 'admin', client_id: null }, allowed).allowed).toBe(true);
    expect(decideDashboardAccess({ id: 'op', role: 'admin' }, allowed).allowed).toBe(true);
  });

  it('matches ids case-insensitively, so a differently-cased uuid still gets in', () => {
    expect(decideDashboardAccess({ id: MD.toUpperCase(), role: 'sub_admin', client_id: KOF_CLIENT }, allowed).allowed).toBe(true);
  });

  it('refuses a user with a missing id rather than admitting them', () => {
    expect(decideDashboardAccess({ id: '', role: 'sub_admin', client_id: KOF_CLIENT }, allowed).allowed).toBe(false);
  });

  it('reports the KOF split exactly: 4 of the 19 designated seats', () => {
    const roster = [MD, AGM, DM_EDP, EXEC_EDP, ISR,
      'd4', 'd5', 'd6', 'd7', 'd8', 'd9', 'd10', 'd11', 'd12', 'd13', 'd14', 'd15', 'd16', 'd17'];
    expect(roster).toHaveLength(19);
    const admitted = roster.filter((id) =>
      decideDashboardAccess({ id, role: 'sub_admin', client_id: KOF_CLIENT }, allowed).allowed);
    expect(admitted).toEqual([MD, AGM, DM_EDP, EXEC_EDP]);
  });
});
