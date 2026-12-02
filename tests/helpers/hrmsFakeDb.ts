/**
 * An in-memory PostgREST + Postgres double for the HRMS tests (phase 1 and payroll).
 *
 * It applies the filters services use (eq, neq, is, in, gt, gte, lt, lte, not-null), ordering, paging, head counts, upsert, the unique
 * indexes the code relies on (employee code, one attendance row per person and month, one regular run per entity and month, one payslip per
 * person per run, one open settlement per person, primary keys), the cascades, and what jsonb does to an object (it sorts its keys by
 * length). Every query is recorded so a test can assert both WHAT came back and WHAT was asked (org scope, no plaintext secrets).
 *
 * It also stands in for the plpgsql functions: hrms_next_code, hrms_store_computed_run, hrms_freeze_run, hrms_unfreeze_run and
 * hrms_mark_run_paid. They are written here in TypeScript to do exactly what migration_hrms_payroll.sql does (the SQL itself is proven in
 * PGlite: see the scratch harness named in the final report), so the service layer's use of them can be tested without a database.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import crypto from 'crypto';

export type Row = Record<string, any>;
export interface Filter { t: 'eq' | 'neq' | 'is' | 'in' | 'not' | 'gt' | 'gte' | 'lt' | 'lte'; col: string; val: any }
export interface Query {
  table: string; op: 'select' | 'insert' | 'update' | 'delete' | 'upsert'; filters: Filter[]; orders: Array<{ col: string; asc: boolean }>;
  rows?: Row[]; patch?: Row; returning: boolean; cols: string; count?: string; head?: boolean; range?: [number, number]; limit?: number;
  single?: boolean; maybe?: boolean; onConflict?: string;
}
interface Unique { table: string; cols: string[]; name: string; where?: (r: Row) => boolean }

const UNIQUES: Unique[] = [
  { table: 'hrms_employees', cols: ['org_id', 'code'], name: 'hrms_employees_org_code_uq', where: (r) => !r.deleted_at },
  { table: 'hrms_attendance', cols: ['org_id', 'employee_id', 'month'], name: 'hrms_attendance_org_emp_month_uq' },
  { table: 'hrms_pay_runs', cols: ['org_id', 'entity_id', 'month'], name: 'hrms_pay_runs_regular_uq', where: (r) => r.type === 'regular' },
  { table: 'hrms_payslips', cols: ['run_id', 'employee_id'], name: 'hrms_payslips_run_employee_uq' },
  { table: 'hrms_fnf_cases', cols: ['org_id', 'employee_id'], name: 'hrms_fnf_cases_open_uq', where: (r) => r.status !== 'paid' },
  { table: 'hrms_shifts', cols: ['org_id', 'name'], name: 'hrms_shifts_org_name_uq' },
  { table: 'hrms_roster', cols: ['org_id', 'employee_id', 'week_start'], name: 'hrms_roster_org_emp_week_uq' },
  { table: 'hrms_leave_types', cols: ['org_id', 'code'], name: 'hrms_leave_types_org_code_uq' },
  { table: 'hrms_leave_balances', cols: ['org_id', 'employee_id', 'leave_type_id'], name: 'hrms_leave_balances_org_emp_lt_uq' },
  { table: 'hrms_benefit_enrolments', cols: ['org_id', 'employee_id'], name: 'hrms_benefit_enrolments_org_emp_uq' },
  { table: 'hrms_benefit_claims', cols: ['org_id', 'ref'], name: 'hrms_benefit_claims_org_ref_uq' },
  { table: 'hrms_benefit_config', cols: ['org_id'], name: 'hrms_benefit_config_org_uq' },
  { table: 'hrms_comp_bands', cols: ['org_id', 'grade'], name: 'hrms_comp_bands_org_grade_uq' },
  { table: 'hrms_comp_perf', cols: ['org_id', 'employee_id'], name: 'hrms_comp_perf_org_emp_uq' },
  { table: 'hrms_merit_cycle', cols: ['org_id'], name: 'hrms_merit_cycle_org_uq' },
  { table: 'hrms_ts_projects', cols: ['org_id', 'name'], name: 'hrms_ts_projects_org_name_uq' },
  { table: 'hrms_ts_sheets', cols: ['org_id', 'employee_id', 'week_start'], name: 'hrms_ts_sheets_org_emp_week_uq' },
  { table: 'hrms_ts_config', cols: ['org_id'], name: 'hrms_ts_config_org_uq' },
  { table: 'hrms_learn_courses', cols: ['org_id', 'code'], name: 'hrms_learn_courses_org_code_uq' },
  // Recruitment (phase 13). The real email index is on lower(btrim(email)); this registry compares raw values, so it
  // catches only an exact repeat — the case-insensitive rule is enforced in the service, which is where the caller's
  // sentence comes from. One offer per candidate is exact either way.
  { table: 'hrms_recruitment_candidates', cols: ['org_id', 'opening_id', 'email'], name: 'hrms_rec_cand_open_email_uq' },
  { table: 'hrms_recruitment_offers', cols: ['org_id', 'candidate_id'], name: 'hrms_rec_offer_cand_uq' },
  // Performance (phase 14).
  { table: 'hrms_perf_cycle', cols: ['org_id'], name: 'hrms_perf_cycle_org_uq' },
  { table: 'hrms_perf_cycle_stages', cols: ['cycle_id', 'key'], name: 'hrms_perf_stage_cycle_key_uq' },
  { table: 'hrms_perf_reviews', cols: ['org_id', 'employee_id'], name: 'hrms_perf_review_org_emp_uq' },
  { table: 'hrms_perf_review_forms', cols: ['review_id', 'which'], name: 'hrms_perf_form_review_which_uq' },
  { table: 'hrms_perf_feedback', cols: ['review_id', 'reviewer_id'], name: 'hrms_perf_fb_review_rev_uq' },
  { table: 'hrms_perf_threads', cols: ['org_id', 'manager_id', 'report_id'], name: 'hrms_perf_thread_pair_uq' },
  // Workforce planning (phase 15). The real settings index is on lower(btrim(key)); the services only ever write the
  // one lower-case key, so comparing raw values matches it here.
  { table: 'hrms_planning_lines', cols: ['org_id', 'department_id', 'location_id'], name: 'hrms_plan_line_org_dep_loc_uq' },
  { table: 'hrms_planning_cells', cols: ['line_id', 'month'], name: 'hrms_plan_cell_line_month_uq' },
  { table: 'hrms_planning_avg_ctc', cols: ['org_id', 'department_id'], name: 'hrms_plan_avgctc_org_dep_uq' },
  { table: 'hrms_planning_settings', cols: ['org_id', 'key'], name: 'hrms_plan_setting_org_key_uq' },
  { table: 'hrms_planning_scenarios', cols: ['org_id', 'key'], name: 'hrms_plan_scn_org_key_uq', where: (r) => r.key != null },
  // Contract labour (phase 16).
  { table: 'hrms_contract_worker_months', cols: ['worker_id', 'month'], name: 'hrms_cwm_worker_month_uq' },
  { table: 'hrms_contract_assignments', cols: ['org_id', 'employee_id'], name: 'hrms_ca_emp_uq' },
  { table: 'hrms_contract_invoices', cols: ['org_id', 'contractor_id', 'month'], name: 'hrms_ci_contractor_month_uq' },
  { table: 'hrms_contract_proofs', cols: ['org_id', 'contractor_id', 'month', 'kind'], name: 'hrms_cp_con_month_kind_uq' },
  { table: 'hrms_contract_decisions', cols: ['org_id', 'contractor_id', 'month'], name: 'hrms_cd_contractor_month_uq' },
  // Wage access (phase 17). One policy per org; requests have no unique of their own (the monthly limit is a count).
  { table: 'hrms_wage_policy', cols: ['org_id'], name: 'hrms_wp_org_uq' },
  // Verified onboarding (phase 18). One row per step per case: the six steps are created with the case.
  { table: 'hrms_verify_steps', cols: ['case_id', 'step'], name: 'hrms_vs_case_step_uq' },
  // Site kiosk (phase 19). One rules row per org, one PIN per employee, one exception per dedupe key, and a device
  // token that must identify exactly one tablet.
  { table: 'hrms_kiosk_rules', cols: ['org_id'], name: 'hrms_kr_org_uq' },
  { table: 'hrms_kiosk_pins', cols: ['org_id', 'employee_id'], name: 'hrms_kp_emp_uq' },
  { table: 'hrms_kiosk_exceptions', cols: ['org_id', 'key'], name: 'hrms_ke_org_key_uq' },
  { table: 'hrms_kiosk_devices', cols: ['token_hash'], name: 'hrms_kd_token_uq', where: (r) => r.token_hash != null },
  // Pay-run checks (phase 20). One review per finding per run: reviewing again replaces the reason.
  { table: 'hrms_paycheck_reviews', cols: ['run_id', 'finding_id'], name: 'hrms_pcr_run_finding_uq' },
  // Fieldpay (phase 22). One plan VERSION per day per scope — not one active version, which is what made the slab
  // plans' first migration destructive. One acknowledgement per person per version.
  { table: 'hrms_fieldpay_plans', cols: ['org_id', 'client_id', 'effective_from'], name: 'hrms_fieldpay_plans_one_per_day_idx', where: (r) => r.is_active !== false },
  { table: 'hrms_fieldpay_acks', cols: ['employee_id', 'plan_id'], name: 'hrms_fieldpay_acks_uq' },
  // The monitoring ledger (phase 23). One practice per key per org, so a practice keeps its identity across renames.
  // NOTE WHAT THIS REGISTRY CANNOT MODEL: the real table also carries a TRIGGER refusing blocked -> on. A unique
  // index registry has no notion of the row's previous value, so that rule is covered here through the service's own
  // refusal, and the trigger itself was proved against the live database.
  { table: 'hrms_monitoring_practices', cols: ['org_id', 'practice_key'], name: 'hrms_mp_org_key_uq' },
  // What-if scenarios (phase 24). The real index is on (org_id, lower(btrim(name))); this registry compares raw
  // values, so a test that relies on case-insensitivity would pass here and fail on the database.
  { table: 'hrms_sim_scenarios', cols: ['org_id', 'name'], name: 'hrms_sim_org_name_uq' },
  { table: 'hrms_radar_status', cols: ['org_id', 'item_key'], name: 'hrms_radar_org_item_uq' },
  { table: 'hrms_leave_type_map', cols: ['org_id', 'ffm_leave_type_id'], name: 'hrms_ltm_org_ffm_uq' },
  { table: 'hrms_learn_certificates', cols: ['org_id', 'seq'], name: 'hrms_learn_cert_org_seq_uq' },
  { table: 'hrms_learn_certificates', cols: ['org_id', 'number'], name: 'hrms_learn_cert_org_number_uq' },
  { table: 'hrms_learn_certificates', cols: ['assignment_id'], name: 'hrms_learn_cert_assignment_uq' },
  { table: 'hrms_eng_values', cols: ['org_id', 'key'], name: 'hrms_eng_values_org_key_uq' },
  { table: 'hrms_eng_exit_interviews', cols: ['org_id', 'exit_id'], name: 'hrms_eng_exit_org_exit_uq', where: (r) => r.exit_id != null },
];

/** The database defaults of the columns the services leave out of an insert. */
const DEFAULTS: Record<string, () => Row> = {
  hrms_employees: () => ({
    last_name: '', status: 'onboarding', probation_months: 0, notice_days: 0, aadhaar_verified: false, uan_status: 'none', pf_member: false,
    pf_on_actual_wage: false, pt_applicable: false, lwf_applicable: false, tax_regime: 'new', pay_mode: 'bank', address: {},
    declaration: { status: 'not_submitted' }, deleted_at: null, father_name: null, marital_status: null, blood_group: null, emergency_contact: null,
    reporting_to_id: null, confirmation_date: null, last_working_date: null, shift_id: null, cost_centre: null, contract_end_date: null,
    pan_enc: null, aadhaar_last4: null, uan: null, pf_join_date: null, esic_ip: null, bank_enc: null, structure_id: null, annual_ctc: null,
    structure_overrides: null,
  }),
  hrms_entities: () => ({ address: {}, registrations: [], pan: null, tan: null, cin: null, gstin: null, signatory: null }),
  hrms_locations: () => ({ address: null, metro: false, holiday_list_id: null }),
  hrms_departments: () => ({ head_id: null }),
  hrms_designations: () => ({ grade: null }),
  hrms_employee_documents: () => ({ status: 'pending', mandatory: false, file_name: null }),
  hrms_access_log: () => ({ employee_id: null, run_id: null }),
  hrms_structures: () => ({ description: null, components: [] }),
  hrms_attendance: () => ({ present_days: 0, paid_leave_days: 0, weekly_offs: 0, holidays: 0, lop_days: 0, overtime_hours: 0, locked: false }),
  hrms_adjustments: () => ({ taxable: false, note: null, source: null, created_by: null }),
  hrms_loans: () => ({ recovered: 0, note: null }),
  hrms_pay_runs: () => ({
    type: 'regular', status: 'draft', law_version: null, computed_at: null, frozen_at: null, frozen_by_user_id: null, frozen_by: null, paid_at: null,
    loan_recoveries: {}, attendance_locked_for: [], input_fingerprint: null, created_by: null,
  }),
  hrms_fnf_cases: () => ({ resignation_date: null, notice_days_served: 0, leave_encash_days: 0, other_recoveries: 0, other_payments: 0, status: 'draft' }),
  hrms_shifts: () => ({ break_minutes: 0, grace_minutes: 0, full_day_hours: 8, half_day_hours: 4, is_night: false, color: '#3E9EFF' }),
  hrms_roster: () => ({ days: [] }),
  hrms_leave_types: () => ({
    paid: true, audience: 'all', accrual: {}, carry_forward: {}, encashment: {}, max_consecutive_days: null, document_after_days: null,
    probation_eligible: true, include_weekly_offs: false, description: null,
  }),
  hrms_holiday_lists: () => ({ holidays: [] }),
  hrms_leave_balances: () => ({ opening: 0, accrued: 0, taken: 0, encashed: 0, lapsed: 0 }),
  hrms_assets: () => ({ warranty_end: null, status: 'in_stock', holder_id: null }),
  hrms_asset_events: () => ({ from_id: null, to_id: null, condition: null, ack: null, note: null }),
  hrms_benefit_plans: () => ({ summary: '', provider: '', auto: false, tiers: [], employer_share_pct: {}, dependants: null, flex_monthly: null, baskets: null, tax_note: '' }),
  hrms_benefit_enrolments: () => ({ health_tier: null, dependants: [], meal_tier: null, nps_tier: null, flex: {} }),
  hrms_benefit_claims: () => ({ approved: null, closed_on: null, rejection_reason: null, trail: [] }),
  hrms_benefit_config: () => ({ extensions: [], reminders: {}, sent: {} }),
  hrms_comp_bands: () => ({ published: false }),
  hrms_comp_perf: () => ({ band: null, evidence: null, reply: null }),
  hrms_merit_cycle: () => ({ name: 'Merit cycle', budget_pct: 0, status: 'draft', decision: null, guidelines: {}, proposals: {}, applied: {} }),
  hrms_ts_projects: () => ({ client: '', kind: 'client', billable: true, budget_hours: 0, prior_hours: 0, rate: 0, archived: false }),
  hrms_ts_sheets: () => ({ lines: [], status: 'draft', submitted_on: null, decided_on: null, decided_by: null, comment: null, trail: [] }),
  hrms_ts_config: () => ({ max_per_day: 12, weekly_cap: 60, standard_week: 40, tracked_ids: [] }),
  hrms_learn_courses: () => ({
    category: 'compliance', mode: 'self_paced', duration_min: 30, summary: '', mandatory: false,
    audience: { departmentIds: [], designationIds: [], locationIds: [] }, refresher_months: 0, due_days: 30, owner: '', lessons: [], quiz: [],
  }),
  hrms_learn_assignments: () => ({ source: 'manual', steps_done: 0, attempts: 0, completed_on: null, score: null, certificate_no: null }),
  hrms_learn_certificates: () => ({ expires_on: null }),
  hrms_learn_reminders: () => ({ reminded_by: '' }),
  hrms_learn_log: () => ({ at: new Date().toISOString(), by_name: '', detail: null }),
  // Recruitment (phase 13). `at` comes from a strictly-increasing clock so that ordering by `at DESC` is reverse
  // insertion order even when several log lines land in the same millisecond; the real column defaults to now(),
  // which is microsecond-distinct.
  hrms_recruitment_log: () => ({ at: logTick(), by_name: '', detail: null }),
  hrms_recruitment_openings: () => ({
    department_id: null, location_id: null, designation_id: null, hiring_manager_id: null, headcount: 1, filled: 0,
    band_min: 0, band_max: 0, status: 'draft', opened_on: null, closed_on: null, hold_reason: '',
  }),
  hrms_recruitment_candidates: () => ({
    mobile: '', experience_years: 0, expected_ctc: 0, notice_days: 0, stage: 'applied', notes: '',
    reject_reason: null, converted_employee_id: null,
  }),
  hrms_recruitment_approvals: () => ({ by_name: '', note: '' }),
  hrms_recruitment_stage_moves: () => ({ from_stage: null, by_name: '', reason: null, note: '' }),
  hrms_recruitment_scorecards: () => ({ interviewer_id: null, ratings: [], summary: '' }),
  hrms_recruitment_offers: () => ({ structure_id: null, status: 'draft', extended_on: null, decided_on: null }),
  hrms_perf_log: () => ({ at: logTick(), by_name: '', detail: null }),
  hrms_perf_cycle: () => ({ name: '' }),
  hrms_perf_cycle_stages: () => ({ label: '', blurb: '', sort: 0 }),
  hrms_perf_reminders: () => ({ department_id: null, by_name: '' }),
  hrms_perf_goals: () => ({ weight: 1, note: '' }),
  hrms_perf_key_results: () => ({ unit: 'count', start_value: 0, target_value: 0, current_value: 0, weight: 1, sort: 0 }),
  hrms_perf_progress: () => ({ comment: '', by_name: '' }),
  hrms_perf_reviews: () => ({ manager_id: null }),
  hrms_perf_review_forms: () => ({ ratings: {}, strengths: '', development: '', overall: null, submitted_on: null }),
  hrms_perf_feedback: () => ({ status: 'requested', ratings: null, comment: null, submitted_on: null }),
  hrms_perf_threads: () => ({ cadence: 'fortnightly', next_on: null }),
  hrms_perf_notes: () => ({ is_private: false }),
  hrms_perf_actions: () => ({ due_date: null, status: 'open' }),
  // Workforce planning (phase 15).
  hrms_planning_log: () => ({ at: logTick(), by_name: '', detail: null }),
  hrms_planning_cells: () => ({ value: 0 }),
  hrms_planning_settings: () => ({ value: '' }),
  hrms_planning_scenarios: () => ({ key: null, built_in: false, hires_per_month: 0, attrition_pct: 0, note: '', sort: 0 }),
  // Contract labour (phase 16).
  hrms_contract_log: () => ({ at: logTick(), by_name: '', detail: null }),
  hrms_contract_contractors: () => ({
    licence_no: '', licence_from: null, licence_to: null, site: '', location_id: null, state: '',
    pf_code: '', esi_code: '', monthly_invoice: 0, contact: '',
  }),
  hrms_contract_workers: () => ({ skill: 'unskilled' }),
  hrms_contract_worker_months: () => ({ days: 0, wage_paid: 0 }),
  hrms_contract_assignments: () => ({ skill: 'unskilled' }),
  hrms_contract_invoices: () => ({ amount: 0, headcount: 0, reference: '' }),
  hrms_contract_proofs: () => ({ status: 'missing', file_name: null, uploaded_on: null, verified_by: null, verified_on: null, reject_reason: null }),
  hrms_contract_decisions: () => ({ reason: '', contractor_reply: null, by_name: '' }),
  // Wage access (phase 17).
  hrms_wage_log: () => ({ at: logTick(), by_name: '', detail: null }),
  hrms_wage_policy: () => ({
    max_share_pct: 50, monthly_request_limit: 2, fee: 0, min_tenure_months: 3,
    eligible_types: ['permanent', 'fixed_term'], min_amount: 500,
  }),
  hrms_wage_requests: () => ({
    fee: 0, status: 'pending', note: null, decided_by: null, decided_on: null, reason: null, loan_id: null, recover_in: null,
  }),
  // Verified onboarding (phase 18). Note what is NOT here: no column for a full Aadhaar number, and the three sealed
  // columns default to null rather than to an empty payload, so "nothing on file" and "sealed blank" cannot be confused.
  hrms_verify_cases: () => ({
    employee_id: null, role: '', aadhaar_last4: null, pan_enc: null, bank_enc: null, uan_enc: null,
    degree: '', institution: '', grad_year: '', employer_name: '', employer_from: null, employer_to: null, employer_email: '',
    bank_name: null, uan_status: null, cleared_by: null, cleared_on: null, wrote_to_employee: false,
  }),
  hrms_verify_steps: () => ({
    status: 'not_started', evidence: null, provider: 'simulation', provider_ref: null, ran_at: null, ran_by: null, runs: 0,
    consent_at: null, compare_label: null, compare_ours: null, compare_theirs: null,
    accepted_by: null, accepted_on: null, accepted_reason: null, correction_note: null, correction_by: null, correction_on: null,
  }),
  hrms_verify_consents: () => ({ accepted_at: logTick(), method: 'typed' }),
  hrms_verify_log: () => ({ at: logTick(), by_name: '', detail: null, case_id: null }),
  // Site kiosk (phase 19). Note what is NOT here: no column for a PIN or a device token in clear — only the hashed
  // `pin_hash` / `token_hash`, and no biometric column of any kind.
  hrms_kiosk_rules: () => ({
    duplicate_window_min: 2, max_pin_tries: 3, lockout_min: 15, early_window_min: 60, late_window_min: 120, retention_days: 30,
  }),
  hrms_kiosk_devices: () => ({
    status: 'active', location_id: null, token_hash: null, token_hint: null, token_issued_at: null,
    token_issued_by: null, last_seen_at: null, revoked_at: null, revoked_by: null,
  }),
  hrms_kiosk_pins: () => ({ set_by: '', set_at: nowIso(), must_change: false, tries: 0, locked_until: null, last_used_at: null }),
  hrms_kiosk_punches: () => ({
    device_id: null, at: nowIso(), flags: [], source: 'kiosk', shift_date: null, late_by: null, note: null, by_name: null,
  }),
  hrms_kiosk_exceptions: () => ({ status: 'open', punch_id: null, resolved_by: null, resolved_on: null, resolution: null }),
  hrms_kiosk_log: () => ({ at: logTick(), by_name: '', detail: null }),
  // The HRMS ↔ field-force bridge (phase 21). `attendance` is the LIVE field-force table, read-only here: the
  // derivation never writes to it, which is the whole design.
  hrms_bridge_log: () => ({ at: logTick(), by_name: '', detail: null }),
  hrms_paycheck_reviews: () => ({ state: 'reviewed', by_name: '', at: nowIso(), note: '' }),
  hrms_fieldpay_plans: () => ({
    client_id: null, bands: [], min_collection_pct: 0, clawback_window_days: 90, note: '',
    is_active: true, created_by: null, updated_by: null,
  }),
  hrms_fieldpay_acks: () => ({ client_id: null, method: 'typed', acknowledged_by: '', acknowledged_at: nowIso() }),
  // The monitoring ledger (phase 23). No score, no rating, no ordering of people — there is nothing here that could
  // rank somebody, which is the promise the generated notice makes.
  hrms_monitoring_practices: () => ({
    client_id: null, coverage: { kind: 'all_staff', label: 'Everyone' }, purpose: '', visible_to: [], status: 'off',
    legal_basis: 'employment', consent_purpose: null, retention_days: 0, retention_reason: null, retention_rule_id: null,
    reviewer: null, reviewed_on: null, blocked_reason: null,
    turned_on_by: null, turned_on_at: null, turned_off_by: null, turned_off_at: null,
  }),
  hrms_monitoring_log: () => ({
    at: logTick(), by_name: '', practice_id: null, practice_name: '', from_status: null, to_status: null,
    purpose: null, retention_days: null, reviewer: null, detail: null,
  }),
  // Only the QUESTION is stored — there is deliberately no column for any computed figure. See
  // migration_hrms_simulate.sql: the numbers are derived on read, every time.
  hrms_sim_scenarios: () => ({ client_id: null, note: null, created_by: null }),
  // Only the DECISION is stored; the items and their impact figures are derived on read.
  hrms_radar_status: () => ({ client_id: null, status: 'new', note: null, decided_by: null, decided_at: null }),
  // Leave bridge (phase 25). A NULL hrms_leave_type_id with a reason is the decision "counts as nothing".
  hrms_leave_type_map: () => ({ client_id: null, hrms_leave_type_id: null, excluded_reason: null, mapped_by: null, mapped_at: new Date().toISOString() }),
  hrms_leave_bridge_log: () => ({ client_id: null, at: logTick(), by_name: '', employee_id: null, year: null, detail: null }),
  attendance: () => ({
    zone_id: null, activity_id: null, checkin_at: null, checkout_at: null, working_minutes: null,
    break_minutes: 0, total_hours: null, is_regularised: false, leave_request_id: null, notes: null,
  }),
};

const nowIso = () => new Date().toISOString();

// A strictly-increasing clock for the recruitment activity log (see hrms_recruitment_log above).
let logClock = Date.now();
const logTick = () => new Date(logClock++).toISOString();

/** jsonb stores an object's keys sorted by length, then bytewise; arrays keep their order. */
export function jsonb(v: any): any {
  if (Array.isArray(v)) return v.map(jsonb);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v).sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0)).map((k) => [k, jsonb(v[k])]));
  }
  return v;
}
const normalise = (row: Row): Row => { for (const k of Object.keys(row)) if (row[k] && typeof row[k] === 'object') row[k] = jsonb(row[k]); return row; };

export function createHrmsFakeDb() {
  const tables: Record<string, Row[]> = {};
  const log: Query[] = [];
  const rpcLog: Array<{ name: string; args: any }> = [];
  const counters = new Map<string, number>();
  const missing = new Set<string>();
  const fails: Array<{ table: string; op: string; error: any; times: number; fire?: () => void }> = [];
  const rpcFails: Array<{ name: string; error: any; times: number }> = [];
  let auditSeq = 0;
  // A strictly-increasing clock for asset rows and events, so bootstrap's (created_at, id) order is insertion order even
  // when many operations land in the same millisecond (the real DB uses clock_timestamp(), which is microsecond-distinct).
  let assetClock = Date.now();
  const assetTick = () => new Date(assetClock++).toISOString();
  /** Runs before an rpc body, to simulate another request getting in between a service's read and its call. */
  const hooks: { beforeRpc?: (name: string, args: any) => void } = {};

  const matches = (r: Row, filters: Filter[]) => filters.every((f) => {
    const v = r[f.col] === undefined ? null : r[f.col];
    switch (f.t) {
      case 'eq': return v === f.val;
      case 'neq': return v !== f.val;
      case 'is': return v === f.val;
      case 'in': return (f.val as any[]).includes(v);
      case 'gt': return v !== null && v > f.val;
      case 'gte': return v !== null && v >= f.val;
      case 'lt': return v !== null && v < f.val;
      case 'lte': return v !== null && v <= f.val;
      default: return v !== null; // not(col, 'is', null)
    }
  });
  const project = (r: Row, cols: string) => (cols === '*' ? { ...r } : Object.fromEntries(cols.split(',').map((c) => [c.trim(), r[c.trim()] ?? null])));

  const violates = (table: string, row: Row, existing: Row[]): any => {
    if (existing.some((r) => r.id === row.id)) return { code: '23505', message: `duplicate key value violates unique constraint "${table}_pkey"` };
    for (const u of UNIQUES.filter((x) => x.table === table)) {
      if (u.where && !u.where(row)) continue;
      if (existing.some((r) => (!u.where || u.where(r)) && u.cols.every((c) => r[c] === row[c]))) {
        return { code: '23505', message: `duplicate key value violates unique constraint "${u.name}"` };
      }
    }
    return null;
  };

  const cascade = (table: string, gone: Row[]) => {
    if (!gone.length) return;
    const ids = new Set(gone.map((g) => g.id));
    if (table === 'hrms_employees') {
      for (const t of ['hrms_employee_documents', 'hrms_employee_history', 'hrms_attendance', 'hrms_adjustments', 'hrms_roster', 'hrms_leave_balances', 'hrms_benefit_enrolments', 'hrms_benefit_claims', 'hrms_comp_perf', 'hrms_ts_sheets', 'hrms_learn_assignments', 'hrms_learn_certificates', 'hrms_learn_reminders', 'hrms_kiosk_pins', 'hrms_kiosk_punches', 'hrms_kiosk_exceptions', 'hrms_fieldpay_acks']) tables[t] = (tables[t] ?? []).filter((r) => !ids.has(r.employee_id));
      for (const r of tables.hrms_employees ?? []) if (ids.has(r.reporting_to_id)) r.reporting_to_id = null;
      for (const r of tables.hrms_departments ?? []) if (ids.has(r.head_id)) r.head_id = null;
      for (const r of tables.hrms_assets ?? []) if (ids.has(r.holder_id)) r.holder_id = null;                 // holder_id ON DELETE SET NULL
      for (const r of tables.hrms_asset_events ?? []) { if (ids.has(r.from_id)) r.from_id = null; if (ids.has(r.to_id)) r.to_id = null; } // from_id/to_id ON DELETE SET NULL
    }
    if (table === 'hrms_pay_runs') for (const t of ['hrms_payslips', 'hrms_pay_run_audit']) tables[t] = (tables[t] ?? []).filter((r) => !ids.has(r.run_id));
    if (table === 'hrms_assets') tables.hrms_asset_events = (tables.hrms_asset_events ?? []).filter((r) => !ids.has(r.asset_id)); // asset_id ON DELETE CASCADE
    if (table === 'hrms_kiosk_devices') {
      for (const r of tables.hrms_kiosk_punches ?? []) if (ids.has(r.device_id)) r.device_id = null;  // device_id ON DELETE SET NULL
    }
    if (table === 'hrms_kiosk_punches') {
      for (const r of tables.hrms_kiosk_exceptions ?? []) if (ids.has(r.punch_id)) r.punch_id = null; // punch_id ON DELETE SET NULL
    }
    if (table === 'hrms_verify_cases') {
      for (const t of ['hrms_verify_steps', 'hrms_verify_consents']) tables[t] = (tables[t] ?? []).filter((r) => !ids.has(r.case_id)); // case_id ON DELETE CASCADE
      for (const r of tables.hrms_verify_log ?? []) if (ids.has(r.case_id)) r.case_id = null;                  // the log line SURVIVES the case
    }
    if (table === 'hrms_monitoring_practices') {
      // practice_id ON DELETE SET NULL: removing a practice from the register must not erase the record that it was
      // once switched on, so the log line stays, with the key and the name it had.
      for (const r of tables.hrms_monitoring_log ?? []) if (ids.has(r.practice_id)) r.practice_id = null;
    }
  };

  const exec = (q: Query): { data: any; error: any; count?: number | null } => {
    if (missing.has(q.table)) return { data: null, error: { code: 'PGRST205', message: `Could not find the table 'public.${q.table}' in the schema cache` } };
    const fi = fails.findIndex((f) => f.table === q.table && f.op === q.op && f.times > 0);
    if (fi >= 0) { fails[fi]!.times -= 1; fails[fi]!.fire?.(); return { data: null, error: fails[fi]!.error }; }
    const rows = (tables[q.table] ??= []);
    let result: Row[] = [];
    let count: number | null = null;

    if (q.op === 'select') {
      let out = rows.filter((r) => matches(r, q.filters));
      count = out.length;
      for (const o of [...q.orders].reverse()) out = out.slice().sort((a, b) => (a[o.col] < b[o.col] ? (o.asc ? -1 : 1) : a[o.col] > b[o.col] ? (o.asc ? 1 : -1) : 0));
      if (q.range) out = out.slice(q.range[0], q.range[1] + 1);
      if (q.limit !== undefined) out = out.slice(0, q.limit);
      if (q.head) return { data: null, error: null, count };
      result = out.map((r) => project(r, q.cols));
    } else if (q.op === 'insert' || q.op === 'upsert') {
      const fresh: Row[] = [];
      for (const input of q.rows ?? []) {
        const now = new Date().toISOString();
        const row: Row = normalise({ id: crypto.randomUUID(), ...(DEFAULTS[q.table]?.() ?? {}), created_at: now, updated_at: now, ...input });
        if (q.table === 'hrms_pay_run_audit') row.seq = ++auditSeq;
        if (q.op === 'upsert') {
          const cols = (q.onConflict ?? 'id').split(',');
          const hit = rows.find((r) => cols.every((c) => r[c] === row[c]));
          if (hit) { Object.assign(hit, normalise({ ...input })); result.push(project(hit, q.cols)); continue; }
        }
        const bad = violates(q.table, row, rows.concat(fresh));
        if (bad) return { data: null, error: bad };
        fresh.push(row);
      }
      rows.push(...fresh);
      result = result.concat(fresh.map((r) => project(r, q.cols)));
    } else if (q.op === 'update') {
      const hit = rows.filter((r) => matches(r, q.filters));
      for (const r of hit) Object.assign(r, normalise({ ...q.patch }));
      result = hit.map((r) => project(r, q.cols));
    } else {
      const gone = rows.filter((r) => matches(r, q.filters));
      tables[q.table] = rows.filter((r) => !gone.includes(r));
      cascade(q.table, gone);
      result = gone.map((r) => project(r, q.cols));
    }

    if (!q.returning) return { data: null, error: null, count };
    if (q.single || q.maybe) {
      if (result.length === 1 || (q.maybe && result.length <= 1)) return { data: result[0] ?? null, error: null, count };
      return { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } };
    }
    return { data: result, error: null, count };
  };

  const from = (table: string) => {
    const q: Query = { table, op: 'select', filters: [], orders: [], returning: false, cols: '*' };
    log.push(q);
    const f = (t: Filter['t']) => (col: string, val?: any) => { q.filters.push({ t, col, val }); return b; };
    const b: any = {
      select(cols = '*', opts: any = {}) { q.cols = cols; q.returning = true; q.count = opts.count; q.head = opts.head; return b; },
      insert(rows: Row | Row[]) { q.op = 'insert'; q.rows = Array.isArray(rows) ? rows : [rows]; return b; },
      upsert(row: Row, opts: any = {}) { q.op = 'upsert'; q.rows = [row]; q.onConflict = opts.onConflict; q.returning = true; return b; },
      update(patch: Row) { q.op = 'update'; q.patch = patch; return b; },
      delete() { q.op = 'delete'; return b; },
      eq: f('eq'), neq: f('neq'), is: f('is'), in: f('in'), gt: f('gt'), gte: f('gte'), lt: f('lt'), lte: f('lte'),
      not(col: string) { q.filters.push({ t: 'not', col, val: null }); return b; },
      order(col: string, o: any = {}) { q.orders.push({ col, asc: o.ascending !== false }); return b; },
      range(a: number, z: number) { q.range = [a, z]; return b; },
      limit(n: number) { q.limit = n; return b; },
      single() { q.single = true; q.returning = true; return b; },
      maybeSingle() { q.maybe = true; q.returning = true; return b; },
      then(res: any, rej: any) { return Promise.resolve(exec(q)).then(res, rej); },
    };
    return b;
  };

  // ── the plpgsql functions ─────────────────────────────────────────────────
  const T = (name: string) => (tables[name] ??= []);
  const token = (message: string) => ({ error: { code: 'P0001', message }, data: null });
  const audit = (org: string, run: string, by: string | null, name: string, action: string) =>
    T('hrms_pay_run_audit').push(normalise({ id: crypto.randomUUID(), org_id: org, client_id: null, run_id: run, at: new Date().toISOString(), by_user_id: by, by_name: name || 'Unknown', action, seq: ++auditSeq, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }));
  const runOf = (org: string, id: string) => T('hrms_pay_runs').find((r) => r.id === id && r.org_id === org && r.client_id === null);

  const functions: Record<string, (a: any) => { data: any; error: any }> = {
    hrms_next_code: (a) => {
      const key = `${a.p_org}:${a.p_name}`;
      const n = a.p_count ?? 1;
      const cur = counters.get(key) ?? 1;
      counters.set(key, cur + n);
      return { data: cur + n - 1, error: null };
    },
    hrms_store_computed_run: (a) => {
      const run = runOf(a.p_org, a.p_run);
      if (!run) return token('RUN_NOT_FOUND');
      if (!['draft', 'computed'].includes(run.status)) return token('RUN_FROZEN');
      const slips: Row[] = a.p_payslips;
      const people = new Set(T('hrms_employees').filter((e) => e.org_id === a.p_org).map((e) => e.id));
      if (slips.some((s) => !people.has(s.employee_id))) return token('PAYSLIP_EMPLOYEE');
      const now = new Date().toISOString();
      tables.hrms_payslips = T('hrms_payslips').filter((s) => s.run_id !== run.id);
      for (const s of slips) {
        tables.hrms_payslips.push(normalise({ id: crypto.randomUUID(), org_id: a.p_org, client_id: null, run_id: run.id, month: run.month, ...JSON.parse(JSON.stringify(s)), created_at: now, updated_at: now }));
      }
      Object.assign(run, { status: 'computed', computed_at: now, law_version: a.p_law_version, input_fingerprint: a.p_fingerprint, updated_at: now });
      audit(a.p_org, run.id, a.p_by_user, a.p_by_name, `Computed ${slips.length} payslips`);
      return { data: slips.length, error: null };
    },
    hrms_freeze_run: (a) => {
      const run = runOf(a.p_org, a.p_run);
      if (!run) return token('RUN_NOT_FOUND');
      if (run.status !== 'computed') return token('RUN_NOT_COMPUTED');
      if (!a.p_fingerprint || !run.input_fingerprint || a.p_fingerprint !== run.input_fingerprint) return token('RUN_STALE');
      const now = new Date().toISOString();
      const slips = T('hrms_payslips').filter((s) => s.run_id === run.id).sort((x, y) => x.position - y.position);
      const recov: Record<string, number> = {};
      for (const s of slips) {
        for (const l of T('hrms_loans').filter((x) => x.org_id === a.p_org && x.client_id === null && x.employee_id === s.employee_id && x.start_month <= run.month && x.recovered < x.principal)) {
          const emi = Math.min(l.emi, l.principal - l.recovered);
          if (emi <= 0) continue;
          l.recovered = Math.round((l.recovered + emi) * 100) / 100; l.updated_at = now;
          recov[l.id] = (recov[l.id] ?? 0) + emi;
        }
      }
      const ids = new Set(slips.map((s) => s.employee_id));
      const locked: string[] = [];
      for (const at of T('hrms_attendance')) {
        if (at.org_id === a.p_org && at.client_id === null && at.month === run.month && !at.locked && ids.has(at.employee_id)) { at.locked = true; at.updated_at = now; locked.push(at.employee_id); }
      }
      Object.assign(run, { status: 'frozen', frozen_at: now, frozen_by_user_id: a.p_by_user, frozen_by: a.p_by_name || 'Unknown', loan_recoveries: jsonb(recov), attendance_locked_for: locked.sort(), updated_at: now });
      audit(a.p_org, run.id, a.p_by_user, a.p_by_name, 'Frozen. Payslips are locked.');
      return { data: { loan_recoveries: recov, attendance_locked_for: locked }, error: null };
    },
    hrms_unfreeze_run: (a) => {
      const why = String(a.p_reason ?? '').trim();
      if (why.length < 5) return token('UNFREEZE_REASON');
      const run = runOf(a.p_org, a.p_run);
      if (!run) return token('RUN_NOT_FOUND');
      if (run.status !== 'frozen') return token('RUN_NOT_FROZEN');
      const now = new Date().toISOString();
      for (const [loanId, amt] of Object.entries(run.loan_recoveries as Record<string, number>)) {
        const l = T('hrms_loans').find((x) => x.id === loanId && x.org_id === a.p_org);
        if (l) { l.recovered = Math.max(0, Math.round((l.recovered - amt) * 100) / 100); l.updated_at = now; }
      }
      for (const at of T('hrms_attendance')) if (at.org_id === a.p_org && at.month === run.month && (run.attendance_locked_for as string[]).includes(at.employee_id)) { at.locked = false; at.updated_at = now; }
      Object.assign(run, { status: 'computed', frozen_at: null, frozen_by_user_id: null, frozen_by: null, loan_recoveries: {}, attendance_locked_for: [], updated_at: now });
      audit(a.p_org, run.id, a.p_by_user, a.p_by_name, `Unfrozen: ${why}`);
      return { data: { status: 'computed' }, error: null };
    },
    hrms_mark_run_paid: (a) => {
      const run = runOf(a.p_org, a.p_run);
      if (!run) return token('RUN_NOT_FOUND');
      if (run.status !== 'frozen') return token('RUN_NOT_FROZEN');
      const now = new Date().toISOString();
      Object.assign(run, { status: 'paid', paid_at: now, updated_at: now });
      audit(a.p_org, run.id, a.p_by_user, a.p_by_name, 'Marked paid');
      return { data: { status: 'paid' }, error: null };
    },
    // ── asset register (migration_hrms_assets.sql) ───────────────────────────
    // The asset + its 'purchased' event, atomically. Enforces the two unique indexes (tag per org; serial per org,
    // case-insensitive) and the primary key, exactly as the SQL does; returns the new 'purchased' event's id.
    hrms_asset_create: (a) => {
      const assets = T('hrms_assets');
      const uniq = (name: string) => ({ data: null, error: { code: '23505', message: `duplicate key value violates unique constraint "${name}"` } });
      if (assets.some((x) => x.id === a.p_asset)) return uniq('hrms_assets_pkey');
      if (assets.some((x) => x.org_id === a.p_org && x.client_id === null && x.tag === a.p_tag)) return uniq('hrms_assets_org_tag_uq');
      const ser = String(a.p_serial).toLowerCase();
      if (assets.some((x) => x.org_id === a.p_org && x.client_id === null && String(x.serial).toLowerCase() === ser)) return uniq('hrms_assets_org_serial_uq');
      const ts = assetTick();
      assets.push(normalise({
        id: a.p_asset, org_id: a.p_org, client_id: null, tag: a.p_tag, type: a.p_type, make: a.p_make, model: a.p_model, serial: a.p_serial,
        purchase_date: a.p_purchase_date, cost: a.p_cost, warranty_end: a.p_warranty_end ?? null, condition: a.p_condition, status: 'in_stock', holder_id: null, created_at: ts, updated_at: ts,
      }));
      const evId = crypto.randomUUID();
      T('hrms_asset_events').push(normalise({
        id: evId, org_id: a.p_org, client_id: null, asset_id: a.p_asset, on_date: a.p_on, kind: 'purchased', from_id: null, to_id: null,
        condition: a.p_condition, status: 'in_stock', ack: null, note: 'Added to the register.', by_name: a.p_by || 'Unknown', created_at: ts, updated_at: ts,
      }));
      return { data: evId, error: null };
    },
    // One state transition, atomically: check against the CURRENT status, append the event, move status/holder/condition.
    // The transition rules mirror store.ts; a wrong status is ASSET_STATE, a transfer to the current holder is ASSET_SAME_HOLDER.
    hrms_asset_apply_event: (a) => {
      const asset = T('hrms_assets').find((x) => x.id === a.p_asset && x.org_id === a.p_org && x.client_id === null);
      if (!asset) return token('ASSET_NOT_FOUND');
      const from = asset.holder_id ?? null;
      let newStatus = asset.status; let newHolder: string | null = asset.holder_id ?? null; let newCond = asset.condition;
      let evFrom: string | null = null; let evTo: string | null = null; let evCond: string | null = null; let evAck: boolean | null = null;
      const bad = () => token('ASSET_STATE');
      switch (a.p_kind) {
        case 'issued':
          if (asset.status !== 'in_stock') return bad();
          newStatus = 'issued'; newHolder = a.p_to_id; newCond = a.p_condition ?? asset.condition; evTo = a.p_to_id; evCond = a.p_condition ?? null; evAck = true; break;
        case 'returned':
          if (asset.status !== 'issued') return bad();
          if (!['in_stock', 'in_repair', 'retired'].includes(a.p_next_status)) return bad();
          newStatus = a.p_next_status; newHolder = null; newCond = a.p_condition ?? asset.condition; evFrom = from; evCond = a.p_condition ?? null; break;
        case 'transferred':
          if (asset.status !== 'issued') return bad();
          if (from === (a.p_to_id ?? null)) return token('ASSET_SAME_HOLDER');
          newStatus = 'issued'; newHolder = a.p_to_id; newCond = a.p_condition ?? asset.condition; evFrom = from; evTo = a.p_to_id; evCond = a.p_condition ?? null; evAck = true; break;
        case 'repair_out':
          if (!['in_stock', 'issued'].includes(asset.status)) return bad();
          newStatus = 'in_repair'; newHolder = null; evFrom = from; break;
        case 'repair_back':
          if (asset.status !== 'in_repair') return bad();
          newStatus = 'in_stock'; newHolder = null; newCond = a.p_condition ?? asset.condition; evCond = a.p_condition ?? null; break;
        case 'lost':
          if (!['in_stock', 'issued'].includes(asset.status)) return bad();
          newStatus = 'lost'; newHolder = null; evFrom = from; break;
        case 'retired':
          if (!['in_stock', 'in_repair'].includes(asset.status)) return bad();
          newStatus = 'retired'; newHolder = null; break;
        default: return token('ASSET_BAD_KIND');
      }
      const ts = assetTick();
      const evId = crypto.randomUUID();
      T('hrms_asset_events').push(normalise({
        id: evId, org_id: a.p_org, client_id: null, asset_id: a.p_asset, on_date: a.p_on, kind: a.p_kind, from_id: evFrom, to_id: evTo,
        condition: evCond, status: newStatus, ack: evAck, note: a.p_note ?? null, by_name: a.p_by || 'Unknown', created_at: ts, updated_at: ts,
      }));
      Object.assign(asset, { status: newStatus, holder_id: newHolder, condition: newCond, updated_at: ts });
      return { data: evId, error: null };
    },
    // ── benefits (migration_hrms_benefits.sql) ───────────────────────────────
    // Register a claim: assign the ref from the current count (4100 + count*37 + 41), insert in 'submitted' with the
    // initial trail entry. The unique(org, ref) / pkey indexes are the race-safe backstops.
    hrms_benefit_register_claim: (a) => {
      const claims = T('hrms_benefit_claims');
      const uniq = (name: string) => ({ data: null, error: { code: '23505', message: `duplicate key value violates unique constraint "${name}"` } });
      if (claims.some((x) => x.id === a.p_claim)) return uniq('hrms_benefit_claims_pkey');
      const cnt = claims.filter((x) => x.org_id === a.p_org && x.client_id === null).length;
      const ref = `TPA-26-${String(4100 + cnt * 37 + 41).padStart(5, '0')}`;
      if (claims.some((x) => x.org_id === a.p_org && x.client_id === null && x.ref === ref)) return uniq('hrms_benefit_claims_org_ref_uq');
      const ts = assetTick();
      const by = (String(a.p_by ?? '').trim()) || 'Unknown';
      claims.push(normalise({
        id: a.p_claim, org_id: a.p_org, client_id: null, ref, employee_id: a.p_employee, patient: a.p_patient, relation: a.p_relation,
        kind: a.p_kind, hospital: a.p_hospital, claimed: a.p_claimed, approved: null, filed_on: a.p_on, closed_on: null, status: 'submitted',
        rejection_reason: null, trail: [{ on: a.p_on, status: 'submitted', note: 'Claim registered.', by }], created_at: ts, updated_at: ts,
      }));
      return { data: a.p_claim, error: null };
    },
    // Move a claim through CLAIM_NEXT, atomically: re-check the transition under the (serialised) lock, apply the
    // dashboard's moveClaim mutations and append the trail entry { on, status, note?, by } (note omitted when blank).
    hrms_benefit_move_claim: (a) => {
      const claim = T('hrms_benefit_claims').find((x) => x.id === a.p_claim && x.org_id === a.p_org && x.client_id === null);
      if (!claim) return token('CLAIM_NOT_FOUND');
      const NEXT: Record<string, string[]> = {
        submitted: ['in_review', 'rejected'], in_review: ['query', 'approved', 'rejected'], query: ['in_review', 'rejected'],
        approved: ['settled'], settled: [], rejected: ['in_review'],
      };
      if (!(NEXT[claim.status] ?? []).includes(a.p_to)) return token('CLAIM_STATE');
      let closed = claim.closed_on ?? null; let reject = claim.rejection_reason ?? null; let approved = claim.approved ?? null;
      if (a.p_to === 'approved') approved = Math.round(a.p_approved);
      if (['settled', 'rejected'].includes(a.p_to)) closed = a.p_on;
      if (a.p_to === 'rejected') { reject = String(a.p_reason ?? '').trim(); approved = null; }
      if (a.p_to === 'in_review' && closed != null) { closed = null; reject = null; }
      const by = (String(a.p_by ?? '').trim()) || 'Unknown';
      const entry: Row = { on: a.p_on, status: a.p_to, by };
      const note = String(a.p_note ?? '').trim();
      if (note) entry.note = note;
      const ts = assetTick();
      Object.assign(claim, { status: a.p_to, approved, closed_on: closed, rejection_reason: reject, trail: jsonb([...(claim.trail ?? []), entry]), updated_at: ts });
      return { data: a.p_claim, error: null };
    },
    // Send to payroll: refuse while the month's run is frozen/paid, delete the old tagged rows, insert the new ones,
    // record the send in the config sent map -- all in one transaction (the amounts are computed by the service engine).
    hrms_benefit_send_to_payroll: (a) => {
      if (T('hrms_pay_runs').some((r) => r.org_id === a.p_org && r.client_id === null && r.month === a.p_month && ['frozen', 'paid'].includes(r.status))) return token('RUN_LOCKED');
      const adj = T('hrms_adjustments');
      const old = adj.filter((r) => r.org_id === a.p_org && r.client_id === null && r.month === a.p_month && r.note != null && String(r.note).startsWith(a.p_tag));
      tables.hrms_adjustments = adj.filter((r) => !old.includes(r));
      const by = (String(a.p_by ?? '').trim()) || 'Unknown';
      for (const row of (a.p_rows ?? [])) {
        const ts = assetTick();
        T('hrms_adjustments').push(normalise({
          id: crypto.randomUUID(), org_id: a.p_org, client_id: null, employee_id: row.employee_id, month: a.p_month, kind: 'one_time_deduction',
          amount: Number(row.amount), taxable: false, note: row.note, source: null, created_by: by, created_at: ts, updated_at: ts,
        }));
      }
      const cfg = T('hrms_benefit_config').find((c) => c.org_id === a.p_org && c.client_id === null);
      if (cfg) { cfg.sent = jsonb({ ...(cfg.sent ?? {}), [a.p_month]: a.p_sent }); cfg.updated_at = assetTick(); }
      return { data: old.length, error: null };
    },
    // ── compensation (migration_hrms_compensation.sql) ───────────────────────
    // Record one issued increment on the cycle singleton, atomically: re-check (cycle exists, approved, not already
    // applied for this person) under the lock, then set applied[employee] = { on, from, to, letterId, by }.
    hrms_merit_record_applied: (a) => {
      const cyc = T('hrms_merit_cycle').find((c) => c.org_id === a.p_org && c.client_id === null);
      if (!cyc) return token('MERIT_NOT_FOUND');
      if (cyc.status !== 'approved') return token('MERIT_NOT_APPROVED');
      const applied = { ...(cyc.applied ?? {}) };
      if (Object.prototype.hasOwnProperty.call(applied, a.p_employee)) return token('MERIT_ALREADY_APPLIED');
      const by = (String(a.p_by ?? '').trim()) || 'Unknown';
      applied[a.p_employee] = { on: a.p_on, from: Math.round(a.p_from), to: Math.round(a.p_to), letterId: String(a.p_letter), by };
      cyc.applied = jsonb(applied); cyc.updated_at = assetTick();
      return { data: a.p_employee, error: null };
    },
  };

  const rpc = (name: string, args: any) => {
    rpcLog.push({ name, args });
    if (missing.has(`rpc:${name}`)) return Promise.resolve({ data: null, error: { code: 'PGRST202', message: `Could not find the function public.${name}` } });
    const fi = rpcFails.findIndex((f) => f.name === name && f.times > 0);
    if (fi >= 0) { rpcFails[fi]!.times -= 1; return Promise.resolve({ data: null, error: rpcFails[fi]!.error }); }
    hooks.beforeRpc?.(name, args);
    const fn = functions[name];
    if (!fn) return Promise.resolve({ data: null, error: { code: 'PGRST202', message: `Could not find the function public.${name}` } });
    return Promise.resolve(fn(JSON.parse(JSON.stringify(args))));
  };

  return {
    client: { from, rpc, auth: { getUser: async () => ({ data: { user: null }, error: { message: 'mock' } }) } },
    tables, log, rpcLog, counters, missing, fails, rpcFails, hooks,
    reset() {
      for (const k of Object.keys(tables)) delete tables[k];
      log.length = 0; rpcLog.length = 0; counters.clear(); missing.clear(); fails.length = 0; rpcFails.length = 0; auditSeq = 0; assetClock = Date.now(); hooks.beforeRpc = undefined;
    },
  };
}

export type HrmsFakeDb = ReturnType<typeof createHrmsFakeDb>;
