/**
 * Daily sales-incentive reads.
 *
 * Who may see whom follows the org-role data_scope the rest of the platform
 * uses: 'own' sees only themselves, 'team' sees themselves plus their direct
 * reports, 'all' sees everyone in the client. A rep can therefore always open
 * their own figure, and can never open a colleague's.
 *
 * Every figure is derived from won deals on read (see
 * services/incentive/salesIncentive.service.ts), so a cancelled deal simply
 * stops counting — there is no accrual to reverse.
 */
import { z } from 'zod';
import { supabaseAdmin } from '../lib/supabase';
import { AuthRequest } from '../types';
import { asyncHandler, ok, badRequest, forbidden, isUUID } from '../utils';
import { istDate } from '../services/crm/targetEntries.service';
import {
  activeSlabPlan,
  dailyIncentiveFor,
  directReports,
  planCoversScope,
  unitsWonOn,
  type SlabPlanRow,
} from '../services/incentive/salesIncentive.service';
import {
  createPlanVersion,
  deactivatePlanVersion,
  listPlanVersions,
  planInputSchema,
  updatePlanVersion,
} from '../services/incentive/slabPlanAdmin.service';
import { outcomeFor, referralOutcome } from '../services/incentive/slabEngine';

const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD');

/** The requested IST day, defaulting to today. A future date is rejected. */
function requestedDay(req: AuthRequest): { day: string } | { error: string } {
  const raw = (req.query as Record<string, string>).date;
  if (!raw) return { day: istDate() };
  const parsed = dateSchema.safeParse(raw);
  if (!parsed.success) return { error: parsed.error.issues[0]!.message };
  if (parsed.data > istDate()) return { error: 'date cannot be in the future' };
  return { day: parsed.data };
}

const scopeOf = (req: AuthRequest): 'own' | 'team' | 'all' => req.user?.org_role_data_scope ?? 'own';

/** GET /api/v1/incentives/sales/me — the caller's own day. */
export const getMyDailyIncentive = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  const d = requestedDay(req);
  if ('error' in d) return badRequest(res, d.error);

  const result = await dailyIncentiveFor({
    orgId: user.org_id,
    clientId: user.client_id ?? null,
    userId: user.id,
    dataScope: user.org_role_data_scope ?? null,
    istDay: d.day,
  });
  return ok(res, result);
});

/**
 * GET /api/v1/incentives/sales/team — one row per person the caller may see.
 *
 * Counted once for the whole team rather than per person, so the response costs
 * the same few queries whether the team is 2 people or 200.
 */
export const getTeamDailyIncentive = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  const scope = scopeOf(req);
  if (scope === 'own') return forbidden(res, 'You can only view your own incentive');

  const d = requestedDay(req);
  if ('error' in d) return badRequest(res, d.error);
  const istDay = d.day;

  const orgId = user.org_id;
  const clientId = user.client_id ?? null;

  const [directPlan, referralPlan] = await Promise.all([
    activeSlabPlan(orgId, clientId, 'direct', istDay),
    activeSlabPlan(orgId, clientId, 'referral', istDay),
  ]);
  if (!directPlan && !referralPlan) {
    return ok(res, { date: istDay, rows: [], totals: { direct: 0, referral: 0, total: 0 }, noPlan: true });
  }
  const countsPlan = (directPlan ?? referralPlan)!;

  // The people in view.
  type Person = { id: string; name: string | null; employee_id: string | null; data_scope: string | null; supervisor_id: string | null };
  let people: Person[] = [];

  if (scope === 'all') {
    let q = supabaseAdmin
      .from('users')
      .select('id, name, employee_id, supervisor_id, org_role:org_roles!org_role_id(data_scope)')
      .eq('org_id', orgId)
      .eq('is_active', true)
      .is('deleted_at', null);
    if (clientId) q = q.eq('client_id', clientId);
    const { data, error } = await q;
    if (error) return badRequest(res, error.message);
    people = (data ?? []).map((u: Record<string, any>) => {
      const rel = Array.isArray(u.org_role) ? u.org_role[0] : u.org_role;
      return {
        id: u.id, name: u.name ?? null, employee_id: u.employee_id ?? null,
        supervisor_id: u.supervisor_id ?? null, data_scope: rel?.data_scope ?? null,
      };
    });
  } else {
    // 'team' — the caller plus their direct reports.
    const reports = await directReports(orgId, clientId, user.id);
    people = [
      { id: user.id, name: user.name ?? null, employee_id: null, data_scope: user.org_role_data_scope ?? null, supervisor_id: null },
      ...reports.map((r) => ({ ...r, supervisor_id: user.id })),
    ];
  }

  const counts = await unitsWonOn(orgId, clientId, countsPlan, istDay);

  // supervisor -> reports, so a manager's referral lines come from one pass.
  const reportsOf = new Map<string, Person[]>();
  for (const p of people) {
    if (!p.supervisor_id) continue;
    const list = reportsOf.get(p.supervisor_id) ?? [];
    list.push(p);
    reportsOf.set(p.supervisor_id, list);
  }

  const rows = people.map((p) => {
    const qty = counts.byUser.get(p.id) ?? 0;
    const direct = directPlan ? outcomeFor(qty, directPlan) : outcomeFor(0, null);

    let referral: { lines: ReturnType<typeof referralOutcome>['lines']; total: number } | null = null;
    if (referralPlan && planCoversScope(referralPlan, p.data_scope)) {
      const team = reportsOf.get(p.id) ?? [];
      referral = referralOutcome(
        team.map((t) => ({ userId: t.id, name: t.name, qty: counts.byUser.get(t.id) ?? 0 })),
        referralPlan,
      );
    }

    return {
      user_id: p.id,
      name: p.name,
      employee_id: p.employee_id,
      data_scope: p.data_scope,
      units: qty,
      direct,
      referral,
      total: direct.amount + (referral?.total ?? 0),
    };
  });

  // Everyone who earned, then everyone who sold, then the rest by name — the
  // page should open on the people the day is about.
  rows.sort((a, b) => (b.total - a.total) || (b.units - a.units) || String(a.name).localeCompare(String(b.name)));

  const totals = rows.reduce(
    (t, r) => ({
      direct: t.direct + r.direct.amount,
      referral: t.referral + (r.referral?.total ?? 0),
      total: t.total + r.total,
    }),
    { direct: 0, referral: 0, total: 0 },
  );

  return ok(res, {
    date: istDay,
    unit_label: countsPlan.unit_label || 'package',
    rows,
    totals,
    undated_won_deals: counts.undatedWonDeals,
    noPlan: false,
  });
});

/**
 * GET /api/v1/incentives/sales/plans — the slab tables in force.
 *
 * The apps render the rate table from this rather than embedding the numbers,
 * so a revision in the database shows up everywhere at once.
 */
export const getSlabPlans = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  const d = requestedDay(req);
  if ('error' in d) return badRequest(res, d.error);

  const [direct, referral] = await Promise.all([
    activeSlabPlan(user.org_id, user.client_id ?? null, 'direct', d.day),
    activeSlabPlan(user.org_id, user.client_id ?? null, 'referral', d.day),
  ]);

  const shape = (p: SlabPlanRow | null) =>
    p && {
      id: p.id,
      name: p.name,
      kind: p.kind,
      unit_label: p.unit_label,
      product_id: p.product_id,
      slabs: p.slabs,
      effective_from: p.effective_from,
      /** Whether the caller's own tier is paid by this plan. */
      applies_to_me: planCoversScope(p, user.org_role_data_scope ?? null),
    };

  return ok(res, { date: d.day, direct: shape(direct), referral: shape(referral) });
});

// ── Admin: editing the plans ────────────────────────────────────────────────
//
// Routed behind requireRole('admin','super_admin'). The service is where the
// "a version in effect is history" rule lives; these handlers only translate
// it into status codes and messages.

/** GET /api/v1/incentives/plans — every version, newest first, per kind. */
export const listPlans = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  const result = await listPlanVersions(user.org_id, user.client_id ?? null);
  if ('error' in result) return badRequest(res, result.error);
  return ok(res, { versions: result.versions, today: istDate() });
});

/** POST /api/v1/incentives/plans — a new version: "these rates, from this date". */
export const createPlan = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  const parsed = planInputSchema.safeParse(req.body);
  if (!parsed.success) return badRequest(res, parsed.error.issues[0]!.message);

  const result = await createPlanVersion({
    orgId: user.org_id,
    clientId: user.client_id ?? null,
    userId: user.id,
    input: parsed.data,
  });
  if (result.error) return badRequest(res, result.error);
  return ok(res, { version: result.version, retroactive_from: result.retroactiveFrom ?? null });
});

/**
 * PATCH /api/v1/incentives/plans/:id
 *
 * A future-dated version edits freely. One already in effect is refused unless
 * the body carries `allow_retroactive: true`, because saving it re-prices days
 * people have already been shown.
 */
export const updatePlan = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  const { id } = req.params as { id: string };
  if (!isUUID(id)) return badRequest(res, 'A plan version id is required');

  const parsed = planInputSchema.safeParse(req.body);
  if (!parsed.success) return badRequest(res, parsed.error.issues[0]!.message);

  const result = await updatePlanVersion({
    orgId: user.org_id,
    clientId: user.client_id ?? null,
    userId: user.id,
    id,
    input: parsed.data,
    allowRetroactive: (req.body as Record<string, unknown>)?.allow_retroactive === true,
  });
  if (result.error) return badRequest(res, result.error);
  return ok(res, { version: result.version, retroactive_from: result.retroactiveFrom ?? null });
});

/** DELETE /api/v1/incentives/plans/:id — deactivate (same retroactive guard). */
export const deletePlan = asyncHandler<AuthRequest>(async (req, res) => {
  const user = req.user!;
  const { id } = req.params as { id: string };
  if (!isUUID(id)) return badRequest(res, 'A plan version id is required');

  const result = await deactivatePlanVersion({
    orgId: user.org_id,
    clientId: user.client_id ?? null,
    userId: user.id,
    id,
    allowRetroactive: String((req.query as Record<string, string>).allow_retroactive) === 'true',
  });
  if (result.error) return badRequest(res, result.error);
  return ok(res, { version: result.version, retroactive_from: result.retroactiveFrom ?? null });
});
