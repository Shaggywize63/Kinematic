// Performance rules that run on the server with the same words as the dashboard's lib/hrms/hiring/perfEngines.ts and
// the performance half of store.ts. Pure functions, no database access.
//
// RATINGS NEVER TOUCH PAY. Nothing in this file or the service beside it reads or writes a salary, a revision or a
// payout, and the schema has no column joining the two. A rating is the record of a conversation between two people.

export { todayIst } from '../timesheets/engine';

/** The five competencies every review rates, in the dashboard's order (PERF_COMPETENCIES). */
export const PERF_COMPETENCIES = ['Delivery', 'Quality of work', 'Collaboration', 'Ownership', 'Learning and growth'] as const;

export const MIN_TEAM = 5;        // smallest group whose rating distribution may be shown
export const MIN_FEEDBACK = 3;    // 360 answers appear only once this many people have responded

export type Role = 'hr' | 'manager' | 'employee';
export const ROLES: ReadonlySet<Role> = new Set<Role>(['hr', 'manager', 'employee']);

export type Which = 'self' | 'manager';
export type CycleStageKey = 'goals' | 'self' | 'manager' | 'calibration' | 'results';
export const STAGE_KEYS = ['goals', 'self', 'manager', 'calibration', 'results'] as const;

/**
 * The unit a key result is measured in. The dashboard's values are 'count', '₹', '%' and 'days'; the column holds words
 * instead, because a currency symbol and a percent sign are poor things to key a CHECK constraint on. These two maps are
 * the only place that translation lives, and a test pins both directions — a silently dropped unit would mislabel a
 * number on a goal.
 */
export const UNIT_TO_DB: Record<string, string> = { count: 'count', '₹': 'rupees', '%': 'percent', days: 'days' };
export const UNIT_FROM_DB: Record<string, string> = { count: 'count', rupees: '₹', percent: '%', days: 'days' };
export const unitToDb = (v: string): string => UNIT_TO_DB[v] ?? 'count';
export const unitFromDb = (v: string): string => UNIT_FROM_DB[v] ?? 'count';

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const r1 = (n: number) => Math.round(n * 10) / 10;

/** Whole days between two ISO dates. The dashboard's diffDays. */
export function diffDays(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / 86_400_000);
}
export const isDate = (v: unknown): boolean => /^\d{4}-\d{2}-\d{2}$/.test(String(v));

// ───────────────────────────── goals ─────────────────────────────
export interface KeyResultIn {
  id?: string;
  title: string;
  unit: string;
  start: number;
  target: number;
  current: number;
  weight: number;
}
export interface GoalIn {
  title: string;
  weight: number;
  startDate: string;
  dueDate: string;
  keyResults: KeyResultIn[];
}

/** The dashboard's validateGoal, same words, first problem only (the API answers with one sentence). */
export function validateGoal(g: GoalIn): string | null {
  if (!g.title.trim()) return 'Write the objective.';
  if (!Number.isFinite(g.weight) || g.weight < 1 || g.weight > 100) return 'Weight is a number from 1 to 100.';
  if (!isDate(g.startDate) || !isDate(g.dueDate)) return 'Choose a start and a due date.';
  if (g.dueDate <= g.startDate) return 'The due date must be after the start date.';
  if (g.keyResults.length === 0) return 'Add at least one key result.';
  for (let i = 0; i < g.keyResults.length; i++) {
    const k = g.keyResults[i]!;
    const n = i + 1;
    if (!k.title.trim()) return `Key result ${n}: write what will be measured.`;
    if (![k.start, k.target, k.current].every(Number.isFinite)) return `Key result ${n}: start, target and current must be numbers.`;
    if (k.start === k.target) return `Key result ${n}: the target must differ from the start.`;
    if (!Number.isFinite(k.weight) || k.weight <= 0) return `Key result ${n}: weight must be above zero.`;
  }
  return null;
}

/** The dashboard's applyProgress checks, same words. */
export function validateProgress(value: number, comment: string): string | null {
  if (!Number.isFinite(value)) return 'Enter the new value as a number.';
  if (!comment.trim()) return 'Add a short comment so the number has context.';
  return null;
}

/** Progress of one key result, 0 to 100. Works for "lower is better" too: start and target carry the direction. */
export function krProgress(kr: { start: number; target: number; current: number }): number {
  const span = kr.target - kr.start;
  if (span === 0) return kr.current >= kr.target ? 100 : 0;
  return r1(clamp(((kr.current - kr.start) / span) * 100, 0, 100));
}

// ───────────────────────────── reviews: visibility and locking ─────────────────────────────
export interface FormState {
  ratings: Record<string, number>;
  strengths: string;
  development: string;
  overall: number | null;
  submittedOn: string | null;
}
export const isSubmitted = (f: FormState): boolean => !!f.submittedOn;

/** Who may read the self review: HR and the employee always; the manager once it is submitted. */
export const canSeeSelf = (self: FormState, role: Role): boolean => role !== 'manager' || isSubmitted(self);
/** Who may read the manager's review: HR and the manager always; the employee only after the manager submits. */
export const canSeeManagerReview = (manager: FormState, role: Role): boolean => role !== 'employee' || isSubmitted(manager);

/**
 * A form is editable only by its author and only until it is submitted.
 *
 * The LOCK half of this is unconditional on the server: once submitted_on is set, no role and no request will change
 * that row again. The AUTHOR half follows the role the caller declares, because HRMS is a single master-admin console
 * today and its performance page lets that admin look at a review as HR, as the manager or as the employee — exactly as
 * the dashboard does. So a declared role can choose which unsubmitted form it is editing; it cannot unlock a submitted
 * one, and it cannot make a form it is not the author of editable.
 */
export function canEditForm(form: FormState, which: Which, role: Role): boolean {
  if (isSubmitted(form)) return false;
  return which === 'self' ? role === 'employee' : role === 'manager';
}

/** The dashboard's applyDraft / submitReviewForm refusal, same words. */
export function editRefusal(form: FormState, which: Which, role: Role, verb: 'edit' | 'submit'): string | null {
  if (canEditForm(form, which, role)) return null;
  if (isSubmitted(form)) return verb === 'edit' ? 'This review is submitted and locked.' : 'This review is already submitted.';
  return `Only the author can ${verb} this review.`;
}

/** The dashboard's submitProblems, joined into one sentence as the API answers. */
export function submitProblems(f: FormState): string[] {
  const p: string[] = [];
  const missing = PERF_COMPETENCIES.filter((c) => !(f.ratings[c] >= 1 && f.ratings[c] <= 5));
  if (missing.length) p.push(`Rate every competency (${missing.join(', ')} not rated).`);
  if (!f.strengths.trim()) p.push('Write at least one strength.');
  if (!f.development.trim()) p.push('Write at least one area to develop.');
  if (!(f.overall != null && f.overall >= 1 && f.overall <= 5)) p.push('Choose the overall rating.');
  return p;
}

// ───────────────────────────── 360 feedback ─────────────────────────────
/** The dashboard's validateFeedbackRequest, same words. `add` is the reviewers not already asked. */
export function validateFeedbackRequest(existingReviewerIds: string[], add: string[], employeeId: string): string | null {
  if (add.includes(employeeId)) return 'You cannot ask for feedback from the person being reviewed.';
  if (add.length === 0) return 'Choose at least one person.';
  const total = new Set([...existingReviewerIds, ...add]).size;
  if (total < MIN_FEEDBACK) return `Ask at least ${MIN_FEEDBACK} people, so the answers can be shown without pointing at anyone.`;
  if (total > 8) return 'Ask 8 people at most.';
  return null;
}

/** The dashboard's respondFeedback check, same words. */
export function validateFeedbackAnswer(ratings: Record<string, number>): string | null {
  const missing = PERF_COMPETENCIES.filter((c) => !(ratings[c] >= 1 && ratings[c] <= 5));
  if (missing.length) return `Rate every competency (${missing.join(', ')} not rated).`;
  return null;
}

export interface FeedbackRow { status: string; ratings: Record<string, number> | null; comment: string | null }
export interface FeedbackSummary {
  requested: number;
  responded: number;
  visible: boolean;
  remaining: number;
  averages: { competency: string; average: number }[];
  comments: string[];
}

/**
 * The anonymous aggregate. Below MIN_FEEDBACK responses NOTHING is returned but the counts — not the averages, not the
 * comments — because with one or two answers an average can be read back to its author. The comments are sorted by
 * their own text, never by who answered when, so the order says nothing about the people either.
 *
 * This is computed on the server and the per-response rows are not sent out, so "it is only hidden in the UI" cannot
 * become true by someone reading the network tab.
 */
export function feedbackSummary(reqs: FeedbackRow[]): FeedbackSummary {
  const done = reqs.filter((x) => x.status === 'submitted' && x.ratings);
  const visible = done.length >= MIN_FEEDBACK;
  const base = { requested: reqs.length, responded: done.length, visible, remaining: Math.max(0, MIN_FEEDBACK - done.length) };
  if (!visible) return { ...base, averages: [], comments: [] };
  const averages = PERF_COMPETENCIES.map((c) => {
    const vals = done.map((d) => d.ratings![c]).filter((v): v is number => typeof v === 'number');
    return { competency: c, average: vals.length ? r1(vals.reduce((s, v) => s + v, 0) / vals.length) : 0 };
  });
  const comments = done.map((d) => (d.comment ?? '').trim()).filter(Boolean).sort((a, b) => a.localeCompare(b));
  return { ...base, averages, comments };
}

// ───────────────────────────── calibration ─────────────────────────────
/** The rating that stands: the last calibration move, otherwise the manager's submitted overall rating. */
export function finalRating(managerForm: FormState, moves: { to: number }[]): number | null {
  if (moves.length) return moves[moves.length - 1]!.to;
  return isSubmitted(managerForm) ? (managerForm.overall ?? null) : null;
}

/** The dashboard's validateMove, same words. */
export function validateMove(current: number | null, to: number, reason: string): string | null {
  if (current == null) return 'The manager has not submitted a rating for this person yet.';
  if (!Number.isInteger(to) || to < 1 || to > 5) return 'Choose a rating from 1 to 5.';
  if (to === current) return 'That is already the rating.';
  if (reason.trim().length < 10) return 'Write the reason in a sentence (at least 10 characters). It is kept in the log.';
  return null;
}

/** A distribution is shown only for a group of at least MIN_TEAM people, counting everyone, rated or not. */
export const distributionVisible = (groupSize: number): boolean => groupSize >= MIN_TEAM;

// ───────────────────────────── cycle ─────────────────────────────
export interface StageDates { key: string; label: string; start: string; end: string }
/**
 * The dashboard's saveCycleDates: stages run in order without overlap, and all of them are saved together so one can be
 * moved past another in a single go. `stages` must arrive in the cycle's own order.
 */
export function validateCycleDates(stages: StageDates[]): string | null {
  for (let i = 0; i < stages.length; i++) {
    const s = stages[i]!;
    if (!isDate(s.start) || !isDate(s.end)) return `Choose both dates for ${s.label}.`;
    if (s.end < s.start) return `${s.label}: the end date cannot be before the start date.`;
    const prev = stages[i - 1];
    if (prev && s.start < prev.end) return `${s.label} cannot start before ${prev.label} ends.`;
  }
  return null;
}

// ───────────────────────────── 1:1s ─────────────────────────────
export type AuthorRole = 'manager' | 'report';

/** Private notes are for their author alone. The dashboard's visibleNotes, as a per-row predicate. */
export function noteVisible(note: { isPrivate: boolean; authorRole: AuthorRole }, role: Role): boolean {
  if (!note.isPrivate) return true;
  if (role === 'manager') return note.authorRole === 'manager';
  if (role === 'employee') return note.authorRole === 'report';
  return false;   // HR sees shared notes only, and is told how many private ones exist
}

export const needNoteText = (text: string): string | null => (text.trim() ? null : 'Write the note first.');
export const needActionText = (text: string): string | null => (text.trim() ? null : 'Write the action first.');

/** The dashboard's setNextOn check, same words. */
export const validateNextOn = (date: string, today: string): string | null =>
  (date && date < today ? 'The next 1:1 cannot be in the past.' : null);

/** The dashboard's startThread checks, same words. */
export function validateThread(managerId: string, reportId: string): string | null {
  if (managerId === reportId) return 'A person cannot hold a 1:1 with themselves.';
  return null;
}

export const addDays = (date: string, days: number): string => {
  const t = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(t)) return date;
  return new Date(t + days * 86_400_000).toISOString().slice(0, 10);
};
/** The dashboard's startThread default: the first 1:1 is one cadence away. */
export const cadenceDays = (cadence: string): number => (cadence === 'weekly' ? 7 : cadence === 'fortnightly' ? 14 : 30);
