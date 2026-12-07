-- ============================================================================
-- Tally sync for CRM won deals (reuses the Distribution module's Tally
-- bridge-agent / event queue — no second connector, no second pairing code).
-- ============================================================================
-- Additive + idempotent. Safe to re-run.
--  1. Widen distribution_integration_events.kind to allow 'crm_invoice' (a won
--     CRM deal pushed as a Tally Sales Voucher, ledger-only).
--  2. crm_deals.tally_status / tally_voucher_no / tally_checked_at — the
--     voucher state written back from Tally (same shape as invoices/orders).
--  3. crm_accounts.gstin — needed to tell an intra-state sale (CGST+SGST) from
--     an inter-state one (IGST) when posting the voucher. Optional: an account
--     with no GSTIN falls back to intra-state (src/services/tax.ts's existing
--     safe default), same as a Distribution invoice with no place_of_supply.
-- ============================================================================

ALTER TABLE public.distribution_integration_events
  DROP CONSTRAINT IF EXISTS distribution_integration_events_kind_check;
ALTER TABLE public.distribution_integration_events
  ADD CONSTRAINT distribution_integration_events_kind_check
  CHECK (kind = ANY (ARRAY[
    'invoice','payment','return','credit_note','order',
    'master_ledger','master_ledger_update','master_stock_item',
    'crm_invoice'
  ]::text[]));

ALTER TABLE public.crm_deals ADD COLUMN IF NOT EXISTS tally_status     text NULL;
ALTER TABLE public.crm_deals ADD COLUMN IF NOT EXISTS tally_voucher_no text NULL;
ALTER TABLE public.crm_deals ADD COLUMN IF NOT EXISTS tally_checked_at timestamptz NULL;

ALTER TABLE public.crm_accounts ADD COLUMN IF NOT EXISTS gstin text NULL;
COMMENT ON COLUMN public.crm_accounts.gstin IS
  'Buyer GSTIN for Tally sync (CRM → Tally Sales Voucher): its first two digits give the place of supply, compared against finance_settings.state_code to decide CGST+SGST vs IGST. Optional; blank defaults to intra-state.';

-- PostgREST caches the schema; reload so the new columns are exposed immediately.
NOTIFY pgrst, 'reload schema';
