import type { Row } from '../payroll/common';

// Rows -> the wire for Recruitment (phase 13). Pure functions, no database access. Top-level keys snake_case, exactly as
// the dashboard's live/recruitmentWire.ts reads them. An opening carries its approval trail; a candidate carries its
// stage history, its scorecards and its offer, because that is how the dashboard holds them (Opening.approvals,
// Candidate.history / .scorecards / .offer) and the pipeline screen needs all of it at once.

const iso = (v: unknown): string | null => (v === null || v === undefined ? null : String(v).slice(0, 10));
const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
const int = (v: unknown): number => { const n = Number(v); return Number.isFinite(n) ? Math.round(n) : 0; };
const num = (v: unknown): number => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

export const approvalOut = (r: Row): Row => ({
  id: r.id, decision: str(r.decision), by: str(r.by_name), on: iso(r.on_date), note: str(r.note) || null,
});

export const openingOut = (r: Row, approvals: Row[]): Row => ({
  id: r.id,
  title: str(r.title),
  department_id: r.department_id ?? null,
  location_id: r.location_id ?? null,
  designation_id: r.designation_id ?? null,
  headcount: int(r.headcount),
  filled: int(r.filled),
  band_min: int(r.band_min),
  band_max: int(r.band_max),
  hiring_manager_id: r.hiring_manager_id ?? null,
  status: str(r.status),
  created_on: iso(r.created_on),
  opened_on: iso(r.opened_on),
  closed_on: iso(r.closed_on),
  hold_reason: str(r.hold_reason) || null,
  approvals: approvals.map(approvalOut),
});

export const moveOut = (r: Row): Row => ({
  from: r.from_stage ?? null, to: str(r.to_stage), on: iso(r.on_date), by: str(r.by_name),
  reason: r.reason ?? null, note: str(r.note) || null,
});

/** A scorecard's ratings are stored as jsonb; anything that is not a usable entry is dropped rather than shipped. */
const ratingsOut = (v: unknown): Row[] => {
  if (!Array.isArray(v)) return [];
  const out: Row[] = [];
  for (const raw of v) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Row;
    const competency = str(r.competency);
    if (!competency) continue;
    const entry: Row = { competency, rating: int(r.rating) };
    const comment = str(r.comment);
    if (comment) entry.comment = comment;
    out.push(entry);
  }
  return out;
};

export const scorecardOut = (r: Row): Row => ({
  id: r.id, round: str(r.round), interviewer_id: r.interviewer_id ?? null, on: iso(r.on_date),
  ratings: ratingsOut(r.ratings), summary: str(r.summary) || null,
});

export const offerOut = (r: Row | null | undefined): Row | null => (r
  ? {
    ctc: int(r.ctc), joining_date: iso(r.joining_date), structure_id: r.structure_id ?? null, status: str(r.status),
    extended_on: iso(r.extended_on), decided_on: iso(r.decided_on),
  }
  : null);

export const candidateOut = (r: Row, history: Row[], scorecards: Row[], offer: Row | null | undefined): Row => ({
  id: r.id,
  opening_id: r.opening_id ?? null,
  name: str(r.name),
  email: str(r.email),
  mobile: str(r.mobile),
  source: str(r.source),
  applied_on: iso(r.applied_on),
  experience_years: num(r.experience_years),
  expected_ctc: int(r.expected_ctc),
  notice_days: int(r.notice_days),
  stage: str(r.stage),
  notes: str(r.notes),
  reject_reason: r.reject_reason ?? null,
  converted_employee_id: r.converted_employee_id ?? null,
  history: history.map(moveOut),
  scorecards: scorecards.map(scorecardOut),
  offer: offerOut(offer),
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
