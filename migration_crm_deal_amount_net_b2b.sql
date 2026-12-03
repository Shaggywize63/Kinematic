-- Connected-B2B (Spark & Ray) deal amounts are NET of GST.
--
-- Background: crm_deal_line_items.line_total is a GENERATED column
--   round(quantity * unit_price * (1 - COALESCE(discount_pct,0)/100) * (1 + COALESCE(tax_pct,0)/100), 2)
-- so it bakes GST into each line, and crm_recompute_deal_amount() set
--   crm_deals.amount = SUM(line_total)  -- i.e. GST-inclusive.
-- unit_price is already the NET price, so a deal's recorded value came out higher than the
-- quoted (net) figure the rep sees. Spark wants the deal amount recorded NET of GST.
--
-- This is GATED to the Spark & Ray client (c0218852-0a19-4dd0-b9fa-72f9e32ed0d8) — the same gate as
-- src/lib/b2bClients.ts. Every other tenant keeps SUM(line_total) exactly as before. The generated
-- line_total column is left untouched (it is shared by all tenants and cannot reference the deal's
-- client); the net per-line value is derived in the recompute function and in the API (presentLine).
--
-- Idempotent: CREATE OR REPLACE for the function; the backfill only rewrites Spark deals whose amount
-- actually differs and that have line items (so a manually-amounted, line-less deal is never zeroed).

BEGIN;

-- 1. Recompute function: NET for Spark, unchanged (gross SUM) for everyone else.
CREATE OR REPLACE FUNCTION public.crm_recompute_deal_amount()
  RETURNS trigger
  LANGUAGE plpgsql
  SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  did  uuid := coalesce(new.deal_id, old.deal_id);
  dcid uuid;
begin
  select client_id into dcid from crm_deals where id = did;

  update crm_deals
     set amount = coalesce((
           select sum(
             case
               -- Spark & Ray: NET of GST (drop the generated column's (1 + tax_pct/100) factor).
               when dcid = 'c0218852-0a19-4dd0-b9fa-72f9e32ed0d8'::uuid
                 then round(li.quantity * li.unit_price * (1 - coalesce(li.discount_pct, 0) / 100), 2)
               -- Every other tenant: unchanged (the stored, GST-inclusive generated line_total).
               else li.line_total
             end
           )
           from crm_deal_line_items li
           where li.deal_id = did
         ), 0),
         updated_at = now()
   where id = did;
  return null;
end;
$function$;

-- 2. Backfill existing Spark deals that already have line items. Audit is the RETURNING set
--    (deal id, old amount, new amount) — the reversal is: set amount back to old_amount for these ids.
--    OPEN deals only: a won/lost deal's amount is its REALISED close value (set by closeDeal, not the
--    line sum), so it must NOT be recomputed from lines — doing so once wrongly bumped a won deal from
--    its negotiated 95,556.60 up to the line total and had to be restored.
WITH target AS (
  SELECT d.id,
         d.amount AS old_amount,
         coalesce((
           SELECT sum(round(li.quantity * li.unit_price * (1 - coalesce(li.discount_pct, 0) / 100), 2))
           FROM crm_deal_line_items li
           WHERE li.deal_id = d.id
         ), 0) AS new_amount
  FROM crm_deals d
  WHERE d.client_id = 'c0218852-0a19-4dd0-b9fa-72f9e32ed0d8'::uuid
    AND d.deleted_at IS NULL
    AND d.status NOT IN ('won', 'lost')
    AND EXISTS (SELECT 1 FROM crm_deal_line_items li WHERE li.deal_id = d.id)
)
UPDATE crm_deals d
   SET amount = t.new_amount,
       updated_at = now()
  FROM target t
 WHERE d.id = t.id
   AND round(d.amount::numeric, 2) <> round(t.new_amount::numeric, 2)
RETURNING d.id, round(t.old_amount::numeric, 2) AS old_amount, round(t.new_amount::numeric, 2) AS new_amount;

COMMIT;
