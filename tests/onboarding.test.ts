/**
 * Client onboarding.
 *
 * Two promises are worth more than the rest here, so they get the most tests:
 *
 *   1. A client is asked ONLY about modules the operator activated — and cannot save, or have drafted,
 *      anything for a module they do not have.
 *   2. Nothing an LLM returns reaches a settings table unchecked, and onboarding never waits on the AI.
 */
jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock } = require('./helpers/supabaseMock');
  const m = createSupabaseMock();
  (global as any).__supa = m;
  return { supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});
jest.mock('../src/services/crm/ai/aiClient', () => ({ complete: jest.fn() }));

import {
  modulesFromRows, stepsFor, canPinFieldTiles, mergeAnswers, sanitiseLeadDraft, sanitiseFormsDraft, gradeStages, slugKey,
  leadTemplate, formsTemplate, businessProfileText, ACTIVITY_IDS, INDUSTRY_IDS, DRAFT_FIELD_TYPES, DRAFT_QTYPES,
  MAX_DRAFT_FIELDS, MAX_FORM_QUESTIONS, JOB_ID, answersSummary,
} from '../src/services/onboarding/onboardingModel';
import { draftLeadForm, draftForms, extractJson } from '../src/services/onboarding/onboardingDraft';
import {
  getState, saveAnswers, markApplied, completeOnboarding, skipOnboarding, listForOperator, startForClient, openForClient,
  answersForOperator,
} from '../src/services/onboarding/onboarding.service';
import { complete } from '../src/services/crm/ai/aiClient';

const supa = () => (global as any).__supa;
const ai = complete as jest.Mock;

const CLIENT = '11111111-1111-4111-8111-111111111111';
const ORG = '22222222-2222-4222-8222-222222222222';
const admin = { id: '33333333-3333-4333-8333-333333333333', org_id: ORG, role: 'client', name: 'Asha Rao', email: 'asha@vanrakshak.in', client_id: CLIENT };
const rep = { ...admin, id: '44444444-4444-4444-8444-444444444444', role: 'executive', name: 'Imran' };
const operator = { id: '55555555-5555-4555-8555-555555555555', org_id: 'org-kinematic', role: 'super_admin', name: 'Sagar', email: 's@kinematicapp.com', client_id: null };

const mod = (module_id: string, pkg: string) => ({ module_id, package: pkg });
// Every live client holds the `users` module (26 of 26), so a realistic grant list starts with it.
const USERS = mod('users', 'people');
const ALL = [USERS, mod('attendance', 'field_force'), mod('activities', 'field_force'), mod('form_builder', 'field_force'), mod('field_expenses', 'field_force'), mod('crm', 'crm'), mod('crm_leads', 'crm'), mod('distribution_orders', 'distribution')];

let row: any;
let grants: any[];
let orgSettings: any[];

beforeEach(() => {
  supa().reset();
  jest.clearAllMocks();
  grants = ALL;
  orgSettings = [];
  row = { id: 'ob-1', client_id: CLIENT, org_id: ORG, status: 'pending', current_step: null, answers: {}, applied: {}, started_at: null, completed_at: null, skipped_at: null, updated_at: null };
  supa().setDefault('clients', (chain: any) => {
    const c = { id: CLIENT, org_id: ORG, name: 'Vanrakshak', login_org_id: null, is_active: true };
    return { data: chain.single ? c : [c] };
  });
  supa().setDefault('v_client_enabled_modules', () => ({ data: grants }));
  supa().setDefault('client_onboarding', (chain: any) => {
    const upd = chain.ops.find((o: any) => o.method === 'update');
    const ins = chain.ops.find((o: any) => o.method === 'insert');
    if (ins) { row = { id: 'ob-1', status: 'pending', current_step: null, answers: {}, applied: {}, ...ins.args[0] }; return { data: row }; }
    if (upd && row) { Object.assign(row, upd.args[0]); return { data: row }; }
    return { data: chain.single ? row : (row ? [row] : []) };
  });
  supa().setDefault('org_settings', (chain: any) => {
    const ins = chain.ops.find((o: any) => o.method === 'insert');
    if (ins) { orgSettings.push(ins.args[0]); return { data: ins.args[0] }; }
    return { data: orgSettings[0] ?? null };
  });
});

// ── 1. Only what was activated ───────────────────────────────────────────────

describe('which questions a client is asked', () => {
  it('follows the modules the operator activated, and nothing else', () => {
    const everything = stepsFor(modulesFromRows(ALL));
    expect(everything).toEqual(['welcome', 'team', 'business', 'leads', 'activities', 'forms', 'field', 'supply', 'expenses', 'insights', 'build', 'done']);

    // Lead management only: no field force, supply chain or expense questions at all.
    expect(stepsFor(modulesFromRows([USERS, mod('crm', 'crm'), mod('crm_leads', 'crm')]))).toEqual(['welcome', 'team', 'business', 'leads', 'insights', 'build', 'done']);
    // Nothing activated: only the questions that need no module at all.
    expect(stepsFor(modulesFromRows([]))).toEqual(['welcome', 'business', 'build', 'done']);
  });

  // Onboarding configures through the product's own routes, so each step follows the module that
  // route is gated on. A step shown without it would only fail at the build with "Module not enabled".
  it('asks only what the real endpoints would accept', () => {
    // A CRM sub-module without `crm` itself: every /crm route refuses, so there is no leads step
    // and nothing to arrange on a dashboard (layouts are saved under /crm).
    const subOnly = stepsFor(modulesFromRows([USERS, mod('crm_leads', 'crm')]));
    expect(subOnly).not.toContain('leads');
    expect(subOnly).not.toContain('insights');

    // Field force without CRM and without the analytics page: activities, forms and attendance, but no tiles.
    const fieldOnly = stepsFor(modulesFromRows([USERS, mod('attendance', 'field_force'), mod('activities', 'field_force'), mod('form_builder', 'field_force')]));
    expect(fieldOnly).toEqual(['welcome', 'team', 'business', 'activities', 'forms', 'field', 'build', 'done']);

    // Attendance without the activities module: POST /activities would refuse, and a form hangs off an activity.
    const noActivities = stepsFor(modulesFromRows([USERS, mod('attendance', 'field_force'), mod('work_activities', 'field_force'), mod('form_builder', 'field_force')]));
    expect(noActivities).toEqual(['welcome', 'team', 'business', 'field', 'build', 'done']);

    // No `users` module: the admin cannot add people, so they are not asked for a list.
    expect(stepsFor(modulesFromRows([mod('crm', 'crm')]))).not.toContain('team');
  });

  // The field-force tiles are pinned through /crm/dashboard-layouts/ffm, which admits `crm` OR `analytics`.
  it('offers dashboard tiles to a field-force client who holds analytics, with or without crm', () => {
    // The commonest live shape: field force with the analytics page, and no crm.
    const field = modulesFromRows([USERS, mod('attendance', 'field_force'), mod('activities', 'field_force'), mod('form_builder', 'field_force'), mod('analytics', 'field_force')]);
    expect(field).toMatchObject({ field_force: true, analytics: true, lead_management: false });
    expect(canPinFieldTiles(field)).toBe(true);
    // Tiles are asked about; a lead form still is not.
    expect(stepsFor(field)).toEqual(['welcome', 'team', 'business', 'activities', 'forms', 'field', 'insights', 'build', 'done']);

    // No analytics and no crm: the ffm layout would refuse, so nothing is offered.
    const noPage = modulesFromRows([USERS, mod('attendance', 'field_force'), mod('activities', 'field_force')]);
    expect(canPinFieldTiles(noPage)).toBe(false);
    expect(stepsFor(noPage)).not.toContain('insights');

    // crm decides it on its own, as it always has: with a field force the field tiles can be pinned,
    // and without one the step is still asked, for the lead-management tiles.
    expect(canPinFieldTiles(modulesFromRows([USERS, mod('crm', 'crm'), mod('attendance', 'field_force')]))).toBe(true);
    const leadsOnly = modulesFromRows([USERS, mod('crm', 'crm')]);
    expect(canPinFieldTiles(leadsOnly)).toBe(false);
    expect(stepsFor(leadsOnly)).toContain('insights');

    // Expenses alone is not a field force (see below), so an expenses-only client is not offered field tiles.
    expect(stepsFor(modulesFromRows([USERS, mod('field_expenses', 'field_force')]))).not.toContain('insights');
    // A grant list that cannot be read has no analytics either.
    expect(modulesFromRows(null)).toMatchObject({ analytics: false });
  });

  it('treats expense management as its own product, though it sits in the field-force package', () => {
    // A client who bought ONLY expenses must not be walked through attendance and beats.
    const m = modulesFromRows([USERS, mod('field_expenses', 'field_force')]);
    expect(m).toMatchObject({ expenses: true, field_force: false });
    expect(stepsFor(m)).toEqual(['welcome', 'team', 'business', 'expenses', 'build', 'done']);
  });

  it('asks about forms only when the client can build them', () => {
    const noBuilder = stepsFor(modulesFromRows([USERS, mod('attendance', 'field_force'), mod('activities', 'field_force')]));
    expect(noBuilder).toContain('activities');
    expect(noBuilder).not.toContain('forms');
  });

  it('survives junk grant rows', () => {
    expect(modulesFromRows(null)).toMatchObject({ field_force: false, lead_management: false });
    expect(modulesFromRows([{ module_id: null, package: 'crm' } as any, {} as any])).toMatchObject({ lead_management: false });
  });
});

describe('getState', () => {
  it('tells the client admin their steps, from their real grants', async () => {
    grants = [USERS, mod('crm', 'crm'), mod('crm_leads', 'crm'), mod('field_expenses', 'field_force')];
    const s = await getState(admin);
    expect(s).toMatchObject({ available: true, status: 'pending', can_run: true, client: { id: CLIENT, name: 'Vanrakshak' } });
    expect(s.steps).toEqual(['welcome', 'team', 'business', 'leads', 'expenses', 'insights', 'build', 'done']);
    expect(s.modules).toMatchObject({ lead_management: true, expenses: true, field_force: false, supply_chain: false });
  });

  it('shows nothing to a client that has not been opened for onboarding', async () => {
    row = null;
    // Every existing client is in this state: no row, so nothing changes for them.
    expect(await getState(admin)).toMatchObject({ available: false, status: 'not_started', steps: [] });
  });

  it('lets a non-admin see it is under way but not run it', async () => {
    expect(await getState(rep)).toMatchObject({ available: true, can_run: false });
  });

  it('reads a missing table as "not started" rather than failing sign-in', async () => {
    supa().setDefault('client_onboarding', { data: null, error: { code: '42P01', message: 'relation "client_onboarding" does not exist' } });
    expect(await getState(admin)).toMatchObject({ available: false, status: 'not_started' });
  });

  it('asks only the universal questions when the grants cannot be read', async () => {
    supa().setDefault('v_client_enabled_modules', { data: null, error: { message: 'boom' } });
    // Fail closed: an unreadable grant list must never widen what is asked.
    expect((await getState(admin)).steps).toEqual(['welcome', 'business', 'build', 'done']);
  });

  it('does not resume on a step whose module has since been switched off', async () => {
    row.current_step = 'supply';
    grants = [USERS, mod('crm', 'crm'), mod('crm_leads', 'crm')];
    expect((await getState(admin)).current_step).toBeNull();
  });
});

describe('saveAnswers', () => {
  it('stores progress and moves the setup to in progress', async () => {
    const s = await saveAnswers(admin, { step: 'business', answers: { business: { description: 'TMT bars to builders', industry: 'building' } } });
    expect(s.status).toBe('in_progress');
    expect(s.current_step).toBe('business');
    expect(s.answers.business).toMatchObject({ industry: 'building' });
    expect(row.started_by).toBe(admin.id);
  });

  it('drops an answer for a module the client does not have', async () => {
    grants = [USERS, mod('crm', 'crm'), mod('crm_leads', 'crm')];
    const s = await saveAnswers(admin, { step: 'expenses', answers: { expenses: { auto_approve_under: 99999 }, leads: { daily_target: 5 } } });
    // No expense module: the answer is not stored, and "expenses" is not somewhere to resume.
    expect(s.answers).not.toHaveProperty('expenses');
    expect(s.answers.leads).toMatchObject({ daily_target: 5 });
    expect(s.current_step).toBeNull();
  });

  it('keeps earlier steps when a later one is saved', async () => {
    await saveAnswers(admin, { answers: { business: { industry: 'fmcg' } } });
    const s = await saveAnswers(admin, { answers: { leads: { daily_target: 4 } } });
    expect(s.answers).toMatchObject({ business: { industry: 'fmcg' }, leads: { daily_target: 4 } });
  });

  it('refuses a non-admin, and an absurdly large save', async () => {
    await expect(saveAnswers(rep, { answers: { business: { industry: 'fmcg' } } })).rejects.toMatchObject({ statusCode: 403 });
    const huge = 'x'.repeat(260 * 1024);
    await expect(saveAnswers(admin, { answers: { business: { description: huge } } })).rejects.toMatchObject({ statusCode: 413 });
  });

  it('ignores unknown steps and non-object answers', () => {
    const steps = stepsFor(modulesFromRows(ALL));
    expect(mergeAnswers({ business: { a: 1 } }, { hack: { x: 1 }, team: 'nope', leads: [1, 2], field: { shift_start: '09:30' } }, steps))
      .toEqual({ business: { a: 1 }, field: { shift_start: '09:30' } });
    expect(mergeAnswers(null, 'garbage', steps)).toEqual({});
  });
});

// ── The ledger that makes a re-run safe ──────────────────────────────────────

describe('markApplied', () => {
  it('records each job, so an interrupted run resumes instead of creating things twice', async () => {
    await markApplied(admin, { job: 'lead.pipeline', ok: true, ref: 'pipe-1' });
    const r = await markApplied(admin, { job: 'lead.field.site_stage', ok: false, detail: 'A field with that key already exists' });
    expect(r.applied['lead.pipeline']).toMatchObject({ ok: true, ref: 'pipe-1' });
    expect(r.applied['lead.field.site_stage']).toMatchObject({ ok: false, detail: 'A field with that key already exists' });
    // And the client is told on the next read.
    expect((await getState(admin)).applied).toHaveProperty(['lead.pipeline']);
  });

  it('refuses a job id that is not one', async () => {
    await expect(markApplied(admin, { job: '../../etc', ok: true })).rejects.toMatchObject({ statusCode: 400 });
    await expect(markApplied(admin, { job: '', ok: true })).rejects.toMatchObject({ statusCode: 400 });
    expect(JOB_ID.test('users.import')).toBe(true);
    expect(JOB_ID.test('Users Import')).toBe(false);
  });
});

describe('finishing', () => {
  it("gives KINI the client's own description of the business, once", async () => {
    row.answers = { business: { description: 'We sell TMT bars and cement to contractors across Maharashtra.', industry: 'building', sell_to: 'b2b' } };
    const s = await completeOnboarding(admin);
    expect(s.status).toBe('completed');
    expect(s.kini_taught).toBe(true);
    expect(orgSettings[0]).toMatchObject({ org_id: ORG, key: 'ai_domain_context', client_id: null });
    expect(orgSettings[0].value.text).toContain('TMT bars');
  });

  it('never overwrites context a person already curated', async () => {
    orgSettings = [{ id: 'existing', key: 'ai_domain_context', value: { text: 'hand written' } }];
    row.answers = { business: { description: 'We sell TMT bars and cement to contractors.' } };
    const s = await completeOnboarding(admin);
    expect(s.kini_taught).toBe(false);
    expect(orgSettings).toHaveLength(1);
  });

  it('skipping is recorded, but cannot hide a setup that finished', async () => {
    expect((await skipOnboarding(admin)).status).toBe('skipped');
    row.status = 'completed';
    expect((await skipOnboarding(admin)).status).toBe('completed');
  });
});

describe('the profile KINI is given', () => {
  it('says only what the client said', () => {
    const text = businessProfileText('Vanrakshak', {
      business: { description: 'We make crop protection products.', industry: 'agri', sell_to: 'both', regions: 'Maharashtra, Gujarat', field_title: 'Agri officers' },
      activities: { selected: ['visit', 'demo'] },
      supply: { channel: 'distributors' },
    });
    expect(text).toContain('Vanrakshak: We make crop protection products.');
    expect(text).toContain('Agriculture');
    expect(text).toContain('"Agri officers"');
    expect(text).toContain('customer or outlet visits, product demos');
    expect(text).toContain('distributors');
  });

  it('is empty when they told us nothing', () => {
    expect(businessProfileText('Vanrakshak', {})).toBe('');
    expect(businessProfileText('Vanrakshak', null)).toBe('');
  });
});

// ── 2. Nothing from the model goes in unchecked ──────────────────────────────

describe('sanitising a drafted lead form', () => {
  it('keeps real fields, slugs the keys and grades the pipeline', () => {
    const d = sanitiseLeadDraft({
      fields: [
        { label: 'Site stage', field_type: 'select', options: ['Foundation', 'Structure', 'Finishing'] },
        { label: 'Tonnage required', field_type: 'number' },
      ],
      stages: ['New', 'Site visit', 'Quote sent', 'Won'],
    });
    expect(d.fields).toEqual([
      { label: 'Site stage', field_key: 'site_stage', field_type: 'select', options: ['Foundation', 'Structure', 'Finishing'] },
      { label: 'Tonnage required', field_key: 'tonnage_required', field_type: 'number' },
    ]);
    expect(d.stages.map((s) => s.stage_type)).toEqual(['open', 'open', 'open', 'won']);
    expect(d.stages.at(-1)!.probability).toBe(99);
    // Probability only ever climbs towards the win.
    const p = d.stages.map((s) => s.probability);
    expect([...p].sort((a, b) => a - b)).toEqual(p);
  });

  it('refuses a type the product does not have, and a field that already exists', () => {
    const d = sanitiseLeadDraft({
      fields: [
        { label: 'Mobile', field_type: 'phone' },                 // built in: the rep would see it twice
        { label: 'Company', field_type: 'text' },                 // built in
        { label: 'Secret', field_type: 'executable' },            // not a type
        { label: 'Budget', field_type: 'select', options: ['Only one'] }, // not a choice
        { label: '<script>alert(1)</script>', field_type: 'text' },
      ],
      stages: [],
    });
    expect(d.fields.map((f) => f.field_key)).toEqual(['secret', 'budget', 'script_alert_1_script']);
    expect(d.fields.find((f) => f.field_key === 'secret')!.field_type).toBe('text');
    expect(d.fields.find((f) => f.field_key === 'budget')).toEqual({ label: 'Budget', field_key: 'budget', field_type: 'text' });
    for (const f of d.fields) {
      expect(DRAFT_FIELD_TYPES).toContain(f.field_type);
      expect(f.field_key).toMatch(/^[a-z][a-z0-9_]*$/);   // the custom-field schema's own rule
    }
  });

  it('bounds the counts and drops duplicates', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ label: `Field ${i}`, field_type: 'text' }));
    const d = sanitiseLeadDraft({ fields: [...many, { label: 'Field 0' }], stages: Array.from({ length: 20 }, (_, i) => `Stage ${i}`).concat(['stage 0']) });
    expect(d.fields).toHaveLength(MAX_DRAFT_FIELDS);
    expect(d.stages.length).toBeLessThanOrEqual(7);
    expect(new Set(d.fields.map((f) => f.field_key)).size).toBe(d.fields.length);
  });

  it('makes nothing out of nonsense', () => {
    for (const junk of [null, 'hello', 42, [], { fields: 'x', stages: 7 }, { fields: [null, 3, {}] }]) {
      expect(sanitiseLeadDraft(junk)).toEqual({ fields: [], stages: [] });
    }
  });

  it('slugs awkward labels into valid keys', () => {
    expect(slugKey('Monthly offtake (₹)')).toBe('monthly_offtake');
    expect(slugKey('3rd party')).toBe('f_3rd_party');
    expect(slugKey('₹₹₹')).toBe('');
    expect(gradeStages([])).toEqual([]);
  });
});

describe('sanitising drafted forms', () => {
  it('keeps one form per activity the client chose, and none they did not', () => {
    const forms = sanitiseFormsDraft({
      forms: [
        { activity: 'visit', title: 'Visit report', description: 'x', questions: [{ label: 'Who did you meet?', qtype: 'short_text', is_required: true }] },
        { activity: 'visit', title: 'Duplicate', questions: [{ label: 'Q', qtype: 'short_text' }] },
        { activity: 'collection', title: 'Not chosen', questions: [{ label: 'Q', qtype: 'number' }] },
        { activity: 'made_up', title: 'Invented', questions: [{ label: 'Q', qtype: 'number' }] },
      ],
    }, ['visit', 'stock']);
    expect(forms.map((f) => f.activity)).toEqual(['visit']);
    expect(forms[0].questions[0]).toEqual({ label: 'Who did you meet?', qtype: 'short_text', is_required: true });
  });

  it('holds questions to the builder\'s own types', () => {
    const [f] = sanitiseFormsDraft({
      forms: [{ activity: 'visit', title: 'T', questions: [
        { label: 'Run this', qtype: 'shell' },
        { label: 'Pick one', qtype: 'radio', options: ['Only'] },
        { label: 'Pick', qtype: 'dropdown', options: ['A', 'B', 'a'] },
        ...Array.from({ length: 20 }, (_, i) => ({ label: `Q${i}`, qtype: 'yes_no' })),
      ] }],
    }, ['visit']);
    expect(f.questions).toHaveLength(MAX_FORM_QUESTIONS);
    expect(f.questions[0].qtype).toBe('short_text');
    expect(f.questions[1].qtype).toBe('short_text');           // one option is not a choice
    expect(f.questions[2]).toMatchObject({ qtype: 'dropdown', options: ['A', 'B'] });
    for (const q of f.questions) expect(DRAFT_QTYPES).toContain(q.qtype);
  });
});

describe('templates', () => {
  it('every industry has a usable lead form, with valid keys and types', () => {
    for (const id of [...INDUSTRY_IDS, 'nonsense', null]) {
      const t = leadTemplate(id);
      expect(t.source).toBe('template');
      expect(t.fields.length).toBeGreaterThanOrEqual(4);
      expect(t.stages.length).toBeGreaterThanOrEqual(4);
      expect(t.stages.filter((s) => s.stage_type === 'won')).toHaveLength(1);
      for (const f of t.fields) {
        expect(f.field_key).toMatch(/^[a-z][a-z0-9_]*$/);
        expect(DRAFT_FIELD_TYPES).toContain(f.field_type);
        if (f.field_type === 'select') expect(f.options!.length).toBeGreaterThanOrEqual(2);
      }
    }
  });

  it('every activity has a form, built from real question types', () => {
    const { forms } = formsTemplate(ACTIVITY_IDS);
    expect(forms.map((f) => f.activity)).toEqual(ACTIVITY_IDS);
    for (const f of forms) {
      expect(f.questions.length).toBeGreaterThanOrEqual(4);
      for (const q of f.questions) {
        expect(DRAFT_QTYPES).toContain(q.qtype);
        if (['dropdown', 'radio', 'checkbox'].includes(q.qtype)) expect(q.options!.length).toBeGreaterThanOrEqual(2);
      }
    }
    expect(formsTemplate(['visit', 'visit', 'nope']).forms).toHaveLength(1);
  });
});

describe('KINI drafting', () => {
  const brief = { company: 'Vanrakshak', description: 'We sell TMT bars to builders.', industry: 'building', sell_to: 'b2b' };

  it('uses the model when it answers with a real form', async () => {
    ai.mockResolvedValue('Here you go:\n```json\n' + JSON.stringify({
      fields: [{ label: 'Site stage', field_type: 'select', options: ['Foundation', 'Structure'] }, { label: 'Tonnage', field_type: 'number' }, { label: 'Contractor', field_type: 'text' }],
      stages: ['New', 'Site visit', 'Quote', 'Won'],
    }) + '\n```');
    const d = await draftLeadForm(brief);
    expect(d.source).toBe('ai');
    expect(d.fields.map((f) => f.field_key)).toEqual(['site_stage', 'tonnage', 'contractor']);
  });

  it('falls back to the template when the model fails, rambles, or returns too little', async () => {
    ai.mockRejectedValue(new Error('no key'));
    expect((await draftLeadForm(brief)).source).toBe('template');
    ai.mockResolvedValue('I am sorry, I cannot help with that.');
    expect((await draftLeadForm(brief)).source).toBe('template');
    ai.mockResolvedValue(JSON.stringify({ fields: [{ label: 'One', field_type: 'text' }], stages: ['New'] }));
    const d = await draftLeadForm(brief);
    expect(d.source).toBe('template');
    expect(d.fields.length).toBeGreaterThanOrEqual(4);
  });

  it('does not call the model at all with nothing to go on', async () => {
    expect((await draftLeadForm({})).source).toBe('template');
    expect(ai).not.toHaveBeenCalled();
  });

  it('gives every chosen activity a form, filling what the model skipped', async () => {
    ai.mockResolvedValue(JSON.stringify({ forms: [{ activity: 'visit', title: 'Site call', description: 'd', questions: [
      { label: 'Who was on site?', qtype: 'short_text', is_required: true }, { label: 'Stage of work', qtype: 'radio', options: ['Foundation', 'Structure'] }, { label: 'Photo', qtype: 'image' },
    ] }] }));
    const d = await draftForms(brief, ['visit', 'collection']);
    expect(d.source).toBe('ai');
    expect(d.forms.map((f) => f.activity)).toEqual(['visit', 'collection']);
    expect(d.forms[0].title).toBe('Site call');
    expect(d.forms[1].title).toBe('Collection receipt');   // from the template
  });

  it('falls back whole when the model fails, and drafts nothing for no activities', async () => {
    ai.mockRejectedValue(new Error('down'));
    expect(await draftForms(brief, ['stock'])).toMatchObject({ source: 'template', forms: [{ activity: 'stock' }] });
    expect((await draftForms(brief, [])).forms).toEqual([]);
  });

  it('finds the JSON inside prose', () => {
    expect(extractJson('sure! {"a":1} hope that helps')).toEqual({ a: 1 });
    expect(extractJson('no json here')).toBeNull();
    expect(extractJson('{broken')).toBeNull();
  });
});

// ── Operator side ────────────────────────────────────────────────────────────

describe('Client Management', () => {
  it('is for the Kinematic team only', async () => {
    await expect(listForOperator(admin)).rejects.toMatchObject({ statusCode: 403 });
    await expect(startForClient(admin, CLIENT)).rejects.toMatchObject({ statusCode: 403 });
  });

  it('shows where each opened client stands', async () => {
    row.status = 'in_progress';
    row.applied = { 'users.import': { ok: true }, 'lead.pipeline': { ok: true }, 'expense.policy': { ok: false } };
    const [c] = await listForOperator(operator);
    expect(c).toMatchObject({ client_id: CLIENT, client_name: 'Vanrakshak', status: 'in_progress', jobs_done: 2, jobs_failed: 1 });
  });

  it('opens onboarding for a client that has none', async () => {
    row = null;
    expect(await startForClient(operator, CLIENT)).toEqual({ client_id: CLIENT, status: 'pending' });
    expect(row).toMatchObject({ client_id: CLIENT, org_id: ORG, status: 'pending' });
  });

  it('re-opening keeps the answers and the ledger — asking again must not configure again', async () => {
    row.status = 'completed';
    row.answers = { business: { industry: 'fmcg' } };
    row.applied = { 'lead.pipeline': { ok: true } };
    await openForClient(CLIENT);
    expect(row.status).toBe('pending');
    expect(row.answers).toEqual({ business: { industry: 'fmcg' } });
    expect(row.applied).toEqual({ 'lead.pipeline': { ok: true } });
  });

  // ── What the client chose ──────────────────────────────────────────────────
  //
  // The raw jsonb is not a readable answer: it carries catalogue IDS, not labels, and the wizard's own shapes.
  // These pin the rendering AND the thing that made this worth building — that a job which did NOT apply is
  // visible. A client's setup once reported success with four jobs failed on a database constraint, and the only
  // record was a ledger nothing displayed.

  it('renders every step a client answered, with labels rather than catalogue ids', async () => {
    row.status = 'completed';
    row.answers = {
      business: { industry: 'building', sell_to: 'b2b', regions: 'Maharashtra, Gujarat', description: 'We make TMT bars.' },
      activities: { selected: ['visit', 'order'], geofence: true },
      leads: {
        sources: ['Field visits', 'Referrals'],
        stages: [{ name: 'Lead captured' }, { name: 'Qualified' }, { name: 'Won' }],
        fields: [{ label: 'Project type', enabled: true }, { label: 'Dropped field', enabled: false }],
        stagnant_days: 14,
      },
      insights: { crm: ['lead_aging', 'lead_velocity'] },
      field: { shift_start: '09:30', shift_end: '18:30', weekly_off: [0], selfie_required: true },
      expenses: { categories: ['Travel', 'Food'], mileage_rate: 12, enforcement: 'block' },
      supply: { channel: 'dealers', credit_days: 30 },
    };
    const out = await answersForOperator(operator, CLIENT);
    const by = Object.fromEntries(out.sections.map((x) => [x.step, x.lines.join(' | ')]));

    // Labels, not ids: 'building' and 'visit' mean nothing to a reader.
    expect(by.business).toContain('Industry: Building materials');
    expect(by.business).toContain('Sells to: businesses');
    expect(by.activities).toContain('Customer or outlet visits');
    expect(by.activities).toContain('Order taking');
    expect(by.activities).not.toContain('visit, order');

    expect(by.leads).toContain('Pipeline: Lead captured → Qualified → Won');
    expect(by.leads).toContain('Lead sources: Field visits, Referrals');
    // A field they turned off is counted, not listed as chosen.
    expect(by.leads).toContain('Lead fields (1): Project type');
    expect(by.leads).toContain('1 suggested field(s) they turned off');
    expect(by.leads).toContain('stagnant after 14 days');

    expect(by.field).toContain('Shift: 09:30 to 18:30');
    expect(by.field).toContain('Weekly off: Sunday');
    expect(by.field).toContain('Selfie at check-in: yes');
    expect(by.expenses).toContain('Over the limit: blocked');
    expect(by.supply).toContain('Sells to dealers directly');
    expect(by.insights).toContain('CRM tiles (2)');
  });

  it('leaves out a step with nothing answered, rather than showing blanks', () => {
    const out = answersSummary({ business: { industry: 'fmcg' } });
    expect(out.map((x) => x.step)).toEqual(['business']);
    // welcome / build / done carry no answers and never appear.
    expect(out.some((x) => ['welcome', 'build', 'done'].includes(x.step))).toBe(false);
  });

  it('survives a half-finished run and junk shapes without throwing', () => {
    expect(answersSummary(null)).toEqual([]);
    expect(answersSummary({})).toEqual([]);
    expect(() => answersSummary({ leads: 'not an object', activities: { selected: 'nope' } } as any)).not.toThrow();
    expect(answersSummary({ leads: { stages: [{}, { name: '' }] } } as any)).toEqual([]);
    // A titled-nothing form must not render as "Forms (1): (3 questions)".
    expect(answersSummary({ forms: { forms: [{ questions: [1, 2, 3] }] } } as any)).toEqual([]);
  });

  it('SHOWS THE JOBS THAT DID NOT APPLY, with the reason the server gave', async () => {
    row.status = 'completed';
    row.answers = { insights: { crm: ['lead_aging'] } };
    row.applied = {
      'lead.pipeline': { ok: true, at: '2026-12-03T16:01:15.452Z' },
      'insight.crm.lead_aging': { ok: false, at: '2026-12-03T16:01:24.932Z', detail: 'violates check constraint "crm_dashboard_layouts_page_check"' },
      'insight.crm.lead_velocity': { ok: false, at: '2026-12-03T16:01:25.021Z', detail: 'violates check constraint "crm_dashboard_layouts_page_check"' },
    };
    const out = await answersForOperator(operator, CLIENT);
    expect(out.jobs_done).toBe(1);
    expect(out.jobs_failed).toBe(2);
    expect(out.failures.map((f) => f.id)).toEqual(['insight.crm.lead_aging', 'insight.crm.lead_velocity']);
    expect(out.failures[0].detail).toMatch(/crm_dashboard_layouts_page_check/);
    expect(out.failures[0].at).toBe('2026-12-03T16:01:24.932Z');
    // The status says completed while part of it was refused — which is exactly the state worth seeing.
    expect(out.status).toBe('completed');
  });

  it('a job with no recorded reason still reads as a failure', async () => {
    row.status = 'completed';
    row.applied = { 'lead.pipeline': { ok: false } };
    const out = await answersForOperator(operator, CLIENT);
    expect(out.failures).toEqual([{ id: 'lead.pipeline', detail: 'No reason was recorded.', at: null }]);
  });

  it('counts only the steps that can hold an answer, so welcome/build/done never read as blank', async () => {
    row.answers = { business: { industry: 'fmcg' } };
    const out = await answersForOperator(operator, CLIENT);
    expect(out.steps).toContain('welcome');
    expect(out.steps).toContain('build');
    expect(out.steps).toContain('done');
    const answerable = out.answerable.map((x) => x.step);
    expect(answerable).not.toContain('welcome');
    expect(answerable).not.toContain('build');
    expect(answerable).not.toContain('done');
    // Every answerable step carries the label the sections use, so a blank one can be named.
    expect(out.answerable.find((x) => x.step === 'business')?.label).toBe('Their business');
    expect(answerable.length).toBe(out.steps.length - 3);
  });

  it('carries the raw answers too, for when the summary is not enough', async () => {
    row.answers = { business: { industry: 'fmcg', sell_to: 'b2c' } };
    const out = await answersForOperator(operator, CLIENT);
    expect(out.raw).toEqual({ business: { industry: 'fmcg', sell_to: 'b2c' } });
  });

  it('is for the Kinematic team only, and 404s on a client with no onboarding', async () => {
    await expect(answersForOperator(admin, CLIENT)).rejects.toMatchObject({ statusCode: 403 });
    await expect(answersForOperator(operator, 'not-a-uuid')).rejects.toMatchObject({ statusCode: 400 });
    row = null;
    await expect(answersForOperator(operator, CLIENT)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('refuses an id that is not a client', async () => {
    await expect(startForClient(operator, 'nope')).rejects.toMatchObject({ statusCode: 400 });
  });
});
