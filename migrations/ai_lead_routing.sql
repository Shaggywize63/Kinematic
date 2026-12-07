-- AI-driven lead routing (Module 1 of the AI lead-management rollout).
--
-- Extends the existing crm_lead_assignment_rules engine (assignment.service.ts)
-- with a third selection mode alongside the current "explicit user" and
-- "round robin" ones: 'ai' ranks the rule's candidate pool (round_robin_pool,
-- reused rather than duplicated — same column, different meaning under this
-- mode) by historical conversion-speed/rate affinity and picks the best fit.
--
-- Idempotent / additive only.

ALTER TABLE crm_lead_assignment_rules
  ADD COLUMN IF NOT EXISTS assign_mode text NOT NULL DEFAULT 'round_robin';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'crm_lead_assignment_rules_assign_mode_check'
  ) THEN
    ALTER TABLE crm_lead_assignment_rules
      ADD CONSTRAINT crm_lead_assignment_rules_assign_mode_check
      CHECK (assign_mode IN ('round_robin', 'ai'));
  END IF;
END $$;

-- Per-org toggle + cache for the AI routing feature, alongside the org's other
-- CRM settings (crm_settings.config jsonb already holds default_owner_id and
-- the round-robin cursor — ai_routing_enabled lives there too, no new table).

NOTIFY pgrst, 'reload schema';
