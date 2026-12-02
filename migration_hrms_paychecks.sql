-- ─────────────────────────────────────────────────────────────────────────────
-- HRMS phase 20: PAY-RUN CHECKS — the reviews.
--
-- The checks themselves store NOTHING. They are a read over the pay run, the previous month's run, the employees and
-- the F&F cases; asking for them twice costs two reads and changes nothing. There is deliberately no table of
-- findings: a finding that was cached could disagree with the payslip it is about, and a stale warning about
-- somebody's pay is worse than no warning.
--
-- What does need storing is the one human act: "I looked at this finding, and here is why it is fine."
--
-- THE SIGNATURE IS THE WHOLE POINT OF THIS TABLE. A review is bound to the exact figures the finding rested on. When
-- a run is recomputed and those figures move, the stored signature no longer matches and the review STOPS COUNTING —
-- it is shown as stale, with both signatures, and whoever is freezing the run has to look again. Without that, a
-- recompute would quietly inherit "somebody checked this" for a number nobody checked, which is the exact failure
-- these checks exist to prevent.
--
-- A NOTE IS REQUIRED, by CHECK as well as by the service. "Reviewed" with no reason is indistinguishable from a
-- click, and the point of the record is that a later reader — an auditor, the next payroll person, the same person in
-- six months — can see why a finding was accepted.
--
-- ON DELETE CASCADE from the run: a run that is deleted takes its reviews with it. They are about that run's figures
-- and mean nothing without it. (The run's own audit trail keeps the line that says a review happened.)
--
-- Run AFTER migration_hrms_payroll.sql. Independent of the other phases.
--
-- Target: the Kinematic database (`kinematic` on RDS kinematic-mumbai-test). NOT applied to Tata unless asked.
-- ADDITIVE and IDEMPOTENT.
-- Tenancy: as every other HRMS table. org_id + client_id (HRMS writes client_id NULL), RLS ENABLED with NO policies,
-- anon / authenticated revoked, only the backend's service role reaches it.
-- ─────────────────────────────────────────────────────────────────────────────

DO $$
BEGIN
  IF to_regclass('public.hrms_pay_runs') IS NULL THEN
    RAISE EXCEPTION 'migration_hrms_payroll.sql must be applied before migration_hrms_paychecks.sql';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.hrms_paycheck_reviews (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL,
  client_id  uuid,
  run_id     uuid NOT NULL REFERENCES public.hrms_pay_runs(id) ON DELETE CASCADE,
  -- The engine's stable finding id: the check kind plus who it is about (e.g. `net_swing:<employee uuid>`), so the
  -- same finding is recognisable across recomputes. Not a uuid, by design.
  finding_id text NOT NULL,
  -- The figures the review was given for. A review only counts while this matches the finding as it stands.
  signature  text NOT NULL,
  state      text NOT NULL DEFAULT 'reviewed',
  kind       text NOT NULL,
  severity   text NOT NULL,
  note       text NOT NULL,
  by_name    text NOT NULL DEFAULT '',
  at         timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_pcr_finding_chk  CHECK (char_length(finding_id) BETWEEN 1 AND 200),
  CONSTRAINT hrms_pcr_sig_chk      CHECK (char_length(signature) BETWEEN 1 AND 500),
  CONSTRAINT hrms_pcr_state_chk    CHECK (state IN ('reviewed')),
  CONSTRAINT hrms_pcr_kind_chk     CHECK (kind IN ('net_swing', 'headcount', 'duplicate_bank', 'status_pay', 'invalid_pay', 'min_wage', 'pf_base', 'esi_base', 'missing_bank', 'missing_uan')),
  CONSTRAINT hrms_pcr_sev_chk      CHECK (severity IN ('high', 'warning', 'info')),
  -- A reason, not a click.
  CONSTRAINT hrms_pcr_note_chk     CHECK (char_length(btrim(note)) BETWEEN 1 AND 1000)
);

-- One review per finding per run: marking the same finding again replaces the reason rather than stacking up.
CREATE UNIQUE INDEX IF NOT EXISTS hrms_pcr_run_finding_uq ON public.hrms_paycheck_reviews (run_id, finding_id);
CREATE INDEX        IF NOT EXISTS hrms_pcr_org_idx        ON public.hrms_paycheck_reviews (org_id, run_id);

ALTER TABLE public.hrms_paycheck_reviews ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN REVOKE ALL ON public.hrms_paycheck_reviews FROM anon; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN REVOKE ALL ON public.hrms_paycheck_reviews FROM authenticated; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN GRANT ALL ON public.hrms_paycheck_reviews TO service_role; END IF;
END $$;

NOTIFY pgrst, 'reload schema';
