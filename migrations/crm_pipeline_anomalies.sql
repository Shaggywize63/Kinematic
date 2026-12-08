-- Module 7 of 9 (AI lead-management rollout): pipeline anomaly detection.
--
-- Unlike Modules 1-6 (all scoped to one lead), this one looks at the org's
-- WHOLE pipeline on a periodic sweep and flags when something that is
-- normally stable moves well outside this org's own recent baseline:
--   - lead_volume_drop   — new-lead pace this week vs. the prior few weeks
--   - win_rate_drop      — win rate over the last ~2 weeks vs. the last ~2 months
--   - stage_bottleneck   — a pipeline stage now holding open deals stuck
--                           well past that stage's own historical dwell time
-- All three are pure stats (see pipelineAnomaly.service.ts) — no LLM call,
-- same reasoning as Module 1/3: a time-series comparison against an org's
-- own history doesn't need one.
--
-- One row per detected anomaly. A sweep tick that still sees the SAME
-- condition (same org/kind/scope) refreshes the existing unacknowledged row
-- in place instead of duplicating it; acknowledging is a human "seen it,
-- handling it" (mirrors Module 6) — there is no auto-resolve, so a
-- genuinely new occurrence after an acknowledge gets its own row.
--
-- Additive only. Safe to apply with traffic running.

BEGIN;

CREATE TABLE IF NOT EXISTS public.crm_pipeline_anomalies (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL,
  client_id        uuid,
  kind             text NOT NULL,
  severity         text NOT NULL,
  metric_value     numeric,
  baseline_value   numeric,
  scope            jsonb NOT NULL DEFAULT '{}'::jsonb,   -- e.g. {"stage_id": "...", "stage_name": "Negotiation"}
  reason           text NOT NULL,
  window_start     date,
  window_end       date,
  detected_at      timestamptz NOT NULL DEFAULT now(),
  acknowledged_at  timestamptz,
  acknowledged_by  uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'crm_pipeline_anomalies_kind_check'
  ) THEN
    ALTER TABLE public.crm_pipeline_anomalies
      ADD CONSTRAINT crm_pipeline_anomalies_kind_check
      CHECK (kind IN ('lead_volume_drop', 'win_rate_drop', 'stage_bottleneck'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'crm_pipeline_anomalies_severity_check'
  ) THEN
    ALTER TABLE public.crm_pipeline_anomalies
      ADD CONSTRAINT crm_pipeline_anomalies_severity_check
      CHECK (severity IN ('low', 'medium', 'high'));
  END IF;
END $$;

ALTER TABLE public.crm_pipeline_anomalies ENABLE ROW LEVEL SECURITY;

-- Dashboard "active anomalies" feed, and the sweep's own dedupe lookup
-- (is there already an unacknowledged row for this org+kind to refresh).
CREATE INDEX IF NOT EXISTS crm_pipeline_anomalies_active_idx
  ON public.crm_pipeline_anomalies (org_id, kind)
  WHERE acknowledged_at IS NULL;

NOTIFY pgrst, 'reload schema';

COMMIT;
