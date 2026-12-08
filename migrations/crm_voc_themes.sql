-- Module 9 of 9 (AI lead-management rollout): voice-of-customer trend mining.
--
-- A periodic sweep reads a window of recent lead/activity text per
-- (org, client) -- lead requirement/notes, rep call/WhatsApp notes and
-- outcomes -- and ONE LLM call per (org, client) surfaces the recurring
-- THEMES customers are raising (an objection, a feature request, a
-- complaint, praise), each with a sentiment, an estimated mention count,
-- and up to 2 verbatim quotes. Trend ('up'/'down'/'flat'/'new') is computed
-- against the immediately-prior period's same-label theme for that
-- (org, client) -- exact label match, nothing fuzzier.
--
-- This is a read-only insights feed, not an actionable alert like Modules
-- 6/7 -- there's nothing to acknowledge, so no notification-catalog entry
-- and no "resolved" state; each sweep just inserts a fresh snapshot for
-- its own period.
--
-- Additive only. Safe to apply with traffic running.

BEGIN;

CREATE TABLE IF NOT EXISTS public.crm_voc_themes (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         uuid NOT NULL,
  client_id      uuid,
  period_start   timestamptz NOT NULL,
  period_end     timestamptz NOT NULL,
  label          text NOT NULL,
  description    text NOT NULL,
  sentiment      text NOT NULL DEFAULT 'neutral',
  mention_count  smallint NOT NULL DEFAULT 1,
  sample_quotes  jsonb NOT NULL DEFAULT '[]'::jsonb,
  trend          text NOT NULL DEFAULT 'new',
  created_at     timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_voc_themes_sentiment_check') THEN
    ALTER TABLE public.crm_voc_themes
      ADD CONSTRAINT crm_voc_themes_sentiment_check
      CHECK (sentiment IN ('positive', 'negative', 'neutral'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_voc_themes_trend_check') THEN
    ALTER TABLE public.crm_voc_themes
      ADD CONSTRAINT crm_voc_themes_trend_check
      CHECK (trend IN ('up', 'down', 'flat', 'new'));
  END IF;
END $$;

ALTER TABLE public.crm_voc_themes ENABLE ROW LEVEL SECURITY;

-- The dashboard's "latest period for this org" lookup.
CREATE INDEX IF NOT EXISTS crm_voc_themes_org_period_idx
  ON public.crm_voc_themes (org_id, period_end DESC);

-- The sweep's own "find the prior period's same-label theme" lookup, and
-- the dashboard's client-scoped read.
CREATE INDEX IF NOT EXISTS crm_voc_themes_org_client_period_idx
  ON public.crm_voc_themes (org_id, client_id, period_end DESC);

NOTIFY pgrst, 'reload schema';

COMMIT;
