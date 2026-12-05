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
 *
 * WHAT THE CHECK LOOKS AT, and why it is not `clients.login_org_id`. The first version of this guard asked
 * "is the caller's org the `login_org_id` of exactly one client?". That reads a CONFIGURATION column, and on
 * the live Kinematic tenant it is set for only 2 of 28 clients even though all 25 orgs that hold client users
 * hold exactly one client's users each (checked 4 Dec 2026). It would therefore have refused 184 of 196
 * client users whose organisation genuinely is their own — the grant would appear in Client Management and
 * then 403 on every call. `login_org_id` is written by `orgPerClient()` and is simply absent on clients made
 * before it, or made another way.
 *
 * So the check asks the MEMBERSHIP question instead, which is the property the isolation actually rests on:
 * does any user of a DIFFERENT client live in this organisation? That is exactly the condition under which
 * two clients would share one set of employee rows, it needs no column to have been populated, and it stays
 * true as the data moves — adding a second client's user closes HRMS for both within the cache's minute.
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
// Three indexed reads. Cached for a minute so a page of HRMS calls does not re-ask on every request, and
// short enough that adding a client to an org closes HRMS within the minute rather than at the next deploy.
//
// The cache is keyed by org AND client, not by org alone: two of the three verdicts below depend on who is
// asking ("belongs to a different client", "holds none of your people"), so a verdict cached under the org
// would be served to the client it was never about — refusing the rightful client for a minute.

interface OrgVerdict { ok: boolean; why: string; at: number }
const ORG_TTL_MS = 60_000;
const orgCache = new Map<string, OrgVerdict>();

const cacheKey = (orgId: string, clientId: string | null) => `${orgId}|${clientId ?? ''}`;

/** Exposed for tests: drop what has been cached about an org (or all of it). */
export function forgetOrgIsolation(orgId?: string): void {
  if (!orgId) return orgCache.clear();
  for (const k of [...orgCache.keys()]) if (k.startsWith(`${orgId}|`)) orgCache.delete(k);
}

export async function orgIsolatedForHrms(orgId: string, clientId: string | null): Promise<OrgVerdict> {
  const key = cacheKey(orgId, clientId);
  const hit = orgCache.get(key);
  if (hit && Date.now() - hit.at < ORG_TTL_MS) return hit;

  const at = () => Date.now();
  let verdict: OrgVerdict;
  try {
    // A client grant with no client on the request has nothing to isolate; the operator's own path went
    // through isMasterCaller long before this.
    if (!clientId) {
      verdict = { ok: false, why: 'there is no client on the request', at: at() };
      orgCache.set(key, verdict);
      return verdict;
    }

    // 1. Does this organisation own client accounts? Then it is the operator's own, and its HR records are
    //    the operator's — not any client's.
    const { data: owned, error: e1 } = await supabaseAdmin
      .from('clients').select('id').eq('owner_org_id', orgId).limit(1);
    if (e1) throw e1;

    // 2. Does anybody from ANOTHER client live in this organisation? This is the sharing condition itself:
    //    HRMS rows carry no client, so those two clients would read and write the same employees.
    const { data: foreign, error: e2 } = await supabaseAdmin
      .from('users').select('id').eq('org_id', orgId)
      .not('client_id', 'is', null).neq('client_id', clientId).limit(1);
    if (e2) throw e2;

    // 3. Is this organisation actually theirs — does it hold any of their own people? Without this, any org
    //    id a caller could name would pass just by holding nobody else.
    const { data: mine, error: e3 } = await supabaseAdmin
      .from('users').select('id').eq('org_id', orgId).eq('client_id', clientId).limit(1);
    if (e3) throw e3;

    // Order matters for the sentence the caller is given, not for the decision. "Holds none of your people"
    // is checked before "shared": an organisation the caller has nobody in is not shared with them, it is
    // simply not theirs, and saying "shared by more than one client" there would be untrue.
    const any = (v: unknown) => Array.isArray(v) && v.length > 0;
    if (any(owned)) {
      verdict = { ok: false, why: 'this organisation owns client accounts, so its HR records are not a client\'s', at: at() };
    } else if (!any(mine)) {
      verdict = { ok: false, why: 'this organisation holds none of your people, so it is not your own organisation', at: at() };
    } else if (any(foreign)) {
      verdict = { ok: false, why: 'this organisation is shared by more than one client, and HR records are held per organisation', at: at() };
    } else {
      verdict = { ok: true, why: '', at: at() };
    }
  } catch (err: unknown) {
    // A failed check is a CLOSED door, never an open one.
    logger.warn(`[hrms-access] could not check org isolation for ${orgId}: ${(err as { message?: string })?.message || err}`);
    verdict = { ok: false, why: 'the organisation\'s HR isolation could not be confirmed', at: at() };
  }

  orgCache.set(key, verdict);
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
