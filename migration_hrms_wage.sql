-- ─────────────────────────────────────────────────────────────────────────────
-- HRMS phase 17: WAGE ACCESS on the server (the workforce area's second slice).
--
-- What this slice is: a person draws part of the salary they have already earned this month, before payday. An
-- approval creates a real ADVANCE in hrms_loans, and the next payroll run recovers it in one deduction. So this is
-- the first workforce slice that moves money.
--
-- THE AVAILABILITY MATHS IS THE SERVER'S. How much a person may draw depends on their net pay for the month, the days
-- they have actually been paid for so far, the loan and advance recoveries already due in that month's payroll, the
-- policy share, and what they have drawn already. Every one of those lives in the core tables, so the server works
-- the figure out itself and RE-WORKS IT AT THE MOMENT OF APPROVAL — a request that was fine when it was raised can
-- stop being fine by the time it is approved (a new loan, lost pay, another approval). Nothing about the amount is
-- taken from the request.
--
-- Blank start for the REQUESTS: nothing is seeded. A request is a real person asking for their own money.
-- The POLICY is created once with the product's own defaults (50% share, two requests a month, no fee, three months'
-- tenure, permanent and fixed-term staff, ₹500 minimum), because a policy has to exist before anyone can ask, and
-- these are the figures the product ships with rather than invented data.
--
-- NO BANK DETAILS HERE. Where the money is paid is the employee's bank record in the core tables, which this slice
-- only checks is present. A duplicate of it in this module would be one more place for it to go stale or leak.
--
-- Run AFTER migration_hrms_core.sql and migration_hrms_payroll.sql (the employee, attendance, pay-run and loan tables
-- it reads and writes) -- it stops with a clear message if either is missing. Independent of the other phases.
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
-- ─────────────────────────────────────────────────────────────────────────────

-- ── Pre-check ───────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF to_regclass('public.hrms_employees') IS NULL THEN
    RAISE EXCEPTION 'migration_hrms_core.sql must be applied before migration_hrms_wage.sql';
  END IF;
  IF to_regclass('public.hrms_loans') IS NULL OR to_regclass('public.hrms_attendance') IS NULL OR to_regclass('public.hrms_pay_runs') IS NULL THEN
    RAISE EXCEPTION 'migration_hrms_payroll.sql must be applied before migration_hrms_wage.sql';
  END IF;
END $$;

-- ── The policy: one row per org ───────────────────────────────────────────────
-- `eligible_types` is a jsonb array of employment types, as the dashboard holds it. The CHECKs are the same bounds the
-- dashboard's validatePolicy states in words.
CREATE TABLE IF NOT EXISTS public.hrms_wage_policy (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id               uuid NOT NULL,
  client_id            uuid,
  max_share_pct        integer NOT NULL DEFAULT 50,
  monthly_request_limit integer NOT NULL DEFAULT 2,
  fee                  integer NOT NULL DEFAULT 0,
  min_tenure_months    integer NOT NULL DEFAULT 3,
  eligible_types       jsonb NOT NULL DEFAULT '["permanent","fixed_term"]'::jsonb,
  min_amount           integer NOT NULL DEFAULT 500,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_wp_share_chk  CHECK (max_share_pct BETWEEN 1 AND 100),
  CONSTRAINT hrms_wp_limit_chk  CHECK (monthly_request_limit BETWEEN 1 AND 10),
  CONSTRAINT hrms_wp_fee_chk    CHECK (fee BETWEEN 0 AND 1000),
  CONSTRAINT hrms_wp_tenure_chk CHECK (min_tenure_months BETWEEN 0 AND 60),
  CONSTRAINT hrms_wp_min_chk    CHECK (min_amount >= 100 AND min_amount % 100 = 0),
  CONSTRAINT hrms_wp_types_chk  CHECK (jsonb_typeof(eligible_types) = 'array' AND jsonb_array_length(eligible_types) >= 1)
);

-- ── Requests ──────────────────────────────────────────────────────────────────
-- `month` is the month whose salary is being drawn from. `loan_id` is the core advance the approval created: ON DELETE
-- SET NULL, because deleting an advance should not delete the record that a person asked and was approved — the link
-- goes, the history stays.
--
-- `amount` and `fee` are whole rupees. The payslip deducts an EMI rounded to the rupee while a freeze adds the EMI as
-- stored, so a fractional advance would drift the loan balance month by month (the same reason loans.service gives).
CREATE TABLE IF NOT EXISTS public.hrms_wage_requests (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL,
  client_id    uuid,
  employee_id  uuid NOT NULL REFERENCES public.hrms_employees(id) ON DELETE CASCADE,
  month        text NOT NULL,
  amount       integer NOT NULL,
  fee          integer NOT NULL DEFAULT 0,
  status       text NOT NULL DEFAULT 'pending',
  requested_on date NOT NULL,
  note         text,
  decided_by   text,
  decided_on   date,
  reason       text,
  loan_id      uuid REFERENCES public.hrms_loans(id) ON DELETE SET NULL,
  recover_in   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_wr_month_chk     CHECK (month ~ '^[0-9]{4}-[0-9]{2}$'),
  CONSTRAINT hrms_wr_recover_chk   CHECK (recover_in IS NULL OR recover_in ~ '^[0-9]{4}-[0-9]{2}$'),
  CONSTRAINT hrms_wr_amount_chk    CHECK (amount > 0 AND amount <= 10000000),
  CONSTRAINT hrms_wr_fee_chk       CHECK (fee BETWEEN 0 AND 1000),
  CONSTRAINT hrms_wr_status_chk    CHECK (status IN ('pending', 'approved', 'declined', 'cancelled', 'settled')),
  CONSTRAINT hrms_wr_note_chk      CHECK (note IS NULL OR char_length(note) <= 1000),
  CONSTRAINT hrms_wr_reason_chk    CHECK (reason IS NULL OR char_length(reason) <= 1000),
  -- An approved request must say what it created and when it will be recovered; a decided one must say who and when.
  CONSTRAINT hrms_wr_decided_chk   CHECK (status = 'pending' OR (decided_by IS NOT NULL AND decided_on IS NOT NULL)),
  CONSTRAINT hrms_wr_recovery_chk  CHECK (status <> 'approved' OR recover_in IS NOT NULL)
);

-- ── Activity log ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.hrms_wage_log (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id    uuid NOT NULL,
  client_id uuid,
  at        timestamptz NOT NULL DEFAULT now(),
  by_name   text NOT NULL DEFAULT '',
  action    text NOT NULL,
  detail    text,
  CONSTRAINT hrms_wl_action_chk CHECK (char_length(action) BETWEEN 1 AND 120)
);

-- ── Indexes / uniques ────────────────────────────────────────────────────────
CREATE UNIQUE INDEX IF NOT EXISTS hrms_wp_org_uq        ON public.hrms_wage_policy (org_id);
CREATE INDEX        IF NOT EXISTS hrms_wr_emp_month_idx ON public.hrms_wage_requests (org_id, employee_id, month);
CREATE INDEX        IF NOT EXISTS hrms_wr_status_idx    ON public.hrms_wage_requests (org_id, status);
CREATE INDEX        IF NOT EXISTS hrms_wr_loan_idx      ON public.hrms_wage_requests (loan_id) WHERE loan_id IS NOT NULL;
CREATE INDEX        IF NOT EXISTS hrms_wl_org_at_idx    ON public.hrms_wage_log (org_id, at DESC);

-- ── Row-level security: on, no policies; only the service role reaches these tables ──
ALTER TABLE public.hrms_wage_policy   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_wage_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_wage_log      ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['hrms_wage_policy', 'hrms_wage_requests', 'hrms_wage_log'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON public.%I FROM anon', t); END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE format('REVOKE ALL ON public.%I FROM authenticated', t); END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN EXECUTE format('GRANT ALL ON public.%I TO service_role', t); END IF;
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
