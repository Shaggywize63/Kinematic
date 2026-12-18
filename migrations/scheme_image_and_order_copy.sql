-- Solar Seeds client feedback, Dec 2026 — two photos the product had nowhere to put.
--
-- 1. schemes.image_url — the client sends its trade offers out as artwork ("SS Kesari
--    new launch", "SS-345: 1 Kg free for 10 Kg"), not as prose. A rep standing in front
--    of a dealer shows the card; the derived `summary` sentence is what the engine will
--    honour, and the two are shown together so neither has to stand in for the other.
--
-- 2. orders.order_copy_url — orders are still written on a paper slip and keyed in
--    afterwards. Photographing the slip against the order is what makes the keyed-in
--    order auditable, and settles a later "that is not what the dealer asked for".
--
-- Both are plain nullable text holding a storage URL produced by the signed-upload
-- flow (utils/upload-signer, kinds `scheme` / `order_copy`), the same shape as
-- cheque_image_url / odometer_start_photo_url. Additive and idempotent.
ALTER TABLE public.schemes
  ADD COLUMN IF NOT EXISTS image_url text;

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS order_copy_url text;

COMMENT ON COLUMN public.schemes.image_url IS
  'Storage URL of the offer artwork shown to reps alongside the derived summary sentence.';
COMMENT ON COLUMN public.orders.order_copy_url IS
  'Storage URL of the photographed paper order slip this order was keyed in from.';

-- NOTIFY pgrst, 'reload schema';

-- 3. tally_invoices.amount_signed — Tally's own sign on the voucher.
--
-- `amount` is stored as a magnitude (the puller takes abs), which is right for a sales
-- bill but loses the one thing a Journal carries: which way it went. A journal against a
-- debtor can raise or reduce what they owe, and nothing in the voucher type says which.
-- Keeping the signed figure alongside lets the statement put it in the correct column
-- and leaves `amount` byte-for-byte what every existing reader expects. Null means the
-- row predates this column, and the statement falls back to the voucher type's own side.
-- Guarded: `tally_invoices` only exists on tenants that run the Tally invoice pull.
-- Without the guard this statement aborts the migration on every other tenant and leaves
-- orders.order_copy_url above unapplied — which fails EVERY order insert, because the
-- create path always writes that column.
DO $$
BEGIN
  IF to_regclass('public.tally_invoices') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE public.tally_invoices ADD COLUMN IF NOT EXISTS amount_signed numeric';
  END IF;
END $$;

DO $$
BEGIN
  IF to_regclass('public.tally_invoices') IS NOT NULL THEN
    EXECUTE $c$COMMENT ON COLUMN public.tally_invoices.amount_signed IS
      'Voucher amount as Tally sent it, sign intact. `amount` stays the magnitude.'$c$;
  END IF;
END $$;
