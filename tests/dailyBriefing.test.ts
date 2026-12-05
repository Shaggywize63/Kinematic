/**
 * THE DAILY BRIEFING MUST NOT KEEP REPORTING A TASK SOMEBODY HAS ALREADY CLOSED.
 *
 * Reported from the field: a closed task came back in the briefing every single day.
 *
 * The cause was the definition of "pending". Both of this service's activity queries filtered on
 * `completed_at IS NULL` alone, but a task is closed by its STATUS as well as by a stamp:
 *
 *   - the apps send `status: 'completed'` WITH a `completed_at`, which the stamp filter did catch;
 *   - a task closed on the web, imported, or CANCELLED can carry a closing status with NO stamp — and a cancelled
 *     task was never "overdue" to begin with;
 *   - a soft-deleted activity (`deleted_at`) was not excluded at all.
 *
 * Each of those was counted in `overdue`, NAMED in `overdue_subjects`, and pulled its assignee into the briefing.
 * And because this is a daily digest whose dedup is per day — unlike the reminder services, which stamp
 * `reminded_at` or log an offset and so fire once — there was nothing to stop it repeating forever.
 *
 * The status list pinned here is the one `dispatchUpcomingActivityReminders` already uses. The last test keeps the
 * two identical on purpose: if they drift, one part of the product would think a task is open while the other
 * thinks it is closed.
 */
import { createSupabaseMock } from './helpers/supabaseMock';

jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock: make } = require('./helpers/supabaseMock');
  const m = make();
  return { __mock: m, supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { __mock } = require('../src/lib/supabase') as { __mock: ReturnType<typeof createSupabaseMock> };
import { gatherRepContext, runDailyBriefings } from '../src/services/crm/ai/dailyBriefing.service';

const ORG = '00000000-0000-0000-0000-000000000001';
const REP = '11111111-1111-1111-1111-111111111111';

/** The statuses that mean a task is closed, as the reminder services spell them. */
const CLOSED = '(done,cancelled,completed)';

type Op = { method: string; args: unknown[] };
const opsOf = (table: string, nth = 0): Op[] => (__mock.chainsFor(table)[nth]?.ops ?? []) as Op[];
const hasOp = (ops: Op[], method: string, a: unknown, b?: unknown): boolean =>
  ops.some((o) => o.method === method && o.args[0] === a && (b === undefined || o.args[1] === b));

describe('the daily briefing only counts work that is actually still open', () => {
  beforeEach(() => __mock.reset());

  it("a rep's snapshot excludes closed, cancelled and deleted activities, not just stamped ones", async () => {
    __mock.setDefault('crm_activities', { data: [] });
    __mock.setDefault('crm_leads', { data: [] });

    await gatherRepContext(ORG, REP, null);

    const ops = opsOf('crm_activities');
    // The stamp alone was the bug.
    expect(hasOp(ops, 'is', 'completed_at', null)).toBe(true);
    // A closing status counts as closed even with no stamp — this is the fix.
    const status = ops.find((o) => o.method === 'not' && o.args[0] === 'status');
    expect(status).toBeDefined();
    expect(status!.args[1]).toBe('in');
    expect(status!.args[2]).toBe(CLOSED);
    // And a soft-deleted activity is nobody's overdue task.
    expect(hasOp(ops, 'is', 'deleted_at', null)).toBe(true);
  });

  it('the same rules decide who gets briefed at all, so a closed task stops pulling its assignee in', async () => {
    __mock.setDefault('crm_activities', { data: [] });
    __mock.setDefault('crm_leads', { data: [] });
    __mock.setDefault('org_settings', { data: [] });
    __mock.setDefault('crm_daily_briefing_log', { data: [] });
    __mock.setDefault('users', { data: [] });

    await runDailyBriefings(10);

    const ops = opsOf('crm_activities');
    expect(hasOp(ops, 'is', 'completed_at', null)).toBe(true);
    expect(hasOp(ops, 'is', 'deleted_at', null)).toBe(true);
    const status = ops.find((o) => o.method === 'not' && o.args[0] === 'status');
    expect(status?.args[2]).toBe(CLOSED);
  });

  it('an open, dated, overdue task IS still reported — the fix narrows nothing it should not', async () => {
    const yesterday = new Date(Date.now() - 36 * 3_600_000).toISOString();
    __mock.setDefault('crm_activities', { data: [{ subject: 'Call the dealer back', due_at: yesterday }] });
    __mock.setDefault('crm_leads', { data: [] });

    const ctx = await gatherRepContext(ORG, REP, null);
    expect(ctx.overdue).toBe(1);
    expect(ctx.overdue_subjects).toEqual(['Call the dealer back']);
  });

  it('nothing open means nothing overdue and nothing to name', async () => {
    __mock.setDefault('crm_activities', { data: [] });
    __mock.setDefault('crm_leads', { data: [] });

    const ctx = await gatherRepContext(ORG, REP, null);
    expect(ctx.overdue).toBe(0);
    expect(ctx.today).toBe(0);
    expect(ctx.overdue_subjects).toEqual([]);
  });

  it('the briefing and the upcoming-reminder service agree on what "closed" means', () => {
    // Read as text rather than imported, because the point is that the two FILTERS match — a shared constant
    // would pass this test while one of the two queries quietly stopped using it.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require('fs') as typeof import('fs');
    const read = (p: string) => fs.readFileSync(`${__dirname}/../src/services/crm/${p}`, 'utf8');
    const briefing = read('ai/dailyBriefing.service.ts');
    const reminders = read('activityReminders.service.ts');

    // Count the exact closed-ACTIVITY filter. (Both files also filter LEAD statuses —
    // '(won,lost,converted,…)' — which is a different list for a different table, so match the text itself
    // rather than any 'status','in' filter.)
    const closedFilters = (src: string) => src.split(`'status', 'in', '${CLOSED}'`).length - 1;
    expect(closedFilters(briefing)).toBe(2);   // both of the briefing's activity queries carry it
    expect(closedFilters(reminders)).toBe(1);  // the upcoming-reminder query, spelled identically
  });
});
