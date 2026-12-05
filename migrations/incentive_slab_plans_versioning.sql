-- Let an incentive plan have VERSIONS, so an admin can change the rates
-- without rewriting what has already been earned.
--
-- The original migration carried a unique index allowing one active row per
-- (org, client, kind, product). That made an edit destructive: the only way to
-- change a rate was to overwrite the live row, and because a day's figure is
-- derived on read from `effective_from <= date`, overwriting it silently
-- re-prices EVERY past day too. Money that was already shown to a rep as
-- earned would change retroactively.
--
-- The resolver already does the right thing for versions — it takes the newest
-- row whose `effective_from` is not in the future, preferring a client's own
-- row over an org-wide default — so removing the one-active constraint is all
-- that versioning needs. A new rate becomes "a new row dated from when it
-- starts", and every earlier day keeps resolving to the row that was in force
-- then.
--
-- The replacement index keeps the thing actually worth forbidding: two
-- versions of the same plan starting on the same day, which would make the
-- winner arbitrary.
--
-- Additive and idempotent. Run with the kinematic-migrate Fargate pattern
-- (see CLAUDE.md); no NOTIFY needed as no column changes.

DROP INDEX IF EXISTS incentive_slab_plans_one_active_idx;

CREATE UNIQUE INDEX IF NOT EXISTS incentive_slab_plans_one_per_day_idx
  ON incentive_slab_plans (
        org_id,
        COALESCE(client_id,  '00000000-0000-0000-0000-000000000000'::uuid),
        kind,
        COALESCE(product_id, '00000000-0000-0000-0000-000000000000'::uuid),
        effective_from)
  WHERE is_active;

-- Who last changed a version, for the audit question "who set this rate?".
-- Nullable: the rows seeded before this migration have no author.
ALTER TABLE incentive_slab_plans
  ADD COLUMN IF NOT EXISTS created_by uuid,
  ADD COLUMN IF NOT EXISTS updated_by uuid;

COMMENT ON COLUMN incentive_slab_plans.effective_from IS
  'The first IST day this version applies. Versions are immutable once in effect: a rate change is a NEW row dated from when it starts, so past days keep the rates they were paid at.';
