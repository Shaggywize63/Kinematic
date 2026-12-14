import fs from 'fs';
import path from 'path';
import {
  HR_AREAS, HR_STEP_AREAS, HR_STEP_IDS, HR_STEP_LABEL, HR_STEPS_BUILT, LEAVE_TYPE_TEMPLATES,
  clockTime, hrAreaOf, hrDraftIsUsable, hrStepFor, hrTemplate, leaveCode, sanitiseHrDraft,
  type HrArea,
} from '../src/services/onboarding/onboardingHrms';
import {
  INDUSTRY_IDS, STEP_IDS, STEP_LABEL, answersSummary, hasHrArea, mergeAnswers, modulesFromRows, stepsFor,
} from '../src/services/onboarding/onboardingModel';

/**
 * HRMS ONBOARDING — the questionnaire that sets a client's HR up.
 *
 * Two rules carry over from the rest of onboarding and are what these tests defend:
 *
 *   1. A client is only ever ASKED about areas the operator activated. Onboarding configures a client
 *      by calling the product's ordinary routes, so a step offered for a module they do not hold would
 *      end in a 403 at the build — and an answer stored for it would be a setting nobody can apply.
 *   2. Nothing an LLM returns reaches a settings table unchecked, and nothing waits on the AI.
 */

const grant = (...ids: string[]) => ids.map((id) => ({ module_id: id, package: id.startsWith('hrms_') ? 'hrms' : 'field_force' }));
const hrms = (...areas: HrArea[]) => grant(...areas.map((a) => `hrms_${a}`));

describe('the HRMS areas onboarding knows about', () => {
  it('are exactly the modules the product registers', () => {
    // If a 28th HRMS module is added, it must land in a step — otherwise the client buys an area that
    // onboarding never asks a single question about. Kept honest against the migration itself.
    const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', 'hrms_modules_registration.sql'), 'utf8');
    const registered = [...sql.matchAll(/^\s*\('hrms_([a-z_]+)',/gm)].map((m) => m[1]).sort();
    expect([...HR_AREAS].sort()).toEqual(registered);
  });

  it('each belong to exactly one step', () => {
    for (const area of HR_AREAS) {
      const owning = HR_STEP_IDS.filter((s) => (HR_STEP_AREAS[s] as readonly HrArea[]).includes(area));
      expect({ area, steps: owning.length }).toEqual({ area, steps: 1 });
      expect(hrStepFor(area)).toBe(owning[0]);
    }
  });

  it('are reachable from a module id, and nothing else is', () => {
    expect(hrAreaOf('hrms_payroll')).toBe('payroll');
    expect(hrAreaOf('hrms_not_a_thing')).toBeNull();
    expect(hrAreaOf('crm')).toBeNull();
    expect(hrAreaOf('hr')).toBeNull();            // the legacy people-package module, not HRMS
    expect(hrAreaOf(null)).toBeNull();
    expect(hrAreaOf(42)).toBeNull();
  });

  it('every step has a label, and every label a step', () => {
    for (const s of HR_STEP_IDS) {
      expect(HR_STEP_LABEL[s]).toBeTruthy();
      expect(STEP_IDS).toContain(s);
      expect(STEP_LABEL[s]).toBe(HR_STEP_LABEL[s]);
    }
  });
});

describe('which steps a client is walked through', () => {
  it('offers no HR step to a client with no HR', () => {
    const m = modulesFromRows(grant('attendance', 'crm'));
    expect(m.hr_areas).toEqual([]);
    expect(stepsFor(m).filter((s) => s.startsWith('hr_'))).toEqual([]);
  });

  it('offers only the steps whose areas were granted', () => {
    const m = modulesFromRows(hrms('core', 'payroll'));
    expect(stepsFor(m).filter((s) => s.startsWith('hr_'))).toEqual(['hr_org', 'hr_payroll']);
    expect(m.hr_time).toBe(false);
    expect(m.hr_talent).toBe(false);
  });

  it('offers only the steps that have a screen, and holds the rest back whole', () => {
    // Every area is granted here, so this is the full offer. A step withheld for want of a screen must
    // still keep its flag and its place in HR_STEP_AREAS, so the client's answers and the operator's
    // summary survive the gap — withholding is about what is ASKED, not about forgetting the area.
    const all = modulesFromRows(hrms(...HR_AREAS));
    expect(stepsFor(all).filter((s) => s.startsWith('hr_'))).toEqual([...HR_STEPS_BUILT]);
    for (const s of HR_STEPS_BUILT) expect(HR_STEP_IDS).toContain(s);
    for (const s of HR_STEP_IDS) expect(all[s]).toBe(true);
  });

  it('offers a grouped step when ANY one of its areas is held', () => {
    // Recruitment alone is enough for the talent step; the questions inside it are gated per area.
    const m = modulesFromRows(hrms('recruitment'));
    expect(m.hr_talent).toBe(true);
    expect(hasHrArea(m, 'recruitment')).toBe(true);
    expect(hasHrArea(m, 'performance')).toBe(false);
  });

  it('puts the HR steps after the business step, which KINI drafts from', () => {
    const m = modulesFromRows(hrms('core'));
    const order = stepsFor(m);
    expect(order.indexOf('business')).toBeLessThan(order.indexOf('hr_org'));
    expect(order.indexOf('hr_org')).toBeLessThan(order.indexOf('build'));
  });

  it('decides whether KINI may draft an HR setup at all', () => {
    // The gate POST /onboarding/draft { kind: 'hr_setup' } applies: any built HR step being asked is
    // enough, because one draft feeds the structure, the shifts and leave, and the salary heads.
    const mayDraft = (m: ReturnType<typeof modulesFromRows>) => HR_STEPS_BUILT.some((s) => stepsFor(m).includes(s));
    expect(mayDraft(modulesFromRows(grant('attendance', 'crm')))).toBe(false);
    expect(mayDraft(modulesFromRows([]))).toBe(false);
    // The withheld steps do not open the draft on their own — there is no screen to show it on.
    expect(mayDraft(modulesFromRows(hrms('recruitment')))).toBe(false);
    for (const area of ['core', 'time', 'payroll'] as const) expect(mayDraft(modulesFromRows(hrms(area)))).toBe(true);
  });

  it('never reads an empty grant list as full access', () => {
    // The lenient "empty means everything" fallback exists for legacy clients on other modules. It must
    // never reach HRMS, which holds PANs, bank accounts and dates of birth.
    const none = modulesFromRows([]);
    for (const s of HR_STEP_IDS) expect(none[s]).toBe(false);
    expect(none.hr_areas).toEqual([]);
    expect(modulesFromRows(null).hr_areas).toEqual([]);
  });
});

describe('answers for an area the client does not hold', () => {
  it('are dropped rather than stored', () => {
    const m = modulesFromRows(hrms('core'));
    const allowed = stepsFor(m);
    const merged = mergeAnswers({}, { hr_org: { entity_name: 'Acme' }, hr_payroll: { cycle: 'monthly' } }, allowed);
    expect(merged.hr_org).toEqual({ entity_name: 'Acme' });
    expect(merged.hr_payroll).toBeUndefined();
  });
});

describe('sanitising what KINI returns', () => {
  it('keeps a sensible draft', () => {
    const d = sanitiseHrDraft({
      departments: [{ name: 'Production' }, { name: 'Quality' }],
      designations: [{ name: 'Plant Head', grade: 'M4' }, { name: 'Operator', grade: '' }],
      leave_types: [{ code: 'cl', name: 'Casual leave', paid: true, annual: 12, accrual: 'monthly', carry_forward: false, audience: 'all' }],
      shifts: [{ name: 'A', start: '6:00', end: '14:00', break_minutes: 30 }],
      salary_components: [{ name: 'Basic', kind: 'earning', of_ctc_pct: 50 }],
    });
    expect(d.departments.map((x) => x.name)).toEqual(['Production', 'Quality']);
    expect(d.designations[1]).toEqual({ name: 'Operator', grade: null });
    expect(d.leave_types[0]).toMatchObject({ code: 'CL', annual: 12, accrual: 'monthly' });
    expect(d.shifts[0]).toEqual({ name: 'A', start: '06:00', end: '14:00', break_minutes: 30 });
    expect(hrDraftIsUsable(d)).toBe(true);
  });

  it('refuses nonsense without throwing', () => {
    for (const junk of [null, undefined, 42, 'nope', [], { departments: 'Production' }]) {
      const d = sanitiseHrDraft(junk);
      expect(d.departments).toEqual([]);
      expect(hrDraftIsUsable(d)).toBe(false);
    }
  });

  it('clamps a leave quota to days a policy could really carry', () => {
    const d = sanitiseHrDraft({
      departments: [{ name: 'A' }, { name: 'B' }],
      designations: [{ name: 'X' }, { name: 'Y' }],
      leave_types: [
        { code: 'CL', name: 'Casual', paid: true, annual: 4000, accrual: 'monthly' },
        { code: 'SL', name: 'Sick', paid: true, annual: -5, accrual: 'weirdly' },
      ],
    });
    expect(d.leave_types[0].annual).toBe(12);          // out of range -> the sane default, not 4000
    expect(d.leave_types[1].annual).toBe(12);
    expect(d.leave_types[1].accrual).toBe('monthly');  // an accrual mode the product does not have
  });

  it('gives an unpaid type no entitlement to spend', () => {
    const d = sanitiseHrDraft({
      departments: [{ name: 'A' }, { name: 'B' }], designations: [{ name: 'X' }, { name: 'Y' }],
      leave_types: [{ code: 'LOP', name: 'Loss of pay', paid: false, annual: 20 }],
    });
    expect(d.leave_types[0]).toMatchObject({ paid: false, annual: 0 });
  });

  it('drops a shift that is not a real span', () => {
    const base = { departments: [{ name: 'A' }, { name: 'B' }], designations: [{ name: 'X' }, { name: 'Y' }] };
    const bad = sanitiseHrDraft({ ...base, shifts: [
      { name: 'Broken', start: '9', end: '18' },
      { name: 'Same', start: '09:00', end: '09:00' },
      { name: 'Impossible', start: '25:00', end: '26:00' },
      { name: 'Night', start: '22:00', end: '06:00' },
    ] });
    // A night shift crossing midnight is legitimate and kept; the other three are not times at all.
    expect(bad.shifts.map((s) => s.name)).toEqual(['Night']);
  });

  it('never lets earnings add up to more than the CTC they split', () => {
    const d = sanitiseHrDraft({
      departments: [{ name: 'A' }, { name: 'B' }], designations: [{ name: 'X' }, { name: 'Y' }],
      salary_components: [
        { name: 'Basic', kind: 'earning', of_ctc_pct: 60 },
        { name: 'HRA', kind: 'earning', of_ctc_pct: 30 },
        { name: 'Special', kind: 'earning', of_ctc_pct: 40 },  // would take it to 130%
        { name: 'PF', kind: 'deduction', of_ctc_pct: 12 },
      ],
    });
    const earnings = d.salary_components.filter((c) => c.kind === 'earning');
    expect(earnings.reduce((t, c) => t + c.of_ctc_pct, 0)).toBeLessThanOrEqual(100);
    expect(earnings.map((c) => c.name)).toEqual(['Basic', 'HRA']);
    // A deduction is not part of that split and still comes through.
    expect(d.salary_components.some((c) => c.kind === 'deduction')).toBe(true);
  });

  it('de-duplicates and caps the lists', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ name: `Dept ${i}` }));
    const d = sanitiseHrDraft({
      departments: [...many, { name: 'Dept 0' }, { name: '  dept 0  ' }],
      designations: [{ name: 'X' }, { name: 'Y' }],
    });
    expect(d.departments.length).toBeLessThanOrEqual(12);
    expect(new Set(d.departments.map((x) => x.name.toLowerCase())).size).toBe(d.departments.length);
  });

  it('cleans a leave code to what the column accepts', () => {
    expect(leaveCode('c-l 1', 'LV')).toBe('CL1');
    expect(leaveCode('', 'LV')).toBe('LV');
    expect(leaveCode('!!!', 'LV')).toBe('LV');
    expect(leaveCode('ABCDEFGHIJKLMNOPQRST', 'LV')).toHaveLength(16);
  });

  it('reads a clock time or refuses it', () => {
    expect(clockTime('9:05')).toBe('09:05');
    expect(clockTime('23:59')).toBe('23:59');
    expect(clockTime('24:00')).toBeNull();
    expect(clockTime('09:60')).toBeNull();
    expect(clockTime('9.30')).toBeNull();
    expect(clockTime('')).toBeNull();
  });
});

describe('the template used when the AI is unavailable', () => {
  it('covers every industry the business step can store', () => {
    // A key that is not one of the product's own industry ids would never be looked up, and the client
    // would silently get the generic structure. This is the test that caught exactly that.
    for (const id of INDUSTRY_IDS) {
      const t = hrTemplate(id);
      expect(hrDraftIsUsable(t)).toBe(true);
      expect(t.source).toBe('template');
      expect(t.leave_types.length).toBeGreaterThan(2);
      expect(t.salary_components.length).toBeGreaterThan(0);
      expect(t.shifts.length).toBeGreaterThan(0);
    }
  });

  it('is specific where we know the industry and generic where we do not', () => {
    expect(hrTemplate('fmcg').departments.map((d) => d.name)).toContain('Distribution');
    expect(hrTemplate('other').departments.map((d) => d.name)).toContain('Operations');
    expect(hrTemplate(null).departments.map((d) => d.name)).toEqual(hrTemplate('other').departments.map((d) => d.name));
  });

  it('always includes somewhere to put an unpaid day', () => {
    for (const id of INDUSTRY_IDS) {
      expect(hrTemplate(id).leave_types.some((l) => !l.paid)).toBe(true);
    }
  });

  it('splits CTC to exactly 100%', () => {
    const earnings = hrTemplate('fmcg').salary_components.filter((c) => c.kind === 'earning');
    expect(earnings.reduce((t, c) => t + c.of_ctc_pct, 0)).toBe(100);
  });

  it('offers the statutory leave types a person would expect to see', () => {
    const codes = LEAVE_TYPE_TEMPLATES.map((t) => t.code);
    expect(codes).toEqual(expect.arrayContaining(['CL', 'SL', 'EL', 'ML', 'LOP']));
    expect(LEAVE_TYPE_TEMPLATES.find((t) => t.code === 'ML')?.audience).toBe('female');
    expect(LEAVE_TYPE_TEMPLATES.find((t) => t.code === 'LOP')?.paid).toBe(false);
  });
});

describe('what the operator sees of a client HR run', () => {
  it('renders a section per HR step that was answered', () => {
    const sections = answersSummary({
      hr_org: { entity_name: 'Acme Industries Pvt Ltd', departments: [{ name: 'Production' }], code_prefix: 'ACM', source: 'ai' },
      hr_time: { week_off: 'Sunday only', leave_types: [{ name: 'Casual leave' }], grace_minutes: 15 },
      hr_payroll: { cycle: 'monthly', statutory: ['pf', 'esi'] },
      hr_privacy: { fields: { pan: 'hr_only' }, log_access: true },
      hr_control: { wage_access: false, rule_families: ['statutory'] },
    });
    const byStep = Object.fromEntries(sections.map((s) => [s.step, s]));
    expect(byStep.hr_org.label).toBe('Company & structure');
    expect(byStep.hr_org.lines.join(' ')).toContain('Acme Industries Pvt Ltd');
    expect(byStep.hr_org.lines.join(' ')).toContain('drafted by KINI');
    expect(byStep.hr_time.lines.join(' ')).toContain('Casual leave');
    expect(byStep.hr_payroll.lines.join(' ')).toContain('pf, esi');
    expect(byStep.hr_privacy.lines.join(' ')).toContain('pan: hr_only');
    // false must read as "no", not vanish — an operator needs to see the answer was given.
    expect(byStep.hr_control.lines.join(' ')).toContain('Earned-wage access: no');
  });

  it('leaves out an HR step with nothing in it', () => {
    const steps = answersSummary({ hr_org: {}, hr_time: {} }).map((s) => s.step);
    expect(steps).not.toContain('hr_org');
    expect(steps).not.toContain('hr_time');
  });

  it('survives junk in every HR step without throwing', () => {
    const junk: Record<string, unknown> = {};
    for (const s of HR_STEP_IDS) junk[s] = { departments: 'not an array', fields: 7, statutory: { nope: true } };
    expect(() => answersSummary(junk)).not.toThrow();
    expect(() => answersSummary({ hr_privacy: { fields: [] } })).not.toThrow();
  });
});
