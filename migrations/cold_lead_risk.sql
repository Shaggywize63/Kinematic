-- Module 3: cold-lead / ghosting prediction.
-- Stores a periodically-recomputed risk score on each open lead so the
-- dashboard can sort/filter by it without an AI call per page view.
ALTER TABLE crm_leads
  ADD COLUMN IF NOT EXISTS ghost_risk_score smallint,
  ADD COLUMN IF NOT EXISTS ghost_risk_reason text,
  ADD COLUMN IF NOT EXISTS ghost_risk_updated_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'crm_leads_ghost_risk_score_check'
  ) THEN
    ALTER TABLE crm_leads
      ADD CONSTRAINT crm_leads_ghost_risk_score_check
      CHECK (ghost_risk_score IS NULL OR (ghost_risk_score >= 0 AND ghost_risk_score <= 100));
  END IF;
END $$;

-- Lets the lead list / risk digest sort the highest-risk open leads first
-- without a sequential scan.
CREATE INDEX IF NOT EXISTS idx_crm_leads_ghost_risk_score
  ON crm_leads (org_id, ghost_risk_score DESC)
  WHERE ghost_risk_score IS NOT NULL;

NOTIFY pgrst, 'reload schema';
