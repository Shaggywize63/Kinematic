-- Unit-slab sales incentive plans (additive, idempotent).
--
-- Why a new table rather than a column on `incentive_rules`: that table models a
-- flat PERCENTAGE of an order's value (`rate_pct` x taxable_value/grand_total).
-- This models a RETROSPECTIVE PER-UNIT rate — reaching a slab re-prices every
-- unit sold that day — plus a second plan kind where a manager earns on each of
-- their reports' own daily counts. Neither fits a rate_pct column.
--
-- Nothing here is client-specific: a plan is data. Allergenix Diagnostic's
-- Allermap360 numbers are seeded as rows at the bottom, and another tenant (or
-- a revision of theirs) is a row change with no code change.
--
-- Run with the kinematic-migrate Fargate pattern (see CLAUDE.md), then
-- NOTIFY pgrst, 'reload schema' so PostgREST picks up the new table.

CREATE TABLE IF NOT EXISTS incentive_slab_plans (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL,
  -- NULL = an org-wide default; a client's own row wins over it.
  client_id       uuid,
  name            text NOT NULL,
  -- 'direct'   : the seller earns on their own daily count.
  -- 'referral' : a manager earns on EACH report's own daily count.
  kind            text NOT NULL CHECK (kind IN ('direct', 'referral')),
  -- Which product's units count. NULL = every product on the deal counts.
  product_id      uuid,
  unit_label      text NOT NULL DEFAULT 'package',
  -- [{"minQty":2,"maxQty":4,"ratePerUnit":500}, ...]; maxQty null = "and above".
  -- Bounds are inclusive. "Incentive starts at the 2nd sale" is expressed by
  -- the lowest slab starting at 2, not by a separate threshold column.
  slabs           jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- Which org-role data_scopes this plan pays. NULL = everyone. A referral
  -- plan set to {team} pays the team-manager tier (ASMs) and NOT a scope='all'
  -- head, which is how "referral is an ASM benefit" is configured rather than
  -- hard-coded against a role name.
  eligible_scopes text[],
  effective_from  date NOT NULL DEFAULT CURRENT_DATE,
  is_active       boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS incentive_slab_plans_scope_idx
  ON incentive_slab_plans (org_id, client_id, kind, is_active, effective_from DESC);

-- One active plan per (org, client, kind, product) at a time. Superseding a
-- plan means deactivating the old row, so history is never overwritten.
CREATE UNIQUE INDEX IF NOT EXISTS incentive_slab_plans_one_active_idx
  ON incentive_slab_plans (org_id, COALESCE(client_id, '00000000-0000-0000-0000-000000000000'::uuid),
                           kind, COALESCE(product_id, '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE is_active;

-- ── Allergenix Diagnostic — Allermap360, effective 2026-12-01 ───────────────
-- Published tables, reproduced exactly; tests/incentiveSlabEngine.test.ts pins
-- the arithmetic against every row of both.
--
--   direct    2-4 -> Rs  500/pkg    5-9 -> Rs 800/pkg    10+ -> Rs 1,200/pkg
--   referral  2-4 -> Rs  250/pkg    5-9 -> Rs 400/pkg    10+ -> Rs   450/pkg

INSERT INTO incentive_slab_plans
  (org_id, client_id, name, kind, product_id, unit_label, slabs, eligible_scopes, effective_from)
SELECT
  'ad7822c6-cefd-4d30-bc0f-232f3c776cdb'::uuid,
  'edbd8907-73de-4c23-b070-3602bb97126f'::uuid,
  'Allermap360 — direct sales (MR & ASM)',
  'direct',
  '9bec2415-018e-4746-a909-32f306ca3347'::uuid,
  'package',
  '[{"minQty":2,"maxQty":4,"ratePerUnit":500},
    {"minQty":5,"maxQty":9,"ratePerUnit":800},
    {"minQty":10,"maxQty":null,"ratePerUnit":1200}]'::jsonb,
  NULL,                      -- every seller earns on their own sales
  DATE '2026-12-01'
WHERE NOT EXISTS (
  SELECT 1 FROM incentive_slab_plans
   WHERE client_id = 'edbd8907-73de-4c23-b070-3602bb97126f'::uuid
     AND kind = 'direct' AND is_active
);

INSERT INTO incentive_slab_plans
  (org_id, client_id, name, kind, product_id, unit_label, slabs, eligible_scopes, effective_from)
SELECT
  'ad7822c6-cefd-4d30-bc0f-232f3c776cdb'::uuid,
  'edbd8907-73de-4c23-b070-3602bb97126f'::uuid,
  'Allermap360 — ASM team referral',
  'referral',
  '9bec2415-018e-4746-a909-32f306ca3347'::uuid,
  'package',
  '[{"minQty":2,"maxQty":4,"ratePerUnit":250},
    {"minQty":5,"maxQty":9,"ratePerUnit":400},
    {"minQty":10,"maxQty":null,"ratePerUnit":450}]'::jsonb,
  ARRAY['team'],             -- ASMs (data_scope 'team'); NOT the scope 'all' head
  DATE '2026-12-01'
WHERE NOT EXISTS (
  SELECT 1 FROM incentive_slab_plans
   WHERE client_id = 'edbd8907-73de-4c23-b070-3602bb97126f'::uuid
     AND kind = 'referral' AND is_active
);
