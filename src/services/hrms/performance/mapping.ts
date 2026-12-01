import type { Row } from '../payroll/common';
import { unitFromDb, type FormState, type Role, type Which } from './engine';

// Rows -> the wire for Performance (phase 14). Pure functions, no database access. Top-level keys snake_case, exactly
// as the dashboard's live/performanceWire.ts reads them.
//
// TWO THINGS THIS FILE IS RESPONSIBLE FOR, beyond renaming columns:
//   1. The key-result UNIT is translated back from the word the column holds to the dashboard's own symbol
//      ('rupees' -> '₹', 'percent' -> '%'). engine.ts owns both directions; a test pins them.
//   2. A review goes out REDACTED for the asking role. A form the role may not read yet is replaced by an empty one
//      with `visible: false`, rather than being sent and hidden by the screen — so the rule holds in the response
//      itself, not only in the UI. The 360 answers are the same: only the aggregate leaves the server, and only once
//      enough people have replied.

const iso = (v: unknown): string | null => (v === null || v === undefined ? null : String(v).slice(0, 10));
const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
const int = (v: unknown): number => { const n = Number(v); return Number.isFinite(n) ? Math.round(n) : 0; };
const num = (v: unknown): number => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const optInt = (v: unknown): number | null => (v === null || v === undefined ? null : int(v));

/** Only the five known competencies, each a number 1..5, survive into or out of a ratings map. */
export function ratingsOut(v: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [k, raw] of Object.entries(v as Record<string, unknown>)) {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 1 && n <= 5) out[k] = Math.round(n);
  }
  return out;
}

// ───────────────────────────── cycle ─────────────────────────────
export const stageOut = (r: Row): Row => ({
  key: str(r.key), label: str(r.label), start: iso(r.start_date), end: iso(r.end_date), blurb: str(r.blurb),
});
export const reminderOut = (r: Row): Row => ({
  id: r.id, on: iso(r.on_date), department_id: r.department_id ?? null, by: str(r.by_name),
});
export const cycleOut = (r: Row | null, stages: Row[], reminders: Row[]): Row | null => (r
  ? {
    id: r.id, name: str(r.name), period_from: iso(r.period_from), period_to: iso(r.period_to),
    stages: stages.map(stageOut), reminders: reminders.map(reminderOut),
  }
  : null);

// ───────────────────────────── goals ─────────────────────────────
export const keyResultOut = (r: Row): Row => ({
  id: r.id, title: str(r.title), unit: unitFromDb(str(r.unit)),
  start: num(r.start_value), target: num(r.target_value), current: num(r.current_value), weight: int(r.weight),
});
export const progressOut = (r: Row): Row => ({
  id: r.id, kr_id: r.kr_id, on: iso(r.on_date), value: num(r.value), comment: str(r.comment), by: str(r.by_name),
});
export const goalOut = (r: Row, krs: Row[], updates: Row[]): Row => ({
  id: r.id,
  employee_id: r.employee_id,
  title: str(r.title),
  weight: int(r.weight),
  start_date: iso(r.start_date),
  due_date: iso(r.due_date),
  note: str(r.note) || null,
  key_results: krs.map(keyResultOut),
  updates: updates.map(progressOut),
});

// ───────────────────────────── reviews ─────────────────────────────
export const formState = (r: Row | null | undefined): FormState => ({
  ratings: ratingsOut(r?.ratings),
  strengths: str(r?.strengths),
  development: str(r?.development),
  overall: optInt(r?.overall),
  submittedOn: iso(r?.submitted_on),
});

const EMPTY_FORM: Row = { ratings: {}, strengths: '', development: '', overall: null, submitted_on: null, visible: false };

const formOut = (f: FormState, visible: boolean): Row => (visible
  ? {
    ratings: f.ratings, strengths: f.strengths, development: f.development, overall: f.overall,
    submitted_on: f.submittedOn, visible: true,
  }
  // Not readable by this role yet. `submitted_on` still goes out, because "has the other side finished?" is not a
  // secret — it is what the screen needs to say "waiting on your manager" — but nothing they WROTE does.
  : { ...EMPTY_FORM, submitted_on: f.submittedOn });

export const moveOut = (r: Row): Row => ({
  id: r.id, from: int(r.from_rating), to: int(r.to_rating), reason: str(r.reason), by: str(r.by_name), on: iso(r.on_date),
});

/** One 360 request as the asker sees it: who was asked and whether they have answered. Never what they said. */
export const feedbackRequestOut = (r: Row): Row => ({
  id: r.id, reviewer_id: r.reviewer_id, requested_on: iso(r.requested_on), status: str(r.status),
  submitted_on: iso(r.submitted_on),
});

export interface ReviewParts {
  review: Row;
  self: FormState;
  manager: FormState;
  feedback: Row[];
  moves: Row[];
  summary: Row;
  canSeeSelf: boolean;
  canSeeManager: boolean;
  finalRating: number | null;
}

/**
 * A review for the asking role. The two forms are redacted per the visibility rules, the 360 block carries the
 * aggregate (and the per-answer rows only as "asked / answered"), and `final_rating` is the standing rating.
 */
export const reviewOut = (p: ReviewParts, role: Role): Row => ({
  id: p.review.id,
  employee_id: p.review.employee_id,
  manager_id: p.review.manager_id ?? null,
  role,
  self: formOut(p.self, p.canSeeSelf),
  manager: formOut(p.manager, p.canSeeManager),
  feedback: p.feedback.map(feedbackRequestOut),
  feedback_summary: p.summary,
  moves: p.moves.map(moveOut),
  final_rating: p.finalRating,
});

export const whichOf = (v: unknown): Which => (String(v) === 'manager' ? 'manager' : 'self');

// ───────────────────────────── 1:1s ─────────────────────────────
export const noteOut = (r: Row): Row => ({
  id: r.id, on: iso(r.on_date), author_role: str(r.author_role), text: str(r.text), private: !!r.is_private,
});
export const actionOut = (r: Row): Row => ({
  id: r.id, text: str(r.text), owner: str(r.owner_role), due: iso(r.due_date), status: str(r.status), created_on: iso(r.created_on),
});
export const threadOut = (r: Row, notes: Row[], actions: Row[], hiddenNotes: number): Row => ({
  id: r.id,
  manager_id: r.manager_id,
  report_id: r.report_id,
  cadence: str(r.cadence),
  next_on: iso(r.next_on),
  notes: notes.map(noteOut),
  actions: actions.map(actionOut),
  // How many notes this role may not read. The dashboard shows the count without the content.
  hidden_notes: hiddenNotes,
});

export const logOut = (r: Row): Row => ({ id: r.id, at: r.at ?? null, by: str(r.by_name), action: str(r.action), detail: r.detail ?? null });

/** Group rows by a foreign key once, so the bootstrap does not scan every child list per parent. */
export function groupBy(rows: Row[], key: string): Map<string, Row[]> {
  const m = new Map<string, Row[]>();
  for (const r of rows) {
    const k = str(r[key]);
    if (!k) continue;
    const list = m.get(k);
    if (list) list.push(r); else m.set(k, [r]);
  }
  return m;
}
