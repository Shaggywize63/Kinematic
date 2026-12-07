-- Gmail sync (Phase 3 of the app-integrations plan): per-user Gmail OAuth
-- tokens + the dedup column Gmail-sourced activities are matched on.
--
-- Mirrors outlook_calendar_integration.sql's caveat: user_google_integrations
-- (the existing Calendar table) has no committed CREATE TABLE in this repo
-- either (grepped, only an ENABLE ROW LEVEL SECURITY reference turned up in
-- migration_security_advisor_hardening.sql), so this is modelled on
-- googleCalendar.service.ts's shape, not copied from an authoritative DDL.
-- NOT yet applied to live RDS (Kinematic or Tata) — run via the Fargate
-- one-off-task pattern in CLAUDE.md before Gmail sync can actually connect.
--
-- Deliberately a SEPARATE table from user_google_integrations even though
-- both are Google OAuth: Gmail requests different scopes (gmail.readonly +
-- gmail.metadata, not calendar.events) that a rep's existing Calendar grant
-- does not carry, so Gmail needs its own token row and its own connect /
-- disconnect, independent of whether that rep has Calendar connected.

CREATE TABLE IF NOT EXISTS public.user_gmail_integrations (
  user_id          uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  org_id           uuid NOT NULL,
  gmail_email      text NOT NULL,
  access_token     text NOT NULL,
  refresh_token    text NOT NULL,
  token_expires_at timestamptz NOT NULL,
  scopes           text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.user_gmail_integrations ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS user_gmail_integrations_org_id_idx
  ON public.user_gmail_integrations (org_id);

-- Dedup key for Gmail-sourced activities: one crm_activities row per Gmail
-- THREAD (not per message) — mirrors google_event_id / outlook_event_id.
ALTER TABLE public.crm_activities ADD COLUMN IF NOT EXISTS gmail_thread_id text;

CREATE INDEX IF NOT EXISTS crm_activities_gmail_thread_id_idx
  ON public.crm_activities (org_id, gmail_thread_id)
  WHERE gmail_thread_id IS NOT NULL;

-- NOTIFY pgrst, 'reload schema';
