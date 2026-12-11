-- Dealer-direct collections (e.g. Solar Seeds): the dealer is the customer, so a payment can
-- carry a distributor_id and no outlet. Mirrors orders.outlet_id, which is already nullable for
-- dealer-direct orders. Additive + idempotent.
ALTER TABLE public.payments ALTER COLUMN outlet_id DROP NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payments_outlet_or_distributor') THEN
    ALTER TABLE public.payments
      ADD CONSTRAINT payments_outlet_or_distributor
      CHECK (outlet_id IS NOT NULL OR distributor_id IS NOT NULL) NOT VALID;
  END IF;
END $$;

ALTER TABLE public.payments VALIDATE CONSTRAINT payments_outlet_or_distributor;

NOTIFY pgrst, 'reload schema';
