-- HRMS phase 15: Workforce planning on the server — the last slice of the Talent area. It stores the headcount plan
-- (a line per department + location, with a figure per month), the planned average CTC per head by department, the
-- month in which open positions start to cost money, and the saved scenarios.
--
-- WHY THIS PHASE MATTERS BEYOND ITS OWN SCREEN. Phase 13 moved Recruitment to the server but could only HALF enforce
-- the approved-seats rule: the server counts the people already in a department and the seats other live openings hold,
-- but what the PLAN approves lived in the browser, so the caller declared it. With these tables the recruitment service
-- reads the plan itself and the rule stops being partly declarable. The note in
-- services/hrms/recruitment/engine.ts (headcountRoom) and in migration_hrms_recruitment.sql is updated in the same
-- change that makes it untrue.
--
-- The dashboard's rules (lib/hrms/hiring/store.ts + engines.ts) are reproduced by the API with the same words:
--   - a PLANNED FIGURE is a whole number from 0 to 999;
--   - a PLAN LINE is one per department + location ("The plan already has a line for this department and location."),
--     and a new line starts from the people who are there or joining, so it does not begin as a gap;
--   - AVERAGE CTC is between ₹1 lakh and ₹2 crore a year;
--   - a SCENARIO needs a name, 0..20 hires a month, 0..100% attrition and an average CTC in that same band; the three
--     starting scenarios cannot be deleted ("The three starting scenarios stay. Edit their numbers instead.").
-- The CHECK constraints and unique indexes below are the backstop for the shapes; the plain-sentence rules are applied
-- in the service so the reason is the dashboard's, unprefixed.
--
-- Seeded: the THREE STARTING SCENARIOS only (Base, Hire freeze, Aggressive growth), because they are the product's own
-- reference points rather than invented data — the same reasoning that seeds the review cycle's skeleton in phase 14
-- and nothing else. The plan itself starts empty: a headcount plan is a commitment a company makes, and inventing one
-- would put invented hiring approval in front of an administrator.
--
-- Run AFTER migration_hrms_core.sql (the department / location tables it references) -- it stops with a clear message
-- if the core migration has not been applied. Independent of the other phase migrations.
--
-- Target: the Kinematic database (`kinematic` on RDS kinematic-mumbai-test; self-hosted Supabase stack on ECS).
-- NOT applied to the Tata database -- only run there if explicitly asked.
-- Apply with the one-off Fargate pattern in CLAUDE.md ("Running SQL / migrations"): pre-check, `psql -1` (single
-- transaction), verify, then PostgREST reloads its schema from the NOTIFY at the bottom.
--
-- ADDITIVE and IDEMPOTENT: every statement is IF NOT EXISTS, CREATE OR REPLACE or a guarded DO block, so running it
-- twice is a no-op. No existing table is touched.
--
-- Tenancy: exactly as the core migration. Every row carries org_id + client_id (HRMS only writes client_id NULL), RLS
-- is ENABLED with NO policies, anon / authenticated lose their privileges, only the backend's service role uses these.

-- ── Pre-check ───────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF to_regclass('public.hrms_departments') IS NULL OR to_regclass('public.hrms_locations') IS NULL THEN
    RAISE EXCEPTION 'migration_hrms_core.sql must be applied before migration_hrms_planning.sql';
  END IF;
END $$;

-- ── Plan lines: one per department + location ─────────────────────────────────
-- The dashboard keys a line `${departmentId}|${locationId}`; here the pair itself is the key, and the API sends the
-- row's uuid. ON DELETE CASCADE from both: a plan line for a department that no longer exists plans nothing.
CREATE TABLE IF NOT EXISTS public.hrms_planning_lines (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL,
  client_id     uuid,
  department_id uuid NOT NULL REFERENCES public.hrms_departments(id) ON DELETE CASCADE,
  location_id   uuid NOT NULL REFERENCES public.hrms_locations(id) ON DELETE CASCADE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- ── Plan cells: the planned headcount for one line in one month ───────────────
-- `month` is 'YYYY-MM', as the dashboard holds it. A missing cell means "nothing planned", which is not the same as a
-- planned zero, so the row is only written when a figure has actually been set.
CREATE TABLE IF NOT EXISTS public.hrms_planning_cells (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL,
  client_id  uuid,
  line_id    uuid NOT NULL REFERENCES public.hrms_planning_lines(id) ON DELETE CASCADE,
  month      text NOT NULL,
  value      integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_plan_cell_month_chk CHECK (month ~ '^[0-9]{4}-[0-9]{2}$'),
  CONSTRAINT hrms_plan_cell_value_chk CHECK (value BETWEEN 0 AND 999)
);

-- ── Planned average CTC per head, by department ───────────────────────────────
CREATE TABLE IF NOT EXISTS public.hrms_planning_avg_ctc (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL,
  client_id     uuid,
  department_id uuid NOT NULL REFERENCES public.hrms_departments(id) ON DELETE CASCADE,
  value         bigint NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_plan_avgctc_chk CHECK (value BETWEEN 100000 AND 20000000)
);

-- ── Settings: one key/value per org (today: the open-positions start month) ────
CREATE TABLE IF NOT EXISTS public.hrms_planning_settings (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL,
  client_id  uuid,
  key        text NOT NULL,
  value      text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_plan_setting_key_chk CHECK (char_length(btrim(key)) BETWEEN 1 AND 60)
);

-- ── Scenarios ─────────────────────────────────────────────────────────────────
-- built_in marks the three starting scenarios. They can be edited but not deleted, so a company always has a baseline
-- to compare against; the service refuses the delete with the dashboard's own sentence.
CREATE TABLE IF NOT EXISTS public.hrms_planning_scenarios (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL,
  client_id       uuid,
  key             text,
  name            text NOT NULL,
  built_in        boolean NOT NULL DEFAULT false,
  hires_per_month numeric(6,2) NOT NULL DEFAULT 0,
  attrition_pct   numeric(6,2) NOT NULL DEFAULT 0,
  avg_ctc         bigint NOT NULL,
  note            text NOT NULL DEFAULT '',
  sort            integer NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_plan_scn_name_chk      CHECK (char_length(btrim(name)) BETWEEN 1 AND 160),
  CONSTRAINT hrms_plan_scn_hires_chk     CHECK (hires_per_month BETWEEN 0 AND 20),
  CONSTRAINT hrms_plan_scn_attrition_chk CHECK (attrition_pct BETWEEN 0 AND 100),
  CONSTRAINT hrms_plan_scn_ctc_chk       CHECK (avg_ctc BETWEEN 100000 AND 20000000)
);

-- ── Activity log ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.hrms_planning_log (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id    uuid NOT NULL,
  client_id uuid,
  at        timestamptz NOT NULL DEFAULT now(),
  by_name   text NOT NULL DEFAULT '',
  action    text NOT NULL,
  detail    text,
  CONSTRAINT hrms_plan_log_action_chk CHECK (char_length(action) BETWEEN 1 AND 120)
);

-- ── Indexes / uniques ────────────────────────────────────────────────────────
CREATE UNIQUE INDEX IF NOT EXISTS hrms_plan_line_org_dep_loc_uq ON public.hrms_planning_lines (org_id, department_id, location_id);
CREATE INDEX        IF NOT EXISTS hrms_plan_line_org_idx        ON public.hrms_planning_lines (org_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS hrms_plan_cell_line_month_uq  ON public.hrms_planning_cells (line_id, month);
CREATE INDEX        IF NOT EXISTS hrms_plan_cell_org_idx        ON public.hrms_planning_cells (org_id, month);
CREATE UNIQUE INDEX IF NOT EXISTS hrms_plan_avgctc_org_dep_uq   ON public.hrms_planning_avg_ctc (org_id, department_id);
CREATE UNIQUE INDEX IF NOT EXISTS hrms_plan_setting_org_key_uq  ON public.hrms_planning_settings (org_id, lower(btrim(key)));
CREATE UNIQUE INDEX IF NOT EXISTS hrms_plan_scn_org_key_uq      ON public.hrms_planning_scenarios (org_id, key) WHERE key IS NOT NULL;
CREATE INDEX        IF NOT EXISTS hrms_plan_scn_org_idx         ON public.hrms_planning_scenarios (org_id, sort, created_at);
CREATE INDEX        IF NOT EXISTS hrms_plan_log_org_at_idx      ON public.hrms_planning_log (org_id, at DESC);

-- ── Row-level security: on, no policies; only the service role reaches these tables ──
ALTER TABLE public.hrms_planning_lines     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_planning_cells     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_planning_avg_ctc   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_planning_settings  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_planning_scenarios ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_planning_log       ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'hrms_planning_lines', 'hrms_planning_cells', 'hrms_planning_avg_ctc', 'hrms_planning_settings',
    'hrms_planning_scenarios', 'hrms_planning_log'
  ] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON public.%I FROM anon', t); END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE format('REVOKE ALL ON public.%I FROM authenticated', t); END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN EXECUTE format('GRANT ALL ON public.%I TO service_role', t); END IF;
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
