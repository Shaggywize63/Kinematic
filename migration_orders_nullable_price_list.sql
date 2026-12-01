-- Custom-only distribution orders have no catalogue price list
--
-- A custom order whose only lines are ad-hoc custom items (typed product +
-- manual price) never resolves a price list, so orders.price_list_id /
-- price_list_version must be nullable. Catalogue orders are unchanged (they
-- still carry both).
--
-- Additive + idempotent (DROP NOT NULL is a no-op if already nullable).

ALTER TABLE public.orders ALTER COLUMN price_list_id DROP NOT NULL;
ALTER TABLE public.orders ALTER COLUMN price_list_version DROP NOT NULL;

NOTIFY pgrst, 'reload schema';
