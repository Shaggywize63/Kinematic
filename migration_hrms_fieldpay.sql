-- ─────────────────────────────────────────────────────────────────────────────
-- HRMS phase 22: FIELDPAY — the field rep's monthly incentive plan, versioned.
--
-- WHICH ENGINE THIS IS. CLAUDE.md names three incentive engines and warns that adding a flag to the wrong one is the
-- mistake to avoid:
--
--   Distribution  — a flat PERCENTAGE of order value           (incentive_rules.rate_pct)
--   Fieldpay      — MARGINAL BANDS on monthly attainment %     (this table)
--   Unit slabs    — a RETROSPECTIVE per-unit rate on a day's count (incentive_slab_plans)
--
-- This is the second of the three, moved from the browser onto the server. It is NOT a fourth: `bands` is a different
-- shape from `slabs` (a share of revenue in an attainment band, against a per-unit rate on a count), so it does not
-- belong as a `kind` on incentive_slab_plans — the two would share a column and mean different things, which is
-- exactly the confusion CLAUDE.md warns about.
--
-- WHAT IT DOES BORROW FROM THE SLAB PLANS IS THEIR VERSIONING DISCIPLINE, deliberately and to the letter:
--
--   * a figure is derived ON READ from the version in force on that date, so editing a live rate would re-price days
--     a rep was already shown. A rate change is therefore a NEW ROW with its own `effective_from`;
--   * the resolver takes the newest row not in the future, a client's own row beating an org-wide default, so earlier
--     months keep resolving to the row that was in force then;
--   * the unique index allows ONE VERSION PER DAY per scope — not one ACTIVE version, which is what made the slab
--     plans' first migration destructive;
--   * `created_by` / `updated_by` answer "who set this rate?".
--
-- ACKNOWLEDGEMENTS ARE OF A VERSION, NOT OF "THE PLAN". Taking money back out of somebody's pay needs a contractual
-- basis, so a clawback is refused unless the rep has acknowledged the plan in writing. On a versioned plan that has
-- to mean the version in force: nobody agreed in advance to a rate that did not exist yet. So an acknowledgement row
-- names the plan version it is for, and a new rate needs a fresh one before it can support a clawback. That is
-- stricter than the browser prototype's single boolean, and it is the correct reading.
--
-- Run AFTER migration_hrms_core.sql. Independent of the other phases.
-- Target: the Kinematic database. NOT applied to Tata unless asked. ADDITIVE and IDEMPOTENT.
-- Tenancy: org_id + client_id (NULL = an org-wide default, as with the slab plans), RLS ENABLED with NO policies,
-- anon / authenticated revoked, only the backend's service role reaches these.
-- ─────────────────────────────────────────────────────────────────────────────

DO $$
BEGIN
  IF to_regclass('public.hrms_employees') IS NULL THEN
    RAISE EXCEPTION 'migration_hrms_core.sql must be applied before migration_hrms_fieldpay.sql';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.hrms_fieldpay_plans (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id               uuid NOT NULL,
  -- NULL = an org-wide default; a client's own row wins over it. Same rule as incentive_slab_plans.
  client_id            uuid,
  name                 text NOT NULL,
  -- [{"from":80,"to":100,"rate":0.02},{"from":100,"to":null,"rate":0.04}]
  -- `from`/`to` are percentages of the revenue TARGET; `rate` is a share of revenue (0.02 = 2%). `to: null` is the
  -- open-ended top band. Bands must tile without gaps or overlaps — the service refuses anything else, because a gap
  -- makes a payable figure arguable.
  bands                jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- A deal pays out only once collected at least this much. 0 means "pay on booking", and is the only setting that
  -- works without per-deal collection data, which the server does not have yet.
  min_collection_pct   numeric NOT NULL DEFAULT 0,
  clawback_window_days integer NOT NULL DEFAULT 90,
  note                 text NOT NULL DEFAULT '',
  effective_from       date NOT NULL DEFAULT CURRENT_DATE,
  is_active            boolean NOT NULL DEFAULT true,
  created_by           uuid,
  updated_by           uuid,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_fp_name_chk    CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  CONSTRAINT hrms_fp_bands_chk   CHECK (jsonb_typeof(bands) = 'array' AND jsonb_array_length(bands) BETWEEN 1 AND 10),
  CONSTRAINT hrms_fp_mc_chk      CHECK (min_collection_pct >= 0 AND min_collection_pct <= 100),
  CONSTRAINT hrms_fp_claw_chk    CHECK (clawback_window_days BETWEEN 0 AND 730),
  CONSTRAINT hrms_fp_note_chk    CHECK (char_length(note) <= 1000)
);

COMMENT ON COLUMN public.hrms_fieldpay_plans.effective_from IS
  'The first IST day this version applies. Versions are immutable once in effect: a rate change is a NEW row dated '
  'from when it starts, so past months keep the rates they were paid at.';

-- One version per day per scope. NOT one active version — that is what made the slab plans' first migration
-- destructive, because the only way to change a rate was to overwrite the row that priced every past day.
CREATE UNIQUE INDEX IF NOT EXISTS hrms_fieldpay_plans_one_per_day_idx
  ON public.hrms_fieldpay_plans (
    org_id,
    COALESCE(client_id, '00000000-0000-0000-0000-000000000000'::uuid),
    effective_from)
  WHERE is_active;

CREATE INDEX IF NOT EXISTS hrms_fieldpay_plans_scope_idx
  ON public.hrms_fieldpay_plans (org_id, client_id, is_active, effective_from DESC);

-- ── Acknowledgements ─────────────────────────────────────────────────────────
-- One row per person per plan VERSION. A clawback against a month is allowed only when the person had acknowledged
-- the version in force for that month.
CREATE TABLE IF NOT EXISTS public.hrms_fieldpay_acks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL,
  client_id   uuid,
  employee_id uuid NOT NULL REFERENCES public.hrms_employees(id) ON DELETE CASCADE,
  plan_id     uuid NOT NULL REFERENCES public.hrms_fieldpay_plans(id) ON DELETE CASCADE,
  -- Copied from the plan version so the record still reads correctly if a future migration ever reshapes plans.
  plan_effective_from date NOT NULL,
  method      text NOT NULL DEFAULT 'typed',
  acknowledged_by text NOT NULL DEFAULT '',
  acknowledged_at timestamptz NOT NULL DEFAULT now(),
  -- The text the person agreed to, verbatim as it was shown. The plan's wording will change; this must not.
  text        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hrms_fpa_method_chk CHECK (method IN ('typed', 'signed', 'uploaded')),
  CONSTRAINT hrms_fpa_text_chk   CHECK (char_length(btrim(text)) BETWEEN 1 AND 4000),
  CONSTRAINT hrms_fpa_by_chk     CHECK (char_length(acknowledged_by) <= 200)
);

CREATE UNIQUE INDEX IF NOT EXISTS hrms_fieldpay_acks_uq ON public.hrms_fieldpay_acks (employee_id, plan_id);
CREATE INDEX        IF NOT EXISTS hrms_fieldpay_acks_org_idx ON public.hrms_fieldpay_acks (org_id, plan_id);

ALTER TABLE public.hrms_fieldpay_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hrms_fieldpay_acks  ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['hrms_fieldpay_plans', 'hrms_fieldpay_acks'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON public.%I FROM anon', t); END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE format('REVOKE ALL ON public.%I FROM authenticated', t); END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN EXECUTE format('GRANT ALL ON public.%I TO service_role', t); END IF;
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
