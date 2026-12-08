-- Module 6 of 9 (AI lead-management rollout): sentiment-triggered escalation.
--
-- Every inbound WhatsApp reply and every lead note/update gets a one-shot
-- LLM sentiment read (negative / neutral / positive + a 0-100 strength +
-- a one-line reason). Persisted on every successful check so the dashboard
-- always shows the latest read; a negative read above threshold also sets
-- last_escalated_at and notifies/tasks the lead's manager — but only once
-- per cooldown window (see sentimentEscalation.service.ts), so one upset
-- customer sending five messages in a row doesn't spam five escalations.
--
-- escalation_acknowledged_at is a manager's "seen it, handling it" — it
-- does not clear sentiment_label/last_escalated_at, so a later, *newer*
-- escalation (last_escalated_at advances again) still surfaces even if an
-- older one on the same lead was acknowledged.
--
-- Additive only. Safe to apply with traffic running.

BEGIN;

ALTER TABLE public.crm_leads
  ADD COLUMN IF NOT EXISTS sentiment_label text,              -- negative | neutral | positive
  ADD COLUMN IF NOT EXISTS sentiment_score smallint,          -- 0-100, strength of that label
  ADD COLUMN IF NOT EXISTS sentiment_reason text,
  ADD COLUMN IF NOT EXISTS sentiment_updated_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_escalated_at timestamptz,
  ADD COLUMN IF NOT EXISTS escalation_acknowledged_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'crm_leads_sentiment_label_check'
  ) THEN
    ALTER TABLE public.crm_leads
      ADD CONSTRAINT crm_leads_sentiment_label_check
      CHECK (sentiment_label IS NULL OR sentiment_label IN ('negative', 'neutral', 'positive'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'crm_leads_sentiment_score_check'
  ) THEN
    ALTER TABLE public.crm_leads
      ADD CONSTRAINT crm_leads_sentiment_score_check
      CHECK (sentiment_score IS NULL OR (sentiment_score >= 0 AND sentiment_score <= 100));
  END IF;
END $$;

-- Dashboard "needs attention" list: escalated and not (yet, or still) acknowledged.
CREATE INDEX IF NOT EXISTS crm_leads_needs_escalation_idx
  ON public.crm_leads (org_id, client_id)
  WHERE last_escalated_at IS NOT NULL
    AND (escalation_acknowledged_at IS NULL OR escalation_acknowledged_at < last_escalated_at);

NOTIFY pgrst, 'reload schema';

COMMIT;
