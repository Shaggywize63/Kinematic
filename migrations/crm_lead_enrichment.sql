-- Module 4 of 9 (AI lead-management rollout): lead enrichment.
--
-- A one-shot LLM inference over whatever is already on the lead (name,
-- company, phone/city/state, stated requirement) that fills in a rough
-- industry / company-size / deal-value / urgency read, plus a short
-- reasoning summary — so a rep opens a brand-new lead with more context
-- than the bare form gave them. Purely additive columns on crm_leads; no
-- outbound message to anyone, so (unlike Module 2) there is no opt-in flag.
--
-- Safe to apply with traffic running.

BEGIN;

ALTER TABLE public.crm_leads
  ADD COLUMN IF NOT EXISTS enrichment_industry text,
  ADD COLUMN IF NOT EXISTS enrichment_company_size text,    -- micro | small | medium | large | enterprise | null
  ADD COLUMN IF NOT EXISTS enrichment_value_band text,       -- low | medium | high | null
  ADD COLUMN IF NOT EXISTS enrichment_urgency text,          -- low | medium | high | null
  ADD COLUMN IF NOT EXISTS enrichment_summary text,
  ADD COLUMN IF NOT EXISTS enrichment_updated_at timestamptz;

NOTIFY pgrst, 'reload schema';

COMMIT;
