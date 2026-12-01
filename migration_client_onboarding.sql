-- Client onboarding — one row per client, holding where they are in the KINI-led setup.
--
-- The wizard asks a new client a handful of questions (only about the modules the operator activated)
-- and turns the answers into real configuration: users, a lead form, field activities and forms,
-- attendance rules, an expense policy, a dashboard. This table is the memory of that conversation:
--
--   answers  what the client said, step by step, so they can stop and pick up again on any device
--   applied  a ledger of the setup jobs that have ALREADY run (job id -> result). Applying is a series
--            of ordinary API calls made by the browser; if it closes half-way, the next run reads this
--            ledger and skips what is done instead of creating a second pipeline or a duplicate form.
--
-- A client with NO row is simply not being onboarded — every existing client stays exactly as it was.
-- A row appears when the operator starts onboarding from Client Management, or a new client is created.
--
-- Additive and idempotent. Kinematic project only (the boot runner targets it explicitly).

BEGIN;

CREATE TABLE IF NOT EXISTS client_onboarding (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id     uuid NOT NULL,
  org_id        uuid NOT NULL,
  status        text NOT NULL DEFAULT 'pending',
  current_step  text,
  answers       jsonb NOT NULL DEFAULT '{}'::jsonb,
  applied       jsonb NOT NULL DEFAULT '{}'::jsonb,
  started_by    uuid,
  started_at    timestamptz,
  completed_at  timestamptz,
  skipped_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'client_onboarding_client_key') THEN
    ALTER TABLE client_onboarding ADD CONSTRAINT client_onboarding_client_key UNIQUE (client_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'client_onboarding_status_check') THEN
    ALTER TABLE client_onboarding ADD CONSTRAINT client_onboarding_status_check
      CHECK (status IN ('pending', 'in_progress', 'completed', 'skipped'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'client_onboarding_answers_object') THEN
    ALTER TABLE client_onboarding ADD CONSTRAINT client_onboarding_answers_object
      CHECK (jsonb_typeof(answers) = 'object');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'client_onboarding_applied_object') THEN
    ALTER TABLE client_onboarding ADD CONSTRAINT client_onboarding_applied_object
      CHECK (jsonb_typeof(applied) = 'object');
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_client_onboarding_org    ON client_onboarding (org_id);
CREATE INDEX IF NOT EXISTS idx_client_onboarding_status ON client_onboarding (status);

COMMIT;
