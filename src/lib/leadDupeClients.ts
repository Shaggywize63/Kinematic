// Clients allowed to hold MULTIPLE OPEN LEADS WITH THE SAME MOBILE NUMBER.
//
// This is NARROWER than the connected-B2B "requirement lead" flow
// (b2bClients.ts / isB2bClient), which drops BOTH email and phone dedup for a
// whole different reason. Here ONLY the phone guard is lifted — email dedup
// still applies exactly as before. Aadinath Peripherals books several distinct
// enquiries against one contact's mobile number (a dealer who keeps calling in
// about different SKUs), so "a lead with this phone already exists" was
// rejecting every enquiry after the first.
//
// MUST stay in lockstep with the partial unique index
// `ux_crm_leads_org_phone_hash_open`, whose WHERE clause excludes the SAME
// client_id(s) so the DB race-net doesn't 23505 what this allows (see
// migrations/migration_aadinath_dup_phone.sql). The index can't read this list
// or a settings flag, so adding a client takes BOTH an entry here (or the env
// var) AND a migration that adds the id to that index — the two must agree.
export const AADINATH_CLIENT_ID = 'c8114586-86f5-446e-8944-287d6bdd273a';

export const PHONE_DUPE_LEAD_CLIENT_IDS = new Set<string>(
  [AADINATH_CLIENT_ID, ...(process.env.PHONE_DUPE_LEAD_CLIENT_IDS ?? '').split(',')]
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
);

/** True when this client may create several open leads sharing one mobile number. */
export function allowsDuplicateLeadPhone(clientId?: string | null): boolean {
  return !!clientId && PHONE_DUPE_LEAD_CLIENT_IDS.has(clientId.trim().toLowerCase());
}
