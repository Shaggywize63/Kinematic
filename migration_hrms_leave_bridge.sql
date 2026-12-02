-- ─────────────────────────────────────────────────────────────────────────────
-- HRMS phase 25: LEAVE, UNIFIED ON HRMS.
--
-- THE SITUATION THIS RESOLVES. Leave existed twice, in two systems that did not know about each other:
--
--   FIELD FORCE owns the FLOW: `leave_types`, `leave_requests`, `leave_balances`, `holidays`, keyed by `users.id`.
--     A rep applies in the app, their supervisor approves, and the balance is computed live from the requests.
--     This is what people actually use, and it works.
--   HRMS owns the ENTITLEMENT: `hrms_leave_types` + `hrms_leave_balances`, keyed by `hrms_employees.id`, with
--     accrual, carry-forward and encashment rules — and `hrms_leave_balances.taken` is what payroll's paid-leave
--     figure rests on.
--
-- So an approved leave in the app did not move the number payroll pays on. Unifying them the other way round —
-- moving the request flow into HRMS — would mean migrating live logins and a working approval chain that nobody
-- asked to have changed. So this follows phase 21's settlement for attendance exactly:
--
--   FIELD FORCE STAYS THE CAPTURE SURFACE. HRMS DERIVES WHAT PAYROLL PAYS ON. A HUMAN ACCEPTS IT.
--
-- Nothing here writes to `leave_requests`, `leave_types`, `leave_balances` or `holidays`.
--
-- ─────────────────────── WHY THE TYPE MAP IS A TABLE AND NOT A GUESS ───────────────────────
--
-- The two leave-type lists are independent. Field force may have "CL — Casual Leave, paid, quota 12"; HRMS may have
-- "EL", "SL", "LWP" with their own accrual rules. Nothing guarantees a code or a name matches, and a wrong map is
-- not a cosmetic error:
--
--   * mapping a PAID field-force type onto an UNPAID HRMS type docks somebody's wages;
--   * mapping two field-force types onto one HRMS type silently merges two entitlements;
--   * mapping onto the wrong type spends the wrong balance, and the carry-forward and encashment rules that then
--     apply are the wrong ones.
--
-- So the map is a row somebody created, per field-force leave type, and the service only ever SUGGESTS a match (by
-- code, then by name) for a human to confirm. An UNMAPPED type is never counted and never ignored: the derivation
-- surfaces its days separately and refuses to be accepted while any of them exist. "We could not work out what this
-- leave was, so we left it out" is the one outcome that must be impossible, because it is invisible in the payslip.
--
-- `hrms_leave_type_id` is nullable ON PURPOSE, and that is not the same as having no row: a row with NULL is the
-- decision "this field-force type deliberately does not map to any HRMS entitlement" (an unpaid or informal type),
-- recorded with a reason, and its days are then excluded knowingly rather than silently.
--
-- Tenancy: org_id + client_id (HRMS only ever writes client_id NULL), RLS ENABLED with NO policies, anon /
-- authenticated revoked, only the backend's service role reaches these.
--
-- Run AFTER migration_hrms_core.sql and migration_hrms_time.sql (leave types + balances).
-- ─────────────────────────────────────────────────────────────────────────────

DO $$
BEGIN
  IF to_regclass('public.hrms_employees') IS NULL THEN
    RAISE EXCEPTION 'migration_hrms_core.sql must be applied before migration_hrms_leave_bridge.sql';
  END IF;
  IF to_regclass('public.hrms_leave_types') IS NULL OR to_regclass('public.hrms_leave_balances') IS NULL THEN
    RAISE EXCEPTION 'migration_hrms_time.sql (leave types + balances) must be applied before migration_hrms_leave_bridge.sql';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.hrms_leave_type_map (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id             uuid NOT NULL,
  client_id          uuid,
  -- The field-force leave type. NOT a foreign key: `leave_types` belongs to the other module and this table must not
  -- be able to block a change there. A map row whose field-force type has gone is surfaced as stale, not enforced.
  ffm_leave_type_id  uuid NOT NULL,
  -- What it counts as in HRMS. NULL means "deliberately counts as no HRMS entitlement" — see the header.
  hrms_leave_type_id uuid REFERENCES public.hrms_leave_types(id) ON DELETE RESTRICT,
  -- Required when hrms_leave_type_id IS NULL: why this leave is not counted against any entitlement.
  excluded_reason    text,
  mapped_by          uuid,
  mapped_at          timestamptz NOT NULL DEFAULT now(),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  -- Choosing to count nothing is a decision and needs a reason; the service refuses it in the same words.
  CONSTRAINT hrms_ltm_excluded_needs_reason_chk
    CHECK (hrms_leave_type_id IS NOT NULL OR (excluded_reason IS NOT NULL AND char_length(btrim(excluded_reason)) >= 3)),
  CONSTRAINT hrms_ltm_reason_len_chk CHECK (excluded_reason IS NULL OR char_length(excluded_reason) <= 1000)
);

-- One decision per field-force type: a second row would mean two answers to "what does CL count as?".
CREATE UNIQUE INDEX IF NOT EXISTS hrms_ltm_org_ffm_uq
  ON public.hrms_leave_type_map (org_id, ffm_leave_type_id);
CREATE INDEX IF NOT EXISTS hrms_ltm_org_hrms_idx
  ON public.hrms_leave_type_map (org_id, hrms_leave_type_id);

-- ── What was accepted, and from what ────────────────────────────────────────
-- `taken` on hrms_leave_balances is the number payroll uses; this records each time it was set from field-force
-- requests, with the figure before and after. Without it, a balance that moved has no story: "did somebody edit this,
-- or did the bridge write it?" is exactly the question an employee disputing their leave will ask.
CREATE TABLE IF NOT EXISTS public.hrms_leave_bridge_log (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         uuid NOT NULL,
  client_id      uuid,
  -- The log outlives the employee record it is about.
  employee_id    uuid,
  at             timestamptz NOT NULL DEFAULT now(),
  by_name        text NOT NULL DEFAULT '',
  action         text NOT NULL,
  year           int,
  detail         text,
  CONSTRAINT hrms_lbl_action_chk CHECK (char_length(btrim(action)) BETWEEN 1 AND 60),
  CONSTRAINT hrms_lbl_year_chk   CHECK (year IS NULL OR year BETWEEN 2000 AND 2100),
  CONSTRAINT hrms_lbl_detail_chk CHECK (detail IS NULL OR char_length(detail) <= 4000)
);

CREATE INDEX IF NOT EXISTS hrms_lbl_org_at_idx   ON public.hrms_leave_bridge_log (org_id, at DESC);
CREATE INDEX IF NOT EXISTS hrms_lbl_employee_idx ON public.hrms_leave_bridge_log (employee_id, at DESC);

CREATE OR REPLACE FUNCTION public.hrms_ltm_touch_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $fn$;

DROP TRIGGER IF EXISTS hrms_ltm_touch_trg ON public.hrms_leave_type_map;
CREATE TRIGGER hrms_ltm_touch_trg
  BEFORE UPDATE ON public.hrms_leave_type_map
  FOR EACH ROW EXECUTE FUNCTION public.hrms_ltm_touch_updated_at();

COMMENT ON TABLE public.hrms_leave_type_map IS
  'What each field-force leave type counts as in HRMS. One row per field-force type, created by a human — never guessed. A NULL hrms_leave_type_id with a reason means "deliberately counts as nothing".';
COMMENT ON TABLE public.hrms_leave_bridge_log IS
  'Each time hrms_leave_balances.taken was set from field-force leave requests, with the figures before and after.';

ALTER TABLE public.hrms_leave_type_map    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_leave_bridge_log  ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  t text;
  r text;
BEGIN
  FOREACH t IN ARRAY ARRAY['hrms_leave_type_map', 'hrms_leave_bridge_log'] LOOP
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
        EXECUTE format('REVOKE ALL ON public.%I FROM %I', t, r);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      EXECUTE format('GRANT ALL ON public.%I TO service_role', t);
    END IF;
  END LOOP;
END $$;

-- PostgREST caches the schema: tell it to reload.
NOTIFY pgrst, 'reload schema';
