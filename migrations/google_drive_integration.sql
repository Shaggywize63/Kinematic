-- Google Drive attach/browse (App Integrations & Marketplace plan). Per-user
-- OAuth connection, separate from user_google_integrations (Calendar) and
-- user_gmail_integrations (Gmail) — same pattern as those two: one row per
-- user, same GOOGLE_OAUTH_CLIENT_ID/SECRET app, its own narrow scope
-- (drive.file only — never the broad `drive`/`drive.readonly` scopes, so the
-- app only ever sees files the user explicitly picks via the Google Picker,
-- not their whole Drive). Additive + idempotent.

CREATE TABLE IF NOT EXISTS public.user_google_drive_integrations (
  user_id          uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  org_id           uuid NOT NULL,
  google_email     text NOT NULL,
  access_token     text NOT NULL,
  refresh_token    text NOT NULL,
  token_expires_at timestamptz NOT NULL,
  scopes           text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.user_google_drive_integrations ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS user_google_drive_integrations_org_id_idx
  ON public.user_google_drive_integrations (org_id);

-- Files a rep has attached to a lead / contact / deal / account, picked via
-- the Google Picker (so the app never lists or browses the user's whole
-- Drive server-side — only what the Picker returns is persisted here).
CREATE TABLE IF NOT EXISTS public.crm_drive_attachments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL,
  client_id       uuid,
  entity_type     text NOT NULL CHECK (entity_type IN ('lead','contact','deal','account')),
  entity_id       uuid NOT NULL,
  drive_file_id   text NOT NULL,
  name            text NOT NULL,
  mime_type       text,
  icon_url        text,
  web_view_link   text NOT NULL,
  thumbnail_link  text,
  created_by      uuid REFERENCES public.users(id),
  created_at      timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.crm_drive_attachments ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS crm_drive_attachments_entity_idx
  ON public.crm_drive_attachments (org_id, entity_type, entity_id);

-- NOTIFY pgrst, 'reload schema';
