-- Invoices raised in Tally, pulled through to the dealer's Marketing Executive.
--
-- Client feedback item 8: "Generated invoices from Tally to be shared to respective ME."
-- Most clients bill from Tally, not from Kinematic — Solar Seeds has 3,300+ dealers and
-- ZERO rows in `invoices` — so the rep never sees the bill their dealer was sent, and the
-- dealer's dues stop at the Tally carry-forward (see distributor_opening_balance.sql).
--
-- These bills get their OWN table rather than rows in `invoices`, deliberately:
--   * `invoices.order_id` and `invoices.outlet_id` are NOT NULL and anchor Kinematic's
--     order -> invoice -> dispatch -> delivery -> return chain. A Tally bill has neither,
--     and relaxing those columns would weaken a load-bearing constraint for every tenant.
--   * nothing enqueues this table, so a pulled bill can never be pushed back to Tally as a
--     duplicate voucher. (The connector also filters its own "KIN-" vouchers on the PC.)
-- The dealer statement and the ageing read BOTH tables, so dues stay correct either way.
--
-- Additive and idempotent.

CREATE TABLE IF NOT EXISTS public.tally_invoices (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid        NOT NULL,
  client_id       uuid        NULL,
  integration_id  uuid        NOT NULL,
  -- NULL when the Tally party could not be matched to a dealer: the bill is still kept,
  -- so an admin can see what is unmatched instead of it vanishing.
  distributor_id  uuid        NULL,
  -- The dealer's rep at the time of the pull — who the bill is "shared to".
  salesman_id     uuid        NULL,
  tally_master_id text        NOT NULL,
  tally_guid      text        NULL,
  voucher_no      text        NULL,
  voucher_type    text        NULL,
  party_name      text        NOT NULL,
  voucher_date    date        NULL,
  amount          numeric(14,2) NOT NULL DEFAULT 0,
  is_cancelled    boolean     NOT NULL DEFAULT false,
  reference       text        NULL,
  narration       text        NULL,
  items           jsonb       NOT NULL DEFAULT '[]'::jsonb,
  pulled_at       timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- Tally's MASTERID is stable across re-pulls, so pulling the same window twice updates
-- rather than duplicates. Scoped to the connection: two companies share an org.
CREATE UNIQUE INDEX IF NOT EXISTS uq_tally_invoices_master
  ON public.tally_invoices (integration_id, tally_master_id);

-- The dealer statement and the ageing scan by dealer and date.
CREATE INDEX IF NOT EXISTS idx_tally_invoices_dealer
  ON public.tally_invoices (org_id, distributor_id, voucher_date DESC);

-- "My dealers' invoices" for one rep.
CREATE INDEX IF NOT EXISTS idx_tally_invoices_rep
  ON public.tally_invoices (org_id, salesman_id, voucher_date DESC);

-- Finding the parties that matched nothing, so the admin can link them.
CREATE INDEX IF NOT EXISTS idx_tally_invoices_unmatched
  ON public.tally_invoices (integration_id, party_name)
  WHERE distributor_id IS NULL;

-- The summary of the last invoice pull (window, counts, the party names that matched no
-- dealer), which is what Set up & sync shows. Shaped like `last_command_result`.
ALTER TABLE public.distribution_integrations
  ADD COLUMN IF NOT EXISTS last_invoice_pull jsonb NULL;

-- Every neighbouring table (distributors, invoices, distribution_integrations,
-- distribution_tally_masters) has RLS on, and `kinematic_admin`'s default ACLs grant the
-- table to `authenticated` as well as `service_role`. So a new table WITHOUT RLS would be
-- readable over PostgREST by any signed-in GoTrue user — every tenant's bills at once.
-- The API only ever reaches it with the service key, which bypasses RLS, so RLS on with no
-- policy is exactly the posture the neighbours have.
ALTER TABLE public.tally_invoices ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  -- Belt and braces: if this stack's service_role is NOT a BYPASSRLS role, RLS with no
  -- policy would lock the API out of its own table, so give that role an explicit pass.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role' AND rolbypassrls)
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role')
     AND NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
                       AND tablename = 'tally_invoices' AND policyname = 'tally_invoices_service_role')
  THEN
    EXECUTE 'CREATE POLICY tally_invoices_service_role ON public.tally_invoices '
         || 'FOR ALL TO service_role USING (true) WITH CHECK (true)';
  END IF;
END $$;
