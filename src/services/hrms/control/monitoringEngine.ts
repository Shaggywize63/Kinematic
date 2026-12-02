// HRMS phase 23: THE MONITORING LEDGER — the pure rules.
//
// Ported from the dashboard's lib/hrms/control/monitoring.ts with the same rules and the same sentences, so the
// notice an employee reads is word for word the one the prototype produced.
//
// WHAT THIS IS. The register of what the company does to watch how work is done — GPS trails, selfie check-ins,
// screen time, call recording — with, for each one: who it covers, why, who can see it, how long it is kept, on what
// basis, and who reviews it. These functions answer the questions asked of that register: who is covered, have they
// agreed, is it kept too long, may it be switched on, and what does the employee-facing notice say.
//
// THE ETHICS RULES, carried over deliberately and enforced here as well as in the schema:
//   * a BLOCKED practice cannot be switched on (canTurnOn); unblocking is a separate, recorded act;
//   * switching one on needs a purpose in a full sentence, a retention period and a named reviewer (validateTurnOn);
//   * NOTHING IN THIS FILE RANKS OR SCORES A PERSON — there is no score, no rating, no ordering of people, and the
//     notice says so in words. A function that ranked people would belong to a different product.
//
// ONE DEPARTURE FROM THE PROTOTYPE, and the reason: it resolved the coverage kind `field_staff` through a hard-coded
// list of three designation ids ('des_tl', 'des_ase', 'des_fe') — its own sample data. A real org's designations are
// uuids no server can guess, and guessing which of them "work in the field" would quietly widen or narrow who is
// watched. So coverage is `all_staff`, `location`, or `designations` with the ids stated. The notice prints the
// stored `label`, so no employee-facing sentence changes.
//
// Pure functions: no database, no clock, no network. The caller passes today's date (IST) and the rows.

import { fmtDate } from '../payroll/engine/format';

export type MonitoringStatus = 'on' | 'off' | 'blocked' | 'considering';
export type CoverageKind = 'all_staff' | 'location' | 'designations';
export type LegalBasis = 'consent' | 'employment';

export const MONITORING_STATUSES: MonitoringStatus[] = ['on', 'off', 'blocked', 'considering'];
export const COVERAGE_KINDS: CoverageKind[] = ['all_staff', 'location', 'designations'];
export const LEGAL_BASES: LegalBasis[] = ['consent', 'employment'];

export const STATUS_LABEL: Record<MonitoringStatus, string> = { on: 'On', off: 'Off', blocked: 'Blocked', considering: 'Considering' };

/** Used when the retention table has no rule for a practice: monitoring data is kept 90 days unless a reason is written down. */
export const DEFAULT_WINDOW_DAYS = 90;

export interface Coverage {
  kind: CoverageKind;
  /** Set when kind is 'location'. */
  locationId?: string | null;
  /** Set when kind is 'designations'. */
  designationIds?: string[];
  /** Printed verbatim in the employee notice, so it is stored rather than derived. */
  label: string;
}

export interface MonitoringRow {
  id: string;
  key: string;
  name: string;
  /** Plain-language description of what is collected. Also used word for word in the employee notice. */
  collects: string;
  coverage: Coverage;
  purpose: string;
  legalBasis: LegalBasis;
  /** The purpose text of the consent records this practice relies on, when consent is the basis. */
  consentPurpose?: string | null;
  visibleTo: string[];
  retentionDays: number;
  /** Id of the matching rule in hrms_retention_rules, if there is one. It sets the policy window. */
  retentionRuleId?: string | null;
  /** Why a retention longer than the policy window is kept. Writing one down clears the retention flag. */
  retentionReason?: string | null;
  status: MonitoringStatus;
  reviewer?: string | null;
  reviewedOn?: string | null;
  blockedReason?: string | null;
}

/** The little the rules need to know about a person. No pay, no identifiers, no structure. */
export interface Person { id: string; name: string; status: string; designationId: string | null; locationId: string | null }
export interface ConsentRecord { employeeId: string; purpose: string; withdrawnAt?: string | null }
export interface RetentionRule { id: string; dataset: string; keepYears: number }

/** Live staff: on the payroll today. Somebody who has left is not watched, and somebody onboarding has not started. */
const isLive = (p: Person) => p.status === 'active' || p.status === 'on_notice';

export function coveredPeople(people: Person[], coverage: Coverage): Person[] {
  const live = people.filter(isLive);
  if (coverage.kind === 'designations') {
    const ids = new Set((coverage.designationIds ?? []).filter(Boolean));
    return live.filter((p) => !!p.designationId && ids.has(p.designationId));
  }
  if (coverage.kind === 'location') return live.filter((p) => !!coverage.locationId && p.locationId === coverage.locationId);
  return live;
}

// ───────────────────────────── consent ─────────────────────────────
export interface ConsentCoverage {
  /** True when consent is the stated basis and a consent purpose is linked. */
  applicable: boolean;
  purpose?: string;
  covered: number;
  withConsent: number;
  missing: { employee: Person; reason: 'never' | 'withdrawn'; since?: string }[];
}

/**
 * Who among the covered staff has actually agreed. Consent is read from the privacy module's own ledger, never
 * copied into the register: a withdrawal recorded on the Privacy page is a withdrawal here, the same minute.
 */
export function consentCoverage(people: Person[], consents: ConsentRecord[], row: MonitoringRow): ConsentCoverage {
  const covered = coveredPeople(people, row.coverage);
  if (row.legalBasis !== 'consent' || !row.consentPurpose) {
    return { applicable: false, covered: covered.length, withConsent: 0, missing: [] };
  }
  const missing: ConsentCoverage['missing'] = [];
  let ok = 0;
  for (const e of covered) {
    const mine = consents.filter((c) => c.employeeId === e.id && c.purpose === row.consentPurpose);
    if (mine.some((c) => !c.withdrawnAt)) { ok += 1; continue; }
    const withdrawn = mine.filter((c) => c.withdrawnAt).sort((a, b) => String(b.withdrawnAt ?? '').localeCompare(String(a.withdrawnAt ?? '')))[0];
    missing.push(withdrawn ? { employee: e, reason: 'withdrawn', since: String(withdrawn.withdrawnAt).slice(0, 10) } : { employee: e, reason: 'never' });
  }
  return { applicable: true, purpose: row.consentPurpose, covered: covered.length, withConsent: ok, missing };
}

// ───────────────────────────── retention ─────────────────────────────
export function retentionText(days: number): string {
  if (!days || days <= 0) return 'Not set';
  if (days === 365) return '1 year';
  return `${days} ${days === 1 ? 'day' : 'days'}`;
}

/** The longest this practice should keep data: the matching rule in the retention table, else the default window. */
export function policyWindow(rules: RetentionRule[], row: Pick<MonitoringRow, 'retentionRuleId'>): { days: number; source: string } {
  const rule = row.retentionRuleId ? rules.find((r) => r.id === row.retentionRuleId) : undefined;
  if (rule) return { days: Math.ceil(rule.keepYears * 365), source: `Retention rule "${rule.dataset}" on the Privacy page` };
  return { days: DEFAULT_WINDOW_DAYS, source: `Default window of ${DEFAULT_WINDOW_DAYS} days for monitoring data` };
}

export interface RetentionFlag { row: MonitoringRow; windowDays: number; source: string; overBy: number; action: string }

/** Practices that are on, or being considered, whose retention is longer than the window and has no reason written down. */
export function retentionFlags(rules: RetentionRule[], rows: MonitoringRow[]): RetentionFlag[] {
  const out: RetentionFlag[] = [];
  for (const row of rows) {
    if (row.status !== 'on' && row.status !== 'considering') continue;
    const w = policyWindow(rules, row);
    if (row.retentionDays <= w.days || row.retentionReason) continue;
    out.push({
      row,
      windowDays: w.days,
      source: w.source,
      overBy: row.retentionDays - w.days,
      action: `Shorten to ${retentionText(w.days)}, or write down why ${retentionText(row.retentionDays)} is needed.`,
    });
  }
  return out;
}

// ───────────────────────────── switching on ─────────────────────────────
export interface TurnOnInput { purpose: string; retentionDays: number; reviewer: string }

/** The three things a person must supply before anything is watched. Field-keyed, as the form reads them. */
export function validateTurnOn(input: TurnOnInput): Record<string, string> {
  const err: Record<string, string> = {};
  if (String(input.purpose ?? '').trim().length < 15) err.purpose = 'Say in a full sentence why this is needed (at least 15 characters).';
  if (!Number.isInteger(input.retentionDays) || input.retentionDays < 1 || input.retentionDays > 3650) err.retentionDays = 'Enter a whole number of days from 1 to 3650.';
  if (!String(input.reviewer ?? '').trim()) err.reviewer = 'Name the person who will review this.';
  return err;
}

/**
 * A blocked practice is not switchable. `blocked` means the company has decided it does not do this and does not
 * offer it; the only way forward is a deliberate unblock, which is its own recorded act.
 */
export const canTurnOn = (row: Pick<MonitoringRow, 'status'>): boolean => row.status === 'off' || row.status === 'considering';

export function monitoringCounts(rows: MonitoringRow[]): Record<MonitoringStatus, number> {
  const out: Record<MonitoringStatus, number> = { on: 0, off: 0, blocked: 0, considering: 0 };
  for (const r of rows) out[r.status] += 1;
  return out;
}

// ───────────────────────────── employee notice ─────────────────────────────
const BASIS_TEXT: Record<LegalBasis, string> = {
  consent: 'You have agreed to this, and you can take your agreement back at any time.',
  employment: 'It is needed to do your job and to pay you correctly.',
};

/**
 * A plain-language notice generated from the ledger — what the employee is entitled to read. English only; have your
 * advisor read it before it is shared.
 *
 * It is GENERATED, never stored: a notice saved as text would go on saying "we do not record calls" after somebody
 * switched call recording on. The last of its promises — "We never use it to rank or score people" — is a promise the
 * rest of this module keeps by having nothing that could.
 */
export function noticeText(rows: MonitoringRow[], today: string): string {
  const on = rows.filter((r) => r.status === 'on');
  const considering = rows.filter((r) => r.status === 'considering');
  const not = rows.filter((r) => r.status === 'off' || r.status === 'blocked');
  const lines: string[] = ['How we use technology to see how work is done', `Last updated: ${fmtDate(today)}`, ''];
  lines.push(on.length ? 'What we collect' : 'We do not collect anything through monitoring tools at the moment.');
  on.forEach((r, i) => {
    lines.push(
      `${i + 1}. ${r.name}`,
      `   What: ${r.collects}`,
      `   Who it covers: ${r.coverage.label}`,
      `   Why: ${r.purpose}`,
      `   Who can see it: ${r.visibleTo.length ? r.visibleTo.join('; ') : 'No one'}`,
      `   How long we keep it: ${retentionText(r.retentionDays)}, then it is deleted`,
      `   Basis: ${BASIS_TEXT[r.legalBasis]}`,
      '',
    );
  });
  if (not.length) {
    lines.push('What we do not do');
    for (const r of not) lines.push(`- ${r.name}: ${r.status === 'blocked' ? 'we do not do this and we do not offer it.' : 'we do not do this.'}`);
    lines.push('');
  }
  if (considering.length) {
    lines.push('What we are thinking about');
    for (const r of considering) lines.push(`- ${r.name}. If we decide to go ahead, we will update this notice before it starts.`);
    lines.push('');
  }
  lines.push(
    'Our promises',
    '- We collect the least that does the job.',
    '- We tell you what we collect and why. This notice is that.',
    '- We keep it for a short time.',
    '- We never use it to rank or score people.',
    '',
    'If you have a question or a concern, talk to the People team.',
  );
  return lines.join('\n');
}
