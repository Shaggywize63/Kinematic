// Workforce-planning rules that run on the server with the same words as the dashboard's lib/hrms/hiring/store.ts and
// engines.ts. Pure functions, no database access.

export { todayIst } from '../timesheets/engine';

/** The financial year the planning page works in (the dashboard's FY_START / FY_END). */
export const FY_START = '2026-04';
export const FY_END = '2027-03';

/** The twelve months of the planning year, in order — the dashboard's fiscalMonths(). */
export function fiscalMonths(start = FY_START): string[] {
  const [y, m] = start.split('-').map(Number) as [number, number];
  const out: string[] = [];
  for (let i = 0; i < 12; i++) {
    const mm = ((m - 1 + i) % 12) + 1;
    const yy = y + Math.floor((m - 1 + i) / 12);
    out.push(`${yy}-${String(mm).padStart(2, '0')}`);
  }
  return out;
}

export const isMonth = (v: unknown): boolean => /^\d{4}-\d{2}$/.test(String(v));

/** The last day of a month, as the dashboard's monthEnd() gives it. */
export function monthEnd(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${month}-${String(last).padStart(2, '0')}`;
}

// ───────────────────────────── plan cells ─────────────────────────────
/** The dashboard's savePlanCells check, same words. */
export function validateCellValue(value: number): string | null {
  if (!Number.isInteger(value) || value < 0 || value > 999) return 'Planned headcount is a whole number from 0 to 999.';
  return null;
}

// ───────────────────────────── average CTC ─────────────────────────────
/** The dashboard's setAvgCtc check, same words. */
export function validateAvgCtc(value: number): string | null {
  if (!(value >= 100_000 && value <= 20_000_000)) return 'Average CTC: between ₹1 lakh and ₹2 crore a year.';
  return null;
}

// ───────────────────────────── headcount, for a new plan line ─────────────────────────────
export interface EmployeeForCount {
  join_date: string | null;
  last_working_date: string | null;
  status: string;
}

/**
 * Was this person on the payroll on that date? The dashboard's isEmployedOn with includeOnboarding = true, which is
 * what a new plan line uses: joiners count, because a line that ignored them would start life looking like a gap.
 */
export function isEmployedOn(e: EmployeeForCount, date: string): boolean {
  const join = e.join_date ?? '';
  if (!join || join > date) return false;
  const lwd = e.last_working_date ?? '';
  if (lwd) return lwd >= date;
  return e.status !== 'exited';
}

/** How many of these people were there on the last day of each month. The starting figures for a new plan line. */
export function startingCells(employees: EmployeeForCount[], months: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of months) {
    const end = monthEnd(m);
    out[m] = employees.filter((e) => isEmployedOn(e, end)).length;
  }
  return out;
}

// ───────────────────────────── scenarios ─────────────────────────────
export interface ScenarioIn {
  name: string;
  hiresPerMonth: number;
  attritionPct: number;
  avgCtc: number;
}

/** The dashboard's validateScenario, same words, first problem only. */
export function validateScenario(s: ScenarioIn): string | null {
  if (!s.name.trim()) return 'Give the scenario a name.';
  if (!Number.isFinite(s.hiresPerMonth) || s.hiresPerMonth < 0 || s.hiresPerMonth > 20) return 'Hires per month: a number from 0 to 20.';
  if (!Number.isFinite(s.attritionPct) || s.attritionPct < 0 || s.attritionPct > 100) return 'Attrition: a percentage from 0 to 100.';
  if (!Number.isFinite(s.avgCtc) || s.avgCtc < 100_000 || s.avgCtc > 20_000_000) return 'Average CTC: between ₹1 lakh and ₹2 crore a year.';
  return null;
}

/**
 * The three starting scenarios, exactly as the dashboard seeds them (lib/hrms/hiring/seed.ts). They are the product's
 * own reference points, not invented data, so the service creates them once — and refuses to delete them, because a
 * company should always keep a baseline to compare against.
 */
export const BUILT_IN_SCENARIOS = [
  { key: 'scn_base', name: 'Base', hiresPerMonth: 1, attritionPct: 8, avgCtc: 710_000, note: 'About one hire a month, attrition near what the last twelve months showed.' },
  { key: 'scn_freeze', name: 'Hire freeze', hiresPerMonth: 0, attritionPct: 8, avgCtc: 710_000, note: 'No new hires. People who leave are not replaced.' },
  { key: 'scn_growth', name: 'Aggressive growth', hiresPerMonth: 2, attritionPct: 10, avgCtc: 760_000, note: 'Two hires a month, with more people leaving as the team grows.' },
] as const;

/** The settings key that holds the month in which open positions start to cost money. */
export const OPEN_START_MONTH_KEY = 'open_start_month';
