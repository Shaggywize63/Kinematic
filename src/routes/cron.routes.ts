/**
 * Internal cron endpoints — gated by a shared secret, NOT user JWT,
 * because they're invoked by pg_cron via a Supabase Edge Function
 * (no human user, no Supabase Auth context).
 *
 * Mounted in app.ts BEFORE the auth catch-all on /api/v1, so requests
 * to /api/v1/cron/* bypass the requireAuth middleware. Anything not
 * carrying `Authorization: Bearer ${KINEMATIC_EDGE_SECRET}` gets a 401.
 *
 * KINEMATIC_EDGE_SECRET must be set on both Railway (this server) and
 * Supabase (the edge function caller). If it's missing on the server,
 * we return 503 so we never silently allow unauthenticated traffic
 * through a misconfigured deploy.
 */
import { Router, Request, Response, NextFunction } from 'express';
import { createHash, timingSafeEqual } from 'crypto';
import { dispatchPendingPushes } from '../services/notifications.service';
import { runRescoreAllLeads, isRescoreAllRunning } from '../services/crm/leads.service';
import { dispatchDueAlerts } from '../services/crm/emailAlerts.service';
import { runDueReportDigests } from '../services/crm/reportSchedules.service';
import { runDailyBriefings } from '../services/crm/ai/dailyBriefing.service';
import { runDailySummaries } from '../services/clientDailySummary.service';
import { dispatchActivityReminders, dispatchUpcomingActivityReminders } from '../services/crm/activityReminders.service';
import { dispatchFirstResponseSlaBreaches } from '../services/crm/firstResponseSla.service';
import { runScheduledTasks, runProactiveNudges } from '../services/crm/ai/kiniScheduler.service';
import { reconcileCallRecordings } from '../services/crm/ai/callRecordingPull.service';
import { runRetentionPurge } from '../services/crm/retention.service';
import { recomputeGhostRiskBatch } from '../services/crm/ai/coldLeadRisk.service';
import { runPipelineAnomalySweep } from '../services/crm/ai/pipelineAnomaly.service';
import { runDueSteps } from '../services/crm/ai/outreachSequence.service';
import { runVoiceOfCustomerSweep } from '../services/crm/ai/voiceOfCustomer.service';
import { sweepAbandonedPrequalSessions } from '../services/crm/ai/leadPrequal.service';
import {
  pullEvents as pullGoogleEvents,
  isConfigured as googleConfigured,
} from '../services/integrations/googleCalendar.service';
import {
  pullEvents as pullOutlookEvents,
  isConfigured as outlookConfigured,
} from '../services/integrations/outlookCalendar.service';
import {
  pullThreads as pullGmailThreads,
  isConfigured as gmailConfigured,
} from '../services/integrations/gmail.service';
import { PlanogramService } from '../services/planogram.service';
import { runAutoReplenishment, runAutoReplenishmentAllProjects } from '../services/distribution/replenishment.service';
import { runIndiamartPull } from '../services/crm/integrations/indiamartPull.service';
import { runWithProject, isKnownProject, fallbackProjectKey, knownProjectKeys } from '../lib/projects';
import {
  recomputeWinProbabilities,
  runEmailQueue,
  runWorkflowAutomations,
} from '../services/crm/portedCronJobs.service';
import { runCarryForward } from '../services/leave.service';
import { runRouteDeviationScan } from '../services/routeDeviation.service';
import { runMissedVisitScan, runStockExpiryScan, runLowStockScan, runUncontactedScan, runPendingOrderScan, runDormantCustomerScan, runDecliningCustomerScan } from '../services/alertScans.service';
import { dispatchInvoiceRenewalReminders } from '../services/finance/recurringReminders.service';
import { supabaseAdmin } from '../lib/supabase';
import { logger } from '../lib/logger';

const router = Router();

function requireEdgeSecret(req: Request, res: Response, next: NextFunction) {
  const secret = process.env.KINEMATIC_EDGE_SECRET || '';
  if (!secret) {
    logger.warn('[cron] KINEMATIC_EDGE_SECRET not configured — refusing to authorise');
    return res.status(503).json({
      success: false,
      error: 'KINEMATIC_EDGE_SECRET not configured on the server',
      code: 'CRON_SECRET_MISSING',
    });
  }
  const auth = req.headers.authorization || '';
  // Constant-time compare (hash both sides so unequal lengths don't throw or leak timing).
  const digest = (v: string) => createHash('sha256').update(v).digest();
  if (!timingSafeEqual(digest(auth), digest(`Bearer ${secret}`))) {
    return res.status(401).json({ success: false, error: 'Unauthorized', code: 'BAD_EDGE_SECRET' });
  }
  next();
}

/**
 * POST /api/v1/cron/dispatch-pushes
 *
 * Fan-out for unsent rows in public.notifications → FCM/APNs. Scheduled every
 * minute. Idempotent on sent_at, so concurrent invocations cap at "same row
 * twice" worst case — never spam.
 *
 * MULTI-TENANT: notifications live in each project's own DB, so a bare call
 * dispatches only the DEFAULT project (Tata in prod) — which is why Kinematic
 * pushes silently never left the server (they showed only in the in-app bell).
 * Drive both tenants with { all_projects: true } (or a single { project }).
 * Body: { all_projects?, project? }.
 */
router.post('/dispatch-pushes', requireEdgeSecret, async (req, res) => {
  try {
    const body = (req.body ?? {}) as { all_projects?: boolean; project?: string };
    const result = await runForRequestedProjects(body, () => dispatchPendingPushes({ limit: 200 }));
    res.json({ success: true, data: result });
  } catch (err: any) {
    logger.error(`[cron] dispatch-pushes crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * POST /api/v1/cron/rescore-all-leads-now
 *
 * One-shot backfill that recomputes the score for every non-terminal lead
 * under the new scoring-v2 heuristic. Intended to be invoked ONCE after
 * the scoring-v2 deploy so existing leads pick up the new B2B/B2C-aware
 * scores immediately (the daily `crm-rescore-all-leads` edge function
 * would otherwise take 24h to drift the cap-limited 500-per-run set
 * across the whole tenant pool).
 *
 * Body params:
 *   - org_id?: string   restrict to one tenant (optional — omit for all)
 *   - batch?:  number   leads per batch (default 100, cap 500)
 *   - max_batches?: number  total batch budget (default 50 → 5000 leads)
 *
 * Returns counts only — actual rescores happen in-process and may take
 * several minutes for large tenants. Idempotent: re-running just
 * overwrites with the same heuristic result.
 */
// The full rescore can run for several minutes (per-lead heuristic + engagement
// fetch). Run it DETACHED and return 202 immediately, so the request isn't
// bounded by the gateway timeout (a synchronous loop 502s after ~1 min and
// only ever covers the first slice of leads). The loop + concurrency guard live
// in leads.service (runRescoreAllLeads / isRescoreAllRunning), shared with the
// authenticated "Update all scores" button (POST /api/v1/crm/leads/rescore-all).
router.post('/rescore-all-leads-now', requireEdgeSecret, async (req, res) => {
  const body = (req.body ?? {}) as { org_id?: string; batch?: number; max_batches?: number };
  const batchSize = Math.min(500, Math.max(10, Number(body.batch) || 100));
  const maxBatches = Math.min(500, Math.max(1, Number(body.max_batches) || 50));

  if (isRescoreAllRunning()) {
    return res.status(409).json({ success: false, error: 'A rescore is already running', code: 'RESCORE_IN_PROGRESS' });
  }
  runRescoreAllLeads({ org_id: body.org_id, batchSize, maxBatches, skipLlmRerank: true })
    .catch((e: any) => logger.error(`[cron] rescore-all crashed: ${e?.message || e}`));

  res.status(202).json({ success: true, data: { started: true, batch: batchSize, max_batches: maxBatches } });
});

/**
 * POST /api/v1/cron/dispatch-scheduled-emails
 *
 * Picks up crm_email_alerts rows whose scheduled_at has passed and
 * dispatches each one. Wire up via pg_cron + the existing edge function
 * pattern (every minute, 50 alerts per tick).
 */
router.post('/dispatch-scheduled-emails', requireEdgeSecret, async (_req, res) => {
  try {
    const result = await dispatchDueAlerts(50);
    res.json({ success: true, data: result });
  } catch (err: any) {
    logger.error(`[cron] dispatch-scheduled-emails crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * POST /api/v1/cron/dispatch-report-digests
 *
 * Renders + emails every active report schedule whose next_run_at has passed.
 * Also runs as an in-process hourly tick (see server.ts) so it works without a
 * pg_cron job, but exposing it here lets pg_cron / a manual call drive it too.
 */
router.post('/dispatch-report-digests', requireEdgeSecret, async (_req, res) => {
  try {
    const result = await runDueReportDigests(25);
    res.json({ success: true, data: result });
  } catch (err: any) {
    logger.error(`[cron] dispatch-report-digests crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * POST /api/v1/cron/dispatch-daily-briefings
 *
 * Generates + pushes the KINI morning briefing to each rep with something
 * actionable today (once per rep per day, deduped via crm_daily_briefing_log).
 * Also runs as a once-a-morning in-process tick (see server.ts).
 */
router.post('/dispatch-daily-briefings', requireEdgeSecret, async (req, res) => {
  try {
    // Both tenants want a morning briefing, so drive with { all_projects: true }
    // from the 9 AM IST schedule; a { project } body restricts it to one tenant.
    const body = (req.body ?? {}) as { all_projects?: boolean; project?: string };
    const result = await runForRequestedProjects(body, () => runDailyBriefings(500));
    res.json({ success: true, data: result });
  } catch (err: any) {
    logger.error(`[cron] dispatch-daily-briefings crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * POST /api/v1/cron/dispatch-client-daily-summaries
 *
 * Sends the 7 pm WhatsApp manager summary to every client that switched it on (once per client per IST day, deduped
 * via client_daily_summary_log). Also runs as an in-process tick (see server.ts).
 */
router.post('/dispatch-client-daily-summaries', requireEdgeSecret, async (req, res) => {
  try {
    const body = (req.body ?? {}) as { all_projects?: boolean; project?: string };
    const result = await runForRequestedProjects(body, () => runDailySummaries());
    res.json({ success: true, data: result });
  } catch (err: any) {
    logger.error(`[cron] dispatch-client-daily-summaries crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * POST /api/v1/cron/dispatch-activity-reminders
 *
 * Generates per-user reminder notifications for scheduled CRM activities
 * (call / meeting / task) that have just come due, then leaves delivery to the
 * dispatch-pushes cron (which already fans unsent rows out to FCM/APNs and the
 * in-app bells). Idempotent via crm_activities.reminded_at — each activity
 * reminds exactly once. Schedule every few minutes. Body: { all_projects?,
 * project? } — both tenants schedule it, so drive with { all_projects: true }.
 */
router.post('/dispatch-activity-reminders', requireEdgeSecret, async (req, res) => {
  try {
    const body = (req.body ?? {}) as { all_projects?: boolean; project?: string };
    const result = await runForRequestedProjects(body, async () => {
      const due = await dispatchActivityReminders({ limit: 200 });
      const upcoming = await dispatchUpcomingActivityReminders();
      return { ...due, upcoming };
    });
    res.json({ success: true, data: result });
  } catch (err: any) {
    logger.error(`[cron] dispatch-activity-reminders crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * POST /api/v1/cron/dispatch-first-response-sla
 *
 * Notifies a lead's owner once its first-response SLA (client-configured
 * minutes with zero outbound contact) has passed. Opt-in per client via
 * crm_settings.config.first_response_sla — a client without it is never
 * scanned. Idempotent via crm_leads.sla_breach_notified_at — each lead
 * breaches at most once. Body: { all_projects?, project? }.
 */
router.post('/dispatch-first-response-sla', requireEdgeSecret, async (req, res) => {
  try {
    const body = (req.body ?? {}) as { all_projects?: boolean; project?: string };
    const result = await runForRequestedProjects(body, () => dispatchFirstResponseSlaBreaches({ limit: 500 }));
    res.json({ success: true, data: result });
  } catch (err: any) {
    logger.error(`[cron] dispatch-first-response-sla crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * POST /api/v1/cron/kini-scheduled
 *
 * KINI Wave 4a — drains kini_scheduled_tasks whose run_at has passed (reminders
 * the user scheduled from chat via kini_schedule_reminder). Each is delivered
 * through the same notifications → FCM/APNs push path as the daily briefing;
 * `once` tasks complete, daily/weekly advance to their next run. Idempotent and
 * safe on empty. Schedule via pg_cron + the edge-function caller like the other
 * jobs (every minute or few minutes). Body: { limit?: number } (default 100,
 * cap 500).
 */
router.post('/kini-scheduled', requireEdgeSecret, async (req, res) => {
  try {
    const limit = Math.min(500, Math.max(1, Number((req.body ?? {}).limit) || 100));
    const result = await runScheduledTasks(limit);
    res.json({ success: true, data: result });
  } catch (err: any) {
    logger.error(`[cron] kini-scheduled crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * POST /api/v1/cron/kini-proactive
 *
 * KINI Wave 4a — proactive/event-driven nudges (intended daily). Per org (gated
 * behind the KINI agentic-v2 org flag), scans a few high-signal conditions —
 * cold deals (open, owned deals idle N+ days) and reps with no check-in today —
 * and pushes a concise nudge via the same notifications → FCM/APNs path.
 * Bounded (caps) and best-effort: one org's failure never fails the run.
 * Schedule via pg_cron + the edge-function caller like the other jobs. Body:
 * { org_id?: string, days?: number, limit?: number } — restrict to one org, the
 * cold-deal idle window (default 14), and the per-signal per-org nudge cap.
 */
router.post('/kini-proactive', requireEdgeSecret, async (req, res) => {
  try {
    const body = (req.body ?? {}) as { org_id?: string; days?: number; limit?: number };
    const result = await runProactiveNudges({
      org_id: typeof body.org_id === 'string' ? body.org_id : undefined,
      cold_deal_days: Number(body.days) || undefined,
      max_nudges_per_org: Number(body.limit) || undefined,
    });
    res.json({ success: true, data: result });
  } catch (err: any) {
    logger.error(`[cron] kini-proactive crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * POST /api/v1/cron/purge-retention
 *
 * Data-retention purge (GDPR Art.5(1)(e) / DPDP §8(7)): hard-removes
 * soft-deleted CRM PII past its grace window and trims old GPS/telemetry.
 * DESTRUCTIVE — runs as a dry run (counts only) unless
 * RETENTION_PURGE_ENABLED=true on the server. Pass ?dry_run=true to force a
 * preview even when enabled. Windows are env-tunable
 * (RETENTION_SOFT_DELETE_DAYS / RETENTION_LOCATION_DAYS / RETENTION_AUDIT_DAYS).
 * Schedule via a pg_cron → edge-function caller like the other jobs.
 */
router.post('/purge-retention', requireEdgeSecret, async (req, res) => {
  try {
    const forceDryRun = req.query.dry_run === 'true' || (req.body && req.body.dryRun === true);
    const result = await runRetentionPurge(forceDryRun ? { dryRun: true } : undefined);
    if (result.dryRun) {
      logger.info(`[cron] purge-retention DRY RUN — ${result.totalRows} rows eligible`);
    } else {
      logger.info(`[cron] purge-retention purged ${result.totalRows} rows`);
    }
    res.json({ success: true, data: result });
  } catch (err: any) {
    logger.error(`[cron] purge-retention crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * POST /api/v1/cron/sync-google-calendars
 *
 * Inbound half of the two-way Google Calendar sync: for every connected rep,
 * pull their recent + upcoming Google events into crm_activities (idempotent,
 * upsert-by-google_event_id). Push (CRM → Google) already happens inline on
 * activity writes; this closes the loop so events booked directly in Google
 * appear in Kinematic even when the rep never opens the activities page.
 *
 * Schedule via pg_cron + the edge-function caller like the other jobs (every
 * few minutes), with `{ all_projects: true }` — like the other multi-tenant
 * jobs below, this fans out per project via runForRequestedProjects rather
 * than running once against whichever project the out-of-request fallback
 * resolves to (always the default/Tata project in production — see
 * fallbackProjectKey() in lib/projects.ts), so every tenant's reps actually
 * get pulled, not just Tata's. Body: { project?, all_projects?, limit?:
 * number } — reps processed per tick, per project (default 200, cap 500).
 * Sequential + best-effort per rep so one bad token never fails the batch.
 */
router.post('/sync-google-calendars', requireEdgeSecret, async (req, res) => {
  try {
    if (!googleConfigured()) {
      return res.json({ success: true, data: { skipped: 'not_configured' } });
    }
    const limit = Math.min(500, Math.max(1, Number((req.body ?? {}).limit) || 200));
    const result = await runForRequestedProjects(req.body ?? {}, () => syncGoogleCalendarsForProject(limit));
    res.json({ success: true, data: result });
  } catch (err: any) {
    logger.error(`[cron] sync-google-calendars crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

async function syncGoogleCalendarsForProject(limit: number) {
  const { data: rows, error } = await supabaseAdmin
    .from('user_google_integrations')
    .select('user_id, org_id')
    .limit(limit);
  if (error) throw new Error(error.message);

  let users = 0, imported = 0, updated = 0, cancelled = 0;
  for (const row of (rows ?? []) as Array<{ user_id: string; org_id: string }>) {
    try {
      const r = await pullGoogleEvents(row.org_id, row.user_id);
      users += 1;
      imported += r.imported; updated += r.updated; cancelled += r.cancelled;
    } catch (e: any) {
      logger.warn(`[cron] google pull failed for ${row.user_id}: ${e?.message || e}`);
    }
  }
  return { users, imported, updated, cancelled };
}

/**
 * POST /api/v1/cron/sync-outlook-calendars
 *
 * Inbound half of the two-way Outlook Calendar sync — mirrors
 * /sync-google-calendars exactly (see its docstring, multi-tenant fan-out
 * included), against user_microsoft_integrations instead. Schedule it
 * alongside the Google job.
 */
router.post('/sync-outlook-calendars', requireEdgeSecret, async (req, res) => {
  try {
    if (!outlookConfigured()) {
      return res.json({ success: true, data: { skipped: 'not_configured' } });
    }
    const limit = Math.min(500, Math.max(1, Number((req.body ?? {}).limit) || 200));
    const result = await runForRequestedProjects(req.body ?? {}, () => syncOutlookCalendarsForProject(limit));
    res.json({ success: true, data: result });
  } catch (err: any) {
    logger.error(`[cron] sync-outlook-calendars crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

async function syncOutlookCalendarsForProject(limit: number) {
  const { data: rows, error } = await supabaseAdmin
    .from('user_microsoft_integrations')
    .select('user_id, org_id')
    .limit(limit);
  if (error) throw new Error(error.message);

  let users = 0, imported = 0, updated = 0, cancelled = 0;
  for (const row of (rows ?? []) as Array<{ user_id: string; org_id: string }>) {
    try {
      const r = await pullOutlookEvents(row.org_id, row.user_id);
      users += 1;
      imported += r.imported; updated += r.updated; cancelled += r.cancelled;
    } catch (e: any) {
      logger.warn(`[cron] outlook pull failed for ${row.user_id}: ${e?.message || e}`);
    }
  }
  return { users, imported, updated, cancelled };
}

/**
 * POST /api/v1/cron/sync-gmail-threads
 *
 * Polling fallback for Gmail sync (Gmail → CRM only — there is no push
 * counterpart to schedule here, unlike the two calendar jobs above): for
 * every connected rep, re-scan their recent Gmail threads and log the
 * CRM-relevant ones into crm_activities (idempotent, upsert-by-
 * gmail_thread_id). Schedule alongside the Google/Outlook calendar jobs.
 */
router.post('/sync-gmail-threads', requireEdgeSecret, async (req, res) => {
  try {
    if (!gmailConfigured()) {
      return res.json({ success: true, data: { skipped: 'not_configured' } });
    }
    const limit = Math.min(500, Math.max(1, Number((req.body ?? {}).limit) || 200));
    const { data: rows, error } = await supabaseAdmin
      .from('user_gmail_integrations')
      .select('user_id, org_id')
      .limit(limit);
    if (error) throw new Error(error.message);

    let users = 0, imported = 0, updated = 0;
    for (const row of (rows ?? []) as Array<{ user_id: string; org_id: string }>) {
      try {
        const r = await pullGmailThreads(row.org_id, row.user_id);
        users += 1;
        imported += r.imported; updated += r.updated;
      } catch (e: any) {
        logger.warn(`[cron] gmail pull failed for ${row.user_id}: ${e?.message || e}`);
      }
    }
    res.json({ success: true, data: { users, imported, updated } });
  } catch (err: any) {
    logger.error(`[cron] sync-gmail-threads crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * POST /api/v1/cron/rescore-planogram-compliance
 *
 * Cheap, DETERMINISTIC backfill (NO vision / NO AI) that upgrades OLDER shelf
 * captures to the v2 compliance metrics. For captures whose compliance is stale
 * / pre-v2 (`occupancy_score IS NULL OR methodology = '{}'::jsonb`) but which
 * already HAVE a planogram_recognition row, it re-runs the pure `scoreShelf`
 * from the EXISTING stored detections + the planogram layout and updates the
 * compliance row in place — deriving occupancy, shelf-share, zone/category
 * rollups, pricing/promotions and the full methodology with zero model cost.
 *
 * (Per-capture re-analysis that RE-RUNS vision is the separate, org-scoped
 * POST /api/v1/planograms/captures/:id/reprocess — use that when the detections
 * themselves need refreshing; this job is the cheap bulk path.)
 *
 * Body: { limit?: number (default 50, cap 500), project?: string }. `project`
 * routes the sweep to a specific Supabase project (honoring the same multi-
 * project routing as the rest of the app via runWithProject); omitted it runs
 * against the fallback (default/Tata in production) like the other cron jobs.
 * Idempotent: a re-scored row is no longer stale, so re-running only picks up
 * rows not yet upgraded. Returns { processed, remaining }.
 */
router.post('/rescore-planogram-compliance', requireEdgeSecret, async (req, res) => {
  try {
    const body = (req.body ?? {}) as { limit?: number; project?: string };
    const limit = Math.min(500, Math.max(1, Number(body.limit) || 50));
    const requested = typeof body.project === 'string' ? body.project.trim().toLowerCase() : '';
    const project = requested && isKnownProject(requested) ? requested : fallbackProjectKey();

    const result = await runWithProject(project, () =>
      PlanogramService.rescoreStaleCompliance({ limit }),
    );
    res.json({ success: true, data: result });
  } catch (err: any) {
    logger.error(`[cron] rescore-planogram-compliance crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * POST /api/v1/cron/auto-replenishment
 *
 * Auto-mode replenishment agent. For every org whose replenishment agent
 * autonomy is 'auto', drafts the next distributor order from 30-day sell-out
 * velocity (idempotent — refreshes the OPEN draft per distributor, never
 * duplicates). A no-op for any org still on 'suggest'/'approve', so production
 * behaviour is unchanged until an admin opts in.
 *
 * Also runs as a once-a-day in-process tick (see server.ts) so it works without
 * pg_cron; exposing it here lets pg_cron / a manual call drive it too.
 *
 * Body: { all_projects?: boolean, project?: string, org_id?: string }.
 *   - all_projects: fan out across every known tenant (what the daily tick does).
 *   - project: route to one Supabase project (defaults to the prod fallback).
 *   - org_id: restrict to a single org within that project.
 */
router.post('/auto-replenishment', requireEdgeSecret, async (req, res) => {
  try {
    const body = (req.body ?? {}) as { all_projects?: boolean; project?: string; org_id?: string };
    if (body.all_projects) {
      const result = await runAutoReplenishmentAllProjects();
      return res.json({ success: true, data: result });
    }
    const requested = typeof body.project === 'string' ? body.project.trim().toLowerCase() : '';
    const project = requested && isKnownProject(requested) ? requested : fallbackProjectKey();
    const result = await runWithProject(project, () =>
      runAutoReplenishment({ org_id: typeof body.org_id === 'string' ? body.org_id : undefined }),
    );
    res.json({ success: true, data: { project, ...result } });
  } catch (err: any) {
    logger.error(`[cron] auto-replenishment crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * POST /api/v1/cron/leave-carry-forward
 *
 * Year-end leave carry-forward. Rolls each active rep's leftover balance into
 * the next year, capped per leave type at `max_carry_forward`, as the opening
 * balance. Schedule this once at the year boundary (e.g. 00:30 on Jan 1).
 *
 * Body: { year?: number, all_projects?: boolean, project?: string }.
 *   - year: the target year to carry INTO (defaults to the current UTC year, so
 *     a Jan-1 run rolls last year's leftovers into this year).
 *   - all_projects: fan out across every known tenant project.
 *   - project: route to one Supabase project (defaults to the prod fallback).
 *
 * Idempotent — the (org,user,type,year) unique key means a re-run overwrites
 * the same opening rather than stacking. Types with max_carry_forward = 0 are
 * skipped, so their balances reset.
 */
router.post('/leave-carry-forward', requireEdgeSecret, async (req, res) => {
  try {
    const body = (req.body ?? {}) as { year?: number; all_projects?: boolean; project?: string };
    const toYear = Number.isInteger(body.year) ? Number(body.year) : new Date().getUTCFullYear();

    if (body.all_projects) {
      const out: Record<string, unknown> = {};
      for (const key of knownProjectKeys()) {
        out[key] = await runWithProject(key, () => runCarryForward(toYear));
      }
      return res.json({ success: true, data: { year: toYear, projects: out } });
    }

    const requested = typeof body.project === 'string' ? body.project.trim().toLowerCase() : '';
    const project = requested && isKnownProject(requested) ? requested : fallbackProjectKey();
    const result = await runWithProject(project, () => runCarryForward(toYear));
    res.json({ success: true, data: { project, year: toYear, ...result } });
  } catch (err: any) {
    logger.error(`[cron] leave-carry-forward crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * POST /api/v1/cron/route-deviation-scan
 *
 * Alerts supervisors about off-route visits (check-in beyond the outlet
 * geofence) for clients granted the route_deviation module. Idempotent —
 * deviation_alerted_at dedupes, so re-runs never double-notify. A no-op when no
 * client carries the module.
 *
 * Body: { lookback_hours?: number (default 24, cap 240), all_projects?: boolean,
 *         project?: string }. Schedule hourly / a few times a day.
 */
router.post('/route-deviation-scan', requireEdgeSecret, async (req, res) => {
  try {
    const body = (req.body ?? {}) as { lookback_hours?: number; all_projects?: boolean; project?: string };
    const lookbackHours = Number.isFinite(body.lookback_hours) ? Number(body.lookback_hours) : 24;

    if (body.all_projects) {
      const out: Record<string, unknown> = {};
      for (const key of knownProjectKeys()) {
        out[key] = await runWithProject(key, () => runRouteDeviationScan({ lookbackHours }));
      }
      return res.json({ success: true, data: { projects: out } });
    }

    const requested = typeof body.project === 'string' ? body.project.trim().toLowerCase() : '';
    const project = requested && isKnownProject(requested) ? requested : fallbackProjectKey();
    const result = await runWithProject(project, () => runRouteDeviationScan({ lookbackHours }));
    res.json({ success: true, data: { project, ...result } });
  } catch (err: any) {
    logger.error(`[cron] route-deviation-scan crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * POST /api/v1/cron/missed-visit-scan
 *
 * Field Force: alerts reps + their supervisors about planned outlets that were
 * never checked into on a past-dated route plan. Idempotent (deduped per plan
 * via the notifications ledger). Self-gating — a tenant with no route plans is a
 * no-op. Run once after end-of-day. Body: { lookback_days?, all_projects?,
 * project? } — both tenants schedule it, so drive with { all_projects: true }.
 */
router.post('/missed-visit-scan', requireEdgeSecret, async (req, res) => {
  try {
    const body = (req.body ?? {}) as { lookback_days?: number; all_projects?: boolean; project?: string };
    const lookbackDays = Number.isFinite(body.lookback_days) ? Number(body.lookback_days) : 1;
    const out = await runForRequestedProjects(body, () => runMissedVisitScan({ lookbackDays }));
    res.json({ success: true, data: out });
  } catch (err: any) {
    logger.error(`[cron] missed-visit-scan crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * POST /api/v1/cron/stock-expiry-scan
 *
 * Supply Chain: alerts managers about open distributor batches nearing expiry
 * (within the SKU's expiry_alert_days, else the default). Idempotent (deduped
 * per batch, weekly cadence). Self-gating — no batches is a no-op. Run daily.
 * Body: { default_alert_days?, all_projects?, project? } — drive both tenants
 * with { all_projects: true }.
 */
router.post('/stock-expiry-scan', requireEdgeSecret, async (req, res) => {
  try {
    const body = (req.body ?? {}) as { default_alert_days?: number; all_projects?: boolean; project?: string };
    const defaultAlertDays = Number.isFinite(body.default_alert_days) ? Number(body.default_alert_days) : 30;
    const out = await runForRequestedProjects(body, () => runStockExpiryScan({ defaultAlertDays }));
    res.json({ success: true, data: out });
  } catch (err: any) {
    logger.error(`[cron] stock-expiry-scan crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * POST /api/v1/cron/low-stock-scan
 *
 * Supply Chain: per-org digest of SKUs running low against projected demand
 * (reuses the replenishment velocity engine). One notification per org per run
 * (deduped daily) to managers. Self-gating — an org with no sell-out history is
 * a no-op. Run daily. Body: { all_projects?, project? } — drive both tenants
 * with { all_projects: true }.
 */
router.post('/low-stock-scan', requireEdgeSecret, async (req, res) => {
  try {
    const body = (req.body ?? {}) as { all_projects?: boolean; project?: string };
    const out = await runForRequestedProjects(body, () => runLowStockScan());
    res.json({ success: true, data: out });
  } catch (err: any) {
    logger.error(`[cron] low-stock-scan crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * Pharma desk + customer-order alert scans. Each is edge-secret gated, fans out
 * per project with { all_projects: true }, and is self-gating (a tenant without
 * the calling desk / order ledger is a no-op). Deduped via the notifications
 * ledger so re-running never double-notifies.
 *
 *   POST /api/v1/cron/desk-uncontacted-scan      — run late in the IST day
 *   POST /api/v1/cron/desk-pending-order-scan    — run daily
 *   POST /api/v1/cron/customer-dormant-scan      — run daily
 *   POST /api/v1/cron/customer-declining-scan    — run daily / weekly
 */
router.post('/desk-uncontacted-scan', requireEdgeSecret, async (req, res) => {
  try {
    const body = (req.body ?? {}) as { all_projects?: boolean; project?: string };
    const out = await runForRequestedProjects(body, () => runUncontactedScan());
    res.json({ success: true, data: out });
  } catch (err: any) {
    logger.error(`[cron] desk-uncontacted-scan crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});
router.post('/desk-pending-order-scan', requireEdgeSecret, async (req, res) => {
  try {
    const body = (req.body ?? {}) as { grace_days?: number; all_projects?: boolean; project?: string };
    const graceDays = Number.isFinite(body.grace_days) ? Number(body.grace_days) : 1;
    const out = await runForRequestedProjects(body, () => runPendingOrderScan({ graceDays }));
    res.json({ success: true, data: out });
  } catch (err: any) {
    logger.error(`[cron] desk-pending-order-scan crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});
router.post('/customer-dormant-scan', requireEdgeSecret, async (req, res) => {
  try {
    const body = (req.body ?? {}) as { dormant_days?: number; all_projects?: boolean; project?: string };
    const dormantDays = Number.isFinite(body.dormant_days) ? Number(body.dormant_days) : 30;
    const out = await runForRequestedProjects(body, () => runDormantCustomerScan({ dormantDays }));
    res.json({ success: true, data: out });
  } catch (err: any) {
    logger.error(`[cron] customer-dormant-scan crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});
router.post('/customer-declining-scan', requireEdgeSecret, async (req, res) => {
  try {
    const body = (req.body ?? {}) as { all_projects?: boolean; project?: string };
    const out = await runForRequestedProjects(body, () => runDecliningCustomerScan());
    res.json({ success: true, data: out });
  } catch (err: any) {
    logger.error(`[cron] customer-declining-scan crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * POST /api/v1/cron/finance-invoice-reminders
 *
 * Finance: reminds the finance admin to RAISE the next recurring invoice when a
 * recurring invoice's next_invoice_date arrives (in-app bell + push, and email
 * unless turned off). Remind-only — nothing is auto-created. Idempotent: each
 * cycle reminds once, then next_invoice_date rolls forward. Self-gating — a
 * tenant without the finance tables (Tata) is a silent no-op. Both tenants
 * schedule it, so drive with { all_projects: true }; a { project } body restricts
 * it. Also runs as a once-a-day in-process tick (see server.ts). Run daily.
 * Body: { all_projects?, project?, limit? }.
 */
router.post('/finance-invoice-reminders', requireEdgeSecret, async (req, res) => {
  try {
    const body = (req.body ?? {}) as { all_projects?: boolean; project?: string; limit?: number };
    const limit = Math.min(500, Math.max(1, Number(body.limit) || 100));
    const result = await runForRequestedProjects(body, () => dispatchInvoiceRenewalReminders({ limit }));
    res.json({ success: true, data: result });
  } catch (err: any) {
    logger.error(`[cron] finance-invoice-reminders crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * POST /api/v1/cron/cold-lead-risk-sweep
 *
 * Module 3 (cold-lead / ghosting prediction): recomputes ghost_risk_score /
 * ghost_risk_reason on up to `limit` open leads per tick (across every org in
 * the targeted project, like recompute-win-prob), so the dashboard can sort
 * list views by "at risk of going cold" without an AI call per page view.
 * Pure stats (see coldLeadRisk.service.ts) — no LLM cost. Idempotent and
 * cheap to re-run; a tenant whose whole backlog doesn't fit in one `limit`
 * just gets covered progressively across ticks since this always starts
 * from the lowest lead id (no cursor persisted server-side). Schedule every
 * few minutes. Also runs as an in-process tick (see server.ts). Body:
 * { limit?: number (default 300, cap 1000), all_projects?, project? }.
 */
router.post('/cold-lead-risk-sweep', requireEdgeSecret, async (req, res) => {
  try {
    const body = (req.body ?? {}) as { limit?: number; all_projects?: boolean; project?: string };
    const limit = Math.min(1000, Math.max(1, Number(body.limit) || 300));
    const out = await runForRequestedProjects(body, () => recomputeGhostRiskBatch({ limit }));
    res.json({ success: true, data: out });
  } catch (err: any) {
    logger.error(`[cron] cold-lead-risk-sweep crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * POST /api/v1/cron/pipeline-anomaly-sweep
 *
 * Module 7 (pipeline anomaly detection): re-runs the three pure-stats checks
 * (lead_volume_drop, win_rate_drop, stage_bottleneck — see
 * pipelineAnomaly.service.ts) project-wide and persists/refreshes
 * crm_pipeline_anomalies rows. No LLM cost. Idempotent — a tick that finds
 * the same condition still true just refreshes the existing unacknowledged
 * row's timestamp rather than duplicating it. Schedule every 15-30 minutes;
 * also runs as an in-process tick (see server.ts). Body: { all_projects?,
 * project? } — no `limit`, every check is already bounded internally.
 */
router.post('/pipeline-anomaly-sweep', requireEdgeSecret, async (req, res) => {
  try {
    const body = (req.body ?? {}) as { all_projects?: boolean; project?: string };
    const out = await runForRequestedProjects(body, () => runPipelineAnomalySweep());
    res.json({ success: true, data: out });
  } catch (err: any) {
    logger.error(`[cron] pipeline-anomaly-sweep crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * POST /api/v1/cron/outreach-sequence-sweep
 *
 * Module 8 (AI-drafted outreach sequences): sends every due step
 * (runDueSteps — see outreachSequence.service.ts) on an active sequence —
 * an email via sendEmail(), or a crm_activities task for the rep. No LLM
 * cost (the sequence was drafted once, at creation time). Schedule every
 * 5-15 minutes; also runs as an in-process tick (see server.ts). Body:
 * { all_projects?, project?, limit? }.
 */
router.post('/outreach-sequence-sweep', requireEdgeSecret, async (req, res) => {
  try {
    const body = (req.body ?? {}) as { all_projects?: boolean; project?: string; limit?: number };
    const out = await runForRequestedProjects(body, () => runDueSteps({ limit: body.limit }));
    res.json({ success: true, data: out });
  } catch (err: any) {
    logger.error(`[cron] outreach-sequence-sweep crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * POST /api/v1/cron/voice-of-customer-sweep
 *
 * Module 9 (voice-of-customer trend mining): re-mines recent lead/activity
 * text project-wide, one LLM call per (org, client) pair with enough
 * recent text (see voiceOfCustomer.service.ts), and inserts a fresh
 * crm_voc_themes snapshot for any pair that produced themes. Read-only
 * insights, no acknowledge/resolve. Schedule every few hours -- this is a
 * 14-day-rolling-window insight, not time-sensitive like the outreach
 * sweep. Body: { all_projects?, project?, windowDays? }.
 */
router.post('/voice-of-customer-sweep', requireEdgeSecret, async (req, res) => {
  try {
    const body = (req.body ?? {}) as { all_projects?: boolean; project?: string; windowDays?: number };
    const out = await runForRequestedProjects(body, () => runVoiceOfCustomerSweep({ windowDays: body.windowDays }));
    res.json({ success: true, data: out });
  } catch (err: any) {
    logger.error(`[cron] voice-of-customer-sweep crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * POST /api/v1/cron/lead-prequal-abandon-sweep
 *
 * Module 2 (conversational pre-qualification bot): marks WhatsApp pre-qual
 * sessions 'abandoned' once nothing has been heard from the lead for 48h, so
 * a lead who stops replying doesn't block a fresh conversation being started
 * later (at most one ACTIVE session per lead) or sit on the dashboard as
 * "in progress" forever. See leadPrequal.service.ts. Also runs as an
 * in-process tick (see server.ts). Body: { limit?: number (default 300, cap
 * 1000), all_projects?, project? }.
 */
router.post('/lead-prequal-abandon-sweep', requireEdgeSecret, async (req, res) => {
  try {
    const body = (req.body ?? {}) as { limit?: number; all_projects?: boolean; project?: string };
    const limit = Math.min(1000, Math.max(1, Number(body.limit) || 300));
    const out = await runForRequestedProjects(body, () => sweepAbandonedPrequalSessions({ limit }));
    res.json({ success: true, data: out });
  } catch (err: any) {
    logger.error(`[cron] lead-prequal-abandon-sweep crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * Run a ported edge-function job for the requested project(s). The original
 * edge functions ran INSIDE a single project's context (their own SUPABASE_*),
 * so faithful replication fans out per-tenant:
 *   - all_projects: true  → run once per known project (what each tenant's own
 *     pg_cron did collectively).
 *   - project: "<key>"    → run for exactly that project.
 *   - neither              → the production fallback project (default/Tata).
 * Best-effort per project so one tenant's failure never fails the others.
 */
async function runForRequestedProjects<T>(
  body: { project?: string; all_projects?: boolean },
  fn: () => Promise<T>,
): Promise<
  | { all_projects: true; projects: Record<string, T | { error: string }> }
  | { project: string; result: T }
> {
  if (body.all_projects) {
    const projects: Record<string, T | { error: string }> = {};
    for (const key of knownProjectKeys()) {
      try {
        projects[key] = await runWithProject(key, fn);
      } catch (e: any) {
        projects[key] = { error: String(e?.message || e) };
        logger.error(`[cron] job failed for project ${key}: ${e?.message || e}`);
      }
    }
    return { all_projects: true, projects };
  }
  const requested = typeof body.project === 'string' ? body.project.trim().toLowerCase() : '';
  const project = requested && isKnownProject(requested) ? requested : fallbackProjectKey();
  const result = await runWithProject(project, fn);
  return { project, result };
}

/**
 * POST /api/v1/cron/indiamart-pull
 *
 * Pull IndiaMART's Lead Manager Pull API for every active IndiaMART
 * integration and ingest new enquiries as CRM leads. The real-time path is the
 * Push API webhook; this is the backfill + safety net (see
 * services/crm/integrations/indiamartPull.service.ts for why both exist).
 *
 * Schedule every 5 minutes. It is ALSO run in-process by server.ts, and both
 * are safe to overlap: the service enforces IndiaMART's own 5-minute-per-key
 * floor from a persisted timestamp, and re-delivered leads are filtered on
 * UNIQUE_QUERY_ID before ingestion.
 *
 * MULTI-TENANT: integrations live in each project's own DB, so drive both
 * tenants with { all_projects: true }. Body: { all_projects?, project?, force? }.
 * `force` bypasses the 5-minute floor — use it only for a one-off backfill;
 * more than 5 hits a minute gets the customer's IndiaMART key blocked for 15
 * minutes.
 */
router.post('/indiamart-pull', requireEdgeSecret, async (req, res) => {
  try {
    const body = (req.body ?? {}) as { all_projects?: boolean; project?: string; force?: boolean };
    const result = await runForRequestedProjects(body, () => runIndiamartPull({ force: body.force === true }));
    res.json({ success: true, data: result });
  } catch (e: any) {
    logger.error(`[cron] indiamart-pull failed: ${e?.message || e}`);
    res.status(500).json({ success: false, error: String(e?.message || e) });
  }
});

/**
 * POST /api/v1/cron/recompute-win-prob   (ported from edge crm-recompute-win-prob)
 *
 * Hourly refresh of AI win probability for open deals. Both tenants scheduled
 * this in their own project, so drive it with { all_projects: true }; a
 * { project } body restricts it to one tenant. Body: { project?, all_projects? }.
 */
router.post('/recompute-win-prob', requireEdgeSecret, async (req, res) => {
  try {
    const out = await runForRequestedProjects(req.body ?? {}, () => recomputeWinProbabilities());
    res.json({ success: true, data: out });
  } catch (err: any) {
    logger.error(`[cron] recompute-win-prob crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * POST /api/v1/cron/send-email-queue   (ported from edge crm-send-email-queue)
 *
 * Per-minute drain of queued crm_email_logs rows. STUB provider (marks sent) —
 * behaviour preserved verbatim. Both tenants scheduled it; drive with
 * { all_projects: true }. Body: { project?, all_projects? }.
 */
router.post('/send-email-queue', requireEdgeSecret, async (req, res) => {
  try {
    const out = await runForRequestedProjects(req.body ?? {}, () => runEmailQueue());
    res.json({ success: true, data: out });
  } catch (err: any) {
    logger.error(`[cron] send-email-queue crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * POST /api/v1/cron/process-automations   (ported from edge crm-process-automations)
 *
 * Every-5-minute evaluation of active workflow automations. Both tenants
 * scheduled it in their own project; drive with { all_projects: true }. Body:
 * { project?, all_projects? }.
 */
router.post('/process-automations', requireEdgeSecret, async (req, res) => {
  try {
    const out = await runForRequestedProjects(req.body ?? {}, () => runWorkflowAutomations());
    res.json({ success: true, data: out });
  } catch (err: any) {
    logger.error(`[cron] process-automations crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

/**
 * POST /api/v1/cron/pull-call-recordings
 *
 * CallerDesk recording reconcile — for every `call_recording` integration using
 * the CallerDesk provider, PULLs recent answered calls from the Call Report API
 * (call_list_v2) and runs each recording through the same transcribe → analyze
 * pipeline the webhook uses (Sarvam → KINI → the lead's Conversations). This is
 * the reliable path when CallerDesk doesn't PUSH the Call Report to the webhook.
 * Idempotent + dedup-safe via crm_telephony_calls (never double-ingests, and
 * never collides with the webhook). Self-gating — a tenant with no CallerDesk
 * integration is a no-op. Both tenants schedule it, so drive with
 * { all_projects: true }; also runs as an in-process tick (see server.ts).
 * Body: { all_projects?, project?, org_id?, lookback_hours? }.
 */
router.post('/pull-call-recordings', requireEdgeSecret, async (req, res) => {
  try {
    const body = (req.body ?? {}) as { all_projects?: boolean; project?: string; org_id?: string; lookback_hours?: number };
    const org_id = typeof body.org_id === 'string' ? body.org_id : undefined;
    const lookbackHours = Number.isFinite(body.lookback_hours) ? Number(body.lookback_hours) : undefined;
    const result = await runForRequestedProjects(body, () => reconcileCallRecordings({ org_id, lookbackHours }));
    res.json({ success: true, data: result });
  } catch (err: any) {
    logger.error(`[cron] pull-call-recordings crashed: ${err?.message || err}`);
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

export default router;
