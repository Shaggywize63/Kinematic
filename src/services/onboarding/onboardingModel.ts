/**
 * Client onboarding — the pure part: which questions a client is asked, and how a draft is made safe.
 *
 * Nothing in this file touches the database or the network, on purpose. The two rules that matter most
 * about onboarding live here and are unit-tested as plain functions:
 *
 *  1. **A client is only ever asked about modules the operator activated.** `modulesFromRows` reads the
 *     client's real grants and `stepsFor` turns them into the step list. The browser never decides this;
 *     it is told.
 *  2. **Nothing an LLM returns reaches a settings table unchecked.** KINI drafts a lead form and field
 *     forms from the client's description of their business. `sanitiseLeadDraft` / `sanitiseFormsDraft`
 *     reduce whatever comes back to field and question types the product really has, with bounded counts
 *     and slugged keys — and when the model is unavailable or returns nonsense, the per-industry
 *     templates below are used instead, so onboarding never waits on an AI.
 */

import {
  HR_STEP_AREAS, HR_STEP_IDS, HR_STEP_LABEL, HR_STEPS_BUILT, hrAreaOf,
  type HrArea, type HrStepId,
} from './onboardingHrms';

// ── Modules ──────────────────────────────────────────────────────────────────

/**
 * What the operator activated for this client, in the terms onboarding asks about.
 *
 * Each flag follows the module the step's OWN endpoint is gated on, not a looser reading of the package.
 * Onboarding configures a client by calling the product's ordinary routes, so a step shown for a module
 * the client does not hold would end in "Module not enabled for your account" at the build. The gates:
 *
 *   /crm/*          requireModule('crm')         leads step, and the lead-management dashboard tiles
 *   /crm/dashboard-layouts/ffm   `crm` or `analytics`   the field-force dashboard tiles (middleware/crmGate.ts)
 *   /activities     requireModule('activities')  activities step, and the forms that hang off an activity
 *   /users          requireModule('users')       team step
 *   /expenses       requireModule('field_expenses')
 */
export interface OnboardingModules {
  /** Any field-force module other than expenses (attendance, activities, route plans, tracking…). */
  field_force: boolean;
  /** The `crm` module itself — every /crm route is gated on it, whatever else in the package is ticked. */
  lead_management: boolean;
  /** Any distribution-package module. */
  supply_chain: boolean;
  /** The `field_expenses` module — sold on its own, though it sits in the field-force package. */
  expenses: boolean;
  /** `form_builder`: the client can build forms, so the forms step is worth asking. */
  forms: boolean;
  /** `activities`: field activities exist to be configured. */
  activities: boolean;
  /** `users`: the client's admin may add people, so the team step can do what it offers. */
  users: boolean;
  /** `analytics`: the Field Force analytics page, whose tile layout this module can save without `crm`. */
  analytics: boolean;

  /**
   * HRMS, one flag per grouped step (see HR_STEP_AREAS in onboardingHrms.ts). Each follows the module
   * the step's own endpoints are gated on in routes/hrms.routes.ts, so a step that is offered can
   * always be saved. There are 27 HRMS modules and nine steps; `hr_areas` below carries the raw grant
   * list so a question inside a grouped step can be gated on its own area too.
   */
  hr_org: boolean;
  hr_time: boolean;
  hr_payroll: boolean;
  hr_lifecycle: boolean;
  hr_privacy: boolean;
  hr_field: boolean;
  hr_talent: boolean;
  hr_workplace: boolean;
  hr_control: boolean;
  /** The HRMS areas this client actually holds, `hrms_` prefix stripped. Drives per-question gating. */
  hr_areas: HrArea[];
}

export interface ModuleRow { module_id?: string | null; package?: string | null }

const EXPENSES_MODULE = 'field_expenses';

export function modulesFromRows(rows: ModuleRow[] | null | undefined): OnboardingModules {
  const list = (rows ?? []).filter((r) => !!r && typeof r.module_id === 'string');
  const ids = new Set(list.map((r) => String(r.module_id)));
  const inPackage = (pkg: string) => list.filter((r) => r.package === pkg).map((r) => String(r.module_id));
  // Expenses lives in the field-force package but is its own product line: a client who bought only
  // expense management must not be walked through attendance and beats.
  const fieldForce = inPackage('field_force').some((id) => id !== EXPENSES_MODULE);
  // HRMS is read STRICTLY from the grants, like the rest: `hr_areas` holds only what was ticked, and a
  // step is offered only when one of its own areas is in there. There is no "empty list means
  // everything" reading anywhere near HRMS — that fallback exists for legacy clients on other modules
  // and must never unlock personal data (PAN, bank accounts, dates of birth).
  const hrAreas = [...new Set([...ids].map(hrAreaOf).filter((a): a is HrArea => a !== null))];
  const holds = (step: HrStepId) => (HR_STEP_AREAS[step] as readonly HrArea[]).some((a) => hrAreas.includes(a));
  return {
    field_force: fieldForce,
    lead_management: ids.has('crm'),
    supply_chain: inPackage('distribution').length > 0,
    expenses: ids.has(EXPENSES_MODULE),
    forms: ids.has('form_builder'),
    activities: ids.has('activities'),
    users: ids.has('users'),
    analytics: ids.has('analytics'),
    hr_org: holds('hr_org'),
    hr_time: holds('hr_time'),
    hr_payroll: holds('hr_payroll'),
    hr_lifecycle: holds('hr_lifecycle'),
    hr_privacy: holds('hr_privacy'),
    hr_field: holds('hr_field'),
    hr_talent: holds('hr_talent'),
    hr_workplace: holds('hr_workplace'),
    hr_control: holds('hr_control'),
    hr_areas: hrAreas.sort(),
  };
}

/** Whether a client holds one particular HRMS area — for gating a question inside a grouped step. */
export const hasHrArea = (m: OnboardingModules, area: HrArea): boolean => m.hr_areas.includes(area);

/**
 * Whether this client can be offered field-force dashboard tiles. They are pinned through
 * /crm/dashboard-layouts/ffm, which admits `crm` or `analytics`; the dashboard's `planJobs` applies the
 * same rule before it plans a pin, so the two must change together.
 */
export const canPinFieldTiles = (m: OnboardingModules): boolean => m.field_force && (m.lead_management || m.analytics);

// ── Steps ────────────────────────────────────────────────────────────────────

export const STEP_IDS = [
  'welcome', 'team', 'business', 'leads', 'activities', 'forms', 'field', 'supply', 'expenses',
  // HRMS sits after the business step on purpose: KINI drafts the departments, designations, leave
  // types and salary structure from what the client said about themselves there.
  ...HR_STEP_IDS,
  'insights', 'build', 'done',
] as const;
export type StepId = typeof STEP_IDS[number];

/** The steps this client is walked through, in order. Only welcome, business, build and done are for everyone. */
export function stepsFor(m: OnboardingModules): StepId[] {
  const activities = m.field_force && m.activities;
  const steps: Array<StepId | false> = [
    'welcome',
    m.users ? 'team' : false,
    'business',
    m.lead_management ? 'leads' : false,
    activities ? 'activities' : false,
    // A form hangs off an activity, so it is only worth asking when both exist.
    activities && m.forms ? 'forms' : false,
    m.field_force ? 'field' : false,
    m.supply_chain ? 'supply' : false,
    m.expenses ? 'expenses' : false,
    // One step per group of HRMS areas, in the order somebody actually sets HR up: the structure
    // first, because everything else hangs off it, then time, pay, and the rest. Only the steps with a
    // screen and an apply are offered — see HR_STEPS_BUILT for the four still to come and the routes
    // each will write to. A step offered without its screen is a dead end mid-wizard.
    ...HR_STEPS_BUILT.map((s): StepId | false => (m[s] ? s : false)),
    // Dashboard tiles are saved through /crm/dashboard-layouts. Lead-management tiles need `crm`; the
    // field-force ones can also be saved by a client who holds `analytics`. With neither there is
    // nothing this step could actually arrange.
    m.lead_management || canPinFieldTiles(m) ? 'insights' : false,
    'build',
    'done',
  ];
  return steps.filter((s): s is StepId => !!s);
}

export const isStepId = (v: unknown): v is StepId => typeof v === 'string' && (STEP_IDS as readonly string[]).includes(v);

// ── Answers ──────────────────────────────────────────────────────────────────

export const MAX_ANSWERS_BYTES = 200 * 1024;

/**
 * Merge a save into what is already stored. Only known steps are kept, and only steps this client is
 * actually asked — an answer for a module they do not have is dropped rather than stored, so nothing
 * downstream can be talked into configuring it.
 */
export function mergeAnswers(
  existing: Record<string, unknown> | null | undefined,
  incoming: unknown,
  allowed: readonly StepId[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const prior = existing && typeof existing === 'object' ? existing : {};
  for (const key of Object.keys(prior)) if (allowed.includes(key as StepId)) out[key] = (prior as Record<string, unknown>)[key];
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return out;
  for (const [key, value] of Object.entries(incoming as Record<string, unknown>)) {
    if (!allowed.includes(key as StepId)) continue;
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    out[key] = value;
  }
  return out;
}

export const JOB_ID = /^[a-z0-9][a-z0-9_.:-]{0,79}$/;

// ── Catalogues the drafts are held to ────────────────────────────────────────

/** Custom-field types a drafted lead form may use — a deliberately small, safe slice of the real set. */
export const DRAFT_FIELD_TYPES = ['text', 'longtext', 'number', 'currency', 'date', 'select', 'multiselect', 'boolean', 'phone', 'email'] as const;
export type DraftFieldType = typeof DRAFT_FIELD_TYPES[number];

/** Form-builder question types a drafted form may use (the builder's own `qtype` values). */
export const DRAFT_QTYPES = ['short_text', 'long_text', 'number', 'phone', 'dropdown', 'radio', 'checkbox', 'yes_no', 'rating', 'image', 'location', 'signature'] as const;
export type DraftQType = typeof DRAFT_QTYPES[number];

/** What a field team does. `type` is the `activity_type` enum value the activities table accepts. */
export const ACTIVITY_CATALOGUE: ReadonlyArray<{ id: string; label: string; hint: string; type: string; icon: string }> = [
  { id: 'visit',      label: 'Customer or outlet visits',      hint: 'The everyday call on a shop, dealer or site',     type: 'VISIT',    icon: '🏪' },
  { id: 'order',      label: 'Order taking',                   hint: 'Booking what the customer wants on the spot',     type: 'VISIT',    icon: '🧾' },
  { id: 'merch',      label: 'Merchandising and display checks', hint: 'Shelf share, POSM, how the product is shown',   type: 'OTHER',    icon: '🗂️' },
  { id: 'stock',      label: 'Stock checks',                   hint: 'What is on the shelf and in the back room',       type: 'OTHER',    icon: '📦' },
  { id: 'collection', label: 'Payment collection',             hint: 'Cash, cheque or UPI against an invoice',          type: 'OTHER',    icon: '💰' },
  { id: 'demo',       label: 'Product demos',                  hint: 'Showing it working to a buyer',                   type: 'DEMO',     icon: '🎯' },
  { id: 'sampling',   label: 'Sampling',                       hint: 'Handing out trials and noting the response',      type: 'SAMPLING', icon: '🧪' },
  { id: 'survey',     label: 'Market surveys',                 hint: 'Competitor prices, what is selling, feedback',    type: 'SURVEY',   icon: '📋' },
  { id: 'service',    label: 'Service and installation',       hint: 'Fitting, repairing or inspecting on site',        type: 'OTHER',    icon: '🛠️' },
  { id: 'recruit',    label: 'Signing up new dealers',         hint: 'Adding a new outlet or partner to your network',  type: 'OTHER',    icon: '🤝' },
  { id: 'meeting',    label: 'Meetings and training',          hint: 'Dealer meets, team huddles, product training',    type: 'OTHER',    icon: '🎓' },
];
export const ACTIVITY_IDS = ACTIVITY_CATALOGUE.map((a) => a.id);

export interface DraftField { label: string; field_key: string; field_type: DraftFieldType; options?: string[] }
export interface DraftStage { name: string; stage_type: 'open' | 'won' | 'lost'; probability: number }
export interface LeadDraft { fields: DraftField[]; stages: DraftStage[]; source: 'ai' | 'template' }

export interface DraftQuestion { label: string; qtype: DraftQType; options?: string[]; is_required: boolean }
export interface DraftForm { activity: string; title: string; description: string; questions: DraftQuestion[] }
export interface FormsDraft { forms: DraftForm[]; source: 'ai' | 'template' }

// ── Sanitisers ───────────────────────────────────────────────────────────────

const clean = (v: unknown, max: number): string => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** "Monthly offtake (₹)" -> "monthly_offtake". The custom-field key must match ^[a-z][a-z0-9_]*$. */
export function slugKey(label: string): string {
  const s = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);
  if (!s) return '';
  return /^[a-z]/.test(s) ? s : `f_${s}`;
}

const optionList = (v: unknown, max = 12): string[] => {
  if (!Array.isArray(v)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of v) {
    const o = clean(raw, 60);
    if (!o || seen.has(o.toLowerCase())) continue;
    seen.add(o.toLowerCase());
    out.push(o);
    if (out.length >= max) break;
  }
  return out;
};

/** Built-in lead columns: a draft that re-invents one of these would show the rep the same box twice. */
const BUILTIN_LEAD_KEYS = new Set([
  'name', 'first_name', 'last_name', 'full_name', 'mobile', 'phone', 'email', 'company', 'title', 'city', 'state',
  'country', 'address', 'source', 'lead_source', 'status', 'owner', 'notes', 'industry', 'pincode', 'postal_code',
]);

export const MAX_DRAFT_FIELDS = 8;
export const MAX_DRAFT_STAGES = 7;

export function sanitiseLeadDraft(raw: unknown): { fields: DraftField[]; stages: DraftStage[] } {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const fields: DraftField[] = [];
  const keys = new Set<string>();
  for (const f of Array.isArray(obj.fields) ? obj.fields : []) {
    if (!f || typeof f !== 'object') continue;
    const r = f as Record<string, unknown>;
    const label = clean(r.label, 60);
    const key = slugKey(label);
    if (!label || !key || keys.has(key) || BUILTIN_LEAD_KEYS.has(key)) continue;
    const type = (DRAFT_FIELD_TYPES as readonly string[]).includes(String(r.field_type)) ? (r.field_type as DraftFieldType) : 'text';
    const options = optionList(r.options);
    // A choice field with fewer than two options is not a choice; fall back to free text.
    const needsOptions = type === 'select' || type === 'multiselect';
    const field: DraftField = needsOptions && options.length < 2
      ? { label, field_key: key, field_type: 'text' }
      : needsOptions ? { label, field_key: key, field_type: type, options } : { label, field_key: key, field_type: type };
    keys.add(key);
    fields.push(field);
    if (fields.length >= MAX_DRAFT_FIELDS) break;
  }

  const stages: DraftStage[] = [];
  const names = new Set<string>();
  for (const s of Array.isArray(obj.stages) ? obj.stages : []) {
    const name = clean(typeof s === 'string' ? s : (s as Record<string, unknown> | null)?.name, 40);
    if (!name || names.has(name.toLowerCase())) continue;
    names.add(name.toLowerCase());
    stages.push({ name, stage_type: 'open', probability: 50 });
    if (stages.length >= MAX_DRAFT_STAGES) break;
  }
  return { fields, stages: gradeStages(stages) };
}

/**
 * Give a list of stage names sensible probabilities and exactly one closing stage. The last stage is the
 * win; probability climbs evenly towards it and is capped at 99, which is what the stage schema allows.
 */
export function gradeStages(stages: DraftStage[]): DraftStage[] {
  if (!stages.length) return stages;
  const n = stages.length;
  return stages.map((s, i) => {
    const last = i === n - 1;
    const probability = last ? 99 : Math.max(5, Math.min(90, Math.round(((i + 1) / n) * 90)));
    return { name: s.name, stage_type: last ? 'won' : 'open', probability };
  });
}

export const MAX_FORM_QUESTIONS = 10;

export function sanitiseFormsDraft(raw: unknown, activities: readonly string[]): DraftForm[] {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const wanted = activities.filter((a) => ACTIVITY_IDS.includes(a));
  const forms: DraftForm[] = [];
  const seen = new Set<string>();
  for (const f of Array.isArray(obj.forms) ? obj.forms : []) {
    if (!f || typeof f !== 'object') continue;
    const r = f as Record<string, unknown>;
    const activity = String(r.activity ?? '');
    // One form per activity the client actually chose — never a form for something they did not pick.
    if (!wanted.includes(activity) || seen.has(activity)) continue;
    const title = clean(r.title, 60);
    if (!title) continue;
    const questions: DraftQuestion[] = [];
    const labels = new Set<string>();
    for (const q of Array.isArray(r.questions) ? r.questions : []) {
      if (!q || typeof q !== 'object') continue;
      const qr = q as Record<string, unknown>;
      const label = clean(qr.label, 90);
      if (!label || labels.has(label.toLowerCase())) continue;
      let qtype = (DRAFT_QTYPES as readonly string[]).includes(String(qr.qtype)) ? (qr.qtype as DraftQType) : 'short_text';
      const options = optionList(qr.options, 10);
      const needsOptions = qtype === 'dropdown' || qtype === 'radio' || qtype === 'checkbox';
      if (needsOptions && options.length < 2) qtype = 'short_text';
      labels.add(label.toLowerCase());
      questions.push(needsOptions && options.length >= 2
        ? { label, qtype, options, is_required: qr.is_required === true }
        : { label, qtype, is_required: qr.is_required === true });
      if (questions.length >= MAX_FORM_QUESTIONS) break;
    }
    if (!questions.length) continue;
    seen.add(activity);
    forms.push({ activity, title, description: clean(r.description, 160), questions });
  }
  return forms;
}

// ── Templates: what is used when the AI is unavailable ───────────────────────

const T = (label: string, field_type: DraftFieldType = 'text', options?: string[]): DraftField =>
  ({ label, field_key: slugKey(label), field_type, ...(options ? { options } : {}) });

export const INDUSTRIES: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'fmcg', label: 'FMCG / Consumer goods' },
  { id: 'building', label: 'Building materials' },
  { id: 'pharma', label: 'Pharma / Healthcare' },
  { id: 'finance', label: 'Insurance / Finance' },
  { id: 'realty', label: 'Real estate' },
  { id: 'solar', label: 'Solar / Energy' },
  { id: 'agri', label: 'Agriculture / Agri-inputs' },
  { id: 'auto', label: 'Automotive' },
  { id: 'other', label: 'Something else' },
];
export const INDUSTRY_IDS = INDUSTRIES.map((i) => i.id);

const LEAD_TEMPLATES: Record<string, { fields: DraftField[]; stages: string[] }> = {
  fmcg: {
    fields: [T('Outlet type', 'select', ['Kirana', 'Supermarket', 'Wholesaler', 'Pharmacy', 'HoReCa']), T('Monthly offtake', 'currency'), T('Brands stocked', 'text'), T('Preferred distributor', 'text'), T('Cold storage available', 'boolean')],
    stages: ['New', 'Contacted', 'Sampling', 'First order', 'Repeat buyer'],
  },
  building: {
    fields: [T('Project type', 'select', ['Residential', 'Commercial', 'Infrastructure', 'Industrial']), T('Site stage', 'select', ['Foundation', 'Structure', 'Finishing']), T('Tonnage required', 'number'), T('Architect or contractor', 'text'), T('Expected purchase date', 'date')],
    stages: ['New', 'Site visit', 'Quote sent', 'Negotiation', 'Won'],
  },
  pharma: {
    fields: [T('Speciality', 'text'), T('Clinic or hospital', 'text'), T('Patients per day', 'number'), T('Brands prescribed today', 'text'), T('Best time to visit', 'text')],
    stages: ['New', 'Detailed', 'Sample given', 'Prescribing', 'Advocate'],
  },
  finance: {
    fields: [T('Product interest', 'select', ['Life', 'Health', 'Motor', 'Loan', 'Investment']), T('Annual income band', 'select', ['Under 5L', '5L to 10L', '10L to 25L', 'Above 25L']), T('Existing policies', 'text'), T('Best time to call', 'text')],
    stages: ['New', 'Needs analysis', 'Proposal', 'Documents', 'Issued'],
  },
  realty: {
    fields: [T('Budget range', 'select', ['Under 50L', '50L to 1Cr', '1Cr to 2Cr', 'Above 2Cr']), T('Configuration', 'select', ['1 BHK', '2 BHK', '3 BHK', 'Villa', 'Plot']), T('Preferred location', 'text'), T('Possession timeline', 'text'), T('Loan required', 'boolean')],
    stages: ['New', 'Site visit', 'Shortlisted', 'Booking', 'Registered'],
  },
  solar: {
    fields: [T('Roof area in sq ft', 'number'), T('Sanctioned load in kW', 'number'), T('Monthly electricity bill', 'currency'), T('Property type', 'select', ['Home', 'Housing society', 'Commercial', 'Industrial'])],
    stages: ['New', 'Site survey', 'Proposal', 'Subsidy filed', 'Installed'],
  },
  agri: {
    fields: [T('Land holding in acres', 'number'), T('Main crop', 'text'), T('Irrigation', 'select', ['Rainfed', 'Borewell', 'Canal', 'Drip']), T('Current input brand', 'text'), T('Season', 'select', ['Kharif', 'Rabi', 'Zaid'])],
    stages: ['New', 'Farm visit', 'Demo plot', 'Order placed', 'Repeat season'],
  },
  auto: {
    fields: [T('Vehicle of interest', 'text'), T('Exchange vehicle', 'boolean'), T('Finance required', 'boolean'), T('Expected purchase date', 'date'), T('Test drive taken', 'boolean')],
    stages: ['New', 'Test drive', 'Quotation', 'Booking', 'Delivered'],
  },
  other: {
    fields: [T('Requirement', 'longtext'), T('Budget', 'currency'), T('Decision maker', 'text'), T('Expected close date', 'date')],
    stages: ['New', 'Contacted', 'Qualified', 'Proposal', 'Won'],
  },
};

export function leadTemplate(industry: string | null | undefined): LeadDraft {
  const t = LEAD_TEMPLATES[String(industry ?? '')] ?? LEAD_TEMPLATES.other;
  return {
    fields: t.fields.map((f) => ({ ...f })),
    stages: gradeStages(t.stages.map((name) => ({ name, stage_type: 'open' as const, probability: 50 }))),
    source: 'template',
  };
}

const Q = (label: string, qtype: DraftQType = 'short_text', is_required = false, options?: string[]): DraftQuestion =>
  ({ label, qtype, is_required, ...(options ? { options } : {}) });

const FORM_TEMPLATES: Record<string, { title: string; description: string; questions: DraftQuestion[] }> = {
  visit: { title: 'Visit report', description: 'What happened on the call, in under a minute.', questions: [Q('Who did you meet?', 'short_text', true), Q('Purpose of the visit', 'dropdown', true, ['Routine call', 'New product', 'Complaint', 'Follow-up']), Q('What did you discuss?', 'long_text'), Q('Is a follow-up needed?', 'yes_no', true), Q('Photo of the outlet', 'image')] },
  order: { title: 'Order note', description: 'What the customer asked for, before it is booked.', questions: [Q('Products requested', 'long_text', true), Q('Approximate order value', 'number', true), Q('Delivery needed by', 'short_text'), Q('Payment terms agreed', 'radio', false, ['Advance', 'On delivery', 'Credit']), Q('Customer signature', 'signature')] },
  merch: { title: 'Display check', description: 'How your product looks on the shelf today.', questions: [Q('Photo of the shelf', 'image', true), Q('Is our product at eye level?', 'yes_no', true), Q('Share of shelf', 'radio', true, ['Less than a quarter', 'About half', 'More than half']), Q('POSM in place', 'checkbox', false, ['Standee', 'Shelf strip', 'Poster', 'Dangler']), Q('Anything missing?', 'long_text')] },
  stock: { title: 'Stock check', description: 'What is available, and what is about to run out.', questions: [Q('Is stock available today?', 'yes_no', true), Q('Fast-moving items running low', 'long_text'), Q('Near-expiry stock seen?', 'yes_no'), Q('Photo of the stock', 'image'), Q('Days of stock left', 'number')] },
  collection: { title: 'Collection receipt', description: 'Proof of what was collected, and how.', questions: [Q('Amount collected', 'number', true), Q('Paid by', 'radio', true, ['Cash', 'Cheque', 'UPI', 'Bank transfer']), Q('Reference or cheque number', 'short_text'), Q('Photo of the cheque or receipt', 'image'), Q('Balance still due', 'number')] },
  demo: { title: 'Demo report', description: 'Who saw it, and how they reacted.', questions: [Q('Product demonstrated', 'short_text', true), Q('Who attended?', 'short_text', true), Q('How interested were they?', 'rating', true), Q('Objections raised', 'long_text'), Q('Next step agreed', 'short_text')] },
  sampling: { title: 'Sampling log', description: 'What was handed out, and the response.', questions: [Q('Samples given', 'number', true), Q('Product sampled', 'short_text', true), Q('Response', 'radio', true, ['Liked it', 'Neutral', 'Did not like it']), Q('Will they buy?', 'yes_no'), Q('Photo', 'image')] },
  survey: { title: 'Market survey', description: 'What the market is doing this week.', questions: [Q('Competitor brands seen', 'long_text', true), Q('Competitor price', 'number'), Q('Any new scheme running?', 'yes_no'), Q('What customers are asking for', 'long_text'), Q('Photo of the competitor display', 'image')] },
  service: { title: 'Service report', description: 'What was done on site, signed off by the customer.', questions: [Q('Type of work', 'dropdown', true, ['Installation', 'Repair', 'Inspection', 'Maintenance']), Q('Work carried out', 'long_text', true), Q('Parts used', 'short_text'), Q('Photo after the work', 'image', true), Q('Customer signature', 'signature', true), Q('How satisfied is the customer?', 'rating')] },
  recruit: { title: 'New dealer form', description: 'Everything needed to start supplying a new partner.', questions: [Q('Shop or firm name', 'short_text', true), Q('Owner name', 'short_text', true), Q('Mobile number', 'phone', true), Q('Shop location', 'location', true), Q('Photo of the shop front', 'image', true), Q('Expected monthly purchase', 'number')] },
  meeting: { title: 'Meeting note', description: 'Who was there and what was decided.', questions: [Q('Topic', 'short_text', true), Q('Number of people', 'number', true), Q('Key points', 'long_text'), Q('Group photo', 'image')] },
};

export function formsTemplate(activities: readonly string[]): FormsDraft {
  const forms: DraftForm[] = [];
  const seen = new Set<string>();
  for (const a of activities) {
    const t = FORM_TEMPLATES[a];
    if (!t || seen.has(a)) continue;
    seen.add(a);
    forms.push({ activity: a, title: t.title, description: t.description, questions: t.questions.map((q) => ({ ...q })) });
  }
  return { forms, source: 'template' };
}

// ── Teaching KINI the business ───────────────────────────────────────────────

/**
 * A short plain-text profile of the client, built from their own answers, that becomes KINI's standing
 * context (`ai_domain_context`). Only what they actually said goes in — nothing is inferred — so KINI
 * does not go on to state a guess back to them as fact.
 */
export function businessProfileText(clientName: string, answers: Record<string, unknown> | null | undefined): string {
  const a = (answers ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const biz = a.business ?? {};
  const lines: string[] = [];
  const name = clean(clientName, 80);
  const about = clean(biz.description, 600);
  if (about) lines.push(`${name || 'This company'}: ${about}`);
  const industry = INDUSTRIES.find((i) => i.id === biz.industry);
  if (industry && industry.id !== 'other') lines.push(`Industry: ${industry.label}.`);
  if (biz.sell_to === 'b2b') lines.push('They sell to businesses.');
  else if (biz.sell_to === 'b2c') lines.push('They sell to consumers.');
  else if (biz.sell_to === 'both') lines.push('They sell to both businesses and consumers.');
  const regions = clean(biz.regions, 200);
  if (regions) lines.push(`They operate in: ${regions}.`);
  const cycle = clean(biz.sales_cycle, 40);
  if (cycle) lines.push(`A typical sale takes ${cycle}.`);
  const people = clean(biz.field_title, 40);
  if (people) lines.push(`They call their field staff "${people}".`);
  const qualify = clean(a.leads?.qualified, 300);
  if (qualify) lines.push(`A lead worth chasing: ${qualify}`);
  const acts = Array.isArray(a.activities?.selected) ? (a.activities?.selected as unknown[]) : [];
  const actLabels = acts.map((id) => ACTIVITY_CATALOGUE.find((c) => c.id === id)?.label).filter(Boolean);
  if (actLabels.length) lines.push(`Their field team does: ${actLabels.join(', ').toLowerCase()}.`);
  const channel = clean(a.supply?.channel, 20);
  if (channel === 'distributors') lines.push('They sell through distributors who supply retailers.');
  else if (channel === 'dealers') lines.push('They sell to dealers directly.');
  else if (channel === 'van') lines.push('They run van sales.');
  return lines.join('\n').slice(0, 2000);
}

// ─────────────────────── what the client actually chose, for an operator to read ───────────────────────
//
// `businessProfileText` above is for teaching KINI: it is prose, and it covers only the handful of answers that
// make a business recognisable. This is the other job — showing the Kinematic team, step by step, every answer a
// client gave during setup. Pure: no database, no clock, no scope.
//
// WHY THE RAW JSONB IS NOT ENOUGH, and why this lives next to the model rather than in the browser. The answers
// are stored as the wizard's own shapes — `{"leads":{"stages":[{"name":"Qualified","stage_type":"open",...}]}}` —
// which carry ids and flags nobody reading them cares about, and omit the LABEL of anything chosen from a
// catalogue: `activities.selected` is `["visit","order"]`, and only ACTIVITY_CATALOGUE knows those are "Customer or
// outlet visits" and "Order taking". The same goes for `business.industry` and INDUSTRIES. Rendering here keeps
// those lookups beside the catalogues they read, so a label added to a catalogue shows up in the summary with no
// second place to edit.
//
// A step with nothing answered is LEFT OUT rather than shown empty: an operator scanning this wants to see what a
// client decided, and a list of blanks for modules they do not even hold is noise. `welcome`, `build` and `done`
// carry no answers at all, so they never appear.

export interface AnswerSection { step: StepId; label: string; lines: string[] }

/** The heading each step gets in the summary. Matches what the client saw in the wizard. */
export const STEP_LABEL: Record<StepId, string> = {
  welcome: 'Welcome', team: 'Their team', business: 'Their business', leads: 'Leads',
  activities: 'Field activities', forms: 'Forms', field: 'Field force', supply: 'Supply chain',
  expenses: 'Expenses', insights: 'Dashboard insights', build: 'Applying', done: 'Finished',
  ...HR_STEP_LABEL,
};

const yn = (v: unknown): string => (v === true ? 'yes' : v === false ? 'no' : '—');
const list = (v: unknown, max = 12): string[] => (Array.isArray(v) ? v.slice(0, max).map((x) => clean(x, 80)).filter(Boolean) : []);
const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * Every answer the client gave, grouped by the step they gave it in and rendered for a person to read.
 *
 * `answers` is whatever is in `client_onboarding.answers`, so every field is treated as possibly absent or the
 * wrong shape — this renders a client's own input and must not throw on a half-finished run.
 */
export function answersSummary(answers: Record<string, unknown> | null | undefined): AnswerSection[] {
  const a = (answers ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const out: AnswerSection[] = [];
  const push = (step: StepId, lines: Array<string | false | null | undefined>): void => {
    const kept = lines.filter((l): l is string => !!l);
    if (kept.length) out.push({ step, label: STEP_LABEL[step], lines: kept });
  };

  // ── team ──
  const team = a.team ?? {};
  push('team', [
    Number(team.imported) > 0 && `${Number(team.imported)} people imported`,
    Number(team.failed) > 0 && `${Number(team.failed)} rows could not be imported`,
    Number(team.skipped) > 0 && `${Number(team.skipped)} rows skipped`,
  ]);

  // ── business ──
  const biz = a.business ?? {};
  const industry = INDUSTRIES.find((i) => i.id === biz.industry);
  const sellTo = biz.sell_to === 'b2b' ? 'businesses' : biz.sell_to === 'b2c' ? 'consumers' : biz.sell_to === 'both' ? 'both businesses and consumers' : '';
  push('business', [
    clean(biz.description, 600) && `About them: ${clean(biz.description, 600)}`,
    industry && `Industry: ${industry.label}`,
    sellTo && `Sells to: ${sellTo}`,
    clean(biz.regions, 200) && `Operates in: ${clean(biz.regions, 200)}`,
    clean(biz.sales_cycle, 40) && `A typical sale takes: ${clean(biz.sales_cycle, 40)}`,
    clean(biz.field_title, 40) && `Calls field staff: ${clean(biz.field_title, 40)}`,
  ]);

  // ── leads ──
  const leads = a.leads ?? {};
  const fields = Array.isArray(leads.fields) ? (leads.fields as Array<Record<string, unknown>>) : [];
  const onFields = fields.filter((f) => f?.enabled !== false);
  const stages = Array.isArray(leads.stages) ? (leads.stages as Array<Record<string, unknown>>) : [];
  // Count and guard on the names that SURVIVE cleaning, not on the array length: a half-finished wizard leaves
  // behind `[{}, { name: '' }]`, and guarding on length renders a bare "Pipeline: " with nothing after it.
  const stageNames = stages.map((s) => clean(s.name, 40)).filter(Boolean);
  const fieldNames = onFields.map((f) => clean(f.label, 60)).filter(Boolean);
  push('leads', [
    fieldNames.length > 0 && `Lead fields (${fieldNames.length}): ${fieldNames.join(', ')}`,
    fields.length > onFields.length && `${fields.length - onFields.length} suggested field(s) they turned off`,
    stageNames.length > 0 && `Pipeline: ${stageNames.join(' → ')}`,
    list(leads.sources).length > 0 && `Lead sources: ${list(leads.sources).join(', ')}`,
    clean(leads.qualified, 300) && `A lead worth chasing: ${clean(leads.qualified, 300)}`,
    Number(leads.stagnant_days) > 0 && `A lead is stagnant after ${Number(leads.stagnant_days)} days`,
    leads.draft_source === 'ai' ? 'Draft: written by KINI' : leads.draft_source === 'template' ? 'Draft: from the template' : null,
  ]);

  // ── activities ──
  const acts = a.activities ?? {};
  const actLabels = list(acts.selected, 30).map((id) => ACTIVITY_CATALOGUE.find((c) => c.id === id)?.label ?? id);
  push('activities', [
    actLabels.length > 0 && `What the field team does (${actLabels.length}): ${actLabels.join(', ')}`,
    acts.geofence !== undefined && `Geofenced to the customer's location: ${yn(acts.geofence)}`,
  ]);

  // ── forms ──
  const forms = a.forms ?? {};
  const formList = Array.isArray(forms.forms) ? (forms.forms as Array<Record<string, unknown>>) : [];
  const onForms = formList.filter((f) => f?.enabled !== false);
  // Same rule as the lead fields: a form with no title is not a form worth listing. Checking `.filter(Boolean)` on
  // the rendered string would not catch it, because the question count alone makes the string non-empty.
  const formNames = onForms
    .filter((f) => clean(f.title, 60))
    .map((f) => `${clean(f.title, 60)}${Array.isArray(f.questions) ? ` (${(f.questions as unknown[]).length} questions)` : ''}`);
  push('forms', [
    formNames.length > 0 && `Forms (${formNames.length}): ${formNames.join(', ')}`,
    formList.length > onForms.length && `${formList.length - onForms.length} suggested form(s) they turned off`,
    forms.require_photo !== undefined && `A photo is required: ${yn(forms.require_photo)}`,
    forms.require_gps !== undefined && `GPS is required: ${yn(forms.require_gps)}`,
    forms.draft_source === 'ai' ? 'Draft: written by KINI' : forms.draft_source === 'template' ? 'Draft: from the template' : null,
  ]);

  // ── field ──
  const f = a.field ?? {};
  const offs = list(f.weekly_off, 7).map((d) => DOW[Number(d)]).filter(Boolean);
  push('field', [
    (clean(f.shift_start, 8) || clean(f.shift_end, 8)) && `Shift: ${clean(f.shift_start, 8) || '?'} to ${clean(f.shift_end, 8) || '?'}`,
    Number(f.grace_minutes) >= 0 && f.grace_minutes !== undefined && `Grace: ${Number(f.grace_minutes)} minutes`,
    offs.length > 0 && `Weekly off: ${offs.join(', ')}`,
    f.selfie_required !== undefined && `Selfie at check-in: ${yn(f.selfie_required)}`,
    f.allow_offline_checkin !== undefined && `Offline check-in allowed: ${yn(f.allow_offline_checkin)}`,
    f.work_style === 'beats' ? 'Work style: fixed beats' : f.work_style === 'free' ? 'Work style: free movement' : f.work_style === 'mixed' ? 'Work style: a mix of beats and free movement' : null,
  ]);

  // ── supply ──
  const sup = a.supply ?? {};
  push('supply', [
    sup.channel === 'distributors' ? 'Sells through distributors who supply retailers'
      : sup.channel === 'dealers' ? 'Sells to dealers directly'
      : sup.channel === 'van' ? 'Runs van sales' : null,
    Number(sup.credit_days) > 0 && `Credit: ${Number(sup.credit_days)} days`,
    sup.uses_tally !== undefined && `Uses Tally: ${yn(sup.uses_tally)}`,
  ]);

  // ── expenses ──
  const ex = a.expenses ?? {};
  push('expenses', [
    list(ex.categories, 20).length > 0 && `Categories: ${list(ex.categories, 20).join(', ')}`,
    Number(ex.mileage_rate) > 0 && `Mileage: ₹${Number(ex.mileage_rate)} per km`,
    Number(ex.receipt_over) > 0 && `A receipt is required over ₹${Number(ex.receipt_over)}`,
    Number(ex.auto_approve_under) > 0 && `Auto-approved under ₹${Number(ex.auto_approve_under)}`,
    ex.escalate_over != null && Number(ex.escalate_over) > 0 && `Escalated over ₹${Number(ex.escalate_over)}`,
    Number(ex.submit_within_days) > 0 && `Must be submitted within ${Number(ex.submit_within_days)} days`,
    ex.enforcement === 'block' ? 'Over the limit: blocked' : ex.enforcement === 'flag' ? 'Over the limit: flagged for a human' : null,
  ]);

  // ── insights ──
  const ins = a.insights ?? {};
  push('insights', [
    list(ins.crm, 20).length > 0 && `CRM tiles (${list(ins.crm, 20).length}): ${list(ins.crm, 20).join(', ')}`,
    list(ins.ffm, 20).length > 0 && `Field-force tiles (${list(ins.ffm, 20).length}): ${list(ins.ffm, 20).join(', ')}`,
  ]);

  // ── HRMS ──
  // Counts rather than contents for the long lists: an operator reading this wants to know the client
  // got through the step and what they chose, not forty department names.
  const named = (v: unknown, max = 40): string[] =>
    (Array.isArray(v) ? v.slice(0, max) : [])
      .map((x) => clean((x as Record<string, unknown>)?.name ?? x, 60))
      .filter(Boolean);

  const org = a.hr_org ?? {};
  push('hr_org', [
    clean(org.entity_name, 120) && `Legal entity: ${clean(org.entity_name, 120)}`,
    named(org.sites).length > 0 && `Sites (${named(org.sites).length}): ${named(org.sites).join(', ')}`,
    named(org.departments).length > 0 && `Departments (${named(org.departments).length}): ${named(org.departments).join(', ')}`,
    named(org.designations).length > 0 && `Designations (${named(org.designations).length}): ${named(org.designations).join(', ')}`,
    clean(org.code_prefix, 16) && `Employee codes start with: ${clean(org.code_prefix, 16)}`,
    org.source === 'ai' ? 'Structure drafted by KINI' : org.source === 'template' ? 'Structure from the industry template' : null,
  ]);

  const time = a.hr_time ?? {};
  const leaveNames = named(time.leave_types, 12);
  push('hr_time', [
    clean(time.week_off, 40) && `Weekly off: ${clean(time.week_off, 40)}`,
    named(time.shifts).length > 0 && `Shifts: ${named(time.shifts).join(', ')}`,
    Number(time.grace_minutes) > 0 && `Late grace: ${Number(time.grace_minutes)} minutes`,
    leaveNames.length > 0 && `Leave types (${leaveNames.length}): ${leaveNames.join(', ')}`,
    time.overtime_paid !== undefined && `Overtime paid: ${yn(time.overtime_paid)}`,
    Number(time.holidays) > 0 && `${Number(time.holidays)} holidays listed`,
  ]);

  const pay = a.hr_payroll ?? {};
  push('hr_payroll', [
    clean(pay.cycle, 20) && `Pay cycle: ${clean(pay.cycle, 20)}`,
    clean(pay.cutoff, 20) && `Attendance cut-off: ${clean(pay.cutoff, 20)}`,
    Number(pay.pay_day) > 0 && `Paid on day ${Number(pay.pay_day)}`,
    list(pay.statutory, 10).length > 0 && `Statutory: ${list(pay.statutory, 10).join(', ')}`,
    named(pay.components).length > 0 && `Salary components: ${named(pay.components).join(', ')}`,
    clean(pay.default_regime, 10) && `Default tax regime: ${clean(pay.default_regime, 10)}`,
  ]);

  const life = a.hr_lifecycle ?? {};
  push('hr_lifecycle', [
    Number(life.probation_months) > 0 && `Probation: ${Number(life.probation_months)} months`,
    Number(life.notice_days) > 0 && `Notice: ${Number(life.notice_days)} days`,
    list(life.joining_documents, 20).length > 0 && `Joining documents (${list(life.joining_documents, 20).length}): ${list(life.joining_documents, 20).join(', ')}`,
    list(life.exit_steps, 20).length > 0 && `Exit steps (${list(life.exit_steps, 20).length})`,
  ]);

  const priv = a.hr_privacy ?? {};
  const audiences = priv.fields && typeof priv.fields === 'object' && !Array.isArray(priv.fields)
    ? Object.entries(priv.fields as Record<string, unknown>).map(([f, who]) => `${f}: ${clean(who, 24)}`)
    : [];
  push('hr_privacy', [
    audiences.length > 0 && `Who may see what — ${audiences.slice(0, 8).join('; ')}`,
    priv.log_access !== undefined && `Every look at a sensitive field is logged: ${yn(priv.log_access)}`,
  ]);

  const hrField = a.hr_field ?? {};
  push('hr_field', [
    hrField.derive_attendance !== undefined && `Attendance comes from field check-ins: ${yn(hrField.derive_attendance)}`,
    hrField.auto_link !== undefined && `Logins linked to employee records automatically: ${yn(hrField.auto_link)}`,
    clean(hrField.leave_authority, 24) && `The leave balance that counts: ${clean(hrField.leave_authority, 24)}`,
    Number(hrField.unrecorded_warn_at) > 0 && `A pay run warns at ${Number(hrField.unrecorded_warn_at)} unrecorded days`,
    Array.isArray(hrField.fieldpay_bands) && hrField.fieldpay_bands.length > 0 && `${hrField.fieldpay_bands.length} Fieldpay bands`,
  ]);

  const tal = a.hr_talent ?? {};
  push('hr_talent', [
    list(tal.hiring_stages, 12).length > 0 && `Hiring stages: ${list(tal.hiring_stages, 12).join(' → ')}`,
    clean(tal.review_cadence, 24) && `Reviews: ${clean(tal.review_cadence, 24)}`,
    clean(tal.rating_scale, 24) && `Rating scale: ${clean(tal.rating_scale, 24)}`,
    list(tal.course_categories, 12).length > 0 && `Learning: ${list(tal.course_categories, 12).join(', ')}`,
    tal.track_successors !== undefined && `Succession tracked: ${yn(tal.track_successors)}`,
    Number(tal.plan_months) > 0 && `Headcount planned ${Number(tal.plan_months)} months ahead`,
  ]);

  const work = a.hr_workplace ?? {};
  push('hr_workplace', [
    clean(work.survey_cadence, 24) && `Engagement surveys: ${clean(work.survey_cadence, 24)}`,
    list(work.asset_categories, 20).length > 0 && `Assets issued: ${list(work.asset_categories, 20).join(', ')}`,
    named(work.benefit_plans).length > 0 && `Benefit plans: ${named(work.benefit_plans).join(', ')}`,
    clean(work.timesheet_grain, 24) && `Timesheets by: ${clean(work.timesheet_grain, 24)}`,
    work.timesheet_approval !== undefined && `Timesheets approved by a manager: ${yn(work.timesheet_approval)}`,
  ]);

  const ctl = a.hr_control ?? {};
  push('hr_control', [
    named(ctl.agencies).length > 0 && `Contractor agencies: ${named(ctl.agencies).join(', ')}`,
    ctl.wage_access !== undefined && `Earned-wage access: ${yn(ctl.wage_access)}`,
    Number(ctl.wage_cap_pct) > 0 && `Up to ${Number(ctl.wage_cap_pct)}% of earned pay`,
    named(ctl.kiosk_sites).length > 0 && `Kiosk sites: ${named(ctl.kiosk_sites).join(', ')}`,
    list(ctl.verify_documents, 12).length > 0 && `Verified at joining: ${list(ctl.verify_documents, 12).join(', ')}`,
    list(ctl.rule_families, 12).length > 0 && `Rules watched: ${list(ctl.rule_families, 12).join(', ')}`,
  ]);

  return out;
}
