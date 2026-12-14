-- Register the 27 HRMS areas as real MODULES, so Client Management can actually grant them.
--
-- THE BUG THIS FIXES. Client Management already SHOWS the HRMS areas: the dashboard's
-- `src/lib/modules.ts` lists all 27 `hrms_*` ids in five collapsible groups (HRMS, HRMS · Field
-- force, HRMS · Control & compliance, HRMS · Talent, HRMS · Workplace), and the backend already
-- enforces them per route mount (`requireHrmsModule` in src/routes/hrms.routes.ts, plus the
-- org-isolation guard in src/middleware/hrmsAccess.ts). What was missing is the row in the
-- `modules` table that the two ends meet on.
--
-- `createClient` / `updateClient` filter the requested ids against the catalogue before writing
-- `client_modules`:
--
--     const { data: validModules } = await supabaseAdmin.from('modules').select('id');
--     const validIds = new Set((validModules || []).map((m) => m.id));
--     const grantedModules = requestedModules.filter((m) => validIds.has(m));
--
-- That filter exists to stop a bad id causing an FK violation, and it is right — but it is SILENT.
-- With no `hrms_*` row in `modules`, every HRMS tick an admin set was dropped on save with no error
-- and no warning: the checkbox came back unticked and nothing said why. Verified on the live
-- Kinematic tenant on 14 Dec 2026 — `select id from modules where id like 'hrms%'` returned 0 rows
-- out of 80 modules, and `client_modules` held no HRMS grant for any of the 30 clients. So HRMS has
-- never been grantable to anybody, however complete the rest of the chain is.
--
-- The legacy `hr` module ('HR & Payroll', package `people`) is a DIFFERENT, older thing and is left
-- exactly as it is. Nothing reads it as an HRMS grant: every gate here keys on the `hrms_` prefix
-- (`isHrmsModule`, `grantsHrms`, `HRMS_MODULE_PREFIX`), which `hr` does not carry.
--
-- WHAT THIS GRANTS: nothing. It registers the catalogue only. Who gets HRMS stays an admin decision
-- per client in Client Management, which is the whole point of the request — and because every HRMS
-- route is gated STRICTLY (an empty entitlement list is never read as "allow everything", precisely
-- so a legacy client cannot fall into personal data), a client who is not ticked keeps getting 403
-- from /api/v1/hrms exactly as they do today. The master admin reaches HRMS as themselves either
-- way (`isMasterCaller`), so this changes nothing for s@kinematicapp.com.
--
-- One module per BACKEND ROUTE MOUNT, not per sidebar page, so a client granted Recruitment cannot
-- reach payroll bank details. The ids below are exactly the set the backend enforces — verified
-- against the `requireHrmsModule(...)` calls in src/routes/hrms.routes.ts.
--
-- Additive and idempotent: the WHERE NOT EXISTS makes a re-run a no-op, and no existing row is
-- touched. `sort_order` is 0 on all 80 existing rows (it is unused), so these match.
--
-- Run with the kinematic-migrate Fargate pattern (see CLAUDE.md). No column is added or changed, so
-- no PostgREST schema reload is needed — these are rows plus one widened CHECK.

-- ── 1. the `hrms` package has to be a legal value first ──────────────────────────────────────────
--
-- `modules.package` carries a CHECK constraint listing the eight packages that existed when the
-- packaging model was seeded. `hrms` was never added, so the INSERT below fails outright with
-- "violates check constraint modules_package_chk" — which is the second half of why HRMS could
-- never be granted, and why a first attempt at this migration rolled back on the 4th row.
--
-- Recreated with the original eight in their original order PLUS `hrms`, so this only widens the
-- constraint; nothing that was legal becomes illegal. `package IS NULL` stays allowed, as before.
ALTER TABLE modules DROP CONSTRAINT IF EXISTS modules_package_chk;
ALTER TABLE modules ADD CONSTRAINT modules_package_chk CHECK (
  package IS NULL OR package = ANY (ARRAY[
    'field_force'::text, 'distribution'::text, 'crm'::text, 'business'::text,
    'system'::text, 'people'::text, 'audit'::text, 'finance'::text,
    'hrms'::text
  ])
);

-- ── 2. the 27 HRMS areas ─────────────────────────────────────────────────────────────────────────
INSERT INTO modules (id, name, description, package, sort_order, is_universal)
SELECT n.id, n.name, n.description, 'hrms', 0, false
FROM (VALUES
  -- Core HR: the base router (employees, organisation, overview, HR reports, org chart) and the
  -- areas that hold the most sensitive columns.
  ('hrms_core',         'HRMS · Employees & Org',         'Employee records, organisation structure, the HR overview, HR reports and the org chart. The base HRMS router.'),
  ('hrms_time',         'HRMS · Time & Leave',            'Shifts, attendance policy, leave types, balances and leave requests.'),
  ('hrms_payroll',      'HRMS · Payroll',                 'Salary structures, payroll runs, payslips and statutory filings. Holds bank and PAN data.'),
  ('hrms_lifecycle',    'HRMS · Lifecycle',               'Onboarding, confirmation, transfers, exits and the documents each step produces.'),
  ('hrms_privacy',      'HRMS · Privacy & Access',        'Who may see which personal fields, consent records and the access audit.'),

  -- Field force: where HRMS meets the field-force module.
  ('hrms_bridge',       'HRMS · Visit attendance',        'HRMS attendance derived from field-force check-ins, with the integrity checks, travel/GPS and territory views.'),
  ('hrms_paychecks',    'HRMS · Pay-run checks',          'Pre-payroll checks against field data: unrecorded days, open punches and disputed shifts.'),
  ('hrms_fieldpay',     'HRMS · Field incentives',        'Fieldpay — marginal incentive bands on monthly revenue attainment, versioned by effective date.'),
  ('hrms_leave_bridge', 'HRMS · Leave bridge',            'Reconciles field-force leave with HRMS leave while both exist, so one balance is authoritative.'),
  ('hrms_identity',     'HRMS · Identity link',           'Links an app login to its employee record. Required for My HRMS on the mobile apps.'),

  -- Control & compliance.
  ('hrms_simulate',     'HRMS · What-if simulator',       'Model a policy or rate change against real months before committing it.'),
  ('hrms_radar',        'HRMS · Rule radar',              'Watches statutory and policy rules for breaches, with the compliance autopilot.'),
  ('hrms_contract',     'HRMS · Contract labour',         'Contractors, agencies, compliance documents and contractor attendance.'),
  ('hrms_wage',         'HRMS · Wage access',             'Earned-wage access: eligibility, requests and recovery against the next run.'),
  ('hrms_kiosk',        'HRMS · Site kiosk',              'Shared-device attendance for a site, where people have no phone of their own.'),
  ('hrms_verify',       'HRMS · Verified onboarding',     'Document and identity verification during onboarding.'),
  ('hrms_monitoring',   'HRMS · Monitoring ledger',       'The ledger of what the HRMS engines decided and why, for audit after the fact.'),

  -- Talent.
  ('hrms_recruitment',  'HRMS · Recruitment',             'Requisitions, candidates, interview stages and offers.'),
  ('hrms_performance',  'HRMS · Performance',             'Goals, review cycles, ratings and calibration.'),
  ('hrms_learning',     'HRMS · Learning',                'Courses, assignments and completion records.'),
  ('hrms_talent',       'HRMS · Talent & succession',     'Talent mapping, successors and the risk-of-loss view.'),
  ('hrms_planning',     'HRMS · Workforce planning',      'Headcount plans, approved seats and the gap against actuals.'),

  -- Workplace.
  ('hrms_engagement',   'HRMS · Engagement',              'Surveys, pulse checks and the engagement read per team.'),
  ('hrms_assets',       'HRMS · Assets',                  'Assets issued to people, their condition and their return on exit.'),
  ('hrms_benefits',     'HRMS · Benefits',                'Benefit plans, enrolment and dependants.'),
  ('hrms_compensation', 'HRMS · Compensation',            'Compensation bands, revisions and letters.'),
  ('hrms_timesheets',   'HRMS · Timesheets',              'Project and task timesheets, with approval.')
) AS n(id, name, description)
WHERE NOT EXISTS (SELECT 1 FROM modules m WHERE m.id = n.id);
