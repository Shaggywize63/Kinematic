import { employeeDefaultsFrom, type HrDefaults } from '../src/services/hrms/settings.service';
import { hrDefaultsBody, HR_DEFAULTS_KEY } from '../src/services/hrms/schemas';

/**
 * ORG-LEVEL HR DEFAULTS — the company policy a new employee record inherits.
 *
 * Statutory applicability, the tax regime, probation and notice are columns on `hrms_employees`, set
 * per person. That left the COMPANY's policy with nowhere to live: a PF-covered firm had to tick PF on
 * every joiner by hand, and the HR onboarding wizard had no home for the answer at all — six of its
 * nine steps collected settings that could not be saved anywhere.
 *
 * The rule these tests exist for is the precedence one. A policy is a DEFAULT, never an override.
 */

describe('what a new employee inherits from the company policy', () => {
  it('fills in the columns the policy covers', () => {
    const d: HrDefaults = {
      statutory: { pf: true, pt: true, lwf: false, esi: true, tds: true, gratuity: true },
      tax_regime: 'old',
      employment: { probation_months: 6, notice_days: 60 },
    };
    expect(employeeDefaultsFrom(d)).toEqual({
      pf_member: true, pt_applicable: true, lwf_applicable: false,
      tax_regime: 'old', probation_months: 6, notice_days: 60,
    });
  });

  it('treats false as a real answer, not as absent', () => {
    // An establishment that is NOT PF-covered has said something, and every joiner should inherit it.
    // A truthiness check here would silently drop it and fall back to the table default.
    expect(employeeDefaultsFrom({ statutory: { pf: false, pt: false, lwf: false } })).toEqual({
      pf_member: false, pt_applicable: false, lwf_applicable: false,
    });
    expect(employeeDefaultsFrom({ employment: { probation_months: 0, notice_days: 0 } })).toEqual({
      probation_months: 0, notice_days: 0,
    });
  });

  it('returns nothing for a policy that was never set, so the table defaults stand', () => {
    expect(employeeDefaultsFrom({})).toEqual({});
    expect(employeeDefaultsFrom({ statutory: {} })).toEqual({});
    expect(employeeDefaultsFrom({ payroll: { cycle: 'monthly' } })).toEqual({});
  });

  it('covers only part of the policy when only part was answered', () => {
    // Half a wizard is half a policy, and the half that was not answered must behave like none of it.
    expect(employeeDefaultsFrom({ statutory: { pf: true }, tax_regime: 'new' })).toEqual({
      pf_member: true, tax_regime: 'new',
    });
  });

  it('copies nothing for ESI, TDS or gratuity, which have no per-employee column', () => {
    const out = employeeDefaultsFrom({ statutory: { esi: true, tds: true, gratuity: true } });
    expect(out).toEqual({});
    // They stay in the policy because payroll and the reports read them — ESI follows the wage ceiling
    // at run time, TDS the person's own declaration, gratuity the join date. They are not row values.
  });

  it('is spread UNDER the caller, so a stated value always wins', () => {
    // This is how createEmployee applies it. A policy that could override the caller would make
    // correcting one person a fight with the company setting.
    const policy = employeeDefaultsFrom({ statutory: { pf: true }, employment: { notice_days: 60 } });
    const input = { pf_member: false, first_name: 'A' };
    expect({ ...policy, ...input }).toEqual({ pf_member: false, notice_days: 60, first_name: 'A' });
  });
});

describe('the settings body the route accepts', () => {
  const ok = (value: unknown) => hrDefaultsBody.safeParse({ value });

  it('is keyed under one settings row', () => {
    expect(HR_DEFAULTS_KEY).toBe('hr_defaults');
  });

  it('takes a whole policy', () => {
    const r = ok({
      payroll: { cycle: 'monthly', cutoff: 'last_day', pay_day: 7 },
      statutory: { pf: true, esi: true, pt: true, lwf: false, tds: true, gratuity: true },
      tax_regime: 'new',
      employment: { probation_months: 3, notice_days: 30 },
      checklists: { joining: ['PAN card', 'Aadhaar'], exit: ['Assets returned'] },
      week_off: { pattern: 'alt_sat', days: [0, 6], alternate: true },
    });
    expect(r.success).toBe(true);
  });

  it('takes an empty policy and any single part of one', () => {
    expect(ok({}).success).toBe(true);
    expect(ok({ tax_regime: 'old' }).success).toBe(true);
    expect(ok({ statutory: { pf: true } }).success).toBe(true);
  });

  it('refuses a pay day that is not a day of a month', () => {
    expect(ok({ payroll: { pay_day: 0 } }).success).toBe(false);
    expect(ok({ payroll: { pay_day: 32 } }).success).toBe(false);
    expect(ok({ payroll: { pay_day: 7.5 } }).success).toBe(false);
  });

  it('refuses probation and notice outside what an employment contract holds', () => {
    expect(ok({ employment: { probation_months: 61 } }).success).toBe(false);
    expect(ok({ employment: { probation_months: -1 } }).success).toBe(false);
    expect(ok({ employment: { notice_days: 366 } }).success).toBe(false);
    // The employee table's own CHECK allows 0-60 months and 0-365 days; these agree with it.
    expect(ok({ employment: { probation_months: 60, notice_days: 365 } }).success).toBe(true);
  });

  it('refuses a cycle, cut-off, regime or week-off the product does not have', () => {
    expect(ok({ payroll: { cycle: 'daily' } }).success).toBe(false);
    expect(ok({ payroll: { cutoff: '10th' } }).success).toBe(false);
    expect(ok({ tax_regime: 'newest' }).success).toBe(false);
    expect(ok({ week_off: { pattern: 'tuesday' } }).success).toBe(false);
    expect(ok({ week_off: { days: [7] } }).success).toBe(false);
  });

  it('bounds the checklists so a paste cannot become the policy', () => {
    expect(ok({ checklists: { joining: Array.from({ length: 31 }, (_, i) => `Doc ${i}`) } }).success).toBe(false);
    expect(ok({ checklists: { joining: [''] } }).success).toBe(false);
    expect(ok({ checklists: { joining: ['x'.repeat(121)] } }).success).toBe(false);
  });

  it('refuses a value that is not an object at all', () => {
    expect(hrDefaultsBody.safeParse({ value: 'monthly' }).success).toBe(false);
    expect(hrDefaultsBody.safeParse({}).success).toBe(false);
  });
});
