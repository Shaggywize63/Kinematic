import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * Regression guard for the "Spark B2B reports show no data" bug.
 *
 * The Engineer Scorecard and Business Report read crm_deals and attribute each
 * deal to an owner. crm_deals has only `owner_id` — it has NO `assigned_to`
 * column (unlike crm_leads / crm_activities). Selecting `assigned_to` made
 * PostgREST reject the whole deal read at runtime, so every deal metric
 * (orders_won / order_value / quoted_value / brands) silently degraded to 0 and
 * the reports looked empty.
 *
 * The Supabase mock used by the unit tests accepts any `.select(...)` string, so
 * it cannot catch a bad column name. This test reads the real service source and
 * asserts the crm_deals select never names a column that does not exist on the
 * table.
 */

/** Columns that genuinely exist on crm_deals and may appear in a select. */
const ALLOWED_DEAL_COLUMNS = new Set([
  'id', 'org_id', 'client_id', 'owner_id', 'created_by', 'status', 'stage_id',
  'pipeline_id', 'amount', 'actual_close_date', 'expected_close_date', 'created_at',
  'updated_at', 'deleted_at', 'account_id', 'primary_contact_id', 'lead_id',
  'source_id', 'name', 'custom_fields',
]);

/** Columns known NOT to exist on crm_deals — selecting any of these breaks the read. */
const FORBIDDEN_DEAL_COLUMNS = ['assigned_to'];

/** Pull every `.select('…')` string that immediately follows a `.from('crm_deals')`. */
function dealSelects(source: string): string[] {
  const out: string[] = [];
  const re = /\.from\(\s*['"]crm_deals['"]\s*\)([\s\S]*?)\.select\(\s*['"]([^'"]*)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) out.push(m[2]);
  return out;
}

const SERVICES = [
  'src/services/crm/engineerScorecard.service.ts',
  'src/services/crm/businessReport.service.ts',
];

describe('crm_deals report selects use only real columns', () => {
  for (const rel of SERVICES) {
    const source = readFileSync(join(__dirname, '..', rel), 'utf8');
    const selects = dealSelects(source);

    it(`${rel}: finds at least one crm_deals select`, () => {
      expect(selects.length).toBeGreaterThan(0);
    });

    it(`${rel}: never selects a non-existent crm_deals column`, () => {
      for (const sel of selects) {
        const cols = sel.split(',').map((c) => c.trim()).filter(Boolean);
        for (const col of cols) {
          expect(FORBIDDEN_DEAL_COLUMNS).not.toContain(col);
          expect(ALLOWED_DEAL_COLUMNS.has(col)).toBe(true);
        }
      }
    });
  }
});
