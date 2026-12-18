/**
 * The bodies the dashboard's onboarding sends, against the schemas that receive them.
 *
 * WHY THIS EXISTS. The dashboard's HRMS onboarding turns answers into ordinary HRMS calls (planJobs in
 * kinematic-dashboard/src/lib/onboarding.ts). Its own e2e drives those jobs against a stand-in server that
 * answers 201 to anything, so it proves the body that was SENT and not the body the server would ACCEPT.
 * Three of the twelve jobs shipped with a body this layer rejects outright:
 *
 *   leave types      accrual was { mode, daysPerYear }; the schema needs { mode, days, afterMonths }
 *   salary structure a component had no `code`, and `calc` was the string 'percent_of_ctc' rather than
 *                    an object { type, value } with a type from CALC_TYPES
 *   overtime rule    only { name, rateMultiplier, appliesTo: ['all'] }; five fields were missing and
 *                    'all' is not an employment type
 *
 * Each would have been a 400 on a real client's setup, and nothing in either repo's tests would have said
 * so. So the payloads live here as a contract: if a schema tightens, or the dashboard's shape drifts from
 * what is written below, this fails in the repo that owns the validation.
 *
 * Keep each payload a copy of what planJobs builds — same keys, same types, representative values.
 */
import {
  entityCreate, locationCreate, departmentCreate, designationCreate,
} from '../src/services/hrms/schemas';
import { shiftCreate, leaveTypeCreate, holidayListCreate } from '../src/services/hrms/time/schemas';
import { structureCreate, payrollSettingsBody } from '../src/services/hrms/payroll/schemas';
import { letterTemplateCreate } from '../src/services/hrms/lifecycle/schemas';
import { retentionCreate } from '../src/services/hrms/privacy5/schemas';
import { hrDefaultsBody } from '../src/services/hrms/schemas';

const UUID = '11111111-1111-4111-8111-111111111111';

/** Asserts the schema accepts the body, and says which field it refused when it does not. */
const accepts = (schema: { safeParse: (v: unknown) => { success: boolean; error?: { issues: Array<{ path: Array<string | number>; message: string }> } } }, body: unknown) => {
  const r = schema.safeParse(body);
  if (!r.success) {
    const why = (r.error?.issues ?? []).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    throw new Error(`refused: ${why}`);
  }
  expect(r.success).toBe(true);
};

describe('the bodies the onboarding sends are the bodies these schemas accept', () => {
  it('hr.entity — the legal entity', () => {
    accepts(entityCreate, { name: 'Vanrakshak Agro Private Limited', pan: 'AABCV1234K', gstin: '29AABCV1234K1Z5' });
    accepts(entityCreate, { name: 'Vanrakshak Agro Private Limited' });   // PAN and GSTIN are optional
  });

  it('hr.site — a location under it', () => {
    accepts(locationCreate, { entity_id: UUID, name: 'Pune plant', state: 'Maharashtra', city: 'Pune', metro: false });
  });

  it('hr.dept and hr.desig', () => {
    accepts(departmentCreate, { name: 'Sales' });
    accepts(designationCreate, { name: 'Area Sales Manager', grade: 'M1' });
    accepts(designationCreate, { name: 'Sales Officer' });                 // grade is optional
  });

  it('hr.shift', () => {
    accepts(shiftCreate, { name: 'General shift', start: '09:30', end: '18:30', break_minutes: 30, grace_minutes: 15 });
  });

  it('hr.leave — accrual needs mode, days AND afterMonths', () => {
    accepts(leaveTypeCreate, {
      name: 'Earned leave', code: 'EL', paid: true, audience: 'all',
      accrual: { mode: 'monthly', days: 1.25, afterMonths: 0 },
      carry_forward: { allowed: true, maxDays: 15, expiryMonths: 12 },
      encashment: { allowed: false, maxDays: 0, onExit: false },
    });
    // The shape that shipped, for the record: it is refused, which is the bug this file exists for.
    expect(leaveTypeCreate.safeParse({
      name: 'Earned leave', code: 'EL', paid: true, audience: 'all',
      accrual: { mode: 'monthly', daysPerYear: 15 },
      carry_forward: { allowed: true, maxDays: 15, expiryMonths: 12 },
      encashment: { allowed: false, maxDays: 0, onExit: false },
    }).success).toBe(false);
  });

  it('hr.holidays', () => {
    accepts(holidayListCreate, {
      name: '2027 holidays', state: 'Karnataka', year: 2027,
      holidays: [{ date: '2027-01-26', name: 'Republic Day', optional: false }],
    });
  });

  it('hr.structure — a component needs a code and calc as an object', () => {
    accepts(structureCreate, {
      name: 'Standard', description: 'Created during setup.', effective_from: '2026-04-01',
      components: [
        { code: 'BASIC', name: 'Basic', kind: 'earning', calc: { type: 'pct_ctc', value: 45 }, isWage: true, taxable: true, pfApplicable: true, esiApplicable: true, prorate: true, showInPayslip: true },
        { code: 'HRA', name: 'House rent allowance', kind: 'earning', calc: { type: 'pct_ctc', value: 20 }, isWage: false, taxable: true, pfApplicable: false, esiApplicable: true, prorate: true, showInPayslip: true },
        // A deduction, and the code shape a two-word name produces (the dashboard initialises at three
        // words or more, and joins below that) — both have to pass the same schema.
        { code: 'PROVIDENT_FUND', name: 'Provident fund', kind: 'deduction', calc: { type: 'pct_ctc', value: 12 }, isWage: false, taxable: false, pfApplicable: false, esiApplicable: false, prorate: true, showInPayslip: true },
      ],
    });
    // The shape that shipped.
    expect(structureCreate.safeParse({
      name: 'Standard', effective_from: '2026-04-01',
      components: [{ name: 'Basic', kind: 'earning', calc: 'percent_of_ctc', value: 45, order: 1 }],
    }).success).toBe(false);
  });

  it('hr.overtime — every field of the rule, and appliesTo takes employment types', () => {
    accepts(payrollSettingsBody, {
      overtime_rule: {
        name: 'Standard overtime', rateMultiplier: 2, quarterlyCapHours: 144, requiresConsent: true,
        minMinutes: 30, rateDivisor: 26, womenNightConsent: true,
        appliesTo: ['permanent', 'fixed_term', 'contract', 'daily_wage'],
      },
    });
    // The shape that shipped.
    expect(payrollSettingsBody.safeParse({
      overtime_rule: { name: 'Standard overtime', rateMultiplier: 2, appliesTo: ['all'] },
    }).success).toBe(false);
  });

  it('hr.letter', () => {
    accepts(letterTemplateCreate, { type: 'offer', name: 'Offer letter', body: 'Dear {{employee_name}},' });
  });

  it('hr.retention — anonymise, so the statutory history survives', () => {
    accepts(retentionCreate, {
      dataset: 'Employee records', keep_years: 8,
      basis: 'Set during setup. Statutory registers must be kept for the period the applicable Act requires.',
      action: 'anonymise',
    });
  });

  it('hr.defaults — the one policy row', () => {
    accepts(hrDefaultsBody, {
      value: {
        payroll: { cycle: 'monthly', cutoff: 'last_day', pay_day: 7 },
        statutory: { pf: true, esi: false, pt: true, lwf: false, tds: true, gratuity: false },
        tax_regime: 'new',
        employment: { probation_months: 6, notice_days: 30 },
        checklists: { joining: ['PAN card'], exit: ['Handover complete'] },
        week_off: { pattern: 'sat_sun', days: [6, 0], alternate: false },
      },
    });
  });
});
