/* eslint-disable no-console */
/**
 * KOF — seed the three paper forms into Form Builder, on the KINEMATIC project.
 *
 * Mirrors the sheets the federation uses today (supplied 8 Dec 2026):
 *   1. "KOF Party Data Form"            — the party master-data sheet
 *                                         (party, bank, GST/PAN, dept contacts).
 *   2. "Nominal Membership Application" — Membership Application Form, nominal
 *                                         members under B-1 No. 5.3, incl. the
 *                                         Rs. 200 admission fee, the enclosure
 *                                         list and the office-use block.
 *   3. "Customer Evaluation Form"       — Ref KOF:MKTG:ISO:CEF:2025-26: the
 *                                         four ISO criteria scored on their
 *                                         bands, plus credit limit and days.
 *
 * Each form is linked to the activity `onboard-kof.ts` created for it, and is
 * stamped with KOF's client_id so only KOF dashboards and KOF mobile users see
 * it (builder read filters + migration_builder_forms_client_id.sql).
 *
 * Run as a ONE-OFF ECS task on the backend image, after onboard-kof.ts (it
 * needs the activities). Idempotent per form title: a form that already exists
 * is left alone.
 *
 * Modes (argv): --inspect (default, read-only) | --dry-run | --commit
 * Options:      --publish   create as `published` (live for the apps) instead
 *                           of `draft` (reviewable in the builder first).
 */
import { randomUUID } from 'crypto';
import { adminClientFor } from '../lib/projects';

const PROJECT = 'kinematic';
const db = adminClientFor(PROJECT);

const ORG_ID = 'dc331b20-8205-4b82-8fa3-43799be61105';
const CLIENT_ID = 'cfe0a95b-88a7-4985-bbe7-d095611abbd0';

const MODE: 'inspect' | 'dry-run' | 'commit' =
  process.argv.includes('--commit') ? 'commit'
  : process.argv.includes('--dry-run') ? 'dry-run'
  : 'inspect';
const dry = MODE !== 'commit';
const PUBLISH = process.argv.includes('--publish');

type Opt = { label: string; value: string };
const opts = (labels: string[]): Opt[] => labels.map((l) => ({ label: l, value: l }));

type QSpec = {
  key: string; qtype: string; label: string;
  required?: boolean; options?: string[]; placeholder?: string;
  dep?: string;    // key of the question this one depends on
  depVal?: string; // value of that question which reveals this one
};

type FormSpec = {
  title: string; description: string; activity: string; icon: string; color: string;
  page: string; questions: QSpec[];
};

// ── Shared option lists ─────────────────────────────────────────────────────
const CONSTITUTION = ['Co-operative Society', 'Partnership Firm', 'Individual', 'Institution', 'Company'];
const ADDRESS_PROOF = ['Telephone bill (Landline)', 'Aadhaar Card', 'Ration Card', 'Passport'];
const PHOTO_ID = ['Voters ID Card', 'Driving License', 'PAN Card', 'Passport', 'Aadhaar Card'];
const FEE_MODE = ['Cash', 'Cheque', 'DD'];
const BUSINESS_TYPE = ['Distributor', 'Dealer', 'Wholesaler', 'Retailer', 'Institution', 'Government / Co-operative', 'Other'];
// The four ISO evaluation bands exactly as the printed form scores them.
const BANDS = ['Very Good (9-10)', 'Good (6-8)', 'Satisfactory (4-6)', 'Bad (below 3)'];

// ── 1. Party Data Form ──────────────────────────────────────────────────────
const PARTY_DATA: FormSpec = {
  title: 'KOF Party Data Form',
  description: 'Party master data for KOF records — party, bank, statutory and department contact details.',
  activity: 'Party Data Collection',
  icon: '🗂️', color: '#7c3aed',
  page: 'Party Data',
  questions: [
    { key: 'sec_party', qtype: 'section_header', label: '1. Party Details' },
    { key: 'party_name', qtype: 'short_text', label: 'Party Name', required: true },
    { key: 'full_address', qtype: 'long_text', label: 'Full Address', required: true },
    { key: 'proprietor', qtype: 'short_text', label: 'Proprietor / MD' },
    { key: 'contact_person', qtype: 'short_text', label: 'Contact Person', required: true },
    { key: 'contact_designation', qtype: 'short_text', label: 'Designation' },
    { key: 'telephone', qtype: 'short_text', label: 'Telephone No.' },
    { key: 'mobile', qtype: 'phone', label: 'Mobile No.', required: true },
    { key: 'fax', qtype: 'short_text', label: 'Fax No.' },
    { key: 'website', qtype: 'short_text', label: 'Web Address' },
    { key: 'email', qtype: 'email', label: 'E-mail' },

    { key: 'sec_statutory', qtype: 'section_header', label: '2. Statutory & Bank Details' },
    { key: 'gst_no', qtype: 'short_text', label: 'GST No.', required: true },
    { key: 'pan_no', qtype: 'short_text', label: 'PAN No.', required: true },
    { key: 'banker', qtype: 'short_text', label: 'Name of the Banker' },
    { key: 'branch', qtype: 'short_text', label: 'Branch & Branch Code' },
    { key: 'account_no', qtype: 'short_text', label: 'Account No.' },

    { key: 'sec_accounts', qtype: 'section_header', label: '3. Accounts Department' },
    { key: 'acc_name', qtype: 'short_text', label: 'Name & Designation (Accounts)' },
    { key: 'acc_mobile', qtype: 'phone', label: 'Mobile No. (Accounts)' },
    { key: 'acc_email', qtype: 'email', label: 'E-mail ID (Accounts)' },

    { key: 'sec_purchase', qtype: 'section_header', label: '4. Purchase Department' },
    { key: 'pur_name', qtype: 'short_text', label: 'Name & Designation (Purchase)' },
    { key: 'pur_mobile', qtype: 'phone', label: 'Mobile No. (Purchase)' },
    { key: 'pur_email', qtype: 'email', label: 'E-mail ID (Purchase)' },

    { key: 'sec_enclosures', qtype: 'section_header', label: '5. Enclosures' },
    { key: 'gst_copy', qtype: 'image', label: 'GST Certificate copy', required: true },
    { key: 'pan_copy', qtype: 'image', label: 'PAN card copy', required: true },
    { key: 'address_proof_copy', qtype: 'image', label: 'Address proof', required: true },

    { key: 'sec_declaration', qtype: 'section_header', label: '6. Declaration' },
    { key: 'declaration', qtype: 'yes_no', label: 'The party declares the information furnished is correct to the best of their knowledge', required: true },
    { key: 'place', qtype: 'short_text', label: 'Place' },
    { key: 'date', qtype: 'date', label: 'Date', required: true },
    { key: 'signature', qtype: 'signature', label: 'Authorised signatory with seal', required: true },
    { key: 'location', qtype: 'location', label: 'Party location' },
  ],
};

// ── 2. Nominal Membership Application ───────────────────────────────────────
const MEMBERSHIP: FormSpec = {
  title: 'Nominal Membership Application',
  description: 'Membership application for nominal members (B-1 No. 5.3) — Rs. 200 admission fee, particulars and enclosures.',
  activity: 'Nominal Membership Enrolment',
  icon: '📝', color: '#db2777',
  page: 'Membership Application',
  questions: [
    { key: 'sec_applicant', qtype: 'section_header', label: '1. Applicant Particulars' },
    { key: 'applicant_name', qtype: 'short_text', label: 'Name of Firm / Institution / Individual', required: true },
    { key: 'full_address', qtype: 'long_text', label: 'Full Address', required: true },
    { key: 'constitution', qtype: 'dropdown', label: 'Whether a Co-operative Society / Partnership Firm / Individual / Institution', required: true, options: CONSTITUTION },
    { key: 'reg_no', qtype: 'short_text', label: 'Registered No.' },
    { key: 'reg_date', qtype: 'date', label: 'Date of Registration' },
    { key: 'head_name', qtype: 'short_text', label: 'Name of the Managing Director / President / Secretary' },
    { key: 'mobile', qtype: 'phone', label: 'Mobile No.', required: true },
    { key: 'email', qtype: 'email', label: 'E-mail' },
    { key: 'gst_no', qtype: 'short_text', label: 'GST No.' },

    { key: 'sec_constitution', qtype: 'section_header', label: '2. Partnership / Company Details' },
    { key: 'partners', qtype: 'long_text', label: 'Name of the Partners', dep: 'constitution', depVal: 'Partnership Firm' },
    { key: 'partnership_registered', qtype: 'yes_no', label: 'Is the partnership registered?', dep: 'constitution', depVal: 'Partnership Firm' },
    { key: 'partnership_deed', qtype: 'image', label: 'Copy of the Partnership Deed', dep: 'constitution', depVal: 'Partnership Firm' },
    { key: 'moa', qtype: 'image', label: 'Memorandum of Association', dep: 'constitution', depVal: 'Company' },
    { key: 'other_particulars', qtype: 'long_text', label: 'Other particulars, if any' },

    { key: 'sec_fee', qtype: 'section_header', label: '3. Admission Fee' },
    { key: 'fee_amount', qtype: 'number', label: 'Admission Fee (Rs.)', required: true, placeholder: '200' },
    { key: 'fee_mode', qtype: 'radio', label: 'Paid by', required: true, options: FEE_MODE },
    { key: 'instrument_no', qtype: 'short_text', label: 'Cheque / DD No.' },
    { key: 'drawn_on', qtype: 'short_text', label: 'Drawn on (Bank & Branch)' },
    { key: 'instrument_date', qtype: 'date', label: 'Instrument Date' },

    { key: 'sec_enclosures', qtype: 'section_header', label: '4. Enclosures' },
    { key: 'gst_copy', qtype: 'image', label: 'GST Certificate copy' },
    { key: 'firm_reg_copy', qtype: 'image', label: 'Firm registration copy' },
    { key: 'address_proof_type', qtype: 'dropdown', label: 'Address proof (any one)', options: ADDRESS_PROOF },
    { key: 'address_proof_copy', qtype: 'image', label: 'Address proof copy' },
    { key: 'photo_id_type', qtype: 'dropdown', label: 'Photo identity proof (any one)', options: PHOTO_ID },
    { key: 'photo_id_copy', qtype: 'image', label: 'Photo identity proof copy' },
    { key: 'seal', qtype: 'image', label: 'Seal of the Company / Institution / Firm' },

    { key: 'sec_declaration', qtype: 'section_header', label: '5. Declaration' },
    { key: 'place', qtype: 'short_text', label: 'Place' },
    { key: 'date', qtype: 'date', label: 'Date', required: true },
    { key: 'signature', qtype: 'signature', label: "Applicant's signature", required: true },
    { key: 'location', qtype: 'location', label: 'Applicant location' },

    // Filled in by KOF staff on the submitted report (admins can edit a
    // submission) — never asked of the applicant in the field.
    { key: 'sec_office', qtype: 'section_header', label: '6. Office Use — KOF staff only' },
    { key: 'recommended', qtype: 'yes_no', label: 'Recommended by DGM (M&M) / concerned officer' },
    { key: 'office_remarks', qtype: 'long_text', label: 'Remarks' },
    { key: 'md_decision', qtype: 'dropdown', label: 'Managing Director — Accepted / Not Accepted', options: ['Accepted', 'Not Accepted'] },
    { key: 'receipt_no', qtype: 'short_text', label: 'Finance — Receipt No.' },
    { key: 'receipt_date', qtype: 'date', label: 'Finance — Receipt Date' },
    { key: 'membership_serial', qtype: 'short_text', label: 'Membership serial number' },
  ],
};

// ── 3. Customer Evaluation Form ─────────────────────────────────────────────
const EVALUATION: FormSpec = {
  title: 'Customer Evaluation Form',
  description: 'Ref KOF:MKTG:ISO:CEF:2025-26 — party evaluation on the four ISO criteria, with credit limit recommendation.',
  activity: 'Customer Evaluation',
  icon: '⭐', color: '#ea580c',
  page: 'Customer Evaluation',
  questions: [
    { key: 'sec_party', qtype: 'section_header', label: '1. Party Details' },
    { key: 'date', qtype: 'date', label: 'Date', required: true },
    { key: 'party_name', qtype: 'short_text', label: 'Name of Party (Public / Pvt. Ltd. / Firm etc.)', required: true },
    { key: 'person_name', qtype: 'short_text', label: 'Name of Person (MD / CEO / Proprietor etc.)', required: true },
    { key: 'permanent_address', qtype: 'long_text', label: 'Permanent Address', required: true },
    { key: 'permanent_phone', qtype: 'phone', label: 'Permanent Address — Phone No.' },
    { key: 'gst_no', qtype: 'short_text', label: 'GST No.' },
    { key: 'reg_no', qtype: 'short_text', label: 'Reg No.' },
    { key: 'corr_address', qtype: 'long_text', label: 'Correspondence Address' },
    { key: 'corr_phone', qtype: 'short_text', label: 'Correspondence — Phone No(s).' },
    { key: 'website', qtype: 'short_text', label: 'Web' },

    { key: 'sec_contact', qtype: 'section_header', label: '2. Contact Person' },
    { key: 'contact_name', qtype: 'short_text', label: 'Contact Person Name', required: true },
    { key: 'contact_designation', qtype: 'short_text', label: 'Designation' },
    { key: 'contact_phone', qtype: 'phone', label: 'Phone No.' },
    { key: 'contact_email', qtype: 'email', label: 'E-Mail' },
    { key: 'contact_fax', qtype: 'short_text', label: 'Fax No.' },
    { key: 'business_type', qtype: 'dropdown', label: 'Type of Business', required: true, options: BUSINESS_TYPE },

    { key: 'sec_criteria', qtype: 'section_header', label: '3. Evaluation Criteria' },
    { key: 'financial_soundness', qtype: 'dropdown', label: 'Financial Soundness', required: true, options: BANDS },
    { key: 'credit_worthiness', qtype: 'dropdown', label: 'Credit Worthiness', required: true, options: BANDS },
    { key: 'infrastructure', qtype: 'dropdown', label: 'Infrastructure', required: true, options: BANDS },
    { key: 'experience', qtype: 'dropdown', label: 'Experience', required: true, options: BANDS },

    { key: 'sec_recommendation', qtype: 'section_header', label: '4. Recommendation' },
    { key: 'business_can_be_done', qtype: 'yes_no', label: 'Business can be done?', required: true },
    { key: 'reasons', qtype: 'long_text', label: 'Reasons for Yes or No', required: true },
    { key: 'credit_limit', qtype: 'number', label: 'Credit Limit (Rs.)' },
    { key: 'credit_days', qtype: 'number', label: 'Credit Limit — No. of days' },

    { key: 'sec_signoff', qtype: 'section_header', label: '5. Sign-off' },
    { key: 'evaluated_by', qtype: 'short_text', label: 'Evaluated by — AE / E (Sales) / MO', required: true },
    { key: 'place', qtype: 'short_text', label: 'Place' },
    { key: 'signature', qtype: 'signature', label: 'Signature' },
    { key: 'location', qtype: 'location', label: 'Party location' },
  ],
};

const FORMS: FormSpec[] = [PARTY_DATA, MEMBERSHIP, EVALUATION];

function log(...a: unknown[]) { console.log('[kof-forms]', ...a); }

async function activityIdByName(name: string): Promise<string | null> {
  const { data, error } = await db.from('activities')
    .select('id').eq('org_id', ORG_ID).eq('client_id', CLIENT_ID).eq('name', name).maybeSingle();
  if (error) throw new Error(`activities lookup "${name}": ${error.message}`);
  return (data as any)?.id || null;
}

async function seed(spec: FormSpec) {
  const { data: existing } = await db.from('builder_forms')
    .select('id,status').eq('org_id', ORG_ID).eq('client_id', CLIENT_ID).eq('title', spec.title).maybeSingle();
  if (existing) {
    log(`"${spec.title}" already exists (${(existing as any).id}, status=${(existing as any).status}) — skipped.`);
    return;
  }
  const activityId = await activityIdByName(spec.activity);
  if (!activityId) {
    throw new Error(`activity "${spec.activity}" not found for KOF — run onboard-kof.ts (commit) first.`);
  }

  const formId = randomUUID();
  const pageId = randomUUID();
  const status = PUBLISH ? 'published' : 'draft';
  const idByKey = new Map<string, string>();
  for (const q of spec.questions) idByKey.set(q.key, randomUUID());

  const questionRows = spec.questions.map((q, i) => ({
    id: idByKey.get(q.key)!,
    form_id: formId,
    page_id: pageId,
    qtype: q.qtype,
    label: q.label,
    is_required: !!q.required,
    q_order: i,
    options: q.options ? opts(q.options) : [],
    validation: {},
    logic: [],
    placeholder: q.placeholder ?? null,
    depends_on_id: q.dep ? idByKey.get(q.dep)! : null,
    depends_on_value: q.depVal ?? null,
    keyboard_type: q.qtype === 'number' ? 'number' : q.qtype === 'phone' ? 'phone' : q.qtype === 'email' ? 'email' : 'default',
    image_count: 1,
    camera_only: false,
    is_consent: false,
    media_config: {},
  }));

  const sections = spec.questions.filter((q) => q.qtype === 'section_header').length;
  log(`"${spec.title}" → form=${formId} activity=${spec.activity} (${activityId}) status=${status}`);
  log(`   ${questionRows.length} questions in ${sections} sections, ${questionRows.filter((r) => r.is_required).length} required`);
  if (dry) {
    for (const r of questionRows) {
      const dep = r.depends_on_id ? ` [shown when "${spec.questions.find((q) => idByKey.get(q.key) === r.depends_on_id)?.label}" = ${r.depends_on_value}]` : '';
      const o = (r.options as Opt[]).length ? ` {${(r.options as Opt[]).map((x) => x.label).join(', ')}}` : '';
      log(`   ${String(r.q_order).padStart(2)}. ${r.qtype.padEnd(15)} ${r.label}${r.is_required ? ' *' : ''}${o}${dep}`);
    }
    return;
  }

  const { error: ef } = await db.from('builder_forms').insert({
    id: formId, org_id: ORG_ID, client_id: CLIENT_ID,
    title: spec.title, description: spec.description,
    icon: spec.icon, cover_color: spec.color, status, version: 1,
    activity_id: activityId, requires_photo: false, requires_gps: true,
  });
  if (ef) throw new Error(`builder_forms insert "${spec.title}": ${ef.message}`);

  const { error: ep } = await db.from('builder_pages').insert({
    id: pageId, form_id: formId, title: spec.page, page_order: 0,
  });
  if (ep) throw new Error(`builder_pages insert "${spec.title}": ${ep.message}`);

  const { error: eq } = await db.from('builder_questions').insert(questionRows);
  if (eq) throw new Error(`builder_questions insert "${spec.title}": ${eq.message}`);
}

async function inspect() {
  const forms = (await db.from('builder_forms').select('id,title,status,activity_id')
    .eq('org_id', ORG_ID).eq('client_id', CLIENT_ID)).data || [];
  const acts = (await db.from('activities').select('id,name').eq('org_id', ORG_ID).eq('client_id', CLIENT_ID)).data || [];
  console.log('KOF_FORMS_INSPECT_BEGIN');
  console.log(JSON.stringify({
    existing_forms: forms,
    activities: acts,
    plan: FORMS.map((f) => ({
      title: f.title, activity: f.activity,
      questions: f.questions.length,
      sections: f.questions.filter((q) => q.qtype === 'section_header').length,
      activity_present: (acts as any[]).some((a) => a.name === f.activity),
    })),
  }, null, 2));
  console.log('KOF_FORMS_INSPECT_END');
}

(async () => {
  log(`mode=${MODE} publish=${PUBLISH} project=${PROJECT}`);
  if (MODE === 'inspect') { await inspect(); process.exit(0); }
  log(`=== KOF forms seed (${dry ? 'DRY-RUN — NO WRITES' : 'COMMIT — WRITING'}) ===`);
  for (const spec of FORMS) await seed(spec);
  log(`DONE (${dry ? 'DRY' : 'COMMIT'})`);
  if (!dry && !PUBLISH) log('Forms are DRAFTS — review in Form Builder and publish, or re-run with --publish.');
  process.exit(0);
})().catch((e) => { console.error('[kof-forms] FAILED', e?.stack || e); process.exit(1); });
