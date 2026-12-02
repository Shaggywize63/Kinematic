-- Register the Daily Incentive feature as a real MODULE, and grant it.
--
-- Until now the feature was gated by borrowing `crm_deals` on the web nav and a
-- per-client `app_ui_config.features.crm_incentive` flag in the apps. Neither is
-- an entitlement: they could not be granted or revoked from Client Management,
-- and they did not appear in the module access checklist, so there was no single
-- place to see whether a client has the feature.
--
-- `crm_incentives` is deliberately NOT `distribution_incentives`, which already
-- exists and is a different engine (a flat percentage of order value in the
-- Distribution package). Two engines, two SKUs; see the Incentives table in
-- CLAUDE.md.
--
-- Additive and idempotent. The grant is scoped to Allergenix Diagnostic, the
-- only client with an incentive plan; every other client is unaffected and the
-- module-gated routes return 403 for them, which is the intended behaviour for
-- a SKU they do not have.
--
-- Run with the kinematic-migrate Fargate pattern (see CLAUDE.md), then
-- NOTIFY pgrst, 'reload schema'.

INSERT INTO modules (id, name, description, package)
SELECT 'crm_incentives',
       'Daily Incentive',
       'Daily unit-slab sales incentive: a rep''s own earnings, a manager''s team referral, and the admin rate editor. Distinct from distribution_incentives, which is a flat percentage of order value.',
       'crm'
WHERE NOT EXISTS (SELECT 1 FROM modules WHERE id = 'crm_incentives');

INSERT INTO client_modules (client_id, module_id, enabled, granted_at, source, notes)
SELECT 'edbd8907-73de-4c23-b070-3602bb97126f'::uuid, 'crm_incentives', true, now(), 'manual',
       'Allermap360 daily incentive. Granted with the module itself; no other client is enabled.'
WHERE NOT EXISTS (
  SELECT 1 FROM client_modules
   WHERE client_id = 'edbd8907-73de-4c23-b070-3602bb97126f'::uuid
     AND module_id = 'crm_incentives'
);
