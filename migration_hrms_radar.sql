-- ─────────────────────────────────────────────────────────────────────────────
-- HRMS phase 24: THE RULE RADAR'S ONE PIECE OF STATE.
--
-- The radar's CONTENT is not stored. Every item is derived from the effective-dated rules tables in code
-- (src/services/hrms/payroll/engine/rules.ts) and every "impact on us" figure is computed from the company's own
-- employees through the real payroll engine, on read. Storing either would mean a feed that went stale the moment
-- somebody joined, left or got a raise — and a compliance feed that is quietly out of date is worse than none.
--
-- WHAT DOES NEED STORING is the one thing a person contributes: what they have DECIDED about each item.
--
--   new             nobody has looked at it yet
--   acknowledged    somebody has read it
--   applied         the configuration has been changed to match
--   not_applicable  it does not apply to this company, and the note says why
--
-- That is a decision, so it is a row with a who and a when, not a flag. `item_key` is the engine's own item id
-- ('pf-ceiling-2026-09-17', 'lwf-maharashtra', …) — a stable key derived from the rule's effective date or state,
-- NOT a uuid, because the items themselves are not rows and a uuid would have nothing to point at.
--
-- A key that no longer matches any item is left alone rather than deleted: if a rules table is corrected and an
-- effective date moves, the record that somebody once marked the old item "applied" is still the truth about what
-- they did, and silently dropping it would erase a compliance decision.
--
-- Tenancy: org_id + client_id (HRMS only ever writes client_id NULL), RLS ENABLED with NO policies, anon /
-- authenticated revoked, only the backend's service role reaches this.
--
-- Run AFTER migration_hrms_core.sql. Independent of the other phases.
-- ─────────────────────────────────────────────────────────────────────────────

DO $$
BEGIN
  IF to_regclass('public.hrms_employees') IS NULL THEN
    RAISE EXCEPTION 'migration_hrms_core.sql must be applied before migration_hrms_radar.sql';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.hrms_radar_status (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL,
  client_id   uuid,
  -- The engine's own item id. Not a foreign key: radar items are derived in code, not rows.
  item_key    text NOT NULL,
  status      text NOT NULL DEFAULT 'new',
  -- Why. Required for not_applicable: "it does not apply to us" with no reason is the claim a regulator asks about.
  note        text,
  decided_by  uuid,
  decided_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_radar_status_chk CHECK (status IN ('new', 'acknowledged', 'applied', 'not_applicable')),
  CONSTRAINT hrms_radar_key_chk CHECK (char_length(btrim(item_key)) BETWEEN 1 AND 120),
  CONSTRAINT hrms_radar_note_chk CHECK (note IS NULL OR char_length(note) <= 2000),
  -- "Does not apply to us" must say why.
  CONSTRAINT hrms_radar_na_needs_note_chk
    CHECK (status <> 'not_applicable' OR (note IS NOT NULL AND char_length(btrim(note)) >= 3))
);

-- One decision per item per org: a second row would mean two answers to "have we applied this?".
CREATE UNIQUE INDEX IF NOT EXISTS hrms_radar_org_item_uq
  ON public.hrms_radar_status (org_id, item_key);

CREATE OR REPLACE FUNCTION public.hrms_radar_touch_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $fn$;

DROP TRIGGER IF EXISTS hrms_radar_touch_trg ON public.hrms_radar_status;
CREATE TRIGGER hrms_radar_touch_trg
  BEFORE UPDATE ON public.hrms_radar_status
  FOR EACH ROW EXECUTE FUNCTION public.hrms_radar_touch_updated_at();

COMMENT ON TABLE public.hrms_radar_status IS
  'What the company has DECIDED about each rule-radar item. The items and their impact figures are derived on read and never stored; only the decision is.';
COMMENT ON COLUMN public.hrms_radar_status.item_key IS
  'The radar engine''s own item id (e.g. pf-ceiling-2026-09-17). Not a foreign key: radar items are derived in code.';

ALTER TABLE public.hrms_radar_status ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON public.hrms_radar_status FROM %I', r);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON public.hrms_radar_status TO service_role;
  END IF;
END $$;

-- PostgREST caches the schema: tell it to reload.
NOTIFY pgrst, 'reload schema';
