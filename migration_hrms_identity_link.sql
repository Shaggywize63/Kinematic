-- ─────────────────────────────────────────────────────────────────────────────
-- HRMS ↔ FIELD FORCE: the identity link.
--
-- WHY THIS IS THE KEYSTONE. HRMS keys everything on `hrms_employees.id`; the field-force module, the mobile apps and
-- every login key on `users.id`. Nothing joined them, which made four things impossible:
--
--   1. Deriving payroll attendance from the check-ins field reps already make (they would be absent in HRMS while
--      being present in the field).
--   2. One leave balance per person instead of two.
--   3. A self-service app screen: "my payslip" cannot be answered without knowing which employee the login IS.
--   4. Paying an incentive earned in the field through the payroll that pays the person.
--
-- WHAT WAS ALREADY THERE, AND WHY IT IS NOT ENOUGH. `users.employee_id` exists as TEXT -- a human-typed employee code
-- ("EMP-0001"). It is a label, not a link: nothing constrains it, two logins can carry the same code, a typo breaks
-- it silently, and a renamed code orphans it. It stays (the apps show it, and it is the best MATCHING hint we have),
-- but the join below is on the real key.
--
-- ONE LOGIN IS ONE EMPLOYEE RECORD, enforced by a unique index rather than by hope: without it, two employee rows
-- could claim the same login and "my payslip" would have two answers.
--
-- NOTHING IS LINKED AUTOMATICALLY BY THIS MIGRATION. Matching people is a judgement call -- shared family mobiles,
-- a personal email on one side and a work email on the other, two people with the same name -- and a wrong link
-- shows one person another person's salary. So the service SUGGESTS matches (by code, then email, then mobile) and a
-- human confirms. This file only adds the column that a confirmed link is stored in.
--
-- ON DELETE SET NULL, not CASCADE: deleting a login must never delete an employment record. The person worked here.
--
-- Run AFTER migration_hrms_core.sql. Independent of the other phases.
--
-- Target: the Kinematic database (`kinematic` on RDS kinematic-mumbai-test). NOT applied to Tata unless asked.
-- ADDITIVE and IDEMPOTENT: guarded DO blocks and IF NOT EXISTS throughout; no existing column is changed and no row
-- is written.
-- ─────────────────────────────────────────────────────────────────────────────

-- ── Pre-check ───────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF to_regclass('public.hrms_employees') IS NULL THEN
    RAISE EXCEPTION 'migration_hrms_core.sql must be applied before migration_hrms_identity_link.sql';
  END IF;
  IF to_regclass('public.users') IS NULL THEN
    RAISE EXCEPTION 'this database has no public.users table, so there is nothing to link to';
  END IF;
END $$;

-- ── The link ─────────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'hrms_employees' AND column_name = 'user_id'
  ) THEN
    ALTER TABLE public.hrms_employees
      ADD COLUMN user_id uuid REFERENCES public.users(id) ON DELETE SET NULL;
  END IF;
END $$;

COMMENT ON COLUMN public.hrms_employees.user_id IS
  'The app login this employment record belongs to. Set only by a confirmed link (services/hrms/identity), never '
  'guessed: a wrong link shows one person another person''s salary. Null means "no login yet", which is normal for '
  'factory and site staff who never sign in. ON DELETE SET NULL -- deleting a login must not delete an employment '
  'record.';

-- ── One login, one employee record ───────────────────────────────────────────
-- Partial, so the many employees with no login do not collide with each other. Scoped by org for the same reason
-- every other HRMS unique is.
CREATE UNIQUE INDEX IF NOT EXISTS hrms_employees_user_uq
  ON public.hrms_employees (org_id, user_id)
  WHERE user_id IS NOT NULL AND deleted_at IS NULL;

-- The self-service path asks this question on every request: "which employee is this login?"
CREATE INDEX IF NOT EXISTS hrms_employees_user_idx
  ON public.hrms_employees (user_id)
  WHERE user_id IS NOT NULL;

NOTIFY pgrst, 'reload schema';
