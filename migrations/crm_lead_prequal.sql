-- Module 2 of 9 (AI lead-management rollout): conversational pre-qualification bot.
--
-- An AI bot holds a short WhatsApp conversation with a lead (budget, timeline,
-- decision authority, requirement specifics) before a rep ever calls, and
-- writes a verdict + summary back onto the lead. The whole exchange lives in
-- a single `transcript` jsonb array per session — mirrors the
-- crm_web_chat_sessions pattern (small conversation, always read/written as a
-- unit, no child-message table needed).
--
-- Additive only — no existing table is touched beyond new columns on
-- crm_leads. Safe to apply with traffic running.
--
-- Apply via the same psql/Fargate pattern as other migrations in this repo.

BEGIN;

CREATE TABLE IF NOT EXISTS public.crm_lead_prequal_sessions (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id            uuid        NOT NULL REFERENCES public.organisations(id) ON DELETE CASCADE,
  lead_id           uuid        NOT NULL REFERENCES public.crm_leads(id) ON DELETE CASCADE,

  -- Denormalised from the lead at session start so an inbound webhook reply
  -- (which only has a phone number, not a lead_id) can find the active
  -- session for it with a single indexed lookup — no join back to crm_leads
  -- on every inbound message.
  phone             text        NOT NULL,

  channel           text        NOT NULL DEFAULT 'whatsapp',
  status            text        NOT NULL DEFAULT 'active',   -- active | completed | abandoned

  -- Full transcript: [{ role:'bot'|'lead', content:text, ts:iso }].
  transcript        jsonb       NOT NULL DEFAULT '[]'::jsonb,
  turns             smallint    NOT NULL DEFAULT 0,           -- lead replies seen so far (caps the bot's question budget)

  -- Set once the bot concludes (action "done"): the structured verdict this
  -- session produced. Also mirrored onto crm_leads.prequal_* below so list/
  -- detail views don't need to join this table.
  qualification     jsonb,

  started_at        timestamptz NOT NULL DEFAULT now(),
  completed_at      timestamptz,
  last_message_at   timestamptz NOT NULL DEFAULT now(),
  created_at        timestamptz NOT NULL DEFAULT now()
);

-- Inbound-webhook lookup: "is there an active pre-qual conversation with this
-- phone number, in this org?" — the hot path, hit on every inbound WhatsApp
-- message, so it must be a single indexed equality lookup.
CREATE INDEX IF NOT EXISTS crm_lead_prequal_sessions_org_phone_active_idx
  ON public.crm_lead_prequal_sessions (org_id, phone)
  WHERE status = 'active';

-- At most one ACTIVE session per lead — starting a new one while another is
-- in flight is a bug (or a double-click), not a valid state.
CREATE UNIQUE INDEX IF NOT EXISTS crm_lead_prequal_sessions_one_active_idx
  ON public.crm_lead_prequal_sessions (lead_id)
  WHERE status = 'active';

-- Lead detail panel: latest session (any status) for this lead.
CREATE INDEX IF NOT EXISTS crm_lead_prequal_sessions_lead_idx
  ON public.crm_lead_prequal_sessions (lead_id, created_at DESC);

-- Abandon-sweep cron: active sessions ordered by staleness.
CREATE INDEX IF NOT EXISTS crm_lead_prequal_sessions_active_stale_idx
  ON public.crm_lead_prequal_sessions (last_message_at)
  WHERE status = 'active';

ALTER TABLE public.crm_leads
  ADD COLUMN IF NOT EXISTS prequal_status text,       -- qualified | unqualified | needs_follow_up | null (never run / in progress)
  ADD COLUMN IF NOT EXISTS prequal_summary text,
  ADD COLUMN IF NOT EXISTS prequal_score smallint,
  ADD COLUMN IF NOT EXISTS prequal_updated_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'crm_leads_prequal_score_check'
  ) THEN
    ALTER TABLE public.crm_leads
      ADD CONSTRAINT crm_leads_prequal_score_check
      CHECK (prequal_score IS NULL OR (prequal_score >= 0 AND prequal_score <= 100));
  END IF;
END $$;

-- Defense-in-depth: enable RLS, same shape as crm_web_chat_sessions — the
-- backend uses the service_role key (bypasses RLS) for all access; this
-- table is only written by the webhook + manual-start route and read by
-- authenticated dashboard routes, both server-side, so there is no anon-key
-- surface.
ALTER TABLE public.crm_lead_prequal_sessions ENABLE ROW LEVEL SECURITY;

-- Helper (idempotent — matches security_enable_rls_on_core_tables.sql / the
-- crm_web_chat_sessions migration). Ensures the org-read policy below can be
-- created even if that migration hasn't run.
CREATE OR REPLACE FUNCTION public.current_org_id() RETURNS uuid
LANGUAGE sql STABLE AS $fn$
  SELECT NULLIF(current_setting('request.jwt.claims', true)::jsonb ->> 'org_id', '')::uuid;
$fn$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'crm_lead_prequal_sessions'
      AND policyname = 'crm_lead_prequal_sessions_service_all'
  ) THEN
    CREATE POLICY crm_lead_prequal_sessions_service_all
      ON public.crm_lead_prequal_sessions
      FOR ALL TO service_role
      USING (true) WITH CHECK (true);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'crm_lead_prequal_sessions'
      AND policyname = 'crm_lead_prequal_sessions_org_read'
  ) THEN
    CREATE POLICY crm_lead_prequal_sessions_org_read
      ON public.crm_lead_prequal_sessions
      FOR SELECT TO authenticated
      USING (org_id = public.current_org_id());
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
