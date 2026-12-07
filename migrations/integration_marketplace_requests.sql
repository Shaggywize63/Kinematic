-- Integration marketplace — "request this" interest capture. The dashboard's
-- Marketplace page lists working integrations alongside a broader catalogue of
-- not-yet-built ones (Slack, WhatsApp Business, Zoom, Razorpay, Tally,
-- QuickBooks, Google Drive, Dropbox, DocuSign, Zapier, Make); clicking
-- "Request this" on one of those writes a row here instead of doing nothing,
-- so which integrations clients actually want is a real, queryable signal
-- rather than only ever guessed at. Additive + idempotent. Apply to every
-- project the backend serves (default/Tata + kinematic), then NOTIFY pgrst
-- to reload the schema.

CREATE TABLE IF NOT EXISTS public.crm_integration_requests (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL,
  client_id       uuid,
  provider_key    text NOT NULL,
  provider_label  text NOT NULL,
  requested_by    uuid REFERENCES public.users(id) ON DELETE SET NULL,
  note            text,
  created_at      timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.crm_integration_requests ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS crm_integration_requests_org_idx
  ON public.crm_integration_requests (org_id, provider_key);

-- NOTIFY pgrst, 'reload schema';
