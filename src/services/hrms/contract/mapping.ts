import type { Row } from '../payroll/common';

// Rows -> the wire for Contract labour (phase 16). Pure functions, no database access. Top-level keys snake_case,
// exactly as the dashboard's live/contractWire.ts reads them.
//
// A worker goes out with its months as a MAP (`days` and `wage_paid` keyed by month), because that is the shape every
// contract-labour calculation on the screen reads. The DATABASE keeps one row per worker per month, which is what
// makes a month auditable on its own; this is where the two shapes meet.

const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
const int = (v: unknown): number => { const n = Number(v); return Number.isFinite(n) ? Math.round(n) : 0; };
const nullable = (v: unknown): string | null => { const s = str(v).trim(); return s || null; };

export const contractorOut = (r: Row): Row => ({
  id: r.id,
  name: str(r.name),
  licence_no: str(r.licence_no),
  licence_from: nullable(r.licence_from),
  licence_to: nullable(r.licence_to),
  site: str(r.site),
  location_id: r.location_id ?? null,
  state: str(r.state),
  pf_code: str(r.pf_code),
  esi_code: str(r.esi_code),
  monthly_invoice: int(r.monthly_invoice),
  contact: str(r.contact),
});

/** One worker with its months. `months` rows are this worker's own, already filtered by the caller. */
export const workerOut = (r: Row, months: Row[]): Row => ({
  id: r.id,
  contractor_id: r.contractor_id,
  name: str(r.name),
  skill: str(r.skill) || 'unskilled',
  days: Object.fromEntries(months.map((m) => [str(m.month), int(m.days)])),
  wage_paid: Object.fromEntries(months.map((m) => [str(m.month), int(m.wage_paid)])),
});

export const assignmentOut = (r: Row): Row => ({
  id: r.id,
  employee_id: r.employee_id,
  contractor_id: r.contractor_id,
  skill: str(r.skill) || 'unskilled',
});

export const invoiceOut = (r: Row): Row => ({
  id: r.id,
  contractor_id: r.contractor_id,
  month: str(r.month),
  amount: int(r.amount),
  headcount: int(r.headcount),
  reference: str(r.reference),
});

export const proofOut = (r: Row): Row => ({
  id: r.id,
  contractor_id: r.contractor_id,
  month: str(r.month),
  kind: str(r.kind),
  status: str(r.status) || 'missing',
  file_name: nullable(r.file_name),
  uploaded_on: nullable(r.uploaded_on),
  verified_by: nullable(r.verified_by),
  verified_on: nullable(r.verified_on),
  reject_reason: nullable(r.reject_reason),
});

/**
 * The decision, with `advisory` as the SERVER computed it at the time. The dashboard shows an override against that
 * figure, so it is part of the record and not a display detail.
 */
export const decisionOut = (r: Row): Row => ({
  id: r.id,
  contractor_id: r.contractor_id,
  month: str(r.month),
  decision: str(r.decision),
  reason: str(r.reason),
  contractor_reply: nullable(r.contractor_reply),
  by: str(r.by_name),
  on: str(r.on_date),
  advisory: str(r.advisory),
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
