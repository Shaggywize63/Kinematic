/**
 * CRM module — single routes file with sub-routers per resource.
 * Mounted at /api/v1/crm in src/app.ts.
 *
 * Controllers are inlined (thin) to keep a single file as the routing
 * source-of-truth. All real logic lives in services/crm/*.
 */
import express, { Request, Response, NextFunction, Router } from 'express';
import multer from 'multer';
import { z, ZodError } from 'zod';
import { requireAuth, requireRole, MASTER_ADMIN_EMAIL, isTenantAdmin } from '../middleware/auth';
import { requireCrmPackage } from '../middleware/crmGate';
import * as rbac from '../middleware/rbac';
// Replay protection for the CRM creates the mobile offline queue re-sends: the
// Android/iOS write-queue attaches an Idempotency-Key per queued mutation, so a
// flaky-ack retry must dedupe server-side instead of inserting a duplicate.
// No-ops when the header is absent (ordinary online clients are unaffected).
import { idempotency } from '../middleware/idempotency';
import { AppError } from '../utils';
import { sanitisePostgrestSearch } from '../utils/postgrest';
import { B2B_LEAD_CLIENT_IDS, isB2bClient } from '../lib/b2bClients';
import { isMaaMansha, DEAL_AMOUNT_LOCK_DAYS } from '../lib/maaMansha';
import * as dealLineMakeBrand from '../services/crm/dealLineMakeBrand.service';
import { AuthRequest } from '../types';
import { supabaseAdmin } from '../lib/supabase';
import { runWithProject, currentProjectKey, DEFAULT_PROJECT } from '../lib/projects';
import { chunk } from '../lib/chunk';
import { isSteelDealerClient } from '../lib/steelDealer';
import * as activityExtras from '../services/crm/activityExtras.service';
import * as accountJourney from '../services/crm/accountJourney.service';
import * as accountDocsSvc from '../services/crm/accountDocuments.service';
import * as dealSections from '../services/crm/dealSections.service';
import * as engineerScorecard from '../services/crm/engineerScorecard.service';
import * as businessReport from '../services/crm/businessReport.service';

import { demoCrmMiddleware } from '../utils/demoCrm';
import * as v from '../validators/crm.validators';
import * as crud from '../services/crm/crud.service';
import * as accountRollups from '../services/crm/accountRollups.service';
import { blamesOptional, type DbError } from '../services/expenses/dbErrors';
import * as automationsSvc from '../services/crm/automations.service';
import * as flowsSvc from '../services/crm/flows.service';
import * as reportSchedulesSvc from '../services/crm/reportSchedules.service';
import { validateAndStampCustomFields } from '../services/crm/customFields.service';
import * as customObjectsSvc from '../services/crm/customObjects.service';
import * as sectionOverridesSvc from '../services/crm/sectionOverrides.service';
import { isMasterCaller } from '../middleware/financeAccess';
import * as upsellsSvc from '../services/crm/upsells.service';
import * as leadsSvc from '../services/crm/leads.service';
import * as leadRefBackfill from '../services/crm/leadRefBackfill.service';
import { isWalkInCapture } from '../services/crm/walkIn';
import * as scheduledVisitSvc from '../services/crm/scheduledVisit.service';
import * as leadFollowUpSvc from '../services/crm/leadFollowUp.service';
import * as leadBalanceSvc from '../services/crm/leadBalance.service';
import * as ownerAssign from '../services/crm/ownerAssignment';
import { fireActivityLifecycle } from '../services/crm/activityTriggers';
import { stampLeadContactTimestamps } from '../services/crm/activityContactStamp';
import * as marketingVisitsSvc from '../services/crm/marketingVisits.service';
import * as placesSvc from '../services/crm/places.service';
import { ensureLocationMaster } from '../services/crm/locationSeed';
import { writeAccountResilient } from '../services/crm/accountWrite';
import * as accountMerge from '../services/crm/accountMerge.service';
import * as expenseRollup from '../services/crm/expenseRollup.service';
import * as recordOwners from '../services/crm/recordOwners.service';
import { audit } from '../utils/audit';
import { writeActivityResilient, restoreCarrierType } from '../services/crm/activityTypeFallback';
import * as hierarchy from '../services/crm/hierarchy.service';
import * as telecaller from '../services/crm/telecaller.service';
import * as afterSales from '../services/crm/afterSales.service';
import * as dealsSvc from '../services/crm/deals.service';
import * as desk from '../services/crm/desk.service';
import * as customerIntel from '../services/crm/customerIntel.service';
import * as visitBridge from '../services/crm/visitBridge.service';
import * as importSvc from '../services/crm/import.service';
import * as activityImportSvc from '../services/crm/activityImport.service';
import * as analyticsSvc from '../services/crm/analytics.service';
import * as analyticsExt from '../services/crm/analytics-extended.service';
import * as analyticsPlus from '../services/crm/analytics-leads-plus.service';
import { leadStructureReport } from '../services/crm/leadStructureReport.service';
import * as dashboardLayoutSvc from '../services/crm/dashboardLayout.service';
import * as listViewPrefsSvc from '../services/crm/listViewPrefs.service';
import * as panelPrefsSvc from '../services/crm/panelPrefs.service';
import * as leaderboardSvc from '../services/crm/leaderboard.service';
import * as emailsSvc from '../services/crm/emails.service';
import * as whatsappSvc from '../services/crm/whatsapp.service';
import * as devWebhooks from '../services/crm/developerApi/webhooks.service';
import * as whatsappConn from '../services/crm/whatsappConnection.service';
import * as metaWhatsappEmbeddedSignup from '../services/integrations/metaWhatsappEmbeddedSignup.service';
import * as broadcastSvc from '../services/crm/broadcast.service';
import { isBroadcastEnabled, BROADCAST_DISABLED_MESSAGE } from '../lib/broadcastEntitlement';
import * as emailCampaignSvc from '../services/crm/emailCampaign.service';
import { isEmailCampaignEnabled, EMAIL_CAMPAIGN_DISABLED_MESSAGE } from '../lib/emailCampaignEntitlement';
import * as googleContactsSvc from '../services/crm/googleContacts.service';
import * as productsSvc from '../services/crm/products.service';
import * as makesBrandsSvc from '../services/crm/makesBrands.service';
import * as productImportSvc from '../services/crm/productImport.service';
import * as nbaSvc from '../services/crm/ai/nextBestAction.service';
import * as winSvc from '../services/crm/ai/winProbability.service';
import * as autoRespSvc from '../services/crm/ai/autoResponse.service';
import * as summarizeSvc from '../services/crm/ai/summarize.service';
import * as updateSuggestSvc from '../services/crm/ai/updateSuggest.service';
import * as dailyBriefingSvc from '../services/crm/ai/dailyBriefing.service';
import * as cardScanSvc from '../services/crm/ai/cardScan.service';
import * as extractLeadSvc from '../services/crm/ai/extractLead.service';
import * as extractActivitySvc from '../services/crm/ai/extractActivity.service';
import * as activityNextBestSvc from '../services/crm/activityNextBest.service';
import * as smartFilterSvc from '../services/crm/ai/smartFilter.service';
import * as convIntel from '../services/crm/ai/conversationIntel.service';
import * as proposals from '../services/crm/proposals.service';
import * as telephony from '../services/crm/telephony.service';
import * as callLog from '../services/crm/callLog.service';
import * as kiniTools from '../services/crm/ai/kiniTools.service';
import * as webChatCtrl from '../controllers/crm/webChat.controller';
import * as locationsSvc from '../services/crm/locations.service';
import * as whatsappTranslate from '../services/crm/whatsappTranslate.service';
import * as targetsSvc from '../services/crm/targets.service';
import * as targetEntriesSvc from '../services/crm/targetEntries.service';
import * as homeSvc from '../services/crm/home.service';
import * as kiniQuota from '../services/crm/ai/kiniQuota.service';
import {
  isConfirmRequired as kiniIsConfirmRequired,
  createPendingCollector as kiniCreatePendingCollector,
  pendingActionText as kiniPendingActionText,
  PENDING_TOOL_RESULT as KINI_PENDING_TOOL_RESULT,
} from '../services/crm/ai/kiniApproval.service';
import { chatWithTools } from '../services/crm/ai/aiClient';
import { AIService } from '../services/ai.service';
import * as globalSearch from '../services/crm/globalSearch.service';
import * as leadFormBuilder from '../services/crm/ai/leadFormBuilder.service';
import { stampAccountNames, stampAccountName, stampOwnerNames, stampOwnerName, stampSourceNames, stampSourceName, stampCreatedByNames, relabelImportedUploader, stampLinkedEntityNames, stampDealerNames, stampDirectoryNames, listCustomFieldColumns, stampCustomFieldValues, resolveLookupLabels } from '../services/crm/owners.helper';
import { friendlyContactDuplicate } from '../lib/contactErrors';

// Enrich crm_activities rows with the owner, linked-entity (lead / contact /
// deal / account) and People-Directory ("dealer_name") display names + phones
// so every activity surface — timeline, list, detail, CSV, WhatsApp share
// card — reads in plain English instead of dangling UUIDs. Idempotent and
// safe on any rows (missing refs simply no-op). Callers that already stamp a
// subset can still route through this; the helpers coalesce existing values.
async function enrichActivities<T extends Record<string, any>>(rows: T[]): Promise<any[]> {
  // Rows saved under a carrier type (see activityTypeFallback) show their real type again.
  const withOwners = await stampOwnerNames((rows ?? []).map((r) => restoreCarrierType(r)) as any[]);
  const withLinked = await stampLinkedEntityNames(withOwners as any[]);
  // Connected-B2B only: add the assignee list (a no-op for every other client).
  return activityExtras.stampAssignees(await stampDirectoryNames(withLinked as any[]));
}
import { discoverExportColumns, withLeadTypeColumn } from '../services/crm/exportColumns.helper';
import * as dsarSvc from '../services/crm/dsar.service';
import * as consentSvc from '../services/crm/consent.service';
import * as integrationRequestsSvc from '../services/crm/integrationRequests.service';
import * as nomineeSvc from '../services/crm/nominee.service';
import { isMinor } from '../lib/age';
import { isLookupTargetAllowed, isSensitiveColumn, offeredLookupTables, stripSensitiveColumns } from '../lib/lookupGuard';

const router: Router = express.Router();

// Email tracking (open pixel + click redirect) moved to a dedicated public
// router at src/routes/crm/email-tracking.routes.ts. Those routes have to
// be reachable without a Bearer token because the recipient hits them
// straight from their email client; leaving them in this router meant the
// router-level requireAuth applied in app.ts was 401'ing every inbound
// click. Mount happens before the auth-gated /crm prefix in app.ts.

// NOTE: the Meta WhatsApp webhook (GET verify + POST inbound/status) is served
// by the PUBLIC router mounted at `/api/v1/crm/webhooks/whatsapp` in app.ts,
// BEFORE this auth-gated `/crm` mount. Meta sends no Authorization header, so a
// copy here (behind requireAuth) could never validate. It also needs to resolve
// the tenant from the payload's phone_number_id — see
// routes/crm/whatsapp-webhook-public.routes.ts.

// `crm` for everything here, except the Field Force analytics layout (`/dashboard-layouts/ffm`), which a
// client holding `analytics` may also reach — see middleware/crmGate.ts. The envelope wrapper and the
// demo middleware below run after this gate for both.
router.use(requireAuth, requireCrmPackage());

router.use((_req, res, next) => {
  const originalJson = res.json.bind(res);
  res.json = (body: unknown) => {
    if (body && typeof body === 'object' && 'success' in (body as Record<string, unknown>)) {
      return originalJson(body);
    }
    return originalJson({ success: true, data: body });
  };
  next();
});

router.use(demoCrmMiddleware);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

const wrap = (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => fn(req, res, next).catch(next);

function orgId(req: Request): string {
  const r = req as Request & { user?: { org_id?: string }; auth?: { org_id?: string } };
  const id = r.user?.org_id ?? r.auth?.org_id ?? (req.headers['x-org-id'] as string | undefined);
  if (!id) throw new AppError(400, 'No org context on request', 'NO_ORG');
  return String(id);
}
function userId(req: Request): string | undefined {
  const r = req as Request & { user?: { id?: string; user_id?: string }; auth?: { user_id?: string } };
  return r.user?.id ?? r.user?.user_id ?? r.auth?.user_id;
}

// True only for a FRONTLINE, own-scope Consumer Champion — the field rep
// who must see strictly their own leads/activities (no city broadening,
// no subtree). It MUST be false for a "Consumer Champion Manager":
// that designation is a team-scope manager (org_roles.data_scope='team')
// who supervises a pod of champions and needs the full team view in
// reports, the map, activities, and targets.
//
// The old `name.includes('consumer champion')` check matched BOTH —
// "Consumer Champion Manager".includes("consumer champion") is true —
// so every manager was silently collapsed to own-only and saw zero of
// their team's data (blank Team Performance / Lead Tracker / Team Daily,
// empty map, no activities, and a 403 on targets). We now require the
// own data-scope and explicitly exclude the manager designation, so a
// frontline champion stays own-only while their manager sees the team.
function isFrontlineChampion(me: { org_role_name?: string | null; org_role_data_scope?: string | null } | undefined): boolean {
  const name = (me?.org_role_name ?? '').toLowerCase();
  if (!name.includes('consumer champion')) return false;
  if (name.includes('manager')) return false;          // CC Manager is team-scope
  // Belt-and-suspenders: a true frontline champion is data_scope='own'.
  // If the designation was reconfigured to team/all, treat it as a
  // manager (not own-only) so we never hide a team from its lead.
  const scope = me?.org_role_data_scope ?? 'own';
  return scope === 'own';
}

/** The request's pinned project. `req.projectKey` is stamped by the withProject
 *  middleware and survives awaits, so it's reliable even where the ALS-backed
 *  currentProjectKey() has reverted (see the analytics handlers). */
function requestProjectKey(req: Request): string {
  return (req as AuthRequest & { projectKey?: string }).projectKey || currentProjectKey();
}

/**
 * Whether a caller's LEADS view is restricted to the leads they personally own.
 *
 * A frontline Consumer Champion is always own-only (Tata + every tenant). In
 * addition, for every NON-default project, ANY designation whose org-role
 * data_scope is 'own' is strictly own-only — a rep sees ONLY leads with
 * owner_id = self. This matches the signal already used for activities
 * (activityVisibilityScope), the leads map, and the custom-field CSV path, and
 * closes the leak where a non-"Consumer Champion" own-scope designation (e.g.
 * Aadinath's Sales Executive / Service Engineer) fell through to the city/no
 * filter and saw every lead in the client.
 *
 * The Tata `default` project is deliberately left on its historical
 * city-broadened behaviour for its 'own' ASOs (CLAUDE.md golden rule: never
 * change default-project behaviour). `req.projectKey` is the per-request pin.
 */
/**
 * Core own-scope predicate shared by every CRM entity (leads, deals, contacts,
 * accounts): a designation whose org-role data_scope is 'own' is restricted to
 * its own records on every NON-default project. The Tata `default` project is
 * excluded (CLAUDE.md golden rule — never change default-project behaviour),
 * so its 'own' ASOs keep their historical broader visibility.
 */
/**
 * Base roles that run a whole client's book and therefore keep the unscoped
 * view when no designation is assigned: the platform's own staff plus a
 * customer's admin tier. Anything NOT in here (an `executive`, and any future
 * frontline role) is treated as own-only until a designation says otherwise.
 */
const WIDE_BASE_ROLES = new Set([
  'super_admin', 'admin', 'main_admin', 'platform_admin', 'client',
  'sub_admin', 'hr', 'city_manager', 'supervisor',
]);

export function crmOwnScope(
  req: Request,
  me: { org_role_data_scope?: string | null; org_role_name?: string | null; role?: string | null } | undefined,
): boolean {
  // Tata `default` keeps its historical behaviour (CLAUDE.md golden rule).
  if (requestProjectKey(req) === DEFAULT_PROJECT) return false;
  if (me?.org_role_data_scope === 'own') return true;

  // No designation assigned → `org_role_data_scope` is NOT null, it defaults to
  // 'all' (resolveRoleContext in middleware/auth.ts), so the check above alone
  // let a brand-new user read every lead in their client. That is how
  // Aadinath's newly-added executives (no designation) saw the whole team's
  // leads while their colleagues on an 'own' designation were correctly
  // scoped. Default to own-only for frontline roles instead: visibility has to
  // be GRANTED by assigning a designation, never inherited by having none.
  //
  // `org_role_name` is the signal, not `org_role_id`: it is set whenever any
  // role resolves, including an additional-only assignment in `user_roles`
  // where `users.org_role_id` is null — keying off the id would wrongly
  // restrict those users.
  if (!me?.org_role_name) return !WIDE_BASE_ROLES.has(String(me?.role ?? '').toLowerCase());
  return false;
}

export function leadsOwnOnly(
  req: Request,
  me: { org_role_name?: string | null; org_role_data_scope?: string | null } | undefined,
): boolean {
  // A frontline Consumer Champion is own-only on EVERY tenant (pre-existing,
  // incl. Tata default); plus the shared non-default own-scope rule.
  return isFrontlineChampion(me) || crmOwnScope(req, me);
}

/**
 * The visible-owner-id set for deals / contacts / accounts list + export +
 * search. Uses the hierarchy subtree when the client opted into hierarchy RBAC
 * (that path already caps a data_scope='own' caller to themselves). Otherwise,
 * on a non-default project, a data_scope='own' caller is restricted to the
 * leads/records they personally own (owner_id = self) — closing the same
 * cross-user leak fixed for leads. null = no owner filter (admins, team-scope
 * off-hierarchy, and the whole Tata `default` project — all unchanged).
 */
export async function crmVisibleOwnerIds(req: AuthRequest): Promise<string[] | null> {
  const hierIds = await hierarchy.maybeSubtreeOwnerIds(req);
  if (hierIds !== null) return hierIds;
  const me = req.user;
  if (crmOwnScope(req, me)) return me?.id ? [me.id] : [];
  return null;
}

/**
 * The record ids the caller CO-owns, to widen a scoped list so a co-owner sees the record in their own
 * list. Skipped (undefined) when `visibleOwnerIds` is null — the caller already sees every record, so
 * there is nothing to widen and we avoid the extra query.
 */
async function coOwnedScope(req: AuthRequest, entity: recordOwners.OwnerEntity, visibleOwnerIds: string[] | null): Promise<string[] | undefined> {
  if (visibleOwnerIds === null) return undefined;
  return recordOwners.coOwnedEntityIds(orgId(req), req.user?.id ?? null, entity);
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function clientScope(req: Request): { id: string | null; strict: boolean } {
  const r = req as Request & { user?: { client_id?: string | null; role?: string | null } };
  // Client-pinned users (JWT carries client_id) — strict-scoped to their own
  // client. The X-Client-Id header is ignored so they can't escape via it.
  if (r.user?.client_id) return { id: r.user.client_id, strict: true };
  // Org-level admins (incl. super_admin) — honour the explicit X-Client-Id
  // picker with STRICT scoping. When a client is selected, every read/write
  // is hard-filtered to ONLY that client's rows; org-shared rows
  // (client_id=null) are excluded so the picker behaves like real tenant
  // isolation. When the picker is empty, the admin sees the full org.
  // (Older builds were non-strict here, which let null-stamped rows
  // — e.g. legacy leads from before client stamping — leak into every
  // client view.)
  const headerVal = (req.headers['x-client-id'] as string | undefined)?.trim();
  if (headerVal && UUID_RE.test(headerVal)) return { id: headerVal, strict: true };
  return { id: null, strict: false };
}

function clientId(req: Request): string | null { return clientScope(req).id; }

/** The caller as the expense roll-ups need them; `client_id` is the request's client scope (JWT client, else the X-Client-Id picker). */
function expenseActor(req: Request): { id: string; org_id: string; role: string | null; client_id: string | null; data_scope: string | null } {
  const u = ((req as AuthRequest).user ?? {}) as { id?: string; role?: string | null; client_id?: string | null; org_role_data_scope?: string | null };
  return { id: String(u.id ?? userId(req) ?? ''), org_id: orgId(req), role: u.role ?? null, client_id: clientScope(req).id ?? u.client_id ?? null, data_scope: u.org_role_data_scope ?? null };
}

const bridgeCtx = (req: Request): visitBridge.BridgeCtx =>
  ({ org_id: orgId(req), client_id: clientScope(req).id, user_id: userId(req) });

// Clients whose lead form is B2B: on create, the lead's company becomes a CRM
// account and the logged contacts-with-requirements are resolved against it.
// The client set lives in ../lib/b2bClients (shared with the expenses service,
// which links expenses to an account + form) so the gate can never drift.
// Any other tenant's lead create is completely unchanged.

// Tenant gate for KINI / AI features. The cross-tenant ("all clients at once")
// view is allowed ONLY for super_admin; every other caller must resolve to a
// single client — either their JWT-pinned client_id or an X-Client-Id picker.
// A non-super_admin with no client in scope is BLOCKED so they can never reach
// another tenant's data through KINI. Returns the resolved client_id to scope
// queries with, plus whether the call is allowed.
function kiniClientScope(req: Request): { client_id: string | null; allowed: boolean } {
  const role = ((req as Request & { user?: { role?: string | null } }).user?.role ?? '').toLowerCase();
  const id = clientScope(req).id;
  if (id) return { client_id: id, allowed: true };
  if (role === 'super_admin') return { client_id: null, allowed: true };
  return { client_id: null, allowed: false };
}
const KINI_PICK_CLIENT_MSG = 'Select a client from the workspace switcher to use KINI — it stays scoped to that client\'s data.';
// Accept only well-formed dates so a malformed client value (we saw
// "23--06--2026" in prod logs) can't reach a query and 500 it — Postgres
// throws "date/time field value out of range" and, because the analytics
// services ignore the error, the report silently renders empty. A valid
// value starts with an ISO date (YYYY-MM-DD, optionally followed by a
// time) AND parses; anything else is dropped (treated as "no bound").
function sanitiseDate(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  if (!/^\d{4}-\d{2}-\d{2}([T ].*)?$/.test(s)) return undefined;
  return Number.isNaN(Date.parse(s)) ? undefined : s;
}
function dateRange(req: Request): { from?: string; to?: string } {
  return { from: sanitiseDate(req.query.from), to: sanitiseDate(req.query.to) };
}

// System roles that get full activity visibility in their org/client
// scope when no narrower org-role designation overrides.
// Most tenants set EVERY user to sub_admin regardless of seniority,
// so this check alone isn't enough — the org_role_data_scope below
// is the canonical signal.
const ADMIN_LIKE_ROLES = new Set([
  'super_admin', 'admin', 'main_admin', 'sub_admin', 'client', 'city_manager', 'supervisor',
]);

/**
 * Returns the userScope opts to pass to crud.list* for activity
 * queries. Three layers, in priority order:
 *
 *   1. org_role.data_scope = 'own' on the user's designation → always
 *      restrict to own rows, regardless of system role. This is the
 *      tenant-configurable signal (set per designation in the
 *      org_roles table). Tata Tiscon's "Consumer Champion" and
 *      "Area Sales Officer" designations have data_scope='own' for
 *      example.
 *   2. org_role.data_scope = 'team' → reserved for future
 *      supervisor-of-direct-reports; for now treat as 'all' (the
 *      hierarchy model isn't wired yet).
 *   3. system role not in ADMIN_LIKE_ROLES → restrict to own.
 *   4. Otherwise full visibility.
 *
 * Centralised here so the same scoping is applied uniformly across
 * the activities list, calendar, export, single-fetch, and the
 * lead/contact/deal/account sub-resource activity endpoints.
 */
function activityVisibilityScope(req: Request): { user_id: string; columns: string[] } | undefined {
  const u = (req as AuthRequest).user;
  if (!u?.id) return undefined;
  if (u.org_role_data_scope === 'own') {
    return { user_id: u.id, columns: ['owner_id', 'assigned_to'] };
  }
  if (u.role && ADMIN_LIKE_ROLES.has(u.role)) return undefined;
  return { user_id: u.id, columns: ['owner_id', 'assigned_to'] };
}

/**
 * Visibility opts for the activity list/sub-resource endpoints. Picks
 * between hierarchy-RBAC subtree scoping and the legacy per-user scope
 * exactly once per request — and returns a spreadable opts fragment so
 * the call sites stay short. Clients that haven't opted into hierarchy
 * RBAC (Tata Tiscon today) hit the same code path they always did.
 */
async function activityScopeOpts(req: AuthRequest, entityScoped = false): Promise<{
  visibleOwnerIds?: string[] | null;
  ownerColumns?: string[];
  userScope?: { user_id: string; columns: string[] };
  coAssignedIds?: string[];
}> {
  // Connected-B2B (Spark & Ray) record timelines show the WHOLE team's work on that
  // record. A lead / account / contact / deal `/:id/activities` read is already scoped to
  // ONE record the caller can see, and the multi-FE (co-assignee) model means every rep on
  // the lead must see its full timeline, not just their own rows. Without this a rep opening
  // a lead owned by a teammate got an empty Timeline tab even though activities exist (the
  // per-user owner filter returned []). The GLOBAL activities list (entityScoped=false) keeps
  // its owner scope, and every non-B2B tenant is unchanged either way.
  if (entityScoped && isB2bClient(clientScope(req).id ?? req.user?.client_id ?? null)) {
    return {};
  }
  const subtree = await hierarchy.maybeSubtreeOwnerIds(req);
  const coAssignedIds = await coAssignedForCaller(req);
  if (subtree) {
    return { visibleOwnerIds: subtree, ownerColumns: ['owner_id', 'assigned_to'], coAssignedIds };
  }
  return { userScope: activityVisibilityScope(req), coAssignedIds };
}

/**
 * Activities the caller is a CO-assignee on (connected-B2B only; [] for every other client).
 * They are added to the visibility filter so every assigned field executive can see the activity.
 */
async function coAssignedForCaller(req: AuthRequest): Promise<string[]> {
  const uid = req.user?.id;
  if (!uid) return [];
  return activityExtras.coAssignedActivityIds(orgId(req), clientScope(req).id ?? req.user?.client_id ?? null, [uid]);
}

/**
 * Enforce admin-configured "required" toggles on built-in lead fields. The
 * dashboard's Settings → Custom Fields page persists these into
 * crm_settings.config.field_overrides keyed by `lead.<field_key>` (universal)
 * or `lead.<field_key>@b2b` / `lead.<field_key>@b2c` (scoped). Mobile clients
 * don't yet read those overrides, so without a server-side check the admin's
 * toggle is silently ignored on iOS / Android. This guard runs on every lead
 * create + update so the rule applies to all clients uniformly.
 */
async function enforceLeadRequiredFields(
  org_id: string,
  client_id: string | null,
  payload: Record<string, unknown>,
  mode: 'create' | 'update',
): Promise<void> {
  // crm_settings is (org, client)-scoped. Read the row that matches the
  // payload's client (falling back to the org-level row when none exists).
  let q = supabaseAdmin.from('crm_settings').select('config').eq('org_id', org_id);
  q = client_id ? q.eq('client_id', client_id) : q.is('client_id', null);
  const { data: rows } = await q.limit(1);
  const cfg = (rows?.[0] as { config?: Record<string, unknown> } | undefined)?.config;
  const overrides = (cfg?.field_overrides as Record<string, { required?: boolean; hidden?: boolean }> | undefined) || {};
  if (!overrides || Object.keys(overrides).length === 0) return;

  // Active scope mirrors the dashboard helper: b2c if is_b2c, b2b otherwise.
  const isB2c = (payload.is_b2c as boolean | undefined) === true;
  const scope: 'b2b' | 'b2c' = isB2c ? 'b2c' : 'b2b';

  // Built-in keys the form gates on `required`. Keep aligned with the
  // dashboard's BUILTIN_FIELDS list in settings/custom-fields/page.tsx —
  // anything outside this set is a custom field (handled separately by
  // crm_custom_field_defs.required).
  const builtinKeys = [
    'first_name', 'last_name', 'email', 'phone', 'company', 'title',
    'industry', 'city', 'state', 'address_line1', 'postal_code', 'country',
    'date_of_birth', 'gender', 'lead_type',
  ] as const;

  const friendlyLabel: Record<string, string> = {
    phone: 'Primary mobile',
    first_name: 'First name',
    last_name: 'Last name',
    email: 'Email',
    company: 'Company',
    title: 'Job title',
    industry: 'Industry',
    city: 'City',
    state: 'State',
    address_line1: 'Address line 1',
    postal_code: 'Postal code',
    country: 'Country',
    date_of_birth: 'Date of birth',
    gender: 'Gender',
    lead_type: 'Lead type',
  };

  const merged = (key: string): { required?: boolean; hidden?: boolean } => {
    const uni = overrides[`lead.${key}`] || {};
    const scoped = overrides[`lead.${key}@${scope}`] || {};
    return { ...uni, ...scoped };
  };
  const hasValue = (key: string): boolean => {
    const v = payload[key];
    if (v == null) return false;
    if (typeof v === 'string') return v.trim() !== '';
    return true;
  };

  for (const key of builtinKeys) {
    const ov = merged(key);
    if (!ov.required || ov.hidden) continue;
    // On update, only enforce if the caller explicitly cleared the field.
    // A PATCH that omits the key entirely leaves the existing value alone,
    // so we don't want to 400 the rep for editing an unrelated section.
    if (mode === 'update' && !(key in payload)) continue;
    if (!hasValue(key)) {
      throw new AppError(400, `${friendlyLabel[key] ?? key} is required`, 'VALIDATION');
    }
  }
}

/**
 * Server-side enforcement of "hidden" built-in field overrides (data
 * minimisation — GDPR Art. 5(1)(c)/25, DPDP §6(1)). When an admin hides a
 * built-in lead field (e.g. Tata hides DOB / gender / city), the clients drop
 * it from the form, but a stale build or a direct API call could still submit
 * it. This strips any hidden built-in field from the payload BEFORE persistence
 * so "hidden" also means "not collected/stored". Mutates `payload` in place and
 * returns the keys that were stripped. Mirrors enforceLeadRequiredFields's
 * override-reading so the two stay consistent.
 */
async function stripHiddenLeadFields(
  org_id: string,
  client_id: string | null,
  payload: Record<string, unknown>,
): Promise<string[]> {
  let q = supabaseAdmin.from('crm_settings').select('config').eq('org_id', org_id);
  q = client_id ? q.eq('client_id', client_id) : q.is('client_id', null);
  const { data: rows } = await q.limit(1);
  const cfg = (rows?.[0] as { config?: Record<string, unknown> } | undefined)?.config;
  const overrides = (cfg?.field_overrides as Record<string, { required?: boolean; hidden?: boolean }> | undefined) || {};
  if (!overrides || Object.keys(overrides).length === 0) return [];

  const isB2c = (payload.is_b2c as boolean | undefined) === true;
  const scope: 'b2b' | 'b2c' = isB2c ? 'b2c' : 'b2b';
  const merged = (key: string): { required?: boolean; hidden?: boolean } => ({
    ...(overrides[`lead.${key}`] || {}),
    ...(overrides[`lead.${key}@${scope}`] || {}),
  });

  // Built-in columns a hidden override may cover. Keep aligned with
  // enforceLeadRequiredFields's builtinKeys plus the extra PII columns the
  // lead form can render (address/geo).
  const builtinKeys = [
    'first_name', 'last_name', 'email', 'phone', 'company', 'title',
    'industry', 'city', 'state', 'address_line1', 'address_line2',
    'postal_code', 'country', 'date_of_birth', 'gender',
    'preferred_contact_method', 'district', 'block', 'latitude', 'longitude', 'lead_type',
  ];

  const stripped: string[] = [];
  for (const key of builtinKeys) {
    if (merged(key).hidden === true && key in payload) {
      delete payload[key];
      stripped.push(key);
    }
  }
  return stripped;
}

/**
 * Whether this tenant HARD-GATES lead creation on captured consent (DPDP §6).
 * Default false (record-only): the notice is shown and consent is captured, but
 * a rep may still save. A tenant flips crm_settings.config.consent.lead_pii.required
 * = true to refuse creation without affirmative consent. Mirrors the
 * field-overrides settings-read so the two stay consistent.
 */
async function leadConsentRequired(org_id: string, client_id: string | null): Promise<boolean> {
  let q = supabaseAdmin.from('crm_settings').select('config').eq('org_id', org_id);
  q = client_id ? q.eq('client_id', client_id) : q.is('client_id', null);
  const { data: rows } = await q.limit(1);
  const cfg = (rows?.[0] as { config?: Record<string, unknown> } | undefined)?.config;
  const consentCfg = cfg?.consent as { lead_pii?: { required?: boolean } } | undefined;
  return consentCfg?.lead_pii?.required === true;
}

// Roles permitted to assign a record to an arbitrary owner. Reps (executive /
// field_executive / hr) may not — for them a client-supplied owner_id is
// dropped so the server's assignment rules apply (they normally become the
// owner). This closes the owner_id half of the mass-assignment finding
// (SECURITY_AUDIT_2026-07.md H-2): a low-privilege rep could otherwise reassign
// or hide records from their manager's owner-scoped view. Adjust the set to
// match your assignment policy.
const OWNER_ASSIGN_ROLES = new Set([
  'super_admin', 'admin', 'main_admin', 'sub_admin', 'city_manager', 'supervisor', 'client',
]);

/** Who is calling, in the shape the expenses access rules (isApprover) understand. */
function crmActor(req: Request): { id: string; org_id: string; role: string | null; client_id: string | null; data_scope: string | null } {
  const u = (req as AuthRequest).user as any;
  return { id: u.id, org_id: orgId(req), role: u.role ?? null, client_id: clientId(req), data_scope: u.org_role_data_scope ?? null };
}

// Per-client "only an admin may choose a lead's owner" (crm_settings.config.lead_form.owner_assignment =
// 'admin_only'): see services/crm/ownerAssignment.ts. It is checked BEFORE sanitizeOwnerId below, which still
// runs afterwards, so the switch can only ever restrict; a client without it is untouched.

/** Strip a client-supplied owner_id unless the caller is allowed to assign owners. */
function sanitizeOwnerId<T extends object>(req: Request, payload: T): void {
  if (!payload || !('owner_id' in payload)) return;
  const role = String((req as AuthRequest).user?.role || '').toLowerCase();
  if (!OWNER_ASSIGN_ROLES.has(role)) delete (payload as Record<string, unknown>).owner_id;
}

/**
 * Build the subject line for the auto-spawned site_visit activity. Carries
 * the lead's display name so the timeline / activities list reads like
 * "Site visit — Rajesh Kumar" instead of a bare "Site visit". When the rep
 * ticks the "First visit" sub-option, the prefix flips to "First visit"
 * to distinguish the rep's first physical meeting from later visits.
 */
function buildSiteVisitSubject(
  lead: { first_name?: string | null; last_name?: string | null; email?: string | null; phone?: string | null; company?: string | null; custom_fields?: Record<string, unknown> | null } | null | undefined,
): string {
  // "First Site Visit" vs "Site visit" is driven by any custom field on
  // the lead whose key matches /first.*visit|first.*site/i and carries a
  // truthy value (checkbox ticked, date populated, free-text non-empty).
  // Admins name the field differently per tenant — `first_visit_date`,
  // `first_site_visit`, `is_first_visit` etc — so we match the SHAPE of
  // the key rather than a single hardcoded one.
  const cf = lead?.custom_fields ?? {};
  const isFirst = Object.entries(cf).some(([key, val]) => {
    const k = String(key).toLowerCase();
    if (!/first/.test(k) || !/(visit|site)/.test(k)) return false;
    if (val === true) return true;
    if (typeof val === 'string' && val.trim() !== '') return true;
    if (typeof val === 'number' && val !== 0) return true;
    return false;
  });
  const prefix = isFirst ? 'First Site Visit' : 'Site visit';
  if (!lead) return prefix;
  const name = [lead.first_name, lead.last_name].filter(Boolean).join(' ').trim()
    || lead.company || lead.email || lead.phone || '';
  return name ? `${prefix} — ${name}` : prefix;
}

/**
 * Normalise an activity payload to the actual `crm_activities` columns.
 * The dashboard edit modal sends `description`, but the table's note column is
 * `body` — writing `description` straight through made every edit fail with
 * "column description does not exist". Fold `description` into `body`.
 * (`outcome` IS a real column now, so it's left to pass through.)
 */
/**
 * Look up the linked record (lead → contact → account → deal, in that
 * order) and return its `client_id`. Used by the activity POST so the
 * activity inherits its parent's tenant scope instead of the request's
 * X-Client-Id header — that header can be wrong (e.g. NBA suggestions
 * triggered while the picker is on a different client) and would
 * otherwise scribble cross-tenant activities. Returns null when none
 * of the linked-id fields are present or none of the lookups hit.
 */
async function resolveLinkedClientId(
  org_id: string,
  parsed: Record<string, unknown>,
): Promise<string | null> {
  const probes: Array<[string, string]> = [
    ['lead_id', 'crm_leads'],
    ['contact_id', 'crm_contacts'],
    ['account_id', 'crm_accounts'],
    ['deal_id', 'crm_deals'],
  ];
  for (const [key, table] of probes) {
    const id = parsed[key];
    if (typeof id !== 'string' || !UUID_RE.test(id)) continue;
    const { data } = await supabaseAdmin
      .from(table).select('client_id').eq('org_id', org_id).eq('id', id)
      .maybeSingle();
    const cid = (data as { client_id: string | null } | null)?.client_id;
    if (cid) return cid;
  }
  return null;
}

function normalizeActivityPayload(p: Record<string, unknown>): Record<string, unknown> {
  if ('description' in p) {
    if (p.body === undefined || p.body === null) p.body = (p as Record<string, unknown>).description;
    delete (p as Record<string, unknown>).description;
  }
  return p;
}

/**
 * Validate the activities ?owner_id= filter value. Returns the UUID when it's
 * a well-formed id (safe to interpolate into a PostgREST .or()), else null.
 * Used to filter activities by owner_id OR assigned_to.
 */
function activityOwnerFilter(v: unknown): string | null {
  return typeof v === 'string' && UUID_RE.test(v) ? v : null;
}

/**
 * Account filter for the activity list / summary / export (?account_id=). An activity belongs to a company when
 * it is logged against the account itself OR against one of that account's leads (a converted / linked lead), so
 * the filter returns both. Returns the PostgREST `.or()` expression, or null when no valid account was asked for.
 */
async function activityAccountOr(v: unknown, org: string): Promise<string | null> {
  if (typeof v !== 'string' || !UUID_RE.test(v)) return null;
  const { data } = await supabaseAdmin.from('crm_leads').select('id').eq('org_id', org).eq('account_id', v).is('deleted_at', null).limit(300);
  const ids = (data ?? []).map((r: { id: string }) => r.id).filter((id) => UUID_RE.test(id));
  return `account_id.eq.${v}${ids.length ? `,lead_id.in.(${ids.join(',')})` : ''}`;
}

// A uuid that can never match a real row — used to force an empty result when
// a location filter resolves to zero leads.
const NO_MATCH_UUID = '00000000-0000-0000-0000-000000000000';
const ACTIVITY_LOCATION_KEYS = ['city', 'state', 'district', 'block'] as const;
/**
 * crm_activities has no geo columns — it links to leads via lead_id. The
 * dashboard's global location filter (and the leads filters) send
 * city/state/district/block, so for activities we resolve the matching lead
 * ids first and let the caller filter activities by `lead_id IN (...)`.
 * Returns null when no location filter is present (no constraint), else the
 * list of matching lead ids (possibly empty → caller should show nothing).
 */
async function activityLocationLeadIds(
  query: Record<string, unknown>,
  org_id: string,
  scope: { id: string | null; strict: boolean },
): Promise<string[] | null> {
  const loc: Record<string, string> = {};
  for (const k of ACTIVITY_LOCATION_KEYS) {
    const v = query[k];
    if (typeof v === 'string' && v.trim()) loc[k] = v.trim();
  }
  if (Object.keys(loc).length === 0) return null;
  let lq = supabaseAdmin.from('crm_leads').select('id').eq('org_id', org_id).is('deleted_at', null);
  if (scope.id) {
    lq = scope.strict ? lq.eq('client_id', scope.id) : lq.or(`client_id.is.null,client_id.eq.${scope.id}`);
  }
  for (const [k, v] of Object.entries(loc)) lq = lq.eq(k, v);
  const { data, error } = await lq.limit(20000);
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  return (data ?? []).map((r: { id: string }) => r.id);
}

/**
 * Single-row access check for activities (GET / PATCH / DELETE
 * /activities/:id). Under hierarchy mode the caller is allowed any
 * activity whose owner_id OR assigned_to is in their subtree; under the
 * legacy mode the existing "own activities only" guard applies. Returns
 * a not-found error to throw if the caller may not touch the row,
 * else null. Using NOT_FOUND (rather than 403) preserves the existing
 * non-disclosure semantic — we don't tell unauthorised callers a row
 * exists.
 */
async function activityAccessError(req: AuthRequest, row: Record<string, unknown>): Promise<AppError | null> {
  const subtree = await hierarchy.maybeSubtreeOwnerIds(req);
  if (subtree) {
    const owner = row.owner_id as string | null;
    const assigned = row.assigned_to as string | null;
    const allowed = (owner && subtree.includes(owner)) || (assigned && subtree.includes(assigned));
    if (!allowed && !(await isCoAssigneeOfRow(req, row))) return new AppError(404, 'crm_activities not found', 'NOT_FOUND');
    return null;
  }
  const userScope = activityVisibilityScope(req);
  if (userScope) {
    if (row.owner_id !== userScope.user_id && row.assigned_to !== userScope.user_id
        && !(await isCoAssigneeOfRow(req, row))) {
      return new AppError(404, 'crm_activities not found', 'NOT_FOUND');
    }
  }
  return null;
}
/** Is the caller on this activity's assignee list? (connected-B2B only — false elsewhere.) */
async function isCoAssigneeOfRow(req: AuthRequest, row: Record<string, unknown>): Promise<boolean> {
  const uid = req.user?.id;
  if (!uid || typeof row.id !== 'string') return false;
  const cid = (row.client_id as string | null | undefined) ?? clientScope(req).id ?? null;
  return activityExtras.isCoAssignee(orgId(req), cid, row.id, [uid]);
}
function parse<S extends z.ZodTypeAny>(schema: S, payload: unknown): z.infer<S> {
  try { return schema.parse(payload); }
  catch (e) {
    if (e instanceof ZodError) {
      const issues = e.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ');
      throw new AppError(400, `Validation failed: ${issues}`, 'VALIDATION');
    }
    throw e;
  }
}

/**
 * Mount the co-owner (additional owners) endpoints on an entity router:
 *   GET  /:id/co-owners  → the record's co-owners (user_id + name)
 *   PUT  /:id/co-owners  → replace the co-owner set ({ user_ids: [...] })
 * The record keeps its single primary owner_id; these are the peers who also see it.
 */
function mountCoOwnerRoutes(router: express.Router, entity: recordOwners.OwnerEntity): void {
  router.get('/:id/co-owners', wrap(async (req, res) => {
    res.json(await recordOwners.listCoOwners(bridgeCtx(req), entity, req.params.id));
  }));
  router.put('/:id/co-owners', wrap(async (req, res) => {
    const body = parse(z.object({ user_ids: z.array(z.string().uuid()).max(50) }), req.body ?? {});
    res.json(await recordOwners.setCoOwners(bridgeCtx(req), entity, req.params.id, body.user_ids));
  }));
}

// ---------- LEADS ----------------------------------------------------

/**
 * Spark & Ray "Parent company" column: each lead's account maps up to a parent
 * group account (crm_accounts.parent_account_id). Stamp `parent_company` (the
 * parent's name) on each lead, batched — two small queries for the whole page,
 * only for leads that carry an account. Null when there is no account / parent.
 */
async function stampParentCompanyOnLeads(org_id: string, rows: Array<Record<string, unknown>>): Promise<void> {
  const accountIds = [...new Set(rows.map((l) => l.account_id).filter((v): v is string => typeof v === 'string' && !!v))];
  if (!accountIds.length) return;
  const { data: accounts } = await supabaseAdmin.from('crm_accounts')
    .select('id, parent_account_id').eq('org_id', org_id).in('id', accountIds);
  const parentIdByAccount = new Map<string, string>();
  for (const a of (accounts ?? []) as Array<{ id: string; parent_account_id: string | null }>) {
    if (a.parent_account_id) parentIdByAccount.set(a.id, a.parent_account_id);
  }
  const parentIds = [...new Set(parentIdByAccount.values())];
  const parentNameById = new Map<string, string | null>();
  if (parentIds.length) {
    const { data: parents } = await supabaseAdmin.from('crm_accounts')
      .select('id, name').eq('org_id', org_id).in('id', parentIds);
    for (const p of (parents ?? []) as Array<{ id: string; name: string | null }>) parentNameById.set(p.id, p.name ?? null);
  }
  for (const l of rows) {
    const accId = typeof l.account_id === 'string' ? l.account_id : null;
    const parentId = accId ? parentIdByAccount.get(accId) : undefined;
    l.parent_company = parentId ? (parentNameById.get(parentId) ?? null) : null;
  }
}

/**
 * Spark & Ray customer name: a structured lead links its customer contact(s) via
 * `crm_lead_contacts` — once the lead form moved to a contact lookup the lead row
 * itself carries no first/last name. Stamp `contact_name` (the primary / nodal
 * contact's name) on each lead, batched (two small queries for the whole page),
 * so the leads list and the activity entity picker can show *who* the lead is
 * for. Null when the lead has no linked contact; non-Spark tenants keep the name
 * on the lead row and have no links, so they are untouched.
 */
async function stampPrimaryContactOnLeads(org_id: string, rows: Array<Record<string, unknown>>): Promise<void> {
  const leadIds = [...new Set(rows.map((l) => l.id).filter((v): v is string => typeof v === 'string' && !!v))];
  if (!leadIds.length) return;
  const { data: links } = await supabaseAdmin.from('crm_lead_contacts')
    .select('lead_id, contact_id, is_primary, position')
    .eq('org_id', org_id).in('lead_id', leadIds).is('deleted_at', null)
    .order('is_primary', { ascending: false }).order('position', { ascending: true });
  // Rows are globally ordered primary-first then by position, so the first link
  // seen for a lead is its nodal contact.
  const contactIdByLead = new Map<string, string>();
  for (const r of (links ?? []) as Array<{ lead_id: string; contact_id: string | null }>) {
    if (r.contact_id && !contactIdByLead.has(r.lead_id)) contactIdByLead.set(r.lead_id, r.contact_id);
  }
  const contactIds = [...new Set(contactIdByLead.values())];
  if (!contactIds.length) return;
  const { data: contacts } = await supabaseAdmin.from('crm_contacts')
    .select('id, first_name, last_name').eq('org_id', org_id).in('id', contactIds);
  const nameById = new Map<string, string | null>();
  for (const c of (contacts ?? []) as Array<{ id: string; first_name: string | null; last_name: string | null }>) {
    const name = [c.first_name, c.last_name].filter(Boolean).join(' ').trim();
    nameById.set(c.id, name || null);
  }
  for (const l of rows) {
    const leadId = typeof l.id === 'string' ? l.id : null;
    const contactId = leadId ? contactIdByLead.get(leadId) : undefined;
    // Don't clobber a name the lead row already carries (non-Spark leads).
    if (l.contact_name == null) l.contact_name = contactId ? (nameById.get(contactId) ?? null) : null;
  }
}

const leads = express.Router();
leads.get('/', wrap(async (req, res) => {
  const scope = clientScope(req);
  // City geo-tag enforcement: pass the user's effective city set (role ∩
  // user) so listLeads can restrict by crm_leads.city. null = no scope.
  const effectiveCities = rbac.getEffectiveCityNames((req as AuthRequest).user);
  // Hierarchy-RBAC scope: when the caller's client has opted in
  // (clients.settings.uses_hierarchy_rbac === true), restrict the
  // visible owners to the caller's subtree via users.supervisor_id.
  // Every existing client keeps the flag off and skips this branch
  // entirely, so behaviour is unchanged for Tata Tiscon today.
  let visibleOwnerIds: string[] | null = null;
  const hierOn = await hierarchy.useHierarchyRbac(req as AuthRequest);
  if (hierOn) {
    visibleOwnerIds = await hierarchy.subtreeUserIds(req as AuthRequest);
  }
  // A rep always sees their own leads (selfOwnerId) even when the lead's
  // city is outside their scope or absent. City-less leads (the bulk of the
  // book: imported / web-form leads carry no geo tag) must not be hidden by
  // the city filter — they're governed by the owner/hierarchy scope instead.
  // So include them when the caller is a tenant-wide admin (data_scope='all')
  // OR when hierarchy RBAC is active (the owner-subtree filter already bounds
  // exposure, so a manager sees the null-city leads owned by their team
  // rather than losing ~85% of them). Non-hierarchy city-restricted users are
  // unchanged.
  const me = (req as AuthRequest).user;
  const selfOwnerId = me?.id ?? null;
  // Telecaller: a phone agent works ONLY their personal queue — the leads admin
  // assigned to them — regardless of whether the client opted into hierarchy
  // RBAC. Force the owner scope to self so they never see another agent's or a
  // field rep's leads. (Existing own/team/admin users are unaffected.)
  const isTelecaller = telecaller.isTelecaller(me);
  if (isTelecaller) {
    visibleOwnerIds = selfOwnerId ? [selfOwnerId] : [];
  }
  const includeNullCity = (me?.org_role_data_scope ?? 'all') === 'all' || hierOn || isTelecaller;
  // Own-scope callers are strictly own-only: they see ONLY leads where
  // owner_id = self (plus their hierarchy subtree if applicable). City
  // allocation does NOT broaden visibility — a new rep lands on an empty
  // list until leads are assigned to them. Covers a frontline Consumer
  // Champion (all tenants) and, on non-default projects, every
  // data_scope='own' designation; a team/all-scope manager is NOT own-only.
  const ownOnly = leadsOwnOnly(req, me);
  // Co-owned leads widen a scoped list so a co-owner sees them too (skipped when the caller already
  // sees every lead: no owner scope and not own-only).
  const coOwnedIds = (visibleOwnerIds === null && !ownOnly)
    ? undefined
    : await recordOwners.coOwnedEntityIds(orgId(req), selfOwnerId, 'lead');
  // Return both the page and the matching total so the UI can render
  // real pagination ("Page 2 of 47") and a jump control. `data` is the
  // existing array shape every legacy caller expects; `pagination` is
  // additive — old callers ignore it.
  const { rows, total, page, limit } = await leadsSvc.listLeadsWithCount(
    orgId(req), req.query, scope.id, { strictClient: scope.strict, effectiveCities, visibleOwnerIds, selfOwnerId, includeNullCity, ownOnly, coOwnedIds }
  );
  // Owner UUIDs → owner_name; source UUIDs → source_name; created_by
  // UUIDs → created_by_name. The created_by stamp lets the leads list
  // surface "Uploaded by" without the FE having to resolve user names
  // itself.
  // Imported leads display "Kinematic Admin" as the uploader (relabel only —
  // created_by in the DB still points at the real importer for audit). Keys
  // off source_name, so stampSourceNames must run first.
  const stamped = relabelImportedUploader(await stampCreatedByNames(
    (await stampSourceNames(await stampOwnerNames(rows))) as unknown as Array<Record<string, unknown> & { source_name?: string | null; created_by?: string | null; created_by_name?: string | null }>
  ));
  // Spark & Ray: the parent company (account → parent group) for the leads-list column,
  // and the primary (nodal) customer contact's name so the list / activity picker show who.
  await Promise.all([
    stampParentCompanyOnLeads(orgId(req), stamped as unknown as Array<Record<string, unknown>>),
    stampPrimaryContactOnLeads(orgId(req), stamped as unknown as Array<Record<string, unknown>>),
  ]);
  res.json({
    success: true,
    data: stamped,
    pagination: {
      total, page, limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      hasNext: page * limit < total,
      hasPrev: page > 1,
    },
  });
}));
// Number the leads that have no lead number yet (connected-B2B clients only). Admin-only. `dry_run` (default true)
// only counts. Registered before every `/leads/:id…` route.
leads.post('/ref-numbers/backfill', wrap(async (req, res) => {
  const body = parse(v.leadRefBackfillSchema, req.body ?? {});
  const data = await leadRefBackfill.backfillLeadRefs({
    orgId: orgId(req), clientId: clientScope(req).id, user: (req as AuthRequest).user,
    dryRun: body.dry_run ?? true, limit: body.limit ?? leadRefBackfill.DEFAULT_LIMIT,
  });
  if (!data.dry_run && data.processed > 0) {
    await audit(req as AuthRequest, 'lead.ref_backfill', 'crm_leads', null, null, null,
      { processed: data.processed, remaining: data.remaining, total_missing: data.total_missing });
  }
  res.json({ success: true, data });
}));
leads.post('/', idempotency, wrap(async (req, res) => {
  const parsed = parse(v.leadCreateSchema, req.body);
  // Tata Tiscon "Also log as Site Visit" checkbox — pop the meta flag
  // off before the lead insert (it's not a column on crm_leads), use it
  // after to spawn a sibling crm_activities row.
  const autoLogSiteVisit = parsed._auto_log_site_visit === true;
  // `contacts` and `account_id` are B2B capture inputs, NOT crm_leads columns —
  // pop them before the insert and resolve them into the CRM graph afterwards.
  // B2B structured-capture inputs that are NOT crm_leads columns — pop them before
  // the insert and resolve them into the CRM graph afterwards (applyLeadStructure).
  // requirement / department / site_id stay in `rest`: they ARE columns.
  const { _auto_log_site_visit: _drop, _site_visit_first: _drop2, _consent: consentInput, schedule_visit: scheduleVisit,
          contacts: leadContacts, account_id: leadAccountId,
          group: leadGroup, group_id: leadGroupId, location: leadLocation, location_id: leadLocationId,
          location_city: leadLocationCity, location_state: leadLocationState, plant: leadPlant,
          product_lines: leadProductLines, lead_contacts: leadContactLinks, ...rest } = parsed;
  // client_id is the tenant boundary — always derive it server-side from the
  // caller's scope (which honours a super-admin's X-Client-Id header), never from
  // the request body. See SECURITY_AUDIT_2026-07.md finding H-2.
  const payload: Record<string, unknown> = { ...rest, client_id: clientId(req) };
  // City fallback: when the form omits city (e.g. Tata tenants that
  // hide the City field on Settings → Custom Fields), auto-stamp it
  // from the rep's assigned cities. Champions / ASOs are always
  // pinned to a single city, so this lands the right value with zero
  // friction. Without it, every Tata lead submission 400'd with
  // "Validation failed: city: Required" after the admin hid the field.
  if (!payload.city) {
    const assigned = (req as AuthRequest).user?.assigned_city_names ?? [];
    if (assigned.length > 0) {
      payload.city = assigned[0];
    }
  }
  // Honour admin-configured "required" toggles for built-in fields. Mobile
  // clients don't yet read field_overrides client-side, so without this
  // guard a Tata admin marking Primary Mobile required would still let the
  // Android/iOS apps POST a phoneless lead.
  await enforceLeadRequiredFields(orgId(req), payload.client_id as string | null ?? null, payload, 'create');
  // Data minimisation: never store built-in fields the admin has hidden.
  await stripHiddenLeadFields(orgId(req), payload.client_id as string | null ?? null, payload);
  // owner_assignment = 'admin_only': a non-admin's owner_id is ignored (the lead gets the default owner).
  await ownerAssign.dropOwnerUnlessAllowed(crmActor(req), payload);
  sanitizeOwnerId(req, payload); // reps can't self-assign an arbitrary owner (H-2)

  // DPDP §6 consent: optionally HARD-GATE creation on affirmative consent (a
  // per-tenant setting; default record-only). The notice is shown client-side.
  // Hiding the "Data Collection & Consent" block (field override `lead.data_consent`,
  // optionally @b2b / @b2c) only removes it from the forms: it does NOT lift this gate.
  // A client with consent.lead_pii.required = true that also hides the block would have every
  // create refused with CONSENT_REQUIRED — keeping the two settings consistent is the admin's job.
  if (await leadConsentRequired(orgId(req), payload.client_id as string | null ?? null)) {
    if (!consentInput || consentInput.consented !== true) {
      throw new AppError(400, 'Consent to collect the lead\'s personal data is required', 'CONSENT_REQUIRED');
    }
  }

  // enforceRequired: this is the interactive create path (dashboard + mobile
  // lead form), so a required *custom* field left blank must be rejected —
  // mirroring enforceLeadRequiredFields above for built-ins. Inbound webhooks /
  // CSV imports / KINI call createLead without this flag and still capture
  // partial leads.
  //
  // EXCEPTION — walk-in "Not Purchased" quick-capture (reception's minimal
  // intake, shared by the Android + web walk-in forms). It deliberately
  // collects only name / phone / visit details, NOT the full sales-lead field
  // set. A client admin can mark lead custom fields required for the MAIN lead
  // form (e.g. Rajkamal marks "Approx. Budget" and "Area / Locality" required);
  // enforcing those here 400'd every walk-in save ("Couldn't save the lead").
  // So skip required-*custom*-field enforcement for walk-in captures. Built-in
  // required fields (name / phone) are still enforced above via
  // enforceLeadRequiredFields, and custom-field *type* coercion still runs.
  // Detected off the capture contract the clients share: custom_fields.campaign
  // === 'Walk-in' (with purchase_status 'not_purchased' as a fallback marker).
  const walkInCapture = isWalkInCapture(payload.custom_fields);
  const lead = await leadsSvc.createLead({
    org_id: orgId(req),
    user_id: userId(req),
    payload,
    enforceRequired: !walkInCapture,
  });

  // Record the consent event against the new lead in the crm_consents ledger
  // (who/when/how/purpose), so consent is demonstrable — best-effort: a ledger
  // write must never fail the create.
  if (consentInput && lead?.id) {
    try {
      await consentSvc.recordConsent(
        { orgId: orgId(req), clientId: payload.client_id as string | null ?? null },
        {
          subjectType: 'lead',
          subjectId: lead.id,
          purpose: 'lead_pii',
          consented: consentInput.consented,
          method: consentInput.method ?? 'web_form',
          source: consentInput.source ?? 'lead_create',
          noticeVersion: consentInput.notice_version ?? null,
          actorUserId: userId(req) ?? null,
        },
      );
    } catch (e) {
      console.warn(`[consent] recordConsent on lead create failed: ${(e as Error).message}`);
    }
  }

  // Itemise WhatsApp / marketing opt-in in the ledger when the form captured
  // them (the whatsapp_consent / marketing_consent columns are persisted by
  // createLead; the ledger keeps the demonstrable, withdrawable record per
  // DPDP §6, and the auto-WhatsApp reply can gate on it). Best-effort.
  if (lead?.id) {
    const method = consentInput?.method ?? 'in_app';
    const source = consentInput?.source ?? 'lead_create';
    const notice = consentInput?.notice_version ?? null;
    const extraPurposes: Array<[unknown, string]> = [
      [payload.whatsapp_consent, 'whatsapp'],
      [payload.marketing_consent, 'marketing'],
    ];
    for (const [flag, purpose] of extraPurposes) {
      if (flag === true) {
        try {
          await consentSvc.recordConsent(
            { orgId: orgId(req), clientId: payload.client_id as string | null ?? null },
            { subjectType: 'lead', subjectId: lead.id, purpose, consented: true, method, source, noticeVersion: notice, actorUserId: userId(req) ?? null },
          );
        } catch (e) {
          console.warn(`[consent] recordConsent (${purpose}) on lead create failed: ${(e as Error).message}`);
        }
      }
    }
  }

  // Auto-log site visit: the previous version inserted a completed
  // site_visit activity behind the rep's back. The user asked us to
  // back that out — they want to land on the activity create screen
  // with the fields pre-selected (Meeting / Site Visit) so the rep can
  // attach notes / outcome before saving. Now the backend just echoes
  // the flag back in the response so the mobile / web client knows to
  // open the compose screen pre-filled.
  const autoLogResponse = autoLogSiteVisit && lead?.id
    ? { auto_log_site_visit_prefill: { lead_id: lead.id, subject: buildSiteVisitSubject(lead), type: 'meeting' } }
    : {};

  // "Schedule Visit" from the lead form: create the planned activity (the reminder
  // service notifies the rep ~30 min before). The lead already exists, so a failure
  // here must not fail the create — report it and let the app tell the rep.
  let scheduledVisitResponse: Record<string, unknown> = {};
  if (scheduleVisit && lead?.id) {
    try {
      const visit = await scheduledVisitSvc.createScheduledVisit({
        org_id: orgId(req), user_id: userId(req), lead: lead as unknown as Record<string, unknown>, visit: scheduleVisit as scheduledVisitSvc.ScheduleVisitInput,
      });
      scheduledVisitResponse = { scheduled_visit: visit };
    } catch (e) {
      console.warn(`[schedule_visit] could not create the visit for lead ${lead.id}: ${(e as Error).message}`);
      scheduledVisitResponse = { scheduled_visit_error: 'The lead was saved, but the visit could not be scheduled. Add it from Activities.' };
    }
  }

  // "Follow-up date" from the lead form (custom field `next_follow_up_date`):
  // spawn a planned activity due 09:00 IST on that day so the owner is reminded
  // that morning to visit the lead. Best-effort — the lead already exists, so a
  // reminder failure must not fail the create.
  let followUpResponse: Record<string, unknown> = {};
  if (lead?.id) {
    try {
      const followUp = await leadFollowUpSvc.createFollowUpReminder({
        org_id: orgId(req), user_id: userId(req), lead: lead as unknown as Record<string, unknown>,
      });
      if (followUp) followUpResponse = { follow_up_reminder: followUp };
    } catch (e) {
      console.warn(`[follow_up] could not schedule the follow-up for lead ${lead.id}: ${(e as Error).message}`);
    }
    // Universal next_follow_up_at (every tenant, not just the BMW custom field
    // above) — creates the linked reminder activity when the create payload set one.
    void leadFollowUpSvc.syncNextFollowUpReminder({
      org_id: orgId(req), user_id: userId(req), lead: lead as unknown as Record<string, unknown>, previousDueAt: null,
    });
  }

  // B2B (Spark & Ray): the lead's company becomes a CRM account and the logged
  // contacts-with-requirements are resolved against it + the lead. Best-effort —
  // the lead already exists, so a linking failure must not fail the create.
  let b2bResponse: Record<string, unknown> = {};
  const leadClientId = String(payload.client_id ?? '').toLowerCase();
  const hasCompany = String(payload.company ?? '').trim().length > 0;
  if (lead?.id && B2B_LEAD_CLIENT_IDS.has(leadClientId) && (hasCompany || leadAccountId)) {
    try {
      const structured = await visitBridge.applyLeadStructure(bridgeCtx(req), {
        lead_id: lead.id,
        account_id: (leadAccountId as string | undefined) ?? null,
        company: payload.company as string | null ?? null,
        industry: payload.industry as string | null ?? null,
        owner_id: (payload.owner_id as string | null) ?? userId(req) ?? null,
        person_name: [payload.first_name, payload.last_name].map((s) => String(s ?? '').trim()).filter(Boolean).join(' ') || null,
        group_id: (leadGroupId as string | undefined) ?? null,
        group: (leadGroup as string | undefined) ?? null,
        location_id: (leadLocationId as string | undefined) ?? null,
        location: (leadLocation as string | undefined) ?? null,
        location_city: (leadLocationCity as string | undefined) ?? null,
        location_state: (leadLocationState as string | undefined) ?? null,
        plant: (leadPlant as string | undefined) ?? null,
        site_id: (payload.site_id as string | undefined) ?? null,
        department: (payload.department as string | undefined) ?? null,
        requirement: (payload.requirement as string | undefined) ?? null,
        contacts: (leadContacts as visitBridge.ContactInput[] | undefined) ?? [],
        product_lines: (leadProductLines as visitBridge.LeadProductLineInput[] | undefined) ?? [],
        lead_contacts: leadContactLinks as visitBridge.LeadContactLink[] | undefined,
      });
      b2bResponse = { account_id: structured.account_id, group_id: structured.group_id, site_id: structured.site_id, contact_ids: structured.contact_ids, display_name: structured.display_name };
    } catch (e) {
      console.warn(`[b2b_lead] could not apply lead structure for lead ${lead.id}: ${(e as Error).message}`);
    }
  }

  // Fire-and-forget — see webhooks.service.ts's docstring on why this never
  // blocks or can fail the response.
  void devWebhooks.dispatch(orgId(req), (lead as { client_id?: string | null }).client_id ?? null, 'lead.created', lead as unknown as Record<string, unknown>);
  res.status(201).json({ ...await stampSourceName(await stampOwnerName(lead)), ...autoLogResponse, ...scheduledVisitResponse, ...followUpResponse, ...b2bResponse });
}));
// Approve / reject a pending lead. Restricted to managers — a supervisor/admin
// role, or any user with HR-module access (matches "notify the manager or a
// person with HR access"). Notifies the rep who captured the lead.
leads.post('/:id/approval', wrap(async (req, res) => {
  const u = (req as unknown as { user?: { role?: string; enabled_modules?: string[]; permissions?: string[] } }).user || {};
  const role = (u.role ?? '').toLowerCase();
  const CAN_DECIDE = ['admin', 'super_admin', 'main_admin', 'org_admin', 'sub_admin', 'client', 'master_admin', 'supervisor', 'manager', 'team_lead', 'asm', 'rsm'];
  const hasHr = !!u.enabled_modules?.includes('hr') || !!u.permissions?.includes('hr');
  if (!CAN_DECIDE.includes(role) && !hasHr) {
    return res.status(403).json({ success: false, error: 'Only a manager can approve or reject leads.' });
  }
  const decision = req.body?.decision === 'rejected' ? 'rejected' : 'approved';
  const note = typeof req.body?.note === 'string' ? req.body.note : undefined;
  const updated = await leadsSvc.decideLeadApproval(orgId(req), userId(req) as string, req.params.id, decision, note);
  return res.json({ success: true, data: updated });
}));
// CSV export — same filters as the list endpoint (status, owner, source,
// state/city/district/block, score_gte, q, from, to, etc.) but caps at
// 10k rows server-side and streams a real CSV file. Auth + tenant cap +
// city scope all apply via the same listLeads path; bots can't pull more
// than the user themselves can see.
leads.get('/export', wrap(async (req, res) => {
  const scope = clientScope(req);
  const effectiveCities = rbac.getEffectiveCityNames((req as AuthRequest).user);
  // Same hierarchy-RBAC guard as the list endpoint above. Without this,
  // a user could pull rows via /export that they can't see in the UI.
  let visibleOwnerIds: string[] | null = null;
  const hierOn = await hierarchy.useHierarchyRbac(req as AuthRequest);
  if (hierOn) {
    visibleOwnerIds = await hierarchy.subtreeUserIds(req as AuthRequest);
  }
  // Mirror the list endpoint's visibility so /export never returns more (or
  // fewer) rows than the UI shows: own leads always, and city-less leads for
  // tenant-wide admins or whenever hierarchy RBAC bounds exposure by owner.
  const me = (req as AuthRequest).user;
  const selfOwnerId = me?.id ?? null;
  // Telecaller: a phone agent works ONLY their personal queue — the leads admin
  // assigned to them — regardless of whether the client opted into hierarchy
  // RBAC. Force the owner scope to self so they never see another agent's or a
  // field rep's leads. (Existing own/team/admin users are unaffected.)
  const isTelecaller = telecaller.isTelecaller(me);
  if (isTelecaller) {
    visibleOwnerIds = selfOwnerId ? [selfOwnerId] : [];
  }
  const includeNullCity = (me?.org_role_data_scope ?? 'all') === 'all' || hierOn || isTelecaller;
  // Mirror the list endpoint's own-scope rule so /export never returns rows the
  // UI hides (own-only for a frontline Champion anywhere, and for any
  // data_scope='own' designation on a non-default project).
  const ownOnly = leadsOwnOnly(req, me);
  // Force a high per-page cap; listLeads internally clamps to 200 so we
  // page through up to 10000 in 200-row chunks. Keeps memory + DB load
  // bounded.
  const PAGE = 200;
  const MAX  = 10000;
  const rows: any[] = [];
  for (let page = 1; rows.length < MAX; page++) {
    const chunk = await leadsSvc.listLeads(
      orgId(req),
      { ...req.query, limit: PAGE, page },
      scope.id,
      { strictClient: scope.strict, effectiveCities, visibleOwnerIds, selfOwnerId, includeNullCity, ownOnly },
    );
    rows.push(...chunk);
    if (chunk.length < PAGE) break;
  }
  const stamped = await stampOwnerNames(rows.slice(0, MAX));
  // Resolve source UUIDs → names in one round-trip so the CSV reads
  // "Acme Web Form" instead of an opaque a1b2c3d4-… UUID. Mirrors the
  // owner-name decoration in stampOwnerNames.
  const sourceIds = Array.from(new Set(stamped.map((r: any) => r.source_id).filter(Boolean))) as string[];
  const sourceNameById = new Map<string, string>();
  if (sourceIds.length) {
    const { data: srcs } = await supabaseAdmin
      .from('crm_lead_sources')
      .select('id, name')
      .in('id', sourceIds);
    for (const s of srcs ?? []) sourceNameById.set((s as any).id, (s as any).name as string);
  }
  const enrichedBase = stamped.map((r: any) => ({
    ...r,
    source_name: r.source_id ? (sourceNameById.get(r.source_id) ?? '') : '',
  }));

  // Hydrate the latest_update_by UUID into a display name + pull the full
  // updates timeline (latest-first) so the CSV carries the conversation
  // history each lead carries inside the dashboard. Capped at the last
  // 20 updates per lead in the joined cell so big rows stay manageable;
  // anything more is rare in practice.
  const leadIds = enrichedBase.map((r: any) => r.id).filter(Boolean) as string[];
  const updaterIds = Array.from(new Set(enrichedBase.map((r: any) => r.latest_update_by).filter(Boolean))) as string[];
  const updaterNameById = new Map<string, string>();
  if (updaterIds.length) {
    const { data: us } = await supabaseAdmin
      .from('users').select('id, name, email').in('id', updaterIds);
    for (const u of us ?? []) {
      updaterNameById.set((u as any).id, ((u as any).name as string) || ((u as any).email as string) || '');
    }
  }
  const updatesByLead = new Map<string, Array<{ created_at: string; body: string; author: string }>>();
  if (leadIds.length) {
    // Fetch the updates timeline in batches of 200 lead ids. A single
    // `.in('lead_id', …)` over EVERY exported lead builds a 60-160 KB request
    // URL that exceeds the Supabase/Kong URI-length limit and hangs the whole
    // export for large tenants (the list view sidesteps this via the
    // denormalised latest_update columns). Each lead's updates live entirely
    // within one batch, so per-lead latest-first ordering is preserved without
    // a cross-batch sort; the per-lead cap of 20 is applied below.
    const us: Array<{ lead_id: string; body: string; created_at: string; author_id: string | null }> = [];
    for (const batch of chunk(leadIds, 200)) {
      const { data } = await supabaseAdmin
        .from('crm_lead_updates')
        .select('lead_id, body, created_at, author_id')
        .in('lead_id', batch)
        .order('created_at', { ascending: false })
        .limit(20 * batch.length);
      if (data) us.push(...(data as any[]));
    }
    const authorIds = Array.from(new Set(us.map((u) => u.author_id).filter(Boolean))) as string[];
    const authorNameById = new Map<string, string>();
    if (authorIds.length) {
      const { data: au } = await supabaseAdmin.from('users').select('id, name, email').in('id', authorIds);
      for (const a of au ?? []) {
        authorNameById.set((a as any).id, ((a as any).name as string) || ((a as any).email as string) || '');
      }
    }
    for (const u of us) {
      if (!updatesByLead.has(u.lead_id)) updatesByLead.set(u.lead_id, []);
      const list = updatesByLead.get(u.lead_id)!;
      if (list.length >= 20) continue;
      list.push({
        created_at: u.created_at,
        body: u.body,
        author: u.author_id ? (authorNameById.get(u.author_id) ?? '') : '',
      });
    }
  }

  // Pull the tenant's admin-defined lead custom fields and flatten each
  // row.custom_fields[field_key] onto a `custom__<key>` synthetic column
  // so the CSV writer below picks them up via the same `r[col.key]` lookup
  // as the built-in columns. Auto-includes every new field the admin adds.
  const customCols = await listCustomFieldColumns(orgId(req), 'lead');
  const enrichedHydrated = enrichedBase.map((r: any) => ({
    ...r,
    latest_update_by_name: r.latest_update_by ? (updaterNameById.get(r.latest_update_by) ?? '') : '',
    updates_history: (updatesByLead.get(r.id) ?? [])
      .map((u) => `${u.created_at.slice(0, 16).replace('T', ' ')} ${u.author ? `[${u.author}]` : ''} ${u.body}`)
      .join(' | '),
  }));
  // Resolve every lookup custom-field UUID → display label so columns
  // like "Dealer" / "Block" / "Product" read as names instead of opaque
  // UUIDs. Inline `{id,label}` writes are picked up for free; bare UUID
  // strings (legacy + import paths) get hydrated via lookupLabels.
  const lookupLabels = await resolveLookupLabels(enrichedHydrated as any[], customCols);
  const enriched = stampCustomFieldValues(enrichedHydrated as any[], customCols, lookupLabels);

  // Auto-discover the column set from the sample row so any column added
  // by a future migration appears in the next CSV pull without a code
  // change. exportColumns.helper applies an exclude list (UUIDs, hashes,
  // internal jsonb, soft-delete markers) and a preferred ordering.
  // We prepend the raw lead id as a leading "Lead ID" column — it's the
  // exact match key for the bulk coordinate upload (Leads → export → add
  // lat/long → re-upload). discoverExportColumns excludes UUIDs by design,
  // so we add it explicitly here rather than un-excluding it globally
  // (which would leak/mislabel ids in deal/contact/account exports).
  // "Lead Type" (after Status) is placed explicitly, not auto-discovered. (The retired "Lead No" / ref_no column is
  // no longer emitted.)
  const cols: Array<{ key: string; label: string }> = enriched.length > 0
    ? withLeadTypeColumn(
        [{ key: 'id', label: 'Lead ID' }, ...discoverExportColumns(enriched[0] as Record<string, unknown>)],
        enriched as Array<Record<string, unknown>>,
      )
    : [];
  const escape = (v: unknown): string => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    // RFC 4180 — wrap in quotes if it contains comma, quote, or newline.
    // Double up internal quotes.
    if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  const header = cols.map((c) => c.label).join(',');
  const body = enriched.map((r: any) =>
    cols.map((c) => escape((r as Record<string, unknown>)[c.key])).join(',')
  ).join('\n');
  const csv = `${header}\n${body}\n`;
  const filename = `leads-${new Date().toISOString().slice(0, 10)}.csv`;
  // Accountability: record the bulk PII export (who, how many rows). PR-8.
  await logDsar(req, 'crm.export.leads', null, { exported_rows: enriched.length, format: 'csv' });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(csv);
}));

// ── SRS / Tata Tiscon field report ───────────────────────────────────────────
// Fixed 14-column CSV (the SRS "Format" the client shared): consumer lead + its
// Tata custom fields + the converted deal. Scoped like /export (an Area Sales
// Officer with data_scope='own' pulls only their own leads; a CRM Admin with
// 'all' pulls the whole tenant) and additionally restricted to those two org
// roles, since it is their operational report.
// ───────────────────────────────────────────────────────────────────────
// Steel-dealer CSV reports (SRS / Tata Tiscon + BMW, and any future tenant
// configured with the same lead / activity schema). These are tenant-
// AGNOSTIC: every value is keyed off custom_fields field_keys (block /
// dealer / brand / ring_test / dealer_name / …) or plain columns — never a
// hard-coded org id — so both dealer tenants get all four reports for free.
// All four gate on the same designations as the original SRS lead export.
// ───────────────────────────────────────────────────────────────────────
// Consumer Champion Manager is a team-scope designation (org_roles
// data_scope='team') that supervises a pod of Consumer Champions. It is
// admitted here so the manager can pull the same reports for their team;
// the data itself is already bounded to their role-tree subtree by
// fetchScopedReportLeads / activityReportOwnerIds (hierarchy RBAC), so a
// manager only ever sees their own champions, never the whole tenant.
const SRS_REPORT_ROLES = ['Area Sales Officer', 'CRM Admin', 'Consumer Champion Manager'];

// Role gate. Returns true when the caller may run the report; otherwise it
// writes the 403 and returns false so the handler can bail immediately.
function srsReportAllowed(req: Request, res: Response): boolean {
  const role = ((req as AuthRequest).user?.org_role_name ?? '').trim();
  if (!SRS_REPORT_ROLES.includes(role)) {
    res.status(403).json({ success: false, error: 'This report is available to the Area Sales Officer, CRM Admin and Consumer Champion Manager roles only.' });
    return false;
  }
  return true;
}

// CSV cell escape — identical rule to the inline escape() the other export
// handlers use (quote when the value carries a comma / quote / newline).
function csvEscape(v: unknown): string {
  if (v === null || v === undefined) return '';
  const s = String(v);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}
const csvDateOnly = (v: unknown): string => (v ? String(v).slice(0, 10) : '');

// Shared report emitter. Default → downloadable CSV (`<header>\n<rows>\n`,
// filename `<base>-YYYY-MM-DD.csv`). With `?format=json` → structured JSON
// `{ columns, rows, count }` so the dashboard can "Run" a report and show the
// data inline without downloading. Both paths reuse the exact same cols/rows.
function sendReportCsv<T>(req: Request, res: Response, base: string, cols: Array<{ label: string; get: (r: T) => unknown }>, rows: T[]): void {
  const columns = cols.map((c) => c.label);
  if (String((req.query as Record<string, unknown>).format ?? '') === 'json') {
    const data = rows.map((r) => cols.map((c) => {
      const v = c.get(r);
      return v === undefined ? '' : v;
    }));
    res.json({ success: true, data: { columns, rows: data, count: rows.length } });
    return;
  }
  const header = columns.join(',');
  const body = rows.map((r) => cols.map((c) => csvEscape(c.get(r))).join(',')).join('\n');
  const csv = `${header}\n${body}\n`;
  const filename = `${base}-${new Date().toISOString().slice(0, 10)}.csv`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(csv);
}

// Truthy test for the boolean-ish custom fields (ring_test / weighment_test):
// they persist as a real JSON boolean today but tolerate the 'Yes'/'true'/'1'
// string forms older / CSV-imported rows carry.
function isTruthyFlag(v: unknown): boolean {
  if (v === true) return true;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    return s === 'true' || s === 'yes' || s === 'y' || s === '1';
  }
  return false;
}
const yesNo = (v: unknown): string => (isTruthyFlag(v) ? 'Yes' : 'No');

// Extract the lookup UUID a custom-field jsonb value points at, whether it's
// a bare UUID string or the `{ id, label }` picker object. Non-UUID /
// label-only values return null (caller falls back to the inline label).
function lookupRefId(v: unknown): string | null {
  if (typeof v === 'string') return UUID_RE.test(v) ? v : null;
  if (v && typeof v === 'object') {
    const id = (v as { id?: unknown }).id;
    return typeof id === 'string' && UUID_RE.test(id) ? id : null;
  }
  return null;
}

// Batch users → display-name map (name, else email). Ids filtered to UUIDs.
async function userNameMap(ids: Array<string | null | undefined>): Promise<Map<string, string>> {
  const set = Array.from(new Set(ids.filter((id): id is string => !!id && UUID_RE.test(id))));
  const m = new Map<string, string>();
  if (!set.length) return m;
  const { data } = await supabaseAdmin.from('users').select('id, name, email').in('id', set);
  for (const u of (data ?? []) as any[]) m.set(u.id, (u.name as string) || (u.email as string) || '');
  return m;
}

// Paginated, fully-scoped lead fetch shared by the Lead Report and the Test
// Report. Same scope math as the original SRS export: client scope, effective
// city set, hierarchy subtree (when the client opted in), own-only for
// data_scope='own' designations. Returns rows already stamped with owner
// names and with custom_fields flattened onto custom__<key> (lookup UUIDs
// resolved to labels — so Block reads "Godda", Dealer reads the person name).
async function fetchScopedReportLeads(req: Request): Promise<any[]> {
  const me = (req as AuthRequest).user;
  const scope = clientScope(req);
  const effectiveCities = rbac.getEffectiveCityNames(me);
  let visibleOwnerIds: string[] | null = null;
  const hierOn = await hierarchy.useHierarchyRbac(req as AuthRequest);
  if (hierOn) visibleOwnerIds = await hierarchy.subtreeUserIds(req as AuthRequest);
  const selfOwnerId = me?.id ?? null;
  const dataScope = me?.org_role_data_scope ?? 'all';
  // ASO (own) → only their leads; CRM Admin (all) → everything.
  const isTelecaller = telecaller.isTelecaller(me);
  if (isTelecaller) visibleOwnerIds = selfOwnerId ? [selfOwnerId] : [];
  const ownOnly = dataScope === 'own' || isTelecaller;
  const includeNullCity = dataScope === 'all' || hierOn || isTelecaller;
  const PAGE = 200;
  const MAX = 10000;
  const rows: any[] = [];
  for (let page = 1; rows.length < MAX; page++) {
    const chunk = await leadsSvc.listLeads(
      orgId(req),
      { ...req.query, limit: PAGE, page },
      scope.id,
      { strictClient: scope.strict, effectiveCities, visibleOwnerIds, selfOwnerId, includeNullCity, ownOnly },
    );
    rows.push(...chunk);
    if (chunk.length < PAGE) break;
  }
  const leadRows = rows.slice(0, MAX);
  const stamped = await stampOwnerNames(leadRows);
  const customCols = await listCustomFieldColumns(orgId(req), 'lead');
  const lookupLabels = await resolveLookupLabels(stamped as any[], customCols);
  return stampCustomFieldValues(stamped as any[], customCols, lookupLabels);
}

// Lifetime visit / call counts per lead from crm_activities. supabase-js has
// no GROUP BY, so we pull (lead_id, type) for the lead set — chunked to keep
// the IN() list inside URL limits — and tally in memory. Visits = site_visit
// / meeting / visit; Calls = call; every other type (task, …) is ignored.
async function leadVisitCallCounts(org_id: string, leadIds: string[]): Promise<Map<string, { visits: number; calls: number }>> {
  const out = new Map<string, { visits: number; calls: number }>();
  const ids = leadIds.filter((id) => UUID_RE.test(id));
  const VISIT_TYPES = new Set(['site_visit', 'meeting', 'visit']);
  for (let i = 0; i < ids.length; i += 500) {
    const batch = ids.slice(i, i + 500);
    const { data } = await supabaseAdmin.from('crm_activities')
      .select('lead_id, type').eq('org_id', org_id).is('deleted_at', null).in('lead_id', batch);
    for (const a of (data ?? []) as any[]) {
      if (!a.lead_id) continue;
      const cur = out.get(a.lead_id) ?? { visits: 0, calls: 0 };
      const t = String(a.type ?? '').toLowerCase();
      if (t === 'call') cur.calls++;
      else if (VISIT_TYPES.has(t)) cur.visits++;
      out.set(a.lead_id, cur);
    }
  }
  return out;
}

// Owner-id scope for the two activity-based reports. Mirrors the lead scope:
//   data_scope 'own'  → just the caller
//   hierarchy RBAC on → the caller's role-tree subtree (null = tenant-wide
//                       role, i.e. no owner restriction)
//   otherwise ('all') → null (no owner restriction; client scope still binds)
async function activityReportOwnerIds(req: Request): Promise<string[] | null> {
  const me = (req as AuthRequest).user;
  if (await hierarchy.useHierarchyRbac(req as AuthRequest)) {
    return hierarchy.subtreeUserIds(req as AuthRequest);
  }
  const dataScope = me?.org_role_data_scope ?? 'all';
  if (dataScope === 'own') return me?.id ? [me.id] : [];
  return null;
}

// Paginated crm_activities fetch for the activity reports. Applies org +
// client scope, the owner-id scope from activityReportOwnerIds (matched on
// owner_id OR assigned_to), and an optional from/to window on
// coalesce(activity_date, created_at). Ordered by a stable (activity_date,id)
// key so range pagination never overlaps or skips. Capped at MAX rows.
async function fetchScopedReportActivities(req: Request, ownerIds: string[] | null): Promise<any[]> {
  const org_id = orgId(req);
  const scope = clientScope(req);
  const from = sanitiseDate(req.query.from);
  const to = sanitiseDate(req.query.to);
  const PAGE = 1000;
  const MAX = 10000;
  // Owner scope resolves to an empty set → the caller can see nothing.
  const ownerList = ownerIds === null ? null : ownerIds.filter((id) => UUID_RE.test(id));
  if (ownerList !== null && ownerList.length === 0) return [];
  const out: any[] = [];
  for (let offset = 0; out.length < MAX; offset += PAGE) {
    let q = supabaseAdmin.from('crm_activities')
      .select('id, type, subject, body, activity_date, created_at, lead_id, owner_id, assigned_to, custom_fields')
      .eq('org_id', org_id).is('deleted_at', null);
    if (scope.id) {
      q = scope.strict ? q.eq('client_id', scope.id) : q.or(`client_id.is.null,client_id.eq.${scope.id}`);
    }
    if (ownerList !== null) {
      const list = ownerList.join(',');
      q = q.or(`owner_id.in.(${list}),assigned_to.in.(${list})`);
    }
    // Range on coalesce(activity_date, created_at): activity_date carries the
    // canonical timestamp (populated for every row today), fall back to
    // created_at only for the rare NULL-activity_date row.
    if (from || to) {
      const lo = from ?? '0001-01-01';
      const hi = to ?? '9999-12-31';
      q = q.or([
        `and(activity_date.gte.${lo},activity_date.lte.${hi})`,
        `and(activity_date.is.null,created_at.gte.${lo},created_at.lte.${hi})`,
      ].join(','));
    }
    q = q.order('activity_date', { ascending: false, nullsFirst: false })
      .order('id', { ascending: true })
      .range(offset, offset + PAGE - 1);
    const { data, error } = await q;
    if (error) break;
    const chunk = (data ?? []) as any[];
    out.push(...chunk);
    if (chunk.length < PAGE) break;
  }
  return out.slice(0, MAX);
}

// ─── Report 1: Lead Report (the SRS lead export). ───────────────────────
leads.get('/export-srs-report', wrap(async (req, res) => {
  if (!srsReportAllowed(req, res)) return;
  const org_id = orgId(req);
  // stampSourceNames resolves source_id → source_name for the Lead Source col.
  const enriched = await stampSourceNames(await fetchScopedReportLeads(req));

  // Batch-join the converted deal for Deal Tonnage + Deal Amount.
  const dealIds = Array.from(new Set(enriched.map((r: any) => r.converted_deal_id).filter(Boolean))) as string[];
  const dealById = new Map<string, { amount: number | null; volumeKg: number | null }>();
  if (dealIds.length) {
    const { data: deals } = await supabaseAdmin
      .from('crm_deals').select('id, amount, custom_fields').in('id', dealIds);
    for (const d of (deals ?? []) as any[]) {
      const cf = (d.custom_fields ?? {}) as Record<string, unknown>;
      const vk = Number(cf.volume_kg);
      dealById.set(d.id, { amount: d.amount ?? null, volumeKg: Number.isFinite(vk) ? vk : null });
    }
  }

  // Lifetime Total Visits / Total Calls per lead.
  const vc = await leadVisitCallCounts(org_id, enriched.map((r: any) => r.id).filter(Boolean) as string[]);

  const cols: Array<{ label: string; get: (r: any) => unknown }> = [
    { label: 'Lead Name', get: (r) => [r.first_name, r.last_name].filter(Boolean).join(' ').trim() },
    { label: 'Phone Number', get: (r) => r.phone ?? '' },
    { label: 'Address', get: (r) => [r.address_line1, r.address_line2, r.city].filter(Boolean).join(', ') },
    // resolveLookupLabels turns block UUIDs into names; a handful of legacy
    // rows persisted the literal "[object Object]" — blank those.
    { label: 'Block', get: (r) => { const b = r['custom__block']; return (b == null || b === '[object Object]') ? '' : b; } },
    { label: 'City', get: (r) => r.city ?? '' },
    { label: 'Pincode', get: (r) => r.postal_code ?? '' },
    { label: 'Occupation', get: (r) => r['custom__conusmer_occupation'] ?? '' },
    { label: 'Area sq ft', get: (r) => r['custom__construction_area'] ?? '' },
    { label: 'Construction Stage', get: (r) => r['custom__construction_stage'] ?? '' },
    { label: 'Lead Source', get: (r) => r.source_name ?? '' },
    { label: 'Dealer Name', get: (r) => r['custom__dealer'] ?? '' },
    { label: 'Brand', get: (r) => r['custom__brand'] ?? '' },
    { label: 'Creation Date', get: (r) => csvDateOnly(r.created_at) },
    { label: 'Latest Activity Date', get: (r) => csvDateOnly(r.last_activity_at) },
    { label: 'Total Visits', get: (r) => { const c = vc.get(r.id); return c && c.visits ? c.visits : ''; } },
    { label: 'Total Calls', get: (r) => { const c = vc.get(r.id); return c && c.calls ? c.calls : ''; } },
    { label: 'Estimated Qty', get: (r) => r['custom__estimated_tonnage'] ?? '' },
    { label: 'Deal Tonnage', get: (r) => {
        const d = r.converted_deal_id ? dealById.get(r.converted_deal_id) : undefined;
        return d && d.volumeKg != null ? Math.round((d.volumeKg / 1000) * 100) / 100 : '';
      } },
    { label: 'Deal Amount', get: (r) => {
        const d = r.converted_deal_id ? dealById.get(r.converted_deal_id) : undefined;
        return d && d.amount != null ? d.amount : '';
      } },
    { label: 'Owner Name', get: (r) => r.owner_name ?? '' },
  ];
  sendReportCsv(req, res, 'srs-lead-report', cols, enriched as any[]);
}));

// ─── Report 3: Test Report (Ring / Weighment test leads). ───────────────
// Same scoped lead fetch as the Lead Report, filtered to leads that have a
// truthy ring_test OR weighment_test flag.
leads.get('/export-test-report', wrap(async (req, res) => {
  if (!srsReportAllowed(req, res)) return;
  const enriched = (await fetchScopedReportLeads(req)).filter((r: any) => {
    const cf = (r.custom_fields ?? {}) as Record<string, unknown>;
    return isTruthyFlag(cf.ring_test) || isTruthyFlag(cf.weighment_test);
  });
  const cols: Array<{ label: string; get: (r: any) => unknown }> = [
    { label: 'Owner Name', get: (r) => r.owner_name ?? '' },
    { label: 'Lead Name', get: (r) => [r.first_name, r.last_name].filter(Boolean).join(' ').trim() },
    { label: 'Phone Number', get: (r) => r.phone ?? '' },
    { label: 'Address', get: (r) => [r.address_line1, r.address_line2, r.city].filter(Boolean).join(', ') },
    { label: 'Creation Date', get: (r) => csvDateOnly(r.created_at) },
    { label: 'Ring Test', get: (r) => yesNo((r.custom_fields ?? {}).ring_test) },
    { label: 'Weighment Test', get: (r) => yesNo((r.custom_fields ?? {}).weighment_test) },
    { label: 'Attendees', get: (r) => (r.custom_fields ?? {}).attendees ?? '' },
  ];
  sendReportCsv(req, res, 'test-report', cols, enriched as any[]);
}));
// Geo points for the dashboard map — every lead that carries real
// coordinates, with just the fields the map needs. The list endpoint caps at
// 200 rows; the map needs all of them, so this dedicated endpoint returns up
// to 5000 minimal rows. Tenant + client scoped; honours the city/state filter
// (so the map respects the global location scope). Must be declared before
// '/:id' so the literal path wins over the param route.
leads.get('/geo', wrap(async (req, res) => {
  const scope = clientScope(req);
  const me = (req as AuthRequest).user!;
  // `phone` is included so the mobile "Nearest Leads" board can light up
  // the Call / WhatsApp quick actions per row. Without it those buttons
  // gated to disabled because the geo payload had no phone field.
  let q = supabaseAdmin.from('crm_leads')
    .select('id, first_name, last_name, phone, email, city, state, status, industry, company, latitude, longitude, score, score_grade')
    .eq('org_id', orgId(req)).is('deleted_at', null)
    .not('latitude', 'is', null).not('longitude', 'is', null);
  if (scope.id) {
    q = scope.strict ? q.eq('client_id', scope.id) : q.or(`client_id.is.null,client_id.eq.${scope.id}`);
  }
  // Visibility scope — mirror the list endpoint so the map shows exactly the
  // leads the rep can see in the list: leads in their effective cities (so a
  // city-allocated Area Sales Officer sees their Consumer Champions' pins),
  // OR owned by them / their hierarchy subtree. Admins / data_scope='all'
  // see everything.
  const effectiveCities = rbac.getEffectiveCityNames(me);
  const subtreeIds = await hierarchy.maybeSubtreeOwnerIds(req as AuthRequest);
  const hasCity = effectiveCities !== null;
  const hasOwner = subtreeIds !== null;
  // data_scope='own' on a non-hierarchy client still scopes to self.
  const ownOnly = !hasOwner && (me.org_role_data_scope ?? 'all') === 'own';
  // Consumer Champion: own-only regardless of city allocation. Drops the
  // city.in.() term so an unassigned Champion's map is empty rather than
  // showing every pin in their city. A Consumer Champion MANAGER is NOT
  // own-only — their map covers the whole team subtree.
  const isChampion = isFrontlineChampion(me);
  if (isChampion) {
    const orParts: string[] = [];
    if (me.id) orParts.push(`owner_id.eq.${me.id}`);
    if (hasOwner && subtreeIds!.length > 0) orParts.push(`owner_id.in.(${subtreeIds!.join(',')})`);
    q = orParts.length ? q.or(orParts.join(',')) : q.eq('owner_id', NO_MATCH_UUID);
  } else if (hasCity || hasOwner || ownOnly) {
    const orParts: string[] = [];
    if (hasCity && effectiveCities!.length > 0) {
      const cityCsv = effectiveCities!.map((c) => `"${String(c).replace(/[\\"]/g, (m) => '\\' + m)}"`).join(',');
      orParts.push(`city.in.(${cityCsv})`);
    }
    if (me.id) orParts.push(`owner_id.eq.${me.id}`);
    if (hasOwner && subtreeIds!.length > 0) orParts.push(`owner_id.in.(${subtreeIds!.join(',')})`);
    q = orParts.length ? q.or(orParts.join(',')) : q.eq('owner_id', NO_MATCH_UUID);
  }
  const city = typeof req.query.city === 'string' ? req.query.city.trim() : '';
  if (city) q = q.eq('city', city);
  const state = typeof req.query.state === 'string' ? req.query.state.trim() : '';
  if (state) q = q.eq('state', state);
  // Industry filter for the dashboard map (case-insensitive exact match; '__none__' = leads with no industry).
  const industryQ = typeof req.query.industry === 'string' ? req.query.industry.trim() : '';
  if (industryQ === '__none__') q = q.or('industry.is.null,industry.eq.');
  else if (industryQ) q = q.ilike('industry', industryQ.replace(/[%,()]/g, ' ').trim());
  // Drop converted leads from the map by default — once a lead is a
  // Deal it shouldn't drift back onto the leads map. Opt-in via
  // `?include_converted=true` (or explicit `?is_converted=...`) so
  // audit / archive surfaces can still see them.
  const includeConverted = String(req.query.include_converted ?? '').toLowerCase() === 'true';
  const explicitIsConverted = typeof req.query.is_converted === 'string';
  if (explicitIsConverted) {
    q = q.eq('is_converted', String(req.query.is_converted) === 'true');
  } else if (!includeConverted) {
    q = q.or('is_converted.is.null,is_converted.eq.false');
  }
  const { data, error } = await q.limit(5000);
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  res.json({ success: true, data: data ?? [] });
}));
// NOTE: every literal GET under /leads (the reports below, /export*, …) MUST be registered
// BEFORE `leads.get('/:id')`, otherwise Express hands e.g. "export-area-leads-report" to
// the by-id handler as an id and the caller gets a 404. tests/routeOrder.test.ts enforces this.
// ─── Report: Area-wise Leads (lead distribution by area/city) ────────────────
// Groups the scoped lead set by the `area` custom field (fallback city) with
// open / converted counts. Reuses the fully-scoped lead fetch (client + city +
// hierarchy), so it respects the same visibility as every other lead report.
// CSV + ?format=json (dashboard table).
leads.get('/export-area-leads-report', wrap(async (req, res) => {
  const rows = await fetchScopedReportLeads(req);
  const OPEN = new Set(['new', 'working', 'nurturing', 'qualified']);
  interface ARow { area: string; total: number; open: number; converted: number }
  const byArea = new Map<string, ARow>();
  for (const r of rows as any[]) {
    const area = (String(r['custom__area'] ?? r.city ?? '').trim()) || '(Unspecified)';
    const row = byArea.get(area) ?? { area, total: 0, open: 0, converted: 0 };
    row.total++;
    const st = String(r.status ?? '').toLowerCase();
    if (st === 'converted') row.converted++;
    else if (OPEN.has(st)) row.open++;
    byArea.set(area, row);
  }
  const out = Array.from(byArea.values()).sort((a, b) => b.total - a.total || a.area.localeCompare(b.area));
  const sum = (pick: (r: ARow) => number) => out.reduce((s, r) => s + pick(r), 0);
  const gt: ARow = { area: 'Grand Total', total: sum((r) => r.total), open: sum((r) => r.open), converted: sum((r) => r.converted) };
  const cols = [
    { label: 'Area', get: (r: ARow) => r.area },
    { label: 'Total Leads', get: (r: ARow) => r.total },
    { label: 'Open', get: (r: ARow) => r.open },
    { label: 'Converted', get: (r: ARow) => r.converted },
  ];
  sendReportCsv(req, res, 'area-leads-report', cols, [...out, gt]);
}));

leads.get('/:id', wrap(async (req, res) => {
  const baseLead = await leadsSvc.getLead(orgId(req), req.params.id);
  // Maa Mansha lead access control: an own-scope rep may open ONLY a lead they
  // own / are assigned / created — mirrors the own-only leads list, so another
  // rep's lead can't be reached by guessing its id. Owner/Admin (team/all scope)
  // are unaffected; so is every other tenant.
  {
    const me = (req as AuthRequest).user;
    if (isMaaMansha(clientScope(req).id) && crmOwnScope(req, me)) {
      const l = baseLead as { owner_id?: string | null; assigned_to?: string | null; created_by?: string | null };
      const uid = me?.id ?? null;
      if (uid && l.owner_id !== uid && l.assigned_to !== uid && l.created_by !== uid) {
        throw new AppError(403, 'You can only view leads assigned to you.', 'LEAD_FORBIDDEN');
      }
    }
  }
  const lead = await visitBridge.stampLeadHeader(orgId(req),
    await stampSourceName(await stampOwnerName(baseLead)));
  // Stamp the parent company (account → parent group) so the Edit form can prefill the
  // "Parent Company / Group" field — the parent is stored on the account, not the lead.
  await stampParentCompanyOnLeads(orgId(req), [lead as unknown as Record<string, unknown>]);
  res.json(lead);
}));
leads.patch('/:id', wrap(async (req, res) => {
  const parsed = parse(v.leadUpdateSchema, req.body);
  const autoLogSiteVisit = parsed._auto_log_site_visit === true;
  // _consent is dropped here (not a column); consent capture is wired on create.
  // `contacts` is a B2B capture input, NOT a crm_leads column — pop it before the
  // update and resolve it into the CRM graph afterwards (same as the create path).
  // `account_id` stays in `rest`: it IS a column, so an explicit link persists
  // directly, and the B2B block below reuses it when resolving the contacts.
  const { _auto_log_site_visit: _drop, _site_visit_first: _drop2, _consent: _dropConsent, contacts: leadContacts,
          group: leadGroup, group_id: leadGroupId, location: leadLocation, location_id: leadLocationId,
          location_city: leadLocationCity, location_state: leadLocationState, plant: leadPlant, site_id: leadSiteId,
          product_lines: leadProductLines, lead_contacts: leadContactLinks, ...rest } = parsed;
  // Edit RBAC — across the whole hierarchy, only the rep who CREATED
  // the lead may edit it. owner_id / assigned_to grant view, but not
  // edit. ASOs viewing a Consumer Champion's lead can read it (it
  // surfaces under their team scope) but can't change it. A TENANT ADMIN
  // (isTenantAdmin — incl. the per-tenant `client` owner account and
  // city_manager, not just system-tier) bypasses this check and may edit
  // any rep's lead, so the admin can correct records across the team.
  const meEdit = (req as AuthRequest).user;
  const isAdminTier = isTenantAdmin(meEdit);
  if (!isAdminTier) {
    const { data: target } = await supabaseAdmin.from('crm_leads')
      .select('created_by')
      .eq('org_id', orgId(req)).eq('id', req.params.id).is('deleted_at', null).maybeSingle();
    if (!target) throw new AppError(404, 'Lead not found', 'NOT_FOUND');
    const isCreator = meEdit?.id && target.created_by === meEdit.id;
    if (!isCreator) {
      throw new AppError(403, 'Only the rep who created this lead (or a CRM admin) can edit it.', 'FORBIDDEN');
    }
  }
  // Honour admin-configured "required" toggles for built-in fields on PATCH
  // too. Only enforces when the caller explicitly includes the key — a
  // partial update that doesn't touch a required field stays valid.
  await enforceLeadRequiredFields(orgId(req), (rest as Record<string, unknown>).client_id as string | null ?? clientId(req), rest as Record<string, unknown>, 'update');
  // Data minimisation: never store built-in fields the admin has hidden.
  await stripHiddenLeadFields(orgId(req), (rest as Record<string, unknown>).client_id as string | null ?? clientId(req), rest as Record<string, unknown>);
  // owner_assignment = 'admin_only': a non-admin changing the owner is 403 OWNER_ASSIGN_FORBIDDEN; resending the
  // current owner (apps send the whole object) is fine.
  await ownerAssign.guardOwnerChange(crmActor(req), req.params.id, rest as Record<string, unknown>);
  sanitizeOwnerId(req, rest as Record<string, unknown>); // reps can't reassign owner (H-2)
  const lead = await leadsSvc.updateLead(orgId(req), req.params.id, rest, userId(req));
  // Same revert as the leads.post handler: don't auto-insert the
  // activity. Echo a prefill block back so the client can open the
  // compose screen with the lead + suggested subject pre-selected.
  const autoLogResponse = autoLogSiteVisit && lead?.id
    ? { auto_log_site_visit_prefill: { lead_id: lead.id, subject: buildSiteVisitSubject(lead), type: 'meeting' } }
    : {};
  // B2B (Spark & Ray): resolve the people captured on the edit the same way the
  // create path does — each becomes/links a crm_contact under the lead's account
  // (via linkLeadToCompany → findOrCreateContact), using the updated row's own
  // account_id/company so an explicit account link or a typed company both work.
  // Only runs when the edit actually carried contacts, so a plain field edit is
  // unchanged. Best-effort — the lead is already saved, so a linking hiccup must
  // not fail the update.
  let b2bResponse: Record<string, unknown> = {};
  const l = lead as unknown as Record<string, unknown>;
  const editClientId = String(l?.client_id ?? clientId(req) ?? '').toLowerCase();
  const editContacts = (leadContacts as visitBridge.ContactInput[] | undefined) ?? [];
  const editAccountId = l?.account_id as string | null | undefined;
  const editCompany = l?.company as string | null | undefined;
  // Recompute the full structure (so the display name stays fresh) on any B2B lead
  // edit tied to a company. Product lines are only replaced when the edit sent them
  // (undefined => keep what's stored); a plain field edit just refreshes the name.
  if (lead?.id && B2B_LEAD_CLIENT_IDS.has(editClientId)
      && (String(editCompany ?? '').trim().length > 0 || editAccountId)) {
    try {
      const structured = await visitBridge.applyLeadStructure(bridgeCtx(req), {
        lead_id: lead.id,
        account_id: editAccountId ?? null,
        company: editCompany ?? null,
        industry: l?.industry as string | null ?? null,
        owner_id: l?.owner_id as string | null ?? userId(req) ?? null,
        person_name: [l?.first_name, l?.last_name].map((s) => String(s ?? '').trim()).filter(Boolean).join(' ') || null,
        group_id: (leadGroupId as string | undefined) ?? null,
        group: (leadGroup as string | undefined) ?? null,
        location_id: (leadLocationId as string | undefined) ?? null,
        location: (leadLocation as string | undefined) ?? null,
        location_city: (leadLocationCity as string | undefined) ?? null,
        location_state: (leadLocationState as string | undefined) ?? null,
        plant: (leadPlant as string | undefined) ?? null,
        // The id of the EDIT's own payload, never the lead's pre-existing site_id: a
        // typed plant name is how this form picks or renames a site (see PlantPicker),
        // and re-sending the lead's current site_id here would pin the lookup to that
        // row by id (findOrCreateSite trusts an id over a differing name), silently
        // ignoring a rep's actual rename/switch. No caller sends this id today, so it
        // resolves by name — exactly like group_id/location_id above.
        site_id: (leadSiteId as string | undefined) ?? null,
        department: (l?.department as string | undefined) ?? null,
        requirement: (l?.requirement as string | undefined) ?? null,
        contacts: editContacts,
        product_lines: leadProductLines as visitBridge.LeadProductLineInput[] | undefined,
        lead_contacts: leadContactLinks as visitBridge.LeadContactLink[] | undefined,
      });
      b2bResponse = { account_id: structured.account_id, group_id: structured.group_id, site_id: structured.site_id, contact_ids: structured.contact_ids, display_name: structured.display_name };
    } catch (e) {
      console.warn(`[b2b_lead] could not apply lead structure on lead ${lead.id} edit: ${(e as Error).message}`);
    }
  }
  res.json({ ...await stampSourceName(await stampOwnerName(lead)), ...autoLogResponse, ...b2bResponse });
}));
leads.delete('/:id', wrap(async (req, res) => { await leadsSvc.deleteLead(orgId(req), req.params.id); res.status(204).end(); }));
leads.post('/:id/score', wrap(async (req, res) => {
  const out = await leadsSvc.rescoreLead(orgId(req), req.params.id);
  res.json(leadsSvc.toLeadScoreResponse(req.params.id, out));
}));
// Star / un-star a lead as "important". Stored in custom_fields.__important
// (no schema migration); body { important: boolean } (defaults to true).
leads.post('/:id/important', wrap(async (req, res) => {
  const raw = (req.body ?? {}) as { important?: unknown };
  const important = raw.important === undefined ? true : (raw.important === true || String(raw.important) === 'true');
  res.json(await leadsSvc.setLeadImportant(orgId(req), req.params.id, important, clientId(req)));
}));
leads.post('/:id/convert', wrap(async (req, res) =>
  res.json(await leadsSvc.convertLead(orgId(req), req.params.id, parse(v.leadConvertSchema, req.body), userId(req)))));
// Order balance (interested volume − already-booked volume across the lead's
// deals) + "fulfill balance" (spawn an open deal for the remainder). Steel-
// dealer tenants (BMW) book a lead's tonnage across several orders over time.
leads.get('/:id/balance', wrap(async (req, res) =>
  res.json(await leadBalanceSvc.computeLeadBalance(orgId(req), req.params.id))));
leads.post('/:id/fulfill-balance', wrap(async (req, res) => {
  const body = (req.body ?? {}) as { volume_kg?: unknown; deal_name?: unknown };
  res.json(await leadBalanceSvc.fulfillBalance({
    org_id: orgId(req),
    user_id: userId(req),
    lead_id: req.params.id,
    volume_kg: typeof body.volume_kg === 'number' ? body.volume_kg
      : (typeof body.volume_kg === 'string' && body.volume_kg.trim() !== '' ? Number(body.volume_kg) : undefined),
    deal_name: typeof body.deal_name === 'string' ? body.deal_name : undefined,
  }));
}));
// Reopen / unconvert — flips back to 'working' and clears terminal fields.
leads.post('/:id/reopen', wrap(async (req, res) =>
  res.json(await stampSourceName(await stampOwnerName(await leadsSvc.reopenLead(orgId(req), req.params.id, parse(v.leadReopenSchema, req.body), userId(req)))))));
// What was spent on this lead (expense claims linked to it): totals, visits, spend as a % of the deals' value.
// Visible to anyone who can open the lead; the per-claim list is approvers' / the claimant's own (see the service).
leads.get('/:id/expenses', wrap(async (req, res) => res.json(await expenseRollup.leadExpenseRollup(expenseActor(req), req.params.id))));
leads.get('/:id/score-history', wrap(async (req, res) => res.json(await leadsSvc.listScoreHistory(orgId(req), req.params.id))));
leads.get('/:id/activities', wrap(async (req, res) => {
  const visibilityOpts = await activityScopeOpts(req as AuthRequest, true);
  // The dashboard auto-attaches the global geo scope (?city/&state/...)
  // to every /api/v1/crm/leads/* GET. crm_activities has no geo columns,
  // so passing those through to crud.list runs `.eq('city', …)` against
  // a non-existent column and PostgREST 400s — the activities tab on
  // the lead detail page then renders empty even though rows exist.
  // The lead-id filter already scopes the result to a single lead, so
  // any global geo filter would be redundant anyway; strip them.
  const { city: _c, state: _s, district: _d, block: _b, ...rest } = req.query as Record<string, unknown>;
  return res.json(
    await enrichActivities(await crud.list('crm_activities', orgId(req), { lead_id: req.params.id, ...rest }, {
      // Sort by the generated activity_date column (COALESCE of
      // completed_at, due_at, created_at) so the tab reads as a real
      // timeline regardless of whether rows are done or planned.
      defaultSort: { column: 'activity_date', ascending: false },
      ...visibilityOpts,
    }) as Record<string, any>[]),
  );
}));
leads.get('/:id/deals', wrap(async (req, res) => res.json(
  await dealLineMakeBrand.stampDealRollups(orgId(req), await crud.list('crm_deals', orgId(req), { lead_id: req.params.id, ...req.query }) as Record<string, any>[])
)));
// Contacts captured on this lead — the B2B contact-persons and each one's
// `requirement`. Org-scoped only (mirrors accounts/:id/contacts), NOT owner-
// filtered, so a revisit by ANY field rep sees everyone logged on the lead,
// not just the caller's own contacts. The dashboard auto-attaches the global
// city scope to every /leads/* GET; crm_contacts.city would then drop a
// contact whose city is blank or differs, even though lead_id already scopes
// to one lead — so strip the geo keys, exactly as /:id/activities does.
leads.get('/:id/contacts', wrap(async (req, res) => {
  const { city: _c, state: _s, district: _d, block: _b, ...rest } = req.query as Record<string, unknown>;
  const leadId = req.params.id;
  // Contacts captured directly on the lead (crm_contacts.lead_id) — each carries its requirement text.
  const rows = await crud.list('crm_contacts', orgId(req), { lead_id: leadId, ...rest }) as Array<Record<string, unknown>>;
  // PLUS the customer people tagged via "People on this lead" (crm_lead_contacts links), so every customer
  // contact on the lead shows together in one section instead of being split across two lists. A lead's
  // people grow over time; they must all be visible here. Best-effort: an unmigrated DB (no links) is a no-op.
  try {
    const people = await visitBridge.getLeadContacts(bridgeCtx(req), leadId);
    const have = new Set(rows.map((c) => c.id as string));
    const missing = [...new Set(people.map((p) => p.contact_id).filter((v): v is string => !!v && !have.has(v)))];
    if (missing.length) {
      const { data: extra } = await supabaseAdmin.from('crm_contacts').select('*')
        .eq('org_id', orgId(req)).in('id', missing).is('deleted_at', null);
      for (const c of (extra ?? []) as Array<Record<string, unknown>>) rows.push(c);
    }
  } catch { /* links table not present yet: the directly-captured contacts still return */ }
  return res.json(rows);
}));
// The make/product/qty lines captured under this lead's requirement (Spark & Ray).
// Org-scoped; ordered by capture position so the lead detail renders them in order.
leads.get('/:id/product-lines', wrap(async (req, res) => {
  const { data, error } = await supabaseAdmin.from('crm_lead_product_lines')
    .select('*').eq('org_id', orgId(req)).eq('lead_id', req.params.id).is('deleted_at', null)
    .order('position', { ascending: true });
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  return res.json(data ?? []);
}));
// The customer people on this lead (GM / DGM / procurement …), primary (nodal) first, each
// joined with the contact's name/title (Spark & Ray, crm_lead_contacts). Empty on an unmigrated DB.
// NOTE: its own path — `/:id/contacts` above already serves the contacts captured on the lead
// (crm_contacts.lead_id), and Express runs only the first route registered for a path, so this
// handler was unreachable while it shared that path.
leads.get('/:id/people', wrap(async (req, res) => {
  return res.json(await visitBridge.getLeadContacts(bridgeCtx(req), req.params.id));
}));
// Move the nodal (primary) flag to a different contact as the deal's point person changes. The
// :linkId is a crm_lead_contacts row id (from /:id/people), not a contact id. Returns the refreshed
// people list, primary first, so the UI re-renders from the server's truth.
leads.post('/:id/people/:linkId/primary', wrap(async (req, res) => {
  return res.json(await visitBridge.setLeadPrimaryContact(bridgeCtx(req), req.params.id, req.params.linkId));
}));
// Tag another customer person onto the lead (link an existing contact). Body: { contact_id, role? }.
// Returns the refreshed people list, primary first.
leads.post('/:id/people', wrap(async (req, res) => {
  const body = parse(z.object({ contact_id: z.string().uuid(), role: z.string().max(120).optional().nullable() }), req.body);
  return res.json(await visitBridge.addLeadContact(bridgeCtx(req), req.params.id, { contact_id: body.contact_id as string, role: body.role ?? null }));
}));
// Remove a customer person from the lead (soft-delete the link). :linkId is a crm_lead_contacts row id.
leads.delete('/:id/people/:linkId', wrap(async (req, res) => {
  return res.json(await visitBridge.removeLeadContact(bridgeCtx(req), req.params.id, req.params.linkId));
}));
leads.post('/bulk-assign', wrap(async (req, res) => {
  const body = parse(z.object({ lead_ids: z.array(z.string().uuid()), owner_id: z.string().uuid() }), req.body);
  // owner_assignment = 'admin_only': assigning is the whole point of this endpoint, so a non-admin is refused (403).
  await ownerAssign.assertMayChooseOwner(crmActor(req));
  res.json(await leadsSvc.bulkAssign(orgId(req), body.lead_ids, body.owner_id, userId(req)));
}));
leads.post('/bulk-tag', wrap(async (req, res) => {
  const body = parse(z.object({
    lead_ids: z.array(z.string().uuid()).min(1),
    add: z.array(z.string().max(60)).max(20).optional(),
    remove: z.array(z.string().max(60)).max(20).optional(),
  }), req.body);
  res.json(await leadsSvc.bulkTag(orgId(req), body.lead_ids, body.add ?? [], body.remove ?? []));
}));
// Marketing hand-off: assign/reassign a lead to a TELECALLER (+ optional calling
// category). Unlike /bulk-assign this is intentionally NOT behind the admin-only
// owner gate — marketing employees must be able to route leads to telecallers —
// because the operation is constrained to a validated telecaller owner and a
// known campaign (see telecaller.assignLeadToTelecaller). Client scope enforced.
leads.post('/:id/assign-telecaller', wrap(async (req, res) => {
  const body = parse(v.assignTelecallerSchema, req.body ?? {});
  const updated = await telecaller.assignLeadToTelecaller(
    orgId(req), clientScope(req), req.params.id, body.telecaller_id, body.campaign ?? null, body.follow_up_date ?? null,
  );
  res.json(await stampOwnerName(updated));
}));
// Recompute the score for every non-terminal lead in scope — powers the
// "Update all scores" button on the dashboard leads screen. Admin-tier only
// (a full-tenant sweep is heavy). Runs DETACHED and returns 202 so the request
// isn't bounded by the gateway timeout. Scopes to the caller's org and, when an
// X-Client-Id is present, to that client. Uses the cheap heuristic refresh
// (skips the per-lead LLM rerank) — same as the daily sweep — to avoid an
// Anthropic spend spike on large tenants; a single lead still reranks on open.
leads.post('/rescore-all', wrap(async (req, res) => {
  const me = (req as AuthRequest).user;
  const sysRole = (me?.role ?? '').toLowerCase();
  const scope = me?.org_role_data_scope; // 'own' | 'team' | 'all' | undefined (undefined ≈ all)
  // Admin-tier only, AND with org-wide visibility. ByteBack runs every user on
  // the generic `sub_admin` preset and distinguishes rank by org-role
  // data_scope, so a preset-role check alone would let a field exec ('own') or a
  // team manager ('team') kick off a whole-tenant sweep. Require data_scope
  // 'all' (or unset — real admins / super_admins carry no restricting org role).
  const isAdminTier = ['super_admin', 'admin', 'sub_admin'].includes(sysRole);
  if (!isAdminTier || scope === 'own' || scope === 'team') {
    throw new AppError(403, 'Only admins can refresh all lead scores', 'FORBIDDEN');
  }
  if (leadsSvc.isRescoreAllRunning()) {
    return res.status(409).json({ error: 'A score refresh is already running. Please wait for it to finish.', code: 'RESCORE_IN_PROGRESS' });
  }
  leadsSvc.runRescoreAllLeads({
    org_id: orgId(req),
    client_id: clientId(req),
    skipLlmRerank: true,
  }).catch(() => { /* per-lead + completion logging happens inside the service */ });
  res.status(202).json({ started: true });
}));
// Bulk lat/long backfill for existing leads. Body: { rows: [{ id|email|phone,
// latitude, longitude }] }. Matched to leads by id → email → phone, all
// org-scoped. Powers the dashboard "upload coordinates" tool.
leads.post('/bulk-coordinates', wrap(async (req, res) => {
  const body = parse(v.leadBulkCoordinatesSchema, req.body);
  // Schema requires latitude/longitude on every row (refine guarantees a
  // matcher too); cast past zod's optional-number inference.
  res.json(await leadsSvc.bulkUpdateCoordinates(orgId(req), body.rows as leadsSvc.BulkCoordinateRow[], userId(req)));
}));
// Mark a lead as won (status=converted + lifecycle_stage=customer + won_reason).
// Distinct from /convert which spawns Account+Contact+Deal — this is the
// lightweight "rep flagged the win" path used by mobile + dashboard.
leads.post('/:id/won', wrap(async (req, res) => {
  const body = parse(z.object({ reason: z.string().max(500).optional() }), req.body ?? {});
  res.json(await stampOwnerName(
    await leadsSvc.markLeadAsWon(orgId(req), req.params.id, body.reason ?? null, userId(req)),
  ));
}));

// ── Conversation Intelligence (record call → transcribe → analyze) ──────────
// Gated to the client(s) granted the `crm_conversation_intel` module (Tata for
// now; replicable via a client_modules grant). Consent is mandatory.
const convActor = (req: Request): convIntel.Actor => {
  const me = (req as AuthRequest).user as any;
  return { id: userId(req)!, org_id: orgId(req), client_id: clientId(req), role: me?.role ?? null };
};
// Recorded click-to-call — LIMITED TRIAL: enabled for a single operator while
// the telephony provider is validated end to end. Placing a call bridges the
// rep and the customer on the provider and records it; the recording is
// delivered back through the call_recording webhook into Conversation Analysis.
// Remove this email gate to roll it out org-wide.
const TELEPHONY_TRIAL_EMAIL = 's@kinematicapp.com';
router.post('/telephony/click-to-call', wrap(async (req, res) => {
  const me = (req as AuthRequest).user as { email?: string; enabled_modules?: string[] } | undefined;
  // Available to the original recorded-calling trial account OR any user whose
  // client holds the `ivr_call` module (the per-client IVR / click-to-call gate
  // the apps surface the "IVR Call" button on). Keeps the trial working while
  // rolling out per client.
  const isTrial = String(me?.email ?? '').toLowerCase() === TELEPHONY_TRIAL_EMAIL;
  const hasIvrCall = Array.isArray(me?.enabled_modules) && me!.enabled_modules!.includes('ivr_call');
  if (!isTrial && !hasIvrCall) {
    throw new AppError(403, 'IVR calling is not enabled for your account', 'FORBIDDEN');
  }
  const b = (req.body ?? {}) as { lead_id?: string; to?: string; from?: string };
  // Whose telephony is it? The lead's client must have IVR switched on in Client Management (platform admins bypass the
  // per-user module list, so this is the check that keeps IVR off for clients that do not have it).
  await telephony.assertIvrEnabledForLead({ org_id: orgId(req), lead_id: b.lead_id, caller_client_id: clientId(req) });
  res.json(await telephony.clickToCallForLead({
    org_id: orgId(req), user_id: userId(req)!,
    lead_id: String(b.lead_id ?? ''), to: b.to ?? null, from: b.from ?? null,
  }));
}));

// Call log + answer-time report for the IVR tenant (crm_telephony_calls). Gated on the `ivr_call` module; a client
// is strictly scoped, and a data_scope 'own' user only sees calls they placed or took.
const callFilters = (req: Request) => {
  const u = ((req as AuthRequest).user ?? {}) as { id?: string; org_role_data_scope?: string | null };
  const qs = req.query as Record<string, string | undefined>;
  const own = u.org_role_data_scope === 'own';
  return {
    org_id: orgId(req), client_id: clientId(req), ownUserId: own ? (u.id ?? userId(req) ?? null) : null,
    from: qs.from, to: qs.to, direction: qs.direction, status: qs.status, q: qs.q,
    page: qs.page ? Number(qs.page) : undefined, limit: qs.limit ? Number(qs.limit) : undefined,
  };
};
router.get('/telephony/calls', rbac.requireModuleAccess('ivr_call'), wrap(async (req, res) => {
  res.json({ success: true, ...(await callLog.listCalls(callFilters(req))) });
}));
router.get('/telephony/calls/summary', rbac.requireModuleAccess('ivr_call'), wrap(async (req, res) => {
  res.json({ success: true, data: await callLog.summarizeCalls(callFilters(req)) });
}));

const convRecordSchema = z.object({
  consent: z.boolean(),
  consent_method: z.enum(['in_app', 'verbal']).optional(),
  duration_seconds: z.number().int().min(0).max(7200).optional(),
  ext: z.string().max(8).optional(),
  language: z.string().max(20).optional(),
});
const proposalItemSchema = z.object({
  product_id: z.string().uuid().optional().nullable(),
  name: z.string().min(1).max(300),
  description: z.string().max(2000).optional().nullable(),
  sku: z.string().max(100).optional().nullable(),
  unit: z.string().max(40).optional().nullable(),
  unit_price: z.number().min(0),
  quantity: z.number().min(0.01),
  discount_pct: z.number().min(0).max(100).optional(),
  tax_rate_pct: z.number().min(0).max(100).optional(),
});
const proposalCreateSchema = z.object({
  title: z.string().max(200).optional(),
  items: z.array(proposalItemSchema).min(1).max(50),
  terms: z.string().max(4000).optional(),
  valid_until: z.string().max(40).optional().nullable(),
});
const proposalShareSchema = z.object({
  channel: z.enum(['whatsapp', 'email', 'link']),
  to: z.string().max(200).optional(),
  subject: z.string().max(300).optional(),
  message: z.string().max(4000).optional(),
});
// Create a recording (consent gate) → returns a signed upload URL for the audio.
leads.post('/:id/conversations', rbac.requireModuleAccess('crm_conversation_intel'), wrap(async (req, res) => {
  res.json(await convIntel.createRecording(convActor(req), req.params.id, parse(convRecordSchema, req.body ?? {})));
}));
// A rep's conversations on this lead (list, own-scope) — no transcript.
leads.get('/:id/conversations', rbac.requireModuleAccess('crm_conversation_intel'), wrap(async (req, res) => {
  res.json(await convIntel.listForLead(convActor(req), req.params.id));
}));
// Generate an AI-tailored, branded proposal PDF from the products a lead is
// interested in. Gated by the crm_leads mount above.
leads.post('/:id/proposals', wrap(async (req, res) => {
  const body = parse(proposalCreateSchema, req.body ?? {}) as unknown as Omit<proposals.CreateProposalInput, 'lead_id'>;
  res.json(await proposals.createProposal(convActor(req), { lead_id: req.params.id, ...body }));
}));
// This lead's proposal history (most recent first).
leads.get('/:id/proposals', wrap(async (req, res) => {
  res.json(await proposals.listForLead(convActor(req), req.params.id));
}));
// Home aggregator — composes today's target + near-to-close leads +
// next-best-actions (rules-based, no LLM round-trip) + today's activity
// + productivity tips into one payload so the Home tab on web + mobile
// is a single round-trip. See home.service.ts for the merge logic.
router.get('/home', wrap(async (req, res) => {
  const me = (req as AuthRequest).user;
  if (!me?.id) throw new AppError(401, 'Auth required', 'AUTH_REQUIRED');
  const payload = await homeSvc.homePayload({
    org_id: orgId(req),
    user_id: me.id,
    client_id: clientId(req),
  });
  res.json({ success: true, data: payload });
}));

mountCoOwnerRoutes(leads, 'lead');
router.use('/leads', rbac.requireModuleAccess('crm_leads'), leads);

// ---------- MARKETING VISITS (ad-hoc GPS Start → End tied to a lead) --------
// A lead-centric field visit with a Start→End lifecycle and start/end GPS,
// stored as a crm_activities row (metadata.kind='marketing_visit'). Generic
// capability; the apps surface it per-client (Rajkamal). RBAC via the
// activities module since the visit IS a CRM activity.
const marketingVisits = express.Router();
marketingVisits.post('/start', wrap(async (req, res) => {
  const body = parse(v.marketingVisitStartSchema, req.body);
  // Validate/normalise the inline new-lead object through the lead schema so a
  // visit-created lead goes through the exact same rules as the lead form.
  const leadPayload = body.lead ? parse(v.leadCreateSchema, body.lead) : null;
  // owner_assignment = 'admin_only': a non-admin's owner_id on the new lead is ignored (as on POST /leads).
  if (leadPayload) await ownerAssign.dropOwnerUnlessAllowed(crmActor(req), leadPayload);
  const out = await marketingVisitsSvc.startMarketingVisit({
    org_id: orgId(req), user_id: userId(req), client_id: clientId(req),
    lead_id: body.lead_id ?? null,
    lead: leadPayload as Record<string, unknown> | null,
    latitude: body.latitude ?? null, longitude: body.longitude ?? null,
    purpose: body.purpose ?? null,
  });
  res.status(201).json(out);
}));
marketingVisits.post('/:id/end', wrap(async (req, res) => {
  const body = parse(v.marketingVisitEndSchema, req.body);
  const out = await marketingVisitsSvc.endMarketingVisit({
    org_id: orgId(req), user_id: userId(req), client_id: clientId(req),
    id: req.params.id,
    latitude: body.latitude ?? null, longitude: body.longitude ?? null,
    outcome: body.outcome ?? null, notes: body.notes ?? null,
    next_status: body.next_status ?? null, next_followup_at: body.next_followup_at ?? null,
  });
  res.json(out);
}));
marketingVisits.get('/active', wrap(async (req, res) => {
  const scope = clientScope(req);
  res.json(await marketingVisitsSvc.getActiveMarketingVisit(orgId(req), scope.id, userId(req) ?? null));
}));
marketingVisits.get('/', wrap(async (req, res) => {
  const scope = clientScope(req);
  const rows = await marketingVisitsSvc.listMarketingVisits({
    org_id: orgId(req), client_id: scope.id, strictClient: scope.strict,
    user_id: userId(req) ?? null,
    mine: String(req.query.mine ?? '') === 'true',
    status: (req.query.status as string | undefined) ?? null,
  });
  // Stamp owner/assignee + linked-lead names so the dashboard list renders
  // real identities (field executive, lead, phone) instead of raw UUIDs.
  res.json(await enrichActivities(rows as Record<string, any>[]));
}));
router.use('/marketing-visits', rbac.requireModuleAccess('crm_activities'), marketingVisits);

// ---------- AFTER-SALES FEEDBACK (admin data entry + bulk import) -----------
// Admin-only. Each record becomes a crm_leads row tagged
// custom_fields.campaign='After-Sales' and auto-assigned to the client's
// configured telecaller, so it appears in that telecaller's "My Calls" queue.
// Reuses the shared lead pipeline (createLead) — no new tables. Client-scoped
// to the active tenant (Rajkamal). Additive + admin-gated, so no other flow
// changes.
const afterSalesRouter = express.Router();

// Telecaller directory for the assignment picker.
afterSalesRouter.get('/telecallers', wrap(async (req, res) => {
  res.json(await afterSales.listTelecallers(orgId(req), clientId(req)));
}));

// Current assignment config + the telecaller directory (one round-trip for the
// admin settings card).
afterSalesRouter.get('/assignment', wrap(async (req, res) => {
  const [cfg, telecallers] = await Promise.all([
    afterSales.getAfterSalesConfig(orgId(req), clientId(req)),
    afterSales.listTelecallers(orgId(req), clientId(req)),
  ]);
  res.json({ ...cfg, telecallers });
}));

// Set the assignment target (single telecaller and/or round-robin pool). Only
// the keys actually present in the body are changed, so a partial PUT can set
// the pool without clearing the single telecaller and vice-versa.
afterSalesRouter.put('/assignment', wrap(async (req, res) => {
  const raw = (req.body ?? {}) as Record<string, unknown>;
  const body = parse(v.afterSalesConfigSchema, raw);
  const saved = await afterSales.setAfterSalesConfig(orgId(req), clientId(req), {
    telecaller_id: Object.prototype.hasOwnProperty.call(raw, 'telecaller_id') ? (body.telecaller_id ?? null) : undefined,
    round_robin_pool: Object.prototype.hasOwnProperty.call(raw, 'round_robin_pool') ? (body.round_robin_pool ?? []) : undefined,
  });
  res.json(saved);
}));

// Manual single-record create. 409 DUPLICATE_LEAD if the phone already exists.
afterSalesRouter.post('/records', wrap(async (req, res) => {
  const body = parse(v.afterSalesRecordSchema, req.body ?? {});
  const out = await afterSales.createRecord(orgId(req), clientId(req), userId(req), body);
  res.status(201).json(out);
}));

// Bulk CSV / Excel upload (multipart, field name "file"). Returns a per-row
// summary: created / skipped (duplicates) / failed with reasons.
afterSalesRouter.post('/import', upload.single('file'), wrap(async (req, res) => {
  const file = (req as unknown as { file?: { buffer: Buffer; originalname: string; mimetype: string } }).file;
  if (!file) throw new AppError(400, 'No file uploaded (field "file")', 'NO_FILE');
  const out = await afterSales.importRecords(orgId(req), clientId(req), userId(req), file);
  res.json(out);
}));

// Admin list of after-sales records (newest first), owner names stamped.
afterSalesRouter.get('/records', wrap(async (req, res) => {
  const scope = clientScope(req);
  const rows = await afterSales.listRecords(orgId(req), scope.id, scope.strict, {
    limit: req.query.limit ? Number(req.query.limit) : undefined,
    search: typeof req.query.search === 'string' ? req.query.search : undefined,
  });
  res.json(await stampOwnerNames(rows as any[]));
}));

router.use('/after-sales',
  requireRole('super_admin', 'admin', 'main_admin', 'sub_admin', 'client'),
  rbac.requireModuleAccess('crm_leads'),
  afterSalesRouter);

// Telecaller directory — the marketing assign-to-telecaller picker (and any
// other lead-capable caller) reads this. Client-scoped; lists only telecallers
// in the active tenant. Lead-module gated (marketing employees have it).
router.get('/telecallers', rbac.requireModuleAccess('crm_leads'), wrap(async (req, res) => {
  res.json(await telecaller.listTelecallers(orgId(req), clientId(req)));
}));

// Telecaller "Follow-ups" tab — the caller's own pending follow-up calls
// (open call activities with a due date), soonest first, enriched with the
// linked lead's name + phone. Own-scoped inside the service.
router.get('/telecaller/followups', rbac.requireModuleAccess('crm_activities'), wrap(async (req, res) => {
  const uid = userId(req);
  if (!uid) throw new AppError(401, 'Auth required', 'AUTH_REQUIRED');
  const rows = await telecaller.listFollowupRows(orgId(req), uid);
  res.json(await enrichActivities(rows as Record<string, any>[]));
}));

// ---------- CONVERSATION INTELLIGENCE (recording pipeline + dashboard) ------
// Kick off processing after the client PUT the audio to the signed URL.
router.post('/conversations/:cid/process', rbac.requireModuleAccess('crm_conversation_intel'), wrap(async (req, res) => {
  res.json(await convIntel.markUploaded(convActor(req), req.params.cid));
}));
// Manager/dashboard list — champion name + lead name + insights. Placed BEFORE
// '/conversations/:cid' so the literal path isn't captured by the param route.
router.get('/conversations', rbac.requireModuleAccess('crm_conversation_intel'), wrap(async (req, res) => {
  res.json(await convIntel.listForOrg(convActor(req), {
    lead_id: typeof req.query.lead_id === 'string' ? req.query.lead_id : undefined,
    user_id: typeof req.query.user_id === 'string' ? req.query.user_id : undefined,
    limit: req.query.limit ? Number(req.query.limit) : undefined,
  }));
}));
// Aggregated insights for the manager analytics charts. Placed BEFORE the
// '/conversations/:cid' param route so 'analytics' isn't captured as a :cid.
router.get('/conversations/analytics', rbac.requireModuleAccess('crm_conversation_intel'), wrap(async (req, res) => {
  res.json(await convIntel.analyticsForOrg(convActor(req), {
    user_id: typeof req.query.user_id === 'string' ? req.query.user_id : undefined,
    city: typeof req.query.city === 'string' ? req.query.city : undefined,
    days: req.query.days ? Number(req.query.days) : undefined,
  }));
}));
// Full record incl. insights + a short-lived signed playback URL.
router.get('/conversations/:cid', rbac.requireModuleAccess('crm_conversation_intel'), wrap(async (req, res) => {
  res.json(await convIntel.getOne(convActor(req), req.params.cid));
}));

// ---------- PROPOSALS (fetch a generated proposal + share it) --------------
// Full proposal record + items + a short-lived signed PDF URL (download/save).
router.get('/proposals/:pid', rbac.requireModuleAccess('crm_leads'), wrap(async (req, res) => {
  res.json(await proposals.getProposal(convActor(req), req.params.pid));
}));
// Share a generated proposal: WhatsApp (as a document), or return the signed
// link for email / download / save-to-phone.
router.post('/proposals/:pid/share', rbac.requireModuleAccess('crm_leads'), wrap(async (req, res) => {
  const body = parse(proposalShareSchema, req.body ?? {}) as unknown as { channel: 'whatsapp' | 'email' | 'link'; to?: string; subject?: string; message?: string };
  res.json(await proposals.shareProposal(convActor(req), req.params.pid, body));
}));

// ---------- CONTACTS -------------------------------------------------
const contacts = express.Router();
const contactOpts = { searchColumns: ['first_name','last_name','email','phone'] };
contacts.get('/', wrap(async (req, res) => {
  const scope = clientScope(req);
  const visibleOwnerIds = await crmVisibleOwnerIds(req as AuthRequest);
  const coAssignedIds = await coOwnedScope(req as AuthRequest, 'contact', visibleOwnerIds);
  return res.json(
    await stampAccountNames(await stampOwnerNames(await crud.clientScopedList('crm_contacts', orgId(req), scope.id, req.query, { ...contactOpts, strictClient: scope.strict, visibleOwnerIds, coAssignedIds })))
  );
}));
contacts.post('/', idempotency, wrap(async (req, res) => {
  const parsed = parse(v.contactSchema, req.body);
  const { _consent: consentInput, ...rest } = parsed;
  const payload: Record<string, unknown> = { ...rest, client_id: clientId(req) };
  // DPDP §9 — flag minors at capture from DOB (excluded from profiling / sends).
  payload.is_minor = isMinor(payload.date_of_birth as string | undefined);
  sanitizeOwnerId(req, payload);
  // Validate admin-defined contact custom fields (type coercion, lookup-id
  // canonicalisation, formula stamping) — mirrors the lead/deal/activity paths.
  if (payload.custom_fields !== undefined) {
    payload.custom_fields = await validateAndStampCustomFields(
      orgId(req), (payload.client_id as string | null) ?? null, 'contact',
      payload.custom_fields as Record<string, unknown>,
    );
  }
  let contact: Awaited<ReturnType<typeof crud.create>>;
  try {
    contact = await crud.create('crm_contacts', orgId(req), payload, userId(req));
  } catch (e) { throw friendlyContactDuplicate(e); }
  // DPDP §6 — record consent captured at collection against the new contact.
  if (consentInput && contact?.id) {
    try {
      await consentSvc.recordConsent(
        { orgId: orgId(req), clientId: payload.client_id as string | null ?? null },
        {
          subjectType: 'contact',
          subjectId: contact.id,
          purpose: 'lead_pii',
          consented: consentInput.consented,
          method: consentInput.method ?? 'web_form',
          source: consentInput.source ?? 'contact_create',
          noticeVersion: consentInput.notice_version ?? null,
          actorUserId: userId(req) ?? null,
        },
      );
    } catch (e) {
      console.warn(`[consent] recordConsent on contact create failed: ${(e as Error).message}`);
    }
  }
  res.status(201).json(await stampAccountName(await stampOwnerName(contact)));
}));
contacts.get('/:id', wrap(async (req, res) => res.json(await stampAccountName(await stampOwnerName(await crud.get('crm_contacts', orgId(req), req.params.id, true, clientScope(req).id))))));
contacts.patch('/:id', wrap(async (req, res) => {
  const { _consent: _dropConsent, ...parsed } = parse(v.contactSchema.partial(), req.body);
  const payload = parsed as Record<string, unknown>;
  // DPDP §9 — keep the minor flag in sync when DOB is edited.
  if (payload.date_of_birth !== undefined) {
    payload.is_minor = isMinor(payload.date_of_birth as string | undefined);
  }
  sanitizeOwnerId(req, payload);
  if (payload.custom_fields !== undefined) {
    payload.custom_fields = await validateAndStampCustomFields(
      orgId(req), clientScope(req).id ?? null, 'contact',
      payload.custom_fields as Record<string, unknown>,
    );
  }
  let updated: Awaited<ReturnType<typeof crud.update>>;
  try {
    updated = await crud.update('crm_contacts', orgId(req), req.params.id, payload, userId(req), clientScope(req).id);
  } catch (e) { throw friendlyContactDuplicate(e); }
  res.json(await stampAccountName(await stampOwnerName(updated)));
}));
contacts.delete('/:id', wrap(async (req, res) => { await crud.softDelete('crm_contacts', orgId(req), req.params.id, clientScope(req).id); res.status(204).end(); }));
contacts.get('/:id/activities', wrap(async (req, res) => {
  const visibilityOpts = await activityScopeOpts(req as AuthRequest, true);
  return res.json(
    await enrichActivities(await crud.list('crm_activities', orgId(req), { contact_id: req.params.id, ...req.query }, {
      // Sort by the generated activity_date column (COALESCE of
      // completed_at, due_at, created_at) so the tab reads as a real
      // timeline regardless of whether rows are done or planned.
      defaultSort: { column: 'activity_date', ascending: false },
      ...visibilityOpts,
    }) as Record<string, any>[]),
  );
}));
contacts.get('/:id/deals', wrap(async (req, res) => res.json(
  await crud.list('crm_deals', orgId(req), { primary_contact_id: req.params.id, ...req.query })
)));
contacts.get('/:id/notes', wrap(async (req, res) => res.json(
  await crud.list('crm_notes', orgId(req), { entity_type: 'contact', entity_id: req.params.id, ...req.query }, { softDelete: false })
)));
contacts.get('/:id/emails', wrap(async (req, res) => res.json(await emailsSvc.listLogs(orgId(req), { contact_id: req.params.id }))));
mountCoOwnerRoutes(contacts, 'contact');
router.use('/contacts', rbac.requireModuleAccess('crm_contacts'), contacts);

// ---------- ACCOUNTS -------------------------------------------------
const accounts = express.Router();
accounts.get('/', wrap(async (req, res) => {
  const scope = clientScope(req);
  const visibleOwnerIds = await crmVisibleOwnerIds(req as AuthRequest);
  const coAssignedIds = await coOwnedScope(req as AuthRequest, 'account', visibleOwnerIds);
  // Parent companies (Spark & Ray "groups") are crm_accounts rows with is_group=true. They would
  // otherwise appear in the Accounts list alongside the customer companies (confusing — a company and
  // its parent both show). Default: exclude groups (is_group is NULL or false). `?group=1` returns
  // ONLY the groups — powering the dashboard's "Parent companies" tab. `group` is not a column, so it
  // is stripped before the generic key→eq filter runs.
  const groupsOnly = ['1', 'true', 'yes'].includes(String((req.query as Record<string, unknown>).group ?? '').toLowerCase());
  const { group: _groupFlag, ...listQuery } = req.query as Record<string, unknown>;
  const { rows, total, page, limit } = await crud.clientScopedListWithCount('crm_accounts', orgId(req), scope.id, listQuery, {
    searchColumns: ['name', 'domain', 'industry'], strictClient: scope.strict, visibleOwnerIds, coAssignedIds,
    extraFilters: (q: any) => (groupsOnly ? q.eq('is_group', true) : q.not('is_group', 'is', true)),
  });
  // Same `data` as before (the first 50 rows unless page / limit are sent), so existing callers are unchanged. Additive:
  // each row carries its deal / contact rollups (open + won deal count and value, contact count) and the response carries
  // `pagination`, so the dashboard can page and count the whole list instead of the first page.
  const data = await accountRollups.stampAccountRollups(orgId(req), await stampOwnerNames(rows as Record<string, any>[]));
  return res.json({
    success: true,
    data,
    pagination: {
      total, page, limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      hasNext: page * limit < total,
      hasPrev: page > 1,
    },
  });
}));
/**
 * Spark & Ray: Outcome now lives on the ACTIVITY, not the account, so an account no longer needs one. The column and
 * any value already stored stay (shown read-only on the account); a value that is sent is kept (trimmed, blank = none).
 * For every other client the key is dropped, so their account writes are unchanged.
 */
function applyAccountOutcome(clientIdForRow: string | null | undefined, payload: Record<string, unknown>): void {
  if (!isB2bClient(clientIdForRow)) { delete payload.outcome; return; }
  if ('outcome' in payload) {
    const o = typeof payload.outcome === 'string' ? payload.outcome.trim() : '';
    payload.outcome = o || null;
  }
}
/**
 * Manual-create duplicate guard. Looks for a NON-deleted account in the SAME org + client
 * scope whose name equals the submitted name (trimmed, case-insensitive) and returns the
 * existing { id, name } or null. The web "New Account" form pre-checks, but this 409 is the
 * authoritative backstop.
 *
 * Injection-guarded: the name is run through `sanitisePostgrestSearch` (strips the ilike
 * wildcards `% _ *` and the or-filter syntax `(),"\`) before it reaches the PostgREST
 * `.ilike` filter, so a value can never smuggle extra predicates in; the final decision is
 * a plain trimmed/lower-case string compare in JS, so the match is exact rather than a
 * wildcard contains. Scoped to `orgId(req)` + the request's client scope exactly as create
 * stamps the row (`client_id = clientId(req)`, null = the org-level bucket), so a same name
 * under a different client or org is never matched.
 */
async function findDuplicateAccountByName(req: Request, rawName: string): Promise<{ id: string; name: string } | null> {
  const wanted = String(rawName ?? '').trim();
  if (!wanted) return null;
  const safe = sanitisePostgrestSearch(wanted);
  if (!safe) return null; // nothing safe to match on (name was only reserved characters)
  const scope = clientScope(req);
  let q = supabaseAdmin
    .from('crm_accounts')
    .select('id,name')
    .eq('org_id', orgId(req))
    .is('deleted_at', null)
    .ilike('name', safe);
  // Mirror how the created row is scoped: client_id = clientId(req) (null → the org-level bucket).
  q = scope.id ? q.eq('client_id', scope.id) : q.is('client_id', null);
  const { data, error } = await q.limit(50);
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  const wantedLc = wanted.toLowerCase();
  const hit = (data ?? []).find((r: { id: string; name: string | null }) => String(r.name ?? '').trim().toLowerCase() === wantedLc);
  return hit ? { id: hit.id, name: (hit.name as string) ?? wanted } : null;
}
accounts.post('/', idempotency, wrap(async (req, res) => {
  const parsed = parse(v.accountSchema, req.body);
  // Block a same-name duplicate in this org + client scope (manual "New Account"). Authoritative backstop.
  const dup = await findDuplicateAccountByName(req, parsed.name);
  if (dup) {
    return res.status(409).json({
      success: false,
      error: `An account named "${dup.name}" already exists`,
      code: 'DUPLICATE_ACCOUNT',
      existing: { id: dup.id, name: dup.name },
    });
  }
  const payload: Record<string, unknown> = { ...parsed, client_id: clientId(req) };
  applyAccountOutcome(payload.client_id as string | null, payload);
  sanitizeOwnerId(req, payload);
  if (payload.custom_fields !== undefined) {
    payload.custom_fields = await validateAndStampCustomFields(
      orgId(req), (payload.client_id as string | null) ?? null, 'account',
      payload.custom_fields as Record<string, unknown>,
    );
  }
  res.status(201).json(await stampOwnerName(await writeAccountResilient(payload, 'create', (p) => crud.create('crm_accounts', orgId(req), p, userId(req)))));
}));
// Duplicate accounts: find likely duplicates, then merge them into one. Registered BEFORE `/:id` so "similar" and
// "merge" are never captured as an account id.
accounts.get('/similar', wrap(async (req, res) => {
  const scope = clientScope(req);
  const visibleOwnerIds = await crmVisibleOwnerIds(req as AuthRequest);
  const data = await accountMerge.findSimilarAccountGroups({
    orgId: orgId(req), clientId: scope.id, visibleOwnerIds,
    minScore: accountMerge.parseMinScore(req.query.min_score),
  });
  res.json({ success: true, data });
}));
// Admin-only (isTenantAdmin, enforced in the service). `dry_run: true` only counts and writes nothing.
accounts.post('/merge', wrap(async (req, res) => {
  const body = parse(v.accountMergeSchema, req.body);
  const data = await accountMerge.mergeAccounts(
    { orgId: orgId(req), clientId: clientScope(req).id, user: (req as AuthRequest).user },
    body as accountMerge.MergeInput,
  );
  if (!data.dry_run) {
    await audit(req as AuthRequest, 'account.merge', 'crm_accounts', data.kept?.id ?? body.keep_id, null, null,
      { keep_id: body.keep_id, merged_ids: data.merged_ids, moved: data.moved, skipped: data.skipped });
  }
  res.json({ success: true, data });
}));
accounts.get('/:id', wrap(async (req, res) => res.json(await stampOwnerName(await crud.get('crm_accounts', orgId(req), req.params.id, true, clientScope(req).id)))));
accounts.patch('/:id', wrap(async (req, res) => {
  const payload = parse(v.accountSchema.partial(), req.body) as Record<string, unknown>;
  if ('outcome' in payload) {
    // Decided by the account's own client, so an admin without an X-Client-Id header is treated the same way.
    const acct = await crud.get('crm_accounts', orgId(req), req.params.id, true, clientScope(req).id) as Record<string, any>;
    applyAccountOutcome((acct.client_id as string | null) ?? null, payload);
  }
  sanitizeOwnerId(req, payload);
  if (payload.custom_fields !== undefined) {
    payload.custom_fields = await validateAndStampCustomFields(
      orgId(req), clientScope(req).id ?? null, 'account',
      payload.custom_fields as Record<string, unknown>,
    );
  }
  const updated = await stampOwnerName(await writeAccountResilient(payload, 'patch', (p) => crud.update('crm_accounts', orgId(req), req.params.id, p, userId(req), clientScope(req).id)));
  // Renaming an account must flow through to its leads: their title (display_name) and the identity
  // strip's Account box are baked from the account name, so re-derive them for every linked lead.
  // Best-effort — the account update already succeeded; a cascade hiccup never fails the response.
  if (typeof payload.name === 'string') {
    const newName = ((updated as Record<string, unknown> | null)?.name as string | undefined) ?? (payload.name as string);
    await visitBridge.recomputeLeadNamesForAccount(orgId(req), req.params.id, newName);
  }
  res.json(updated);
}));
accounts.delete('/:id', wrap(async (req, res) => { await crud.softDelete('crm_accounts', orgId(req), req.params.id, clientScope(req).id); res.status(204).end(); }));
accounts.get('/:id/contacts', wrap(async (req, res) => res.json(
  await crud.list('crm_contacts', orgId(req), { account_id: req.params.id, ...req.query })
)));
accounts.get('/:id/deals', wrap(async (req, res) => res.json(
  await dealLineMakeBrand.stampDealRollups(orgId(req), await crud.list('crm_deals', orgId(req), { account_id: req.params.id, ...req.query }) as Record<string, any>[])
)));
// Leads linked to this account (account_id), org-scoped exactly like the contacts handler.
// Older tenants' crm_leads predate the account_id column — treat that one missing column as
// "no linked leads" (empty list) rather than a 500, matching how owners.helper.ts degrades.
accounts.get('/:id/leads', wrap(async (req, res) => {
  try {
    const rows = await crud.list('crm_leads', orgId(req), { account_id: req.params.id, ...req.query }) as Array<Record<string, unknown>>;
    // Stamp the nodal (primary) contact's name so the account's "what's missing" panel can tell a lead
    // that HAS a contact from one that doesn't — the primary contact lives in crm_lead_contacts, not on
    // the lead row, so an unstamped list makes every lead read as "missing a contact".
    await stampPrimaryContactOnLeads(orgId(req), rows);
    return res.json(rows);
  } catch (e) {
    if (blamesOptional(e as DbError, ['account_id'])) return res.json([]);
    throw e;
  }
}));
accounts.get('/:id/activities', wrap(async (req, res) => {
  const visibilityOpts = await activityScopeOpts(req as AuthRequest, true);
  return res.json(
    await enrichActivities(await crud.list('crm_activities', orgId(req), { account_id: req.params.id, ...req.query }, {
      // Sort by the generated activity_date column (COALESCE of
      // completed_at, due_at, created_at) so the tab reads as a real
      // timeline regardless of whether rows are done or planned.
      defaultSort: { column: 'activity_date', ascending: false },
      ...visibilityOpts,
    }) as Record<string, any>[]),
  );
}));
accounts.get('/:id/notes', wrap(async (req, res) => res.json(
  await crud.list('crm_notes', orgId(req), { entity_type: 'account', entity_id: req.params.id, ...req.query }, { softDelete: false })
)));
// ---- Documents: reference files (price lists, contracts, spec sheets) attached to an account ----
// The bytes already live in BUCKET_MATERIALS by the time this runs — the dashboard uploads via the
// existing POST /api/v1/upload/material first, then calls this route with the returned path to record
// the link. `bucket` is never taken from the request body: it is always this known constant, so a
// caller cannot point a document row at storage this route doesn't control.
const ACCOUNT_DOCS_BUCKET = process.env.BUCKET_MATERIALS || 'kinematic-materials';
accounts.get('/:id/documents', wrap(async (req, res) => {
  await crud.get('crm_accounts', orgId(req), req.params.id, true, clientScope(req).id); // 404s if not this tenant's
  res.json(await accountDocsSvc.listAccountDocuments(orgId(req), req.params.id));
}));
accounts.post('/:id/documents', wrap(async (req, res) => {
  const acc = await crud.get('crm_accounts', orgId(req), req.params.id, true, clientScope(req).id) as Record<string, any>;
  const body = parse(v.accountDocumentSchema, req.body);
  const doc = await accountDocsSvc.createAccountDocument({
    orgId: orgId(req), clientId: (acc.client_id as string | null) ?? null, accountId: req.params.id,
    uploadedBy: userId(req) ?? null, name: body.name, fileName: body.file_name,
    contentType: body.content_type ?? null, sizeBytes: body.size_bytes ?? null,
    bucket: ACCOUNT_DOCS_BUCKET, path: body.path,
  });
  res.status(201).json(doc);
}));
accounts.delete('/:id/documents/:documentId', wrap(async (req, res) => {
  await crud.get('crm_accounts', orgId(req), req.params.id, true, clientScope(req).id);
  await accountDocsSvc.deleteAccountDocument(orgId(req), req.params.id, req.params.documentId);
  res.status(204).end();
}));
accounts.post('/:id/summarize', wrap(async (req, res) =>
  res.json({ text: await summarizeSvc.summarizeAccount(orgId(req), clientId(req), req.params.id) })));
// Sites (plants) under an account.
accounts.get('/:id/sites', wrap(async (req, res) => res.json(
  await crud.list('crm_sites', orgId(req), { account_id: req.params.id, ...req.query }, { defaultSort: { column: 'name', ascending: true } })
)));
// One payload the field app pre-fills from when a rep opens an existing
// company: account + its sites + contacts + open deals.
accounts.get('/:id/bundle', wrap(async (req, res) => res.json(
  await visitBridge.getAccountBundle(bridgeCtx(req), req.params.id)
)));
// Management timeline for one customer: every visit / form / follow-up, which FEs
// visited and what each captured. Tenant-scoped exactly like /bundle.
accounts.get('/:id/timeline', wrap(async (req, res) => res.json(
  await visitBridge.getAccountTimeline(bridgeCtx(req), req.params.id)
)));
// ---- Connected-B2B account journey: contact-attributed updates + the end-to-end journey ----
// Only for a connected-B2B client's account (decided by the account's own client_id, so an admin
// without an X-Client-Id header still works); anyone else gets a plain 404.
async function b2bAccount(req: Request): Promise<Record<string, any>> {
  const acc = await crud.get('crm_accounts', orgId(req), req.params.id, true, clientScope(req).id) as Record<string, any>;
  if (!isB2bClient(acc.client_id as string | null)) throw new AppError(404, 'Not found', 'NOT_FOUND');
  return acc;
}
accounts.get('/:id/updates', wrap(async (req, res) => {
  await b2bAccount(req);
  res.json(await accountJourney.listAccountUpdates(orgId(req), req.params.id));
}));
accounts.post('/:id/updates', idempotency, wrap(async (req, res) => {
  const acc = await b2bAccount(req);
  const body = parse(v.accountUpdateSchema, req.body);
  res.status(201).json(await accountJourney.createAccountUpdate({
    orgId: orgId(req), clientId: (acc.client_id as string | null) ?? null, userId: userId(req) ?? null,
    accountId: req.params.id, body: body.body, contactId: body.contact_id ?? null,
  }));
}));
accounts.patch('/:id/updates/:updateId', wrap(async (req, res) => {
  await b2bAccount(req);
  const body = parse(v.accountUpdateSchema.partial(), req.body);
  res.json(await accountJourney.updateAccountUpdate({
    orgId: orgId(req), userId: userId(req) ?? null, isAdmin: isTenantAdmin((req as AuthRequest).user),
    accountId: req.params.id, updateId: req.params.updateId, body: body.body, contactId: body.contact_id,
  }));
}));
accounts.delete('/:id/updates/:updateId', wrap(async (req, res) => {
  await b2bAccount(req);
  await accountJourney.deleteAccountUpdate({
    orgId: orgId(req), userId: userId(req) ?? null, isAdmin: isTenantAdmin((req as AuthRequest).user),
    accountId: req.params.id, updateId: req.params.updateId,
  });
  res.status(204).end();
}));
// The whole story of one customer — lead → account → contacts → visits & forms → follow-ups → deals → expenses.
accounts.get('/:id/journey', wrap(async (req, res) => {
  await b2bAccount(req);
  const timeline = await visitBridge.getAccountTimeline(bridgeCtx(req), req.params.id);
  res.json(await accountJourney.buildAccountJourney({ orgId: orgId(req), accountId: req.params.id, timeline: timeline as never }));
}));
mountCoOwnerRoutes(accounts, 'account');
router.use('/accounts', rbac.requireModuleAccess('crm_accounts'), accounts);

// ---------- SITES (plants) -------------------------------------------
const sites = express.Router();
sites.get('/', wrap(async (req, res) => {
  const scope = clientScope(req);
  return res.json(await crud.clientScopedList('crm_sites', orgId(req), scope.id, req.query, {
    searchColumns: ['name', 'city', 'state', 'code'], strictClient: scope.strict,
    defaultSort: { column: 'name', ascending: true },
  }));
}));
sites.post('/', wrap(async (req, res) => {
  const payload: Record<string, unknown> = { ...parse(v.siteSchema, req.body), client_id: clientId(req) };
  res.status(201).json(await crud.create('crm_sites', orgId(req), payload, userId(req)));
}));
sites.get('/:id', wrap(async (req, res) => res.json(await crud.get('crm_sites', orgId(req), req.params.id, true, clientScope(req).id))));
sites.patch('/:id', wrap(async (req, res) => {
  const payload = parse(v.siteUpdateSchema, req.body) as Record<string, unknown>;
  res.json(await crud.update('crm_sites', orgId(req), req.params.id, payload, userId(req), clientScope(req).id));
}));
sites.delete('/:id', wrap(async (req, res) => { await crud.softDelete('crm_sites', orgId(req), req.params.id, clientScope(req).id); res.status(204).end(); }));
router.use('/sites', rbac.requireModuleAccess('crm_accounts'), sites);

// ---------- VISITS (plant trips) -------------------------------------
const visits = express.Router();
visits.get('/', wrap(async (req, res) => {
  const scope = clientScope(req);
  return res.json(await crud.clientScopedList('crm_visits', orgId(req), scope.id, req.query, {
    strictClient: scope.strict, defaultSort: { column: 'visit_date', ascending: false },
  }));
}));
visits.post('/', wrap(async (req, res) => {
  const payload: Record<string, unknown> = { ...parse(v.visitSchema, req.body), client_id: clientId(req), user_id: userId(req) };
  res.status(201).json(await crud.create('crm_visits', orgId(req), payload, userId(req)));
}));
visits.get('/:id', wrap(async (req, res) => res.json(await crud.get('crm_visits', orgId(req), req.params.id, true, clientScope(req).id))));
visits.patch('/:id', wrap(async (req, res) => {
  const payload = parse(v.visitUpdateSchema, req.body) as Record<string, unknown>;
  res.json(await crud.update('crm_visits', orgId(req), req.params.id, payload, userId(req), clientScope(req).id));
}));
visits.delete('/:id', wrap(async (req, res) => { await crud.softDelete('crm_visits', orgId(req), req.params.id, clientScope(req).id); res.status(204).end(); }));
router.use('/visits', rbac.requireModuleAccess('crm_accounts'), visits);

// ---------- VISIT INTAKE ---------------------------------------------
// Resolve (find-or-create) customer + plant + people met and open a visit,
// de-duping against existing CRM records. Returns the ids the app then stamps
// onto each product-form submission.
router.post('/visit-intake', rbac.requireModuleAccess('crm_accounts'), wrap(async (req, res) => {
  const payload = parse(v.visitIntakeSchema, req.body) as visitBridge.VisitIntakeInput;
  res.status(201).json(await visitBridge.resolveVisitIntake(bridgeCtx(req), payload));
}));

// ---------- DEALS ----------------------------------------------------
const deals = express.Router();
deals.get('/', wrap(async (req, res) => {
  const scope = clientScope(req);
  const visibleOwnerIds = await crmVisibleOwnerIds(req as AuthRequest);
  const coOwnedIds = await coOwnedScope(req as AuthRequest, 'deal', visibleOwnerIds);
  const [{ rows, total, page, limit }, totals, isSteel] = await Promise.all([
    dealsSvc.listDealsWithCount(orgId(req), req.query, scope.id, { strictClient: scope.strict, visibleOwnerIds, coOwnedIds }),
    dealsSvc.dealsTotals(orgId(req), req.query, scope.id, { strictClient: scope.strict, visibleOwnerIds, coOwnedIds }),
    isSteelDealerClient(scope.id),
  ]);
  // Decorate with owner + linked-lead name/phone + dealer name so the
  // deals list (web + mobile) can render "Dealer: Ravi Kumar · Lead:
  // 98765 43210" without resolving UUIDs client-side.
  const stamped = await dealLineMakeBrand.stampDealRollups(orgId(req), await stampDealerNames(await stampLinkedEntityNames(await stampOwnerNames(rows) as never[]) as never[]) as Record<string, any>[]);
  // Flatten the embedded stage relation to stage_name / stage_type / stage_color so the deals
  // list renders the stage (the row only carries stage_id + the nested crm_deal_stages object).
  // Mirrors the single-deal GET and the CSV export; without it the list's Stage column is blank.
  const withStage = (stamped as Array<Record<string, any>>).map((r) => {
    const st = (r.crm_deal_stages as { name?: string | null; stage_type?: string | null; color?: string | null } | null) || null;
    return { ...r, stage_name: st?.name ?? null, stage_type: st?.stage_type ?? null, stage_color: st?.color ?? null };
  });
  res.json({
    success: true,
    data: withStage,
    // Value + volume summed across the whole filtered set (all pages).
    // Volume (kg/MT) is a steel-dealer concept (weight-priced deals — SRS/Tata,
    // BMW, PASA); it is meaningless for other tenants like the parent Kinematic
    // org, so we don't surface a total for them (the client sums to 0 → the
    // "Total volume" tile stays hidden). Steel-dealer detection is list-or-flag.
    totals: { value: totals.total_value, volume_kg: isSteel ? totals.total_volume_kg : 0 },
    pagination: {
      total, page, limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      hasNext: page * limit < total,
      hasPrev: page > 1,
    },
  });
}));
// CSV export of every deal visible to the caller. Mirrors the
// activities/export pattern: paginated fetch up to MAX rows so a
// massive org can't OOM the server, then enriched in batch with
// lead / contact / account / owner names and the line-items
// breakdown captured at convert time.
deals.get('/export', wrap(async (req, res) => {
  const scope = clientScope(req);
  const visibleOwnerIds = await crmVisibleOwnerIds(req as AuthRequest);
  const PAGE = 200;
  const MAX  = 10000;
  const rows: any[] = [];
  // Date-wise by default: newest deals first, so a lead's multiple deals
  // read chronologically in the sheet. An explicit ?sort= still wins.
  const exportSort = (req.query.sort as string) ? {} : { sort: 'created_at', order: 'desc' };
  for (let page = 1; rows.length < MAX; page++) {
    const { rows: chunk } = await dealsSvc.listDealsWithCount(
      orgId(req), { ...req.query, ...exportSort, limit: PAGE, page }, scope.id, { strictClient: scope.strict, visibleOwnerIds },
    );
    rows.push(...(chunk as any[]));
    if ((chunk as any[]).length < PAGE) break;
  }
  const limited = rows.slice(0, MAX);
  const stamped = await stampDealerNames(await stampOwnerNames(limited) as never[]);
  // Reuse the shared linked-entity decorator so the CSV reads
  // "Acme Steel" instead of a UUID. Deals' primary-contact column is
  // named `primary_contact_id` though, while the decorator expects
  // `contact_id` — alias it on the way in, strip on the way out so
  // we don't accidentally clobber the original column name on the
  // returned row.
  const aliased = stamped.map((r: any) => ({ ...r, contact_id: r.primary_contact_id ?? null }));
  const enriched = await stampLinkedEntityNames(aliased as any[]);

  // Resolve stage_name from the embedded crm_deal_stages relation —
  // listDealsWithCount selects it as `crm_deal_stages` (an object).
  // Flatten to a single string so the CSV stays one column.
  // Resolve every product id referenced by closed_quantities once so the
  // per-row map below can read names without a per-row DB hit.
  const allClosedPids = new Set<string>();
  for (const r of enriched as any[]) {
    const cq = (r?.custom_fields as Record<string, unknown> | undefined)?.closed_quantities as Record<string, unknown> | undefined;
    if (cq && typeof cq === 'object') Object.keys(cq).forEach((k) => allClosedPids.add(k));
  }
  let productNameById = new Map<string, string>();
  if (allClosedPids.size > 0) {
    const { data: prodRows } = await supabaseAdmin.from('crm_products')
      .select('id, name').eq('org_id', orgId(req)).in('id', Array.from(allClosedPids));
    productNameById = new Map((prodRows ?? []).map((p) => [p.id as string, (p.name as string) || (p.id as string).slice(0, 8)]));
  }
  const flat = enriched.map((r: any) => {
    const stage = r.crm_deal_stages || null;
    const cf    = (r.custom_fields || {}) as Record<string, unknown>;
    const lines = Array.isArray((cf as any).line_items) ? ((cf as any).line_items as any[]) : [];
    // Render each line as "ProductName (Npc, Kkg, ₹Subtotal)" joined by
    // "; " — a single column is easier to filter in Excel than N
    // variable-width product columns, and the per-row math is already
    // captured during convert so we don't recompute.
    const lineItemsStr = lines.map((l) => {
      const parts: string[] = [];
      if (l.pieces    != null) parts.push(`${Number(l.pieces).toLocaleString()}pc`);
      if (l.volume_kg != null) parts.push(`${Number(l.volume_kg).toLocaleString()}kg`);
      if (l.subtotal  != null) parts.push(`₹${Number(l.subtotal).toLocaleString()}`);
      const name = l.product_name || l.product_id || 'Product';
      return parts.length ? `${name} (${parts.join(', ')})` : String(name);
    }).join('; ');
    const totalPieces = lines.reduce((s: number, l: any) => s + (Number(l.pieces)    || 0), 0);
    const totalKg     = Number((cf as any).volume_kg ?? lines.reduce((s: number, l: any) => s + (Number(l.volume_kg) || 0), 0));

    // Closed quantities — what the rep recorded in the deal Products
    // card. Render as "ProductName: qty; ProductName: qty" so a single
    // column stays Excel-friendly. Sum into total_closed for analytics.
    const closedMap = ((cf as any).closed_quantities ?? {}) as Record<string, unknown>;
    const closedPairs = Object.entries(closedMap).filter(([, v]) => Number(v) > 0);
    const closedStr = closedPairs
      .map(([pid, qty]) => `${productNameById.get(pid) ?? pid.slice(0, 8)}: ${Number(qty).toLocaleString()}`)
      .join('; ');
    const totalClosed = closedPairs.reduce((s, [, v]) => s + (Number(v) || 0), 0);

    return {
      ...r,
      stage_name:   stage?.name ?? null,
      total_pieces: totalPieces > 0 ? totalPieces : null,
      total_kg:     totalKg > 0 ? totalKg : null,
      line_items_str: lineItemsStr || null,
      closed_qty_str: closedStr || null,
      total_closed_qty: totalClosed > 0 ? totalClosed : null,
      tags_str:     Array.isArray(r.tags) ? r.tags.join(', ') : null,
      probability_pct: r.probability != null ? `${Math.round(Number(r.probability) * 100)}%` : null,
    };
  });
  // Append admin-defined deal custom fields after the built-in columns.
  // Same flattening + stamping as leads/export so the CSV writer below
  // reads each value via the synthetic custom__<field_key> column.
  const customCols = await listCustomFieldColumns(orgId(req), 'deal');
  const lookupLabels = await resolveLookupLabels(flat as any[], customCols);
  const flatWithCustom = stampCustomFieldValues(flat as any[], customCols, lookupLabels);

  const cols: Array<{ key: string; label: string }> = [
    { key: 'name',                label: 'Name' },
    { key: 'stage_name',          label: 'Stage' },
    { key: 'status',              label: 'Status' },
    { key: 'amount',              label: 'Amount' },
    { key: 'currency',            label: 'Currency' },
    { key: 'probability_pct',     label: 'Probability' },
    { key: 'expected_close_date', label: 'Expected Close Date' },
    { key: 'lead_name',           label: 'Source Lead' },
    { key: 'lead_phone',          label: 'Source Lead Phone' },
    { key: 'dealer_name',         label: 'Dealer' },
    { key: 'account_name',        label: 'Account' },
    { key: 'contact_name',        label: 'Primary Contact' },
    { key: 'owner_name',          label: 'Owner' },
    { key: 'total_pieces',        label: 'Total Pieces' },
    { key: 'total_kg',            label: 'Total Volume (kg)' },
    { key: 'line_items_str',      label: 'Line Items' },
    { key: 'closed_qty_str',      label: 'Closed Quantities' },
    { key: 'total_closed_qty',    label: 'Total Closed Qty' },
    { key: 'tags_str',            label: 'Tags' },
    { key: 'won_at',              label: 'Won At' },
    { key: 'lost_at',             label: 'Lost At' },
    { key: 'lost_reason',         label: 'Lost Reason' },
    { key: 'created_at',          label: 'Created At' },
    ...customCols.map((c) => ({ key: c.key, label: c.label })),
  ];
  const escape = (v: unknown): string => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  const header = cols.map((c) => c.label).join(',');
  const body = flatWithCustom.map((r: any) =>
    cols.map((c) => escape((r as Record<string, unknown>)[c.key])).join(',')
  ).join('\n');
  const csv = `${header}\n${body}\n`;
  const filename = `deals-${new Date().toISOString().slice(0, 10)}.csv`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(csv);
}));
deals.post('/', idempotency, wrap(async (req, res) => {
  const { items: dealItems, quotation_no: quotationNo, convert_lead: convertLead, ...parsed } = parse(v.dealSchema, req.body);
  // client_id derived server-side from scope, never from body (SECURITY_AUDIT H-2).
  const payload: Record<string, any> = { ...parsed, client_id: clientId(req) };
  sanitizeOwnerId(req, payload);
  const b2bDeal = isB2bClient(clientId(req));
  let preparedLines: Array<Record<string, unknown>> | null = null;
  if (b2bDeal) {
    // Connected-B2B: a deal belongs to the customer account. A deal raised from a converted lead
    // inherits that lead's account, so several deals per lead/account all roll up to one customer.
    // "Convert to deal": convert the lead first (account created / reused, no old-style deal), then attach the deal
    // built from the full deal form to that account and contact.
    if (convertLead && payload.lead_id) {
      const { data: src } = await supabaseAdmin.from('crm_leads').select('status, converted_account_id, converted_contact_id')
        .eq('org_id', orgId(req)).eq('id', payload.lead_id).is('deleted_at', null).maybeSingle();
      if (!src) throw new AppError(404, 'Lead not found', 'NOT_FOUND');
      if (src.status === 'converted') {
        payload.account_id = payload.account_id || src.converted_account_id || undefined;
      } else {
        const conv = await leadsSvc.convertLead(orgId(req), payload.lead_id, { create_deal: false }, userId(req));
        payload.account_id = payload.account_id || conv.account_id || undefined;
        payload.primary_contact_id = payload.primary_contact_id || conv.contact_id || undefined;
      }
    }
    // A deal raised against a lead (and no explicit account) belongs to that lead's account: the account it was converted
    // into, else the company account the lead was resolved to. Any number of deals may hang off one lead.
    let accountFromLead = false;
    if (!payload.account_id && payload.lead_id) {
      let { data: ld, error: ldErr } = await supabaseAdmin.from('crm_leads').select('converted_account_id, account_id')
        .eq('org_id', orgId(req)).eq('id', payload.lead_id).maybeSingle();
      if (ldErr) {
        // crm_leads.account_id is not in this database yet: fall back to the conversion link alone.
        ({ data: ld } = await supabaseAdmin.from('crm_leads').select('converted_account_id')
          .eq('org_id', orgId(req)).eq('id', payload.lead_id).maybeSingle());
      }
      const fromLead = (ld as { converted_account_id?: string | null; account_id?: string | null } | null);
      const derived = fromLead?.converted_account_id || fromLead?.account_id;
      if (derived) { payload.account_id = derived; accountFromLead = true; }
    }
    if (payload.account_id) {
      const { data: ac } = await supabaseAdmin.from('crm_accounts').select('id')
        .eq('org_id', orgId(req)).eq('id', payload.account_id).is('deleted_at', null).maybeSingle();
      if (!ac) {
        // An account the caller named must exist; one inferred from the lead that has since gone is just dropped.
        if (!accountFromLead) throw new AppError(400, 'That customer account was not found', 'VALIDATION');
        payload.account_id = undefined;
      }
    }
    if (typeof quotationNo === 'string' && quotationNo.trim()) payload.quotation_no = quotationNo.trim();
    if (dealItems?.length) {
      payload.amount = dealItems.reduce((sum, it) => sum + (it.quantity ?? 1) * it.unit_price, 0);
      // Make / brand / MAC funnel reference / order value per line: validated for ALL lines before the deal is written,
      // so a bad line never leaves a half-created deal.
      preparedLines = await dealLineMakeBrand.prepareDealItems(orgId(req), dealItems);
    }
  }
  await dealSections.applyDealSections({ orgId: orgId(req), clientId: payload.client_id as string | null, payload });
  const createdDeal = await dealsSvc.createDeal(orgId(req), payload, userId(req));
  if (b2bDeal && dealItems?.length) {
    let position = 0;
    for (const it of dealItems) {
      await productsSvc.addLineItem(orgId(req), (createdDeal as { id: string }).id, {
        product_id: it.product_id ?? null, name: it.name, quantity: it.quantity ?? 1,
        unit_price: it.unit_price, position: position,
      }, userId(req), { clientId: clientId(req), resolvedCustomFields: preparedLines?.[position] ?? undefined });
      position++;
    }
  }
  // Point the converted lead at the deal it produced (convertLead ran without one).
  if (b2bDeal && convertLead && payload.lead_id) {
    await supabaseAdmin.from('crm_leads').update({ converted_deal_id: (createdDeal as { id: string }).id })
      .eq('org_id', orgId(req)).eq('id', payload.lead_id).is('converted_deal_id', null);
  }
  res.status(201).json((await dealSections.stampDealPeopleNames([await stampOwnerName(createdDeal)] as Record<string, any>[]))[0]);
}));
deals.get('/:id', wrap(async (req, res) => {
  // Same decorations as the list: linked-lead name/phone + dealer name,
  // so the deal detail page shows the lead's mobile + dealer without
  // extra client-side fetches.
  const deal = await stampOwnerName(await dealsSvc.getDeal(orgId(req), req.params.id));
  // Flatten the embedded stage relation to stage_name / stage_type / stage_color so the
  // deal-detail "Stage" field (reads deal.stage_name) is populated — the list route already
  // does this, but the single GET only returned the nested crm_deal_stages object, leaving
  // the detail page's Stage field blank even when a stage was chosen at create time.
  const dealStage = (deal as { crm_deal_stages?: { name?: string | null; stage_type?: string | null; color?: string | null } | null }).crm_deal_stages || null;
  (deal as Record<string, unknown>).stage_name  = dealStage?.name ?? null;
  (deal as Record<string, unknown>).stage_type  = dealStage?.stage_type ?? null;
  (deal as Record<string, unknown>).stage_color = dealStage?.color ?? null;
  const [decorated] = await stampDealerNames(await stampLinkedEntityNames([deal] as never[]) as never[]);
  const [withPeople] = await dealSections.stampDealPeopleNames([decorated] as Record<string, any>[]);
  res.json((await dealLineMakeBrand.stampDealRollups(orgId(req), [withPeople]))[0]);
}));
deals.patch('/:id', wrap(async (req, res) => {
  const { items: _ignoredItems, quotation_no: quotationNo, ...payload } = parse(v.dealUpdateSchema, req.body);
  sanitizeOwnerId(req, payload);
  // Price lock — a deal's amount / product basket / volume are fixed once it is
  // CLOSED (won/lost) so captured close-out figures never drift. While the deal
  // is still OPEN the rep may edit the Products of Interest basket and the header
  // amount tracks the basket total. Enforced here (not inside updateDeal) so
  // winDeal's deliberate close-out amount still flows through the shared service.
  const existing = await dealsSvc.getDeal(orgId(req), req.params.id) as { status?: string | null; client_id?: string | null; created_at?: string | null };
  // The quotation number is a connected-B2B field ('' clears it); every other client ignores it.
  if (quotationNo !== undefined && isB2bClient(existing?.client_id)) {
    (payload as Record<string, unknown>).quotation_no = (quotationNo ?? '').trim() || null;
  }
  // Connected-B2B deal sections (pricing / product trial / people): dropped for every other client.
  await dealSections.applyDealSections({
    orgId: orgId(req), clientId: existing?.client_id ?? null, payload: payload as Record<string, unknown>,
    existing: existing as unknown as Record<string, unknown>,
  });
  if (dealsSvc.isDealClosed(existing?.status)) {
    dealsSvc.stripLockedDealFields(payload);
  } else if (
    // Maa Mansha: a deal's amount + product basket freeze DEAL_AMOUNT_LOCK_DAYS
    // (3) days after it was created — but only for own-scope reps. Owner/Admin
    // (team/all scope) fall through and can still adjust it; their change is
    // recorded in the amount-change history by updateDeal like any other edit.
    // Enforced at the route (not in updateDeal) for the same reason the
    // closed-deal lock is: winDeal's deliberate close-out amount must still flow.
    isMaaMansha(existing?.client_id)
    && crmOwnScope(req, (req as AuthRequest).user)
    && existing?.created_at
    && (Date.now() - new Date(existing.created_at).getTime()) > DEAL_AMOUNT_LOCK_DAYS * 86_400_000
  ) {
    dealsSvc.stripLockedDealFields(payload);
  } else {
    dealsSvc.applyOpenDealBasketAmount(payload);
  }
  res.json((await dealSections.stampDealPeopleNames([await stampOwnerName(await dealsSvc.updateDeal(orgId(req), req.params.id, payload, userId(req)))] as Record<string, any>[]))[0]);
}));
deals.delete('/:id', wrap(async (req, res) => { await dealsSvc.deleteDeal(orgId(req), req.params.id); res.status(204).end(); }));
deals.post('/:id/move-stage', wrap(async (req, res) => {
  const { stage_id } = parse(v.moveStageSchema, req.body);
  res.json(await dealsSvc.moveStage(orgId(req), req.params.id, stage_id, userId(req)));
}));
deals.post('/:id/win', wrap(async (req, res) => res.json(await dealsSvc.winDeal(orgId(req), req.params.id, parse(v.winSchema, req.body), userId(req)))));
deals.post('/:id/lose', wrap(async (req, res) => res.json(await dealsSvc.loseDeal(orgId(req), req.params.id, parse(v.loseSchema, req.body), userId(req)))));
deals.post('/:id/win-probability', wrap(async (req, res) => res.json(await winSvc.compute(orgId(req), clientId(req), req.params.id))));
deals.post('/:id/next-action', wrap(async (req, res) => res.json(await nbaSvc.compute(orgId(req), clientId(req), req.params.id, true))));
// What was spent on this deal, as a total and as a % of its amount (same privacy rule as the lead roll-up).
deals.get('/:id/expenses', wrap(async (req, res) => res.json(await expenseRollup.dealExpenseRollup(expenseActor(req), req.params.id))));
deals.get('/:id/history', wrap(async (req, res) => res.json(await dealsSvc.dealHistory(orgId(req), req.params.id))));
deals.get('/:id/activities', wrap(async (req, res) => {
  const visibilityOpts = await activityScopeOpts(req as AuthRequest, true);
  return res.json(
    await enrichActivities(await crud.list('crm_activities', orgId(req), { deal_id: req.params.id, ...req.query }, {
      // Sort by the generated activity_date column (COALESCE of
      // completed_at, due_at, created_at) so the tab reads as a real
      // timeline regardless of whether rows are done or planned.
      defaultSort: { column: 'activity_date', ascending: false },
      ...visibilityOpts,
    }) as Record<string, any>[]),
  );
}));
deals.get('/:id/contacts', wrap(async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('crm_deal_contacts')
    .select('contact_id, role, is_primary, contact:crm_contacts(*)')
    .eq('deal_id', req.params.id);
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  res.json((data ?? []).map((r: { contact_id: string; role: string | null; is_primary: boolean; contact: unknown }) => ({
    contact_id: r.contact_id,
    role: r.role,
    is_primary: r.is_primary,
    contact: r.contact,
  })));
}));
deals.get('/:id/notes', wrap(async (req, res) => res.json(
  await crud.list('crm_notes', orgId(req), { entity_type: 'deal', entity_id: req.params.id, ...req.query }, { softDelete: false })
)));
deals.get('/:id/line-items', wrap(async (req, res) => res.json(await productsSvc.listLineItems(orgId(req), req.params.id, { clientId: clientId(req) }))));
deals.post('/:id/line-items', wrap(async (req, res) =>
  res.status(201).json(await productsSvc.addLineItem(orgId(req), req.params.id, parse(v.lineItemSchema, req.body), userId(req), { clientId: clientId(req) }))));
mountCoOwnerRoutes(deals, 'deal');
router.use('/deals', rbac.requireModuleAccess('crm_deals'), deals);

// ── Upsells ─────────────────────────────────────────────────────────────────
// Additional revenue logged against an existing deal and/or lead. Rendered as
// the "Upsells" section on both the deal- and lead-detail pages. Gated on
// crm_leads (present for every CRM tenant); the record itself links to a deal,
// a lead, or both. See services/crm/upsells.service.ts.
const upsells = express.Router();
upsells.use(rbac.requireModuleAccess('crm_leads'));
// GET /crm/upsells?deal_id=&lead_id= → the upsells for that deal or lead, newest first.
upsells.get('/', wrap(async (req, res) => {
  res.json(await upsellsSvc.listUpsells(orgId(req), {
    deal_id: (req.query.deal_id as string) ?? null,
    lead_id: (req.query.lead_id as string) ?? null,
  }));
}));
// POST /crm/upsells → log an upsell. client_id + created_by come from the request scope, not the body.
upsells.post('/', wrap(async (req, res) => {
  res.status(201).json(await upsellsSvc.createUpsell(orgId(req), clientId(req), userId(req) ?? null, (req.body ?? {})));
}));
// DELETE /crm/upsells/:id → remove an upsell (within the caller's org).
upsells.delete('/:id', wrap(async (req, res) => {
  await upsellsSvc.deleteUpsell(orgId(req), req.params.id);
  res.json({ ok: true });
}));
router.use('/upsells', upsells);

const lineItems = express.Router();
lineItems.patch('/:id', wrap(async (req, res) =>
  res.json(await productsSvc.updateLineItem(orgId(req), req.params.id, parse(v.lineItemSchema.partial(), req.body), userId(req), { clientId: clientId(req) }))));
lineItems.delete('/:id', wrap(async (req, res) => {
  await productsSvc.deleteLineItem(orgId(req), req.params.id);
  res.status(204).end();
}));
router.use('/line-items', lineItems);

// ---------- PIPELINES + STAGES --------------------------------------
const pipelines = express.Router();
pipelines.get('/', wrap(async (req, res) => {
  const scope = clientScope(req);
  let q = supabaseAdmin
    .from('crm_pipelines')
    .select('*, stages:crm_deal_stages(*)')
    .eq('org_id', orgId(req))
    .is('deleted_at', null);
  if (scope.id) {
    q = scope.strict
      ? q.eq('client_id', scope.id)
      : q.or(`client_id.is.null,client_id.eq.${scope.id}`);
  }
  const { data, error } = await q.order('created_at', { ascending: true });
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  const sorted = (data || []).map((p: any) => ({
    ...p,
    stages: Array.isArray(p.stages) ? [...p.stages].sort((a: any, b: any) => (a.position ?? 0) - (b.position ?? 0)) : [],
  }));
  res.json(sorted);
}));
pipelines.post('/', wrap(async (req, res) => {
  const parsed = parse(v.pipelineSchema, req.body);
  const payload: Record<string, unknown> = { ...parsed, client_id: clientId(req) };
  res.status(201).json(await crud.create('crm_pipelines', orgId(req), payload, userId(req)));
}));
pipelines.get('/:id', wrap(async (req, res) => {
  const scope = clientScope(req);
  let q = supabaseAdmin
    .from('crm_pipelines')
    .select('*, stages:crm_deal_stages(*)')
    .eq('id', req.params.id).eq('org_id', orgId(req))
    .is('deleted_at', null);
  if (scope.id) {
    q = scope.strict
      ? q.eq('client_id', scope.id)
      : q.or(`client_id.is.null,client_id.eq.${scope.id}`);
  }
  const { data, error } = await q.single();
  if (error || !data) throw new AppError(404, 'Pipeline not found', 'NOT_FOUND');
  const sortedStages = Array.isArray(data.stages) ? [...data.stages].sort((a: any, b: any) => (a.position ?? 0) - (b.position ?? 0)) : [];
  res.json({ ...data, stages: sortedStages });
}));
pipelines.patch('/:id', wrap(async (req, res) => {
  const body = parse(v.pipelineSchema.partial(), req.body);
  // Promoting a pipeline to default: atomically demote every other
  // pipeline this tenant owns so the response never shows two flagged
  // defaults at once. We do NOT touch shared (client_id IS NULL)
  // pipelines — those belong to the platform; the per-tenant choice
  // wins over the shared one in the effective-default lookup.
  if (body.is_default === true) {
    const cid = clientId(req as any);
    if (cid) {
      // Tenant user — demote their own other pipelines only.
      await supabaseAdmin.from('crm_pipelines')
        .update({ is_default: false })
        .eq('org_id', orgId(req))
        .eq('client_id', cid)
        .neq('id', req.params.id);
    } else {
      // Platform admin — demote the other shared pipelines.
      await supabaseAdmin.from('crm_pipelines')
        .update({ is_default: false })
        .eq('org_id', orgId(req))
        .is('client_id', null)
        .neq('id', req.params.id);
    }
  }
  res.json(await crud.update('crm_pipelines', orgId(req), req.params.id, body, userId(req), clientScope(req).id));
}));
pipelines.delete('/:id', wrap(async (req, res) => { await crud.softDelete('crm_pipelines', orgId(req), req.params.id, clientScope(req).id); res.status(204).end(); }));
pipelines.get('/:id/stages', wrap(async (req, res) => res.json(
  await crud.list('crm_deal_stages', orgId(req), { pipeline_id: req.params.id }, { softDelete: false, defaultSort: { column: 'position', ascending: true } })
)));
router.use('/pipelines', pipelines);

const stagesRouter = express.Router();
stagesRouter.get('/', wrap(async (req, res) => res.json(await crud.list('crm_deal_stages', orgId(req), req.query, { softDelete: false, defaultSort: { column: 'position', ascending: true } }))));
stagesRouter.post('/', wrap(async (req, res) =>
  res.status(201).json(await crud.create('crm_deal_stages', orgId(req), parse(v.stageSchema, req.body)))));
stagesRouter.patch('/:id', wrap(async (req, res) =>
  res.json(await crud.update('crm_deal_stages', orgId(req), req.params.id, parse(v.stageSchema.partial(), req.body)))));
stagesRouter.delete('/:id', wrap(async (req, res) => { await crud.hardDelete('crm_deal_stages', orgId(req), req.params.id); res.status(204).end(); }));
stagesRouter.post('/reorder', wrap(async (req, res) => {
  const body = parse(v.reorderStagesSchema, req.body);
  await Promise.all(body.stages.map(s => supabaseAdmin.from('crm_deal_stages')
    .update({ position: s.position }).eq('id', s.id).eq('org_id', orgId(req))));
  res.json({ ok: true });
}));
router.use('/stages', stagesRouter);

// ---------- CUSTOM OBJECTS (user-defined entity types) --------------
// Object-type definitions live in crm_custom_objects; their fields reuse
// crm_custom_field_defs (entity_type = object.key); records live in
// crm_custom_records with values validated through the same custom-field path.
const customObjects = express.Router();

customObjects.get('/', wrap(async (req, res) =>
  res.json(await customObjectsSvc.listObjects(orgId(req), clientId(req)))));
customObjects.post('/', wrap(async (req, res) =>
  res.status(201).json(await customObjectsSvc.createObject(orgId(req), clientId(req), req.body ?? {}, userId(req)))));
customObjects.get('/:key', wrap(async (req, res) =>
  res.json(await customObjectsSvc.getObject(orgId(req), clientId(req), req.params.key))));
customObjects.patch('/:id', wrap(async (req, res) =>
  res.json(await customObjectsSvc.updateObject(orgId(req), req.params.id, req.body ?? {}))));
customObjects.delete('/:id', wrap(async (req, res) => {
  await customObjectsSvc.deleteObject(orgId(req), req.params.id); res.status(204).end();
}));

// Records for an object type (addressed by the object's key).
customObjects.get('/:key/records', wrap(async (req, res) => {
  const obj = await customObjectsSvc.getObject(orgId(req), clientId(req), req.params.key);
  const { limit, page, q, owner_id } = req.query;
  res.json(await customObjectsSvc.listRecords(orgId(req), clientId(req), obj, {
    limit: limit ? parseInt(String(limit), 10) : undefined,
    page: page ? parseInt(String(page), 10) : undefined,
    q: q ? String(q) : undefined,
    owner_id: owner_id ? String(owner_id) : undefined,
  }));
}));
customObjects.post('/:key/records', wrap(async (req, res) => {
  const obj = await customObjectsSvc.getObject(orgId(req), clientId(req), req.params.key);
  res.status(201).json(await customObjectsSvc.createRecord(orgId(req), clientId(req), obj, req.body ?? {}, userId(req)));
}));
customObjects.get('/:key/records/:id', wrap(async (req, res) =>
  res.json(await customObjectsSvc.getRecord(orgId(req), req.params.id))));
customObjects.patch('/:key/records/:id', wrap(async (req, res) => {
  const obj = await customObjectsSvc.getObject(orgId(req), clientId(req), req.params.key);
  res.json(await customObjectsSvc.updateRecord(orgId(req), clientId(req), obj, req.params.id, req.body ?? {}));
}));
customObjects.delete('/:key/records/:id', wrap(async (req, res) => {
  await customObjectsSvc.deleteRecord(orgId(req), req.params.id); res.status(204).end();
}));

router.use('/custom-objects', rbac.requireModuleAccess('crm_leads'), customObjects);

// ---------- ACTIVITIES + NOTES + TASKS ------------------------------
const activities = express.Router();

// Per-status + per-view counts that always roll up to the total. The
// dashboard's KPI tiles used to count statuses off the current page
// of results, so "Overdue / Upcoming / Completed" only summed to the
// page size while the "Total" tile showed the server-wide figure —
// reps reported the breakdown didn't tally. This endpoint runs the
// same scope as the list (subtree / client / role gating) but as
// count-only PostgREST head queries, so each tile shows the true
// network-wide number that adds back up to total. Declared BEFORE
// activities.get('/:id', …) so Express doesn't capture `summary`
// as an id.
activities.get('/summary', wrap(async (req, res) => {
  const scope = clientScope(req);
  let subtreeIds = await hierarchy.maybeSubtreeOwnerIds(req as AuthRequest);
  const meAct = (req as AuthRequest).user;
  // Own-scope callers see only their own counts, matching the activities LIST
  // (which applies activityVisibilityScope). A frontline champion and a
  // telecaller are both strictly own-scoped — without this a telecaller's
  // "Calls this month" tile would sum the whole team's calls.
  if ((isFrontlineChampion(meAct) || telecaller.isTelecaller(meAct)) && meAct?.id) {
    subtreeIds = [meAct.id];
  }
  const ownerFilter = activityOwnerFilter(req.query.owner_id);
  const accountOr = await activityAccountOr(req.query.account_id, orgId(req));
  const locLeadIds = req.query.lead_id
    ? null
    : await activityLocationLeadIds(req.query as Record<string, unknown>, orgId(req), scope);
  const nowIso = new Date().toISOString();
  const { from: fromQ, to: toQ } = req.query as Record<string, unknown>;
  const from = typeof fromQ === 'string' && fromQ ? fromQ : null;
  const to = typeof toQ === 'string' && toQ ? toQ : null;
  // Shared scope-applier — applies tenant, soft-delete, client, owner,
  // location, type filter, and the search-q `q` ILIKE (matching the
  // list path) onto a head-count query. Date-range is applied
  // per-view (same axis the list uses) so each count uses the right
  // column for its bucket.
  const applyShared = (baseQ: any, view: string) => {
    let q = baseQ.eq('org_id', orgId(req)).is('deleted_at', null);
    if (scope.id) {
      q = scope.strict
        ? q.eq('client_id', scope.id)
        : q.or(`client_id.is.null,client_id.eq.${scope.id}`);
    }
    if (subtreeIds && subtreeIds.length === 0) return null;
    if (subtreeIds && subtreeIds.length > 0) {
      const ids = subtreeIds.join(',');
      q = q.or(`owner_id.in.(${ids}),assigned_to.in.(${ids})`);
    }
    if (ownerFilter) q = q.or(`owner_id.eq.${ownerFilter},assigned_to.eq.${ownerFilter}`);
    if (accountOr) q = q.or(accountOr);
    if (locLeadIds !== null) q = q.in('lead_id', locLeadIds.length ? locLeadIds : [NO_MATCH_UUID]);
    if (typeof req.query.type === 'string' && req.query.type) q = q.eq('type', req.query.type);
    if (typeof req.query.q === 'string' && req.query.q.trim()) {
      const s = req.query.q.trim().replace(/[%,]/g, ' ').slice(0, 80);
      if (s) q = q.or(`subject.ilike.%${s}%,body.ilike.%${s}%`);
    }
    if (from || to) {
      if (view === 'completed') {
        if (from) q = q.gte('completed_at', from);
        if (to) q = q.lte('completed_at', to);
      } else if (view === 'overdue' || view === 'upcoming') {
        if (from) q = q.gte('due_at', from);
        if (to) q = q.lte('due_at', to);
      } else {
        const lo = from ?? '0001-01-01';
        const hi = to ?? '9999-12-31';
        q = q.or(
          [
            `and(completed_at.gte.${lo},completed_at.lte.${hi})`,
            `and(due_at.gte.${lo},due_at.lte.${hi})`,
            `and(created_at.gte.${lo},created_at.lte.${hi})`,
          ].join(','),
        );
      }
    }
    return q;
  };
  const head = () => supabaseAdmin.from('crm_activities').select('id', { count: 'exact', head: true });
  const ZERO = { count: 0 };
  const [total, overdue, upcoming, completed, undated, openS, inProgressS, cancelledS, doneS, unsetStatus] = await Promise.all([
    (async () => {
      const q = applyShared(head(), 'all');
      if (!q) return ZERO;
      const r = await q;
      return { count: r.count ?? 0 };
    })(),
    (async () => {
      const q = applyShared(head(), 'overdue');
      if (!q) return ZERO;
      const r = await q.not('due_at', 'is', null).lt('due_at', nowIso).is('completed_at', null);
      return { count: r.count ?? 0 };
    })(),
    (async () => {
      const q = applyShared(head(), 'upcoming');
      if (!q) return ZERO;
      const r = await q.not('due_at', 'is', null).gte('due_at', nowIso).is('completed_at', null);
      return { count: r.count ?? 0 };
    })(),
    (async () => {
      const q = applyShared(head(), 'completed');
      if (!q) return ZERO;
      const r = await q.not('completed_at', 'is', null);
      return { count: r.count ?? 0 };
    })(),
    // Undated — rows with no due_at AND no completed_at. Adding this
    // to overdue + upcoming + completed makes the view axis a true
    // partition that tallies to total.
    (async () => {
      const q = applyShared(head(), 'all');
      if (!q) return ZERO;
      const r = await q.is('due_at', null).is('completed_at', null);
      return { count: r.count ?? 0 };
    })(),
    // Status-axis counts use the same `all` scope so they roll up to
    // the total when summed.
    (async () => {
      const q = applyShared(head(), 'all');
      if (!q) return ZERO;
      const r = await q.eq('status', 'open');
      return { count: r.count ?? 0 };
    })(),
    (async () => {
      const q = applyShared(head(), 'all');
      if (!q) return ZERO;
      const r = await q.eq('status', 'in_progress');
      return { count: r.count ?? 0 };
    })(),
    (async () => {
      const q = applyShared(head(), 'all');
      if (!q) return ZERO;
      const r = await q.eq('status', 'cancelled');
      return { count: r.count ?? 0 };
    })(),
    (async () => {
      const q = applyShared(head(), 'all');
      if (!q) return ZERO;
      // 'done' is a legacy synonym for completed; some old rows still
      // have it. Roll into the completed-status bucket for tile math.
      const r = await q.in('status', ['completed', 'done']);
      return { count: r.count ?? 0 };
    })(),
    // Unset status — NULL or any legacy value outside the canonical
    // set. Adding to open + in_progress + cancelled + completed makes
    // the status axis a true partition that tallies to total.
    (async () => {
      const q = applyShared(head(), 'all');
      if (!q) return ZERO;
      const r = await q.or('status.is.null,status.not.in.(open,in_progress,completed,done,cancelled)');
      return { count: r.count ?? 0 };
    })(),
  ]);
  res.json({
    success: true,
    data: {
      total: total.count,
      // View axis (date-derived buckets — overdue + upcoming + completed
      // partition the rows that have a due_at OR completed_at; the
      // leftover are status-only rows with neither timestamp).
      overdue: overdue.count,
      upcoming: upcoming.count,
      completed: completed.count,
      // Rows with neither due_at nor completed_at. Surfaced as its own
      // tile + filter so reps can find activities with no date and
      // backfill them.
      undated: undated.count,
      // Status axis (status column directly — partition by status so
      // open + in_progress + cancelled + completed_or_done + unset = total).
      by_status: {
        open: openS.count,
        in_progress: inProgressS.count,
        cancelled: cancelledS.count,
        completed: doneS.count,
        // NULL or legacy status — fed by the "Unset" tile so reps can
        // find rows whose status was never set and fix them.
        unset: unsetStatus.count,
      },
    },
  });
}));

activities.get('/calendar', wrap(async (req, res) => {
  const from = String(req.query.from ?? new Date(Date.now() - 7 * 86400000).toISOString());
  const to = String(req.query.to ?? new Date(Date.now() + 30 * 86400000).toISOString());
  const scope = clientScope(req);
  let subtreeIds = await hierarchy.maybeSubtreeOwnerIds(req as AuthRequest);
  // Consumer Champion: own activities only — see /activities GET for the
  // matching restriction. Force the subtree to just self so the calendar
  // never surfaces another rep's planned or completed activities.
  const meCal = (req as AuthRequest).user;
  if (isFrontlineChampion(meCal) && meCal?.id) {
    subtreeIds = [meCal.id];
  }
  // Hierarchy mode supersedes the per-user scope (the caller's id is
  // always in their subtree, so the new filter is a strict superset of
  // the old "own activities only" filter). When the gate is off we
  // fall back to the legacy userScope behaviour unchanged.
  const userScope = subtreeIds ? undefined : activityVisibilityScope(req);
  let q = supabaseAdmin.from('crm_activities').select('*')
    .eq('org_id', orgId(req)).is('deleted_at', null).gte('due_at', from).lte('due_at', to);
  if (scope.id) {
    q = scope.strict
      ? q.eq('client_id', scope.id)
      : q.or(`client_id.is.null,client_id.eq.${scope.id}`);
  }
  if (subtreeIds) {
    if (subtreeIds.length === 0) { res.json([]); return; }
    const ids = subtreeIds.join(',');
    q = q.or(`owner_id.in.(${ids}),assigned_to.in.(${ids})`);
  } else if (userScope) {
    q = q.or(userScope.columns.map((c) => `${c}.eq.${userScope.user_id}`).join(','));
  }
  const { data } = await q.order('due_at', { ascending: true });
  res.json(await enrichActivities((data ?? []) as Record<string, any>[]));
}));
activities.get('/', wrap(async (req, res) => {
  const scope = clientScope(req);
  let subtreeIds = await hierarchy.maybeSubtreeOwnerIds(req as AuthRequest);
  // Consumer Champion: own activities only. Force the subtree (or the
  // synthetic non-hierarchy scope) to just this user so they never see
  // other reps' activities even if hierarchy RBAC would otherwise widen
  // visibility.
  const meAct = (req as AuthRequest).user;
  if (isFrontlineChampion(meAct) && meAct?.id) {
    subtreeIds = [meAct.id];
  }
  // `view` is the dashboard's KPI-tile-as-filter: clicking the
  // Overdue / Upcoming / Completed tile sends ?view=<x>, and we
  // translate that into the right date predicates here.
  //   overdue   = past due AND not yet completed
  //   upcoming  = due in the future AND not yet completed
  //   completed = explicitly marked completed (via completed_at)
  //   all       = no extra constraint (default)
  const view = String(req.query.view ?? 'all').toLowerCase();
  const nowIso = new Date().toISOString();
  // The FE/owner filter (?owner_id=) must match either owner_id OR
  // assigned_to: activities are almost always tracked via assigned_to with
  // owner_id null, so a plain owner_id.eq filter (what the generic crud
  // helper would apply) hides them all. Strip it from the generic query and
  // apply an OR here instead.
  const ownerFilter = activityOwnerFilter(req.query.owner_id);
  const accountOr = await activityAccountOr(req.query.account_id, orgId(req));
  // Location filter (city/state/district/block) → resolve to lead ids, since
  // crm_activities has no geo columns. null = no location filter.
  // When an explicit lead_id is provided, location filter is redundant (we're already
  // scoping to a single lead) and would conflict if the lead is from a different city.
  const locLeadIds = req.query.lead_id
    ? null
    : await activityLocationLeadIds(req.query as Record<string, unknown>, orgId(req), scope);
  // Pull from/to out of the query and apply them ourselves below — the
  // generic crud helper filters on a single column (completed_at by
  // default), which silently hides every planned/upcoming activity
  // because completed_at IS NULL until the row is marked done. Reps
  // logging "Followup tomorrow" against a lead would then see nothing
  // in the activity list whenever the dashboard's date range picker
  // was set to anything but "All time".
  // `status=unset` is the dashboard's "Unset" status-tile filter — rows
  // with no canonical status (NULL or a legacy value outside the
  // standard set). Strip it from the generic listQuery so crud.list
  // doesn't apply .eq('status','unset') (no row would match) and apply
  // the OR filter below in extraFilters.
  const { owner_id: _ownerOmit, account_id: _accountOmit, city: _c, state: _s, district: _d, block: _b, from: fromQ, to: toQ, status: statusQ, ...listQuery } = req.query as Record<string, unknown>;
  // Connected-B2B: an FE filter also matches activities they are a co-assignee on.
  const ownerCoIds = ownerFilter
    ? await activityExtras.coAssignedActivityIds(orgId(req), scope.id, [ownerFilter])
    : [];
  const coAssignedIds = await coAssignedForCaller(req as AuthRequest);
  const statusUnset = statusQ === 'unset';
  if (typeof statusQ === 'string' && statusQ && !statusUnset) {
    (listQuery as Record<string, unknown>).status = statusQ;
  }
  const from = typeof fromQ === 'string' && fromQ ? fromQ : null;
  const to = typeof toQ === 'string' && toQ ? toQ : null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const extraFilters = (q: any) => {
    if (view === 'overdue')   q = q.not('due_at', 'is', null).lt('due_at', nowIso).is('completed_at', null);
    else if (view === 'upcoming')  q = q.not('due_at', 'is', null).gte('due_at', nowIso).is('completed_at', null);
    else if (view === 'completed') q = q.not('completed_at', 'is', null);
    // Undated bucket — rows with no due_at AND no completed_at. These
    // are typically notes / ad-hoc calls created without a date. They
    // fall outside overdue/upcoming/completed and were the "missing"
    // rows on the KPI tiles before this filter existed.
    else if (view === 'undated')   q = q.is('due_at', null).is('completed_at', null);
    if (statusUnset) {
      q = q.or('status.is.null,status.not.in.(open,in_progress,completed,done,cancelled)');
    }
    if (ownerFilter) {
      q = q.or(`owner_id.eq.${ownerFilter},assigned_to.eq.${ownerFilter}${ownerCoIds.length ? `,id.in.(${ownerCoIds.join(',')})` : ''}`);
    }
    if (accountOr) q = q.or(accountOr);
    if (locLeadIds !== null) q = q.in('lead_id', locLeadIds.length ? locLeadIds : [NO_MATCH_UUID]);
    // View-aware date-range filter so planned activities don't vanish
    // whenever a date range is picked:
    //   completed view → filter by completed_at
    //   overdue / upcoming view → due_at (the natural axis there)
    //   all view → row qualifies if ANY of completed_at / due_at /
    //              created_at falls inside the window, expressed as a
    //              PostgREST .or() of three and-conditions.
    if (from || to) {
      if (view === 'completed') {
        if (from) q = q.gte('completed_at', from);
        if (to) q = q.lte('completed_at', to);
      } else if (view === 'overdue' || view === 'upcoming') {
        if (from) q = q.gte('due_at', from);
        if (to) q = q.lte('due_at', to);
      } else {
        const lo = from ?? '0001-01-01';
        const hi = to ?? '9999-12-31';
        q = q.or(
          [
            `and(completed_at.gte.${lo},completed_at.lte.${hi})`,
            `and(due_at.gte.${lo},due_at.lte.${hi})`,
            `and(created_at.gte.${lo},created_at.lte.${hi})`,
          ].join(','),
        );
      }
    }
    return q;
  };
  const { rows, total, page, limit } = await crud.clientScopedListWithCount(
    'crm_activities', orgId(req), scope.id, listQuery,
    {
      // Sort by `activity_date` — a generated column on crm_activities
      // that is COALESCE(completed_at, due_at, created_at), so the list
      // reads chronologically: completed rows by when they were done,
      // planned rows by when they're due, orphans by when they were
      // logged. Indexed on (org_id, client_id, activity_date DESC).
      defaultSort: { column: 'activity_date', ascending: false },
      searchColumns: ['subject', 'body'],
      strictClient: scope.strict,
      // Hierarchy gate on → caller sees self + subtree across
      // owner_id and assigned_to. Gate off → fall back to the legacy
      // per-user scope (own activities for non-admins).
      ...(subtreeIds
        ? { visibleOwnerIds: subtreeIds, ownerColumns: ['owner_id', 'assigned_to'] }
        : { userScope: activityVisibilityScope(req) }),
      coAssignedIds,
      extraFilters,
    },
  );
  // Decorate each activity with owner, linked-entity (lead/contact/account/
  // deal) and People-Directory ("dealer_name") display names so the UI can
  // render "Rakesh Sharma" / "Radha Traders · 9431188608" instead of a
  // generic "Lead" badge or a dangling UUID. Batched lookups, one round-trip
  // each, regardless of page size.
  const enriched = await enrichActivities(rows as Record<string, any>[]);
  res.json({
    success: true,
    data: enriched,
    pagination: {
      total, page, limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      hasNext: page * limit < total,
      hasPrev: page > 1,
    },
  });
}));
// CSV export — same filters as the list endpoint. Pages through all
// matching rows up to a 10k cap with the same tenant + client scope
// the list path uses. Stamps owner names + resolves the parent record
// (lead / contact / account / deal) name so the CSV reads in plain
// English instead of dangling UUIDs.
activities.get('/export', wrap(async (req, res) => {
  const scope = clientScope(req);
  // Same hierarchy/userScope split as the list endpoint — without it
  // the export would leak rows the user can't see in the UI.
  let subtreeIds = await hierarchy.maybeSubtreeOwnerIds(req as AuthRequest);
  // Consumer Champion: own activities only — mirror the /activities GET
  // restriction so the CSV never leaks other reps' rows.
  const meExp = (req as AuthRequest).user;
  if (isFrontlineChampion(meExp) && meExp?.id) {
    subtreeIds = [meExp.id];
  }
  const userScope = subtreeIds ? undefined : activityVisibilityScope(req);
  const visibilityOpts = subtreeIds
    ? { visibleOwnerIds: subtreeIds, ownerColumns: ['owner_id', 'assigned_to'] }
    : { userScope };
  // Match the list endpoint: ?owner_id= filters on owner_id OR assigned_to,
  // and city/state/district/block filter via the linked lead.
  const ownerFilter = activityOwnerFilter(req.query.owner_id);
  const accountOr = await activityAccountOr(req.query.account_id, orgId(req));
  // When an explicit lead_id is provided, location filter is redundant (we're already
  // scoping to a single lead) and would conflict if the lead is from a different city.
  const locLeadIds = req.query.lead_id
    ? null
    : await activityLocationLeadIds(req.query as Record<string, unknown>, orgId(req), scope);
  const exportView = String(req.query.view ?? 'all').toLowerCase();
  // Strip from/to here too — same reasoning as the list endpoint above:
  // the single-column dateRangeColumn filter on completed_at would
  // hide every planned activity from the export the moment a range
  // is set, leaving the two surfaces out of sync.
  const { owner_id: _ownerOmit, account_id: _accountOmit, city: _c, state: _s, district: _d, block: _b, from: fromQ, to: toQ, status: statusExpQ, ...exportQuery } = req.query as Record<string, unknown>;
  // Same status=unset handling as the list endpoint — strip it so
  // crud.list doesn't .eq('status','unset') against PostgREST, and
  // apply the OR predicate in ownerExtra below.
  const statusUnsetExp = statusExpQ === 'unset';
  if (typeof statusExpQ === 'string' && statusExpQ && !statusUnsetExp) {
    (exportQuery as Record<string, unknown>).status = statusExpQ;
  }
  const fromExp = typeof fromQ === 'string' && fromQ ? fromQ : null;
  const toExp = typeof toQ === 'string' && toQ ? toQ : null;
  const nowExpIso = new Date().toISOString();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ownerExtra = (ownerFilter || accountOr || locLeadIds !== null || fromExp || toExp || exportView !== 'all' || statusUnsetExp)
    ? (q: any) => {
        // Mirror the list endpoint's view-axis predicates so the CSV
        // honors the tile-active filter. The list endpoint handles
        // view in its own extraFilters; the export was missing this.
        if (exportView === 'overdue')   q = q.not('due_at', 'is', null).lt('due_at', nowExpIso).is('completed_at', null);
        else if (exportView === 'upcoming')  q = q.not('due_at', 'is', null).gte('due_at', nowExpIso).is('completed_at', null);
        else if (exportView === 'completed') q = q.not('completed_at', 'is', null);
        else if (exportView === 'undated')   q = q.is('due_at', null).is('completed_at', null);
        if (statusUnsetExp) {
          q = q.or('status.is.null,status.not.in.(open,in_progress,completed,done,cancelled)');
        }
        if (ownerFilter) q = q.or(`owner_id.eq.${ownerFilter},assigned_to.eq.${ownerFilter}`);
        if (accountOr) q = q.or(accountOr);
        if (locLeadIds !== null) q = q.in('lead_id', locLeadIds.length ? locLeadIds : [NO_MATCH_UUID]);
        if (fromExp || toExp) {
          if (exportView === 'completed') {
            if (fromExp) q = q.gte('completed_at', fromExp);
            if (toExp) q = q.lte('completed_at', toExp);
          } else if (exportView === 'overdue' || exportView === 'upcoming') {
            if (fromExp) q = q.gte('due_at', fromExp);
            if (toExp) q = q.lte('due_at', toExp);
          } else {
            const lo = fromExp ?? '0001-01-01';
            const hi = toExp ?? '9999-12-31';
            q = q.or(
              [
                `and(completed_at.gte.${lo},completed_at.lte.${hi})`,
                `and(due_at.gte.${lo},due_at.lte.${hi})`,
                `and(created_at.gte.${lo},created_at.lte.${hi})`,
              ].join(','),
            );
          }
        }
        return q;
      }
    : undefined;
  const PAGE = 200;
  const MAX  = 10000;
  const rows: any[] = [];
  for (let page = 1; rows.length < MAX; page++) {
    const chunk = await crud.clientScopedList(
      'crm_activities',
      orgId(req),
      scope.id,
      { ...exportQuery, limit: PAGE, page },
      { defaultSort: { column: 'activity_date', ascending: false }, searchColumns: ['subject','body'], strictClient: scope.strict, ...visibilityOpts, ...(ownerExtra ? { extraFilters: ownerExtra } : {}) },
    );
    rows.push(...(chunk as any[]));
    if ((chunk as any[]).length < PAGE) break;
  }
  const stamped = await stampOwnerNames(rows.slice(0, MAX));
  // Resolve lead / contact / account / deal names via the shared
  // helper so the CSV reads "Rakesh Sharma" instead of a UUID. Same
  // decorator the list endpoint uses — keeps the two paths in lockstep.
  const enriched = await stampLinkedEntityNames(stamped as any[]);

  // Deal-linked activities carry no lead_id of their own — resolve the
  // deal's source lead so Lead / Lead Phone aren't blank for those rows.
  const orphanDealIds = Array.from(new Set(
    (enriched as any[]).filter((r) => !r.lead_id && r.deal_id).map((r) => r.deal_id as string),
  ));
  if (orphanDealIds.length > 0) {
    const { data: dealLeads } = await supabaseAdmin.from('crm_deals')
      .select('id, lead_id').eq('org_id', orgId(req)).in('id', orphanDealIds);
    const leadByDeal = new Map((dealLeads ?? []).filter((d: any) => d.lead_id).map((d: any) => [d.id as string, d.lead_id as string]));
    const fallbackLeadIds = Array.from(new Set(Array.from(leadByDeal.values())));
    if (fallbackLeadIds.length > 0) {
      const { data: leadRows } = await supabaseAdmin.from('crm_leads')
        .select('id, first_name, last_name, company, phone').in('id', fallbackLeadIds);
      const info = new Map((leadRows ?? []).map((l: any) => [l.id as string, {
        name: [l.first_name, l.last_name].filter(Boolean).join(' ').trim() || (l.company as string) || '',
        phone: (l.phone as string) || '',
      }]));
      for (const r of enriched as any[]) {
        if (r.lead_id || !r.deal_id) continue;
        const lid = leadByDeal.get(r.deal_id);
        const li = lid ? info.get(lid) : undefined;
        if (li) { r.lead_name = r.lead_name || li.name; r.lead_phone = r.lead_phone || li.phone; }
      }
    }
  }

  const cols: Array<{ key: string; label: string }> = [
    { key: 'type',             label: 'Type' },
    { key: 'subject',          label: 'Subject' },
    { key: 'body',             label: 'Notes' },
    { key: 'status',           label: 'Status' },
    { key: 'priority',         label: 'Priority' },
    { key: 'direction',        label: 'Direction' },
    { key: 'duration_seconds', label: 'Duration (s)' },
    { key: 'due_at',           label: 'Due At' },
    { key: 'completed_at',     label: 'Completed At' },
    { key: 'lead_name',        label: 'Lead' },
    { key: 'lead_phone',       label: 'Lead Phone' },
    { key: 'owner_name',       label: 'Owner' },
    { key: 'assigned_to_name', label: 'Assigned To' },
    { key: 'image_url',        label: 'Photo URL' },
    // Visit-kind first-class column. Stamped by the dashboard's
    // activity composer when the rep picks "Mark as visit" (→
    // 'completed') vs "Schedule a visit" (→ 'scheduled') for a
    // meeting. Reads out of crm_activities.custom_fields jsonb;
    // null on legacy rows + non-meeting activity types is fine —
    // the column just shows blank.
    { key: 'visit_kind',       label: 'Visit kind' },
    { key: 'created_at',       label: 'Created At' },
  ];
  // Lift visit_kind out of custom_fields jsonb into a top-level
  // field on each enriched row so the generic row[key] lookup in
  // the CSV body composer below sees it without a special case.
  for (const r of enriched as Array<{ custom_fields?: unknown; visit_kind?: unknown; image_url?: unknown }>) {
    const cf = r.custom_fields;
    if (cf && typeof cf === 'object') {
      r.visit_kind = (cf as Record<string, unknown>).visit_kind ?? '';
    }
    // Photo URL: the activity's own photo, else the first photo link captured in one of its custom fields
    // (a photo-type field stores its URL there). Without this the column came out blank for those rows.
    if (!r.image_url) {
      const hit = cf && typeof cf === 'object'
        ? Object.values(cf as Record<string, unknown>).flatMap((x) => (Array.isArray(x) ? x : [x]))
            .find((x): x is string => typeof x === 'string' && /^https?:\/\//i.test(x))
        : undefined;
      if (hit) r.image_url = hit;
    }
  }
  const escape = (v: unknown): string => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  const header = cols.map((c) => c.label).join(',');
  const body = enriched.map((r: any) =>
    cols.map((c) => escape((r as Record<string, unknown>)[c.key])).join(',')
  ).join('\n');
  const csv = `${header}\n${body}\n`;
  const filename = `activities-${new Date().toISOString().slice(0, 10)}.csv`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(csv);
}));

// ─── Report 2: Activity Report. ─────────────────────────────────────────
// One row per activity in scope, joined out to the linked lead (name /
// phone / address / block / city / creation date), the activity's Directory
// (custom_fields.dealer_name → people_directory), and the owner.
activities.get('/export-activity-report', wrap(async (req, res) => {
  if (!srsReportAllowed(req, res)) return;
  const ownerIds = await activityReportOwnerIds(req);
  const acts = await fetchScopedReportActivities(req, ownerIds);

  // Batch-join leads for name / phone / address / city / creation date and
  // the lead's Block (custom_fields.block → crm_blocks name).
  const leadIds = Array.from(new Set(acts.map((a) => a.lead_id).filter((x): x is string => typeof x === 'string' && UUID_RE.test(x))));
  type LeadInfo = { name: string; phone: string; addr: string; city: string; created_at: string | null; blockId: string | null; blockLabel: string | null };
  const leadInfo = new Map<string, LeadInfo>();
  const blockIds = new Set<string>();
  for (let i = 0; i < leadIds.length; i += 500) {
    const batch = leadIds.slice(i, i + 500);
    const { data } = await supabaseAdmin.from('crm_leads')
      .select('id, first_name, last_name, phone, address_line1, address_line2, city, created_at, custom_fields').in('id', batch);
    for (const l of (data ?? []) as any[]) {
      const cf = (l.custom_fields ?? {}) as Record<string, unknown>;
      const b = cf.block;
      let blockId: string | null = null;
      let blockLabel: string | null = null;
      if (typeof b === 'string') { if (UUID_RE.test(b)) blockId = b; else if (b && b !== '[object Object]') blockLabel = b; }
      else if (b && typeof b === 'object') { const o = b as { id?: string; label?: string }; if (o.label) blockLabel = o.label; else if (o.id && UUID_RE.test(o.id)) blockId = o.id; }
      if (blockId) blockIds.add(blockId);
      leadInfo.set(l.id, {
        name: [l.first_name, l.last_name].filter(Boolean).join(' ').trim(),
        phone: l.phone ?? '',
        addr: [l.address_line1, l.address_line2, l.city].filter(Boolean).join(', '),
        city: l.city ?? '',
        created_at: l.created_at ?? null,
        blockId, blockLabel,
      });
    }
  }
  const blockNames = new Map<string, string>();
  if (blockIds.size) {
    const { data } = await supabaseAdmin.from('crm_blocks').select('id, name').in('id', Array.from(blockIds));
    for (const bl of (data ?? []) as any[]) blockNames.set(bl.id, (bl.name as string) || '');
  }
  const blockOf = (li: LeadInfo | undefined): string =>
    li ? (li.blockLabel ?? (li.blockId ? (blockNames.get(li.blockId) ?? '') : '')) : '';

  // Batch-join the activity's Directory (custom_fields.dealer_name →
  // people_directory). Blank for the vast majority of rows today (none carry
  // dealer_name) — that's expected.
  const dirIds = Array.from(new Set(acts.map((a) => lookupRefId((a.custom_fields ?? {}).dealer_name)).filter((x): x is string => !!x)));
  const dirInfo = new Map<string, { type: string; name: string; phone: string }>();
  if (dirIds.length) {
    const { data } = await supabaseAdmin.from('people_directory').select('id, first_name, last_name, mobile, type').in('id', dirIds);
    for (const p of (data ?? []) as any[]) {
      dirInfo.set(p.id, { type: p.type ?? '', name: [p.first_name, p.last_name].filter(Boolean).join(' ').trim() || (p.mobile ?? ''), phone: p.mobile ?? '' });
    }
  }
  const dirOf = (a: any): { type: string; name: string; phone: string } => {
    const v = (a.custom_fields ?? {}).dealer_name;
    const id = lookupRefId(v);
    if (id && dirInfo.has(id)) return dirInfo.get(id)!;
    if (v && typeof v === 'object' && (v as any).label) return { type: '', name: String((v as any).label), phone: '' };
    return { type: '', name: '', phone: '' };
  };

  const ownerNames = await userNameMap(acts.flatMap((a) => [a.assigned_to, a.owner_id]));

  const cols: Array<{ label: string; get: (a: any) => unknown }> = [
    { label: 'Lead Name', get: (a) => leadInfo.get(a.lead_id)?.name ?? '' },
    { label: 'Phone Number', get: (a) => leadInfo.get(a.lead_id)?.phone ?? '' },
    { label: 'Address', get: (a) => leadInfo.get(a.lead_id)?.addr ?? '' },
    { label: 'Block', get: (a) => blockOf(leadInfo.get(a.lead_id)) },
    { label: 'City', get: (a) => leadInfo.get(a.lead_id)?.city ?? '' },
    { label: 'Lead Creation Date', get: (a) => csvDateOnly(leadInfo.get(a.lead_id)?.created_at) },
    { label: 'Activity Date', get: (a) => csvDateOnly(a.activity_date ?? a.created_at) },
    { label: 'Activity Type', get: (a) => a.type ?? '' },
    { label: 'Activity Subject', get: (a) => a.subject ?? '' },
    { label: 'Directory Type', get: (a) => dirOf(a).type },
    { label: 'Directory Name', get: (a) => dirOf(a).name },
    { label: 'Directory Phone', get: (a) => dirOf(a).phone },
    { label: 'Description', get: (a) => a.body ?? '' },
    { label: 'Owner Name', get: (a) => ownerNames.get((a.assigned_to ?? a.owner_id) as string) ?? '' },
  ];
  sendReportCsv(req, res, 'activity-report', cols, acts);
}));

// ─── Report 4: Overall Day-Wise Report. ─────────────────────────────────
//
// Interpretations of the sample spreadsheet (documented per the task spec):
//  • One row per (owner, day). Owner = assigned_to ?? owner_id of the
//    activity; day = date of coalesce(activity_date, created_at).
//  • Every activity lands in EXACTLY ONE visit/call bucket, so the four
//    buckets always sum to Total Activity:
//       type 'call'                                → Lead Call
//       has a resolved Directory of a dealer type  → Dealer Visit
//       has any other (non-dealer / unresolved)
//         Directory                                → Other Visit
//       otherwise                                  → Lead Visit
//    ("dealer type" = people_directory.type contains 'dealer', case-insens.)
//    An activity whose dealer_name can't be resolved to a directory row is
//    treated as a non-dealer Directory (Other Visit) since we can't confirm
//    the type.
//  • Deals = crm_deals created_by that owner with created_at on that day;
//    Tonnage (MT) = sum of those deals' custom_fields.volume_kg / 1000.
//    Deals only surface on (owner, day) rows that already have ≥1 activity —
//    a deal booked on a day the owner logged no activity won't appear.
//  • Hierarchy = the owner's org-role name (users.org_role_id →
//    org_roles.name).
//  • City = the owner's users.city when set; this tenant leaves users.city
//    empty, so in practice it falls back to the most-frequent lead city
//    among that owner+day's activities.
//  • Unique Lead in the Grand Total row is the SUM of the per-row unique
//    counts (not a global distinct), matching "numeric columns summed".
//  • Day is computed from the UTC timestamp (both activity_date and deal
//    created_at are sliced the same way, so their days align).
activities.get('/export-daywise-report', wrap(async (req, res) => {
  if (!srsReportAllowed(req, res)) return;
  const org_id = orgId(req);
  const ownerIds = await activityReportOwnerIds(req);
  const acts = await fetchScopedReportActivities(req, ownerIds);

  // Directory type map (for dealer-vs-other bucketing).
  const dirIds = Array.from(new Set(acts.map((a) => lookupRefId((a.custom_fields ?? {}).dealer_name)).filter((x): x is string => !!x)));
  const dirType = new Map<string, string>();
  if (dirIds.length) {
    const { data } = await supabaseAdmin.from('people_directory').select('id, type').in('id', dirIds);
    for (const p of (data ?? []) as any[]) dirType.set(p.id, String(p.type ?? ''));
  }

  // Lead → city map (for the City fallback).
  const leadIds = Array.from(new Set(acts.map((a) => a.lead_id).filter((x): x is string => typeof x === 'string' && UUID_RE.test(x))));
  const leadCity = new Map<string, string>();
  for (let i = 0; i < leadIds.length; i += 500) {
    const batch = leadIds.slice(i, i + 500);
    const { data } = await supabaseAdmin.from('crm_leads').select('id, city').in('id', batch);
    for (const l of (data ?? []) as any[]) leadCity.set(l.id, (l.city as string) || '');
  }

  type Agg = { owner: string; day: string; total: number; leads: Set<string>; leadVisit: number; leadCall: number; dealerVisit: number; otherVisit: number; city: Map<string, number> };
  const groups = new Map<string, Agg>();
  for (const a of acts) {
    const owner = (a.assigned_to ?? a.owner_id) as string | null;
    if (!owner) continue; // orphan activity with no owner at all — skip
    const day = csvDateOnly(a.activity_date ?? a.created_at);
    const key = `${owner}|${day}`;
    let g = groups.get(key);
    if (!g) { g = { owner, day, total: 0, leads: new Set(), leadVisit: 0, leadCall: 0, dealerVisit: 0, otherVisit: 0, city: new Map() }; groups.set(key, g); }
    g.total++;
    if (a.lead_id) g.leads.add(a.lead_id);
    const t = String(a.type ?? '').toLowerCase();
    const dv = (a.custom_fields ?? {}).dealer_name;
    const dirId = lookupRefId(dv);
    const hasDir = dirId != null
      || (!!dv && typeof dv === 'object' && !!(dv as any).label)
      || (typeof dv === 'string' && dv.trim() !== '');
    const dt = dirId ? (dirType.get(dirId) ?? '') : '';
    if (t === 'call') g.leadCall++;
    else if (hasDir && dt && /dealer/i.test(dt)) g.dealerVisit++;
    else if (hasDir) g.otherVisit++;
    else g.leadVisit++;
    const city = a.lead_id ? (leadCity.get(a.lead_id) ?? '') : '';
    if (city) g.city.set(city, (g.city.get(city) ?? 0) + 1);
  }

  // Owner meta: display name, users.city, and org-role name (Hierarchy).
  const ownerSet = Array.from(new Set(Array.from(groups.values()).map((g) => g.owner)));
  const ownerName = new Map<string, string>();
  const ownerCity = new Map<string, string>();
  const ownerRoleId = new Map<string, string | null>();
  if (ownerSet.length) {
    const { data } = await supabaseAdmin.from('users').select('id, name, email, city, org_role_id').in('id', ownerSet);
    for (const u of (data ?? []) as any[]) {
      ownerName.set(u.id, (u.name as string) || (u.email as string) || '');
      ownerCity.set(u.id, (u.city as string) || '');
      ownerRoleId.set(u.id, (u.org_role_id as string) ?? null);
    }
  }
  const roleIds = Array.from(new Set(Array.from(ownerRoleId.values()).filter((x): x is string => !!x)));
  const roleName = new Map<string, string>();
  if (roleIds.length) {
    const { data } = await supabaseAdmin.from('org_roles').select('id, name').in('id', roleIds);
    for (const r of (data ?? []) as any[]) roleName.set(r.id, (r.name as string) || '');
  }

  // Deals per (owner, day): created_by the owner, created_at on that day.
  const dealAgg = new Map<string, { deals: number; tonnageKg: number }>();
  if (ownerSet.length) {
    const { data } = await supabaseAdmin.from('crm_deals')
      .select('created_by, created_at, custom_fields').eq('org_id', org_id).is('deleted_at', null).in('created_by', ownerSet);
    for (const d of (data ?? []) as any[]) {
      if (!d.created_by) continue;
      const day = csvDateOnly(d.created_at);
      const key = `${d.created_by}|${day}`;
      const cur = dealAgg.get(key) ?? { deals: 0, tonnageKg: 0 };
      cur.deals++;
      const vk = Number((d.custom_fields ?? {}).volume_kg);
      if (Number.isFinite(vk)) cur.tonnageKg += vk;
      dealAgg.set(key, cur);
    }
  }

  const mostFrequentCity = (m: Map<string, number>): string => {
    let best = '';
    let bestN = -1;
    // Sort by name first so ties resolve deterministically.
    for (const [c, n] of Array.from(m.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
      if (n > bestN) { best = c; bestN = n; }
    }
    return best;
  };

  type Row = { owner: string; hierarchy: string; city: string; total: number; unique: number; leadVisit: number; leadCall: number; dealerVisit: number; otherVisit: number; deals: number; tonnage: number; date: string };
  const rows: Row[] = Array.from(groups.values()).map((g) => {
    const dk = dealAgg.get(`${g.owner}|${g.day}`);
    const uCity = ownerCity.get(g.owner) || '';
    return {
      owner: ownerName.get(g.owner) || '',
      hierarchy: roleName.get(ownerRoleId.get(g.owner) ?? '') || '',
      city: uCity || mostFrequentCity(g.city),
      total: g.total,
      unique: g.leads.size,
      leadVisit: g.leadVisit,
      leadCall: g.leadCall,
      dealerVisit: g.dealerVisit,
      otherVisit: g.otherVisit,
      deals: dk?.deals ?? 0,
      tonnage: dk ? Math.round((dk.tonnageKg / 1000) * 100) / 100 : 0,
      date: g.day,
    };
  });
  rows.sort((a, b) => (a.owner.localeCompare(b.owner)) || a.date.localeCompare(b.date));

  // Grand Total: sum the numeric columns; Hierarchy / City / Date blank.
  const sum = (pick: (r: Row) => number): number => rows.reduce((s, r) => s + pick(r), 0);
  const gt: Row = {
    owner: 'Grand Total', hierarchy: '', city: '',
    total: sum((r) => r.total),
    unique: sum((r) => r.unique),
    leadVisit: sum((r) => r.leadVisit),
    leadCall: sum((r) => r.leadCall),
    dealerVisit: sum((r) => r.dealerVisit),
    otherVisit: sum((r) => r.otherVisit),
    deals: sum((r) => r.deals),
    tonnage: Math.round(sum((r) => r.tonnage) * 100) / 100,
    date: '',
  };

  const cols: Array<{ label: string; get: (r: Row) => unknown }> = [
    { label: 'Owner Name', get: (r) => r.owner },
    { label: 'Hierarchy', get: (r) => r.hierarchy },
    { label: 'City', get: (r) => r.city },
    { label: 'Total Activity', get: (r) => r.total },
    { label: 'Unique Lead', get: (r) => r.unique },
    { label: 'Lead Visit', get: (r) => r.leadVisit },
    { label: 'Lead Call', get: (r) => r.leadCall },
    { label: 'Dealer Visit', get: (r) => r.dealerVisit },
    { label: 'Other Visit', get: (r) => r.otherVisit },
    { label: 'Deals', get: (r) => r.deals },
    { label: 'Tonnage (MT)', get: (r) => r.tonnage },
    { label: 'Date', get: (r) => r.date },
  ];
  sendReportCsv(req, res, 'daywise-report', cols, [...rows, gt]);
}));

// ─── Report: Field Visits (ad-hoc Marketing Visits per field executive) ──────
// A per-exec rollup of marketing visits (the GPS Start→End records stored as
// crm_activities with metadata.kind='marketing_visit'). Client- + owner-scoped
// and date-windowed exactly like the other activity reports, so a manager sees
// their team and a rep sees their own. CSV + ?format=json (dashboard table).
activities.get('/export-field-visits-report', wrap(async (req, res) => {
  const org_id = orgId(req);
  const scope = clientScope(req);
  const ownerIds = await activityReportOwnerIds(req);
  const ownerList = ownerIds === null ? null : ownerIds.filter((id) => UUID_RE.test(id));
  const from = sanitiseDate(req.query.from);
  const to = sanitiseDate(req.query.to);

  // Scoped marketing-visit fetch (needs metadata/status, which the generic
  // activity report fetch doesn't select).
  const visits: any[] = [];
  if (!(ownerList !== null && ownerList.length === 0)) {
    const PAGE = 1000;
    const MAX = 10000;
    for (let offset = 0; visits.length < MAX; offset += PAGE) {
      let q = supabaseAdmin.from('crm_activities')
        .select('id, status, lead_id, owner_id, assigned_to, due_at, created_at, metadata')
        .eq('org_id', org_id).is('deleted_at', null)
        .filter('metadata->>kind', 'eq', 'marketing_visit');
      if (scope.id) q = scope.strict ? q.eq('client_id', scope.id) : q.or(`client_id.is.null,client_id.eq.${scope.id}`);
      if (ownerList !== null) {
        const list = ownerList.join(',');
        q = q.or(`owner_id.in.(${list}),assigned_to.in.(${list})`);
      }
      if (from || to) {
        const lo = from ?? '0001-01-01';
        const hi = to ?? '9999-12-31';
        q = q.or([
          `and(due_at.gte.${lo},due_at.lte.${hi})`,
          `and(due_at.is.null,created_at.gte.${lo},created_at.lte.${hi})`,
        ].join(','));
      }
      q = q.order('due_at', { ascending: false, nullsFirst: false }).order('id', { ascending: true }).range(offset, offset + PAGE - 1);
      const { data, error } = await q;
      if (error) break;
      const chunk = (data ?? []) as any[];
      visits.push(...chunk);
      if (chunk.length < PAGE) break;
    }
  }

  // Resolve owner display names and each visit's lead area (custom_fields.area
  // → fallback city) for the "areas covered" column.
  const owners = await userNameMap(visits.flatMap((v) => [v.assigned_to, v.owner_id]));
  const leadIds = Array.from(new Set(visits.map((v) => v.lead_id).filter((id): id is string => !!id && UUID_RE.test(id))));
  const areaByLead = new Map<string, string>();
  for (let i = 0; i < leadIds.length; i += 500) {
    const { data } = await supabaseAdmin.from('crm_leads').select('id, city, custom_fields').in('id', leadIds.slice(i, i + 500));
    for (const l of (data ?? []) as any[]) {
      const a = String((l.custom_fields && l.custom_fields.area) || l.city || '').trim();
      if (a) areaByLead.set(l.id, a);
    }
  }

  interface VRow { owner: string; total: number; inProgress: number; completed: number; areas: Set<string>; last: string }
  const byOwner = new Map<string, VRow>();
  for (const v of visits) {
    const key = (v.assigned_to as string) || (v.owner_id as string) || 'unassigned';
    const row = byOwner.get(key) ?? { owner: owners.get(key) || 'Unassigned', total: 0, inProgress: 0, completed: 0, areas: new Set<string>(), last: '' };
    row.total++;
    if (v.status === 'completed') row.completed++; else row.inProgress++;
    const area = v.lead_id ? areaByLead.get(v.lead_id) : undefined;
    if (area) row.areas.add(area);
    const when = String(v.due_at || v.created_at || '');
    if (when > row.last) row.last = when;
    byOwner.set(key, row);
  }
  const rows = Array.from(byOwner.values()).sort((a, b) => b.total - a.total || a.owner.localeCompare(b.owner));
  const sum = (pick: (r: VRow) => number) => rows.reduce((s, r) => s + pick(r), 0);
  const gt: VRow = { owner: 'Grand Total', total: sum((r) => r.total), inProgress: sum((r) => r.inProgress), completed: sum((r) => r.completed), areas: new Set(), last: '' };

  const cols = [
    { label: 'Field Executive', get: (r: VRow) => r.owner },
    { label: 'Total Visits', get: (r: VRow) => r.total },
    { label: 'In Progress', get: (r: VRow) => r.inProgress },
    { label: 'Completed', get: (r: VRow) => r.completed },
    { label: 'Areas Covered', get: (r: VRow) => (r.owner === 'Grand Total' ? '' : r.areas.size) },
    { label: 'Last Visit', get: (r: VRow) => csvDateOnly(r.last) },
  ];
  sendReportCsv(req, res, 'field-visits-report', cols, [...rows, gt]);
}));

activities.post('/', idempotency, wrap(async (req, res) => {
  const parsed = normalizeActivityPayload(parse(v.activitySchemaBase, req.body));
  // An activity must be anchored to SOMETHING. A CRM entity (lead /
  // contact / account / deal) is the normal case — but steel-dealer
  // tenants also log visits against a Dealer / People Directory entry
  // alone, carried as a lookup-typed activity custom field (e.g. SRS's
  // custom_fields.dealer_name → people_directory row). Accept those;
  // keep rejecting true orphans (nothing linked at all), which never
  // surface in any timeline view.
  const hasEntityLink = Boolean(parsed.lead_id || parsed.contact_id || parsed.account_id || parsed.deal_id);
  if (!hasEntityLink) {
    const cf = (parsed.custom_fields ?? {}) as Record<string, unknown>;
    const filledKeys = Object.keys(cf).filter((k) => {
      const val = cf[k];
      return val !== null && val !== undefined && String(val).trim() !== '';
    });
    let directoryLinked = false;
    if (filledKeys.length) {
      const { data: lookupDefs } = await supabaseAdmin
        .from('crm_custom_field_defs')
        .select('field_key')
        .eq('org_id', orgId(req))
        .eq('entity_type', 'activity')
        .eq('field_type', 'lookup')
        .in('field_key', filledKeys);
      directoryLinked = !!lookupDefs?.length;
    }
    if (!directoryLinked) {
      throw new AppError(400, 'Activity must be linked to a lead, contact, account, deal, or a directory entry', 'VALIDATION');
    }
  }
  // Derive client_id from the linked lead / contact / account / deal
  // when one is present, instead of blindly stamping clientId(req) from
  // the X-Client-Id header. NBA "Call the lead" / "Follow up" flows
  // surface from any list view — if the user's picker happens to be
  // on a different tenant when the suggestion fires, the activity
  // would otherwise land on the wrong client and become invisible on
  // the lead's detail page (the activities tab is scoped to the lead's
  // client). For directory-only creates there is no linked entity, so
  // fall back to the header and then to the CREATOR's own client —
  // otherwise a rep whose app sends no X-Client-Id would write a
  // client_id NULL row that client-scoped list views never show.
  const linkedClientId = await resolveLinkedClientId(orgId(req), parsed);
  const payload: Record<string, unknown> = {
    ...parsed,
    client_id: linkedClientId ?? clientId(req) ?? (req as AuthRequest).user?.client_id ?? null,
  };
  // Default owner to the creating user when not specified. Otherwise
  // a non-admin user could create an activity they're then not allowed
  // to see (because activityVisibilityScope filters on owner_id /
  // assigned_to). Admins explicitly setting owner_id keep that value.
  // Connected-B2B extras (several assignees, product interested, form serial). For every other
  // client these keys are dropped and nothing below changes.
  const assigneeIds = await activityExtras.applyActivityExtras({
    orgId: orgId(req), clientId: (payload.client_id as string | null) ?? null, payload,
  });
  // With a list of assignees the creator stays on as owner, so they can still see what they set up.
  if (assigneeIds?.length && !payload.owner_id) {
    const uid = userId(req);
    if (uid) payload.owner_id = uid;
  }
  if (!payload.owner_id && !payload.assigned_to) {
    const uid = userId(req);
    if (uid) payload.owner_id = uid;
  }
  // Validate any admin-defined activity custom fields against the
  // crm_custom_field_defs catalogue (entity_type='activity'). Mirrors
  // the lead/deal create paths so type checks + formula stamping run.
  if (payload.custom_fields !== undefined) {
    payload.custom_fields = await validateAndStampCustomFields(
      orgId(req), (payload.client_id as string | null) ?? null, 'activity',
      payload.custom_fields as Record<string, unknown>,
    );
  }
  const created = restoreCarrierType(await writeActivityResilient(payload, (p) => crud.create('crm_activities', orgId(req), p, userId(req))) as Record<string, unknown>);
  if (assigneeIds !== undefined) {
    await activityExtras.replaceActivityAssignees({
      orgId: orgId(req), clientId: (created.client_id as string | null) ?? null, activityId: created.id as string,
      ids: assigneeIds, actorId: userId(req) ?? null, subject: created.subject as string | null,
    });
  }
  // Run the tenant's `activity_created` (and, for a logged-complete activity, `activity_completed`)
  // automations. Fire-and-forget: never blocks or fails the write.
  void fireActivityLifecycle(orgId(req), userId(req), null, created);
  void stampLeadContactTimestamps(orgId(req), null, created);
  // Side-effect: mirror to the assignee/owner's Google Calendar when
  // they've connected the integration. Fire-and-forget — calendar
  // hiccups must not block the CRM write or the response.
  void (async () => {
    try {
      const { pushActivity } = await import('../services/integrations/googleCalendar.service');
      const evId = await pushActivity(orgId(req), created as any);
      if (evId) {
        await supabaseAdmin.from('crm_activities').update({ google_event_id: evId }).eq('id', created.id);
      }
    } catch (e) { console.warn('[googleCalendar] post-create hook failed', (e as Error).message); }
  })();
  // Same side-effect, Outlook Calendar — independent of the Google hook
  // above (a rep can have either, both, or neither connected).
  void (async () => {
    try {
      const { pushActivity } = await import('../services/integrations/outlookCalendar.service');
      const evId = await pushActivity(orgId(req), created as any);
      if (evId) {
        await supabaseAdmin.from('crm_activities').update({ outlook_event_id: evId }).eq('id', created.id);
      }
    } catch (e) { console.warn('[outlookCalendar] post-create hook failed', (e as Error).message); }
  })();
  const [createdOut] = await activityExtras.stampAssignees([await stampOwnerName(created)] as Record<string, any>[]);
  res.status(201).json(createdOut);
}));
// Next-best-activity ranking — "what should I do first" instead of a flat chronological list.
// Deterministic (no AI call, no quota spend): see activityNextBest.service.ts for the scoring.
// Declared BEFORE activities.get('/:id', …) so Express doesn't capture "next-best" as an id (same
// reasoning as the /summary and /calendar routes above).
// `?team=true` is an explicit, caller-requested wider view for a manager/admin — mirrors the
// dashboard/app UI offering "my list" vs "team list", not an auto-detected role switch.
activities.get('/next-best', wrap(async (req, res) => {
  const uid = userId(req);
  if (!uid) throw new AppError(400, 'No user context', 'NO_USER');
  const teamWide = String(req.query.team ?? '').toLowerCase() === 'true';
  const limit = Math.min(20, Math.max(1, Number(req.query.limit) || 5));
  const ranked = await activityNextBestSvc.rankActivities({
    org_id: orgId(req), user_id: uid, client_id: clientScope(req).id, teamWide, limit,
  });
  const enriched = await enrichActivities(ranked.map((r) => r.activity) as Record<string, any>[]);
  res.json({
    success: true,
    data: ranked.map((r, i) => ({ activity: enriched[i], score: r.score, reason: r.reason })),
  });
}));
activities.get('/:id', wrap(async (req, res) => {
  const row = await crud.get('crm_activities', orgId(req), req.params.id, true, clientScope(req).id) as Record<string, unknown>;
  const err = await activityAccessError(req as AuthRequest, row);
  if (err) throw err;
  const [enriched] = await enrichActivities([row] as Record<string, any>[]);
  res.json(enriched);
}));
activities.patch('/:id', wrap(async (req, res) => {
  const existing = await crud.get('crm_activities', orgId(req), req.params.id, true, clientScope(req).id) as Record<string, unknown>;
  const err = await activityAccessError(req as AuthRequest, existing);
  if (err) throw err;
  const patched = normalizeActivityPayload(parse(v.activitySchemaBase.partial(), req.body));
  // Spark & Ray: only a tenant admin may mark an activity complete. Reps can log
  // and edit activities, but flipping an open one to completed (status ->
  // completed, or a fresh completed_at stamp) is admin-only. Other tenants are
  // unchanged. Enforced here so the UI gate can't be bypassed.
  {
    const actClientId = ((existing as { client_id?: string | null }).client_id) ?? null;
    const alreadyDone = (existing as { status?: string | null }).status === 'completed'
      || (existing as { completed_at?: string | null }).completed_at != null;
    const completing = patched.status === 'completed' || patched.completed_at != null;
    if (completing && !alreadyDone && isB2bClient(actClientId) && !isTenantAdmin((req as AuthRequest).user)) {
      throw new AppError(403, 'Only an admin can mark an activity complete.', 'FORBIDDEN');
    }
  }
  // Same validate/stamp pass as the create handler for activity
  // custom fields. Merge over the existing custom_fields blob so a
  // partial PATCH that only touches one key doesn't drop the rest.
  if (patched.custom_fields !== undefined) {
    const beforeCf = ((existing as { custom_fields?: Record<string, unknown> | null }).custom_fields ?? {});
    const merged = { ...beforeCf, ...(patched.custom_fields as Record<string, unknown>) };
    patched.custom_fields = await validateAndStampCustomFields(
      orgId(req), ((existing as { client_id?: string | null }).client_id) ?? null, 'activity', merged,
    );
  }
  const assigneeIds = await activityExtras.applyActivityExtras({
    orgId: orgId(req), clientId: ((existing as { client_id?: string | null }).client_id) ?? null, payload: patched,
  });
  const updated = restoreCarrierType(await writeActivityResilient(patched, (p) => crud.update('crm_activities', orgId(req), req.params.id, p, userId(req), clientScope(req).id)) as Record<string, unknown>);
  if (assigneeIds !== undefined) {
    await activityExtras.replaceActivityAssignees({
      orgId: orgId(req), clientId: (updated.client_id as string | null) ?? null, activityId: req.params.id,
      ids: assigneeIds, actorId: userId(req) ?? null, subject: updated.subject as string | null,
    });
  }
  // `activity_completed` fires once, on the empty -> set transition of completed_at (not on later edits).
  void fireActivityLifecycle(orgId(req), userId(req), existing, updated);
  void stampLeadContactTimestamps(orgId(req), existing, updated);
  void (async () => {
    try {
      const { pushActivity } = await import('../services/integrations/googleCalendar.service');
      const evId = await pushActivity(orgId(req), updated as any);
      if (evId && evId !== updated.google_event_id) {
        await supabaseAdmin.from('crm_activities').update({ google_event_id: evId }).eq('id', updated.id);
      }
    } catch (e) { console.warn('[googleCalendar] post-update hook failed', (e as Error).message); }
  })();
  void (async () => {
    try {
      const { pushActivity } = await import('../services/integrations/outlookCalendar.service');
      const evId = await pushActivity(orgId(req), updated as any);
      if (evId && evId !== updated.outlook_event_id) {
        await supabaseAdmin.from('crm_activities').update({ outlook_event_id: evId }).eq('id', updated.id);
      }
    } catch (e) { console.warn('[outlookCalendar] post-update hook failed', (e as Error).message); }
  })();
  const [updatedOut] = await activityExtras.stampAssignees([await stampOwnerName(updated)] as Record<string, any>[]);
  res.json(updatedOut);
}));
activities.delete('/:id', wrap(async (req, res) => {
  const existing = await crud.get('crm_activities', orgId(req), req.params.id, true, clientScope(req).id) as Record<string, unknown>;
  const err = await activityAccessError(req as AuthRequest, existing);
  if (err) throw err;
  await crud.softDelete('crm_activities', orgId(req), req.params.id, clientScope(req).id);
  void (async () => {
    try {
      const { deleteActivity } = await import('../services/integrations/googleCalendar.service');
      await deleteActivity(orgId(req), existing as any);
    } catch (e) { console.warn('[googleCalendar] post-delete hook failed', (e as Error).message); }
  })();
  void (async () => {
    try {
      const { deleteActivity } = await import('../services/integrations/outlookCalendar.service');
      await deleteActivity(orgId(req), existing as any);
    } catch (e) { console.warn('[outlookCalendar] post-delete hook failed', (e as Error).message); }
  })();
  res.status(204).end();
}));
router.use('/activities', rbac.requireModuleAccess('crm_activities'), activities);

// ─────────────────────────────────────────────────────────────────────
// "My Tasks" — the authenticated caller's OWN activities, each stamped
// with WHO ASSIGNED it. A general CRM capability (every tenant), kept
// deliberately separate from the full activities list: it is hard-scoped
// to the caller (owner_id = me OR assigned_to = me), not the role /
// hierarchy visibility the list applies, so every rep gets exactly their
// own worklist regardless of their org-role data_scope. Any authenticated
// user with activities-module access may call it; it never widens past
// their own rows.
//
// Assigner signal: crm_activities has NO dedicated `assigned_by` column.
// The best available signal is `created_by` — the user who logged /
// assigned the activity, stamped by crud.create() on every write. We
// surface it as `assigned_by_name` (null when created_by is null, e.g.
// system / import / automation rows). An explicit `assigned_by` (distinct
// from the creator) would require a future additive migration.
//
// Resilient: only core columns (org_id, client_id, owner_id, assigned_to,
// status, due_at, completed_at, created_at, deleted_at) are queried — all
// present across every tenant — so an optional/absent column degrades to
// null rather than 500ing.
const MY_TASK_STATUSES = new Set(['open', 'in_progress', 'completed', 'cancelled']);
const MY_TASK_DATE_RE = /^\d{4}-\d{2}-\d{2}([T ].*)?$/;
router.get('/my-tasks', rbac.requireModuleAccess('crm_activities'), wrap(async (req, res) => {
  const me = userId(req);
  if (!me || !UUID_RE.test(me)) throw new AppError(401, 'No authenticated user on request', 'NO_USER');
  const org = orgId(req);
  const scope = clientScope(req);
  const nowIso = new Date().toISOString();

  const limit = Math.min(Math.max(Number(req.query.limit ?? 50) || 50, 1), 200);
  const page = Math.max(Number(req.query.page ?? 1) || 1, 1);

  // Optional, validated filters.
  const statusQ = typeof req.query.status === 'string' ? req.query.status.trim().toLowerCase() : '';
  const status = MY_TASK_STATUSES.has(statusQ) ? statusQ : null;
  const overdue = String(req.query.overdue ?? '').toLowerCase() === 'true';
  const from = typeof req.query.from === 'string' && MY_TASK_DATE_RE.test(req.query.from) ? req.query.from : null;
  const to = typeof req.query.to === 'string' && MY_TASK_DATE_RE.test(req.query.to) ? req.query.to : null;

  let q = supabaseAdmin
    .from('crm_activities')
    .select('*', { count: 'exact' })
    .eq('org_id', org)
    .is('deleted_at', null);
  // Tenant/client scope — strict for client-pinned users / an explicit
  // picker, shared+own otherwise (same semantics as the activities list).
  if (scope.id) {
    q = scope.strict ? q.eq('client_id', scope.id) : q.or(`client_id.is.null,client_id.eq.${scope.id}`);
  }
  // MINE: owner_id = me OR assigned_to = me. Activities are usually tracked
  // via assigned_to (owner_id null), so both columns must be matched. `me`
  // is a JWT-derived UUID (validated above) — safe to interpolate.
  q = q.or(`owner_id.eq.${me},assigned_to.eq.${me}`);

  if (status) {
    // 'completed' also covers the legacy 'done' synonym some tenants store.
    q = status === 'completed' ? q.in('status', ['completed', 'done']) : q.eq('status', status);
  } else if (!overdue) {
    // Sensible default — the actionable worklist: open / upcoming tasks,
    // excluding anything already completed or cancelled. NULL-status rows
    // (ad-hoc notes / calls) are kept via the explicit is-null branch so
    // they don't silently vanish.
    q = q.or('status.is.null,status.not.in.(completed,done,cancelled)').is('completed_at', null);
  }

  if (overdue) {
    // Past its due date and not yet completed.
    q = q.not('due_at', 'is', null).lt('due_at', nowIso).is('completed_at', null);
  }

  // Optional due-date window.
  if (from) q = q.gte('due_at', from);
  if (to) q = q.lte('due_at', to);

  // Soonest first: nearest due date at the top, undated tasks last.
  q = q
    .order('due_at', { ascending: true, nullsFirst: false })
    .order('created_at', { ascending: true })
    .range((page - 1) * limit, page * limit - 1);

  const { data, error, count } = await q;
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  const rows = (data ?? []) as Record<string, any>[];

  // Decorate: owner/assignee names + linked lead/contact/account/company/
  // deal names, then the assigner (created_by → assigned_by_name).
  const enriched = await enrichActivities(rows);
  const withAssigner = await stampCreatedByNames(enriched as Array<Record<string, any>>);

  const out = withAssigner.map((r: Record<string, any>) => {
    const isOverdue =
      Boolean(r.due_at) &&
      String(r.due_at) < nowIso &&
      !r.completed_at &&
      !['completed', 'done', 'cancelled'].includes(String(r.status ?? '').toLowerCase());
    return {
      id: r.id,
      type: r.type ?? null,
      subject: r.subject ?? null,
      body: r.body ?? null,
      status: r.status ?? null,
      due_at: r.due_at ?? null,
      completed_at: r.completed_at ?? null,
      activity_date: r.activity_date ?? null,
      created_at: r.created_at ?? null,
      lead_id: r.lead_id ?? null,
      lead_name: r.lead_name ?? null,
      lead_phone: r.lead_phone ?? null,
      contact_id: r.contact_id ?? null,
      contact_name: r.contact_name ?? null,
      account_id: r.account_id ?? null,
      account_name: r.account_name ?? null,
      company_id: r.company_id ?? null,
      company_name: r.company_name ?? null,
      deal_id: r.deal_id ?? null,
      deal_name: r.deal_name ?? null,
      owner_id: r.owner_id ?? null,
      owner_name: r.owner_name ?? null,
      assigned_to: r.assigned_to ?? null,
      assigned_to_name: r.assigned_to_name ?? null,
      // Assigner = whoever created / logged the activity (best available
      // signal; see header comment). `assigned_by` is the raw user id,
      // `assigned_by_name` the resolved display name (null when unknown).
      assigned_by: r.created_by ?? null,
      assigned_by_name: r.created_by_name ?? null,
      is_overdue: isOverdue,
    };
  });

  res.json({
    success: true,
    data: out,
    pagination: {
      total: count ?? 0,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil((count ?? 0) / limit)),
      hasNext: page * limit < (count ?? 0),
      hasPrev: page > 1,
    },
  });
}));

const notes = express.Router();
notes.get('/', wrap(async (req, res) => res.json(
  await crud.clientScopedList('crm_notes', orgId(req), clientScope(req).id, req.query, { softDelete: false, strictClient: clientScope(req).strict })
)));
notes.post('/', idempotency, wrap(async (req, res) => {
  const parsed = parse(v.noteSchema, req.body);
  const payload: Record<string, unknown> = { ...parsed, client_id: clientId(req) };
  res.status(201).json(await crud.create('crm_notes', orgId(req), payload, userId(req)));
}));
notes.patch('/:id', wrap(async (req, res) =>
  res.json(await crud.update('crm_notes', orgId(req), req.params.id, parse(v.noteSchema.partial(), req.body), userId(req), clientScope(req).id))));
notes.delete('/:id', wrap(async (req, res) => { await crud.hardDelete('crm_notes', orgId(req), req.params.id, clientScope(req).id); res.status(204).end(); }));
router.use('/notes', notes);

const tasks = express.Router();
tasks.get('/', wrap(async (req, res) => res.json(
  await stampOwnerNames(await crud.clientScopedList('crm_activities', orgId(req), clientScope(req).id, { type: 'task', ...req.query }, { defaultSort: { column: 'due_at', ascending: true }, dateRangeColumn: 'due_at', strictClient: clientScope(req).strict }))
)));
tasks.post('/', idempotency, wrap(async (req, res) => {
  const parsed = parse(v.taskSchema, req.body);
  const payload: Record<string, unknown> = { ...parsed, type: 'task' as const, client_id: clientId(req) };
  const createdTask = await crud.create('crm_activities', orgId(req), payload, userId(req)) as Record<string, unknown>;
  void fireActivityLifecycle(orgId(req), userId(req), null, createdTask);
  void stampLeadContactTimestamps(orgId(req), null, createdTask);
  res.status(201).json(await stampOwnerName(createdTask));
}));
tasks.get('/:id', wrap(async (req, res) => res.json(await stampOwnerName(await crud.get('crm_activities', orgId(req), req.params.id, true, clientScope(req).id)))));
tasks.patch('/:id', wrap(async (req, res) => {
  const parsed = parse(v.taskSchema.partial(), req.body);
  const payload: Record<string, unknown> = { ...parsed };
  if (parsed.status === 'done' && !parsed.completed_at) {
    payload.completed_at = new Date().toISOString();
  }
  // The row as it was, so `activity_completed` fires only when this patch completes it.
  const taskBefore = await crud.get('crm_activities', orgId(req), req.params.id, true, clientScope(req).id) as Record<string, unknown>;
  const updatedTask = await crud.update('crm_activities', orgId(req), req.params.id, payload, userId(req), clientScope(req).id) as Record<string, unknown>;
  void fireActivityLifecycle(orgId(req), userId(req), taskBefore, updatedTask);
  void stampLeadContactTimestamps(orgId(req), taskBefore, updatedTask);
  res.json(await stampOwnerName(updatedTask));
}));
tasks.delete('/:id', wrap(async (req, res) => { await crud.softDelete('crm_activities', orgId(req), req.params.id, clientScope(req).id); res.status(204).end(); }));
router.use('/tasks', rbac.requireModuleAccess('crm_tasks'), tasks);

// ---------- STATES + CITIES (location management) -------------------
const states = express.Router();
states.get('/', wrap(async (req, res) => {
  // An organisation whose location master was never seeded gets all states (and the major cities) on first use.
  await ensureLocationMaster(orgId(req));
  res.json(await crud.list('crm_states', orgId(req), req.query, { softDelete: false, defaultSort: { column: 'name', ascending: true }, searchColumns: ['name','code'] }));
}));
states.post('/', wrap(async (req, res) =>
  res.status(201).json(await crud.create('crm_states', orgId(req), parse(v.stateSchema, req.body), userId(req)))));
states.patch('/:id', wrap(async (req, res) =>
  res.json(await crud.update('crm_states', orgId(req), req.params.id, parse(v.stateSchema.partial(), req.body), userId(req), clientScope(req).id))));
states.delete('/:id', wrap(async (req, res) => { await crud.hardDelete('crm_states', orgId(req), req.params.id, clientScope(req).id); res.status(204).end(); }));
states.get('/:id/cities', wrap(async (req, res) => res.json(
  await crud.clientScopedList(
    'crm_cities',
    orgId(req),
    clientScope(req).id,
    { state_id: req.params.id, ...req.query },
    {
      softDelete: false,
      defaultSort: { column: 'name', ascending: true },
      // Permissive client scoping: NULL client_id = shared / org-wide
      // reference data (cities are India-wide and used by every
      // client's lead form). Per-client additions stay client-scoped.
      // Without this, Kinematic's lead form came up empty after the
      // Tata-Tiscon-only strict scope was applied.
    },
  )
)));
states.post('/seed-indian', wrap(async (req, res) => {
  const { data, error } = await supabaseAdmin.rpc('crm_seed_indian_locations', { p_org_id: orgId(req) });
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  res.json(data ?? { states: 0, cities: 0 });
}));
router.use('/states', states);

const cities = express.Router();
cities.get('/', wrap(async (req, res) => res.json(
  await crud.clientScopedList('crm_cities', orgId(req), clientScope(req).id, req.query, {
    softDelete: false,
    defaultSort: { column: 'name', ascending: true },
    searchColumns: ['name'],
    // Permissive: NULL client_id is shared org-wide reference data;
    // per-client additions still narrow to that client. Strict
    // scoping was a Tata-Tiscon-only requirement that emptied every
    // other client's lead form. People Directory has its own
    // per-tenant city allow-list (via crm_client_locations) for the
    // narrower use case.
  })
)));
cities.post('/', wrap(async (req, res) => {
  // Stamp the active client onto every new city so the list endpoints'
  // strictClient gate sees them. Without this, cities added under a
  // selected client landed with client_id = NULL and never came back
  // out of the People Directory dropdown (which strict-scopes on the
  // same column).
  const parsed = parse(v.citySchema, req.body);
  const cid = clientScope(req).id;
  const payload: Record<string, unknown> = { ...parsed };
  if (cid && payload.client_id == null) payload.client_id = cid;
  res.status(201).json(await crud.create('crm_cities', orgId(req), payload, userId(req)));
}));
cities.patch('/:id', wrap(async (req, res) =>
  res.json(await crud.update('crm_cities', orgId(req), req.params.id, parse(v.citySchema.partial(), req.body), userId(req), clientScope(req).id))));
cities.delete('/:id', wrap(async (req, res) => { await crud.hardDelete('crm_cities', orgId(req), req.params.id, clientScope(req).id); res.status(204).end(); }));
router.use('/cities', cities);

// Blocks (talukas) — admin-managed catalogue of administrative blocks
// inside a district. Tata's Champions capture block on every lead so
// reports can roll up below the district level. The block field on
// the lead form is a lookup-record custom field (target=crm_blocks)
// with a filter[district] clause auto-stamped from the lead's city.
// The lookup-search route also gates by the rep's effective cities so
// a Dhanbad Champion never sees Sahibganj blocks.
const blocks = express.Router();
blocks.get('/', wrap(async (req, res) => res.json(
  await crud.clientScopedList('crm_blocks', orgId(req), clientScope(req).id, req.query, {
    defaultSort: { column: 'position', ascending: true },
    searchColumns: ['name', 'district'],
  })
)));
blocks.post('/', wrap(async (req, res) => {
  const parsed = parse(v.blockSchema, req.body);
  const cid = clientId(req);
  // Position defaults to (max in district)+1 so admin-added rows land
  // at the end of the district's dropdown without re-ordering.
  const { data: maxRow } = await supabaseAdmin.from('crm_blocks')
    .select('position').eq('org_id', orgId(req)).eq('district', parsed.district)
    .order('position', { ascending: false }).limit(1).maybeSingle();
  const nextPos = ((maxRow?.position as number | undefined) ?? -1) + 1;
  const payload = { ...parsed, client_id: cid ?? null, position: parsed.position ?? nextPos };
  res.status(201).json(await crud.create('crm_blocks', orgId(req), payload, userId(req)));
}));
blocks.patch('/:id', wrap(async (req, res) =>
  res.json(await crud.update('crm_blocks', orgId(req), req.params.id, parse(v.blockSchema.partial(), req.body), userId(req), clientScope(req).id))));
blocks.delete('/:id', wrap(async (req, res) => {
  await crud.softDelete('crm_blocks', orgId(req), req.params.id, clientScope(req).id);
  res.status(204).end();
}));
// GET open to every CRM user (the lead form picker needs it). Mutations
// gated to crm_settings — admins curate, reps just consume.
router.use('/blocks', (req, res, next) => {
  if (req.method === 'GET') return next();
  return rbac.requireModuleAccess('crm_settings')(req, res, next);
}, blocks);

function attach(
  path: string,
  table: string,
  schema: z.ZodObject<z.ZodRawShape>,
  opts: Partial<crud.CrudOpts> & { clientScoped?: boolean } = {},
) {
  const r = express.Router();
  r.get('/', wrap(async (req, res) => {
    if (opts.clientScoped) {
      // Route through the shared helper so query filters actually apply:
      // `q` (via searchColumns), any non-reserved key as `.eq`, plus the
      // client scope. Previously this branch built its own query and
      // ignored req.query, so e.g. the products search box + category
      // filter did nothing.
      const scope = clientScope(req);
      const data = await crud.clientScopedList(table, orgId(req), scope.id, req.query, {
        ...opts,
        strictClient: scope.strict,
      });
      return res.json(data);
    }
    res.json(await crud.list(table, orgId(req), req.query, opts));
  }));
  r.post('/', wrap(async (req, res) => {
    const parsed = parse(schema, req.body);
    const payload: Record<string, unknown> = { ...parsed };
    if (opts.clientScoped) payload.client_id = clientId(req);
    res.status(201).json(await crud.create(table, orgId(req), payload, userId(req)));
  }));
  r.get('/:id', wrap(async (req, res) => {
    const cid = opts.clientScoped ? clientScope(req).id : null;
    res.json(await crud.get(table, orgId(req), req.params.id, opts.softDelete !== false, cid));
  }));
  r.patch('/:id', wrap(async (req, res) => {
    const cid = opts.clientScoped ? clientScope(req).id : null;
    res.json(await crud.update(table, orgId(req), req.params.id, parse(schema.partial(), req.body), userId(req), cid));
  }));
  r.delete('/:id', wrap(async (req, res) => {
    const cid = opts.clientScoped ? clientScope(req).id : null;
    if (opts.softDelete === false) await crud.hardDelete(table, orgId(req), req.params.id, cid);
    else await crud.softDelete(table, orgId(req), req.params.id, cid);
    res.status(204).end();
  }));
  router.use(path, r);
}
attach('/lead-sources', 'crm_lead_sources', v.leadSourceSchema, { softDelete: false, clientScoped: true });
attach('/assignment-rules', 'crm_lead_assignment_rules', v.assignmentRuleSchema, { softDelete: false, clientScoped: true });
attach('/territories', 'crm_territories', v.territorySchema, { softDelete: false, clientScoped: true });
// Standardize the admin CRUD on the LIVE engine table (crm_automations) — the
// one fireForTrigger() reads. Previously this pointed at crm_workflow_automations
// (the decoupled edge-function table), so every automation an admin created
// silently never fired.
attach('/automations', 'crm_automations', v.automationSchema, { softDelete: false, clientScoped: true });
// Manual trigger for the time-based scheduler (lead_idle / deal_stalled /
// task_overdue) — super_admin only; also runs automatically in-process.
router.post('/automation-scheduler/run', wrap(async (req, res) => {
  const role = ((req as AuthRequest).user?.role ?? '').toLowerCase();
  if (role !== 'super_admin') throw new AppError(403, 'super_admin only', 'FORBIDDEN');
  res.json(await automationsSvc.runScheduledAutomations());
}));

// ── Phase 2: ordered automation flows (crm_flows / crm_flow_steps) ──
// Admin CRUD for flows + their steps. NOT yet wired into the live trigger
// path (the shared backend also serves Tata, where these tables don't exist
// yet); exercise a flow via /flow-test-run below until the live cutover.
attach('/flows', 'crm_flows', v.flowSchema, { softDelete: false, clientScoped: true });
// Steps belong to a flow (no client_id column) — org-scoped, not client-scoped.
attach('/flow-steps', 'crm_flow_steps', v.flowStepSchema, { softDelete: false, clientScoped: false });
// Manual QA (super_admin) — run one flow against a real entity and return the
// step count executed. Verifies ordered execution before the live cutover.
router.post('/flow-test-run', wrap(async (req, res) => {
  const role = ((req as AuthRequest).user?.role ?? '').toLowerCase();
  if (role !== 'super_admin') throw new AppError(403, 'super_admin only', 'FORBIDDEN');
  const { flow_id, entity_type, entity_id } = (req.body ?? {}) as { flow_id?: string; entity_type?: string; entity_id?: string };
  if (!flow_id || !entity_type || !entity_id) throw new AppError(400, 'flow_id, entity_type, entity_id required', 'BAD_REQUEST');
  res.json(await flowsSvc.testRunFlow(orgId(req), flow_id, entity_type as any, entity_id, (req as AuthRequest).user?.id));
}));
// Resume flow-runs whose delay is up (Phase-2 step 3). Scoped to this request's
// project. Runs automatically in-process too (server.ts); this is the manual /
// cron trigger. super_admin only.
router.post('/flow-runs/resume', wrap(async (req, res) => {
  const role = ((req as AuthRequest).user?.role ?? '').toLowerCase();
  if (role !== 'super_admin') throw new AppError(403, 'super_admin only', 'FORBIDDEN');
  res.json(await flowsSvc.resumeWaitingFlowRuns());
}));
// Query shim for the custom-fields catalogue. Registered BEFORE the generic
// attach() router so both fixes apply to every verb:
//  1. `entity` → `entity_type`. The column is entity_type, but the mobile
//     clients still send the legacy `entity` param — the generic list helper
//     .eq()s every non-reserved query key verbatim, so `?entity=lead` was
//     500ing with `column crm_custom_field_defs.entity does not exist`
//     (seen live in the Tata Postgres logs) and the app got no fields.
//  2. GET defaults to ACTIVE definitions only. Deleting/reconciling a field
//     tombstones it (is_active=false), but the generic list never filtered
//     is_active, so "deleted" fields kept rendering on the mobile forms.
//     Admin/tooling can pass include_inactive=1 to see tombstones.
const CUSTOM_FIELD_BUILTIN_ENTITIES = new Set<string>(v.CUSTOM_FIELD_BUILTIN_ENTITIES);
router.use('/custom-fields', async (req, _res, next) => {
  try {
    const q = req.query as Record<string, unknown>;
    if (q.entity !== undefined) {
      if (q.entity_type === undefined) q.entity_type = q.entity;
      delete q.entity;
    }
    if (req.method === 'GET') {
      const wantsInactive = q.include_inactive !== undefined && String(q.include_inactive) !== '0' && String(q.include_inactive) !== 'false';
      delete q.include_inactive; // never let it reach the generic .eq() loop
      if (!wantsInactive && q.is_active === undefined) q.is_active = 'true';
    }
    // A custom object's fields use entity_type = <object.key> (crm_custom_objects.key). On
    // create / update, verify a non-built-in entity_type names a real custom object for this
    // tenant, so a typo can't create an orphan field def. (The field-def validator accepts any
    // key-shaped entity_type; this is where a key that is not a built-in is checked for real.)
    if (req.method === 'POST' || req.method === 'PATCH') {
      const et = (req.body as Record<string, unknown> | undefined)?.entity_type;
      if (typeof et === 'string' && et.length > 0 && !CUSTOM_FIELD_BUILTIN_ENTITIES.has(et)) {
        try {
          await customObjectsSvc.getObject(orgId(req), clientId(req), et);
        } catch (err) {
          if (err instanceof AppError && err.statusCode === 404) {
            throw new AppError(400, `entity_type "${et}" is not a built-in entity (lead, contact, account, deal, activity, product) or an existing custom object`, 'BAD_INPUT');
          }
          throw err;
        }
      }
    }
    next();
  } catch (e) {
    next(e);
  }
});
attach('/custom-fields', 'crm_custom_field_defs', v.customFieldSchema, { softDelete: false, clientScoped: true });

// ── Scheduled report digests ───────────────────────────────────────────────
// Recurring (daily/weekly/monthly) emails that render an analytics report and
// send it to a recipient list. Gated by crm_settings (an admin/manager manage
// surface). Dispatched by runDueReportDigests() — see server.ts + cron.routes.
const reportSchedules = express.Router();
reportSchedules.use(rbac.requireModuleAccess('crm_settings'));

reportSchedules.get('/catalog', wrap(async (_req, res) => {
  res.json({ success: true, data: reportSchedulesSvc.reportCatalog() });
}));
reportSchedules.get('/', wrap(async (req, res) => {
  const data = await reportSchedulesSvc.listSchedules(orgId(req), clientId(req));
  res.json({ success: true, data });
}));
reportSchedules.post('/', wrap(async (req, res) => {
  const parsed = v.reportScheduleSchema.safeParse(req.body);
  if (!parsed.success) throw new AppError(400, parsed.error.issues[0]?.message || 'Invalid schedule', 'VALIDATION');
  const d = parsed.data;
  const data = await reportSchedulesSvc.createSchedule({
    name: d.name,
    report_key: d.report_key,
    config: d.config ?? null,
    frequency: d.frequency,
    send_hour: d.send_hour,
    day_of_week: d.day_of_week ?? null,
    day_of_month: d.day_of_month ?? null,
    to_emails: d.to_emails,
    is_active: d.is_active,
    org_id: orgId(req),
    client_id: clientId(req),
    created_by: userId(req) ?? null,
  });
  res.json({ success: true, data });
}));
reportSchedules.patch('/:id', wrap(async (req, res) => {
  const parsed = v.reportScheduleSchema.partial().safeParse(req.body);
  if (!parsed.success) throw new AppError(400, parsed.error.issues[0]?.message || 'Invalid schedule', 'VALIDATION');
  const data = await reportSchedulesSvc.updateSchedule(orgId(req), req.params.id, parsed.data);
  res.json({ success: true, data });
}));
reportSchedules.delete('/:id', wrap(async (req, res) => {
  await reportSchedulesSvc.deleteSchedule(orgId(req), req.params.id);
  res.json({ success: true });
}));
// Send one digest immediately (preview / test).
reportSchedules.post('/:id/run-now', wrap(async (req, res) => {
  const list = await reportSchedulesSvc.listSchedules(orgId(req), clientId(req));
  const sched = (list as any[]).find((s) => s.id === req.params.id);
  if (!sched) throw new AppError(404, 'Schedule not found', 'NOT_FOUND');
  const { subject, html } = await reportSchedulesSvc.renderDigest(sched);
  let sent = 0;
  for (const to of (sched.to_emails as string[])) {
    try { await emailsSvc.sendEmail({ org_id: sched.org_id, user_id: userId(req), to, subject, body_html: html, bypass_suppression: true }); sent++; } catch { /* per-recipient */ }
  }
  res.json({ success: true, data: { sent, recipients: sched.to_emails?.length ?? 0 } });
}));
router.use('/report-schedules', reportSchedules);

// ── My Day — the rep's beat agenda ─────────────────────────────────────────
// One call that powers the "My Day" screen on iOS/Android (and a web widget):
// the signed-in rep's activities due today, anything overdue, a peek at what's
// upcoming, and their open leads — geo-sorted by nearest when the device
// passes ?lat=&lng=. Activities are matched on owner_id OR assigned_to (the
// generic list helper only does one), tasks are crm_activities with
// type='task'. Read-only, rep-scoped, client-scoped.
function haversineKm(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const R = 6371, toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(bLat - aLat), dLng = toRad(bLng - aLng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
}

router.get('/my-day', wrap(async (req, res) => {
  const org = orgId(req);
  const rep = userId(req);
  if (!rep || !UUID_RE.test(rep)) throw new AppError(400, 'No user context', 'NO_USER');
  const scope = clientScope(req);

  const lat = parseFloat(String(req.query.lat ?? ''));
  const lng = parseFloat(String(req.query.lng ?? ''));
  const hasGeo = Number.isFinite(lat) && Number.isFinite(lng);

  const now = new Date();
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0)).toISOString();
  const dayEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 23, 59, 59)).toISOString();

  // Activities owned by OR assigned to the rep, not completed, with a due date.
  let aq = supabaseAdmin.from('crm_activities')
    .select('id, type, subject, status, due_at, priority, lead_id, deal_id')
    .eq('org_id', org)
    .is('completed_at', null)
    .not('due_at', 'is', null)
    .or(`owner_id.eq.${rep},assigned_to.eq.${rep}`)
    .order('due_at', { ascending: true })
    .limit(150);
  if (scope.id) aq = aq.eq('client_id', scope.id);
  const { data: actRows } = await aq;
  const acts = (actRows ?? []) as Array<{ due_at: string }>;
  const activitiesToday = acts.filter((a) => a.due_at >= dayStart && a.due_at <= dayEnd);
  const overdue = acts.filter((a) => a.due_at < dayStart);
  const upcoming = acts.filter((a) => a.due_at > dayEnd).slice(0, 20);

  // Open leads owned by the rep — geo-sorted when we have the device location.
  let lq = supabaseAdmin.from('crm_leads')
    .select('id, title, status, city, latitude, longitude, created_at')
    .eq('org_id', org)
    .eq('owner_id', rep)
    .not('status', 'in', '(won,lost,converted,disqualified,unqualified)')
    .limit(300);
  if (scope.id) lq = lq.eq('client_id', scope.id);
  const { data: leadRows } = await lq;
  let leads = (leadRows ?? []) as Array<any>;
  if (hasGeo) {
    leads = leads
      .map((l) => ({
        ...l,
        distance_km: (l.latitude != null && l.longitude != null)
          ? Math.round(haversineKm(lat, lng, Number(l.latitude), Number(l.longitude)) * 10) / 10
          : null,
      }))
      .sort((a, b) => (a.distance_km ?? 1e9) - (b.distance_km ?? 1e9));
  } else {
    leads = leads.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  }

  res.json({
    success: true,
    data: {
      date: dayStart.slice(0, 10),
      counts: { today: activitiesToday.length, overdue: overdue.length, upcoming: upcoming.length, open_leads: leads.length },
      activities_today: activitiesToday,
      overdue,
      upcoming,
      leads: leads.slice(0, 20),
    },
  });
}));

// People Directory — per-client address book (dealers / influencers /
// referrers) that sits alongside contacts. Strict client scope so Tata
// Tiscon's roster never leaks into Kinematic and vice-versa. RBAC gate:
// only roles with `crm_settings` can manage entries (CRM Admin /
// Business Head / Distributor GM), matching the user's request that
// CRM Admin and above own this surface.
const peopleDir = express.Router();
peopleDir.get('/', wrap(async (req, res) => {
  // People Directory is a per-tenant roster (engineers, dealers,
  // architects, etc.) — the whole point of the screen is "see every
  // person we have on file". Crud.clientScopedList caps page size at
  // 200, which clipped Tata-Tiscon-style rosters that already have
  // 800+ entries. Issue the query directly so the cap doesn't apply;
  // the table is small (single client, no joins) so an un-paged read
  // is fine.
  const scope = clientScope(req);
  let q = supabaseAdmin.from('people_directory').select('*')
    .eq('org_id', orgId(req)).is('deleted_at', null);
  if (scope.id) q = q.eq('client_id', scope.id);
  // Forward the same filters the existing crud helper honoured
  // (?type=, ?city=) so the list view's chip filters keep narrowing
  // server-side rather than pulling everything and filtering on the
  // client.
  if (typeof req.query.type === 'string' && req.query.type) q = q.eq('type', req.query.type);
  if (typeof req.query.city === 'string' && req.query.city) q = q.eq('city', req.query.city);
  if (typeof req.query.q === 'string' && req.query.q.trim()) {
    const s = sanitisePostgrestSearch(req.query.q.trim());
    if (s) {
      const orExpr = ['first_name', 'last_name', 'mobile', 'email', 'code']
        .map((c) => `${c}.ilike.%${s}%`).join(',');
      q = q.or(orExpr);
    }
  }
  q = q.order('created_at', { ascending: false });
  const { data, error } = await q;
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  res.json({ success: true, data: data ?? [], total: (data ?? []).length });
}));
// CSV export must be declared BEFORE peopleDir.get('/:id', …) — Express
// matches in registration order, so /export was being captured as the
// generic :id handler and the dashboard's Export button returned the
// row whose id literally equalled "export" (i.e. nothing). Same client
// + soft-delete scope as the list endpoint, with the dashboard's
// optional ?type=… / ?city=… filter forwarded through.
peopleDir.get('/export', wrap(async (req, res) => {
  const scope = clientScope(req);
  const rows = await crud.clientScopedList('people_directory', orgId(req), scope.id, req.query, {
    defaultSort: { column: 'created_at', ascending: false },
    searchColumns: ['first_name', 'last_name', 'mobile', 'email', 'type', 'city', 'code'],
    strictClient: true,
  }) as Array<Record<string, unknown>>;
  const esc = (v: unknown): string => {
    if (v == null) return '';
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  // The user-facing "id" header is the tenant-supplied `code` column.
  // System UUIDs stay internal — reps work in their own ID space and
  // bulk-import dedups on this column.
  const header = ['id', 'first_name', 'last_name', 'mobile', 'email', 'type', 'city', 'address', 'created_at'];
  const colFor = (k: string) => (k === 'id' ? 'code' : k);
  const body = rows.map((r) => header.map((k) => esc(r[colFor(k)])).join(',')).join('\n');
  const csv = `${header.join(',')}\n${body}\n`;
  const filename = `people-directory-${new Date().toISOString().slice(0, 10)}.csv`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(csv);
}));
peopleDir.get('/:id', wrap(async (req, res) =>
  res.json(await crud.get('people_directory', orgId(req), req.params.id, true, clientScope(req).id))));
peopleDir.post('/', wrap(async (req, res) => {
  const parsed = parse(v.peopleDirectorySchema, req.body);
  const cid = clientId(req);
  if (!cid) throw new AppError(400, 'A client must be selected to add to the People Directory', 'CLIENT_REQUIRED');
  const payload: Record<string, unknown> = { ...parsed, client_id: cid };
  res.status(201).json(await crud.create('people_directory', orgId(req), payload, userId(req)));
}));
peopleDir.patch('/:id', wrap(async (req, res) =>
  res.json(await crud.update('people_directory', orgId(req), req.params.id, parse(v.peopleDirectoryBase.partial(), req.body), userId(req), clientScope(req).id))));
peopleDir.delete('/:id', wrap(async (req, res) => {
  await crud.softDelete('people_directory', orgId(req), req.params.id, clientScope(req).id);
  res.status(204).end();
}));

// Bulk-import endpoint. Takes mapped rows from the dashboard mapping UI
// and writes them with simple mobile/email-based dedup. `on_duplicate`
// switches between skip (default) and update — both modes report counts
// back so the FE can show "added X, updated Y, skipped Z".
peopleDir.post('/bulk-import', wrap(async (req, res) => {
  const body = parse(v.peopleDirectoryBulkImportSchema, req.body);
  const cid = clientId(req);
  if (!cid) throw new AppError(400, 'A client must be selected to import People Directory rows', 'CLIENT_REQUIRED');
  const org_id = orgId(req);
  const uid = userId(req) ?? null;

  // Normalise every row once; drop rows with no identifying field.
  type PdRow = {
    first_name: string | null; last_name: string | null; mobile: string | null;
    email: string | null; address: string | null; type: string | null;
    city: string | null; code: string | null;
  };
  const norm: PdRow[] = [];
  let skipped = 0;
  for (const row of body.rows) {
    const r: PdRow = {
      first_name: row.first_name?.trim() || null,
      last_name:  row.last_name?.trim()  || null,
      mobile:     row.mobile?.trim()     || null,
      email:      row.email?.trim()      || null,
      address:    row.address?.trim()    || null,
      // CSV `id` column lands here as `code` server-side — see the
      // dashboard's import mapper.
      type:       row.type?.trim()       || null,
      city:       row.city?.trim()       || null,
      code:       row.code?.trim()       || null,
    };
    if (!r.first_name && !r.last_name && !r.mobile && !r.email) { skipped++; continue; }
    norm.push(r);
  }

  // Dedup SET-BASED rather than the old row-by-row 3-SELECTs-then-write loop.
  // That loop issued ~4 round-trips per row, so a large import outran the
  // gateway timeout — surfacing in the browser as a generic "Load failed",
  // and on retry producing duplicate rows (the next request's per-row probe
  // ran before the first request had committed). Here we resolve every key in
  // a bounded number of `.in()` lookups, then do one bulk insert.
  const uniq = (xs: (string | null)[]) =>
    [...new Set(xs.filter((x): x is string => !!x))];
  const codes   = uniq(norm.map((r) => r.code));
  const mobiles = uniq(norm.map((r) => r.mobile));
  const emails  = uniq(norm.map((r) => r.email));

  const byCode   = new Map<string, string>();
  const byMobile = new Map<string, string>();
  const byEmail  = new Map<string, string>();
  const LOOKUP_CHUNK = 200; // guard PostgREST URL length on very large batches
  const lookup = async (col: 'code' | 'mobile' | 'email', vals: string[], into: Map<string, string>) => {
    for (let i = 0; i < vals.length; i += LOOKUP_CHUNK) {
      const slice = vals.slice(i, i + LOOKUP_CHUNK);
      const { data } = await supabaseAdmin.from('people_directory')
        .select(`id, ${col}`)
        .eq('org_id', org_id).eq('client_id', cid).is('deleted_at', null)
        .in(col, slice);
      for (const d of (data ?? []) as Array<Record<string, string>>) {
        const key = d[col];
        if (key && !into.has(key)) into.set(key, d.id);
      }
    }
  };
  if (codes.length)   await lookup('code', codes, byCode);
  if (mobiles.length) await lookup('mobile', mobiles, byMobile);
  if (emails.length)  await lookup('email', emails, byEmail);

  // Partition into inserts vs updates. `seen*` guards against two rows in the
  // SAME batch sharing a key (only the first should insert).
  const seenCode = new Set<string>(), seenMobile = new Set<string>(), seenEmail = new Set<string>();
  const toInsert: Array<Record<string, unknown>> = [];
  const toUpdate: Array<{ id: string; r: PdRow }> = [];
  let added = 0, updated = 0;

  for (const r of norm) {
    const existingId =
      (r.code && byCode.get(r.code)) ||
      (r.mobile && byMobile.get(r.mobile)) ||
      (r.email && byEmail.get(r.email)) || null;

    if (existingId) {
      if (body.on_duplicate === 'update') toUpdate.push({ id: existingId, r });
      else skipped++;
      continue;
    }
    if ((r.code && seenCode.has(r.code)) ||
        (r.mobile && seenMobile.has(r.mobile)) ||
        (r.email && seenEmail.has(r.email))) { skipped++; continue; }
    if (r.code)   seenCode.add(r.code);
    if (r.mobile) seenMobile.add(r.mobile);
    if (r.email)  seenEmail.add(r.email);
    toInsert.push({
      org_id, client_id: cid,
      first_name: r.first_name, last_name: r.last_name, mobile: r.mobile,
      email: r.email, address: r.address, type: r.type, city: r.city, code: r.code,
      created_by: uid,
    });
  }

  if (toInsert.length) {
    const { error } = await supabaseAdmin.from('people_directory').insert(toInsert);
    if (error) throw new AppError(500, `People Directory import failed: ${error.message}`, 'IMPORT_FAILED');
    added = toInsert.length;
  }
  if (toUpdate.length) {
    const now = new Date().toISOString();
    await Promise.all(toUpdate.map(({ id, r }) =>
      supabaseAdmin.from('people_directory').update({
        first_name: r.first_name, last_name: r.last_name, mobile: r.mobile,
        email: r.email, address: r.address, type: r.type, city: r.city, code: r.code,
        updated_at: now, updated_by: uid,
      }).eq('id', id)));
    updated = toUpdate.length;
  }

  res.json({ added, updated, skipped, total: body.rows.length });
}));

router.use('/people-directory', rbac.requireModuleAccess('crm_settings'), peopleDir);

// People Directory Type catalogue — per (org, client) admin-managed list
// of role labels (Dealer / Engineer / Architect + whatever the tenant
// adds). Shares the same RBAC gate as the directory itself so only roles
// with crm_settings can curate it.
const peopleDirTypes = express.Router();
peopleDirTypes.get('/', wrap(async (req, res) => {
  res.json(await crud.clientScopedList(
    'people_directory_types', orgId(req), clientScope(req).id, req.query,
    {
      defaultSort: { column: 'position', ascending: true },
      searchColumns: ['name'],
      strictClient: true,
    },
  ));
}));
peopleDirTypes.post('/', wrap(async (req, res) => {
  const parsed = parse(v.peopleDirectoryTypeSchema, req.body);
  const cid = clientId(req);
  if (!cid) throw new AppError(400, 'A client must be selected to add a People Directory type', 'CLIENT_REQUIRED');
  // Default position = current max + 1 so new entries land at the end of
  // the dropdown rather than at the top.
  const { data: maxRow } = await supabaseAdmin.from('people_directory_types')
    .select('position').eq('org_id', orgId(req)).eq('client_id', cid).is('deleted_at', null)
    .order('position', { ascending: false }).limit(1).maybeSingle();
  const nextPos = ((maxRow?.position as number | undefined) ?? -1) + 1;
  const payload = { ...parsed, client_id: cid, position: parsed.position ?? nextPos };
  res.status(201).json(await crud.create('people_directory_types', orgId(req), payload, userId(req)));
}));
peopleDirTypes.patch('/:id', wrap(async (req, res) =>
  res.json(await crud.update('people_directory_types', orgId(req), req.params.id, parse(v.peopleDirectoryTypeSchema.partial(), req.body), userId(req), clientScope(req).id))));
peopleDirTypes.delete('/:id', wrap(async (req, res) => {
  await crud.softDelete('people_directory_types', orgId(req), req.params.id, clientScope(req).id);
  res.status(204).end();
}));
router.use('/people-directory-types', rbac.requireModuleAccess('crm_settings'), peopleDirTypes);

// Activity-subject catalogue — admin-managed list of activity subject
// presets surfaced as a dropdown on the activity compose screen.
// Meeting is the first option (position 0) so the picker opens to it
// by default. Per (org, client) so each tenant can curate its own list;
// tenant-less seeds are shared across the org.
const activitySubjects = express.Router();
activitySubjects.get('/', wrap(async (req, res) => {
  // Permissive scope here (NULL client_id rows are visible to every
  // tenant) so seed subjects show up before an admin has curated their
  // own. Once they add tenant-specific entries those naturally sort
  // alongside the shared ones via position.
  res.json(await crud.clientScopedList(
    'crm_activity_subjects', orgId(req), clientScope(req).id, req.query,
    { defaultSort: { column: 'position', ascending: true }, searchColumns: ['name'] },
  ));
}));
activitySubjects.post('/', wrap(async (req, res) => {
  const parsed = parse(v.activitySubjectSchema, req.body);
  const cid = clientId(req);
  // Default position = current max + 1 so new entries land at the
  // end of the dropdown, never displacing the Meeting default.
  const { data: maxRow } = await supabaseAdmin.from('crm_activity_subjects')
    .select('position').eq('org_id', orgId(req)).order('position', { ascending: false }).limit(1).maybeSingle();
  const nextPos = ((maxRow?.position as number | undefined) ?? -1) + 1;
  const payload = { ...parsed, client_id: cid ?? null, position: parsed.position ?? nextPos };
  res.status(201).json(await crud.create('crm_activity_subjects', orgId(req), payload, userId(req)));
}));
activitySubjects.patch('/:id', wrap(async (req, res) =>
  res.json(await crud.update('crm_activity_subjects', orgId(req), req.params.id, parse(v.activitySubjectSchema.partial(), req.body), userId(req), clientScope(req).id))));
activitySubjects.delete('/:id', wrap(async (req, res) => {
  await crud.softDelete('crm_activity_subjects', orgId(req), req.params.id, clientScope(req).id);
  res.status(204).end();
}));
// GET is open to every CRM user so the picker shows on the compose
// screen. Mutations: a CRM Admin (crm_settings write) curates the
// catalogue by default, but tenants that carve out a dedicated
// "Activities Admin" role with only `crm_activities` write should
// also be able to manage the subject list. Use the lenient gate so
// either permission grants access.
router.use('/activity-subjects', (req, res, next) => {
  if (req.method === 'GET') return next();
  return rbac.requireAnyModuleAccess(['crm_settings', 'crm_activities'])(req, res, next);
}, activitySubjects);

// Generic lookup search — powers the "linked record" picker for the new
// lookup custom-field type. Takes a target table (allowlisted on the FE
// + here in case the FE forgets), an optional `q` for case-insensitive
// substring search on the display columns, and an optional `filter` query
// param that the lookup field carries (encoded JSON list of conditions
// the admin configured when authoring the lookup field). Returns up to
// 50 rows so the picker dropdown stays responsive.
const LOOKUP_TABLES: Record<string, { search: string[]; display: (r: Record<string, unknown>) => string }> = {
  crm_leads: { search: ['first_name','last_name','email','phone','company'], display: (r) =>
    [r.first_name, r.last_name].filter(Boolean).join(' ').trim() || (r.email as string) || (r.phone as string) || 'Lead' },
  crm_contacts: { search: ['first_name','last_name','email','mobile'], display: (r) =>
    [r.first_name, r.last_name].filter(Boolean).join(' ').trim() || (r.email as string) || (r.mobile as string) || 'Contact' },
  crm_accounts: { search: ['name','domain','industry'], display: (r) => (r.name as string) || 'Account' },
  crm_deals: { search: ['title','name'], display: (r) => (r.title as string) || (r.name as string) || 'Deal' },
  // Display the dealer's mobile inline ("Ravi Kumar · 98765 43210") so
  // the rep can disambiguate two dealers with the same name without
  // tapping in — and so the picker is useful as a lookup directory in
  // its own right. Falls back to email or "Person" when the row has
  // neither name nor mobile.
  people_directory: { search: ['first_name','last_name','mobile','email'], display: (r) => {
    const name = [r.first_name, r.last_name].filter(Boolean).join(' ').trim();
    const mobile = typeof r.mobile === 'string' ? r.mobile : '';
    if (name && mobile) return `${name} · ${mobile}`;
    if (name) return name;
    if (mobile) return mobile;
    return (r.email as string) || 'Person';
  } },
  // Block (taluka) picker. Display is "<Name> · <District>" so a rep
  // never confuses two blocks named the same in different districts.
  // City-gated below the same way people_directory is, so a Dhanbad
  // Champion only sees Dhanbad-district blocks.
  crm_blocks: { search: ['name', 'district'], display: (r) =>
    `${(r.name as string) || 'Block'}${r.district ? ` · ${r.district as string}` : ''}` },
};

// Generic display fallback for tables the admin picks that aren't in
// LOOKUP_TABLES. Tries a sensible set of common label-ish columns; if the
// table has none of them the row shows up with a truncated id. New tables
// added in future migrations work out of the box without code changes.
function genericDisplay(r: Record<string, unknown>): string {
  const name = [r.first_name, r.last_name].filter(Boolean).join(' ').trim();
  if (name) return name;
  for (const k of ['name','title','label','subject','email','mobile','phone','code']) {
    const v = r[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return String(r.id ?? '').slice(0, 8) || 'Record';
}

const CURATED_LOOKUP_TARGETS: ReadonlySet<string> = new Set(Object.keys(LOOKUP_TABLES));

/** Tables list_lookup_tables() offers for this project (cached 5 min). A failed load is not cached and offers nothing. */
async function offeredTables(): Promise<ReadonlySet<string>> {
  try {
    return await offeredLookupTables(currentProjectKey(), async () => {
      const { data, error } = await supabaseAdmin.rpc('list_lookup_tables');
      if (error) throw new Error(error.message);
      return (data ?? []) as Array<{ table_name: string }>;
    });
  } catch {
    return new Set();
  }
}

// ---------- GLOBAL SEARCH -------------------------------------------
// Unified, tenant-scoped omnisearch across the core CRM entities, powering the
// dashboard's ⌘/Ctrl-K command palette. Every entity is queried in parallel
// through the SAME scoping its own list route uses — org + strict-client +
// hierarchy subtree + effective-city gate — so global search can never surface
// a record the caller couldn't already reach on that entity's list page. Only
// modules the tenant is entitled to are searched. Results are ranked by
// relevance (globalSearch.service) and grouped by type. Degrades gracefully:
// one entity's query failing yields an empty group, never a 500 for the whole
// search.
async function searchPeopleDirectory(
  req: Request,
  org: string,
  clientId: string | null,
  q: string,
  cap: number,
): Promise<Record<string, unknown>[]> {
  let query = supabaseAdmin.from('people_directory').select('*').eq('org_id', org).is('deleted_at', null);
  // People Directory is strict-client isolated (matches its list route).
  if (clientId) query = query.eq('client_id', clientId);
  // Per-user city gate: a Dhanbad Champion only searches Dhanbad people.
  const cities = rbac.getEffectiveCityNames((req as AuthRequest).user);
  if (cities !== null) {
    if (cities.length === 0) return [];
    query = query.in('city', cities);
  }
  const s = sanitisePostgrestSearch(q);
  if (s) {
    const cols = ['first_name', 'last_name', 'mobile', 'email', 'type', 'city', 'code'];
    query = query.or(cols.map((c) => `${c}.ilike.%${s}%`).join(','));
  }
  const { data, error } = await query.limit(cap);
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  return (data ?? []) as Record<string, unknown>[];
}

router.get('/search', wrap(async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const org = orgId(req);
  const scope = clientScope(req);
  const me = (req as AuthRequest).user;
  // A 1-char substring search is all noise — require 2+.
  if (q.length < 2) {
    return res.json({ success: true, data: { query: q, groups: [], total: 0 } });
  }
  const PER = 6;
  // Entitlement gate: only search modules this tenant actually has. An empty
  // enabled_modules list is a legacy full-access session, so search everything.
  // (The finer per-user role-permission narrowing is intentionally left to the
  // data-level scoping below — it already bounds which ROWS come back, so at
  // worst an over-permitted section shows zero results, never another
  // tenant's data.)
  const ents = (me?.enabled_modules ?? []) as string[];
  const has = (m: string): boolean => ents.length === 0 || ents.includes(m);

  // Shared hierarchy / city scoping — computed once, mirrors the list routes.
  const effectiveCities = rbac.getEffectiveCityNames(me);
  const hierOn = await hierarchy.useHierarchyRbac(req as AuthRequest);
  const subtreeIds = hierOn ? await hierarchy.subtreeUserIds(req as AuthRequest) : null;
  // Own-scope owner set for deals / contacts / accounts: hierarchy subtree when
  // on, else [self] for a data_scope='own' caller on a non-default project,
  // else null. Keeps search from surfacing records the caller can't see in the
  // list (the same leak fixed for leads).
  const crmOwnerIds = await crmVisibleOwnerIds(req as AuthRequest);
  const selfOwnerId = me?.id ?? null;
  const includeNullCity = ((me?.org_role_data_scope ?? 'all') === 'all') || hierOn;
  // Global search must not surface leads the caller can't see in the list.
  const ownOnly = leadsOwnOnly(req, me);
  const filters: Record<string, unknown> = { q, limit: PER };

  // Guard each entity so one failing query can't 500 the whole search.
  const safe = async <T>(cond: boolean, fn: () => Promise<T[]>): Promise<T[]> => {
    if (!cond) return [];
    try { return await fn(); }
    catch (e) { console.warn(`[crm/search] entity query failed: ${(e as Error).message}`); return []; }
  };

  const [leadRows, dealRows, contactRows, accountRows, activityRows, productRows, peopleRows] = await Promise.all([
    safe(has('crm_leads'), () => leadsSvc.listLeads(org, filters, scope.id, {
      strictClient: scope.strict, effectiveCities, visibleOwnerIds: subtreeIds, selfOwnerId, includeNullCity, ownOnly,
    })),
    safe(has('crm_deals'), () => dealsSvc.listDeals(org, filters, scope.id, {
      strictClient: scope.strict, visibleOwnerIds: crmOwnerIds,
    })),
    safe(has('crm_contacts'), () => crud.clientScopedList('crm_contacts', org, scope.id, filters, {
      searchColumns: ['first_name', 'last_name', 'email', 'phone'], strictClient: scope.strict, visibleOwnerIds: crmOwnerIds,
    })),
    safe(has('crm_accounts'), () => crud.clientScopedList('crm_accounts', org, scope.id, filters, {
      searchColumns: ['name', 'domain', 'industry'], strictClient: scope.strict, visibleOwnerIds: crmOwnerIds,
    })),
    safe(has('crm_activities'), () => crud.clientScopedList('crm_activities', org, scope.id, filters, {
      searchColumns: ['subject', 'body'], strictClient: scope.strict,
      ...(subtreeIds
        ? { visibleOwnerIds: subtreeIds, ownerColumns: ['owner_id', 'assigned_to'] }
        : { userScope: activityVisibilityScope(req) }),
    })),
    // Products are a shared+own catalogue (client_id NULL rows stay visible),
    // matching the /products list route — so strictClient stays false here.
    safe(has('crm_products'), () => crud.clientScopedList('crm_products', org, scope.id, filters, {
      searchColumns: ['name', 'sku', 'description'], strictClient: false,
    })),
    safe(has('crm_settings'), () => searchPeopleDirectory(req, org, scope.id, q, PER)),
  ]);

  // ── Distribution + field-force fan-out ──────────────────────────────
  // These live OUTSIDE the CRM router, so we mirror each entity's own list
  // route exactly (same invariant as the CRM entities: search never shows a
  // record the caller couldn't reach on that entity's page):
  //   • distributors / brands / orders — org-scoped only (their list routes
  //     apply no client filter on reads);
  //   • users — org + client chain + city_manager city restriction;
  //   • stores — org + STRICT client.
  // Gated per-entity through rbac.moduleAccessAllowed (entitlements AND
  // role permissions), matching requireModule on their mounts.
  const sanitized = sanitisePostgrestSearch(q);
  const ffAllowed = (m: string): boolean => rbac.moduleAccessAllowed(me, m, false);
  const ilikeOr = (cols: string[]): string => cols.map((c) => `${c}.ilike.%${sanitized}%`).join(',');
  const [distributorRows, brandRows, orderRows, userRows, storeRows] = await Promise.all([
    safe(!!sanitized && ffAllowed('distribution_distributors'), async () => {
      const { data, error } = await supabaseAdmin.from('distributors').select('*')
        .eq('org_id', org)
        .or(ilikeOr(['name', 'code', 'legal_name', 'contact_name', 'contact_mobile', 'email']))
        .limit(PER);
      if (error) throw new AppError(500, error.message, 'DB_ERROR');
      return (data ?? []) as Record<string, unknown>[];
    }),
    safe(!!sanitized && ffAllowed('distribution_brands'), async () => {
      const { data, error } = await supabaseAdmin.from('brands').select('*')
        .eq('org_id', org)
        .or(ilikeOr(['name', 'code', 'legal_name']))
        .limit(PER);
      if (error) throw new AppError(500, error.message, 'DB_ERROR');
      return (data ?? []) as Record<string, unknown>[];
    }),
    safe(!!sanitized && ffAllowed('distribution_orders'), async () => {
      const { data, error } = await supabaseAdmin.from('orders').select('*')
        .eq('org_id', org)
        .or(ilikeOr(['order_no', 'notes']))
        .order('placed_at', { ascending: false })
        .limit(PER);
      if (error) throw new AppError(500, error.message, 'DB_ERROR');
      return (data ?? []) as Record<string, unknown>[];
    }),
    safe(!!sanitized && ffAllowed('users'), async () => {
      let uq = supabaseAdmin.from('users').select('*')
        .eq('org_id', org).is('deleted_at', null)
        .or(ilikeOr(['name', 'employee_id', 'email', 'mobile']));
      if (scope.id) uq = uq.eq('client_id', scope.id);
      // City managers only see their assigned cities (mirrors GET /users).
      if ((me?.role ?? '') === 'city_manager' && (me?.assigned_cities?.length ?? 0) > 0) {
        uq = uq.in('city', me!.assigned_cities!);
      }
      const { data, error } = await uq.limit(PER);
      if (error) throw new AppError(500, error.message, 'DB_ERROR');
      return (data ?? []) as Record<string, unknown>[];
    }),
    safe(!!sanitized && ffAllowed('stores'), async () => {
      let sq = supabaseAdmin.from('stores').select('*')
        .eq('org_id', org)
        .or(ilikeOr(['name', 'store_code', 'address']));
      if (scope.id) sq = sq.eq('client_id', scope.id); // strict — matches buildCRUD('stores')
      const { data, error } = await sq.limit(PER);
      if (error) throw new AppError(500, error.message, 'DB_ERROR');
      return (data ?? []) as Record<string, unknown>[];
    }),
  ]);

  const groups = globalSearch.orderGroups(
    [
      globalSearch.toGroup('lead', 'Leads', globalSearch.leadItems(leadRows as unknown as Record<string, unknown>[]), q, PER),
      globalSearch.toGroup('deal', 'Deals', globalSearch.dealItems(dealRows as unknown as Record<string, unknown>[]), q, PER),
      globalSearch.toGroup('contact', 'Contacts', globalSearch.contactItems(contactRows as Record<string, unknown>[]), q, PER),
      globalSearch.toGroup('account', 'Accounts', globalSearch.accountItems(accountRows as Record<string, unknown>[]), q, PER),
      globalSearch.toGroup('activity', 'Activities', globalSearch.activityItems(activityRows as Record<string, unknown>[]), q, PER),
      globalSearch.toGroup('product', 'Products', globalSearch.productItems(productRows as Record<string, unknown>[]), q, PER),
      globalSearch.toGroup('person', 'People', globalSearch.personItems(peopleRows as Record<string, unknown>[]), q, PER),
      globalSearch.toGroup('distributor', 'Distributors', globalSearch.distributorItems(distributorRows), q, PER),
      globalSearch.toGroup('brand', 'Brands', globalSearch.brandItems(brandRows), q, PER),
      globalSearch.toGroup('order', 'Orders', globalSearch.orderItems(orderRows), q, PER),
      globalSearch.toGroup('user', 'Team', globalSearch.userItems(userRows), q, PER),
      globalSearch.toGroup('store', 'Stores', globalSearch.storeItems(storeRows), q, PER),
    ],
    ['lead', 'deal', 'contact', 'account', 'activity', 'product', 'person', 'distributor', 'brand', 'order', 'user', 'store'],
  );

  const total = groups.reduce((n, g) => n + g.count, 0);
  res.json({ success: true, data: { query: q, groups, total } });
}));

// Dynamically lists every multi-tenant table (rows that carry an `org_id`)
// so the custom-field Linked Record picker can include tables added in
// future migrations without a code change. Backed by the
// list_lookup_tables() Postgres function so the filter list (drop history
// tables / junctions / settings tables) stays in one place.
router.get('/lookup/targets', wrap(async (_req, res) => {
  const { data, error } = await supabaseAdmin.rpc('list_lookup_tables');
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  const items = (data ?? []) as Array<{ table_name: string; label: string }>;
  res.json({ success: true, data: items.map((r) => ({ value: r.table_name, label: r.label })) });
}));

router.get('/lookup/search', wrap(async (req, res) => {
  const target = String(req.query.target ?? '');
  // Curated metadata wins when present (better display label + search
  // columns), but unknown targets fall back to generic search instead of
  // 400'ing — that's what makes the dropdown extensible to tables we
  // haven't curated yet.
  if (!/^[a-z_][a-z0-9_]*$/.test(target)) {
    throw new AppError(400, `Invalid lookup target: ${target}`, 'BAD_TARGET');
  }
  const meta = LOOKUP_TABLES[target];
  // The service-role client reads whatever table it is told to, so the target must be one the picker legitimately
  // offers (curated, or listed by list_lookup_tables) and never a credential/integration table. Fail closed.
  if (!isLookupTargetAllowed(target, CURATED_LOOKUP_TARGETS, await offeredTables())) {
    throw new AppError(400, `Invalid lookup target: ${target}`, 'BAD_TARGET');
  }
  const display = meta?.display ?? genericDisplay;
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const scope = clientScope(req);
  // Resolve-by-ids mode. When the caller passes `ids=uuid1,uuid2,…`
  // they're hydrating UUIDs they already have (e.g. the lead detail
  // panel turning custom_fields[dealer_id] into "Ravi Kumar"). Skip the
  // per-user city/district gate — those are picker UX, not security:
  // the requester already has the UUID off a row their RBAC let them
  // read. Org + client scope still apply.
  const rawIds = typeof req.query.ids === 'string' ? req.query.ids : '';
  const resolveIds = rawIds
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s));
  let query = supabaseAdmin.from(target).select('*').eq('org_id', orgId(req));
  // Soft-delete column exists on most lookup-eligible tables but not all,
  // so we only enforce it on curated targets where we know it's present.
  if (meta) query = query.is('deleted_at', null);
  // Client scope only applies to tables that carry client_id — same
  // caveat as deleted_at above. Curated targets all do; we skip the
  // filter for uncurated tables to avoid PostgREST 4xx-ing on a missing
  // column.
  if (meta && scope.id) query = query.eq('client_id', scope.id);
  if (resolveIds.length > 0) {
    query = query.in('id', resolveIds);
    const { data, error } = await query.limit(resolveIds.length);
    if (error) throw new AppError(500, error.message, 'DB_ERROR');
    const items = (data ?? []).map((r) => ({ id: r.id as string, label: display(r), raw: stripSensitiveColumns(r) }));
    return res.json({ success: true, data: items });
  }
  // Per-user city gate for the people_directory lookup target.
  // Consumer Champions from Dhanbad should only see Engineers /
  // Architects / Dealers from Dhanbad — not the org-wide roster.
  // Honours the same effective-cities resolution the leads list uses
  // (role's assigned_cities ∩ user's assigned_city_names), so a tier
  // that already lacks a city restriction (admins, super_admins) sees
  // everyone.
  if (target === 'people_directory') {
    const cities = rbac.getEffectiveCityNames((req as AuthRequest).user);
    if (cities !== null && cities.length > 0) {
      query = query.in('city', cities);
    } else if (cities !== null && cities.length === 0) {
      // Defined but empty → the user has no cities; surface nothing
      // rather than the whole roster.
      return res.json({ success: true, data: [] });
    }
  }
  // Same per-user city gate for the block picker. Tata Champions are
  // assigned to a "city" that maps to a district in the block sheet,
  // so a Dhanbad Champion sees only Dhanbad-district blocks. Admins
  // (no city restriction) see every block in the catalogue.
  if (target === 'crm_blocks') {
    const cities = rbac.getEffectiveCityNames((req as AuthRequest).user);
    if (cities !== null && cities.length > 0) {
      query = query.in('district', cities);
    } else if (cities !== null && cities.length === 0) {
      return res.json({ success: true, data: [] });
    }
  }
  if (q && meta) {
    const sanitized = q.replace(/[%,]/g, ' ').slice(0, 80);
    const orExpr = meta.search.map((c) => `${c}.ilike.%${sanitized}%`).join(',');
    query = query.or(orExpr);
  }
  // For uncurated tables, the FE-side filter the admin configured (the
  // `filter` query param applied below) does the actual narrowing.
  // Apply the admin-configured filter, if the picker forwards one. Each
  // clause is ANDed; the FE has already converted the clause list to a
  // shape we can iterate directly. UUIDs are not interpolated — values
  // go through supabase-js's parameterised API.
  const filterRaw = typeof req.query.filter === 'string' ? req.query.filter : '';
  if (filterRaw) {
    try {
      const clauses = JSON.parse(filterRaw) as Array<{ field: string; op: string; value: unknown }>;
      for (const c of Array.isArray(clauses) ? clauses : []) {
        if (typeof c.field !== 'string' || !/^[a-z_][a-z0-9_]*$/i.test(c.field) || isSensitiveColumn(c.field)) continue;
        switch (c.op) {
          case 'eq':       query = query.eq(c.field, c.value as never); break;
          case 'ne':       query = query.neq(c.field, c.value as never); break;
          case 'contains': query = query.ilike(c.field, `%${String(c.value ?? '').replace(/[%]/g,'')}%`); break;
          case 'gte':      query = query.gte(c.field, c.value as never); break;
          case 'lte':      query = query.lte(c.field, c.value as never); break;
        }
      }
    } catch { /* ignore bad filter JSON, fall through to unfiltered */ }
  }
  // Limit: when the rep is searching, cap at 50 (they're narrowing —
  // more is noise). When the picker opens fresh (no query), pull up to
  // 500 so a tenant with a few hundred dealers / engineers in the
  // People Directory sees every row in the dropdown instead of just
  // the first 50 by insertion order.
  const cap = q ? 50 : 500;
  const { data, error } = await query.limit(cap);
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  // Slim down to (id, label) the picker can render directly without
  // every column over the wire.
  const items = (data ?? []).map((r) => ({ id: r.id as string, label: display(r), raw: stripSensitiveColumns(r) }));
  res.json({ success: true, data: items });
}));
// Drag-and-drop reordering. Frontend sends the new (id, position)
// tuples after a drop; we apply them in a single batch within the
// tenant's scope. No-op if any row doesn't belong to the caller's
// org/client — they just stay where they are. Position is just an
// integer; gaps are fine since the renderer sorts by it.
router.post('/custom-fields/reorder', wrap(async (req, res) => {
  const body = parse(v.customFieldReorderSchema, req.body);
  const scope = clientScope(req);
  let updated = 0;
  for (const item of body.items) {
    let q = supabaseAdmin.from('crm_custom_field_defs')
      .update({ position: item.position, updated_at: new Date().toISOString() })
      .eq('org_id', orgId(req))
      .eq('id', item.id);
    if (scope.id) {
      q = scope.strict ? q.eq('client_id', scope.id) : q.or(`client_id.is.null,client_id.eq.${scope.id}`);
    }
    // A failed or out-of-scope update used to be swallowed, so the page showed the new order while nothing was saved.
    const { data, error } = await q.select('id');
    if (error) throw new AppError(500, error.message, 'DB_ERROR');
    updated += (data ?? []).length;
  }
  res.json({ ok: true, count: body.items.length, updated });
}));

// ── KINI AI lead-form builder ───────────────────────────────────────────────
// Two-step admin flow behind CRM Settings → Custom Fields: an admin writes a
// plain-English problem statement, KINI asks clarifying (generic + industry)
// questions, then proposes a comprehensive set of custom fields for the
// entity. The dashboard previews + edits them and creates each via the normal
// /custom-fields path. Gated to the settings surface — same audience as the
// rest of the custom-field admin.
//
// ACCESS: currently limited to the master admin (s@kinematicapp.com) only,
// while the feature is in early rollout — every other admin gets a clean 403.
// Flip `KINI_BUILDER_EMAILS` (or gate on a flag) to widen access later.
const KINI_ENTITIES = new Set(['lead', 'contact', 'account', 'deal', 'activity']);
const KINI_BUILDER_EMAILS = new Set<string>([MASTER_ADMIN_EMAIL]);
function assertKiniBuilderAccess(req: Request) {
  const email = ((req as AuthRequest).user?.email || '').toLowerCase();
  if (!KINI_BUILDER_EMAILS.has(email)) {
    throw new AppError(403, 'The KINI form builder is not enabled for your account.', 'FORBIDDEN');
  }
}

// AI Smart Filters — plain-English → validated lead-list filter params. Returns
// the params (ready for GET /crm/leads) + a human explanation; the FE applies
// them to the existing, fully tenant-scoped leads list. `mine` is resolved to
// the caller's own owner_id here (the FE never needs to know its user id).
router.post('/ai/smart-filter', rbac.requireModuleAccess('crm_leads'), wrap(async (req, res) => {
  const query = String(req.body?.query ?? '').trim();
  if (query.length > 500) throw new AppError(400, 'query is too long (max 500 chars)', 'VALIDATION');
  const result = await smartFilterSvc.interpretSmartFilter(query);
  const params: Record<string, string> = { ...result.params };
  const me = (req as AuthRequest).user;
  if (result.mine && me?.id) params.owner_id = me.id;
  res.json({ success: true, data: { params, explanation: result.explanation } });
}));

// AI self-test — surfaces the EXACT cause of an "AI request failed" without
// server-log access: which credential path is configured, the model ids this
// org's Anthropic key can actually serve (`GET /v1/models`), and the precise
// status / error-type a minimal Messages call returns. Everything is
// secret-free (the key value is never returned; sk- fragments are redacted).
// Admin-gated because it makes a real (tiny) AI call. Optional ?model= to test
// a specific id.
router.get('/ai/diagnose', requireRole('super_admin', 'admin', 'main_admin'), wrap(async (req, res) => {
  const model = req.query.model ? String(req.query.model).slice(0, 80) : undefined;
  const data = await AIService.diagnose(model);
  res.json({ success: true, data });
}));

router.post('/ai/lead-form/questions', rbac.requireModuleAccess('crm_settings'), wrap(async (req, res) => {
  assertKiniBuilderAccess(req);
  const problemStatement = String(req.body?.problem_statement ?? req.body?.problemStatement ?? '').trim();
  const entityType = String(req.body?.entity_type ?? 'lead').trim().toLowerCase();
  if (!problemStatement) throw new AppError(400, 'problem_statement is required', 'VALIDATION');
  if (problemStatement.length > 4000) throw new AppError(400, 'problem_statement is too long (max 4000 chars)', 'VALIDATION');
  if (!KINI_ENTITIES.has(entityType)) throw new AppError(400, 'invalid entity_type', 'VALIDATION');
  const data = await leadFormBuilder.suggestQuestions({ problemStatement, entityType });
  res.json({ success: true, data });
}));

router.post('/ai/lead-form/generate', rbac.requireModuleAccess('crm_settings'), wrap(async (req, res) => {
  assertKiniBuilderAccess(req);
  const problemStatement = String(req.body?.problem_statement ?? req.body?.problemStatement ?? '').trim();
  const entityType = String(req.body?.entity_type ?? 'lead').trim().toLowerCase();
  if (!problemStatement) throw new AppError(400, 'problem_statement is required', 'VALIDATION');
  if (problemStatement.length > 4000) throw new AppError(400, 'problem_statement is too long (max 4000 chars)', 'VALIDATION');
  if (!KINI_ENTITIES.has(entityType)) throw new AppError(400, 'invalid entity_type', 'VALIDATION');
  const answers = Array.isArray(req.body?.answers)
    ? req.body.answers
        .map((a: unknown) => ({
          question: String((a as { question?: unknown })?.question ?? '').trim().slice(0, 300),
          answer: String((a as { answer?: unknown })?.answer ?? '').trim().slice(0, 500),
        }))
        .filter((a: { answer: string }) => a.answer)
        .slice(0, 20)
    : [];

  // Existing keys for this entity+scope so KINI never re-proposes a field
  // that already exists (the DB unique index would reject it anyway).
  const scope = clientScope(req);
  let q = supabaseAdmin.from('crm_custom_field_defs')
    .select('field_key')
    .eq('org_id', orgId(req))
    .eq('entity_type', entityType);
  if (scope.id) q = q.or(`client_id.is.null,client_id.eq.${scope.id}`);
  const { data: existingRows } = await q;
  const existingKeys = (existingRows ?? []).map((r: { field_key: string }) => r.field_key);

  const data = await leadFormBuilder.generateFields({ problemStatement, entityType, answers, existingKeys });
  res.json({ success: true, data });
}));

attach('/email-templates', 'crm_email_templates', v.emailTemplateSchema, { softDelete: false, clientScoped: true });
attach('/product-categories', 'crm_product_categories', v.productCategorySchema, { defaultSort: { column: 'sort_order', ascending: true }, clientScoped: true });

// ---------- Makes & Brands ---------------------------------------------
// A "make" is the manufacturer, a "brand" the product brand sold (a brand is NOT a make). Both are plain lookup
// lists, unique by name per org + client (case-insensitive), soft-deleted, and refuse deletion while products use
// them. Same gating as /products (the CRM module). Needs migration_makes_brands.sql: until it is applied these
// answer 503 NOT_MIGRATED rather than a raw 500.
function taxonomyRouter(kind: makesBrandsSvc.TaxonomyKind): Router {
  const r = express.Router();
  const scopeOf = (req: Request): makesBrandsSvc.Scope => {
    const cs = clientScope(req);
    return { orgId: orgId(req), clientId: cs.id, strict: cs.strict };
  };
  r.get('/', wrap(async (req, res) => res.json(await makesBrandsSvc.listTaxonomy(kind, scopeOf(req), req.query))));
  r.post('/', wrap(async (req, res) => {
    const parsed = parse(v.makeBrandSchema, req.body);
    res.status(201).json(await makesBrandsSvc.createTaxonomy(kind, scopeOf(req), userId(req), parsed));
  }));
  r.patch('/:id', wrap(async (req, res) => {
    const parsed = parse(v.makeBrandSchema.partial(), req.body);
    res.json(await makesBrandsSvc.updateTaxonomy(kind, scopeOf(req), req.params.id, parsed));
  }));
  r.delete('/:id', wrap(async (req, res) => {
    await makesBrandsSvc.deleteTaxonomy(kind, scopeOf(req), req.params.id);
    res.status(204).end();
  }));
  return r;
}
router.use('/makes', taxonomyRouter('make'));
router.use('/brands', taxonomyRouter('brand'));

// ---------- Products: bulk import + make/brand/reference hooks ---------
// Registered BEFORE the generic /products routes below, which keep doing the actual CRUD.
router.post('/products/bulk', wrap(async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (!Array.isArray(body.rows)) throw new AppError(400, 'rows must be an array', 'VALIDATION');
  const flag = (x: unknown): boolean => !(x === false || x === 'false' || x === 0);
  const cs = clientScope(req);
  const data = await productImportSvc.importProducts(
    { orgId: orgId(req), clientId: cs.id, strict: cs.strict, userId: userId(req) },
    { rows: body.rows, create_missing: flag(body.create_missing), update_existing: flag(body.update_existing) },
  );
  res.json({ success: true, data });
}));

// Product JSON (list, detail, and the row a create/patch returns) gains make_name / brand_name. The lookups never
// throw: a database without the columns simply yields nulls.
function stampProductNames(res: Response): void {
  const original = res.json.bind(res);
  res.json = ((body: unknown) => {
    const isList = Array.isArray(body);
    const isRow = !!body && typeof body === 'object' && !isList && 'id' in (body as object) && !('success' in (body as object));
    if (!isList && !isRow) return original(body);
    makesBrandsSvc.stampMakeBrandNames(isList ? (body as Record<string, unknown>[]) : [body as Record<string, unknown>])
      .then((rows) => original(isList ? rows : rows[0]))
      .catch(() => { if (!res.headersSent) original(body); });
    return res;
  }) as typeof res.json;
}

const productHooks = express.Router();
productHooks.get('/', wrap(async (req, res, next) => {
  for (const key of ['make_id', 'brand_id']) {
    const val = req.query[key];
    if (val === undefined || val === '') continue;
    if (typeof val !== 'string' || !UUID_RE.test(val)) throw new AppError(400, `${key} must be a UUID`, 'VALIDATION');
  }
  stampProductNames(res);
  next();
}));
productHooks.get('/:id', (_req, res, next) => { stampProductNames(res); next(); });
productHooks.post('/', wrap(async (req, res, next) => {
  const body = req.body as Record<string, unknown> | undefined;
  if (body && typeof body === 'object') {
    // An unset link is simply absent on create (so a database without the columns still saves the product).
    for (const k of ['make_id', 'brand_id']) if (body[k] === null || body[k] === undefined) delete body[k];
    const cs = clientScope(req);
    await makesBrandsSvc.assertProductLinks({ orgId: orgId(req), clientId: cs.id, strict: cs.strict }, body);
    if (typeof body.sku === 'string' && body.sku.trim()) {
      await makesBrandsSvc.assertReferenceUnique(orgId(req), cs.id, body.sku);
    }
    // The client's OWN product columns (Settings -> Custom Fields, entity "product"): coerce types,
    // canonicalise lookups, stamp formulas and drop hidden keys -- mirrors the lead / contact / deal paths.
    if (body.custom_fields !== undefined) {
      body.custom_fields = await validateAndStampCustomFields(
        orgId(req), cs.id, 'product', body.custom_fields as Record<string, unknown>,
      );
    }
  }
  stampProductNames(res);
  next();
}));
productHooks.patch('/:id', wrap(async (req, res, next) => {
  const body = req.body as Record<string, unknown> | undefined;
  if (body && typeof body === 'object') {
    const cs = clientScope(req);
    await makesBrandsSvc.assertProductLinks({ orgId: orgId(req), clientId: cs.id, strict: cs.strict }, body);
    if (typeof body.sku === 'string' && body.sku.trim()) {
      const owner = await makesBrandsSvc.productClientId(orgId(req), req.params.id);
      // An unknown id is left for the generic route to 404.
      if (owner !== undefined) await makesBrandsSvc.assertReferenceUnique(orgId(req), owner, body.sku, req.params.id);
    }
    if (body.custom_fields !== undefined) {
      body.custom_fields = await validateAndStampCustomFields(
        orgId(req), cs.id, 'product', body.custom_fields as Record<string, unknown>,
      );
    }
  }
  stampProductNames(res);
  next();
}));
router.use('/products', productHooks);

attach('/products', 'crm_products', v.productSchema, { searchColumns: ['name','sku','description'], clientScoped: true });
// A product write that fails only because the make_id / brand_id columns are missing is "not migrated", never a raw 500.
router.use('/products', (err: Error, req: Request, _res: Response, next: NextFunction) => {
  const touches = ['make_id', 'brand_id'].some((k) => (req.body && typeof req.body === 'object' && k in req.body) || k in req.query);
  if (err instanceof AppError && err.code === 'DB_ERROR' && touches && makesBrandsSvc.isMissingSchemaError({ message: err.message })) {
    return next(makesBrandsSvc.notMigrated());
  }
  next(err);
});
attach('/whatsapp-templates', 'crm_whatsapp_templates', v.whatsappTemplateSchema, { softDelete: false, clientScoped: true });
// Files picked via the Google Picker and attached to a lead/contact/deal/account.
// GET supports ?entity_type=lead&entity_id=<uuid> (the generic list helper applies
// both as plain .eq() filters — see crud.service.ts's module docstring on why that
// only works because both columns genuinely exist on this table).
attach('/drive-attachments', 'crm_drive_attachments', v.driveAttachmentSchema, { softDelete: false, clientScoped: false });
router.post('/whatsapp-templates/:id/translate', wrap(async (req, res) => {
  const langs = Array.isArray(req.body?.languages) ? req.body.languages.filter((l: unknown) => typeof l === 'string') : [];
  if (!langs.length) return res.status(400).json({ success: false, error: 'languages array required' });
  const supported = new Set(whatsappTranslate.SUPPORTED_LANGUAGES);
  const invalid = langs.filter((l: string) => !supported.has(l));
  if (invalid.length) return res.status(400).json({ success: false, error: `Unsupported languages: ${invalid.join(', ')}` });
  const translations = await whatsappTranslate.translateTemplate(orgId(req), req.params.id, langs);
  res.json({ translations });
}));
router.get('/whatsapp-templates-supported-languages', wrap(async (_req, res) => {
  res.json({ languages: whatsappTranslate.SUPPORTED_LANGUAGES });
}));

const settings = express.Router();
// crm_settings is now keyed by (org_id, client_id) — one row per client
// in an org, plus an optional org-default row where client_id IS NULL.
// Reads prefer the per-client row and fall back to the org-default so a
// super-admin viewing without a client picker still sees something useful.
async function loadSettingsRow(orgIdValue: string, cid: string | null) {
  if (cid) {
    const own = await supabaseAdmin
      .from('crm_settings').select('*')
      .eq('org_id', orgIdValue).eq('client_id', cid)
      .maybeSingle();
    if (own.data) return own.data;
  }
  const fallback = await supabaseAdmin
    .from('crm_settings').select('*')
    .eq('org_id', orgIdValue).is('client_id', null)
    .maybeSingle();
  return fallback.data ?? null;
}
settings.get('/', wrap(async (req, res) => {
  const cid = clientId(req);
  const row = await loadSettingsRow(orgId(req), cid);
  const base = row ?? { org_id: orgId(req), client_id: cid, config: {}, business_type: 'both' };

  // Per-client overlay for vertical-specific lead-score-boost suggestions.
  // crm_settings is keyed by org and can't distinguish two clients that share
  // an org (e.g. Kinematic vs Tata Tiscon), so the enabled "boost signals"
  // live on clients.settings.score_boost_signals. Resolve them for the scoped
  // client and inject into the returned config — the dashboard reads this to
  // show only the boost items relevant to the current client. Default empty
  // (generic CRM items only) for clients that haven't opted in.
  let scoreBoostSignals: string[] = [];
  if (cid) {
    const { data: client } = await supabaseAdmin.from('clients').select('settings').eq('id', cid).maybeSingle();
    const sig = (client?.settings as Record<string, unknown> | null | undefined)?.score_boost_signals;
    if (Array.isArray(sig)) scoreBoostSignals = sig.map(String);
  }
  const config = { ...((base as { config?: Record<string, unknown> }).config || {}), score_boost_signals: scoreBoostSignals };
  res.json({ ...base, config });
}));
settings.patch('/', wrap(async (req, res) => {
  const body = parse(v.settingsUpdateSchema, req.body);
  const cid = clientId(req);
  // Per-client row: look up by (org_id, client_id). With cid=null we
  // upsert the org-default row. The new UNIQUE(org_id, client_id) NULLS
  // NOT DISTINCT constraint guarantees there's exactly one row per
  // (org, client) so we never collide and never leak across clients.
  let existingQuery = supabaseAdmin.from('crm_settings').select('*').eq('org_id', orgId(req));
  existingQuery = cid ? existingQuery.eq('client_id', cid) : existingQuery.is('client_id', null);
  const { data: existing } = await existingQuery.maybeSingle();
  const mergedConfig = body.config !== undefined
    ? { ...(existing?.config || {}), ...body.config }
    : existing?.config ?? {};
  const update: Record<string, unknown> = {
    org_id: orgId(req),
    client_id: cid,
    config: mergedConfig,
  };
  if (body.business_type !== undefined) update.business_type = body.business_type;
  const { invalidateLeadStatusCache } = await import('../services/crm/leadStatuses');
  if (existing?.id) {
    const { data } = await supabaseAdmin.from('crm_settings').update(update).eq('id', existing.id).select('*').single();
    const { invalidateIcpCache } = await import('../services/crm/ai/leadScoring.service');
    invalidateIcpCache(orgId(req), cid);
    invalidateLeadStatusCache(orgId(req), cid);
    res.json(data);
  } else {
    const { data } = await supabaseAdmin.from('crm_settings').insert(update).select('*').single();
    const { invalidateIcpCache } = await import('../services/crm/ai/leadScoring.service');
    invalidateIcpCache(orgId(req), cid);
    invalidateLeadStatusCache(orgId(req), cid);
    res.json(data);
  }
}));
settings.post('/seed-defaults', wrap(async (req, res) => {
  const { error } = await supabaseAdmin.rpc('crm_seed_defaults', { p_org_id: orgId(req) });
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  res.json({ ok: true });
}));
// GET is open to every CRM user so the lead form on web + mobile can
// fetch the per-tenant `field_overrides` map and hide / relabel
// built-in fields. Without this, non-admin users (Champions, sub_admins
// without crm_settings access) get a 403 on /settings and the form
// renders every field with default labels — exactly the bug reps
// reported. Mutating verbs stay gated to crm_settings so reps still
// can't edit the catalogue.
router.use('/settings', (req, res, next) => {
  if (req.method === 'GET') return next();
  return rbac.requireModuleAccess('crm_settings')(req, res, next);
}, settings);

// ---------- TARGETS (per-FE daily lead targets + Sales / Collection rupee targets) ----------
// Managers/admins set targets (per FE or "same for all"); every CRM user
// can read their own resolved target + today's achievement for the
// dashboard ticker and the lead-add "1/5" badge. Tenant-scoped via the
// X-Client-Id scope, so Tata Tiscon gets its own targets.
//
// Rupee targets (Agrisynx) are opt-in per client via crm_settings.config.targets.types. The admin
// endpoints below take an optional `type` ('sales' | 'collection'; query on GET, body on PUT): without
// it everything is exactly the lead target, with it the same endpoint works on the monthly rupee
// target (and 400 TARGET_TYPE_NOT_ENABLED when the client has not enabled that type).
const targets = express.Router();
const MANAGER_ROLES = ['supervisor', 'city_manager', 'sub_admin', 'admin', 'super_admin', 'main_admin', 'client'] as const;

/** Who is calling, in the shape the expenses access rules (isApprover) understand. */
function targetActor(req: Request): { id: string; org_id: string; role: string | null; client_id: string | null; data_scope: string | null } {
  return crmActor(req);
}
/** `?type=` on a request: undefined when absent (today's behaviour), else the enabled type or a 400. */
const targetTypeOf = (req: Request, raw: unknown) => targetEntriesSvc.resolveTargetType(orgId(req), clientId(req), raw);

// FE-facing: my target + achievement for today. Any authenticated CRM user.
targets.get('/me', wrap(async (req, res) => {
  const user = (req as AuthRequest).user!;
  res.json(await targetsSvc.myTargetToday(orgId(req), user.id, clientId(req)));
}));

// The rupee target types this client has enabled ([] = feature off). Any CRM user.
targets.get('/types', wrap(async (req, res) => {
  res.json({ success: true, data: { types: await targetEntriesSvc.loadTargetTypes(orgId(req), clientId(req)) } });
}));

// My target and running monthly total (IST calendar month) for each enabled rupee type. Any CRM user.
targets.get('/progress', wrap(async (req, res) => {
  res.json({ success: true, data: await targetEntriesSvc.myProgress(targetActor(req)) });
}));

// Entries a rep logs for their own sales / collections — the numbers progress is measured by.
targets.post('/entries', wrap(async (req, res) => {
  // (cast: the repo is not compiled with strictNullChecks, which makes z.infer mark every field optional)
  const body = parse(v.targetEntryCreateSchema, req.body) as targetEntriesSvc.EntryInput;
  res.status(201).json({ success: true, data: await targetEntriesSvc.createEntry(targetActor(req), body) });
}));
// Own entries by default; user_id / all=1 for approvers only (403 otherwise). Empty/disabled -> [].
targets.get('/entries', wrap(async (req, res) => {
  const s = (k: string) => (req.query[k] ? String(req.query[k]) : undefined);
  const q = parse(v.targetEntriesQuerySchema, { kind: s('kind'), from: s('from'), to: s('to'), user_id: s('user_id'), all: s('all') });
  res.json({ success: true, data: await targetEntriesSvc.listEntries(targetActor(req), {
    kind: q.kind, from: q.from, to: q.to, user_id: q.user_id, all: q.all === '1' || q.all === 'true', limit: Number(req.query.limit) || undefined,
  }) });
}));
// Soft delete: the owner within 24 h of logging it, an approver any time.
targets.delete('/entries/:id', wrap(async (req, res) => {
  const id = parse(z.string().uuid(), req.params.id);
  res.json({ success: true, data: await targetEntriesSvc.deleteEntry(targetActor(req), id) });
}));

// Manager-facing: the hierarchy "levels" to set targets against — the org's
// custom roles (org_roles), e.g. Tata's Consumer Champion / Area Sales Officer.
// (The roles are the same for every target type; `type` is only validated.)
targets.get('/levels', requireRole(...MANAGER_ROLES), wrap(async (req, res) => {
  await targetTypeOf(req, req.query.type);
  res.json({ success: true, data: await targetsSvc.listTargetRoles(orgId(req), clientId(req)) });
}));

// Leaderboard analytics — leads per user vs target for the window, plus
// top/lowest/average. ?period=today|week|month (default today). Open to any
// authenticated user: managers see the configured role (or whole force), while
// a non-manager (e.g. a Consumer Champion) is locked to their own role so the
// board only ever lists their peers.
// With ?type=sales|collection it is instead the rupee board for the current IST month
// (rows { user_id, name, role, target, achieved, pct }); ?period is ignored.
targets.get('/leaderboard', wrap(async (req, res) => {
  const u = (req as AuthRequest).user!;
  const viewer = { org_role_id: (u as any).org_role_id ?? null, org_role_data_scope: (u as any).org_role_data_scope ?? null };
  const typed = await targetTypeOf(req, req.query.type);
  if (typed) {
    return res.json({ success: true, data: await targetEntriesSvc.typedLeaderboard(orgId(req), clientId(req), typed.type, viewer) });
  }
  const p = String(req.query.period ?? 'today');
  const period = (['today', 'week', 'month'].includes(p) ? p : 'today') as targetsSvc.LeaderboardPeriod;
  res.json({ success: true, data: await targetsSvc.targetsLeaderboard(orgId(req), clientId(req), period, viewer) });
}));

// Manager-facing: which hierarchy role the leaderboard is scoped to (per client).
// (One setting for every target type; `type` is only validated.)
targets.get('/leaderboard-role', requireRole(...MANAGER_ROLES), wrap(async (req, res) => {
  await targetTypeOf(req, req.query.type);
  res.json({ success: true, data: { role_id: await targetsSvc.getLeaderboardRoleId(orgId(req), clientId(req)) } });
}));
targets.put('/leaderboard-role', requireRole(...MANAGER_ROLES), wrap(async (req, res) => {
  const role_id = (req.body?.role_id ?? null) as string | null;
  res.json({ success: true, data: await targetsSvc.setLeaderboardRoleId(orgId(req), clientId(req), role_id) });
}));

// Manager-facing: one salesperson's SALES target drill-down for an IST month
// (?month=YYYY-MM, default current) — target, achieved, pending, daily + weekly
// progress, the customers contributing this month, and a 6-month target-vs-achieved
// history. Achievement follows the client's configured basis (won deals vs logged
// entries). userId is validated as a UUID before it reaches any query.
targets.get('/salesperson/:userId', requireRole(...MANAGER_ROLES), wrap(async (req, res) => {
  const id = parse(z.string().uuid(), req.params.userId);
  const month = typeof req.query.month === 'string' && req.query.month ? req.query.month : undefined;
  res.json({ success: true, data: await targetEntriesSvc.salespersonTargetDetail(orgId(req), clientId(req), id, month) });
}));

// Manager-facing: list current targets (default + per-FE overrides).
targets.get('/', requireRole(...MANAGER_ROLES), wrap(async (req, res) => {
  const typed = await targetTypeOf(req, req.query.type);
  res.json(await targetsSvc.listTargets(orgId(req), clientId(req), typed?.spec));
}));

// Manager-facing: set a target. Body { target_value, user_id?,
// hierarchy_level_id? } — user_id = per-FE override, hierarchy_level_id =
// per-level (applies to everyone at that tier), all=true = org-wide default.
// Consumer Champions are explicitly blocked even when their system role
// would otherwise pass requireRole — they are view-only on targets.
// With body.type ('sales' | 'collection') it sets the monthly rupee target instead, whose value must be a
// number from 0 to 1,000,000,000 (floored to whole rupees); without it, exactly as before.
targets.put('/', requireRole(...MANAGER_ROLES), wrap(async (req, res) => {
  const me = (req as AuthRequest).user;
  // Block only the FRONTLINE champion from setting targets — a Consumer
  // Champion MANAGER is a manager and may set their team's targets.
  if (isFrontlineChampion(me)) {
    throw new AppError(403, 'Consumer Champions cannot set targets', 'FORBIDDEN');
  }
  const { user_id, org_role_id, hierarchy_level_id, target_value, all, type } = req.body ?? {};
  if (target_value === undefined || target_value === null) throw new AppError(400, 'target_value is required', 'VALIDATION');
  const typed = await targetTypeOf(req, type);
  if (typed) {
    const value = targetEntriesSvc.parseTargetValue(target_value);
    const id = z.string().uuid().nullish();
    const scope = parse(z.object({ user_id: id, org_role_id: id, hierarchy_level_id: id }), { user_id, org_role_id, hierarchy_level_id }) as { user_id?: string | null; org_role_id?: string | null; hierarchy_level_id?: string | null };
    const row = all
      ? await targetsSvc.setAllTargets(orgId(req), clientId(req), value, userId(req), typed.spec)
      : await targetsSvc.setTarget(orgId(req), clientId(req), { ...scope, target_value: value }, userId(req), typed.spec);
    return res.json(row);
  }
  const row = all
    ? await targetsSvc.setAllTargets(orgId(req), clientId(req), Number(target_value), userId(req))
    : await targetsSvc.setTarget(orgId(req), clientId(req), { user_id: user_id ?? null, org_role_id: org_role_id ?? null, hierarchy_level_id: hierarchy_level_id ?? null, target_value: Number(target_value) }, userId(req));
  res.json(row);
}));
// ---------- Telecaller CALLS target (a daily call-count goal) ----------
// A separate metric from the lead/rupee targets: the admin sets "N calls per
// day" (per role / per user / org default) and a telecaller sees today's logged
// calls against it. Reuses the same crm_targets scoping; the roles picker is the
// shared GET /targets/levels (no type needed).

/** A calls target value: a whole number of calls from 0 to the cap. */
function parseCallsValue(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  if (!Number.isFinite(n) || n < 0 || n > targetsSvc.MAX_CALLS_TARGET) {
    throw new AppError(400, `target_value must be a whole number of calls from 0 to ${targetsSvc.MAX_CALLS_TARGET.toLocaleString('en-US')}`, 'VALIDATION');
  }
  return Math.floor(n);
}

// FE-facing: my daily calls target + today's logged-call count. Any CRM user
// (telecallers read their own).
targets.get('/calls/me', wrap(async (req, res) => {
  const user = (req as AuthRequest).user!;
  res.json({ success: true, data: await targetsSvc.myCallsTarget(orgId(req), user.id, clientId(req)) });
}));

// Manager-facing: list current calls targets (default + per-role + per-user).
targets.get('/calls', requireRole(...MANAGER_ROLES), wrap(async (req, res) => {
  res.json({ success: true, data: await targetsSvc.listTargets(orgId(req), clientId(req), targetsSvc.CALLS_SPEC) });
}));

// Manager-facing: set a calls target. Body { target_value, user_id?,
// org_role_id? / hierarchy_level_id?, all? } — same scoping rules as the lead
// target. Consumer Champions are view-only here too.
targets.put('/calls', requireRole(...MANAGER_ROLES), wrap(async (req, res) => {
  if (isFrontlineChampion((req as AuthRequest).user)) {
    throw new AppError(403, 'Consumer Champions cannot set targets', 'FORBIDDEN');
  }
  const { user_id, org_role_id, hierarchy_level_id, target_value, all } = req.body ?? {};
  if (target_value === undefined || target_value === null) throw new AppError(400, 'target_value is required', 'VALIDATION');
  const value = parseCallsValue(target_value);
  const id = z.string().uuid().nullish();
  const scope = parse(z.object({ user_id: id, org_role_id: id, hierarchy_level_id: id }), { user_id, org_role_id, hierarchy_level_id }) as { user_id?: string | null; org_role_id?: string | null; hierarchy_level_id?: string | null };
  const row = all
    ? await targetsSvc.setAllTargets(orgId(req), clientId(req), value, userId(req), targetsSvc.CALLS_SPEC)
    : await targetsSvc.setTarget(orgId(req), clientId(req), { ...scope, target_value: value }, userId(req), targetsSvc.CALLS_SPEC);
  res.json({ success: true, data: row });
}));

router.use('/targets', targets);

// ---------- REPORTS: Engineer Scorecard (connected-B2B / Spark & Ray only) ----------
// Read-only aggregation of each sales engineer's performance over a period:
// attendance, leads, brands worked, quoted value, order value and orders won,
// optionally bucketed by day / week / month. Pure aggregation of existing tables
// (no migration). Gated the same way as the other CRM admin/report surfaces
// (MANAGER_ROLES = supervisor / city_manager / sub_admin / admin / super_admin /
// main_admin / client), and additionally restricted to connected-B2B clients via
// isB2bClient(): a non-B2B tenant gets a 404 NOT_AVAILABLE, matching the other
// Spark-only endpoints. Range defaults to the current IST calendar month.
router.get('/reports/engineer-scorecard', requireRole(...MANAGER_ROLES), wrap(async (req, res) => {
  const s = (k: string) => (req.query[k] != null ? String(req.query[k]) : undefined);
  const data = await engineerScorecard.buildEngineerScorecard({
    orgId: orgId(req),
    clientId: clientId(req),
    from: s('from'),
    to: s('to'),
    granularity: s('granularity'),
  });
  if (!data) {
    return res.status(404).json({
      success: false,
      error: { code: 'NOT_AVAILABLE', message: 'Engineer Scorecard is not available for this workspace.' },
    });
  }
  res.json({ success: true, data });
}));

// ---------- REPORTS: Business Report (connected-B2B / Spark & Ray only) ----------
// A flexible directors' report over deals in a date range, grouped by ONE dimension
// (engineer | industry | brand | product | account) and optionally narrowed by the
// others (engineer_id / industry / brand / product_id / account_id). Pure aggregation
// over existing tables (no migration); the "won"/value/brand/owner definitions are
// identical to the Engineer Scorecard so the two reports reconcile. Gated the same way
// (MANAGER_ROLES + isB2bClient): a non-B2B tenant gets a 404 NOT_AVAILABLE. Range
// defaults to the current IST calendar month. `scope=own|supervised|all` (default all)
// lets a supervisor split their own business from their reports' (users.supervisor_id).
router.get('/reports/business', requireRole(...MANAGER_ROLES), wrap(async (req, res) => {
  const s = (k: string) => (req.query[k] != null ? String(req.query[k]) : undefined);
  const data = await businessReport.buildBusinessReport({
    orgId: orgId(req),
    clientId: clientId(req),
    requesterId: userId(req) ?? null,
    from: s('from'),
    to: s('to'),
    group_by: s('group_by'),
    scope: s('scope'),
    engineer_id: s('engineer_id'),
    industry: s('industry'),
    brand: s('brand'),
    product_id: s('product_id'),
    account_id: s('account_id'),
  });
  if (!data) {
    return res.status(404).json({
      success: false,
      error: { code: 'NOT_AVAILABLE', message: 'Business Report is not available for this workspace.' },
    });
  }
  res.json({ success: true, data });
}));

// Lead-structure report (Spark & Ray): lead counts rolled up by group / company /
// plant / make / product, with optional drill-down filters. Gated to connected-B2B
// clients — any other tenant gets empty breakdowns. Mirrors the chain reporting the
// client signed off on ("how many leads from Tata Steel / how many for MAC").
router.get('/reports/lead-structure', wrap(async (req, res) => {
  const cid = String(clientId(req) ?? '').toLowerCase();
  if (!B2B_LEAD_CLIENT_IDS.has(cid)) {
    return res.json({ total_leads: 0, by_group: [], by_company: [], by_plant: [], by_make: [], by_product: [] });
  }
  const s = (k: string) => (typeof req.query[k] === 'string' && req.query[k] ? String(req.query[k]) : null);
  const report = await leadStructureReport(
    { org_id: orgId(req), client_id: clientId(req) },
    { group_id: s('group_id'), account_id: s('account_id'), site_id: s('site_id'), make_id: s('make_id'), product_id: s('product_id') },
  );
  res.json(report);
}));

// ---------- HIERARCHY (Phase 3 — client-admin org hierarchy) ----------
// Every endpoint here (except /enabled) 404s when the active client
// hasn't opted in to hierarchy RBAC. Tata Tiscon therefore never sees
// this surface — the dashboard hides the menu entry too, but the gate
// is enforced server-side regardless.
const hier = express.Router();
// Cheap probe the dashboard uses to decide whether to render the
// Hierarchy menu entry. Returns { enabled } without throwing, so the
// nav bar render path can stay synchronous.
hier.get('/enabled', wrap(async (req, res) => {
  const enabled = await hierarchy.useHierarchyRbac(req as AuthRequest);
  res.json({ success: true, data: { enabled } });
}));
hier.use(async (req, res, next) => {
  try {
    if (!(await hierarchy.useHierarchyRbac(req as AuthRequest))) {
      return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Hierarchy not enabled for this client' } });
    }
    next();
  } catch (e) { next(e); }
});

// List levels for the active client. Includes org-wide rows
// (client_id IS NULL) so a tenant inherits shared scaffolding when
// they exist. Levels are sorted by level_order ascending (1 = top).
hier.get('/levels', wrap(async (req, res) => {
  const cid = clientId(req);
  let q = supabaseAdmin
    .from('org_hierarchy_levels')
    .select('*')
    .eq('org_id', orgId(req))
    .order('level_order', { ascending: true });
  q = cid ? q.or(`client_id.is.null,client_id.eq.${cid}`) : q.is('client_id', null);
  const { data, error } = await q;
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  res.json({ success: true, data: data ?? [] });
}));

hier.post('/levels', wrap(async (req, res) => {
  const { name, level_order, parent_level_id, capabilities } = req.body ?? {};
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'name is required' } });
  }
  if (level_order === undefined || level_order === null || Number.isNaN(Number(level_order))) {
    return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'level_order is required' } });
  }
  const { data, error } = await supabaseAdmin
    .from('org_hierarchy_levels')
    .insert({
      org_id: orgId(req),
      client_id: clientId(req),
      name: name.trim(),
      level_order: Number(level_order),
      parent_level_id: parent_level_id || null,
      capabilities: capabilities ?? {},
    })
    .select('*').single();
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  return res.status(201).json({ success: true, data });
}));

hier.patch('/levels/:id', wrap(async (req, res) => {
  const { name, level_order, parent_level_id, capabilities } = req.body ?? {};
  const updates: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (name !== undefined) updates.name = String(name).trim();
  if (level_order !== undefined) updates.level_order = Number(level_order);
  if (parent_level_id !== undefined) updates.parent_level_id = parent_level_id || null;
  if (capabilities !== undefined) updates.capabilities = capabilities;
  const { data, error } = await supabaseAdmin
    .from('org_hierarchy_levels')
    .update(updates)
    .eq('id', req.params.id)
    .eq('org_id', orgId(req))
    .select('*').single();
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  res.json({ success: true, data });
}));

hier.delete('/levels/:id', wrap(async (req, res) => {
  // Safety: refuse to delete a level that still has users on it. They
  // would silently lose their hierarchy slot and fall back to the
  // role-based path, which we want to be an explicit admin action.
  const { count } = await supabaseAdmin
    .from('users')
    .select('id', { count: 'exact', head: true })
    .eq('hierarchy_level_id', req.params.id);
  if ((count ?? 0) > 0) {
    return res.status(409).json({ success: false, error: { code: 'IN_USE', message: `${count} users are still on this level — reassign them first.` } });
  }
  const { error } = await supabaseAdmin
    .from('org_hierarchy_levels')
    .delete()
    .eq('id', req.params.id)
    .eq('org_id', orgId(req));
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  res.status(204).end();
}));

// Members listing: every user belonging to the active client, joined
// with their hierarchy_level_id + supervisor_id so the page can group
// them by level. The active client filter mirrors clientScopedList:
// when client_id is set we accept rows where users.client_id matches
// OR is null (org-level admins are visible to every client).
hier.get('/members', wrap(async (req, res) => {
  const cid = clientId(req);
  let q = supabaseAdmin
    .from('users')
    .select('id, name, email, role, supervisor_id, hierarchy_level_id, client_id')
    .eq('org_id', orgId(req))
    .order('name', { ascending: true });
  if (cid) q = q.or(`client_id.is.null,client_id.eq.${cid}`);
  const { data, error } = await q;
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  res.json({ success: true, data: data ?? [] });
}));

hier.patch('/members/:id', wrap(async (req, res) => {
  const { hierarchy_level_id, supervisor_id } = req.body ?? {};
  // Guard against accidentally pointing a user at their own subtree
  // (which would create a cycle in the supervisor chain).
  if (supervisor_id && supervisor_id === req.params.id) {
    return res.status(400).json({ success: false, error: { code: 'CYCLE', message: 'A user cannot be their own supervisor.' } });
  }
  if (supervisor_id) {
    const { data: rpc } = await supabaseAdmin.rpc('user_subtree_ids', { p_user_id: req.params.id });
    const subtree = (rpc ?? []).map((r: any) => r.user_id as string);
    if (subtree.includes(supervisor_id)) {
      return res.status(400).json({ success: false, error: { code: 'CYCLE', message: 'New supervisor is already a direct/indirect report — would create a cycle.' } });
    }
  }
  const updates: Record<string, unknown> = {};
  if (hierarchy_level_id !== undefined) updates.hierarchy_level_id = hierarchy_level_id || null;
  if (supervisor_id !== undefined) updates.supervisor_id = supervisor_id || null;
  const { data, error } = await supabaseAdmin
    .from('users')
    .update(updates)
    .eq('id', req.params.id)
    .eq('org_id', orgId(req))
    .select('id, name, email, role, supervisor_id, hierarchy_level_id, client_id').single();
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  res.json({ success: true, data });
}));

router.use('/hierarchy', hier);

const locations = express.Router();
locations.get('/', wrap(async (req, res) => {
  const { state, city, district } = req.query as Record<string, string | undefined>;
  res.json(await locationsSvc.listLocations(orgId(req), clientId(req), { state, city, district }));
}));
locations.get('/options', wrap(async (req, res) => {
  res.json(await locationsSvc.locationOptions(orgId(req), clientId(req)));
}));
locations.post('/', wrap(async (req, res) => {
  const body = req.body as { state?: string; city?: string; district?: string; block?: string };
  if (!body.state || !body.city) return res.status(400).json({ success: false, error: 'state and city are required' });
  const row = await locationsSvc.createLocation(orgId(req), clientId(req), userId(req), {
    state: body.state, city: body.city, district: body.district, block: body.block,
  });
  res.status(201).json(row);
}));
locations.post('/bulk-import', wrap(async (req, res) => {
  const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
  res.json(await locationsSvc.bulkImport(orgId(req), clientId(req), userId(req), rows));
}));
locations.delete('/:id', wrap(async (req, res) => {
  await locationsSvc.deleteLocation(orgId(req), req.params.id);
  res.status(204).end();
}));
router.use('/locations', locations);

// Google Places (New) proxy — address autocomplete for the lead forms on
// mobile (and a server-side option for the dashboard). Keyless requests
// return empty so callers fall back to manual entry.
const places = express.Router();
places.get('/autocomplete', wrap(async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q : '';
  // Optional location bias — the mobile / web clients send the rep's
  // current GPS fix so Google returns nearby outlets first.
  const lat = Number(req.query.lat ?? NaN);
  const lng = Number(req.query.lng ?? NaN);
  const bias = Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : undefined;
  res.json({ success: true, data: await placesSvc.autocomplete(q, bias) });
}));
// "Show more suggestions" — a wider Text Search list (up to 20) for when the
// 5-result autocomplete cap isn't enough. Same shape as /autocomplete.
places.get('/search', wrap(async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q : '';
  const lat = Number(req.query.lat ?? NaN);
  const lng = Number(req.query.lng ?? NaN);
  const bias = Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : undefined;
  res.json({ success: true, data: await placesSvc.textSearch(q, bias) });
}));
places.get('/details', wrap(async (req, res) => {
  const id = typeof req.query.place_id === 'string' ? req.query.place_id : '';
  res.json({ success: true, data: await placesSvc.details(id) });
}));
router.use('/places', places);

const activityTypes = express.Router();
const BUILTIN_TYPES = [
  { slug: 'call',     name: 'Call',     icon: '📞' },
  { slug: 'meeting',  name: 'Meeting',  icon: '📅' },
  { slug: 'task',     name: 'Task',     icon: '✅' },
  { slug: 'note',     name: 'Note',     icon: '📝' },
  { slug: 'email',    name: 'Email',    icon: '✉️' },
  { slug: 'sms',      name: 'SMS',      icon: '💬' },
  // No emoji for WhatsApp — the dashboard renders the official brand
  // SVG via <ActivityTypeIcon>. Any emoji here (a heart, a phone, a
  // speech bubble) gets misread as the WhatsApp logo and we've had
  // multiple complaints. Leave this empty; clients that fall back to
  // the emoji column just see "WhatsApp" with no glyph, which is
  // still less wrong than 💚.
  { slug: 'whatsapp', name: 'WhatsApp', icon: '' },
];
activityTypes.get('/', wrap(async (req, res) => {
  const cid = clientId(req);
  let q = supabaseAdmin.from('crm_activity_types').select('*').eq('org_id', orgId(req)).eq('is_active', true);
  if (cid) q = q.or(`client_id.is.null,client_id.eq.${cid}`);
  const { data, error } = await q.order('position').order('name');
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  const customSlugs = new Set((data ?? []).map(r => r.slug));
  const builtins = BUILTIN_TYPES.filter(b => !customSlugs.has(b.slug)).map(b => ({
    id: `builtin:${b.slug}`, org_id: orgId(req), client_id: null,
    slug: b.slug, name: b.name, icon: b.icon, color: null, position: -1,
    is_active: true, is_system: true,
  }));
  res.json([...builtins, ...(data ?? [])]);
}));
activityTypes.post('/', wrap(async (req, res) => {
  const body = req.body as { slug?: string; name?: string; icon?: string; color?: string; position?: number };
  const slug = (body.slug || '').trim().toLowerCase();
  const name = (body.name || '').trim();
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(slug)) {
    return res.status(400).json({ success: false, error: 'slug: lowercase letters, digits, _, - only' });
  }
  if (!name) return res.status(400).json({ success: false, error: 'name is required' });
  const { data, error } = await supabaseAdmin.from('crm_activity_types').insert({
    org_id: orgId(req), client_id: clientId(req), slug, name,
    icon: body.icon || null, color: body.color || null,
    position: body.position ?? 0, created_by: userId(req),
  }).select('*').single();
  if (error) throw new AppError(error.code === '23505' ? 409 : 500, error.message, 'DB_ERROR');
  res.status(201).json(data);
}));
activityTypes.patch('/:id', wrap(async (req, res) => {
  const body = req.body as { name?: string; icon?: string; color?: string; position?: number; is_active?: boolean };
  const update: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (body.name      !== undefined) update.name      = body.name.trim();
  if (body.icon      !== undefined) update.icon      = body.icon;
  if (body.color     !== undefined) update.color     = body.color;
  if (body.position  !== undefined) update.position  = body.position;
  if (body.is_active !== undefined) update.is_active = body.is_active;
  const { data, error } = await supabaseAdmin.from('crm_activity_types')
    .update(update).eq('org_id', orgId(req)).eq('id', req.params.id).select('*').single();
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  res.json(data);
}));
activityTypes.delete('/:id', wrap(async (req, res) => {
  const { error } = await supabaseAdmin.from('crm_activity_types')
    .delete().eq('org_id', orgId(req)).eq('id', req.params.id);
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  res.status(204).end();
}));
router.use('/activity-types', activityTypes);

const emails = express.Router();
emails.post('/send', wrap(async (req, res) => {
  const body = parse(v.sendEmailSchema, req.body);
  res.status(201).json(await emailsSvc.sendEmail({
    ...body,
    to: body.to!,
    subject: body.subject!,
    body_html: body.body_html!,
    org_id: orgId(req),
    user_id: userId(req),
  }));
}));
emails.get('/', wrap(async (req, res) => res.json(await emailsSvc.listLogs(orgId(req), req.query))));
router.use('/emails', emails);

const whatsapp = express.Router();
whatsapp.post('/send', wrap(async (req, res) => {
  const body = parse(v.sendWhatsappSchema, req.body);
  res.status(201).json(await whatsappSvc.sendWhatsapp({
    ...body,
    to: body.to!,
    org_id: orgId(req),
    user_id: userId(req),
  }));
}));
whatsapp.get('/logs', wrap(async (req, res) => res.json(await whatsappSvc.listLogs(orgId(req), req.query))));

// ── Connection config (admin) — how this tenant connects to WhatsApp ──
const WA_ADMIN_ROLES = new Set(['admin', 'super_admin', 'main_admin', 'master_admin', 'sub_admin', 'client']);
const waAdminOnly = (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const role = String((req as { user?: { role?: string } }).user?.role || '').toLowerCase();
  if (WA_ADMIN_ROLES.has(role)) return next();
  res.status(403).json({ success: false, error: 'Admin access required to configure WhatsApp.' });
};
whatsapp.get('/connection', wrap(async (req, res) => res.json({ success: true, data: await whatsappConn.getConnection(orgId(req)) })));
whatsapp.put('/connection', waAdminOnly, wrap(async (req, res) => {
  const body = parse(v.whatsappConnectionSchema, req.body);
  res.json({ success: true, data: await whatsappConn.upsertConnection(orgId(req), { ...body, connection_type: body.connection_type!, updated_by: userId(req) }) });
}));
whatsapp.post('/connection/test', waAdminOnly, wrap(async (req, res) => res.json({ success: true, data: await whatsappConn.testConnection(orgId(req)) })));
whatsapp.post('/templates/sync', waAdminOnly, wrap(async (req, res) => res.json({ success: true, data: await whatsappConn.syncTemplates(orgId(req)) })));

// ── WhatsApp Embedded Signup — connect via Meta's own hosted UI instead of
// hand-typing Phone Number ID / WABA ID / access token. The config endpoint
// is read-only (any authenticated user with WhatsApp module access, not
// just admins) so the Settings page can show/hide the "Connect WhatsApp"
// button; completing a signup still requires waAdminOnly, same as the
// manual connection form.
whatsapp.get('/embedded-signup/config', wrap(async (req, res) => {
  res.json({ success: true, data: metaWhatsappEmbeddedSignup.publicConfig() });
}));
whatsapp.post('/embedded-signup', waAdminOnly, wrap(async (req, res) => {
  const { code, phone_number_id, waba_id } = req.body as { code?: string; phone_number_id?: string; waba_id?: string };
  if (!code) return res.status(400).json({ success: false, error: 'Missing code from the signup flow' });
  const result = await metaWhatsappEmbeddedSignup.completeEmbeddedSignup(
    orgId(req), userId(req), code, String(phone_number_id || ''), String(waba_id || ''),
  );
  res.json({ success: true, data: result });
}));

router.use('/whatsapp', rbac.requireModuleAccess('crm_whatsapp'), whatsapp);

// ── WhatsApp Broadcasts (campaigns) — Phase 1 ──
// Segment leads → template → consent-gated paced send → per-recipient tracking.
// Reads are open to any crm_whatsapp user; mutations (create/launch/pause/…) are
// admin-gated like the connection config.
const broadcasts = express.Router();
const bcastScope = (req: express.Request) => ({ orgId: orgId(req), clientId: clientId(req), userId: userId(req) });
// Paid add-on gate — blocks the mutating routes (create/launch/…); reads stay
// open so a non-entitled admin can see the feature and be upsold.
const broadcastEntitled = wrap(async (req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (await isBroadcastEnabled(orgId(req))) return next();
  res.status(403).json({ success: false, error: BROADCAST_DISABLED_MESSAGE, code: 'BROADCAST_NOT_ENABLED' });
});
broadcasts.get('/', wrap(async (req, res) => res.json({ success: true, data: await broadcastSvc.listBroadcasts(bcastScope(req), req.query) })));
// Whether campaigns are enabled for this org (dashboard nav/page gate) + usage.
broadcasts.get('/entitlement', wrap(async (req, res) => res.json({ success: true, data: { enabled: await isBroadcastEnabled(orgId(req)) } })));
broadcasts.get('/usage', wrap(async (req, res) => res.json({ success: true, data: await broadcastSvc.getUsage(bcastScope(req)) })));
// Compliance / cost settings (static path — must precede '/:id').
broadcasts.get('/settings', wrap(async (req, res) => res.json({ success: true, data: await broadcastSvc.getBroadcastSettings(bcastScope(req)) })));
broadcasts.put('/settings', waAdminOnly, broadcastEntitled, wrap(async (req, res) => {
  const body = parse(v.broadcastSettingsSchema, req.body);
  res.json({ success: true, data: await broadcastSvc.upsertBroadcastSettings(bcastScope(req), body as Partial<broadcastSvc.BroadcastSettings>) });
}));
// Saved segments (reusable audiences) — static paths, before '/:id'.
broadcasts.get('/segments', wrap(async (req, res) => res.json({ success: true, data: await broadcastSvc.listSegments(bcastScope(req)) })));
broadcasts.post('/segments', waAdminOnly, broadcastEntitled, wrap(async (req, res) => {
  const body = parse(v.broadcastSegmentSchema, req.body);
  res.status(201).json({ success: true, data: await broadcastSvc.createSegment(bcastScope(req), { name: body.name!, audience: body.audience as broadcastSvc.AudienceFilter }) });
}));
broadcasts.delete('/segments/:sid', waAdminOnly, broadcastEntitled, wrap(async (req, res) => res.json({ success: true, data: await broadcastSvc.deleteSegment(bcastScope(req), req.params.sid) })));
// Suppression list.
broadcasts.get('/suppressions', wrap(async (req, res) => res.json({ success: true, data: await broadcastSvc.listSuppressions(bcastScope(req), req.query) })));
broadcasts.post('/suppressions', waAdminOnly, broadcastEntitled, wrap(async (req, res) => {
  const body = parse(v.broadcastSuppressionSchema, req.body);
  res.status(201).json({ success: true, data: await broadcastSvc.addSuppressions(bcastScope(req), body.phones ?? [], body.reason) });
}));
broadcasts.delete('/suppressions/:sid', waAdminOnly, broadcastEntitled, wrap(async (req, res) => res.json({ success: true, data: await broadcastSvc.removeSuppression(bcastScope(req), req.params.sid) })));
broadcasts.get('/:id', wrap(async (req, res) => res.json({ success: true, data: await broadcastSvc.getBroadcast(bcastScope(req), req.params.id) })));
broadcasts.get('/:id/recipients', wrap(async (req, res) => res.json({ success: true, data: await broadcastSvc.listRecipients(bcastScope(req), req.params.id, req.query) })));
broadcasts.get('/:id/analytics', wrap(async (req, res) => res.json({ success: true, data: await broadcastSvc.getAnalytics(bcastScope(req), req.params.id) })));
broadcasts.get('/:id/recipients.csv', wrap(async (req, res) => {
  const csv = await broadcastSvc.recipientsCsv(bcastScope(req), req.params.id);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="campaign-${req.params.id}.csv"`);
  res.send(csv);
}));
broadcasts.post('/preview', waAdminOnly, broadcastEntitled, wrap(async (req, res) => {
  const body = parse(v.broadcastPreviewSchema, req.body);
  res.json({ success: true, data: await broadcastSvc.previewBroadcast(
    bcastScope(req), body.audience as broadcastSvc.AudienceFilter, body.variable_map as broadcastSvc.VariableMap | undefined, body.template_id) });
}));
broadcasts.post('/', waAdminOnly, broadcastEntitled, wrap(async (req, res) => {
  const body = parse(v.broadcastCreateSchema, req.body);
  res.status(201).json({ success: true, data: await broadcastSvc.createBroadcast(bcastScope(req), {
    ...body,
    name: body.name!,
    template_id: body.template_id!,
    audience: body.audience as broadcastSvc.AudienceFilter,
    variable_map: body.variable_map as broadcastSvc.VariableMap | undefined,
  }) });
}));
broadcasts.post('/:id/launch', waAdminOnly, broadcastEntitled, wrap(async (req, res) => res.json({ success: true, data: await broadcastSvc.launchBroadcast(bcastScope(req), req.params.id) })));
broadcasts.post('/:id/pause', waAdminOnly, broadcastEntitled, wrap(async (req, res) => res.json({ success: true, data: await broadcastSvc.pauseBroadcast(bcastScope(req), req.params.id) })));
broadcasts.post('/:id/resume', waAdminOnly, broadcastEntitled, wrap(async (req, res) => res.json({ success: true, data: await broadcastSvc.resumeBroadcast(bcastScope(req), req.params.id) })));
broadcasts.post('/:id/cancel', waAdminOnly, broadcastEntitled, wrap(async (req, res) => res.json({ success: true, data: await broadcastSvc.cancelBroadcast(bcastScope(req), req.params.id) })));
// Drive one paced batch — polled by the campaign detail page while it's open;
// the in-process scheduler is the backstop when no one is watching.
broadcasts.post('/:id/process', waAdminOnly, broadcastEntitled, wrap(async (req, res) => res.json({ success: true, data: await broadcastSvc.processBroadcast(bcastScope(req), req.params.id) })));
// Test send — deliver the template to a few numbers without creating recipients.
broadcasts.post('/:id/test', waAdminOnly, broadcastEntitled, wrap(async (req, res) => {
  const body = parse(v.broadcastTestSchema, req.body);
  res.json({ success: true, data: await broadcastSvc.testSend(bcastScope(req), req.params.id, body.phones ?? []) });
}));
router.use('/broadcasts', rbac.requireModuleAccess('crm_whatsapp'), broadcasts);

// ── Email Campaigns (bulk email) ──
// Segment leads → snapshot a saved email template → paced, tracked bulk send.
// Reuses the shared sendEmail() (suppression + open/click tracking + one-click
// unsubscribe). Reads open to any CRM user; mutations admin- + entitlement-gated
// like WhatsApp broadcasts.
const emailCampaigns = express.Router();
const ecScope = (req: express.Request) => ({ orgId: orgId(req), clientId: clientId(req), userId: userId(req) });
const emailCampaignEntitled = wrap(async (req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (await isEmailCampaignEnabled(orgId(req))) return next();
  res.status(403).json({ success: false, error: EMAIL_CAMPAIGN_DISABLED_MESSAGE, code: 'EMAIL_CAMPAIGN_NOT_ENABLED' });
});
emailCampaigns.get('/', wrap(async (req, res) => res.json({ success: true, data: await emailCampaignSvc.listCampaigns(ecScope(req), req.query) })));
emailCampaigns.get('/entitlement', wrap(async (req, res) => res.json({ success: true, data: { enabled: await isEmailCampaignEnabled(orgId(req)) } })));
emailCampaigns.get('/usage', wrap(async (req, res) => res.json({ success: true, data: await emailCampaignSvc.getUsage(ecScope(req)) })));
// Connect Google → import the rep's Google contacts as leads (the directory the
// audience picks from). Status is open; the sync is admin- + entitlement-gated.
emailCampaigns.get('/google/status', wrap(async (req, res) => res.json({ success: true, data: await googleContactsSvc.getConnectionStatus(userId(req)) })));
// Google Contacts → leads auto-sync is REMOVED. It pulled in every
// auto-collected "other contact" (everyone the user had ever emailed) as a
// lead, flooding the CRM with junk. The endpoint is kept as an inert no-op so
// any stale client gets a graceful response instead of an error — it never
// creates leads. `/google/status` stays (it only reports the OAuth connection,
// which Calendar also uses).
emailCampaigns.post('/google/sync', waAdminOnly, emailCampaignEntitled, wrap(async (_req, res) => res.json({
  success: true,
  data: { imported: 0, merged: 0, skipped: 0, total: 0, partial: false, disabled: true },
})));
emailCampaigns.post('/preview', waAdminOnly, emailCampaignEntitled, wrap(async (req, res) => {
  const body = parse(v.emailCampaignPreviewSchema, req.body);
  res.json({ success: true, data: await emailCampaignSvc.previewCampaign(ecScope(req), {
    template_id: body.template_id, subject: body.subject, body_html: body.body_html,
    audience: body.audience as emailCampaignSvc.AudienceFilter,
  }) });
}));
emailCampaigns.post('/', waAdminOnly, emailCampaignEntitled, wrap(async (req, res) => {
  const body = parse(v.emailCampaignCreateSchema, req.body);
  res.status(201).json({ success: true, data: await emailCampaignSvc.createCampaign(ecScope(req), {
    name: body.name!,
    template_id: body.template_id,
    subject: body.subject,
    body_html: body.body_html,
    body_text: body.body_text,
    from_email: body.from_email,
    audience: body.audience as emailCampaignSvc.AudienceFilter,
    throttle_per_min: body.throttle_per_min,
  }) });
}));
// Dedicated recipient list — upload a CSV/XLSX of recipients for a campaign.
// These become recipient rows with lead_id = null and are NEVER written to
// crm_leads. `parse-recipients` is a stateless preview (count + sample);
// `from-csv` creates the draft campaign and inserts the recipients.
emailCampaigns.post('/parse-recipients', waAdminOnly, emailCampaignEntitled, upload.single('file'), wrap(async (req, res) => {
  if (!req.file) throw new AppError(400, 'No file uploaded', 'NO_FILE');
  const out = await emailCampaignSvc.parseRecipientsFile(req.file.originalname, req.file.buffer);
  res.json({ success: true, data: {
    count: out.recipients.length,
    skipped: out.skipped,
    total_candidates: out.total_candidates,
    sample: out.recipients.slice(0, 5).map((r) => ({ email: r.email, first_name: r.first_name })),
  } });
}));
emailCampaigns.post('/from-csv', waAdminOnly, emailCampaignEntitled, upload.single('file'), wrap(async (req, res) => {
  if (!req.file) throw new AppError(400, 'No file uploaded', 'NO_FILE');
  const b = (req.body || {}) as Record<string, string>;
  if (!b.name || !b.name.trim()) throw new AppError(400, 'A campaign name is required', 'BAD_REQUEST');
  // multer drops withProject's AsyncLocalStorage context (see /import/upload),
  // so re-enter the request's project for the recipient DB writes.
  const projectKey = (req as AuthRequest & { projectKey?: string }).projectKey || currentProjectKey();
  const campaign = await runWithProject(projectKey, async () => {
    const parsed = await emailCampaignSvc.parseRecipientsFile(req.file!.originalname, req.file!.buffer);
    return emailCampaignSvc.createCampaignFromRecipients(ecScope(req), {
      name: b.name.trim(),
      template_id: b.template_id || null,
      from_email: b.from_email || undefined,
      throttle_per_min: b.throttle_per_min ? Number(b.throttle_per_min) : undefined,
    }, parsed.recipients);
  });
  res.status(201).json({ success: true, data: campaign });
}));
emailCampaigns.get('/:id', wrap(async (req, res) => res.json({ success: true, data: await emailCampaignSvc.getCampaign(ecScope(req), req.params.id) })));
emailCampaigns.get('/:id/recipients', wrap(async (req, res) => res.json({ success: true, data: await emailCampaignSvc.listRecipients(ecScope(req), req.params.id, req.query) })));
emailCampaigns.get('/:id/analytics', wrap(async (req, res) => res.json({ success: true, data: await emailCampaignSvc.getAnalytics(ecScope(req), req.params.id) })));
emailCampaigns.get('/:id/recipients.csv', wrap(async (req, res) => {
  const csv = await emailCampaignSvc.recipientsCsv(ecScope(req), req.params.id, req.query);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="email-campaign-${req.params.id}.csv"`);
  res.send(csv);
}));
emailCampaigns.post('/:id/launch', waAdminOnly, emailCampaignEntitled, wrap(async (req, res) => res.json({ success: true, data: await emailCampaignSvc.launchCampaign(ecScope(req), req.params.id) })));
emailCampaigns.post('/:id/pause', waAdminOnly, emailCampaignEntitled, wrap(async (req, res) => res.json({ success: true, data: await emailCampaignSvc.pauseCampaign(ecScope(req), req.params.id) })));
emailCampaigns.post('/:id/resume', waAdminOnly, emailCampaignEntitled, wrap(async (req, res) => res.json({ success: true, data: await emailCampaignSvc.resumeCampaign(ecScope(req), req.params.id) })));
emailCampaigns.post('/:id/cancel', waAdminOnly, emailCampaignEntitled, wrap(async (req, res) => res.json({ success: true, data: await emailCampaignSvc.cancelCampaign(ecScope(req), req.params.id) })));
// Re-send ONLY the recipients whose send failed (completed campaigns). Bounced/unsubscribed/sent ones are untouched.
emailCampaigns.post('/:id/resend-failed', waAdminOnly, emailCampaignEntitled, wrap(async (req, res) => res.json({ success: true, data: await emailCampaignSvc.resendFailedRecipients(ecScope(req), req.params.id) })));
emailCampaigns.post('/:id/process', waAdminOnly, emailCampaignEntitled, wrap(async (req, res) => res.json({ success: true, data: await emailCampaignSvc.processCampaignBatch(orgId(req), req.params.id) })));
router.use('/email-campaigns', emailCampaigns);

const imp = express.Router();
imp.post('/upload', upload.single('file'), wrap(async (req, res) => {
  if (!req.file) throw new AppError(400, 'No file uploaded', 'NO_FILE');
  // multer consumes the request stream OUTSIDE withProject's AsyncLocalStorage
  // context (it's a per-route middleware; the stream was created before the ALS
  // run), so by the time this handler runs currentProjectKey() has reverted to
  // the default project — the crm_import_jobs row would be written to the WRONG
  // project, and the JSON preview/commit calls (which keep the context) then
  // 404 "Import job not found". Re-enter the request's project (stashed on
  // req.projectKey by withProject) for the DB write.
  const projectKey = (req as AuthRequest & { projectKey?: string }).projectKey || currentProjectKey();
  const out = await runWithProject(projectKey, () =>
    importSvc.uploadFile(orgId(req), userId(req), req.file!.originalname, req.file!.buffer));
  // FE reads `r.data.id` from this response to seed the import job
  // state; without an `id` field the Map → Preview flow silently
  // no-ops (Preview's `if (!job) return` exits without a toast).
  res.status(201).json({
    success: true,
    data: {
      id: out.job_id,
      job_id: out.job_id,
      headers: out.headers,
      sample: out.sample,
      sample_rows: out.sample,
      suggested_mapping: out.suggested_mapping,
      total_rows: out.sample.length,
      status: 'mapping',
    },
  });
}));
imp.post('/preview', wrap(async (req, res) => {
  const body = parse(v.importPreviewSchema, req.body);
  const result = await importSvc.previewJob(orgId(req), body.job_id, body.mapping);
  // FE reads r.data.sample + r.data.job — wrap so the response shape
  // matches every other crud endpoint instead of returning the bare
  // {mapped_sample, warnings} which would TypeError on the client.
  res.json({ success: true, data: result });
}));
imp.post('/commit', wrap(async (req, res) => {
  const body = parse(v.importCommitSchema, req.body);
  // Pass the importing user's client scope through so every imported lead
  // inherits the right client_id. Without this, a super-admin importing
  // while the dashboard's client picker points at a tenant would dump
  // leads as client_id=null and the tenant view wouldn't show them.
  // owner_assignment = 'admin_only': a non-admin's owner / owner_email column is ignored (leads get the default owner).
  const mayChooseOwner = await ownerAssign.mayChooseOwner(crmActor(req));
  const ignoreOwnerColumns = !mayChooseOwner;
  // "Assign all imported leads to <team member>": an admin-only override that
  // sends the whole file to one user. Dropped for a caller who may not choose
  // owners, so it can never escalate a non-admin's reach; the service 400s if
  // the id is not a user in this org.
  const defaultOwnerId = mayChooseOwner ? (body.default_owner_id ?? null) : null;
  const result = await importSvc.commitJob(orgId(req), body.job_id, userId(req), clientId(req), ignoreOwnerColumns, defaultOwnerId);
  res.json({ success: true, data: result });
}));
imp.get('/jobs/:id', wrap(async (req, res) => {
  const job = await importSvc.getJob(orgId(req), req.params.id);
  res.json({ success: true, data: job });
}));
imp.get('/jobs', wrap(async (req, res) => res.json(await importSvc.listJobs(orgId(req)))));

// Activity bulk import — parallel three-stage flow to leads import
// above. Shares the crm_import_jobs table; rows are tagged with
// kind='activities' so the two never bleed into each other.
imp.post('/activities/upload', upload.single('file'), wrap(async (req, res) => {
  if (!req.file) throw new AppError(400, 'No file uploaded', 'NO_FILE');
  // See /upload above: re-enter the request's project (multer drops the ALS
  // context) so the job is created in the right project, not the default.
  const projectKey = (req as AuthRequest & { projectKey?: string }).projectKey || currentProjectKey();
  res.status(201).json(await runWithProject(projectKey, () =>
    activityImportSvc.uploadFile(orgId(req), userId(req), req.file!.originalname, req.file!.buffer)));
}));
imp.post('/activities/preview', wrap(async (req, res) => {
  const body = parse(v.importPreviewSchema, req.body);
  res.json(await activityImportSvc.previewJob(orgId(req), body.job_id, body.mapping));
}));
imp.post('/activities/commit', wrap(async (req, res) => {
  const body = parse(v.importCommitSchema, req.body);
  res.json(await activityImportSvc.commitJob(orgId(req), body.job_id, userId(req) ?? null));
}));
imp.get('/activities/jobs/:id', wrap(async (req, res) => res.json(await activityImportSvc.getJob(orgId(req), req.params.id))));
imp.get('/activities/jobs', wrap(async (req, res) => res.json(await activityImportSvc.listJobs(orgId(req)))));
router.use('/import', rbac.requireModuleAccess('crm_leads'), imp);

// ---------- ANALYTICS ------------------------------------------------
const analytics = express.Router();
const unitFromReq = (req: Request): 'inr' | 'weight' => req.query.unit === 'weight' ? 'weight' : 'inr';
const ANALYTICS_TTL = 60;
const cacheKey = (req: Request, name: string) => {
  const r = dateRange(req);
  // The per-user scope signature is part of the key so a scoped result is
  // never served to a different user from cache.
  const sig = analyticsSvc.analyticsScopeSig((req as AuthRequest).analyticsScope);
  return `crm:an:${name}:${orgId(req)}:${clientId(req) ?? 'org'}:${unitFromReq(req)}:${r.from ?? ''}:${r.to ?? ''}:${req.query.pipeline_id ?? ''}:${req.query.by ?? ''}:${req.query.period ?? ''}:${req.query.days ?? ''}:${sig}`;
};
const { cached: cachedAnalytics } = require('../utils/analyticsCache') as typeof import('../utils/analyticsCache');

// Per-user analytics scope — identical to the leads/deals list endpoints so
// the dashboard shows each user only their slice (assigned city + role
// hierarchy). null fields = no extra restriction (admins see everything).
//
// The global city picker (`?city=Mumbai`, auto-appended by the dashboard's
// api.ts) narrows `effectiveCities` to the intersection with the picked
// city. Without this, the reports would silently ignore the picker — the
// user would pick Mumbai and the dashboard would still aggregate every
// city they're assigned to. Picks outside the user's assigned set
// collapse to an empty list (the route then returns zero rows, which
// matches what the leads list does for a foreign city).
async function analyticsScope(req: Request): Promise<analyticsSvc.AnalyticsScope> {
  const me = (req as AuthRequest).user;
  const selfOwnerId = me?.id ?? null;
  const pickedCity = typeof req.query.city === 'string' ? req.query.city.trim() : '';
  const narrowToPick = (cities: string[] | null): string[] | null => {
    if (!pickedCity) return cities;
    // null = admin (no city restriction) — pick lands as the only city.
    if (cities === null) return [pickedCity];
    // Picks outside the assigned set must NOT widen the scope — drop to
    // an empty list so the analytics call returns nothing instead of
    // leaking another region's numbers.
    return cities.includes(pickedCity) ? [pickedCity] : [];
  };
  // Own-scope callers see only their own data — no city broadening and no
  // hierarchy expansion — so analytics totals match the leads list exactly.
  // Covers a frontline Consumer Champion (all tenants) and, on non-default
  // projects, every data_scope='own' designation. A team/all-scope manager is
  // NOT own-only: they fall through to the team-scope branch below (subtree),
  // which is what makes Team Performance / Lead Tracker / Team Daily populate
  // for a manager instead of rendering blank.
  const ownScoped = leadsOwnOnly(req, me);
  if (ownScoped) {
    return {
      effectiveCities: pickedCity ? [pickedCity] : null,
      visibleOwnerIds: selfOwnerId ? [selfOwnerId] : [],
      selfOwnerId,
      includeNullCity: false,
      ownOnly: true,
    };
  }
  // Visibility is the intersection of: (a) the hierarchy subtree the caller
  // can see and (b) the geography (assigned_cities) they're tied to. A
  // manager with assigned cities still only sees their team's work within
  // their geography — managing someone doesn't extend their geographic remit.
  const baseCities = rbac.getEffectiveCityNames(me);
  const effectiveCities = narrowToPick(baseCities);
  let visibleOwnerIds: string[] | null = null;
  const hierOn = await hierarchy.useHierarchyRbac(req as AuthRequest);
  if (hierOn) {
    visibleOwnerIds = await hierarchy.subtreeUserIds(req as AuthRequest);
  }
  // City-less leads (most of the book) are scoped by owner/hierarchy, not
  // geo — include them for tenant-wide admins and whenever hierarchy RBAC
  // bounds exposure, so dashboard counts match the leads list. But once a
  // specific city is picked, exclude null-city leads — otherwise a Mumbai
  // pick would still surface every imported / null-city lead and look
  // identical to "All cities".
  const includeNullCity = !pickedCity
    && ((me?.org_role_data_scope ?? 'all') === 'all' || hierOn);
  return { effectiveCities, visibleOwnerIds, selfOwnerId, includeNullCity };
}
// The scope signature MUST be part of the cache key, otherwise one user's
// scoped dashboard would be served to another from the cache.
// Compute the caller's analytics scope once per request and stash it on req
// so cacheKey + every handler below share it without re-querying.
analytics.use((req, _res, next) => {
  analyticsScope(req).then((sc) => { (req as AuthRequest).analyticsScope = sc; next(); }).catch(next);
});
analytics.get('/dashboard-summary', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'dashboard-summary'), ANALYTICS_TTL,
    () => analyticsSvc.dashboardSummary(orgId(req), dateRange(req), clientId(req), unitFromReq(req), (req as AuthRequest).analyticsScope)))));
analytics.get('/dashboard-complete', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'dashboard-complete'), ANALYTICS_TTL,
    () => analyticsSvc.dashboardComplete(orgId(req), dateRange(req), clientId(req), unitFromReq(req), (req as AuthRequest).analyticsScope)))));
analytics.get('/pipeline-value', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'pipeline-value'), ANALYTICS_TTL,
    () => analyticsSvc.pipelineValue(orgId(req), req.query.pipeline_id as string | undefined, clientId(req), unitFromReq(req), (req as AuthRequest).analyticsScope)))));
analytics.get('/funnel', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'funnel'), ANALYTICS_TTL,
    () => analyticsSvc.funnel(orgId(req), Number(req.query.days ?? 30), dateRange(req), clientId(req), (req as AuthRequest).analyticsScope)))));
analytics.get('/win-rate', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'win-rate'), ANALYTICS_TTL,
    () => analyticsSvc.winRate(orgId(req), (req.query.by as 'rep'|'source'|'stage') ?? 'rep', dateRange(req), clientId(req), (req as AuthRequest).analyticsScope)))));
// Team Performance — per-rep KPI roll-up across the caller's hierarchy
// subtree. Surfaces won volume, conversion rate, lead ageing, and new
// leads this period as one consolidated report for managers.
analytics.get('/team-performance', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'team-performance'), ANALYTICS_TTL,
    () => analyticsSvc.teamPerformance(orgId(req), dateRange(req), clientId(req), (req as AuthRequest).analyticsScope)))));
// Telecaller Performance — phase-1 "Call Tracker" roll-up: per telecaller,
// calls made / connected / interested / follow-ups + scheme ₹, with a daily
// series. Owner-scoped to each telecaller; the caller's analytics subtree
// bounds which telecallers appear (admin → whole client).
analytics.get('/telecaller-performance', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'telecaller-performance'), ANALYTICS_TTL,
    () => analyticsSvc.telecallerPerformance(orgId(req), dateRange(req), clientId(req), (req as AuthRequest).analyticsScope)))));
// Campaign Insights — per-campaign (General / App & DigiGold / After-Sales)
// roll-up of the telecaller's leads + logged calls (DigiGold enrolment, app
// ratings, after-sales satisfaction, complaints, referral/next-purchase).
analytics.get('/campaign-insights', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'campaign-insights'), ANALYTICS_TTL,
    () => analyticsSvc.campaignInsights(orgId(req), dateRange(req), clientId(req), (req as AuthRequest).analyticsScope)))));
// Lead Tracker — monthly new-lead counts (default 6 months) + today /
// week / month summary roll-ups for the caller's subtree. Drives the
// bar-chart report and the period cards underneath it.
analytics.get('/lead-tracker', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'lead-tracker'), ANALYTICS_TTL,
    () => analyticsSvc.leadTracker(orgId(req), Number(req.query.months ?? 6), clientId(req), (req as AuthRequest).analyticsScope)))));
// Widget Summary — small payload for iOS/Android home-screen widgets.
// Total leads, total conversions, conversion rate, 7-day trend.
analytics.get('/widget-summary', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'widget-summary'), ANALYTICS_TTL,
    () => analyticsSvc.widgetSummary(orgId(req), clientId(req), (req as AuthRequest).analyticsScope)))));
// Team Daily Activity — one card per rep in the subtree for a given
// calendar day. Attendance check-in (time + location), today's visits
// achieved vs scheduled, and leads added.
analytics.get('/team-daily', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'team-daily'), ANALYTICS_TTL,
    () => analyticsSvc.teamDaily(orgId(req), String(req.query.date ?? ''), clientId(req), (req as AuthRequest).analyticsScope)))));
analytics.get('/sales-cycle', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'sales-cycle'), ANALYTICS_TTL,
    () => analyticsSvc.salesCycle(orgId(req), dateRange(req), clientId(req), (req as AuthRequest).analyticsScope)))));
analytics.get('/forecast', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'forecast'), ANALYTICS_TTL,
    () => analyticsSvc.forecast(orgId(req), (req.query.period as 'month'|'quarter') ?? 'quarter', dateRange(req), clientId(req), unitFromReq(req), (req as AuthRequest).analyticsScope)))));
analytics.get('/activity-heatmap', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'activity-heatmap'), ANALYTICS_TTL,
    () => analyticsSvc.activityHeatmap(orgId(req), clientId(req), (req as AuthRequest).analyticsScope)))));
analytics.get('/lead-source-roi', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'lead-source-roi'), ANALYTICS_TTL,
    () => analyticsSvc.leadSourceRoi(orgId(req), clientId(req), (req as AuthRequest).analyticsScope)))));
analytics.get('/lead-score-distribution', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'lead-score-distribution'), ANALYTICS_TTL,
    () => analyticsSvc.leadScoreDistribution(orgId(req), dateRange(req), clientId(req), (req as AuthRequest).analyticsScope)))));
analytics.get('/by-state', wrap(async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('crm_contacts')
    .select('state')
    .eq('org_id', orgId(req))
    .is('deleted_at', null)
    .not('state', 'is', null);
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
  const counts: Record<string, number> = {};
  for (const r of data ?? []) {
    const s = (r as { state: string | null }).state;
    if (s) counts[s] = (counts[s] || 0) + 1;
  }
  res.json(Object.entries(counts).map(([state, count]) => ({ state, count })).sort((a, b) => b.count - a.count));
}));

// ── Extended analytics (15 widgets for the customisable Lead Analytics page) ──
analytics.get('/lead-velocity', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'lead-velocity'), ANALYTICS_TTL,
    () => analyticsExt.leadVelocity(orgId(req), clientId(req), Number(req.query.months ?? 6), (req as AuthRequest).analyticsScope)))));
analytics.get('/time-to-first-touch', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'time-to-first-touch'), ANALYTICS_TTL,
    () => analyticsExt.timeToFirstTouch(orgId(req), clientId(req), dateRange(req), Number(req.query.sla_minutes ?? 60), (req as AuthRequest).analyticsScope)))));
analytics.get('/stuck-leads', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'stuck-leads'), ANALYTICS_TTL,
    () => analyticsExt.stuckLeads(orgId(req), clientId(req), (req as AuthRequest).analyticsScope)))));
analytics.get('/lost-reasons', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'lost-reasons'), ANALYTICS_TTL,
    () => analyticsExt.lostReasons(orgId(req), clientId(req), dateRange(req), (req as AuthRequest).analyticsScope)))));
analytics.get('/won-reasons', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'won-reasons'), ANALYTICS_TTL,
    () => analyticsExt.wonReasons(orgId(req), clientId(req), dateRange(req), (req as AuthRequest).analyticsScope)))));
analytics.get('/disqualification-reasons', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'disqualification-reasons'), ANALYTICS_TTL,
    () => analyticsExt.disqualificationReasons(orgId(req), clientId(req), dateRange(req), (req as AuthRequest).analyticsScope)))));
analytics.get('/stage-conversion', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'stage-conversion'), ANALYTICS_TTL,
    () => analyticsExt.stageConversion(orgId(req), req.query.pipeline_id as string | undefined, clientId(req), (req as AuthRequest).analyticsScope)))));
analytics.get('/lead-aging', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'lead-aging'), ANALYTICS_TTL,
    () => analyticsExt.leadAging(orgId(req), clientId(req), (req as AuthRequest).analyticsScope)))));
analytics.get('/cohort-conversion', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'cohort-conversion'), ANALYTICS_TTL,
    () => analyticsExt.cohortConversion(orgId(req), clientId(req), Number(req.query.months ?? 6), (req as AuthRequest).analyticsScope)))));
analytics.get('/engagement-comparison', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'engagement-comparison'), ANALYTICS_TTL,
    () => analyticsExt.engagementComparison(orgId(req), clientId(req), dateRange(req), (req as AuthRequest).analyticsScope)))));
analytics.get('/days-since-touch', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'days-since-touch'), ANALYTICS_TTL,
    () => analyticsExt.daysSinceTouch(orgId(req), clientId(req), (req as AuthRequest).analyticsScope)))));
analytics.get('/score-band-conversion', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'score-band-conversion'), ANALYTICS_TTL,
    () => analyticsExt.scoreBandConversion(orgId(req), clientId(req), dateRange(req), (req as AuthRequest).analyticsScope)))));
analytics.get('/territory-conversion', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'territory-conversion'), ANALYTICS_TTL,
    () => analyticsExt.territoryConversion(orgId(req), clientId(req), dateRange(req), (req as AuthRequest).analyticsScope)))));
// Hot / Warm / Cold lead temperature (by AI score grade) with conversion.
analytics.get('/lead-temperature', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'lead-temperature'), ANALYTICS_TTL,
    () => analyticsExt.leadTemperature(orgId(req), clientId(req), dateRange(req), (req as AuthRequest).analyticsScope)))));
// Customer-wise field-visit history (marketing visits grouped by customer).
analytics.get('/customer-visits', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'customer-visits'), ANALYTICS_TTL,
    () => analyticsExt.customerVisits(orgId(req), clientId(req), dateRange(req), (req as AuthRequest).analyticsScope)))));
analytics.get('/touchpoints-to-response', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'touchpoints-to-response'), ANALYTICS_TTL,
    () => analyticsExt.touchpointsToResponse(orgId(req), clientId(req), dateRange(req), (req as AuthRequest).analyticsScope)))));
analytics.get('/leads-at-risk', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, 'leads-at-risk'), ANALYTICS_TTL,
    () => analyticsExt.leadsAtRisk(orgId(req), clientId(req), Number(req.query.score ?? 60), Number(req.query.idle_days ?? 14), (req as AuthRequest).analyticsScope)))));

// ── Market Intelligence — competitor/market signals mined from rep lead
// updates (crm_competitor_signals). City is folded into the cache-key name
// because the shared cacheKey() doesn't include it. Team-wide rollups, so no
// per-rep analyticsScope is applied. Gated by crm_lead_analytics like the rest.
analytics.get('/intel/competitor-share', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, `intel-competitor-share:${req.query.city ?? ''}`), ANALYTICS_TTL,
    () => analyticsExt.intelCompetitorShare(orgId(req), clientId(req), dateRange(req), (req.query.city as string) || null)))));
analytics.get('/intel/competitor-price', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, `intel-competitor-price:${req.query.city ?? ''}`), ANALYTICS_TTL,
    () => analyticsExt.intelCompetitorPrice(orgId(req), clientId(req), dateRange(req), (req.query.city as string) || null)))));
analytics.get('/intel/signal-breakdown', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, `intel-signal-breakdown:${req.query.city ?? ''}`), ANALYTICS_TTL,
    () => analyticsExt.intelSignalBreakdown(orgId(req), clientId(req), dateRange(req), (req.query.city as string) || null)))));
analytics.get('/intel/by-city', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, `intel-by-city:${req.query.city ?? ''}`), ANALYTICS_TTL,
    () => analyticsExt.intelByCity(orgId(req), clientId(req), dateRange(req), (req.query.city as string) || null)))));
analytics.get('/intel/trend', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, `intel-trend:${req.query.city ?? ''}`), ANALYTICS_TTL,
    () => analyticsExt.intelTrend(orgId(req), clientId(req), dateRange(req), (req.query.city as string) || null)))));
analytics.get('/intel/feed', wrap(async (req, res) => res.json(
  await cachedAnalytics(cacheKey(req, `intel-feed:${req.query.city ?? ''}:${req.query.limit ?? ''}`), ANALYTICS_TTL,
    () => analyticsExt.intelFeed(orgId(req), clientId(req), dateRange(req), (req.query.city as string) || null, Number(req.query.limit ?? 50))))));

// ── Lead Management "plus" analytics — extra Lead Analytics widgets + report pages ──
// Same pattern as the handlers above: the per-user analyticsScope computed once
// per request, org + client scoping, and a 60 s cache whose key carries the
// scope signature plus every query parameter the handler reads (the shared
// cacheKey() already covers from / to / pipeline_id; `extra` adds the rest).
const plusKey = (req: Request, name: string, extra: Array<string | number | undefined> = []) =>
  cacheKey(req, `plus:${name}${extra.length ? ':' + extra.map((x) => x ?? '').join(':') : ''}`);
const plusScope = (req: Request) => (req as AuthRequest).analyticsScope;
analytics.get('/source-performance', wrap(async (req, res) => res.json(
  await cachedAnalytics(plusKey(req, 'source-performance'), ANALYTICS_TTL,
    () => analyticsPlus.sourcePerformance(orgId(req), clientId(req), dateRange(req), plusScope(req))))));
analytics.get('/followup-compliance', wrap(async (req, res) => res.json(
  await cachedAnalytics(plusKey(req, 'followup-compliance'), ANALYTICS_TTL,
    () => analyticsPlus.followupCompliance(orgId(req), clientId(req), dateRange(req), plusScope(req))))));
analytics.get('/owner-workload', wrap(async (req, res) => res.json(
  await cachedAnalytics(plusKey(req, 'owner-workload', [String(req.query.sla_minutes ?? '')]), ANALYTICS_TTL,
    () => analyticsPlus.ownerWorkload(orgId(req), clientId(req), dateRange(req), req.query.sla_minutes, plusScope(req))))));
analytics.get('/stage-velocity', wrap(async (req, res) => res.json(
  await cachedAnalytics(plusKey(req, 'stage-velocity'), ANALYTICS_TTL,
    () => analyticsPlus.stageVelocity(orgId(req), clientId(req), req.query.pipeline_id, plusScope(req))))));
analytics.get('/activity-mix', wrap(async (req, res) => res.json(
  await cachedAnalytics(plusKey(req, 'activity-mix'), ANALYTICS_TTL,
    () => analyticsPlus.activityMix(orgId(req), clientId(req), dateRange(req), plusScope(req))))));
analytics.get('/conversion-time', wrap(async (req, res) => res.json(
  await cachedAnalytics(plusKey(req, 'conversion-time'), ANALYTICS_TTL,
    () => analyticsPlus.conversionTime(orgId(req), clientId(req), dateRange(req), plusScope(req))))));
analytics.get('/weighted-pipeline', wrap(async (req, res) => res.json(
  await cachedAnalytics(plusKey(req, 'weighted-pipeline'), ANALYTICS_TTL,
    () => analyticsPlus.weightedPipeline(orgId(req), clientId(req), req.query.pipeline_id, plusScope(req))))));
analytics.get('/deal-size-distribution', wrap(async (req, res) => res.json(
  await cachedAnalytics(plusKey(req, 'deal-size-distribution'), ANALYTICS_TTL,
    () => analyticsPlus.dealSizeDistribution(orgId(req), clientId(req), dateRange(req), plusScope(req))))));
analytics.get('/win-rate-trend', wrap(async (req, res) => res.json(
  await cachedAnalytics(plusKey(req, 'win-rate-trend', [String(req.query.months ?? '')]), ANALYTICS_TTL,
    () => analyticsPlus.winRateTrend(orgId(req), clientId(req), req.query.months, plusScope(req))))));
analytics.get('/call-connect-trend', wrap(async (req, res) => res.json(
  await cachedAnalytics(plusKey(req, 'call-connect-trend', [String(req.query.weeks ?? '')]), ANALYTICS_TTL,
    () => analyticsPlus.callConnectTrend(orgId(req), clientId(req), req.query.weeks, plusScope(req))))));
analytics.get('/lead-recycling', wrap(async (req, res) => res.json(
  await cachedAnalytics(plusKey(req, 'lead-recycling', [String(req.query.months ?? '')]), ANALYTICS_TTL,
    () => analyticsPlus.leadRecycling(orgId(req), clientId(req), req.query.months, plusScope(req))))));

router.use('/analytics', rbac.requireModuleAccess('crm_lead_analytics'), analytics);

// ── Home-screen widgets (mobile) ──────────────────────────────────────────
// Small, single-round-trip payloads for the iOS/Android "Leads" home-screen
// widget. Gated on crm_leads read (any rep has it) rather than the heavier
// crm_lead_analytics module, so the widget works for frontline sellers too.
const widgets = express.Router();
widgets.get('/lead-summary', rbac.requireModuleAccess('crm_leads'), wrap(async (req, res) => {
  const scope = await analyticsScope(req as AuthRequest);
  res.json(await analyticsSvc.widgetLeadSummary(orgId(req), clientId(req), scope));
}));
router.use('/widgets', widgets);

// ── DASHBOARD LAYOUTS (per-user widget grid for /crm/analytics + overview + home) ──
const LAYOUT_PAGES = ['analytics', 'overview', 'ffm', 'home'];
const layouts = express.Router();
layouts.get('/:page', wrap(async (req, res) => {
  const page = req.params.page as dashboardLayoutSvc.LayoutPage;
  if (!LAYOUT_PAGES.includes(page)) {
    throw new AppError(400, `page must be one of ${LAYOUT_PAGES.join(', ')}`, 'VALIDATION');
  }
  const uid = userId(req);
  if (!uid) throw new AppError(400, 'No user context on request', 'NO_USER');
  // The field-force page seeds a starter grid for someone who has never saved a layout, so it has to
  // tell "no row yet" from "a saved layout with every widget removed"; both read as `widgets: []`.
  // Only `ffm` carries the flag: the other pages' bodies are also decoded by the mobile apps and stay
  // exactly as they were.
  if (page === 'ffm') {
    res.json(await dashboardLayoutSvc.getLayoutState(uid, orgId(req), page));
    return;
  }
  res.json(await dashboardLayoutSvc.getLayout(uid, orgId(req), page));
}));
layouts.put('/:page', wrap(async (req, res) => {
  const page = req.params.page as dashboardLayoutSvc.LayoutPage;
  if (!LAYOUT_PAGES.includes(page)) {
    throw new AppError(400, `page must be one of ${LAYOUT_PAGES.join(', ')}`, 'VALIDATION');
  }
  const uid = userId(req);
  if (!uid) throw new AppError(400, 'No user context on request', 'NO_USER');
  const config = req.body as dashboardLayoutSvc.DashboardConfig;
  res.json(await dashboardLayoutSvc.saveLayout(uid, orgId(req), clientId(req), page, config));
}));
layouts.post('/:page/pin', wrap(async (req, res) => {
  const page = req.params.page as dashboardLayoutSvc.LayoutPage;
  if (!LAYOUT_PAGES.includes(page)) {
    throw new AppError(400, `page must be one of ${LAYOUT_PAGES.join(', ')}`, 'VALIDATION');
  }
  const uid = userId(req);
  if (!uid) throw new AppError(400, 'No user context on request', 'NO_USER');
  const widget = req.body as dashboardLayoutSvc.WidgetInstance;
  if (!widget?.id || !widget?.widget_type) {
    throw new AppError(400, 'widget.id and widget.widget_type are required', 'VALIDATION');
  }
  res.json(await dashboardLayoutSvc.pinWidget(uid, orgId(req), clientId(req), page, widget));
}));
layouts.delete('/:page/widgets/:widget_id', wrap(async (req, res) => {
  const page = req.params.page as dashboardLayoutSvc.LayoutPage;
  if (!LAYOUT_PAGES.includes(page)) {
    throw new AppError(400, `page must be one of ${LAYOUT_PAGES.join(', ')}`, 'VALIDATION');
  }
  const uid = userId(req);
  if (!uid) throw new AppError(400, 'No user context on request', 'NO_USER');
  res.json(await dashboardLayoutSvc.removeWidget(uid, orgId(req), clientId(req), page, req.params.widget_id));
}));
router.use('/dashboard-layouts', layouts);

// ── LIST VIEW PREFS (per-user column visibility + table/cards/kanban mode) ──
const listViewPrefs = express.Router();
listViewPrefs.get('/:entity', wrap(async (req, res) => {
  const entity = req.params.entity as listViewPrefsSvc.ListViewEntity;
  if (!listViewPrefsSvc.LIST_VIEW_ENTITIES.includes(entity)) {
    throw new AppError(400, `entity must be one of ${listViewPrefsSvc.LIST_VIEW_ENTITIES.join(', ')}`, 'VALIDATION');
  }
  const uid = userId(req);
  if (!uid) throw new AppError(400, 'No user context on request', 'NO_USER');
  res.json(await listViewPrefsSvc.getListViewPrefs(uid, orgId(req), entity));
}));
listViewPrefs.put('/:entity', wrap(async (req, res) => {
  const entity = req.params.entity as listViewPrefsSvc.ListViewEntity;
  if (!listViewPrefsSvc.LIST_VIEW_ENTITIES.includes(entity)) {
    throw new AppError(400, `entity must be one of ${listViewPrefsSvc.LIST_VIEW_ENTITIES.join(', ')}`, 'VALIDATION');
  }
  const uid = userId(req);
  if (!uid) throw new AppError(400, 'No user context on request', 'NO_USER');
  const prefs = req.body as listViewPrefsSvc.ListViewPrefs;
  res.json(await listViewPrefsSvc.saveListViewPrefs(uid, orgId(req), clientId(req), entity, prefs));
}));
router.use('/list-view-prefs', listViewPrefs);

// ── PANEL PREFS (per-user panel order for CRM detail pages) ──
const panelPrefs = express.Router();
panelPrefs.get('/:page', wrap(async (req, res) => {
  const page = req.params.page as panelPrefsSvc.PanelPage;
  if (!panelPrefsSvc.PANEL_PAGES.includes(page)) {
    throw new AppError(400, `page must be one of ${panelPrefsSvc.PANEL_PAGES.join(', ')}`, 'VALIDATION');
  }
  const uid = userId(req);
  if (!uid) throw new AppError(400, 'No user context on request', 'NO_USER');
  res.json(await panelPrefsSvc.getPanelOrder(uid, orgId(req), page));
}));
panelPrefs.put('/:page', wrap(async (req, res) => {
  const page = req.params.page as panelPrefsSvc.PanelPage;
  if (!panelPrefsSvc.PANEL_PAGES.includes(page)) {
    throw new AppError(400, `page must be one of ${panelPrefsSvc.PANEL_PAGES.join(', ')}`, 'VALIDATION');
  }
  const uid = userId(req);
  if (!uid) throw new AppError(400, 'No user context on request', 'NO_USER');
  const prefs = req.body as panelPrefsSvc.PanelPrefs;
  res.json(await panelPrefsSvc.savePanelOrder(uid, orgId(req), clientId(req), page, prefs));
}));
router.use('/panel-prefs', panelPrefs);

router.get('/leaderboard', wrap(async (req, res) => {
  const metric = (req.query.metric === 'revenue' ? 'revenue' : 'count') as leaderboardSvc.LeaderboardMetric;
  const period = ((['mtd', 'qtd', 'ytd', 'custom'] as const).find(p => p === req.query.period) ?? 'mtd') as leaderboardSvc.LeaderboardPeriod;
  const from = req.query.from ? String(req.query.from) : undefined;
  const to = req.query.to ? String(req.query.to) : undefined;
  if (period === 'custom' && (!from || !to)) {
    throw new AppError(400, "period='custom' requires both from and to (YYYY-MM-DD)", 'VALIDATION');
  }
  const scope = clientScope(req);
  const result = await leaderboardSvc.leaderboard(
    orgId(req),
    { metric, period, from, to },
    { client_id: scope.id, strict: scope.strict },
  );
  res.json(result);
}));

const ai = express.Router();

async function gateAi(req: Request, res: Response): Promise<{ proceed: true; actor: { id?: string; org_id?: string; role?: string; client_id?: string | null } } | { proceed: false }> {
  const u = (req as Request & { user?: { id?: string; org_id?: string; role?: string; client_id?: string | null } }).user;
  const scope = clientScope(req);
  const actor = { id: u?.id, org_id: u?.org_id, role: u?.role, client_id: u?.client_id ?? scope.id ?? null };
  const gate = await kiniQuota.checkQuota(actor);
  if (!gate.allowed) {
    const code = gate.reason ?? 'USER_KINI_LIMIT_REACHED';
    const msg = code === 'ORG_KINI_LIMIT_REACHED'
      ? `Your organization has reached its monthly AI limit (${gate.org_cap ?? gate.cap} queries). Resets on the 1st.`
      : `Monthly AI limit reached (${gate.cap} queries). Resets on the 1st.`;
    res.status(429).json({
      success: false,
      error: { code, message: msg },
      data: {
        usage: {
          used: gate.used, cap: gate.cap, remaining: 0,
          month: gate.month, exempt: gate.exempt, limit_reached: true,
          reason: code,
          org_used: gate.org_used, org_cap: gate.org_cap,
        },
      },
    });
    return { proceed: false };
  }
  return { proceed: true, actor };
}

function platformOf(req: Request): 'web' | 'ios' | 'android' {
  const raw = (req.headers['x-kinematic-platform'] as string | undefined ?? '').toLowerCase().trim();
  return (raw === 'ios' || raw === 'android') ? raw : 'web';
}

ai.post('/score-lead/:id', wrap(async (req, res) => {
  const g = await gateAi(req, res); if (!g.proceed) return;
  const out = await leadsSvc.rescoreLead(orgId(req), req.params.id);
  void kiniQuota.recordQuery(g.actor, undefined, platformOf(req));
  res.json(leadsSvc.toLeadScoreResponse(req.params.id, out));
}));
ai.post('/draft-reply', wrap(async (req, res) => {
  const g = await gateAi(req, res); if (!g.proceed) return;
  const body = parse(v.draftReplySchema, req.body);
  const out = await autoRespSvc.draftReply({
    ...body,
    intent: body.intent!,
    tone: body.tone ?? 'friendly',
    org_id: orgId(req),
    client_id: clientId(req),
    user_id: userId(req),
  });
  void kiniQuota.recordQuery(g.actor, undefined, platformOf(req));
  res.json(out);
}));
// Inline lead-update suggestions for the ✨ Suggest button. Deliberately
// does NOT call gateAi / recordQuery — it's a cheap single-shot helper, not
// a chat turn, so it must not burn the user's monthly KINI chat quota. Auth
// is still enforced by the parent /api/v1/crm mount (requireAuth).
ai.post('/suggest-from-update', wrap(async (req, res) => {
  const body = parse(z.object({
    lead_id: z.string().uuid(),
    draft: z.string().min(1).max(4000),
  }), req.body);
  const out = await updateSuggestSvc.suggestFromUpdate(
    orgId(req),
    clientId(req),
    body.lead_id,
    body.draft,
  );
  res.json({ success: true, data: out });
}));
// On-demand morning briefing for the signed-in rep — single-shot helper, does
// NOT consume the KINI chat quota (mirrors suggest-from-update). The apps call
// this to show the briefing on the My Day / home screen; the daily push is
// generated by the scheduler.
ai.get('/daily-briefing', wrap(async (req, res) => {
  const uid = userId(req);
  if (!uid) throw new AppError(400, 'No user context', 'NO_USER');
  const out = await dailyBriefingSvc.generateBriefing(orgId(req), uid, clientId(req));
  res.json({ success: true, data: out });
}));
// Business-card → lead OCR. The apps capture a card photo, downscale it, and
// POST the base64; we return structured contact fields to pre-fill Create Lead.
// Single-shot vision helper (no KINI chat-quota spend).
ai.post('/scan-card', wrap(async (req, res) => {
  const body = parse(z.object({
    image_base64: z.string().min(100),
    media_type: z.enum(['image/jpeg', 'image/png', 'image/webp']).default('image/jpeg'),
  }), req.body);
  const out = await cardScanSvc.scanCard(body.image_base64, body.media_type);
  res.json({ success: true, data: out });
}));
// Voice/text → lead fields. The apps capture a spoken description of a
// prospect, transcribe it on-device, and POST the transcript; we return
// structured lead fields to pre-fill Create Lead. Single-shot Haiku helper
// (no KINI chat-quota spend); custom fields are extracted per the tenant's
// active lead field defs. Auth is enforced by the parent /api/v1/crm mount.
ai.post('/extract-lead', wrap(async (req, res) => {
  const body = parse(z.object({
    transcript: z.string().min(1).max(4000),
    is_b2c: z.boolean().default(true),
  }), req.body);
  const out = await extractLeadSvc.extractLead(body.transcript, body.is_b2c, orgId(req), clientId(req));
  res.json({ success: true, data: out });
}));
// Voice/text → activity fields. The apps capture a spoken (or typed) note right after — or instead
// of — logging a call/meeting/task, transcribe it on-device, and POST the transcript; we return
// structured activity fields to pre-fill the activity composer (type, subject, body, due date,
// status, outcome, priority). Single-shot Haiku helper (no KINI chat-quota spend); degrades to a
// deterministic keyword classifier on any AI failure so the composer is never left blank.
// `now` lets the caller's device clock (not the server's) decide what "tomorrow" means.
ai.post('/extract-activity', wrap(async (req, res) => {
  const body = parse(z.object({
    transcript: z.string().min(1).max(4000),
    now: z.string().datetime().optional(),
  }), req.body);
  const out = await extractActivitySvc.extractActivity(body.transcript, body.now);
  res.json({ success: true, data: out });
}));
ai.post('/draft-email-template', wrap(async (req, res) => {
  const g = await gateAi(req, res); if (!g.proceed) return;
  const body = parse(v.draftEmailTemplateSchema, req.body);
  const out = await autoRespSvc.draftEmailTemplate({
    org_id: orgId(req),
    goal: body.goal!,
    tone: body.tone,
    audience: body.audience,
    language: body.language,
  });
  void kiniQuota.recordQuery(g.actor, undefined, platformOf(req));
  res.json(out);
}));
ai.post('/next-best-action/:dealId', wrap(async (req, res) => {
  const g = await gateAi(req, res); if (!g.proceed) return;
  const out = await nbaSvc.compute(orgId(req), clientId(req), req.params.dealId, true);
  void kiniQuota.recordQuery(g.actor, undefined, platformOf(req));
  res.json(out);
}));
ai.post('/win-probability/:dealId', wrap(async (req, res) => {
  const g = await gateAi(req, res); if (!g.proceed) return;
  const out = await winSvc.compute(orgId(req), clientId(req), req.params.dealId);
  void kiniQuota.recordQuery(g.actor, undefined, platformOf(req));
  res.json(out);
}));
ai.post('/summarize/account/:id', wrap(async (req, res) => {
  const g = await gateAi(req, res); if (!g.proceed) return;
  const text = await summarizeSvc.summarizeAccount(orgId(req), clientId(req), req.params.id);
  void kiniQuota.recordQuery(g.actor, undefined, platformOf(req));
  // The web "Account 360" card (AccountSummaryCard) reads { summary, highlights }
  // off the response data. The CRM router wraps this as { success, data }, so
  // returning { text } left data.summary undefined and the card rendered its
  // empty state even though the summary was generated (and saved to ai_summary).
  // Emit the shape the client expects; keep `text` for any older consumer.
  res.json({ summary: text, highlights: [], text });
}));
ai.post('/summarize/deal/:id', wrap(async (req, res) => {
  const g = await gateAi(req, res); if (!g.proceed) return;
  const text = await summarizeSvc.summarizeDeal(orgId(req), clientId(req), req.params.id);
  void kiniQuota.recordQuery(g.actor, undefined, platformOf(req));
  // Same contract as the account summary: the client reads { summary, highlights }.
  res.json({ summary: text, highlights: [], text });
}));
ai.get('/tools', (_req, res) => res.json(kiniTools.toAnthropicTools()));
ai.post('/tools/execute', wrap(async (req, res) => {
  const body = parse(z.object({ name: z.string(), args: z.record(z.unknown()) }), req.body);
  const result = await kiniTools.executeTool(orgId(req), clientId(req), body.name, body.args, { user_id: userId(req) ?? null });
  if (!result) throw new AppError(404, `Tool ${body.name} not registered`, 'UNKNOWN_TOOL');
  res.json(result);
}));
ai.get('/usage', wrap(async (req, res) => {
  const u = (req as Request & { user?: { id?: string; org_id?: string; role?: string; client_id?: string | null } }).user;
  const scope = clientScope(req);
  res.json(await kiniQuota.getUsage({ id: u?.id, org_id: u?.org_id, role: u?.role, client_id: u?.client_id ?? scope.id ?? null }));
}));

ai.get('/credits', wrap(async (req, res) => {
  res.json(await kiniQuota.getCredits(orgId(req), kiniQuota.currentMonth()));
}));

ai.post('/chat', wrap(async (req, res) => {
 try {
  const body = parse(z.object({
    messages: z.array(z.object({ role: z.enum(['user','assistant']), content: z.string() })).min(1),
    system: z.string().optional(),
    context: z.object({
      module: z.string().optional(),
      route: z.string().optional(),
      entity: z.object({ type: z.string().optional(), id: z.string().optional() }).nullable().optional(),
      org_id: z.string().nullable().optional(),
    }).optional(),
  }), req.body);

  // Tenant gate — block the cross-tenant (org-wide) view for everyone except
  // super_admin. A non-super_admin with no client in scope gets a friendly
  // nudge instead of a model run over every client's data.
  const kscope = kiniClientScope(req);
  if (!kscope.allowed) {
    return res.json({ success: true, data: { text: KINI_PICK_CLIENT_MSG, cards: [], tool_calls: [] } });
  }

  const reqUser = (req as Request & { user?: { id?: string; org_id?: string; role?: string; client_id?: string | null } }).user;
  const scope = clientScope(req);
  const actor = { id: reqUser?.id, org_id: reqUser?.org_id, role: reqUser?.role, client_id: reqUser?.client_id ?? scope.id ?? null };
  const platform = platformOf(req);
  const gate = await kiniQuota.checkQuota(actor);
  if (!gate.allowed) {
    const code = gate.reason ?? 'USER_KINI_LIMIT_REACHED';
    const msg = code === 'ORG_KINI_LIMIT_REACHED'
      ? `Your organization has reached its monthly AI limit (${gate.org_cap ?? gate.cap} queries). Resets on the 1st.`
      : `Monthly AI limit reached (${gate.cap} queries). Resets on the 1st.`;
    return res.status(429).json({
      success: false,
      error: { code, message: msg },
      data: {
        usage: {
          used: gate.used, cap: gate.cap, remaining: 0,
          month: gate.month, exempt: gate.exempt, limit_reached: true,
          reason: code,
          org_used: gate.org_used, org_cap: gate.org_cap,
        },
      },
    });
  }

  const tools = kiniTools.toAnthropicTools();
  const cid = kscope.client_id;
  const multiLangSuffix = `\n\nLanguage policy: Detect the language of the user's most recent message. If it's Hindi (Devanagari), Bengali, Odia, Assamese, or another Indian language, reply in the same language and script. Otherwise reply in English. Keep tool call arguments in English (slugs, IDs, JSON values must stay machine-readable).`;
  const crmSuffix = `\n\nYou are KINI, the Kinematic CRM AI assistant. You help sales reps close deals.
You have CRM tools available. Use them to fetch real data — never invent leads, deals, or numbers.
You are agentic: you can CREATE and UPDATE leads, deals, contacts, accounts, tasks, and activities. When the user asks you to add, create, log, update, or convert something, CALL the matching tool and actually do it — never reply that you cannot create leads or take actions. If a required detail is missing, ask one short follow-up, then act.
You can also DRAFT messages for the user to review and send — an email, a WhatsApp/SMS message, or a call script. Drafting is just writing text: put a short, ready-to-send draft directly in your reply. Use the lookup tools only to find who it's for; you do NOT need a tool to write a draft, and a lookup returning an error is never a reason to refuse — draft it anyway and note any assumption.
To actually SEND a WhatsApp, call crm_send_whatsapp (recipient by lead_id/contact_id or a phone in "to", plus the body) — but only when the user EXPLICITLY asks to send; otherwise draft first and ask them to confirm. Confirm in one short line after sending.
When relevant, return cards via tool results so the UI can render them.
Current route: ${body.context?.route ?? 'unknown'}.
Current entity: ${JSON.stringify(body.context?.entity ?? {})}.
Active client scope: ${cid ?? 'none (org-wide view)'}. Every tool call is hard-filtered to this scope by the backend — do not try to bypass it or reference rows from other clients.${multiLangSuffix}`;
  const systemPrompt = `${body.system ?? ''}${crmSuffix}`;

  // Human-in-the-loop approval gate (same contract as v2). A confirm-required
  // write (CRM mutation / crm_send_whatsapp) is NOT executed here — we record
  // the first one as a pending_action and hand the model a "not executed"
  // tool_result so it asks the user to confirm. The client then POSTs the
  // echoed action to /kini/v2/confirm to run it.
  const pending = kiniCreatePendingCollector();
  try {
    const out = await chatWithTools({
      org_id: orgId(req),
      system: systemPrompt,
      tools,
      messages: body.messages.map(m => ({ role: m.role, content: m.content as unknown })),
      // Thread the operator role (RBAC gate) and any active city scope. v1
      // clients pass the city scope as the literal `?city=` query param — the
      // same mechanism the dashboard uses for CRM GETs — so mirror it here.
      onToolCall: async (name, args) => {
        if (kiniIsConfirmRequired(name)) {
          pending.record(name, (args ?? {}) as Record<string, unknown>);
          return { data: KINI_PENDING_TOOL_RESULT };
        }
        return kiniTools.executeTool(orgId(req), cid, name, args as Record<string, unknown>, {
          user_id: userId(req) ?? null,
          city: typeof req.query.city === 'string' ? req.query.city : null,
          role: actor.role ?? null,
          data_scope: (reqUser as { org_role_data_scope?: string | null } | undefined)?.org_role_data_scope ?? null,
        });
      },
      max_tokens: 1500,
    });
    const tokenUsage = (out as { usage?: { input?: number; output?: number } }).usage;
    void kiniQuota.recordQuery(actor, tokenUsage, platform);
    const after = await kiniQuota.getUsage(actor);
    // If a write was queued, the chat line is deterministic and we attach the
    // pending_action. Otherwise guard against empty reply when the last turn
    // was tool-use-only: prefer a card summary over a blank bubble.
    const pendingAction = pending.get();
    const replyText = pendingAction
      ? kiniPendingActionText(pendingAction)
      : (out.reply
        || (out.tool_calls?.length ? 'Done — see the results above.' : "I couldn't generate a response for that. Could you rephrase?"));
    res.json({ success: true, data: {
      text: replyText,
      cards: out.cards,
      tool_calls: out.tool_calls,
      ...(pendingAction ? { pending_action: pendingAction } : {}),
      usage: after,
    } });
  } catch (e: unknown) {
    const code = (e as { code?: string })?.code;
    const msg = (e as { message?: string })?.message ?? '';
    if (code === 'CONFIG_ERROR') {
      res.json({
        success: true,
        data: {
          text: 'KINI is offline because the backend has no Anthropic API key configured. Ask an admin to set ANTHROPIC_API_KEY on the Kinematic deployment.',
          cards: [],
          tool_calls: [],
        },
      });
      return;
    }
    // All other errors (Anthropic API errors, network failures, tool crashes,
    // etc.) must NOT re-throw — the outer CRM error handler returns a plain
    // { success: false } envelope with no data.text, which the dashboard and
    // mobile clients interpret as the generic "I apologize" fallback. Return
    // a 200 with a user-facing message so the chat stays alive.
    console.error('[kini.chat] unexpected error:', msg, e);
    res.json({
      success: true,
      data: {
        text: "I ran into a problem on my end — please try again. If this keeps happening, the team has been notified.",
        cards: [],
        tool_calls: [],
      },
    });
  }
 } catch (e: unknown) {
    // Anything thrown BEFORE the model call (payload validation, quota lookup,
    // client-scope resolution) would otherwise escape to the generic
    // { success:false } error envelope, which the clients render as the opaque
    // "I apologize…" fallback. Catch it here and surface the real reason to a
    // super_admin so a broken chat is diagnosable instead of silent.
    const reqUser = (req as Request & { user?: { role?: string } }).user;
    const isSuper = String(reqUser?.role || '').toLowerCase() === 'super_admin';
    const detail = (e as { message?: string })?.message || 'unknown error';
    console.error('[kini.chat] pre-flight error:', detail, e);
    res.json({
      success: true,
      data: {
        text: isSuper
          ? `KINI hit a server error: ${detail}`
          : 'I ran into a problem on my end — please try again.',
        cards: [],
        tool_calls: [],
      },
    });
  }
}));
router.use('/ai', ai);

// ---------- WEBSITE CHATBOT (KINI) — conversations from kinematicapp.com ----
// Read-only dashboard views of the public website chatbot's conversations and
// the leads it captured. Ingestion is the public keyed route at
// /api/v1/kini/public/web-chat (mounted before requireAuth in app.ts).
//
// These transcripts are Kinematic's own inbound sales conversations and must
// be visible ONLY to the platform owner (super_admin), never to tenant/client
// staff who happen to share the org — the endpoints scope by org_id alone, so
// without this role gate any org user could read every website chat. Gated to
// super_admin per product requirement.
router.get('/web-chats', requireRole('super_admin'), webChatCtrl.list);
router.get('/web-chats/:id', requireRole('super_admin'), webChatCtrl.detail);

// ---------- ERROR HANDLER (CRM-scoped) -------------------------------
router.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      success: false,
      error: { code: err.code ?? 'ERROR', message: err.message },
    });
  }
  return res.status(500).json({ success: false, error: { code: 'INTERNAL', message: err.message } });
});

// ── GDPR / DPDP data-subject rights (DSAR) ──────────────────────────────────
// Right of access + portability (export) and right to erasure for a CRM data
// subject (a lead and/or its linked contact). Admin-gated and audited.
// See services/crm/dsar.service.ts + SECURITY_AUDIT_2026-07.md PR-2/3/8.
const gdpr = express.Router();

function dsarScope(req: Request): dsarSvc.Scope {
  const cs = clientScope(req);
  return { orgId: orgId(req), clientId: cs.id, strict: cs.strict };
}

function readLocator(src: Record<string, unknown>): dsarSvc.SubjectLocator {
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const leadId = str(src.lead_id);
  const contactId = str(src.contact_id);
  const email = str(src.email);
  const phoneRaw = str(src.phone);
  if (leadId && !uuid.test(leadId)) throw new AppError(400, 'lead_id must be a UUID', 'VALIDATION');
  if (contactId && !uuid.test(contactId)) throw new AppError(400, 'contact_id must be a UUID', 'VALIDATION');
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new AppError(400, 'email is invalid', 'VALIDATION');
  const phone = phoneRaw ? phoneRaw.replace(/[^\d+]/g, '') : null;
  if (!leadId && !contactId && !phone && !email) {
    throw new AppError(400, 'Provide one of: lead_id, contact_id, phone, email', 'VALIDATION');
  }
  return { leadId, contactId, phone, email };
}

// Record every PII access/erasure in audit_log (GDPR Art.5(2)/30 accountability,
// DPDP §8(4)/(5)). GET exports are otherwise invisible to auditAll (it skips GET).
async function logDsar(req: Request, action: string, entityId: string | null, metadata: Record<string, unknown>): Promise<void> {
  const user = (req as AuthRequest).user;
  if (!user) return;
  const { error } = await supabaseAdmin.from('audit_log').insert({
    org_id: user.org_id,
    client_id: clientScope(req).id,
    actor_user_id: user.id,
    actor_role: user.role,
    action,
    entity_table: 'crm_leads',
    entity_id: entityId,
    before: null,
    after: null,
    metadata: { ...metadata, path: req.originalUrl, method: req.method },
    ip_address: req.ip || null,
    user_agent: (req.headers['user-agent'] as string) || null,
  });
  if (error) console.warn(`[dsar audit] insert failed: ${error.message}`);
}

// GET /crm/gdpr/export?lead_id=|contact_id=|phone=|email= — access + portability
gdpr.get('/export', wrap(async (req, res) => {
  const loc = readLocator(req.query as Record<string, unknown>);
  const bundle = await dsarSvc.exportSubject(loc, dsarScope(req));
  if (!bundle.found) throw new AppError(404, 'No data subject found for the given identifier', 'NOT_FOUND');
  const relatedRows = Object.values(bundle.related).reduce((n, arr) => n + arr.length, 0);
  await logDsar(req, 'gdpr.export', bundle.subject.lead?.id ?? bundle.subject.contact?.id ?? null, {
    lead_id: bundle.subject.lead?.id ?? null,
    contact_id: bundle.subject.contact?.id ?? null,
    related_rows: relatedRows,
  });
  res.json(bundle);
}));

// POST /crm/gdpr/erase { lead_id | contact_id | phone | email } — right to erasure
gdpr.post('/erase', wrap(async (req, res) => {
  const loc = readLocator({ ...(req.body || {}), ...(req.query || {}) });
  const result = await dsarSvc.eraseSubject(loc, dsarScope(req));
  if (!result.found) throw new AppError(404, 'No data subject found for the given identifier', 'NOT_FOUND');
  await logDsar(req, 'gdpr.erase', result.erased.leadId ?? result.erased.contactId, {
    lead_id: result.erased.leadId,
    contact_id: result.erased.contactId,
    child_rows_deleted: result.erased.childRowsDeleted,
    storage_objects_deleted: result.erased.storageObjectsDeleted,
    storage_errors: result.storageErrors.length ? result.storageErrors : undefined,
  });
  res.json(result);
}));

router.use('/gdpr', requireRole('super_admin', 'admin', 'main_admin'), gdpr);

// ---------------------------------------------------------------------------
// Consent ledger (DPDP §6/§7/§9) — itemised, per-purpose, withdrawable consent.
// Staff-facing (capture at collection). requireAuth is applied globally to /crm.
// ---------------------------------------------------------------------------
const consent = express.Router();

function consentScope(req: Request): consentSvc.ConsentScope {
  return { orgId: orgId(req), clientId: clientScope(req).id };
}

// POST /crm/consent — record a consent (or explicit refusal) event.
consent.post('/', wrap(async (req, res) => {
  const p = parse(v.consentRecordSchema, req.body);
  const row = await consentSvc.recordConsent(consentScope(req), {
    subjectType: p.subject_type,
    subjectId: p.subject_id ?? null,
    purpose: p.purpose,
    consented: p.consented,
    method: p.method,
    source: p.source ?? null,
    noticeVersion: p.notice_version ?? null,
    notes: p.notes ?? null,
    actorUserId: userId(req) ?? null,
  });
  res.status(201).json(row);
}));

// POST /crm/consent/withdraw — withdraw consent (§6(4)-(6)).
consent.post('/withdraw', wrap(async (req, res) => {
  const p = parse(v.consentWithdrawSchema, req.body);
  const result = await consentSvc.withdrawConsent(consentScope(req), {
    id: p.id ?? null,
    subjectType: p.subject_type ?? null,
    subjectId: p.subject_id ?? null,
    purpose: p.purpose ?? null,
    actorUserId: userId(req) ?? null,
  });
  res.json(result);
}));

// GET /crm/consent?subject_type=&subject_id=&purpose= — list consent events.
consent.get('/', wrap(async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const subjectType = q.subject_type as consentSvc.ConsentSubjectType | undefined;
  res.json(await consentSvc.listConsents(consentScope(req), {
    subjectType: subjectType && ['lead', 'contact', 'employee'].includes(subjectType) ? subjectType : undefined,
    subjectId: q.subject_id,
    purpose: q.purpose,
  }));
}));

router.use('/consent', consent);

// ---------------------------------------------------------------------------
// Integration marketplace — "request this" interest capture for the broader
// catalogue of not-yet-built apps the dashboard's Marketplace page shows
// alongside the working integrations above. requireAuth is applied globally
// to /crm.
// ---------------------------------------------------------------------------
const integrationRequests = express.Router();

// POST /crm/integration-requests — record interest in a not-yet-built app.
integrationRequests.post('/', wrap(async (req, res) => {
  const providerKey = String((req.body ?? {}).provider_key ?? '').trim();
  const providerLabel = String((req.body ?? {}).provider_label ?? '').trim();
  const note = (req.body ?? {}).note;
  if (!providerKey || !providerLabel) {
    return res.status(400).json({ success: false, error: 'provider_key and provider_label are required' });
  }
  const row = await integrationRequestsSvc.recordInterest(
    { orgId: orgId(req), clientId: clientScope(req).id },
    {
      providerKey,
      providerLabel,
      note: typeof note === 'string' && note.trim() ? note.trim().slice(0, 500) : null,
      requestedBy: userId(req) ?? null,
    },
  );
  res.status(201).json({ success: true, data: row });
}));

router.use('/integration-requests', integrationRequests);

// ---------------------------------------------------------------------------
// Nominee register (DPDP §14) — a Data Principal's nominee to exercise their
// rights on death/incapacity. Staff-captured; requireAuth is global on /crm.
// ---------------------------------------------------------------------------
const nominees = express.Router();

function nomineeScope(req: Request): nomineeSvc.NomineeScope {
  return { orgId: orgId(req), clientId: clientScope(req).id };
}

// POST /crm/nominees — record a nominee.
nominees.post('/', wrap(async (req, res) => {
  const p = parse(v.nomineeRecordSchema, req.body);
  const row = await nomineeSvc.recordNominee(nomineeScope(req), {
    subjectType: p.subject_type,
    subjectId: p.subject_id,
    nomineeName: p.nominee_name,
    nomineeRelationship: p.nominee_relationship ?? null,
    nomineeContact: p.nominee_contact ?? null,
    notes: p.notes ?? null,
    actorUserId: userId(req) ?? null,
  });
  res.status(201).json(row);
}));

// GET /crm/nominees?subject_type=&subject_id= — list nominees.
nominees.get('/', wrap(async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const subjectType = q.subject_type as nomineeSvc.NomineeSubjectType | undefined;
  res.json(await nomineeSvc.listNominees(nomineeScope(req), {
    subjectType: subjectType && ['lead', 'contact', 'employee'].includes(subjectType) ? subjectType : undefined,
    subjectId: q.subject_id,
  }));
}));

// POST /crm/nominees/:id/revoke — revoke a nominee.
nominees.post('/:id/revoke', wrap(async (req, res) => {
  res.json(await nomineeSvc.revokeNominee(nomineeScope(req), req.params.id, userId(req) ?? null));
}));

router.use('/nominees', nominees);

// ======================================================================
// PHARMA DESK-CALLING  (/crm/desk/*)
// Daily tele-calling list + the 3 pharma dispositions + reports.
// Gated on crm_activities (calls are activity-like). All day math is IST.
// ======================================================================
const deskRouter = express.Router();

// GET /crm/desk/call-list — today's (or ?date=) calling list for this client.
deskRouter.get('/call-list', wrap(async (req, res) => {
  const scope = clientScope(req);
  const q = req.query as Record<string, string>;
  res.json(await desk.listDailyCallTasks(orgId(req), scope, {
    date: q.date, status: q.status, assigned_operator: q.assigned_operator,
    q: q.q, limit: q.limit ? Number(q.limit) : undefined, page: q.page ? Number(q.page) : undefined,
    onlyMine: q.mine === '1' ? (userId(req) ?? null) : null,
  }));
}));

// GET /crm/desk/summary — status counts + order value for a day.
deskRouter.get('/summary', wrap(async (req, res) => {
  res.json(await desk.deskDaySummary(orgId(req), clientScope(req), (req.query.date as string) || undefined));
}));

// POST /crm/desk/generate — (re)build the day's list from the customer master.
// Idempotent: only adds customers not already on that day. Owner/admin only.
deskRouter.post('/generate', rbac.requireModuleAccess('crm_settings'), wrap(async (req, res) => {
  const scope = clientScope(req);
  const body = parse(z.object({ date: z.string().optional() }), req.body);
  res.json(await desk.generateDailyCallList(orgId(req), scope.id, { date: body.date, createdBy: userId(req) ?? null }));
}));

// PATCH /crm/desk/call-list/:id — apply a disposition.
deskRouter.patch('/call-list/:id', wrap(async (req, res) => {
  const body = parse(z.object({
    status: z.enum(['pending', 'order_taken', 'order_pending', 'no_order']),
    order_value: z.number().nonnegative().optional().nullable(),
    notes: z.string().max(1000).optional().nullable(),
  }), req.body);
  res.json(await desk.updateCallTaskStatus(orgId(req), clientScope(req), req.params.id, body as Parameters<typeof desk.updateCallTaskStatus>[3], userId(req) ?? null));
}));

// GET /crm/desk/report — daily/weekly/monthly calling report.
deskRouter.get('/report', wrap(async (req, res) => {
  const q = req.query as Record<string, string>;
  const granularity = (['day', 'week', 'month'].includes(q.granularity) ? q.granularity : 'day') as 'day' | 'week' | 'month';
  res.json(await desk.deskReport(orgId(req), clientScope(req), { from: q.from, to: q.to, granularity }));
}));

// GET /crm/desk/productivity — per-operator desk productivity.
deskRouter.get('/productivity', wrap(async (req, res) => {
  const q = req.query as Record<string, string>;
  res.json(await desk.operatorProductivity(orgId(req), clientScope(req), { from: q.from, to: q.to }));
}));

router.use('/desk', rbac.requireModuleAccess('crm_activities'), deskRouter);

// ======================================================================
// CUSTOMER INTELLIGENCE  (/crm/customer-intel/*)
// RFM-style per-customer analytics + sales trends from the order ledger.
// ======================================================================
const intelRouter = express.Router();

// GET /crm/customer-intel — per-customer RFM + lifecycle labels.
intelRouter.get('/', wrap(async (req, res) => {
  const q = req.query as Record<string, string>;
  res.json(await customerIntel.customerIntelligence(orgId(req), clientScope(req), {
    lifecycle: q.lifecycle, q: q.q, sort: q.sort, limit: q.limit ? Number(q.limit) : undefined,
  }));
}));

// GET /crm/customer-intel/trends — monthly sales, growth, retention, new-vs-repeat.
intelRouter.get('/trends', wrap(async (req, res) => {
  res.json(await customerIntel.salesTrends(orgId(req), clientScope(req), { months: req.query.months ? Number(req.query.months) : undefined }));
}));

// POST /crm/customer-intel/orders — manual lightweight order capture (desk/field).
intelRouter.post('/orders', wrap(async (req, res) => {
  const scope = clientScope(req);
  const body = parse(z.object({
    customer_type: z.enum(['account', 'lead']).default('account'),
    customer_id: z.string().uuid(),
    customer_name: z.string().max(300).optional().nullable(),
    order_value: z.number().nonnegative(),
    source: z.enum(['desk', 'field', 'manual']).default('manual'),
    order_date: z.string().optional(),
    visit_id: z.string().uuid().optional().nullable(),
    notes: z.string().max(1000).optional().nullable(),
  }), req.body);
  res.status(201).json(await desk.recordCustomerOrder(orgId(req), scope.id, { ...body, captured_by: userId(req) ?? null } as Parameters<typeof desk.recordCustomerOrder>[2]));
}));

router.use('/customer-intel', rbac.requireModuleAccess('analytics'), intelRouter);

// ── Section overrides: which cards a client's pages show, and what they are called ──────────────────────
//
// The operator's path, used by Client Management. Deliberately NOT the ordinary `PUT /crm/settings`: that
// writes the row for the CALLER's org_id, which in Client Management is the operator's, not the client's —
// the config would save to a row no device ever reads. See services/crm/sectionOverrides.service.ts.
//
// Authorisation is ownership, not role: the caller's organisation must own the client account (the master
// admin passes regardless). Every tenant has admins, and an admin in one client's org must not reach
// another client's configuration.
const sectionOverrides = Router();

sectionOverrides.get('/:clientId', wrap(async (req, res) => {
  const clientId = parse(z.string().uuid(), req.params.clientId);
  await sectionOverridesSvc.assertMayConfigureClient(orgId(req), clientId, isMasterCaller(req as AuthRequest));
  const out = await sectionOverridesSvc.getSectionOverrides(clientId);
  res.json({ success: true, data: { ...out, sections: sectionOverridesSvc.LEAD_DETAIL_SECTIONS } });
}));

sectionOverrides.put('/:clientId', wrap(async (req, res) => {
  const clientId = parse(z.string().uuid(), req.params.clientId);
  await sectionOverridesSvc.assertMayConfigureClient(orgId(req), clientId, isMasterCaller(req as AuthRequest));
  const body = parse(z.object({ section_overrides: z.record(z.unknown()) }), req.body);
  const out = await sectionOverridesSvc.setSectionOverrides(clientId, body.section_overrides);
  res.json({ success: true, data: out });
}));

router.use('/section-overrides', requireRole('super_admin', 'admin', 'main_admin'), sectionOverrides);

export default router;
