/**
 * Guards the one client id that is allowed MULTIPLE OPEN LEADS PER MOBILE.
 *
 * This list must stay in lockstep with the partial unique index
 * `ux_crm_leads_org_phone_hash_open` (migration_aadinath_dup_phone.sql); a
 * regression here (wrong/missing id, or the exemption leaking to every client)
 * would either re-break Aadinath or silently drop phone de-dup fleet-wide.
 */
import { allowsDuplicateLeadPhone, AADINATH_CLIENT_ID } from '../src/lib/leadDupeClients';

describe('allowsDuplicateLeadPhone', () => {
  it('exempts Aadinath', () => {
    expect(allowsDuplicateLeadPhone(AADINATH_CLIENT_ID)).toBe(true);
  });

  it('is case-insensitive (ids arrive upper/lower from different callers)', () => {
    expect(allowsDuplicateLeadPhone(AADINATH_CLIENT_ID.toUpperCase())).toBe(true);
  });

  it('does NOT exempt any other client — phone de-dup stays on for everyone else', () => {
    expect(allowsDuplicateLeadPhone('11111111-1111-1111-1111-111111111111')).toBe(false);
    // Spark (connected-B2B) is handled by isB2bClient, not this list.
    expect(allowsDuplicateLeadPhone('c0218852-0a19-4dd0-b9fa-72f9e32ed0d8')).toBe(false);
  });

  it('is false for null / undefined / empty client id', () => {
    expect(allowsDuplicateLeadPhone(null)).toBe(false);
    expect(allowsDuplicateLeadPhone(undefined)).toBe(false);
    expect(allowsDuplicateLeadPhone('')).toBe(false);
  });
});
