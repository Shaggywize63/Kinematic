-- IndiaMART lead-source integration.
--
-- Two things, both additive and idempotent so the boot-time runner
-- (src/lib/autoMigrate.ts) can re-apply them harmlessly:
--
-- 1. Widen crm_lead_source_integrations.provider to allow 'indiamart'.
--    The CHECK constraint is an explicit allow-list, so without this the
--    integration row simply cannot be inserted and the whole feature is dead
--    on arrival. Mirrors migrations/widen_lead_source_integration_providers.sql,
--    which is the same constraint at its previous width — keep the two in step
--    when a provider is added.
--
-- 2. Index crm_lead_attribution (integration_id, external_id).
--    The IndiaMART pull runs every 5 minutes and re-requests the last 5
--    minutes on every hit (IndiaMART's own recommended "Strategy 2" against
--    boundary-case lead loss), so it asks "which of these UNIQUE_QUERY_IDs
--    have I already ingested?" on every tick. Without this index that is a
--    scan of the whole attribution table, forever, every 5 minutes.

ALTER TABLE public.crm_lead_source_integrations
  DROP CONSTRAINT IF EXISTS crm_lead_source_integrations_provider_check;
ALTER TABLE public.crm_lead_source_integrations
  ADD CONSTRAINT crm_lead_source_integrations_provider_check
  CHECK (provider = ANY (ARRAY[
    'web_form','generic_webhook','meta_lead_ads','google_ads','zoho',
    'salesforce','email_inbound','ivr_missed_call','call_recording',
    'indiamart'
  ]));

CREATE INDEX IF NOT EXISTS idx_crm_lead_attribution_integration_external
  ON public.crm_lead_attribution (integration_id, external_id)
  WHERE external_id IS NOT NULL;

-- PostgREST caches the schema; reload it so the widened constraint and the new
-- index are visible to the API layer immediately.
NOTIFY pgrst, 'reload schema';
