import type { Row } from '../payroll/common';

// Rows -> the wire for Workforce planning (phase 15). Pure functions, no database access. Top-level keys snake_case,
// exactly as the dashboard's live/planningWire.ts reads them.
//
// The plan goes out in the shape the dashboard holds it: lines with a `months` MAP, and the average CTC as a map keyed
// by department. That is what every planning calculation on the screen reads, so reshaping it here would mean
// reshaping it back there.

const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
const int = (v: unknown): number => { const n = Number(v); return Number.isFinite(n) ? Math.round(n) : 0; };
const num = (v: unknown): number => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

/** One plan line with its months map. The dashboard's PlanLine.id is the row's uuid. */
export const lineOut = (r: Row, cells: Row[]): Row => ({
  id: r.id,
  department_id: r.department_id,
  location_id: r.location_id,
  months: Object.fromEntries(cells.map((c) => [str(c.month), int(c.value)])),
});

/** avg_ctc rows -> { departmentId: value }, as the dashboard's HiringPlan.avgCtc holds it. */
export function avgCtcOut(rows: Row[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) {
    const d = str(r.department_id);
    if (d) out[d] = int(r.value);
  }
  return out;
}

export const scenarioOut = (r: Row): Row => ({
  id: r.id,
  name: str(r.name),
  built_in: !!r.built_in,
  hires_per_month: num(r.hires_per_month),
  attrition_pct: num(r.attrition_pct),
  avg_ctc: int(r.avg_ctc),
  note: str(r.note) || null,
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
