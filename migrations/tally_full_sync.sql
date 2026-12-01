-- ============================================================================
-- Tally full sync: masters backfill + edits, voucher alter / cancel, status write-back
-- ============================================================================
-- Additive + idempotent. Safe to re-run.
--  1. distribution_integration_events.action  — what the next push does to the
--     Tally object: create (default, every existing row), alter (an edit made in
--     Kinematic after the first push) or cancel (cancelled / bounced / rejected in
--     Kinematic after the first push).
--  2. distributors.tally_ledger_name / skus.tally_stock_item_name — the exact Tally
--     name a dealer / product is known by. The mapper already reads both; they are
--     created here in case a tenant never had them.
--  3. skus.tally_synced_at — loop guard for product edits (same idea as
--     distributors.tally_synced_at).
--  4. invoices / returns / payments: tally_status, tally_voucher_no, tally_checked_at
--     — the voucher state written back from Tally (orders already have these).
-- ============================================================================

-- 1. Push action on each event.
ALTER TABLE public.distribution_integration_events
  ADD COLUMN IF NOT EXISTS action text NOT NULL DEFAULT 'create';
ALTER TABLE public.distribution_integration_events
  DROP CONSTRAINT IF EXISTS distribution_integration_events_action_check;
ALTER TABLE public.distribution_integration_events
  ADD CONSTRAINT distribution_integration_events_action_check
  CHECK (action = ANY (ARRAY['create','alter','cancel']::text[]));
COMMENT ON COLUMN public.distribution_integration_events.action IS
  'create = first push; alter = re-push an edit made in Kinematic; cancel = cancel the Tally voucher.';

-- 2. Exact Tally names for dealers and products.
ALTER TABLE public.distributors ADD COLUMN IF NOT EXISTS tally_ledger_name text NULL;
ALTER TABLE public.skus         ADD COLUMN IF NOT EXISTS tally_stock_item_name text NULL;

-- 3. Product edit loop guard.
ALTER TABLE public.skus ADD COLUMN IF NOT EXISTS tally_synced_at timestamptz NULL;

-- 4. Tally voucher state on invoices, returns and payments.
ALTER TABLE public.invoices ADD COLUMN IF NOT EXISTS tally_status     text NULL;
ALTER TABLE public.invoices ADD COLUMN IF NOT EXISTS tally_voucher_no text NULL;
ALTER TABLE public.invoices ADD COLUMN IF NOT EXISTS tally_checked_at timestamptz NULL;
ALTER TABLE public.returns  ADD COLUMN IF NOT EXISTS tally_status     text NULL;
ALTER TABLE public.returns  ADD COLUMN IF NOT EXISTS tally_voucher_no text NULL;
ALTER TABLE public.returns  ADD COLUMN IF NOT EXISTS tally_checked_at timestamptz NULL;
ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS tally_status     text NULL;
ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS tally_voucher_no text NULL;
ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS tally_checked_at timestamptz NULL;

-- PostgREST caches the schema; reload so the new columns are exposed immediately.
NOTIFY pgrst, 'reload schema';
