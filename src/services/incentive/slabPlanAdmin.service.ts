/**
 * Admin editing of unit-slab incentive plans.
 *
 * The rule that shapes this whole file: **a version already in effect is
 * history.** A day's figure is derived on read from the version in force on
 * that date, so editing a live version re-prices every past day with it —
 * money a rep was already shown as earned would change. So:
 *
 *   - changing a rate is a NEW version with its own `effective_from`;
 *   - a version dated in the future can be edited or removed freely, because
 *     nothing has been earned under it yet;
 *   - editing one already in effect is possible but never by accident: the
 *     caller must pass `allowRetroactive`, and the reply says which days move.
 *
 * Validation is strict about the shape of a slab table because a malformed one
 * pays the wrong money quietly. Overlaps, gaps and a non-final open-ended slab
 * are all rejected here rather than being absorbed by the engine's
 * "highest matching rate wins" safety net.
 */
import { z } from 'zod';
import { supabaseAdmin } from '../../lib/supabase';
import { logger } from '../../lib/logger';
import { istDate } from '../crm/targetEntries.service';
import type { PlanKind, SlabPlanRow } from './salesIncentive.service';

/** Rates and counts are whole numbers; a rupee ceiling catches a stray zero. */
const MAX_RATE = 1_000_000;
const MAX_SLABS = 24;

const slabSchema = z.object({
  minQty: z.number().int().min(1, 'minQty must be 1 or more'),
  maxQty: z.number().int().min(1).nullable(),
  ratePerUnit: z.number().min(0).max(MAX_RATE),
});

const DATA_SCOPES = ['own', 'team', 'all'] as const;

export const planInputSchema = z.object({
  name: z.string().trim().min(1, 'name is required').max(120),
  kind: z.enum(['direct', 'referral']),
  /** NULL = every product on the deal counts toward the units. */
  product_id: z.string().uuid().nullable().optional(),
  unit_label: z.string().trim().min(1).max(24).optional(),
  slabs: z.array(slabSchema).min(1, 'at least one slab is required').max(MAX_SLABS),
  /** NULL / omitted = every tier earns. */
  eligible_scopes: z.array(z.enum(DATA_SCOPES)).min(1).nullable().optional(),
  effective_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'effective_from must be YYYY-MM-DD'),
});

export type PlanInput = z.infer<typeof planInputSchema>;

/** A problem with the slab table itself, phrased for the person editing it. */
export function validateSlabs(slabs: PlanInput['slabs']): string | null {
  const rows = [...slabs].sort((a, b) => a.minQty - b.minQty);

  for (const s of rows) {
    if (s.maxQty != null && s.maxQty < s.minQty) {
      return `A slab cannot end (${s.maxQty}) before it starts (${s.minQty}).`;
    }
  }

  const openEnded = rows.filter((s) => s.maxQty == null);
  if (openEnded.length > 1) {
    return 'Only one slab can be open-ended ("and above"). The others need an upper limit.';
  }
  if (openEnded.length === 1 && openEnded[0] !== rows[rows.length - 1]) {
    return 'The open-ended slab must be the highest one — nothing can sit above "and above".';
  }

  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1]!;
    const cur = rows[i]!;
    if (prev.maxQty == null) {
      return 'The open-ended slab must be the highest one — nothing can sit above "and above".';
    }
    if (cur.minQty <= prev.maxQty) {
      return `Slabs ${prev.minQty}–${prev.maxQty} and ${cur.minQty}–${cur.maxQty ?? 'above'} overlap. Each quantity must fall in one slab only.`;
    }
    if (cur.minQty > prev.maxQty + 1) {
      // A gap pays nothing inside it, which is almost never intended and is
      // invisible until a rep lands in it.
      return `Nothing is paid for ${prev.maxQty + 1}${cur.minQty - prev.maxQty > 2 ? `–${cur.minQty - 1}` : ''}. Close the gap between the ${prev.minQty}–${prev.maxQty} and ${cur.minQty}–${cur.maxQty ?? 'above'} slabs, or make it deliberate by starting the next slab at ${prev.maxQty + 1}.`;
    }
  }

  return null;
}

/** True when this version's rates have already applied to at least one day. */
export function isInEffect(effectiveFrom: string, today: string = istDate()): boolean {
  return effectiveFrom <= today;
}

export interface PlanVersion extends SlabPlanRow {
  created_at?: string;
  updated_at?: string;
  created_by?: string | null;
  updated_by?: string | null;
  /** Derived, not stored: whether this version's rates have already been paid on. */
  in_effect?: boolean;
  /** Derived: the version a day today resolves to, per plan kind. */
  is_current?: boolean;
}

/**
 * Every version for a scope, newest first, annotated with whether it is in
 * effect and which one today resolves to.
 */
export async function listPlanVersions(
  orgId: string,
  clientId: string | null,
): Promise<{ versions: PlanVersion[] } | { error: string }> {
  let q = supabaseAdmin
    .from('incentive_slab_plans')
    .select('*')
    .eq('org_id', orgId)
    .eq('is_active', true);
  q = clientId ? q.or(`client_id.is.null,client_id.eq.${clientId}`) : q.is('client_id', null);

  const { data, error } = await q;
  if (error) return { error: error.message };

  const today = istDate();
  const rows = ((data ?? []) as PlanVersion[]).sort((a, b) => {
    if (a.kind !== b.kind) return a.kind.localeCompare(b.kind);
    return String(b.effective_from).localeCompare(String(a.effective_from));
  });

  // The version today resolves to, per kind — the same rule the read path
  // uses (newest not in the future, a client's own row beating an org default).
  const currentByKind = new Map<string, string>();
  for (const kind of ['direct', 'referral'] as PlanKind[]) {
    const candidates = rows
      .filter((r) => r.kind === kind && r.effective_from <= today)
      .sort((a, b) => {
        const specificity = Number(!!b.client_id) - Number(!!a.client_id);
        if (specificity !== 0) return specificity;
        return String(b.effective_from).localeCompare(String(a.effective_from));
      });
    if (candidates[0]) currentByKind.set(kind, candidates[0].id);
  }

  return {
    versions: rows.map((r) => ({
      ...r,
      in_effect: isInEffect(r.effective_from, today),
      is_current: currentByKind.get(r.kind) === r.id,
    })),
  };
}

/** The product must be one this client actually has, or the units never match. */
async function productBelongs(orgId: string, clientId: string | null, productId: string): Promise<boolean> {
  let q = supabaseAdmin.from('crm_products').select('id').eq('org_id', orgId).eq('id', productId);
  if (clientId) q = q.or(`client_id.is.null,client_id.eq.${clientId}`);
  const { data, error } = await q;
  if (error) {
    logger.warn(`[Incentive] product check failed: ${error.message}`);
    return false;
  }
  return (data ?? []).length > 0;
}

export interface SaveResult {
  version?: PlanVersion;
  error?: string;
  /** Set when the write changed days that had already been paid on. */
  retroactiveFrom?: string;
}

/** Create a new version. The common path: "these rates, from this date". */
export async function createPlanVersion(
  args: { orgId: string; clientId: string | null; userId: string; input: PlanInput },
): Promise<SaveResult> {
  const { orgId, clientId, userId, input } = args;

  const slabError = validateSlabs(input.slabs);
  if (slabError) return { error: slabError };

  if (input.product_id && !(await productBelongs(orgId, clientId, input.product_id))) {
    return { error: 'That product does not exist for this client.' };
  }

  const row = {
    org_id: orgId,
    client_id: clientId,
    name: input.name,
    kind: input.kind,
    product_id: input.product_id ?? null,
    unit_label: input.unit_label || 'package',
    slabs: [...input.slabs].sort((a, b) => a.minQty - b.minQty),
    eligible_scopes: input.eligible_scopes ?? null,
    effective_from: input.effective_from,
    is_active: true,
    created_by: userId,
    updated_by: userId,
  };

  const { data, error } = await supabaseAdmin
    .from('incentive_slab_plans')
    .insert(row)
    .select()
    .single();

  if (error) {
    // The one-per-day unique index.
    if (String(error.message).includes('incentive_slab_plans_one_per_day')) {
      return { error: `A ${input.kind} plan version already starts on ${input.effective_from}. Edit that version, or pick another date.` };
    }
    return { error: error.message };
  }

  return {
    version: data as PlanVersion,
    retroactiveFrom: isInEffect(input.effective_from) ? input.effective_from : undefined,
  };
}

/**
 * Edit an existing version.
 *
 * A future-dated version is free to change — nothing has been earned under it.
 * One already in effect needs `allowRetroactive`, because saving it re-prices
 * every day from its `effective_from` onwards.
 */
export async function updatePlanVersion(
  args: {
    orgId: string;
    clientId: string | null;
    userId: string;
    id: string;
    input: PlanInput;
    allowRetroactive?: boolean;
  },
): Promise<SaveResult> {
  const { orgId, clientId, userId, id, input, allowRetroactive } = args;

  const slabError = validateSlabs(input.slabs);
  if (slabError) return { error: slabError };

  const existing = await findOwnedVersion(orgId, clientId, id);
  if ('error' in existing) return { error: existing.error };
  const current = existing.version;

  // Guard on the version as it stands AND as it would become: moving a future
  // version's date back into the past is just as retroactive.
  const touchesPaidDays = isInEffect(current.effective_from) || isInEffect(input.effective_from);
  if (touchesPaidDays && !allowRetroactive) {
    return {
      error: `These rates have already applied from ${current.effective_from}, so changing them would alter incentives people have already been shown. Create a new version from a future date instead, or confirm the retroactive change.`,
    };
  }

  if (input.product_id && !(await productBelongs(orgId, clientId, input.product_id))) {
    return { error: 'That product does not exist for this client.' };
  }

  const { data, error } = await supabaseAdmin
    .from('incentive_slab_plans')
    .update({
      name: input.name,
      kind: input.kind,
      product_id: input.product_id ?? null,
      unit_label: input.unit_label || 'package',
      slabs: [...input.slabs].sort((a, b) => a.minQty - b.minQty),
      eligible_scopes: input.eligible_scopes ?? null,
      effective_from: input.effective_from,
      updated_by: userId,
      updated_at: new Date().toISOString(),
    })
    .eq('id', id)
    .eq('org_id', orgId)
    .select()
    .single();

  if (error) {
    if (String(error.message).includes('incentive_slab_plans_one_per_day')) {
      return { error: `A ${input.kind} plan version already starts on ${input.effective_from}. Pick another date.` };
    }
    return { error: error.message };
  }

  // Explicit arrow, not a bare `isInEffect` reference: filter passes the index
  // as the second argument, which would land in `today` and break the compare.
  const from = [current.effective_from, input.effective_from].filter((d) => isInEffect(d)).sort()[0];
  return { version: data as PlanVersion, retroactiveFrom: touchesPaidDays ? from : undefined };
}

/**
 * Deactivate a version.
 *
 * Removing a version that is in effect leaves its days resolving to an older
 * version — or to nothing at all, which would show reps a zero for days they
 * were paid on. So it needs the same explicit confirmation as a retroactive
 * edit. To stop paying from now on, add a version with a single slab at rate 0
 * instead; that keeps the history and is honest about when it changed.
 */
export async function deactivatePlanVersion(
  args: { orgId: string; clientId: string | null; userId: string; id: string; allowRetroactive?: boolean },
): Promise<SaveResult> {
  const { orgId, clientId, userId, id, allowRetroactive } = args;

  const existing = await findOwnedVersion(orgId, clientId, id);
  if ('error' in existing) return { error: existing.error };
  const current = existing.version;

  if (isInEffect(current.effective_from) && !allowRetroactive) {
    return {
      error: `These rates have applied since ${current.effective_from}, so removing the version would change incentives already shown. To stop paying from a date, add a version with a zero rate instead.`,
    };
  }

  const { data, error } = await supabaseAdmin
    .from('incentive_slab_plans')
    .update({ is_active: false, updated_by: userId, updated_at: new Date().toISOString() })
    .eq('id', id)
    .eq('org_id', orgId)
    .select()
    .single();

  if (error) return { error: error.message };
  return {
    version: data as PlanVersion,
    retroactiveFrom: isInEffect(current.effective_from) ? current.effective_from : undefined,
  };
}

/** A version in the caller's own scope, or a reason it is not theirs to touch. */
async function findOwnedVersion(
  orgId: string,
  clientId: string | null,
  id: string,
): Promise<{ version: PlanVersion } | { error: string }> {
  const { data, error } = await supabaseAdmin
    .from('incentive_slab_plans')
    .select('*')
    .eq('id', id)
    .eq('org_id', orgId)
    .maybeSingle();

  if (error) return { error: error.message };
  if (!data) return { error: 'That plan version could not be found.' };

  const row = data as PlanVersion;
  // A client admin may not edit the org-wide default, nor another client's row.
  if (clientId && row.client_id && row.client_id !== clientId) {
    return { error: 'That plan version belongs to another client.' };
  }
  if (clientId && !row.client_id) {
    return { error: 'That is an organisation-wide default. Create a plan for this client instead of editing the default.' };
  }
  if (!row.is_active) return { error: 'That plan version has already been removed.' };

  return { version: row };
}
