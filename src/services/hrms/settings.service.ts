import { AppError } from '../../utils';
import { CODE_PREFIX_KEY, HR_DEFAULTS_KEY } from './schemas';
import { db, fail, HrmsScope, must, scopeCols, scoped } from './scope';

export const DEFAULT_CODE_PREFIX = 'EMP-';
const COUNTER = 'employee_code';
const CODE_PAD = 4;

/** All HRMS settings for the org, with defaults filled in. */
export async function getSettings(s: HrmsScope): Promise<Record<string, unknown>> {
  const rows = must(await scoped(db().from('hrms_settings').select('key,value'), s)) as Array<{ key: string; value: unknown }> | null;
  const out: Record<string, unknown> = { [CODE_PREFIX_KEY]: DEFAULT_CODE_PREFIX, [HR_DEFAULTS_KEY]: {} };
  for (const r of rows ?? []) out[r.key] = r.value;
  return out;
}

// ── org-level HR defaults ────────────────────────────────────────────────────

/**
 * What a new employee record inherits when the caller does not say. See `hrDefaultsBody` in schemas.ts
 * for why these live here rather than on the employee row.
 *
 * Every field is optional: a company that answered only half the onboarding wizard has half a policy,
 * and half a policy must behave exactly like none of it for the parts it does not cover.
 */
export interface HrDefaults {
  payroll?: { cycle?: 'monthly' | 'fortnightly' | 'weekly'; cutoff?: 'last_day' | '25th' | '20th' | '15th'; pay_day?: number };
  statutory?: { pf?: boolean; esi?: boolean; pt?: boolean; lwf?: boolean; tds?: boolean; gratuity?: boolean };
  tax_regime?: 'new' | 'old';
  employment?: { probation_months?: number; notice_days?: number };
  checklists?: { joining?: string[]; exit?: string[] };
  week_off?: { pattern?: 'sunday' | 'sat_sun' | 'alt_sat' | 'none'; days?: number[]; alternate?: boolean };
}

export async function getHrDefaults(s: HrmsScope): Promise<HrDefaults> {
  const row = must(await scoped(db().from('hrms_settings').select('value'), s).eq('key', HR_DEFAULTS_KEY).maybeSingle()) as { value?: unknown } | null;
  const v = row?.value;
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as HrDefaults) : {};
}

/**
 * Replace the defaults wholesale. The wizard sends the whole object and so does the settings page, so a
 * merge here would make a removed checklist item impossible to remove.
 */
export async function setHrDefaults(s: HrmsScope, value: HrDefaults): Promise<Record<string, unknown>> {
  const { error } = await db().from('hrms_settings').upsert(
    { ...scopeCols(s), key: HR_DEFAULTS_KEY, value, updated_at: new Date().toISOString() },
    { onConflict: 'org_id,key' },
  );
  if (error) throw fail(error);
  return getSettings(s);
}

/**
 * The employee columns an org default decides, for a create that did not state them.
 *
 * Returns only the keys the policy actually covers, so the caller can spread it UNDER its own input —
 * a value the caller gave always wins. `false` is a real answer here (an establishment that is not
 * ESI-covered) and must not be treated as absent, which is why each is tested for `undefined`.
 */
export function employeeDefaultsFrom(d: HrDefaults): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const st = d.statutory ?? {};
  if (st.pf !== undefined) out.pf_member = st.pf;
  if (st.pt !== undefined) out.pt_applicable = st.pt;
  if (st.lwf !== undefined) out.lwf_applicable = st.lwf;
  if (d.tax_regime !== undefined) out.tax_regime = d.tax_regime;
  const em = d.employment ?? {};
  if (em.probation_months !== undefined) out.probation_months = em.probation_months;
  if (em.notice_days !== undefined) out.notice_days = em.notice_days;
  // ESI, TDS and gratuity have no per-employee column: ESI follows the wage ceiling at run time, TDS is
  // driven by each person's own declaration, and gratuity is provisioned from the join date. They are
  // kept in the policy because payroll and the reports read them, not to be copied onto a row.
  return out;
}

export async function getCodePrefix(s: HrmsScope): Promise<string> {
  const row = must(await scoped(db().from('hrms_settings').select('value'), s).eq('key', CODE_PREFIX_KEY).maybeSingle()) as { value?: unknown } | null;
  return typeof row?.value === 'string' && row.value ? row.value : DEFAULT_CODE_PREFIX;
}

export async function setCodePrefix(s: HrmsScope, value: string): Promise<Record<string, unknown>> {
  const { error } = await db().from('hrms_settings').upsert(
    { ...scopeCols(s), key: CODE_PREFIX_KEY, value, updated_at: new Date().toISOString() },
    { onConflict: 'org_id,key' },
  );
  if (error) throw fail(error);
  return getSettings(s);
}

export const formatCode = (prefix: string, n: number): string => `${prefix}${String(n).padStart(CODE_PAD, '0')}`;

/**
 * Hand out `count` consecutive employee codes. The number comes from hrms_next_code (one atomic upsert in Postgres), so
 * two concurrent creates never get the same one. A block is reserved in a single round trip.
 */
export async function reserveCodes(s: HrmsScope, count: number): Promise<string[]> {
  if (count < 1) return [];
  const prefix = await getCodePrefix(s);
  const args: Record<string, unknown> = { p_org: s.org_id, p_name: COUNTER };
  if (count > 1) args.p_count = count;
  const { data, error } = await db().rpc('hrms_next_code', args);
  if (error) throw fail(error);
  const last = Number(data);
  if (!Number.isInteger(last) || last < count) throw new AppError(500, 'Could not allocate an employee code', 'DB_ERROR');
  return Array.from({ length: count }, (_, i) => formatCode(prefix, last - count + 1 + i));
}
