-- ─────────────────────────────────────────────────────────────────────────────
-- HRMS phase 16: CONTRACT LABOUR on the server (the workforce area's first slice).
--
-- What this slice is for: when a contractor does not pay the minimum wage, or does not deposit PF and ESI, the
-- PRINCIPAL EMPLOYER can be asked to cover it. So the module is about PROOF — the contractor's licence, the wages
-- actually paid, the challans, the registers — and about the one human act that follows: clearing or holding the
-- contractor's invoice for a month.
--
-- These are records a company must be able to produce later, to an inspector or a court. Keeping them in a browser's
-- localStorage was never right; that is what this phase changes.
--
-- Blank start, NOT a populated demo: nothing here is seeded. A contractor is a real company with a real licence
-- number, a worker is a real person, and a proof is a real document someone verified. Inventing any of them would put
-- invented compliance in front of an administrator. Live mode starts empty and the page says so; sample mode keeps its
-- generated picture.
--
-- THE ADVISORY IS THE SERVER'S. Each invoice decision stores what the checks advised at the time, so an override stays
-- visible. That figure is computed HERE, by services/hrms/contract/engine.ts, from these tables plus the core
-- employee / attendance / payslip rows and the same MIN_WAGES reference the payroll engine uses. The browser is not
-- asked for it: a caller who could declare "the checks advised clear" could skip the reason that an override demands.
--
-- Run AFTER migration_hrms_core.sql (the employee / location tables it references) -- it stops with a clear message if
-- the core migration has not been applied. Independent of the other phase migrations.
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
  IF to_regclass('public.hrms_employees') IS NULL OR to_regclass('public.hrms_locations') IS NULL THEN
    RAISE EXCEPTION 'migration_hrms_core.sql must be applied before migration_hrms_contract.sql';
  END IF;
END $$;

-- ── Contractors ───────────────────────────────────────────────────────────────
-- `state` is how the minimum wage is looked up, so it is kept on the row rather than read through the location: a
-- contractor's workers are held to the minimum of the state they work in, and a site can be moved.
-- location_id is ON DELETE SET NULL, not CASCADE: a contractor's compliance history must outlive a location record.
CREATE TABLE IF NOT EXISTS public.hrms_contract_contractors (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL,
  client_id       uuid,
  name            text NOT NULL,
  licence_no      text NOT NULL DEFAULT '',
  licence_from    date,
  licence_to      date,
  site            text NOT NULL DEFAULT '',
  location_id     uuid REFERENCES public.hrms_locations(id) ON DELETE SET NULL,
  state           text NOT NULL DEFAULT '',
  pf_code         text NOT NULL DEFAULT '',
  esi_code        text NOT NULL DEFAULT '',
  monthly_invoice bigint NOT NULL DEFAULT 0,
  contact         text NOT NULL DEFAULT '',
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_con_name_chk    CHECK (char_length(btrim(name)) BETWEEN 1 AND 160),
  CONSTRAINT hrms_con_licence_chk CHECK (licence_from IS NULL OR licence_to IS NULL OR licence_to >= licence_from),
  CONSTRAINT hrms_con_invoice_chk CHECK (monthly_invoice BETWEEN 0 AND 1000000000)
);

-- ── Workers the contractor deployed ───────────────────────────────────────────
-- The contractor's own list. A worker who is ALSO in the core HR records is an assignment instead (below), so a person
-- is never counted twice.
CREATE TABLE IF NOT EXISTS public.hrms_contract_workers (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL,
  client_id     uuid,
  contractor_id uuid NOT NULL REFERENCES public.hrms_contract_contractors(id) ON DELETE CASCADE,
  name          text NOT NULL,
  skill         text NOT NULL DEFAULT 'unskilled',
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_cw_name_chk  CHECK (char_length(btrim(name)) BETWEEN 1 AND 160),
  CONSTRAINT hrms_cw_skill_chk CHECK (skill IN ('unskilled', 'semi_skilled', 'skilled'))
);

-- ── What each worker was paid, per month ──────────────────────────────────────
-- The dashboard holds days / wagePaid as a map keyed by month; here each month is its own row, which is what makes a
-- month auditable on its own. `wage_paid` is what the WAGE PROOF shows, not what was promised.
CREATE TABLE IF NOT EXISTS public.hrms_contract_worker_months (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid NOT NULL,
  client_id  uuid,
  worker_id  uuid NOT NULL REFERENCES public.hrms_contract_workers(id) ON DELETE CASCADE,
  month      text NOT NULL,
  days       integer NOT NULL DEFAULT 0,
  wage_paid  bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_cwm_month_chk CHECK (month ~ '^[0-9]{4}-[0-9]{2}$'),
  CONSTRAINT hrms_cwm_days_chk  CHECK (days BETWEEN 0 AND 31),
  CONSTRAINT hrms_cwm_wage_chk  CHECK (wage_paid BETWEEN 0 AND 100000000)
);

-- ── Core employees assigned to a contractor ───────────────────────────────────
-- An employee whose employment type is 'contract' and who works under this contractor. Their days and wage come from
-- the core attendance and payslip rows, never from here, so there is one figure for one person.
CREATE TABLE IF NOT EXISTS public.hrms_contract_assignments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL,
  client_id     uuid,
  employee_id   uuid NOT NULL REFERENCES public.hrms_employees(id) ON DELETE CASCADE,
  contractor_id uuid NOT NULL REFERENCES public.hrms_contract_contractors(id) ON DELETE CASCADE,
  skill         text NOT NULL DEFAULT 'unskilled',
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_ca_skill_chk CHECK (skill IN ('unskilled', 'semi_skilled', 'skilled'))
);

-- ── Invoices ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.hrms_contract_invoices (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL,
  client_id     uuid,
  contractor_id uuid NOT NULL REFERENCES public.hrms_contract_contractors(id) ON DELETE CASCADE,
  month         text NOT NULL,
  amount        bigint NOT NULL DEFAULT 0,
  headcount     integer NOT NULL DEFAULT 0,
  reference     text NOT NULL DEFAULT '',
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_ci_month_chk     CHECK (month ~ '^[0-9]{4}-[0-9]{2}$'),
  CONSTRAINT hrms_ci_amount_chk    CHECK (amount BETWEEN 0 AND 1000000000),
  CONSTRAINT hrms_ci_headcount_chk CHECK (headcount BETWEEN 0 AND 500),
  CONSTRAINT hrms_ci_reference_chk CHECK (char_length(reference) <= 120)
);

-- ── Compliance proofs ─────────────────────────────────────────────────────────
-- Six per contractor per month (wage payment, PF challan, ESI challan, wage register, attendance register, licence
-- copy). A row exists only once something has happened to that proof: no row means "not received", which is the same
-- answer as status 'missing' and is why removing a file keeps the row and sets it back to 'missing'.
--
-- NO FILE BYTES HERE, only `file_name`. What the document itself is stored in is a separate decision; a row that
-- claimed to hold a challan it does not hold would be worse than no row.
CREATE TABLE IF NOT EXISTS public.hrms_contract_proofs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL,
  client_id     uuid,
  contractor_id uuid NOT NULL REFERENCES public.hrms_contract_contractors(id) ON DELETE CASCADE,
  month         text NOT NULL,
  kind          text NOT NULL,
  status        text NOT NULL DEFAULT 'missing',
  file_name     text,
  uploaded_on   date,
  verified_by   text,
  verified_on   date,
  reject_reason text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_cp_month_chk  CHECK (month ~ '^[0-9]{4}-[0-9]{2}$'),
  CONSTRAINT hrms_cp_kind_chk   CHECK (kind IN ('wage_payment', 'pf_challan', 'esi_challan', 'wage_register', 'attendance_register', 'licence_copy')),
  CONSTRAINT hrms_cp_status_chk CHECK (status IN ('received', 'missing', 'rejected')),
  CONSTRAINT hrms_cp_file_chk   CHECK (file_name IS NULL OR char_length(btrim(file_name)) BETWEEN 3 AND 120),
  CONSTRAINT hrms_cp_reason_chk CHECK (reject_reason IS NULL OR char_length(reject_reason) <= 1000)
);

-- ── The invoice decision ──────────────────────────────────────────────────────
-- One per contractor per month, and the record that matters most: a person decided to pay or to hold, with a reason,
-- and `advisory` records what the checks said at the time. The SERVER computes that advisory (see the header), so a
-- clearance against advice cannot be made to look like a routine one.
CREATE TABLE IF NOT EXISTS public.hrms_contract_decisions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL,
  client_id        uuid,
  contractor_id    uuid NOT NULL REFERENCES public.hrms_contract_contractors(id) ON DELETE CASCADE,
  month            text NOT NULL,
  decision         text NOT NULL,
  reason           text NOT NULL DEFAULT '',
  contractor_reply text,
  by_name          text NOT NULL DEFAULT '',
  on_date          date NOT NULL,
  advisory         text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_cd_month_chk    CHECK (month ~ '^[0-9]{4}-[0-9]{2}$'),
  CONSTRAINT hrms_cd_decision_chk CHECK (decision IN ('cleared', 'hold')),
  CONSTRAINT hrms_cd_advisory_chk CHECK (advisory IN ('hold', 'review', 'clear')),
  CONSTRAINT hrms_cd_reason_chk   CHECK (char_length(reason) <= 2000),
  CONSTRAINT hrms_cd_reply_chk    CHECK (contractor_reply IS NULL OR char_length(contractor_reply) <= 2000)
);

-- ── Activity log ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.hrms_contract_log (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id    uuid NOT NULL,
  client_id uuid,
  at        timestamptz NOT NULL DEFAULT now(),
  by_name   text NOT NULL DEFAULT '',
  action    text NOT NULL,
  detail    text,
  CONSTRAINT hrms_cl_action_chk CHECK (char_length(action) BETWEEN 1 AND 120)
);

-- ── Indexes / uniques ────────────────────────────────────────────────────────
CREATE INDEX IF NOT EXISTS hrms_con_org_idx              ON public.hrms_contract_contractors (org_id, client_id);
CREATE INDEX IF NOT EXISTS hrms_cw_contractor_idx        ON public.hrms_contract_workers (contractor_id);
CREATE INDEX IF NOT EXISTS hrms_cw_org_idx               ON public.hrms_contract_workers (org_id, client_id);
CREATE UNIQUE INDEX IF NOT EXISTS hrms_cwm_worker_month_uq ON public.hrms_contract_worker_months (worker_id, month);
CREATE INDEX IF NOT EXISTS hrms_cwm_org_idx              ON public.hrms_contract_worker_months (org_id, client_id);
CREATE UNIQUE INDEX IF NOT EXISTS hrms_ca_emp_uq         ON public.hrms_contract_assignments (org_id, employee_id);
CREATE INDEX IF NOT EXISTS hrms_ca_contractor_idx        ON public.hrms_contract_assignments (contractor_id);
CREATE UNIQUE INDEX IF NOT EXISTS hrms_ci_contractor_month_uq ON public.hrms_contract_invoices (org_id, contractor_id, month);
CREATE UNIQUE INDEX IF NOT EXISTS hrms_cp_con_month_kind_uq   ON public.hrms_contract_proofs (org_id, contractor_id, month, kind);
CREATE UNIQUE INDEX IF NOT EXISTS hrms_cd_contractor_month_uq ON public.hrms_contract_decisions (org_id, contractor_id, month);
CREATE INDEX IF NOT EXISTS hrms_cl_org_at_idx            ON public.hrms_contract_log (org_id, at DESC);

-- ── Row-level security: on, no policies; only the service role reaches these tables ──
ALTER TABLE public.hrms_contract_contractors   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_contract_workers       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_contract_worker_months ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_contract_assignments   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_contract_invoices      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_contract_proofs        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_contract_decisions     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_contract_log           ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'hrms_contract_contractors', 'hrms_contract_workers', 'hrms_contract_worker_months',
    'hrms_contract_assignments', 'hrms_contract_invoices', 'hrms_contract_proofs',
    'hrms_contract_decisions', 'hrms_contract_log'
  ] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON public.%I FROM anon', t); END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE format('REVOKE ALL ON public.%I FROM authenticated', t); END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN EXECUTE format('GRANT ALL ON public.%I TO service_role', t); END IF;
  END LOOP;
END $$;

-- ── Tell PostgREST about the new tables ──────────────────────────────────────
NOTIFY pgrst, 'reload schema';
