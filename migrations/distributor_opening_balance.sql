-- Dealer opening balance — "carry forward Sundry Debtors as same as Tally".
--
-- Kinematic derives a dealer's outstanding from its OWN invoices and payments, so a
-- tenant that has been trading for years in Tally starts at zero on go-live: every
-- dealer reads as owing nothing and collections targets are meaningless.
--
-- These columns hold what the dealer owed BEFORE Kinematic, as at a stated date.
-- computeBilling() (distributors.controller.ts) treats the balance as the oldest
-- open item, so payments settle it first and it ages like any other due amount.
--
--   opening_balance          what the dealer owed on `opening_balance_as_on`.
--                            Positive = dealer owes us (Dr for a Sundry Debtor).
--                            A credit balance is stored negative and never ages.
--   opening_balance_as_on    the date the figure is true as at. NULL means "before
--                            everything", which ages from the dealer's first invoice.
--   opening_balance_source   'tally' (pulled from the connector) or 'manual'.
--   opening_balance_at       when it was last written, so a re-pull can be spotted.
--
-- Additive and idempotent.

ALTER TABLE public.distributors
  ADD COLUMN IF NOT EXISTS opening_balance        numeric(14,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS opening_balance_as_on  date          NULL,
  ADD COLUMN IF NOT EXISTS opening_balance_source text          NULL,
  ADD COLUMN IF NOT EXISTS opening_balance_at     timestamptz   NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.distributors'::regclass
      AND conname  = 'distributors_opening_balance_source_chk'
  ) THEN
    ALTER TABLE public.distributors
      ADD CONSTRAINT distributors_opening_balance_source_chk
      CHECK (opening_balance_source IS NULL OR opening_balance_source IN ('tally', 'manual'));
  END IF;
END $$;

-- The receivables roll-up scans every dealer with a balance.
CREATE INDEX IF NOT EXISTS idx_distributors_opening_balance
  ON public.distributors (org_id)
  WHERE opening_balance <> 0;

NOTIFY pgrst, 'reload schema';
