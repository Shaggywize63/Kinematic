import { db, fail, fetchAll, HrmsScope, isUniqueViolation, must, scopeCols, scoped } from '../scope';
import type { Row } from '../payroll/common';
import { invalid, notFound } from '../payroll/common';
import { logger } from '../../../lib/logger';
import {
  actionOut, cycleOut, formState, goalOut, groupBy, keyResultOut, logOut, noteOut, progressOut, ratingsOut, reviewOut,
  threadOut, type ReviewParts,
} from './mapping';
import {
  addDays, cadenceDays, canEditForm, canSeeManagerReview, canSeeSelf, editRefusal, feedbackSummary, finalRating,
  needActionText, needNoteText, noteVisible, submitProblems, todayIst, unitToDb, validateCycleDates,
  validateFeedbackAnswer, validateFeedbackRequest, validateGoal, validateMove, validateNextOn, validateProgress,
  validateThread, type AuthorRole, type FormState, type Role, type Which,
} from './engine';

// HRMS phase 14: Performance on the server (the Talent area's performance slice). Mirrors the performance half of the
// dashboard's lib/hrms/hiring/store.ts with the same rules and the same words: the review cycle and its stages, goals
// with key results and progress updates, reviews (two forms, 360 feedback, calibration) and 1:1 threads.
//
// RATINGS NEVER TOUCH PAY. Nothing here reads or writes compensation, and the schema has no column joining the two.
//
// BLANK START, not a populated demo. A goal is a commitment someone made and a review is what their manager actually
// wrote, so inventing either would put words in a real manager's mouth. The one thing created on demand is the CYCLE
// skeleton, because the dates are the cycle and there is nothing to invent about them.
//
// WHERE THE VISIBILITY RULES LIVE. The redaction is done in mapping.ts on the way out, so a form the asking role may
// not read yet is not in the response at all — "hidden in the UI" cannot quietly become the only protection. The LOCK
// on a submitted form is enforced here and is unconditional: no role and no request will change that row again.

const CY = 'hrms_perf_cycle';
const ST = 'hrms_perf_cycle_stages';
const RM = 'hrms_perf_reminders';
const GO = 'hrms_perf_goals';
const KR = 'hrms_perf_key_results';
const PR = 'hrms_perf_progress';
const RV = 'hrms_perf_reviews';
const FO = 'hrms_perf_review_forms';
const FB = 'hrms_perf_feedback';
const MV = 'hrms_perf_moves';
const TH = 'hrms_perf_threads';
const NT = 'hrms_perf_notes';
const AC = 'hrms_perf_actions';
const LG = 'hrms_perf_log';

/** The cycle skeleton, in the dashboard's own words (lib/hrms/hiring/seed.ts). Dates are set by the admin. */
const CYCLE_NAME = 'FY 2026-27, first half';
const CYCLE_FROM = '2026-04-01';
const CYCLE_TO = '2026-09-30';
const STAGES: { key: string; label: string; start: string; end: string; blurb: string }[] = [
  { key: 'goals', label: 'Goal setting', start: '2026-04-01', end: '2026-04-30', blurb: 'Managers and reports agree the objectives and their key results.' },
  { key: 'self', label: 'Self review', start: '2026-10-01', end: '2026-10-10', blurb: 'Everyone writes their own review first, so the manager reads it before writing theirs.' },
  { key: 'manager', label: 'Manager review', start: '2026-10-11', end: '2026-10-25', blurb: 'The manager writes their review and the overall rating.' },
  { key: 'calibration', label: 'Calibration', start: '2026-10-26', end: '2026-11-05', blurb: 'Managers compare ratings across teams; every change is recorded with its reason.' },
  { key: 'results', label: 'Results shared', start: '2026-11-06', end: '2026-11-20', blurb: 'Ratings and reviews are shared, and the next cycle’s goals begin.' },
];

// ───────────────────────────── reads ─────────────────────────────
const listStages = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(ST).select('*'), s).order('sort', { ascending: true }).range(from, to));
const listReminders = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(RM).select('*'), s).order('on_date', { ascending: false }).order('created_at', { ascending: false }).range(from, to));
const listGoals = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(GO).select('*'), s).order('created_at', { ascending: true }).range(from, to));
const listKrs = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(KR).select('*'), s).order('sort', { ascending: true }).order('created_at', { ascending: true }).range(from, to));
const listProgress = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(PR).select('*'), s).order('on_date', { ascending: false }).order('created_at', { ascending: false }).range(from, to));
const listReviews = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(RV).select('*'), s).order('created_at', { ascending: true }).range(from, to));
const listForms = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(FO).select('*'), s).range(from, to));
const listFeedback = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(FB).select('*'), s).order('requested_on', { ascending: true }).order('created_at', { ascending: true }).range(from, to));
const listMoves = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(MV).select('*'), s).order('on_date', { ascending: true }).order('created_at', { ascending: true }).range(from, to));
const listThreads = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(TH).select('*'), s).order('created_at', { ascending: true }).range(from, to));
const listNotes = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(NT).select('*'), s).order('on_date', { ascending: false }).order('created_at', { ascending: false }).range(from, to));
const listActions = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(AC).select('*'), s).order('created_on', { ascending: true }).order('created_at', { ascending: true }).range(from, to));

async function listLog(s: HrmsScope, limit = 100): Promise<Row[]> {
  return must(await scoped(db().from(LG).select('*'), s).order('at', { ascending: false }).limit(limit)) as Row[];
}

/** Append to the activity log. The change itself is already saved, so a failed log line is reported, not thrown. */
async function log(s: HrmsScope, action: string, detail?: string): Promise<void> {
  const res = await db().from(LG).insert({ ...scopeCols(s), by_name: s.actor, action, detail: detail ?? null });
  if (res.error) logger.warn(`[hrms-performance] could not write the activity log (${action}): ${res.error.message}`);
}

async function employeeName(s: HrmsScope, id: string): Promise<string> {
  const e = must(await scoped(db().from('hrms_employees').select('first_name, last_name'), s).eq('id', id).is('deleted_at', null).maybeSingle()) as Row | null;
  return e ? `${e.first_name ?? ''} ${e.last_name ?? ''}`.trim() || 'Employee' : 'Employee';
}
async function employeeExists(s: HrmsScope, id: string): Promise<boolean> {
  const e = must(await scoped(db().from('hrms_employees').select('id'), s).eq('id', id).is('deleted_at', null).maybeSingle()) as Row | null;
  return !!e;
}

// ───────────────────────────── the cycle ─────────────────────────────
/**
 * The one cycle row for the org, created with its five stages the first time it is asked for. Only the SKELETON is
 * created: the dates are the dashboard's defaults and the admin moves them. Nothing else in this slice is seeded.
 */
async function ensureCycle(s: HrmsScope): Promise<Row> {
  const have = must(await scoped(db().from(CY).select('*'), s).maybeSingle()) as Row | null;
  if (have) return have;

  const ins = await db().from(CY).insert({
    ...scopeCols(s), name: CYCLE_NAME, period_from: CYCLE_FROM, period_to: CYCLE_TO,
  }).select('*').single();
  if (ins.error) {
    // A concurrent first request won the unique index; read its row instead of failing.
    if (isUniqueViolation(ins.error)) {
      const again = must(await scoped(db().from(CY).select('*'), s).maybeSingle()) as Row | null;
      if (again) return again;
    }
    throw fail(ins.error);
  }
  const cycle = ins.data as Row;
  const stages = STAGES.map((st, i) => ({
    ...scopeCols(s), cycle_id: cycle.id, key: st.key, label: st.label, start_date: st.start, end_date: st.end,
    blurb: st.blurb, sort: i,
  }));
  const sres = await db().from(ST).insert(stages);
  if (sres.error && !isUniqueViolation(sres.error)) throw fail(sres.error);
  return cycle;
}

/** Save every stage's dates together, so one can be moved past another in a single go. */
export async function saveCycleDates(s: HrmsScope, input: { key: string; start: string; end: string }[]): Promise<Row> {
  const cycle = await ensureCycle(s);
  const existing = await listStages(s);
  const byKey = new Map(existing.map((r) => [String(r.key), r]));

  // Check in the cycle's own order, with each stage's label, exactly as the dashboard words it.
  const ordered = existing.map((r) => {
    const given = input.find((x) => x.key === String(r.key));
    return {
      key: String(r.key),
      label: String(r.label ?? r.key),
      start: given ? given.start : String(r.start_date ?? ''),
      end: given ? given.end : String(r.end_date ?? ''),
    };
  });
  const problem = validateCycleDates(ordered);
  if (problem) throw invalid(problem);

  for (const st of ordered) {
    const row = byKey.get(st.key);
    if (!row) continue;
    const upd = await scoped(db().from(ST).update({ start_date: st.start, end_date: st.end, updated_at: new Date().toISOString() }), s).eq('id', row.id);
    if (upd.error) throw fail(upd.error);
  }
  await log(s, 'Cycle dates saved', String(cycle.name ?? ''));
  return cycleWire(s);
}

/** SIMULATION: records that a reminder was MEANT to go out. No email or message is sent, here or in the dashboard. */
export async function logReminder(s: HrmsScope, departmentId: string | null): Promise<Row> {
  const cycle = await ensureCycle(s);
  const ins = await db().from(RM).insert({
    ...scopeCols(s), cycle_id: cycle.id, on_date: todayIst(), department_id: departmentId, by_name: s.actor,
  });
  if (ins.error) throw fail(ins.error);
  await log(s, 'Review reminder recorded', departmentId ? 'One department' : 'Everyone in the cycle');
  return cycleWire(s);
}

async function cycleWire(s: HrmsScope): Promise<Row> {
  const cycle = await ensureCycle(s);
  const [stages, reminders] = await Promise.all([listStages(s), listReminders(s)]);
  return cycleOut(cycle, stages, reminders) ?? {};
}

// ───────────────────────────── goals ─────────────────────────────
export interface GoalInput {
  id?: string;
  employee_id: string;
  title: string;
  weight: number;
  start_date: string;
  due_date: string;
  note?: string;
  key_results: { id?: string; title: string; unit: string; start: number; target: number; current: number; weight: number }[];
}

async function goalWire(s: HrmsScope, goal: Row): Promise<Row> {
  const [krs, updates] = await Promise.all([
    scoped(db().from(KR).select('*'), s).eq('goal_id', goal.id).order('sort', { ascending: true }).order('created_at', { ascending: true }),
    scoped(db().from(PR).select('*'), s).eq('goal_id', goal.id).order('on_date', { ascending: false }).order('created_at', { ascending: false }),
  ]);
  return goalOut(goal, must(krs) as Row[], must(updates) as Row[]);
}

/** Create or replace a goal with its key results. The dashboard's saveGoal; progress updates are kept. */
export async function saveGoal(s: HrmsScope, input: GoalInput): Promise<Row> {
  const problem = validateGoal({
    title: input.title, weight: input.weight, startDate: input.start_date, dueDate: input.due_date,
    keyResults: input.key_results,
  });
  if (problem) throw invalid(problem);
  if (!(await employeeExists(s, input.employee_id))) throw invalid('Pick someone who works here.');

  const existing = input.id ? must(await scoped(db().from(GO).select('*'), s).eq('id', input.id).maybeSingle()) as Row | null : null;
  if (input.id && !existing) throw notFound('That goal no longer exists.');

  const cols = {
    employee_id: input.employee_id, title: input.title.trim(), weight: Math.round(input.weight),
    start_date: input.start_date, due_date: input.due_date, note: input.note?.trim() ?? '',
  };

  let goal: Row;
  if (existing) {
    const upd = await scoped(db().from(GO).update({ ...cols, updated_at: new Date().toISOString() }), s).eq('id', existing.id).select('*').single();
    if (upd.error) throw fail(upd.error);
    goal = upd.data as Row;
  } else {
    const ins = await db().from(GO).insert({ ...scopeCols(s), ...cols }).select('*').single();
    if (ins.error) throw fail(ins.error);
    goal = ins.data as Row;
  }

  // The key results sent ARE the key results. One dropped from the form is removed here, and its progress updates go
  // with it (the FK cascades) — a measure nobody is tracking any more should not leave a trail of numbers behind.
  //
  // The ids to remove are worked out HERE and deleted by id, rather than asked for with a `not in` filter built by
  // joining ids into a string: that would interpolate caller-supplied values into a PostgREST filter, which is the
  // thing CLAUDE.md warns about, and it reads as "everything except" when the safer shape is "exactly these".
  if (existing) {
    const keep = new Set(input.key_results.map((k) => k.id).filter((x): x is string => !!x));
    const current = must(await scoped(db().from(KR).select('id'), s).eq('goal_id', goal.id)) as Row[];
    const drop = current.map((r) => String(r.id)).filter((id) => !keep.has(id));
    for (const id of drop) {
      const del = await scoped(db().from(KR).delete(), s).eq('id', id).eq('goal_id', goal.id);
      if (del.error) throw fail(del.error);
    }
  }
  for (let i = 0; i < input.key_results.length; i++) {
    const k = input.key_results[i]!;
    const krCols = {
      title: k.title.trim(), unit: unitToDb(k.unit), start_value: k.start, target_value: k.target,
      current_value: k.current, weight: Math.round(k.weight), sort: i,
    };
    if (k.id) {
      const upd = await scoped(db().from(KR).update({ ...krCols, updated_at: new Date().toISOString() }), s).eq('id', k.id).eq('goal_id', goal.id);
      if (upd.error) throw fail(upd.error);
    } else {
      const ins = await db().from(KR).insert({ ...scopeCols(s), goal_id: goal.id, ...krCols });
      if (ins.error) throw fail(ins.error);
    }
  }

  await log(s, existing ? 'Goal updated' : 'Goal created', `${await employeeName(s, input.employee_id)}: ${cols.title}`);
  return goalWire(s, goal);
}

export async function deleteGoal(s: HrmsScope, id: string): Promise<{ id: string; deleted: boolean }> {
  const g = must(await scoped(db().from(GO).select('*'), s).eq('id', id).maybeSingle()) as Row | null;
  if (!g) return { id, deleted: false };
  const del = await scoped(db().from(GO).delete(), s).eq('id', id);
  if (del.error) throw fail(del.error);
  await log(s, 'Goal deleted', String(g.title ?? ''));
  return { id, deleted: true };
}

/** Record a progress update: sets the key result's current value and keeps the comment. The dashboard's addProgress. */
export async function addProgress(s: HrmsScope, goalId: string, krId: string, value: number, comment: string): Promise<Row> {
  const problem = validateProgress(value, comment);
  if (problem) throw invalid(problem);
  const goal = must(await scoped(db().from(GO).select('*'), s).eq('id', goalId).maybeSingle()) as Row | null;
  if (!goal) throw notFound('That goal no longer exists.');
  const kr = must(await scoped(db().from(KR).select('*'), s).eq('id', krId).eq('goal_id', goalId).maybeSingle()) as Row | null;
  if (!kr) throw invalid('That key result no longer exists.');

  const ins = await db().from(PR).insert({
    ...scopeCols(s), goal_id: goalId, kr_id: krId, on_date: todayIst(), value, comment: comment.trim(), by_name: s.actor,
  });
  if (ins.error) throw fail(ins.error);
  const upd = await scoped(db().from(KR).update({ current_value: value, updated_at: new Date().toISOString() }), s).eq('id', krId);
  if (upd.error) throw fail(upd.error);

  await log(s, 'Progress updated', `${String(goal.title ?? '')}: ${String(kr.title ?? '')} now ${value}`);
  return goalWire(s, goal);
}

// ───────────────────────────── reviews ─────────────────────────────
async function mustReview(s: HrmsScope, id: string): Promise<Row> {
  const r = must(await scoped(db().from(RV).select('*'), s).eq('id', id).maybeSingle()) as Row | null;
  if (!r) throw notFound('That review no longer exists.');
  return r;
}

/** One form row of a review, created empty on first touch so a draft has somewhere to go. */
async function formRow(s: HrmsScope, reviewId: string, which: Which): Promise<Row> {
  const have = must(await scoped(db().from(FO).select('*'), s).eq('review_id', reviewId).eq('which', which).maybeSingle()) as Row | null;
  if (have) return have;
  const ins = await db().from(FO).insert({ ...scopeCols(s), review_id: reviewId, which }).select('*').single();
  if (ins.error) {
    if (isUniqueViolation(ins.error)) {
      const again = must(await scoped(db().from(FO).select('*'), s).eq('review_id', reviewId).eq('which', which).maybeSingle()) as Row | null;
      if (again) return again;
    }
    throw fail(ins.error);
  }
  return ins.data as Row;
}

async function reviewParts(s: HrmsScope, review: Row, role: Role): Promise<ReviewParts> {
  const [forms, fb, mv] = await Promise.all([
    scoped(db().from(FO).select('*'), s).eq('review_id', review.id),
    scoped(db().from(FB).select('*'), s).eq('review_id', review.id).order('requested_on', { ascending: true }).order('created_at', { ascending: true }),
    scoped(db().from(MV).select('*'), s).eq('review_id', review.id).order('on_date', { ascending: true }).order('created_at', { ascending: true }),
  ]);
  const formRows = must(forms) as Row[];
  const self = formState(formRows.find((f) => String(f.which) === 'self'));
  const manager = formState(formRows.find((f) => String(f.which) === 'manager'));
  const feedback = must(fb) as Row[];
  const moves = must(mv) as Row[];
  return {
    review,
    self,
    manager,
    feedback,
    moves,
    summary: feedbackSummary(feedback.map((f) => ({
      status: String(f.status), ratings: f.ratings ? ratingsOut(f.ratings) : null, comment: f.comment ? String(f.comment) : null,
    }))) as unknown as Row,
    canSeeSelf: canSeeSelf(self, role),
    canSeeManager: canSeeManagerReview(manager, role),
    finalRating: finalRating(manager, moves.map((m) => ({ to: Number(m.to_rating) }))),
  };
}

const reviewWire = async (s: HrmsScope, review: Row, role: Role): Promise<Row> =>
  reviewOut(await reviewParts(s, review, role), role);

/** Save a draft of one form. The dashboard's saveReviewDraft. */
export async function saveReviewDraft(
  s: HrmsScope, reviewId: string, which: Which, role: Role,
  patch: { ratings?: Record<string, number>; strengths?: string; development?: string; overall?: number | null },
): Promise<Row> {
  const review = await mustReview(s, reviewId);
  const row = await formRow(s, reviewId, which);
  const state = formState(row);
  const refusal = editRefusal(state, which, role, 'edit');
  if (refusal) throw invalid(refusal);

  const next: Row = { updated_at: new Date().toISOString() };
  if (patch.ratings) next.ratings = { ...state.ratings, ...ratingsOut(patch.ratings) };
  if (patch.strengths !== undefined) next.strengths = patch.strengths;
  if (patch.development !== undefined) next.development = patch.development;
  if (patch.overall !== undefined) next.overall = patch.overall;

  // The filter repeats the lock: even if the row were submitted between the read and this write, it would not match.
  const upd = await scoped(db().from(FO).update(next), s).eq('id', row.id).is('submitted_on', null);
  if (upd.error) throw fail(upd.error);
  return reviewWire(s, review, role);
}

/** Submit one form, which locks it. The dashboard's submitReview. */
export async function submitReview(s: HrmsScope, reviewId: string, which: Which, role: Role): Promise<Row> {
  const review = await mustReview(s, reviewId);
  const row = await formRow(s, reviewId, which);
  const state = formState(row);
  const refusal = editRefusal(state, which, role, 'submit');
  if (refusal) throw invalid(refusal);
  const problems = submitProblems(state);
  if (problems.length) throw invalid(problems.join(' '));

  const upd = await scoped(db().from(FO).update({ submitted_on: todayIst(), updated_at: new Date().toISOString() }), s)
    .eq('id', row.id).is('submitted_on', null);
  if (upd.error) throw fail(upd.error);
  await log(s, which === 'self' ? 'Self review submitted' : 'Manager review submitted', await employeeName(s, String(review.employee_id)));
  return reviewWire(s, review, role);
}

/** Ask for 360 feedback. The dashboard's requestFeedback: at least 3, at most 8, never the subject. */
export async function requestFeedback(s: HrmsScope, reviewId: string, reviewerIds: string[], role: Role): Promise<Row> {
  const review = await mustReview(s, reviewId);
  const existing = must(await scoped(db().from(FB).select('reviewer_id'), s).eq('review_id', reviewId)) as Row[];
  const have = existing.map((r) => String(r.reviewer_id));
  const add = reviewerIds.filter((id) => !have.includes(id));

  const problem = validateFeedbackRequest(have, add, String(review.employee_id));
  if (problem) throw invalid(problem);

  const today = todayIst();
  const ins = await db().from(FB).insert(add.map((reviewer_id) => ({
    ...scopeCols(s), review_id: reviewId, reviewer_id, requested_on: today, status: 'requested',
  })));
  if (ins.error && !isUniqueViolation(ins.error)) throw fail(ins.error);
  await log(s, 'Feedback requested', `${add.length} ${add.length === 1 ? 'person' : 'people'} for ${await employeeName(s, String(review.employee_id))}`);
  return reviewWire(s, review, role);
}

/**
 * One reviewer's answer. A SIMULATION of that reviewer's own screen, as in the dashboard: in the real product each
 * peer answers from their own login, and this console stands in for it.
 */
export async function respondFeedback(
  s: HrmsScope, reviewId: string, requestId: string, ratings: Record<string, number>, comment: string, role: Role,
): Promise<Row> {
  const review = await mustReview(s, reviewId);
  const req = must(await scoped(db().from(FB).select('*'), s).eq('id', requestId).eq('review_id', reviewId).maybeSingle()) as Row | null;
  if (!req) throw invalid('That request no longer exists.');
  if (String(req.status) === 'submitted') throw invalid('This feedback is already submitted and locked.');
  const problem = validateFeedbackAnswer(ratings);
  if (problem) throw invalid(problem);

  const upd = await scoped(db().from(FB).update({
    status: 'submitted', ratings: ratingsOut(ratings), comment: comment.trim() || null, submitted_on: todayIst(),
    updated_at: new Date().toISOString(),
  }), s).eq('id', requestId).eq('status', 'requested');
  if (upd.error) throw fail(upd.error);
  await log(s, 'Feedback received', await employeeName(s, String(review.employee_id)));
  return reviewWire(s, review, role);
}

/** Move the standing rating, with a reason. The dashboard's moveRating; the manager's own rating is never rewritten. */
export async function moveRating(s: HrmsScope, reviewId: string, to: number, reason: string, role: Role): Promise<Row> {
  const review = await mustReview(s, reviewId);
  const parts = await reviewParts(s, review, 'hr');
  const problem = validateMove(parts.finalRating, to, reason);
  if (problem) throw invalid(problem);

  const ins = await db().from(MV).insert({
    ...scopeCols(s), review_id: reviewId, from_rating: parts.finalRating, to_rating: Math.round(to),
    reason: reason.trim(), by_name: s.actor, on_date: todayIst(),
  });
  if (ins.error) throw fail(ins.error);
  await log(s, 'Rating calibrated', `${await employeeName(s, String(review.employee_id))}: ${parts.finalRating} to ${Math.round(to)}`);
  return reviewWire(s, review, role);
}

// ───────────────────────────── 1:1s ─────────────────────────────
async function mustThread(s: HrmsScope, id: string): Promise<Row> {
  const t = must(await scoped(db().from(TH).select('*'), s).eq('id', id).maybeSingle()) as Row | null;
  if (!t) throw notFound('That 1:1 no longer exists.');
  return t;
}

async function threadWire(s: HrmsScope, thread: Row, role: Role): Promise<Row> {
  const [nt, ac] = await Promise.all([
    scoped(db().from(NT).select('*'), s).eq('thread_id', thread.id).order('on_date', { ascending: false }).order('created_at', { ascending: false }),
    scoped(db().from(AC).select('*'), s).eq('thread_id', thread.id).order('created_on', { ascending: true }).order('created_at', { ascending: true }),
  ]);
  const notes = must(nt) as Row[];
  const visible = notes.filter((n) => noteVisible({ isPrivate: !!n.is_private, authorRole: String(n.author_role) as AuthorRole }, role));
  return threadOut(thread, visible, must(ac) as Row[], notes.length - visible.length);
}

/** Start a 1:1 thread for a pair. The dashboard's startThread. */
export async function startThread(s: HrmsScope, managerId: string, reportId: string, cadence: string, role: Role): Promise<Row> {
  const problem = validateThread(managerId, reportId);
  if (problem) throw invalid(problem);
  if (!(await employeeExists(s, managerId)) || !(await employeeExists(s, reportId))) throw invalid('Pick someone who works here.');

  const ins = await db().from(TH).insert({
    ...scopeCols(s), manager_id: managerId, report_id: reportId, cadence,
    next_on: addDays(todayIst(), cadenceDays(cadence)),
  }).select('*').single();
  if (ins.error) {
    if (isUniqueViolation(ins.error)) throw invalid('These two already have a 1:1 thread.');
    throw fail(ins.error);
  }
  await log(s, '1:1 started', `${await employeeName(s, managerId)} and ${await employeeName(s, reportId)}`);
  return threadWire(s, ins.data as Row, role);
}

export async function addNote(s: HrmsScope, threadId: string, authorRole: AuthorRole, text: string, isPrivate: boolean, role: Role): Promise<Row> {
  const problem = needNoteText(text);
  if (problem) throw invalid(problem);
  const thread = await mustThread(s, threadId);
  const ins = await db().from(NT).insert({
    ...scopeCols(s), thread_id: threadId, on_date: todayIst(), author_role: authorRole, text: text.trim(), is_private: isPrivate,
  });
  if (ins.error) throw fail(ins.error);
  await log(s, isPrivate ? '1:1 private note added' : '1:1 note added', await employeeName(s, String(thread.report_id)));
  return threadWire(s, thread, role);
}

export async function addAction(s: HrmsScope, threadId: string, input: { text: string; owner: AuthorRole; due?: string | null }, role: Role): Promise<Row> {
  const problem = needActionText(input.text);
  if (problem) throw invalid(problem);
  const thread = await mustThread(s, threadId);
  const ins = await db().from(AC).insert({
    ...scopeCols(s), thread_id: threadId, text: input.text.trim(), owner_role: input.owner,
    due_date: input.due || null, status: 'open', created_on: todayIst(),
  });
  if (ins.error) throw fail(ins.error);
  await log(s, '1:1 action added', input.text.trim().slice(0, 80));
  return threadWire(s, thread, role);
}

export async function setActionStatus(s: HrmsScope, threadId: string, actionId: string, status: string, role: Role): Promise<Row> {
  const thread = await mustThread(s, threadId);
  const upd = await scoped(db().from(AC).update({ status, updated_at: new Date().toISOString() }), s)
    .eq('id', actionId).eq('thread_id', threadId);
  if (upd.error) throw fail(upd.error);
  return threadWire(s, thread, role);
}

export async function setNextOn(s: HrmsScope, threadId: string, date: string, role: Role): Promise<Row> {
  const problem = validateNextOn(date, todayIst());
  if (problem) throw invalid(problem);
  await mustThread(s, threadId);
  // The UPDATED row is what goes back: this is the one command that changes a field on the thread itself, so returning
  // the row read beforehand would answer with the date the caller just replaced.
  const upd = await scoped(db().from(TH).update({ next_on: date || null, updated_at: new Date().toISOString() }), s)
    .eq('id', threadId).select('*').single();
  if (upd.error) throw fail(upd.error);
  return threadWire(s, upd.data as Row, role);
}

// ───────────────────────────── bootstrap ─────────────────────────────
/**
 * Everything Performance needs for the org in one call, for the asking role. Reviews and 1:1 notes arrive already
 * redacted for that role (see mapping.ts), so what a role may not read is not in the response at all.
 */
export async function performanceBootstrap(s: HrmsScope, role: Role) {
  const cycle = await cycleWire(s);
  const [goals, krs, updates, reviews, forms, feedback, moves, threads, notes, actions, entries] = await Promise.all([
    listGoals(s), listKrs(s), listProgress(s), listReviews(s), listForms(s), listFeedback(s), listMoves(s),
    listThreads(s), listNotes(s), listActions(s), listLog(s),
  ]);

  const krBy = groupBy(krs, 'goal_id');
  const upBy = groupBy(updates, 'goal_id');
  const formBy = groupBy(forms, 'review_id');
  const fbBy = groupBy(feedback, 'review_id');
  const mvBy = groupBy(moves, 'review_id');
  const ntBy = groupBy(notes, 'thread_id');
  const acBy = groupBy(actions, 'thread_id');

  return {
    cycle,
    goals: goals.map((g) => goalOut(g, krBy.get(String(g.id)) ?? [], upBy.get(String(g.id)) ?? [])),
    reviews: reviews.map((r) => {
      const rows = formBy.get(String(r.id)) ?? [];
      const self = formState(rows.find((f) => String(f.which) === 'self'));
      const manager = formState(rows.find((f) => String(f.which) === 'manager'));
      const fb = fbBy.get(String(r.id)) ?? [];
      const mv = mvBy.get(String(r.id)) ?? [];
      return reviewOut({
        review: r,
        self,
        manager,
        feedback: fb,
        moves: mv,
        summary: feedbackSummary(fb.map((f) => ({
          status: String(f.status), ratings: f.ratings ? ratingsOut(f.ratings) : null, comment: f.comment ? String(f.comment) : null,
        }))) as unknown as Row,
        canSeeSelf: canSeeSelf(self, role),
        canSeeManager: canSeeManagerReview(manager, role),
        finalRating: finalRating(manager, mv.map((m) => ({ to: Number(m.to_rating) }))),
      }, role);
    }),
    threads: threads.map((t) => {
      const all = ntBy.get(String(t.id)) ?? [];
      const visible = all.filter((n) => noteVisible({ isPrivate: !!n.is_private, authorRole: String(n.author_role) as AuthorRole }, role));
      return threadOut(t, visible, acBy.get(String(t.id)) ?? [], all.length - visible.length);
    }),
    role,
    log: entries.map(logOut),
    today: todayIst(),
    server_time: new Date().toISOString(),
  };
}

export type { FormState, Role, Which };
export { actionOut, keyResultOut, noteOut, progressOut, canEditForm };
