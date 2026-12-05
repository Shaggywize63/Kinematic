-- ─────────────────────────────────────────────────────────────────────────────
-- HRMS phase 24: SAVED PAYROLL SCENARIOS ("what if we did this?").
--
-- A scenario asks a question of the payroll engine — "what does a 12% increment for the Pune field team cost?",
-- "what happens to our ESI bill if the ceiling moves to 25,000?" — and gets back employer cost, staff take-home,
-- who crosses an ESI threshold, and which minimum-wage checks start failing.
--
-- WHAT THIS TABLE STORES, AND WHAT IT DELIBERATELY DOES NOT.
--
--   It stores THE QUESTION (the scenario `input`) and nothing else. It does NOT store the answer.
--
-- That is the whole design, and it is not laziness. A stored answer is a lie with a timestamp on it: staff join and
-- leave, CTCs change, a statutory rate is revised, attendance for the month fills in. A number computed in March
-- and read in June would describe a company that no longer exists, while looking exactly as authoritative as a
-- fresh one. So the figures are DERIVED ON READ from the live payroll data every single time the scenario is
-- opened, exactly as the incentive module derives a day's figure from won deals rather than accruing it. Reopening
-- a saved scenario next quarter re-asks the question of the company as it stands then — which is the only reading
-- that could ever be acted on.
--
-- NOTHING HERE EVER TOUCHES REAL PAY. A scenario is computed against a deep copy of the payroll inputs
-- (`cleanCopy` in simulateEngine.ts), and a statutory scenario — "what if the PF ceiling were 25,000?" — changes no
-- data at all: the hypothetical ceiling is passed to the engine as a parameter for that one computation. It is NOT
-- written to the rules tables, and `buildEcr` (the statutory filing) was deliberately left with no ceiling
-- parameter, so a hypothetical cannot reach a return filed with the authorities.
--
-- Tenancy: org_id + client_id (HRMS only ever writes client_id NULL), RLS ENABLED with NO policies, anon /
-- authenticated revoked, only the backend's service role reaches this.
--
-- Run AFTER migration_hrms_core.sql. Independent of the other phases.
-- ─────────────────────────────────────────────────────────────────────────────

DO $$
BEGIN
  IF to_regclass('public.hrms_employees') IS NULL THEN
    RAISE EXCEPTION 'migration_hrms_core.sql must be applied before migration_hrms_simulate.sql';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.hrms_sim_scenarios (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL,
  client_id   uuid,
  name        text NOT NULL,
  -- Why this scenario was worth saving. Free text, for whoever opens it next quarter.
  note        text,
  -- THE QUESTION, not the answer. One of the four shapes in simulateEngine.ts (ScenarioInput):
  --   {"type":"increment","percent":12,"scope":"department","scopeValue":"<uuid>","fromMonth":"2026-04"}
  --   {"type":"hiring","count":5,"designationId":"<uuid>","annualCtc":480000,"locationId":"<uuid>",
  --    "structureId":"<uuid>","fromMonth":"2026-04"}
  --   {"type":"structure","structureId":"<uuid>","basicPct":50,"pfOnActual":true,"fromMonth":"2026-04"}
  --   {"type":"statutory","rule":"pf_ceiling","value":25000,"fromMonth":"2026-04"}
  -- The service re-validates the whole shape against live data on every read, because a scenario saved in March can
  -- name a location or structure that has since been deleted.
  input       jsonb NOT NULL,
  created_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- The four types the engine knows. A fifth would need engine code, so the database refuses it rather than storing a
-- row that every read then fails on.
ALTER TABLE public.hrms_sim_scenarios
  DROP CONSTRAINT IF EXISTS hrms_sim_type_chk;
ALTER TABLE public.hrms_sim_scenarios
  ADD CONSTRAINT hrms_sim_type_chk
  CHECK (input->>'type' IN ('increment', 'hiring', 'structure', 'statutory'));

-- A scenario always asks about a month.
ALTER TABLE public.hrms_sim_scenarios
  DROP CONSTRAINT IF EXISTS hrms_sim_frommonth_chk;
ALTER TABLE public.hrms_sim_scenarios
  ADD CONSTRAINT hrms_sim_frommonth_chk
  CHECK (input->>'fromMonth' ~ '^[0-9]{4}-(0[1-9]|1[0-2])$');

ALTER TABLE public.hrms_sim_scenarios
  DROP CONSTRAINT IF EXISTS hrms_sim_name_chk;
ALTER TABLE public.hrms_sim_scenarios
  ADD CONSTRAINT hrms_sim_name_chk
  CHECK (char_length(btrim(name)) BETWEEN 1 AND 120);

-- Two scenarios may not share a name within an org: the list is read by name, and two "Q1 increment" rows that
-- differ only in a percentage buried in jsonb is how somebody acts on the wrong one.
CREATE UNIQUE INDEX IF NOT EXISTS hrms_sim_org_name_uq
  ON public.hrms_sim_scenarios (org_id, lower(btrim(name)));
CREATE INDEX IF NOT EXISTS hrms_sim_org_created_idx
  ON public.hrms_sim_scenarios (org_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.hrms_sim_touch_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $fn$;

DROP TRIGGER IF EXISTS hrms_sim_touch_trg ON public.hrms_sim_scenarios;
CREATE TRIGGER hrms_sim_touch_trg
  BEFORE UPDATE ON public.hrms_sim_scenarios
  FOR EACH ROW EXECUTE FUNCTION public.hrms_sim_touch_updated_at();

COMMENT ON TABLE public.hrms_sim_scenarios IS
  'Saved payroll what-if scenarios. Stores the QUESTION (input) only — figures are derived from live payroll data on every read, never stored, so a scenario reopened later describes the company as it stands then.';
COMMENT ON COLUMN public.hrms_sim_scenarios.input IS
  'ScenarioInput (simulateEngine.ts): increment | hiring | structure | statutory. Re-validated against live data on every read.';

ALTER TABLE public.hrms_sim_scenarios ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON public.hrms_sim_scenarios FROM %I', r);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON public.hrms_sim_scenarios TO service_role;
  END IF;
END $$;

-- PostgREST caches the schema: tell it to reload.
NOTIFY pgrst, 'reload schema';
