-- Module 5 of 9 (AI lead-management rollout): semantic duplicate detection.
--
-- The existing dedup (dedup.service.ts, ux_crm_leads_org_email_open /
-- ux_crm_leads_org_phone_hash_open) catches EXACT email/phone matches at
-- create time. This module catches the fuzzier case those miss: two leads
-- that are plausibly the same real-world person/enquiry despite NOT
-- matching on email or phone exactly (a typo'd number, a different channel,
-- "Mohd Ahmed / ABC Traders" vs "Ahmed, A.B.C. Trading Co"). It never
-- auto-merges — only flags a likely match for a rep to review, the same
-- way accountMerge.service.ts leaves the actual merge to a human.
--
-- Additive only. Safe to apply with traffic running.

BEGIN;

ALTER TABLE public.crm_leads
  ADD COLUMN IF NOT EXISTS duplicate_of_lead_id uuid REFERENCES public.crm_leads(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS duplicate_confidence text,   -- medium | high (low-confidence matches are never persisted)
  ADD COLUMN IF NOT EXISTS duplicate_reason text,
  ADD COLUMN IF NOT EXISTS duplicate_checked_at timestamptz,
  ADD COLUMN IF NOT EXISTS duplicate_dismissed boolean NOT NULL DEFAULT false;

-- Dashboard "needs review" list: open, unreviewed duplicate flags.
CREATE INDEX IF NOT EXISTS crm_leads_duplicate_flag_idx
  ON public.crm_leads (org_id, client_id)
  WHERE duplicate_of_lead_id IS NOT NULL AND duplicate_dismissed = false;

NOTIFY pgrst, 'reload schema';

COMMIT;
