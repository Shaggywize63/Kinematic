-- Allow MULTIPLE OPEN LEADS WITH THE SAME MOBILE NUMBER for Aadinath Peripherals
-- & Consumables (client c8114586-86f5-446e-8944-287d6bdd273a).
--
-- Aadinath books several distinct enquiries against one contact's mobile (a
-- dealer who keeps calling about different SKUs), so the phone de-dup rejected
-- every enquiry after the first with "a lead with this phone already exists".
--
-- Two layers enforce that de-dup and BOTH are relaxed for this client:
--   1. app-side synchronous check  → src/services/crm/leads.service.ts gated on
--      allowsDuplicateLeadPhone() (src/lib/leadDupeClients.ts).
--   2. the DB race-net below       → this partial unique index.
-- This migration handles layer 2. It ONLY touches the PHONE index — the email
-- unique index (ux_crm_leads_org_email_open) is deliberately left as-is, so two
-- leads may share a mobile but still not a (non-null) email.
--
-- The index already excludes Spark (connected-B2B requirement leads) with the
-- same `client_id IS DISTINCT FROM` pattern; this adds Aadinath alongside it.
-- `IS DISTINCT FROM` (not `<>`/`NOT IN`) keeps client_id-NULL rows INSIDE the
-- index, so their de-dup is unchanged.
--
-- Idempotent: safe to re-run. The DROP+CREATE runs in one transaction that holds
-- ACCESS EXCLUSIVE on crm_leads, so no concurrent insert can slip a duplicate in
-- while the unique index is briefly absent. crm_leads is small, so the rebuild
-- is quick.

BEGIN;

DROP INDEX IF EXISTS public.ux_crm_leads_org_phone_hash_open;

CREATE UNIQUE INDEX IF NOT EXISTS ux_crm_leads_org_phone_hash_open
  ON public.crm_leads USING btree (org_id, phone_hash)
  WHERE (
    phone_hash IS NOT NULL
    AND converted_at IS NULL
    AND deleted_at IS NULL
    AND client_id IS DISTINCT FROM 'c0218852-0a19-4dd0-b9fa-72f9e32ed0d8'::uuid  -- Spark (connected-B2B requirement leads)
    AND client_id IS DISTINCT FROM 'c8114586-86f5-446e-8944-287d6bdd273a'::uuid  -- Aadinath (several enquiries per mobile)
  );

NOTIFY pgrst, 'reload schema';

COMMIT;
