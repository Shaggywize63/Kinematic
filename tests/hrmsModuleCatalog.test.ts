import fs from 'fs';
import path from 'path';

/**
 * EVERY HRMS ROUTE MOUNT NEEDS A ROW IN THE `modules` CATALOGUE.
 *
 * The bug this guards against cost HRMS months of being un-grantable, and it was invisible from
 * every direction:
 *
 *   * the dashboard's Client Management listed all 27 `hrms_*` areas (its own `src/lib/modules.ts`);
 *   * the backend enforced all 27 per route mount (`requireHrmsModule`);
 *   * the `modules` TABLE held none of them.
 *
 * `createClient` / `updateClient` filter the ticked ids against that table before writing
 * `client_modules`, so every HRMS tick an admin set was dropped on save — no error, no warning, the
 * checkbox simply came back empty. Confirmed on the live Kinematic tenant on 14 Dec 2026: 0 of 80
 * module rows were `hrms%`, and no client had ever held an HRMS grant. Fixed by
 * `migrations/hrms_modules_registration.sql` (which also had to widen `modules_package_chk`, since
 * `hrms` was not a legal package value either).
 *
 * A test cannot reach the live table, so it guards the half that lives in this repo: the set of ids
 * the routes enforce. Adding a mount with a new id fails here, and the message says what to do —
 * which is the step that was missed. The list below is the contract the migration satisfies.
 */

const EXPECTED_HRMS_MODULES = [
  // Core HR
  'hrms_core',
  'hrms_time',
  'hrms_payroll',
  'hrms_lifecycle',
  'hrms_privacy',
  // Field force
  'hrms_bridge',
  'hrms_paychecks',
  'hrms_fieldpay',
  'hrms_leave_bridge',
  'hrms_identity',
  // Control & compliance
  'hrms_simulate',
  'hrms_radar',
  'hrms_contract',
  'hrms_wage',
  'hrms_kiosk',
  'hrms_verify',
  'hrms_monitoring',
  // Talent
  'hrms_recruitment',
  'hrms_performance',
  'hrms_learning',
  'hrms_talent',
  'hrms_planning',
  // Workplace
  'hrms_engagement',
  'hrms_assets',
  'hrms_benefits',
  'hrms_compensation',
  'hrms_timesheets',
].sort();

function enforcedModuleIds(): string[] {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'hrms.routes.ts'), 'utf8');
  const ids = new Set<string>();
  for (const m of src.matchAll(/requireHrmsModule\(\s*'([a-z_]+)'\s*\)/g)) ids.add(m[1]);
  return [...ids].sort();
}

function registeredModuleIds(): string[] {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', 'hrms_modules_registration.sql'), 'utf8');
  const ids = new Set<string>();
  // Each row of the VALUES list starts with its id in single quotes.
  for (const m of sql.matchAll(/^\s*\('(hrms_[a-z_]+)',/gm)) ids.add(m[1]);
  return [...ids].sort();
}

describe('HRMS module catalogue', () => {
  it('registers a module for every id the routes enforce', () => {
    const enforced = enforcedModuleIds();
    const registered = registeredModuleIds();
    const missing = enforced.filter((id) => !registered.includes(id));
    expect({ missing, hint: missing.length ? 'Add a row to migrations/hrms_modules_registration.sql AND run it on the tenant — a module id with no row in the `modules` table is silently dropped when an admin ticks it in Client Management.' : '' })
      .toEqual({ missing: [], hint: '' });
  });

  it('registers nothing the routes do not enforce', () => {
    // A row nobody gates on is a tick that grants nothing — the same confusion from the other end.
    const enforced = enforcedModuleIds();
    const registered = registeredModuleIds();
    expect(registered.filter((id) => !enforced.includes(id))).toEqual([]);
  });

  it('matches the documented set exactly, so a new area is a deliberate change', () => {
    expect(enforcedModuleIds()).toEqual(EXPECTED_HRMS_MODULES);
    expect(registeredModuleIds()).toEqual(EXPECTED_HRMS_MODULES);
  });

  it('gives every registered module the hrms package, which the CHECK now allows', () => {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', 'hrms_modules_registration.sql'), 'utf8');
    // The insert hard-codes the package; if that ever becomes per-row this test should grow with it.
    expect(sql).toContain("SELECT n.id, n.name, n.description, 'hrms', 0, false");
    // `hrms` was not a legal value for modules.package, which is why the first run of this migration
    // rolled back. The widened constraint must stay in the file, ahead of the insert.
    const chk = sql.indexOf('modules_package_chk');
    const ins = sql.indexOf('INSERT INTO modules');
    expect(chk).toBeGreaterThan(-1);
    expect(chk).toBeLessThan(ins);
    expect(sql).toContain("'hrms'::text");
  });

  it('stays idempotent, so a re-run cannot duplicate or overwrite', () => {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', 'hrms_modules_registration.sql'), 'utf8');
    expect(sql).toContain('WHERE NOT EXISTS (SELECT 1 FROM modules m WHERE m.id = n.id)');
    expect(sql).toContain('DROP CONSTRAINT IF EXISTS modules_package_chk');
  });

  it('grants the modules to nobody — enabling a client stays an admin decision', () => {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', 'hrms_modules_registration.sql'), 'utf8');
    // Registering the catalogue must not hand HRMS (PAN, bank accounts, dates of birth) to any
    // existing client as a side effect of making the tick work.
    expect(sql).not.toMatch(/INSERT\s+INTO\s+client_modules/i);
  });
});
