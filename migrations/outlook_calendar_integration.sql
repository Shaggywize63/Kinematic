-- Outlook Calendar two-way sync — foundation (Phase 1 of the App Integrations
-- & Marketplace plan). Mirrors user_google_integrations' shape 1:1 so
-- outlookCalendar.service.ts can mirror googleCalendar.service.ts 1:1; see
-- src/services/integrations/googleCalendar.service.ts for the pattern this
-- copies. Additive + idempotent. Apply to every Supabase project the backend
-- serves (default/Tata + kinematic), then NOTIFY pgrst to reload the schema.
--
-- NOTE: user_google_integrations itself has no committed CREATE TABLE in this
-- repo (it predates the migrations/ convention here) — this file is modelled
-- on its columns as read from googleCalendar.service.ts's IntegrationRow
-- interface and insert/update calls, not from a prior migration. Verify the
-- shape matches live (`GET /rest/v1/user_google_integrations?limit=1`) before
-- relying on the two tables being structurally identical.

CREATE TABLE IF NOT EXISTS public.user_microsoft_integrations (
  user_id          uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  org_id           uuid NOT NULL,
  microsoft_email  text NOT NULL,
  access_token     text NOT NULL,
  refresh_token    text NOT NULL,
  token_expires_at timestamptz NOT NULL,
  scopes           text,
  calendar_id      text NOT NULL DEFAULT 'primary',
  graph_user_id    text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.user_microsoft_integrations ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS user_microsoft_integrations_org_id_idx
  ON public.user_microsoft_integrations (org_id);

-- Dedup key for the pull side (Outlook event → crm_activities), mirroring
-- crm_activities.google_event_id.
ALTER TABLE public.crm_activities
  ADD COLUMN IF NOT EXISTS outlook_event_id text;

CREATE INDEX IF NOT EXISTS crm_activities_outlook_event_id_idx
  ON public.crm_activities (org_id, outlook_event_id)
  WHERE outlook_event_id IS NOT NULL;

-- NOTIFY pgrst, 'reload schema';
