import { Response, NextFunction } from 'express';
import { AuthRequest } from '../types';
import { AppError } from '../utils';
import { isMasterCaller } from './financeAccess';
import { supabaseAdmin } from '../lib/supabase';
import { logger } from '../lib/logger';

/**
 * HRMS access.
 *
 * The master admin, as themselves, as before. A CLIENT now reaches HRMS too, but only when three things hold
 * at once — and the third is the one that matters:
 *
 *   1. they hold the HRMS module for the area they are calling (per-area, enforced at each route mount);
 *   2. the request is not being made while viewing as someone else;
 *   3. their organisation contains exactly ONE client — theirs.
 *
 * WHY (3). HRMS rows are org-level: every query is `org_id = <org> AND client_id IS NULL`
 * (services/hrms/scope.ts), and the X-Client-Id header is deliberately ignored because HRMS has no per-client
 * books. So two clients sharing one organisation would read and write THE SAME employee rows — names, PAN,
 * bank accounts, dates of birth. Clients normally get their own login org (`orgPerClient()` in
 * client.controller.ts), which keeps them apart, but nothing in the database enforces it, and an org that is
 * single-client today can gain a second client tomorrow.
 *
 * So the isolation is checked on the REQUEST, not assumed from a one-off look at the data: the moment an org
 * holds two clients, HRMS closes for both until the data model grows a client dimension of its own.
 *
 * An org that OWNS clients is refused as well: that is the operator's own organisation, and its HRMS rows are
 * the operator's, not any client's.
 */

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';

/** Every module id this gate recognises is `hrms_`-prefixed, which also keeps it out of the generic gates. */
export const isHrmsModule = (id: unknown): boolean => typeof id === 'string' && id.startsWith('hrms_');

/**
 * The modules the caller was explicitly granted. NEVER falls back to "empty means everything", which
 * `requireModule` does for un-provisioned legacy clients: that fallback must not unlock personal data.
 */
function grantedModules(req: AuthRequest): string[] {
  const list = (req.user as { enabled_modules?: unknown } | undefined)?.enabled_modules;
  return Array.isArray(list) ? list.filter((m): m is string => typeof m === 'string') : [];
}

// ── org isolation, cached briefly ────────────────────────────────────────────
//
// Two indexed reads per org. Cached for a minute so a page of HRMS calls does not re-ask on every request,
// and short enough that adding a client to an org closes HRMS within the minute rather than at the next deploy.

interface OrgVerdict { ok: boolean; why: string; at: number }
const ORG_TTL_MS = 60_000;
const orgCache = new Map<string, OrgVerdict>();

/** Exposed for tests: drop what has been cached about an org (or all of it). */
export function forgetOrgIsolation(orgId?: string): void {
  if (orgId) orgCache.delete(orgId);
  else orgCache.clear();
}

export async function orgIsolatedForHrms(orgId: string, clientId: string | null): Promise<OrgVerdict> {
  const hit = orgCache.get(orgId);
  if (hit && Date.now() - hit.at < ORG_TTL_MS) return hit;

  let verdict: OrgVerdict;
  try {
    const { data: logins, error: e1 } = await supabaseAdmin
      .from('clients').select('id').eq('login_org_id', orgId).limit(5);
    if (e1) throw e1;
    const { data: owned, error: e2 } = await supabaseAdmin
      .from('clients').select('id').eq('owner_org_id', orgId).limit(1);
    if (e2) throw e2;

    const ids = ((logins || []) as { id: string }[]).map((r) => String(r.id));
    if (((owned || []) as unknown[]).length > 0) {
      verdict = { ok: false, why: 'this organisation owns client accounts, so its HR records are not a client\'s', at: Date.now() };
    } else if (ids.length === 0) {
      verdict = { ok: false, why: 'this organisation is not a client\'s own organisation', at: Date.now() };
    } else if (ids.length > 1) {
      verdict = { ok: false, why: 'this organisation is shared by more than one client, and HR records are held per organisation', at: Date.now() };
    } else if (clientId && ids[0] !== clientId) {
      verdict = { ok: false, why: 'this organisation belongs to a different client', at: Date.now() };
    } else {
      verdict = { ok: true, why: '', at: Date.now() };
    }
  } catch (err: unknown) {
    // A failed check is a CLOSED door, never an open one.
    logger.warn(`[hrms-access] could not check org isolation for ${orgId}: ${(err as { message?: string })?.message || err}`);
    verdict = { ok: false, why: 'the organisation\'s HR isolation could not be confirmed', at: Date.now() };
  }

  orgCache.set(orgId, verdict);
  return verdict;
}

/**
 * The gate every /hrms route passes through.
 *
 *  - not signed in                      -> 401
 *  - impersonating (impersonated_by)    -> 403
 *  - acting as another org (X-Org-Id)   -> 403
 *  - the master admin                   -> through
 *  - a client holding no HRMS module    -> 403
 *  - a client whose org is not isolated -> 403
 */
export async function requireHrmsAccess(req: AuthRequest, _res: Response, next: NextFunction): Promise<void> {
  if (!req.user) return next(new AppError(401, 'Unauthorized', 'UNAUTHORIZED'));
  if (isPlainObject(req.user) && (req.user as { impersonated_by?: unknown }).impersonated_by) {
    return next(new AppError(403, 'HRMS is not available while viewing as another user', 'FORBIDDEN'));
  }
  // "Login as client" through X-Org-Id swaps the org without minting an impersonated identity.
  if (isPlainObject(req.user) && (req.user as { acting_as_org?: unknown }).acting_as_org) {
    return next(new AppError(403, 'HRMS is not available while acting as another organisation', 'FORBIDDEN'));
  }
  if (isMasterCaller(req)) return next();

  if (!grantedModules(req).some(isHrmsModule)) {
    return next(new AppError(403, 'HRMS is not available for your account', 'FORBIDDEN'));
  }

  const orgId = String((req.user as { org_id?: unknown }).org_id ?? '');
  const clientId = (req.user as { client_id?: unknown }).client_id;
  if (!orgId) return next(new AppError(400, 'No organisation on request', 'NO_ORG'));

  const verdict = await orgIsolatedForHrms(orgId, typeof clientId === 'string' ? clientId : null);
  if (!verdict.ok) {
    return next(new AppError(403, `HRMS is not available for your account: ${verdict.why}.`, 'FORBIDDEN'));
  }
  return next();
}

/**
 * Per-area gate, applied where each HRMS sub-router mounts. The master admin passes; everyone else must hold
 * this exact module. Without it, one HRMS grant would open all of HRMS — payroll and bank details included.
 */
export function requireHrmsModule(moduleId: string) {
  return (req: AuthRequest, _res: Response, next: NextFunction) => {
    if (!req.user) return next(new AppError(401, 'Unauthorized', 'UNAUTHORIZED'));
    if (isMasterCaller(req)) return next();
    if (grantedModules(req).includes(moduleId)) return next();
    return next(new AppError(403, `Module not enabled for your account: ${moduleId}`, 'FORBIDDEN'));
  };
}
