-- First-class "next follow-up" on a lead, for every tenant — not the BMW-only
-- custom-field hack (leadFollowUp.service.ts kept as-is for that one client's
-- existing data; this is the general mechanism every other client gets).
--
-- `last_contacted_at` and `first_response_at` already exist on crm_leads (added
-- by an earlier migration) but nothing writes them yet — this migration only
-- adds the column that's actually missing. The write-side wiring for all three
-- lives in application code (leads.service.ts / activityTriggers.ts), not SQL.
ALTER TABLE crm_leads
  ADD COLUMN IF NOT EXISTS next_follow_up_at timestamptz;

-- Lets the lead list sort/filter "due for follow-up" without a sequential scan.
CREATE INDEX IF NOT EXISTS idx_crm_leads_next_follow_up_at
  ON crm_leads (org_id, next_follow_up_at)
  WHERE next_follow_up_at IS NOT NULL;

-- Marks the ONE auto-generated reminder activity that mirrors a lead's
-- next_follow_up_at, so setting/changing/clearing the date can find and
-- upsert its activity instead of accumulating duplicates. NULL for every
-- ordinary (manually logged) activity — including the pre-existing BMW
-- next_follow_up_date custom-field reminder, which is deliberately left
-- alone (it has its own one-shot create-time logic, not an upsert).
ALTER TABLE crm_activities
  ADD COLUMN IF NOT EXISTS follow_up_for_lead_id uuid REFERENCES public.crm_leads(id);

CREATE UNIQUE INDEX IF NOT EXISTS ux_crm_activities_follow_up_for_lead
  ON crm_activities (follow_up_for_lead_id)
  WHERE follow_up_for_lead_id IS NOT NULL;

-- One-shot dedupe stamp for the first-response SLA breach sweep
-- (firstResponseSla.service.ts) — mirrors crm_activities.reminded_at.
ALTER TABLE crm_leads
  ADD COLUMN IF NOT EXISTS sla_breach_notified_at timestamptz;

NOTIFY pgrst, 'reload schema';
