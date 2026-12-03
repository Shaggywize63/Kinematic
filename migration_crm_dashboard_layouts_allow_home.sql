-- ─────────────────────────────────────────────────────────────────────────────
-- Allow the CRM HOME board to persist a pinned widget: page = 'home'.
--
-- THE BUG THIS FIXES. The application has supported four layout pages for a while —
-- `LAYOUT_PAGES = ['analytics', 'overview', 'ffm', 'home']` in src/routes/crm.routes.ts, and
-- `LayoutPage = 'analytics' | 'overview' | 'ffm' | 'home'` in services/crm/dashboardLayout.service.ts — and the
-- dashboard both writes and reads `home`:
--
--   * kinematic-dashboard/src/app/dashboard/crm/home/page.tsx mounts <PinnedOverviewSection page="home" />
--   * LeadAnalyticsSection offers "Pin to CRM Home" beside "Pin to CRM Overview"
--   * the KINI onboarding wizard pins its starter insights there (lib/onboarding.ts → /dashboard-layouts/home/pin)
--
-- But the CHECK constraint only ever admitted ('analytics', 'overview', 'ffm'). So every one of those writes was
-- refused by the database with
--
--   new row for relation "crm_dashboard_layouts" violates check constraint "crm_dashboard_layouts_page_check"
--
-- and "Pin to CRM Home" had NEVER successfully stored a row: before this migration the live table held 10
-- `analytics` rows and 1 `ffm` row, and zero `home` ones.
--
-- HOW IT WENT UNNOTICED. migration_crm_dashboard_layouts_allow_ffm.sql widened the CHECK to add `ffm` and did not
-- add `home`. Its own header says it was applied to the two supabase.com projects (clldjlojtmrrpozydqxk /
-- lnvxqjqfsxvtjvbzphou) — which CLAUDE.md records as stale; the live data is self-hosted on RDS. The route layer
-- validates against LAYOUT_PAGES and happily accepts `home`, so nothing refused the request until Postgres did,
-- one layer further down, and the onboarding wizard recorded the failure per job in its `applied` ledger rather
-- than surfacing it.
--
-- WHERE IT SURFACED. Client UBSPL's onboarding (3 Dec 2026) completed with four jobs failed — insight.crm.lead_aging,
-- insight.crm.lead_velocity, insight.crm.followup_compliance, insight.crm.lead_source_performance — all with that
-- same constraint violation. Everything else in that run landed. The admin's report was "onboarding is not
-- happening"; what was actually not happening was the Insights step.
--
-- This only WIDENS what is accepted, so no existing row can become invalid, and it is idempotent: the constraint is
-- dropped by whatever name it currently carries and recreated with the full set.
-- ─────────────────────────────────────────────────────────────────────────────

DO $$
DECLARE
  c text;
BEGIN
  IF to_regclass('public.crm_dashboard_layouts') IS NULL THEN
    RAISE EXCEPTION 'public.crm_dashboard_layouts does not exist on this database';
  END IF;

  -- Drop the page CHECK by whatever name it has here, rather than assuming the canonical one: this table has been
  -- altered before and the constraint may carry a generated name on some projects.
  SELECT conname INTO c
  FROM pg_constraint
  WHERE conrelid = 'public.crm_dashboard_layouts'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%page%';
  IF c IS NOT NULL THEN
    EXECUTE 'ALTER TABLE public.crm_dashboard_layouts DROP CONSTRAINT ' || quote_ident(c);
  END IF;

  ALTER TABLE public.crm_dashboard_layouts
    ADD CONSTRAINT crm_dashboard_layouts_page_check
    CHECK (page IN ('analytics', 'overview', 'ffm', 'home'));
END $$;

COMMENT ON CONSTRAINT crm_dashboard_layouts_page_check ON public.crm_dashboard_layouts IS
  'The four boards that can hold a pinned widget. Keep in step with LAYOUT_PAGES in src/routes/crm.routes.ts and LayoutPage in services/crm/dashboardLayout.service.ts — they disagreed about `home` until 3 Dec 2026 and every Pin to CRM Home was refused.';

-- PostgREST caches the schema: tell it to reload.
NOTIFY pgrst, 'reload schema';
