/**
 * HRMS onboarding — the pure part: what a client is asked when they buy HR, and how KINI's answer is
 * made safe before any of it reaches a settings table.
 *
 * Nothing here touches the database or the network. It is the HRMS half of `onboardingModel.ts` and
 * keeps that file's two rules:
 *
 *  1. **A client is only ever asked about areas the operator activated.** Every step below follows the
 *     module its own endpoints are gated on (`requireHrmsModule` in routes/hrms.routes.ts), and every
 *     QUESTION inside a grouped step follows its own area. A client with Payroll but not Talent is
 *     never asked about review cycles, because the route that would save the answer would 403.
 *  2. **Nothing an LLM returns reaches a settings table unchecked.** `sanitiseHrDraft` reduces whatever
 *     comes back to names, codes and figures the product really has, with bounded counts and slugged
 *     codes — and when the model is unavailable or returns nonsense, `hrTemplate` is used instead, so
 *     onboarding never waits on an AI.
 *
 * WHY THE STEPS ARE GROUPED THE WAY THEY ARE. There are 27 HRMS modules and nobody will answer 27
 * screens of questions. They are grouped into nine steps by what a person sets up in one sitting — an
 * org structure, then time and leave, then pay, and so on — and a step appears when the client holds
 * ANY module in it. Inside a step, each question is gated on its own module, so the grouping never
 * grants anybody a question they cannot save.
 *
 * WHAT IS DELIBERATELY NOT ASKED. Four areas are features rather than configuration — the monitoring
 * ledger, the what-if simulator, rule radar's watch list and pay-run checks all read what the other
 * areas set up. They appear in `hr_control` only as the handful of switches they genuinely own
 * (which rule families to watch, and the thresholds a pay-run check warns at), not as a screen each.
 */

// ── the areas, as onboarding talks about them ────────────────────────────────

/**
 * Every HRMS module id, minus its `hrms_` prefix. This is the set the routes enforce — kept in step
 * with `migrations/hrms_modules_registration.sql` by tests/hrmsModuleCatalog.test.ts.
 */
export const HR_AREAS = [
  'core', 'time', 'payroll', 'lifecycle', 'privacy',
  'bridge', 'paychecks', 'fieldpay', 'leave_bridge', 'identity',
  'simulate', 'radar', 'contract', 'wage', 'kiosk', 'verify', 'monitoring',
  'recruitment', 'performance', 'learning', 'talent', 'planning',
  'engagement', 'assets', 'benefits', 'compensation', 'timesheets',
] as const;
export type HrArea = typeof HR_AREAS[number];

export const isHrArea = (v: unknown): v is HrArea =>
  typeof v === 'string' && (HR_AREAS as readonly string[]).includes(v);

/** `hrms_payroll` -> `payroll`; anything that is not an HRMS module id -> null. */
export function hrAreaOf(moduleId: unknown): HrArea | null {
  if (typeof moduleId !== 'string' || !moduleId.startsWith('hrms_')) return null;
  const area = moduleId.slice('hrms_'.length);
  return isHrArea(area) ? area : null;
}

/** Which areas each grouped step covers. A step is offered when the client holds any one of them. */
export const HR_STEP_AREAS = {
  hr_org: ['core'],
  hr_time: ['time'],
  hr_payroll: ['payroll'],
  hr_lifecycle: ['lifecycle'],
  hr_privacy: ['privacy'],
  hr_field: ['bridge', 'paychecks', 'fieldpay', 'leave_bridge', 'identity'],
  hr_talent: ['recruitment', 'performance', 'learning', 'talent', 'planning'],
  hr_workplace: ['engagement', 'assets', 'benefits', 'compensation', 'timesheets'],
  hr_control: ['contract', 'wage', 'kiosk', 'verify', 'radar', 'simulate', 'monitoring'],
} as const satisfies Record<string, readonly HrArea[]>;

export type HrStepId = keyof typeof HR_STEP_AREAS;
export const HR_STEP_IDS = Object.keys(HR_STEP_AREAS) as HrStepId[];

/**
 * The steps that have a SCREEN and an APPLY today, and are therefore offered to a client.
 *
 * The other four are grouped steps whose areas do have real configuration endpoints — they are named
 * below with the route each question would write to — but the screens and jobs are not built yet, and
 * a step offered without them is a dead end mid-wizard. So they are withheld here rather than left
 * half-wired, and added as each one's screens land:
 *
 *   hr_field      POST /hrms/fieldpay/plans · POST /hrms/leave-bridge/map · POST /hrms/identity/from-logins
 *   hr_talent     POST /hrms/performance/cycle · /hrms/learning/courses · /hrms/talent/roles · /hrms/planning/plan
 *   hr_workplace  POST /hrms/engagement/surveys · /hrms/benefits/plans · /hrms/compensation/bands · PUT /hrms/timesheets/policy
 *   hr_control    POST /hrms/contract/contractors · PUT /hrms/wage/policy · POST /hrms/kiosk/rules
 *
 * `HR_STEP_AREAS` deliberately keeps all nine, so the area-to-step mapping and the summary stay whole
 * and a client's stored answers survive the gap.
 */
export const HR_STEPS_BUILT: readonly HrStepId[] = ['hr_org', 'hr_time', 'hr_payroll', 'hr_lifecycle', 'hr_privacy'];

export const HR_STEP_LABEL: Record<HrStepId, string> = {
  hr_org: 'Company & structure',
  hr_time: 'Attendance & leave',
  hr_payroll: 'Payroll',
  hr_lifecycle: 'Joining & exit',
  hr_privacy: 'Privacy',
  hr_field: 'HR from the field app',
  hr_talent: 'Hiring, reviews & learning',
  hr_workplace: 'Workplace',
  hr_control: 'Compliance & contractors',
};

/** Every area is covered by exactly one step — the property tests/hrmsOnboarding.test.ts pins. */
export const hrStepFor = (area: HrArea): HrStepId =>
  (HR_STEP_IDS.find((s) => (HR_STEP_AREAS[s] as readonly HrArea[]).includes(area)) ?? 'hr_org');

// ── catalogues the answers are held to ───────────────────────────────────────

/**
 * Week-off patterns, as Indian employers actually run them. `days` is Sunday-indexed (0 = Sunday), and
 * `alternate` means the second of the two days is off every other week — which is the common one, and
 * the one a plain "weekly off" field cannot express.
 */
export const WEEK_OFF_PATTERNS: ReadonlyArray<{ id: string; label: string; days: number[]; alternate?: boolean }> = [
  { id: 'sunday', label: 'Sunday only', days: [0] },
  { id: 'sat_sun', label: 'Saturday and Sunday', days: [6, 0] },
  { id: 'alt_sat', label: 'Sunday, and alternate Saturdays', days: [0, 6], alternate: true },
  { id: 'none', label: 'No fixed weekly off (roster)', days: [] },
];
export const WEEK_OFF_IDS = WEEK_OFF_PATTERNS.map((p) => p.id);

/**
 * The leave types nearly every Indian employer has, with the figures they usually carry. Offered as
 * tick-and-adjust rather than a blank list: somebody setting up HR for the first time should not have
 * to invent casual leave from nothing, and a wrong accrual mode is painful to unpick after a year of
 * balances. Shapes match `leaveTypeCreate` in services/hrms/time/schemas.ts exactly.
 */
export const LEAVE_TYPE_TEMPLATES: ReadonlyArray<{
  code: string; name: string; paid: boolean; annual: number;
  accrual: 'none' | 'monthly' | 'yearly' | 'on_joining';
  carry_forward: boolean; audience: 'all' | 'female' | 'male'; note: string;
}> = [
  { code: 'CL', name: 'Casual leave', paid: true, annual: 12, accrual: 'monthly', carry_forward: false, audience: 'all', note: 'Short, same-week absences. Usually does not carry forward.' },
  { code: 'SL', name: 'Sick leave', paid: true, annual: 12, accrual: 'monthly', carry_forward: false, audience: 'all', note: 'A medical certificate is normally asked for after 3 days.' },
  { code: 'EL', name: 'Earned leave', paid: true, annual: 18, accrual: 'monthly', carry_forward: true, audience: 'all', note: 'Accrues and carries forward; often encashable on exit.' },
  { code: 'ML', name: 'Maternity leave', paid: true, annual: 182, accrual: 'on_joining', carry_forward: false, audience: 'female', note: '26 weeks under the Maternity Benefit Act for the first two children.' },
  { code: 'PL', name: 'Paternity leave', paid: true, annual: 5, accrual: 'on_joining', carry_forward: false, audience: 'male', note: 'Not statutory in India; set it if the company offers it.' },
  { code: 'LOP', name: 'Loss of pay', paid: false, annual: 0, accrual: 'none', carry_forward: false, audience: 'all', note: 'Unpaid. Every employer needs one so payroll has somewhere to put it.' },
  { code: 'COMP', name: 'Compensatory off', paid: true, annual: 0, accrual: 'none', carry_forward: false, audience: 'all', note: 'Granted against a day worked on a weekly off or holiday.' },
];
export const LEAVE_TYPE_CODES = LEAVE_TYPE_TEMPLATES.map((t) => t.code);

/** The statutory deductions a payroll run can apply. Each is a plain yes/no the client answers. */
export const STATUTORY_FLAGS: ReadonlyArray<{ id: string; label: string; hint: string }> = [
  { id: 'pf', label: 'Provident Fund (EPF)', hint: 'Compulsory at 20 or more employees; voluntary below that.' },
  { id: 'esi', label: "Employees' State Insurance (ESI)", hint: 'Applies to employees under the wage ceiling at a covered establishment.' },
  { id: 'pt', label: 'Professional tax', hint: 'A state tax. Deducted per state slab where the site is.' },
  { id: 'lwf', label: 'Labour Welfare Fund', hint: 'A state fund, deducted once or twice a year.' },
  { id: 'tds', label: 'Income tax (TDS)', hint: 'Deducted monthly against the declaration each person submits.' },
  { id: 'gratuity', label: 'Gratuity provision', hint: 'Payable after five years; provisioned monthly.' },
];
export const STATUTORY_IDS = STATUTORY_FLAGS.map((f) => f.id);

export const PAY_CYCLES = ['monthly', 'fortnightly', 'weekly'] as const;
export const CUTOFF_CHOICES = ['last_day', '25th', '20th', '15th'] as const;
export const REVIEW_CADENCES = ['annual', 'half_yearly', 'quarterly', 'continuous'] as const;
export const RATING_SCALES = ['5_point', '4_point', '3_point', 'none'] as const;
export const TIMESHEET_GRAINS = ['day', 'half_day', 'hour', 'task'] as const;
export const SURVEY_CADENCES = ['monthly', 'quarterly', 'half_yearly', 'annual', 'never'] as const;

/** Asset categories a workplace issues. Tick-and-extend, same reasoning as the leave types. */
export const ASSET_CATEGORIES = ['Laptop', 'Mobile phone', 'SIM card', 'Vehicle', 'Uniform', 'Tools', 'ID card', 'Furniture'] as const;

/** Documents a joiner is asked for. The lifecycle checklist is built from whichever are ticked. */
export const JOINING_DOCUMENTS = [
  'Offer letter (signed)', 'PAN card', 'Aadhaar', 'Bank passbook or cancelled cheque',
  'Previous payslips', 'Relieving letter', 'Educational certificates', 'Photograph',
  'Address proof', 'Medical fitness certificate',
] as const;

/** What an exiting employee is taken through. */
export const EXIT_STEPS = [
  'Resignation accepted', 'Handover note', 'Assets returned', 'Final attendance confirmed',
  'Full and final settlement', 'Relieving letter issued', 'Experience letter issued', 'Access revoked',
] as const;

/** Which personal fields a role may see. The privacy step sets one of these per field. */
export const PRIVACY_AUDIENCES = ['hr_only', 'hr_and_manager', 'everyone'] as const;
export const PRIVATE_FIELDS = ['pan', 'bank', 'dob', 'salary', 'address', 'mobile'] as const;

/** The rule families rule radar can watch. */
export const RULE_FAMILIES = [
  { id: 'statutory', label: 'Statutory deductions and filings' },
  { id: 'leave', label: 'Leave balances going negative' },
  { id: 'attendance', label: 'Unrecorded days before a pay run' },
  { id: 'contract', label: 'Contractor compliance documents expiring' },
  { id: 'wage', label: 'Minimum wage against the state floor' },
] as const;
export const RULE_FAMILY_IDS = RULE_FAMILIES.map((r) => r.id);

// ── the draft KINI is asked for ──────────────────────────────────────────────

export interface HrDepartment { name: string }
export interface HrDesignation { name: string; grade: string | null }
export interface HrLeaveType {
  code: string; name: string; paid: boolean; annual: number;
  accrual: 'none' | 'monthly' | 'yearly' | 'on_joining';
  carry_forward: boolean; audience: 'all' | 'female' | 'male';
}
export interface HrShift { name: string; start: string; end: string; break_minutes: number }
export interface HrSalaryComponent { name: string; kind: 'earning' | 'deduction'; of_ctc_pct: number }

export interface HrDraft {
  departments: HrDepartment[];
  designations: HrDesignation[];
  leave_types: HrLeaveType[];
  shifts: HrShift[];
  salary_components: HrSalaryComponent[];
  source: 'ai' | 'template';
}

export const MAX_HR_DEPARTMENTS = 12;
export const MAX_HR_DESIGNATIONS = 14;
export const MAX_HR_LEAVE_TYPES = 8;
export const MAX_HR_SHIFTS = 4;
export const MAX_HR_COMPONENTS = 8;

const ACCRUALS = new Set(['none', 'monthly', 'yearly', 'on_joining']);
const AUDIENCES = new Set(['all', 'female', 'male']);

const text = (v: unknown, max: number): string =>
  String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** A leave code as the product stores it: letters and digits, upper case, at most 16 (schemas.ts text(16)). */
export function leaveCode(raw: unknown, fallback: string): string {
  const cleaned = String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 16);
  return cleaned || fallback;
}

/** "9:5" and "9.30" are not times. Anything that is not HH:MM in a real day is refused. */
export function clockTime(raw: unknown): string | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(raw ?? '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isInteger(h) || !Number.isInteger(min) || h > 23 || min > 59) return null;
  return `${String(h).padStart(2, '0')}:${m[2]}`;
}

const wholeInRange = (v: unknown, min: number, max: number, fallback: number): number => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
};

/** Case- and space-insensitive de-duplication, keeping the first spelling the model offered. */
function dedupeBy<T>(rows: T[], key: (row: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const row of rows) {
    const k = key(row).toLowerCase().replace(/\s+/g, ' ');
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(row);
  }
  return out;
}

/**
 * Reduce whatever the model returned to an HR setup the product can actually create.
 *
 * Every figure is clamped to a range a real policy lives in rather than merely being "a number": a
 * model that offers 400 days of casual leave, a shift that ends before it starts, or salary components
 * summing to 300% of CTC would each be accepted by a looser check and then be somebody's payroll.
 */
export function sanitiseHrDraft(raw: unknown): Omit<HrDraft, 'source'> {
  const o = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const arr = (v: unknown): Record<string, unknown>[] =>
    (Array.isArray(v) ? v : []).filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x));

  const departments = dedupeBy(
    arr(o.departments).map((d) => ({ name: text(d.name, 60) })).filter((d) => d.name.length > 1),
    (d) => d.name,
  ).slice(0, MAX_HR_DEPARTMENTS);

  const designations = dedupeBy(
    arr(o.designations).map((d) => ({
      name: text(d.name, 60),
      grade: text(d.grade, 16) || null,
    })).filter((d) => d.name.length > 1),
    (d) => d.name,
  ).slice(0, MAX_HR_DESIGNATIONS);

  const leave_types = dedupeBy(
    arr(o.leave_types).map((l) => {
      const name = text(l.name, 100);
      const accrual = String(l.accrual ?? '');
      const audience = String(l.audience ?? '');
      const paid = l.paid !== false;
      return {
        name,
        code: leaveCode(l.code, name.slice(0, 2).toUpperCase() || 'LV'),
        paid,
        // An unpaid type with a quota is a contradiction; loss of pay has no entitlement to spend.
        annual: paid ? wholeInRange(l.annual, 0, 200, 12) : 0,
        accrual: (ACCRUALS.has(accrual) ? accrual : 'monthly') as HrLeaveType['accrual'],
        carry_forward: l.carry_forward === true,
        audience: (AUDIENCES.has(audience) ? audience : 'all') as HrLeaveType['audience'],
      };
    }).filter((l) => l.name.length > 1),
    (l) => l.code,
  ).slice(0, MAX_HR_LEAVE_TYPES);

  const shifts = dedupeBy(
    arr(o.shifts).map((s) => {
      const start = clockTime(s.start);
      const end = clockTime(s.end);
      return start && end && start !== end
        ? { name: text(s.name, 80) || 'General', start, end, break_minutes: wholeInRange(s.break_minutes, 0, 240, 30) }
        : null;
    }).filter((s): s is HrShift => !!s),
    (s) => s.name,
  ).slice(0, MAX_HR_SHIFTS);

  // Earnings are a split of CTC, so they cannot add up to more than it. Anything over 100% in total is
  // dropped from the end rather than silently rescaled — a rescale would invent a structure nobody chose.
  const components: HrSalaryComponent[] = [];
  let earningPct = 0;
  for (const c of arr(o.salary_components)) {
    if (components.length >= MAX_HR_COMPONENTS) break;
    const name = text(c.name, 60);
    if (name.length < 2) continue;
    const kind: HrSalaryComponent['kind'] = c.kind === 'deduction' ? 'deduction' : 'earning';
    const pct = wholeInRange(c.of_ctc_pct, 0, 100, 0);
    if (pct <= 0) continue;
    if (kind === 'earning') {
      if (earningPct + pct > 100) continue;
      earningPct += pct;
    }
    components.push({ name, kind, of_ctc_pct: pct });
  }

  return { departments, designations, leave_types, shifts, salary_components: dedupeBy(components, (c) => c.name) };
}

/** Enough of a setup to be worth showing instead of the template. */
export function hrDraftIsUsable(d: Omit<HrDraft, 'source'>): boolean {
  return d.departments.length >= 2 && d.designations.length >= 2;
}

// ── the fallback, per industry ───────────────────────────────────────────────

const BASE_LEAVE: HrLeaveType[] = LEAVE_TYPE_TEMPLATES
  .filter((t) => ['CL', 'SL', 'EL', 'LOP'].includes(t.code))
  .map(({ code, name, paid, annual, accrual, carry_forward, audience }) =>
    ({ code, name, paid, annual, accrual, carry_forward, audience }));

const GENERAL_SHIFT: HrShift[] = [{ name: 'General', start: '09:30', end: '18:30', break_minutes: 45 }];

/**
 * A salary structure as Indian payroll is normally built: Basic at 50% of CTC (the figure PF and
 * gratuity are computed on), HRA at half of Basic, and the rest as allowances. Every tenant edits this,
 * but a client who edits something sensible gets there faster than one staring at an empty page.
 */
const BASE_COMPONENTS: HrSalaryComponent[] = [
  { name: 'Basic', kind: 'earning', of_ctc_pct: 50 },
  { name: 'House rent allowance', kind: 'earning', of_ctc_pct: 25 },
  { name: 'Special allowance', kind: 'earning', of_ctc_pct: 25 },
];

/**
 * Keyed by the product's OWN industry ids — `INDUSTRIES` in onboardingModel.ts, which is what the
 * business step stores. A key that is not in that list would never be looked up and the client would
 * silently get the generic structure, so tests/hrmsOnboarding.test.ts asserts the two agree in both
 * directions. (`other` deliberately has none: it means "something else", and guessing a structure for
 * an unknown business is exactly what the generic one is for.)
 */
const INDUSTRY_STRUCTURE: Record<string, { departments: string[]; designations: Array<[string, string | null]> }> = {
  fmcg: {
    departments: ['Sales', 'Distribution', 'Marketing', 'Supply Chain', 'Finance', 'HR & Admin'],
    designations: [['Regional Sales Manager', 'M3'], ['Area Sales Manager', 'M2'], ['Territory Sales Incharge', 'E2'], ['Sales Officer', 'E1'], ['Merchandiser', 'E1'], ['Distributor Salesman', 'W1']],
  },
  building: {
    departments: ['Sales', 'Dealer Network', 'Projects', 'Logistics', 'Technical Services', 'Accounts', 'HR & Admin'],
    designations: [['Regional Manager', 'M3'], ['Area Sales Manager', 'M2'], ['Technical Sales Engineer', 'E2'], ['Dealer Sales Officer', 'E1'], ['Site Supervisor', 'E1'], ['Loader', 'W1']],
  },
  pharma: {
    departments: ['Sales', 'Marketing', 'Quality Assurance', 'Quality Control', 'Manufacturing', 'Regulatory Affairs', 'HR & Admin'],
    designations: [['Zonal Business Manager', 'M4'], ['Area Business Manager', 'M2'], ['Medical Representative', 'E1'], ['QA Manager', 'M3'], ['QC Chemist', 'E2'], ['Production Officer', 'E2']],
  },
  finance: {
    departments: ['Sales', 'Underwriting', 'Claims', 'Collections', 'Compliance', 'Customer Service', 'HR & Admin'],
    designations: [['Branch Manager', 'M3'], ['Relationship Manager', 'M2'], ['Sales Officer', 'E1'], ['Underwriter', 'E2'], ['Claims Executive', 'E2'], ['Collections Officer', 'E1']],
  },
  realty: {
    departments: ['Sales', 'Channel Partners', 'Projects', 'Site Execution', 'Legal & Liaison', 'CRM', 'HR & Admin'],
    designations: [['Sales Head', 'M4'], ['Project Manager', 'M3'], ['Site Engineer', 'E2'], ['Sales Manager', 'M2'], ['Pre-sales Executive', 'E1'], ['Supervisor', 'E1']],
  },
  solar: {
    departments: ['Sales', 'Design & Engineering', 'Projects', 'Installation', 'Service', 'Procurement', 'HR & Admin'],
    designations: [['Project Manager', 'M3'], ['Design Engineer', 'E3'], ['Installation Supervisor', 'E2'], ['Service Technician', 'E1'], ['Sales Engineer', 'E2'], ['Helper', 'W1']],
  },
  agri: {
    departments: ['Sales', 'Agronomy', 'Distribution', 'Warehouse', 'Quality', 'Finance', 'HR & Admin'],
    designations: [['Regional Manager', 'M3'], ['Territory Manager', 'M2'], ['Agronomist', 'E3'], ['Field Officer', 'E1'], ['Warehouse Incharge', 'E2'], ['Loader', 'W1']],
  },
  auto: {
    departments: ['Sales', 'Service', 'Spare Parts', 'Body Shop', 'Finance & Insurance', 'HR & Admin'],
    designations: [['Dealer Principal', 'M4'], ['Service Manager', 'M3'], ['Sales Consultant', 'E1'], ['Service Advisor', 'E2'], ['Technician', 'W1'], ['Spare Parts Incharge', 'E2']],
  },
};

const DEFAULT_STRUCTURE = {
  departments: ['Operations', 'Sales', 'Finance', 'HR & Admin', 'IT'],
  designations: [['Head of Department', 'M3'], ['Manager', 'M2'], ['Team Lead', 'E3'], ['Executive', 'E2'], ['Associate', 'E1']] as Array<[string, string | null]>,
};

/**
 * The setup a client gets when the model is unavailable or returned nothing usable. Industry-shaped
 * where the industry is one we know, and plainly generic where it is not — a wrong-looking department
 * list is easier to correct than an empty one, but it must not pretend to be specific.
 */
export function hrTemplate(industry: string | null | undefined): HrDraft {
  const key = String(industry ?? '').trim().toLowerCase();
  const s = INDUSTRY_STRUCTURE[key] ?? DEFAULT_STRUCTURE;
  return {
    departments: s.departments.map((name) => ({ name })),
    designations: s.designations.map(([name, grade]) => ({ name, grade })),
    leave_types: BASE_LEAVE.map((l) => ({ ...l })),
    shifts: GENERAL_SHIFT.map((x) => ({ ...x })),
    salary_components: BASE_COMPONENTS.map((c) => ({ ...c })),
    source: 'template',
  };
}

/** The industries `hrTemplate` has a real structure for; everything else falls to the generic one. */
export const HR_TEMPLATE_INDUSTRIES = Object.keys(INDUSTRY_STRUCTURE);
