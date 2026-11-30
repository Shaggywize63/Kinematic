-- Custom / ad-hoc order line items
--
-- A custom line is a typed product name + manually entered price + qty + GST%,
-- NOT resolved from the catalogue / price list. For such a line there is no
-- product, so `sku_id` must be nullable, and `is_custom` marks the row.
--
-- Additive + idempotent (safe to re-run). Catalogue lines are unchanged:
-- `is_custom` defaults to false, and existing rows keep their sku_id.

ALTER TABLE public.order_items ALTER COLUMN sku_id DROP NOT NULL;

ALTER TABLE public.order_items
  ADD COLUMN IF NOT EXISTS is_custom boolean NOT NULL DEFAULT false;

-- Reload PostgREST's schema cache so the new column is exposed immediately.
NOTIFY pgrst, 'reload schema';
