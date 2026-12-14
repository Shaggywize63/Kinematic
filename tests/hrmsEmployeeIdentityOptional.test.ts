import fs from 'fs';
import path from 'path';
import { professionalTax } from '../src/services/hrms/payroll/engine/rules';
import { INSERT_DEFAULTS } from '../src/services/hrms/model';
import { toEngineEmployee } from '../src/services/hrms/payroll/mapping';

/**
 * A PERSON BROUGHT ACROSS FROM A LOGIN HAS NO GENDER, DOB OR MOBILE ON FILE.
 *
 * `createFromLogins` is the path that populates HRMS for a tenant that has been running the
 * field-force module for a while. It could never create anybody: `hrms_employees.gender`, `.dob` and
 * `.mobile` were NOT NULL with no default, `INSERT_DEFAULTS` supplies none of them, and the bulk path
 * passes only `mobile` (as null). Every insert violated a NOT NULL and came back as `skipped`, which
 * is why `hrms_employees` held 0 rows on the live Kinematic tenant on 14 Dec 2026.
 *
 * The fix is `migrations/hrms_employee_identity_optional.sql`: NULL rather than an invented value,
 * because a made-up date of birth flows into PF, ESI and gratuity and nothing downstream would flag
 * it as fiction.
 */

const migration = () =>
  fs.readFileSync(path.join(__dirname, '..', 'migrations', 'hrms_employee_identity_optional.sql'), 'utf8');

describe('an employee record created from a login', () => {
  it('has no gender, dob or mobile default to fall back on — so the columns must allow null', () => {
    // This is the assertion that would have caught the bug: the bulk path supplies none of the three,
    // and nothing fills them in on the way to the insert.
    expect(INSERT_DEFAULTS.gender).toBeUndefined();
    expect(INSERT_DEFAULTS.dob).toBeUndefined();
    expect(INSERT_DEFAULTS.mobile).toBeUndefined();

    const sql = migration();
    for (const col of ['gender', 'dob', 'mobile']) {
      expect(sql).toMatch(new RegExp(`ALTER COLUMN ${col}\\s+DROP NOT NULL`));
    }
  });

  it('keeps an unknown gender unrepresentable while allowing none at all', () => {
    const sql = migration();
    // Recreated in the shape marital_status already uses in this same table: NULL is allowed, a
    // value outside the set still is not.
    expect(sql).toContain("gender IS NULL OR gender = ANY (ARRAY['male'::text, 'female'::text, 'other'::text])");
    expect(sql).toContain('DROP CONSTRAINT IF EXISTS hrms_employees_gender_chk');
  });

  it('does not relax the form that a human fills in', () => {
    // Only the bulk path omits these. POST /hrms/employees still validates through employeeCreate,
    // which must go on requiring both — somebody being hired is in front of a person who knows them.
    const schemas = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'hrms', 'schemas.ts'), 'utf8');
    expect(schemas).toContain('gender: z.enum(GENDERS)');
    expect(schemas).toMatch(/dob:\s*dateStr/);
  });
});

describe('professional tax with an unknown gender', () => {
  // Maharashtra publishes a separate women's slab, which is what makes it the case worth pinning.
  const MH = 'Maharashtra';

  it('takes the standard slab, never the more generous women\'s one, when gender is unknown', () => {
    const male = professionalTax(MH, 12000, 'male', '2026-11');
    const unknown = professionalTax(MH, 12000, null, '2026-11');
    const female = professionalTax(MH, 12000, 'female', '2026-11');

    expect(unknown).toBe(male);
    // If this ever stops holding, the women's slab for this band was removed and the test should be
    // re-pointed at a state that still has one — not deleted.
    expect(female).toBeLessThanOrEqual(male);
  });

  it('still answers for every known gender, and zero for a state with no PT', () => {
    for (const g of ['male', 'female', 'other', null] as const) {
      expect(typeof professionalTax(MH, 30000, g, '2026-11')).toBe('number');
      expect(professionalTax('Delhi', 30000, g, '2026-11')).toBe(0);
    }
  });
});

describe('the payroll engine mapping', () => {
  const row = {
    id: 'e1', code: 'EMP001', first_name: 'A', last_name: 'B',
    entity_id: 'ent', location_id: 'loc', employment_type: 'permanent', status: 'active',
    join_date: '2026-01-01', notice_days: 30, tax_regime: 'new', declaration: {},
  };

  it('passes an absent gender through as null rather than inventing one', () => {
    expect(toEngineEmployee({ ...row }).gender).toBeNull();
    expect(toEngineEmployee({ ...row, gender: null }).gender).toBeNull();
    expect(toEngineEmployee({ ...row, gender: 'female' }).gender).toBe('female');
  });
});
