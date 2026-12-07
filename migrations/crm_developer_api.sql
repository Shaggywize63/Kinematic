-- "Zapier / Make" marketplace card (App Integrations & Marketplace plan):
-- not a listed native app (that needs a Zapier/Make platform submission,
-- out of scope for now) — instead a scoped API key plus outbound webhook
-- triggers the client wires into their own Zap / Scenario's
-- "Webhooks by Zapier" / "HTTP" module. Additive + idempotent.

-- One row per issued key. Only the SHA-256 hash is stored — the raw key is
-- shown to the admin exactly once, at creation (see apiKeys.service.ts).
CREATE TABLE IF NOT EXISTS public.crm_api_keys (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL,
  client_id   uuid,
  label       text NOT NULL,
  key_prefix  text NOT NULL,   -- first 12 chars, shown in the admin list so a key is recognisable without re-revealing it
  key_hash    text NOT NULL,
  created_by  uuid REFERENCES public.users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at  timestamptz
);

ALTER TABLE public.crm_api_keys ENABLE ROW LEVEL SECURITY;

CREATE UNIQUE INDEX IF NOT EXISTS crm_api_keys_hash_idx ON public.crm_api_keys (key_hash);
CREATE INDEX IF NOT EXISTS crm_api_keys_org_idx ON public.crm_api_keys (org_id) WHERE revoked_at IS NULL;

-- Outbound triggers: "when X happens in Kinematic, POST to this URL" — the
-- client pastes a Zapier "Catch Hook" / Make "Custom webhook" URL in here.
CREATE TABLE IF NOT EXISTS public.crm_webhook_subscriptions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL,
  client_id        uuid,
  label            text NOT NULL,
  event            text NOT NULL CHECK (event IN ('lead.created','deal.won')),
  target_url       text NOT NULL,
  secret           text NOT NULL,   -- HMAC-SHA256 key for the X-Kinematic-Signature header, shown once at creation
  is_active        boolean NOT NULL DEFAULT true,
  created_by       uuid REFERENCES public.users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  last_triggered_at timestamptz,
  last_status      integer,
  last_error       text
);

ALTER TABLE public.crm_webhook_subscriptions ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS crm_webhook_subscriptions_dispatch_idx
  ON public.crm_webhook_subscriptions (org_id, event) WHERE is_active;

-- NOTIFY pgrst, 'reload schema';
