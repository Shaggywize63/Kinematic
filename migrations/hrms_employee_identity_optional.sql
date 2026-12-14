-- A person brought across from a login has no gender, date of birth or mobile on file yet.
--
-- THE BUG. `createFromLogins` (services/hrms/identity/identity.service.ts) is the path that matters
-- when HRMS is switched on for a tenant that has been running the field-force module for a while:
-- there are people signing in every day and no employee record for any of them. Its own doc names
-- exactly what it cannot take from a login and so must be given — "the legal entity, the site, the
-- department and the designation" — and it passes `mobile: digits10(login.mobile) || null` while
-- never passing `gender` or `dob` at all.
--
-- But `hrms_employees.gender`, `.dob` and `.mobile` are NOT NULL with no default, and
-- `INSERT_DEFAULTS` (services/hrms/model.ts) supplies none of the three. So every row the bulk path
-- tried to insert violated a NOT NULL, `createFromLogins` caught it per row, and the endpoint
-- answered `created: 0` with a Postgres message in `skipped` for every person. The feature could
-- never create anybody. Found on the live Kinematic tenant on 14 Dec 2026, where `hrms_employees`
-- held 0 rows.
--
-- WHY NULLABLE RATHER THAN A PLACEHOLDER. The alternative is to invent values, and a made-up date of
-- birth is the worst of them: it flows into PF, ESI and gratuity, and nothing downstream would ever
-- flag it as fiction. NULL says the true thing — nobody has filled this in yet — and the apps
-- already render an empty field as "—" rather than as a value. It is also what the author of
-- `createFromLogins` assumed: their list of what must be supplied has four items on it, not six.
--
-- WHAT STILL REQUIRES THEM. Only the bulk path omits these. The ordinary create
-- (`POST /api/v1/hrms/employees`) validates through `employeeCreate` in services/hrms/schemas.ts,
-- which keeps `gender: z.enum(GENDERS)` and a real `dob` — a person being hired through the form is
-- in front of somebody who knows both, and that form should go on insisting. This migration widens
-- the table, not the form.
--
-- WHAT READS THEM, checked before relaxing:
--   * `dob` — nothing. `payroll/mapping.ts` passes `dob: ''` to the engine and never reads the
--     column, so a null cannot reach a calculation.
--   * `gender` — only professional tax, for the states that publish separate women's slabs
--     (`professionalTax` in payroll/engine/rules.ts). With gender unknown it now takes the standard
--     slabs, which is the conservative reading and is commented there.
--   * `mobile` — only display and the identity match report, both of which already coalesce null.
--
-- The gender CHECK is recreated in the shape `marital_status` already uses in this same table
-- (`IS NULL OR = ANY (...)`), so an unknown value stays unrepresentable while NULL is allowed. This
-- only widens: nothing that was legal becomes illegal, and no existing row changes.
--
-- Additive and idempotent. Run with the kinematic-migrate Fargate pattern (see CLAUDE.md); columns
-- change, so finish with NOTIFY pgrst, 'reload schema'.

ALTER TABLE hrms_employees ALTER COLUMN gender DROP NOT NULL;
ALTER TABLE hrms_employees ALTER COLUMN dob    DROP NOT NULL;
ALTER TABLE hrms_employees ALTER COLUMN mobile DROP NOT NULL;

ALTER TABLE hrms_employees DROP CONSTRAINT IF EXISTS hrms_employees_gender_chk;
ALTER TABLE hrms_employees ADD CONSTRAINT hrms_employees_gender_chk CHECK (
  gender IS NULL OR gender = ANY (ARRAY['male'::text, 'female'::text, 'other'::text])
);
