-- ─────────────────────────────────────────────────────────────────────────────
-- HRMS ↔ FIELD FORCE, phase 21: the bridge log.
--
-- The derivation itself needs NO new table. That is the point of the design: field force keeps its `attendance`
-- rows exactly as they are (nothing here reads or writes them except read-only), and the derived monthly figures go
-- into `hrms_attendance`, the row payroll already pays on. A third copy of a month's attendance would be a third
-- thing to go stale.
--
-- What does need a home is the DECISION. Accepting derived figures into payroll is an act with a person's name on
-- it, and the sharpest part of it is what was done with the days nobody recorded — a working day with no check-in is
-- not evidence of absence, so somebody has to say whether it becomes loss of pay, present, paid leave, a weekly off,
-- or is left out of the figures. That choice changes someone's wages, so it is written down: who accepted which
-- month for whom, what the figures came to, and what they decided about the gaps.
--
-- Run AFTER migration_hrms_core.sql. Independent of the other phases.
--
-- Target: the Kinematic database (`kinematic` on RDS kinematic-mumbai-test). NOT applied to Tata unless asked.
-- ADDITIVE and IDEMPOTENT.
-- Tenancy: as every other HRMS table. org_id + client_id (HRMS writes client_id NULL), RLS ENABLED with NO policies,
-- anon / authenticated revoked, only the backend's service role reaches it.
-- ─────────────────────────────────────────────────────────────────────────────

DO $$
BEGIN
  IF to_regclass('public.hrms_employees') IS NULL THEN
    RAISE EXCEPTION 'migration_hrms_core.sql must be applied before migration_hrms_bridge.sql';
  END IF;
  IF to_regclass('public.hrms_attendance') IS NULL THEN
    RAISE EXCEPTION 'migration_hrms_payroll.sql (hrms_attendance) must be applied before migration_hrms_bridge.sql';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.hrms_bridge_log (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id    uuid NOT NULL,
  client_id uuid,
  at        timestamptz NOT NULL DEFAULT now(),
  by_name   text NOT NULL DEFAULT '',
  action    text NOT NULL,
  detail    text,
  CONSTRAINT hrms_bl_action_chk CHECK (char_length(action) BETWEEN 1 AND 160),
  CONSTRAINT hrms_bl_detail_chk CHECK (detail IS NULL OR char_length(detail) <= 2000)
);

CREATE INDEX IF NOT EXISTS hrms_bl_org_at_idx ON public.hrms_bridge_log (org_id, at DESC);

ALTER TABLE public.hrms_bridge_log ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN REVOKE ALL ON public.hrms_bridge_log FROM anon; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN REVOKE ALL ON public.hrms_bridge_log FROM authenticated; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN GRANT ALL ON public.hrms_bridge_log TO service_role; END IF;
END $$;

NOTIFY pgrst, 'reload schema';
