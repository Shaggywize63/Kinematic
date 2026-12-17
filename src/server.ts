import app from './app';
import { logger } from './lib/logger';
import { probeFirebaseCredential } from './lib/firebase';
import { loadDynamicProjects } from './lib/platformProjects';
import { runScheduledAutomations } from './services/crm/automations.service';
import { resumeWaitingFlowRuns } from './services/crm/flows.service';
import { runDueReportDigests } from './services/crm/reportSchedules.service';
import { runDailyBriefings } from './services/crm/ai/dailyBriefing.service';
import { runDailySummaries } from './services/clientDailySummary.service';
import { processDueBroadcastsAllProjects } from './services/crm/broadcast.service';
import { processDueEmailCampaignsAllProjects } from './services/crm/emailCampaign.service';
import { runAutoReplenishmentAllProjects } from './services/distribution/replenishment.service';
import { dispatchActivityReminders, dispatchUpcomingActivityReminders } from './services/crm/activityReminders.service';
import { dispatchFirstResponseSlaBreaches } from './services/crm/firstResponseSla.service';
import { runTrackingWatchdog } from './services/trackingWatchdog.service';
import { runAttendanceSweep } from './services/attendanceSweep.service';
import { dispatchPendingPushes } from './services/notifications.service';
import { runRouteDeviationScan } from './services/routeDeviation.service';
import { runMissedVisitScan, runStockExpiryScan, runLowStockScan, runTrackingPausedScan } from './services/alertScans.service';
import { dispatchInvoiceRenewalReminders } from './services/finance/recurringReminders.service';
import { runScheduledTasks, runProactiveNudges } from './services/crm/ai/kiniScheduler.service';
import { reconcileCallRecordings } from './services/crm/ai/callRecordingPull.service';
import { recomputeGhostRiskBatch } from './services/crm/ai/coldLeadRisk.service';
import { runPipelineAnomalySweep } from './services/crm/ai/pipelineAnomaly.service';
import { runDueSteps } from './services/crm/ai/outreachSequence.service';
import { runVoiceOfCustomerSweep } from './services/crm/ai/voiceOfCustomer.service';
import { sweepAbandonedPrequalSessions } from './services/crm/ai/leadPrequal.service';
import { runIndiamartPullAllProjects } from './services/crm/integrations/indiamartPull.service';
import { deactivateExpiredTrials } from './lib/clientAccess';
import { knownProjectKeys, runWithProject } from './lib/projects';
import { runPendingMigrations } from './lib/autoMigrate';

const PORT = parseInt(process.env.PORT || '3000', 10);

const server = app.listen(PORT, () => {
  logger.info(`🚀 Kinematic API running on port ${PORT}`);
  logger.info(`   Environment : ${process.env.NODE_ENV || 'development'}`);
  logger.info(`   Health      : http://localhost:${PORT}/health`);
  logger.info(`   API base    : http://localhost:${PORT}/api/v1`);
});

// Push health check. A revoked / wrong-project Firebase key still logs "initialized successfully" and
// then silently drops every Android push, so verify it with Google at boot and shout if it is rejected.
probeFirebaseCredential()
  .then((r) => {
    if (r.ok) logger.info('[firebase] service-account credential verified — Android push is available');
    else logger.error(`[firebase] Android push is DISABLED: ${r.reason}. Put a current service-account key for the Firebase project the Android app uses into FIREBASE_SERVICE_ACCOUNT.`);
  })
  .catch((e) => logger.warn(`[firebase] credential probe failed: ${e?.message ?? e}`));

// Apply any pending Kinematic DB migrations from inside the deployed backend
// (used when the AWS-side migration path is unavailable). Idempotent, Kinematic
// only, and a silent no-op in dev/CI. Never blocks or crashes boot.
runPendingMigrations().catch((e) =>
  logger.error(`[auto-migrate] unexpected error: ${e?.message ?? e}`),
);

// Hydrate the dynamic project registry with any client projects created by the
// onboarding provisioner. Non-fatal: a failure just means those tenants aren't
// reachable until the next successful load (env-configured projects are unaffected).
loadDynamicProjects()
  .then((n) => { if (n) logger.info(`[startup] hydrated ${n} runtime project(s)`); })
  .catch((e) => logger.warn(`[startup] dynamic project load failed: ${e?.message ?? e}`));

// Slowloris / hung-connection protection. headersTimeout slightly exceeds
// keepAliveTimeout per Node's recommendation; requestTimeout caps any single
// request including its body.
server.keepAliveTimeout = 65_000;
server.headersTimeout   = 70_000;
server.requestTimeout   = 30_000;
server.timeout          = 30_000;

// Time-based automation scheduler. In-process interval — the dedup ledger
// (crm_automation_event_log) makes it safe even if several instances tick at
// once. Toggle with CRM_AUTOMATION_SCHEDULER_ENABLED=false; tune the cadence
// with CRM_AUTOMATION_SCHEDULER_INTERVAL_SEC (default 900s).
if (String(process.env.CRM_AUTOMATION_SCHEDULER_ENABLED ?? 'true').toLowerCase() !== 'false') {
  const everyMs = Math.max(60, Number(process.env.CRM_AUTOMATION_SCHEDULER_INTERVAL_SEC ?? 900)) * 1000;
  setInterval(() => {
    runScheduledAutomations()
      .then((r) => { if (r.fired) logger.info(`[automations] scheduled run fired ${r.fired}/${r.checked}`); })
      .catch((e) => logger.warn(`[automations] scheduled run failed: ${e?.message ?? e}`));
    // Phase-2 flow delays: resume any waiting flow-run whose timer is up.
    // Default-project scoped in-process (Tata has no flow tables yet → no-op);
    // per-tenant resume is driven via POST /crm/flow-runs/resume with the
    // project header until a project-aware scheduler lands.
    resumeWaitingFlowRuns()
      .then((r) => { if (r.resumed) logger.info(`[flows] resumed ${r.resumed} waiting run(s)`); })
      .catch((e) => logger.warn(`[flows] resume run failed: ${e?.message ?? e}`));
  }, everyMs).unref();
  logger.info(`[automations] time-based scheduler enabled (every ${everyMs / 1000}s)`);
}

// Scheduled report digests. Hourly in-process tick — schedules are hour-grained
// (send_hour, UTC) so an hourly scan is sufficient. Each run rolls next_run_at
// forward, so overlapping ticks across instances at worst re-send one digest,
// never loop. Toggle with CRM_REPORT_DIGEST_SCHEDULER_ENABLED=false; tune with
// CRM_REPORT_DIGEST_INTERVAL_SEC (default 3600s).
if (String(process.env.CRM_REPORT_DIGEST_SCHEDULER_ENABLED ?? 'true').toLowerCase() !== 'false') {
  const everyMs = Math.max(60, Number(process.env.CRM_REPORT_DIGEST_INTERVAL_SEC ?? 3600)) * 1000;
  setInterval(() => {
    runDueReportDigests(25)
      .then((r) => { if (r.sent) logger.info(`[report-digests] sent ${r.sent}/${r.checked} due digests`); })
      .catch((e) => logger.warn(`[report-digests] scheduled run failed: ${e?.message ?? e}`));
  }, everyMs).unref();
  logger.info(`[report-digests] scheduler enabled (every ${everyMs / 1000}s)`);
}

// Daily home-summary briefing. Each rep's 9:00 AM (IST) "here's your leads +
// activity" push, whose tap opens lead-management Home (data.kind='crm_home').
// Fires at a configurable UTC hour:MINUTE — default 03:30 UTC = 09:00 IST. An
// hourly tick can't hit a :30 target, so we tick every 15 min and fire once in
// the window at/after the target (consecutive 15-min ticks land exactly one
// inside any 15-min window); the crm_daily_briefing_log dedup makes each rep's
// briefing once-per-day regardless of ticks, restarts, or multiple instances.
// Fans out across ALL tenant projects (Kinematic + Tata). Toggle with
// CRM_DAILY_BRIEFING_ENABLED=false; set the time with CRM_DAILY_BRIEFING_HOUR_UTC
// (0-23, default 3) and CRM_DAILY_BRIEFING_MINUTE_UTC (0-59, default 30).
if (String(process.env.CRM_DAILY_BRIEFING_ENABLED ?? 'true').toLowerCase() !== 'false') {
  const targetH = Math.min(23, Math.max(0, Number(process.env.CRM_DAILY_BRIEFING_HOUR_UTC ?? 3)));
  const targetM = Math.min(59, Math.max(0, Number(process.env.CRM_DAILY_BRIEFING_MINUTE_UTC ?? 30)));
  const TICK_MIN = 15;
  const hhmm = `${String(targetH).padStart(2, '0')}:${String(targetM).padStart(2, '0')}`;
  setInterval(() => {
    const now = new Date();
    const cur = now.getUTCHours() * 60 + now.getUTCMinutes();
    const target = targetH * 60 + targetM;
    if (cur < target || cur >= target + TICK_MIN) return;  // only the window at/after the target
    forEachProject('daily-briefing', () => runDailyBriefings(500))
      .catch((e) => logger.warn(`[daily-briefing] run failed: ${e?.message ?? e}`));
  }, TICK_MIN * 60 * 1000).unref();
  logger.info(`[daily-briefing] scheduler enabled (fires ~${hhmm} UTC ≈ 09:00 IST, all projects)`);
}

// 7 pm manager summary on WhatsApp, for clients that switched it on (Client Management → WhatsApp alerts). Same
// 15-minute window pattern as the briefing above; client_daily_summary_log makes it once per client per IST day
// across ticks, restarts and instances. Default 13:30 UTC = 19:00 IST. Projects with notifications switched off
// (Tata, by default) send nothing. Toggle with CLIENT_DAILY_SUMMARY_ENABLED=false; set the time with
// CLIENT_DAILY_SUMMARY_HOUR_UTC / CLIENT_DAILY_SUMMARY_MINUTE_UTC.
if (String(process.env.CLIENT_DAILY_SUMMARY_ENABLED ?? 'true').toLowerCase() !== 'false') {
  const targetH = Math.min(23, Math.max(0, Number(process.env.CLIENT_DAILY_SUMMARY_HOUR_UTC ?? 13)));
  const targetM = Math.min(59, Math.max(0, Number(process.env.CLIENT_DAILY_SUMMARY_MINUTE_UTC ?? 30)));
  const TICK_MIN = 15;
  const hhmm = `${String(targetH).padStart(2, '0')}:${String(targetM).padStart(2, '0')}`;
  setInterval(() => {
    const now = new Date();
    const cur = now.getUTCHours() * 60 + now.getUTCMinutes();
    const target = targetH * 60 + targetM;
    if (cur < target || cur >= target + TICK_MIN) return;
    forEachProject('client-daily-summary', () => runDailySummaries())
      .catch((e) => logger.warn(`[daily-summary] run failed: ${e?.message ?? e}`));
  }, TICK_MIN * 60 * 1000).unref();
  logger.info(`[daily-summary] scheduler enabled (fires ~${hhmm} UTC ≈ 19:00 IST, all projects)`);
}

// WhatsApp broadcast pacing. Short in-process tick that advances every in-flight
// / due campaign one throttled batch per project. The token bucket (anchored on
// last_batch_at) makes throughput converge to each campaign's throttle_per_min
// regardless of tick frequency or overlapping instances; the dashboard also
// polls /process while a campaign is open for smoother, live pacing. Toggle with
// CRM_BROADCAST_SCHEDULER_ENABLED=false; tune with CRM_BROADCAST_INTERVAL_SEC
// (default 60s).
if (String(process.env.CRM_BROADCAST_SCHEDULER_ENABLED ?? 'true').toLowerCase() !== 'false') {
  const everyMs = Math.max(15, Number(process.env.CRM_BROADCAST_INTERVAL_SEC ?? 60)) * 1000;
  setInterval(() => {
    processDueBroadcastsAllProjects()
      .then((r) => { if (r.sent) logger.info(`[broadcast] paced ${r.sent} message(s) across ${r.processed} campaign(s)`); })
      .catch((e) => logger.warn(`[broadcast] scheduler run failed: ${e?.message ?? e}`));
  }, everyMs).unref();
  logger.info(`[broadcast] pacing scheduler enabled (every ${everyMs / 1000}s)`);
}

// Email campaign pacing. Same shape as WhatsApp broadcasts — one throttled batch
// per in-flight campaign per tick (throttle_per_min emails/batch). Toggle with
// CRM_EMAIL_CAMPAIGN_SCHEDULER_ENABLED=false; tune with CRM_EMAIL_CAMPAIGN_INTERVAL_SEC.
if (String(process.env.CRM_EMAIL_CAMPAIGN_SCHEDULER_ENABLED ?? 'true').toLowerCase() !== 'false') {
  const everyMs = Math.max(15, Number(process.env.CRM_EMAIL_CAMPAIGN_INTERVAL_SEC ?? 60)) * 1000;
  setInterval(() => {
    processDueEmailCampaignsAllProjects()
      .then((r) => { if (r.sent) logger.info(`[email-campaign] paced ${r.sent} email(s) across ${r.processed} campaign(s)`); })
      .catch((e) => logger.warn(`[email-campaign] scheduler run failed: ${e?.message ?? e}`));
  }, everyMs).unref();
  logger.info(`[email-campaign] pacing scheduler enabled (every ${everyMs / 1000}s)`);
}

// Auto-mode replenishment agent. Hourly tick that fires once a day at the
// configured UTC hour: for every org whose replenishment agent autonomy is
// 'auto', draft the next distributor order from 30-day sell-out velocity, across
// all known projects. Idempotent — upsertDraftOrder refreshes the OPEN draft per
// distributor, so multiple ticks in the hour never duplicate; a no-op for every
// org still on 'suggest'/'approve', so nothing changes until an admin opts in.
// Toggle with DIST_AUTO_REPLENISHMENT_ENABLED=false; set the hour with
// DIST_AUTO_REPLENISHMENT_HOUR_UTC (0-23, default 2 ≈ 07:30 IST).
if (String(process.env.DIST_AUTO_REPLENISHMENT_ENABLED ?? 'true').toLowerCase() !== 'false') {
  const hour = Math.min(23, Math.max(0, Number(process.env.DIST_AUTO_REPLENISHMENT_HOUR_UTC ?? 2)));
  setInterval(() => {
    if (new Date().getUTCHours() !== hour) return;
    runAutoReplenishmentAllProjects()
      .then((r) => { if (r.drafts) logger.info(`[auto-replenishment] drafted ${r.drafts} order(s) for ${r.orgs} org(s) across ${r.projects} project(s)`); })
      .catch((e) => logger.warn(`[auto-replenishment] run failed: ${e?.message ?? e}`));
  }, 3600 * 1000).unref();
  logger.info(`[auto-replenishment] scheduler enabled (fires at ${hour}:00 UTC)`);
}

// Trial expiry → auto-deactivate. Hourly tick that fires once a day at the
// configured UTC hour: every client whose trial end_date has passed is flipped
// is_active=false across all projects, so the Client Management "Active" toggle
// turns off at trial expiry (the client-access gate already blocks those logins
// — this keeps the stored flag/toggle honest). Idempotent: only still-active
// clients are touched, so multiple ticks / instances never thrash. A new login
// after expiry is flipped lazily by checkClientAccess even before this tick runs.
// Toggle with CLIENT_TRIAL_SWEEP_ENABLED=false; set the hour with
// CLIENT_TRIAL_SWEEP_HOUR_UTC (0-23, default 2 ≈ 07:30 IST).
if (String(process.env.CLIENT_TRIAL_SWEEP_ENABLED ?? 'true').toLowerCase() !== 'false') {
  const hour = Math.min(23, Math.max(0, Number(process.env.CLIENT_TRIAL_SWEEP_HOUR_UTC ?? 2)));
  setInterval(() => {
    if (new Date().getUTCHours() !== hour) return;
    forEachProject('trial-sweep', async () => {
      const r = await deactivateExpiredTrials();
      if (r.deactivated) logger.info(`[trial-sweep] deactivated ${r.deactivated} expired-trial client(s)`);
    }).catch((e) => logger.warn(`[trial-sweep] run failed: ${e?.message ?? e}`));
  }, 3600 * 1000).unref();
  logger.info(`[trial-sweep] scheduler enabled (fires at ${hour}:00 UTC, all projects)`);
}

// Run a per-tenant job across every known Supabase project (Tata, Kinematic,
// and any runtime client projects). Best-effort per project — one tenant's
// failure never fails the others. Mirrors the cron endpoints' all_projects path
// so the in-process tick and a manual pg_cron call behave identically.
async function forEachProject<T>(label: string, fn: () => Promise<T>): Promise<void> {
  for (const key of knownProjectKeys()) {
    try {
      await runWithProject(key, fn);
    } catch (e: any) {
      logger.warn(`[${label}] project ${key} failed: ${e?.message ?? e}`);
    }
  }
}

// Push dispatch. Every-minute fan-out of unsent notifications rows → FCM/APNs,
// ACROSS ALL tenant projects. This is the loop that actually delivers pushes;
// the EventBridge → `dispatch-pushes` schedule only ever ran the DEFAULT (Tata)
// project, so Kinematic notifications showed in the in-app bell but never
// reached the phone. Idempotent on sent_at, so overlapping with the EventBridge
// call at most processes a row once. Toggle with CRM_PUSH_DISPATCH_ENABLED=false;
// tune with CRM_PUSH_DISPATCH_INTERVAL_SEC (default 60s).
if (String(process.env.CRM_PUSH_DISPATCH_ENABLED ?? 'true').toLowerCase() !== 'false') {
  const everyMs = Math.max(30, Number(process.env.CRM_PUSH_DISPATCH_INTERVAL_SEC ?? 60)) * 1000;
  setInterval(() => {
    forEachProject('push-dispatch', () => dispatchPendingPushes({ limit: 200 }))
      .catch((e) => logger.warn(`[push-dispatch] tick failed: ${e?.message ?? e}`));
  }, everyMs).unref();
  logger.info(`[push-dispatch] scheduler enabled (every ${everyMs / 1000}s, all projects)`);
}

// IndiaMART lead pull. Every 5 minutes, across all tenants: fetch new buyer
// enquiries from IndiaMART's Lead Manager Pull API and ingest them as CRM
// leads. The real-time path is the Push API webhook
// (/api/v1/integrations/webhook/indiamart/...); this is the backfill + safety
// net, because push only carries leads created after it was switched on and
// IndiaMART disables a push endpoint that fails to answer 200 for 48h.
//
// Safe to overlap with the /api/v1/cron/indiamart-pull endpoint: the service
// enforces IndiaMART's own 5-minute-per-key floor from a persisted timestamp
// and filters re-delivered leads on UNIQUE_QUERY_ID, so a double tick costs
// nothing. Integrations with no Pull API key stored (push-only) are skipped
// silently. Toggle with CRM_INDIAMART_PULL_ENABLED=false; tune with
// CRM_INDIAMART_PULL_INTERVAL_SEC (default 300s, floor 300s — going below it
// would get the customer's IndiaMART key blocked for 15 minutes).
if (String(process.env.CRM_INDIAMART_PULL_ENABLED ?? 'true').toLowerCase() !== 'false') {
  const everyMs = Math.max(300, Number(process.env.CRM_INDIAMART_PULL_INTERVAL_SEC ?? 300)) * 1000;
  setInterval(() => {
    runIndiamartPullAllProjects()
      .then((r) => {
        if (r.created || r.merged || r.errors) {
          logger.info(`[indiamart-pull] created ${r.created}, merged ${r.merged}, skipped ${r.skipped}, errors ${r.errors} across ${r.projects} project(s)`);
        }
      })
      .catch((e) => logger.warn(`[indiamart-pull] tick failed: ${e?.message ?? e}`));
  }, everyMs).unref();
  logger.info(`[indiamart-pull] scheduler enabled (every ${everyMs / 1000}s, all projects)`);
}

// Cold-lead / ghosting-risk sweep (Module 3). Pure-stats rescoring of up to
// `limit` open leads per tick, across all tenants — no LLM cost (see
// coldLeadRisk.service.ts). Also reachable via the
// /api/v1/cron/cold-lead-risk-sweep endpoint. Toggle with
// CRM_GHOST_RISK_SWEEP_ENABLED=false; tune with CRM_GHOST_RISK_SWEEP_INTERVAL_SEC
// (default 600s) and CRM_GHOST_RISK_SWEEP_LIMIT (leads per tick per project,
// default 300).
if (String(process.env.CRM_GHOST_RISK_SWEEP_ENABLED ?? 'true').toLowerCase() !== 'false') {
  const everyMs = Math.max(60, Number(process.env.CRM_GHOST_RISK_SWEEP_INTERVAL_SEC ?? 600)) * 1000;
  const limit = Math.max(1, Number(process.env.CRM_GHOST_RISK_SWEEP_LIMIT) || 300);
  setInterval(() => {
    forEachProject('ghost-risk-sweep', () => recomputeGhostRiskBatch({ limit }))
      .catch((e) => logger.warn(`[ghost-risk-sweep] tick failed: ${e?.message ?? e}`));
  }, everyMs).unref();
  logger.info(`[ghost-risk-sweep] scheduler enabled (every ${everyMs / 1000}s, ${limit}/tick, all projects)`);
}

// Pipeline anomaly detection (Module 7). Three pure-stats checks
// (lead_volume_drop, win_rate_drop, stage_bottleneck — see
// pipelineAnomaly.service.ts), each already bounded internally, run
// project-wide every tick. Also reachable via the
// /api/v1/cron/pipeline-anomaly-sweep endpoint. Toggle with
// CRM_PIPELINE_ANOMALY_SWEEP_ENABLED=false; tune with
// CRM_PIPELINE_ANOMALY_SWEEP_INTERVAL_SEC (default 1200s — this is an
// aggregate check, not per-record, so it doesn't need cold-lead-risk's
// tighter cadence).
if (String(process.env.CRM_PIPELINE_ANOMALY_SWEEP_ENABLED ?? 'true').toLowerCase() !== 'false') {
  const everyMs = Math.max(300, Number(process.env.CRM_PIPELINE_ANOMALY_SWEEP_INTERVAL_SEC ?? 1200)) * 1000;
  setInterval(() => {
    forEachProject('pipeline-anomaly-sweep', () => runPipelineAnomalySweep())
      .catch((e) => logger.warn(`[pipeline-anomaly-sweep] tick failed: ${e?.message ?? e}`));
  }, everyMs).unref();
  logger.info(`[pipeline-anomaly-sweep] scheduler enabled (every ${everyMs / 1000}s, all projects)`);
}

// AI-drafted outreach sequences (Module 8). Sends every due step
// (runDueSteps — see outreachSequence.service.ts) on an active sequence:
// an email via sendEmail(), or a crm_activities task for the rep. No LLM
// cost per tick — the sequence was drafted once, at creation time. Also
// reachable via /api/v1/cron/outreach-sequence-sweep. Toggle with
// CRM_OUTREACH_SWEEP_ENABLED=false; tune with
// CRM_OUTREACH_SWEEP_INTERVAL_SEC (default 300s — unlike the pipeline
// sweep this is time-sensitive: a step scheduled for "today" should go
// out within minutes, not sit for 20) and CRM_OUTREACH_SWEEP_LIMIT.
if (String(process.env.CRM_OUTREACH_SWEEP_ENABLED ?? 'true').toLowerCase() !== 'false') {
  const everyMs = Math.max(60, Number(process.env.CRM_OUTREACH_SWEEP_INTERVAL_SEC ?? 300)) * 1000;
  const limit = Math.max(1, Number(process.env.CRM_OUTREACH_SWEEP_LIMIT ?? 200));
  setInterval(() => {
    forEachProject('outreach-sequence-sweep', () => runDueSteps({ limit }))
      .catch((e) => logger.warn(`[outreach-sequence-sweep] tick failed: ${e?.message ?? e}`));
  }, everyMs).unref();
  logger.info(`[outreach-sequence-sweep] scheduler enabled (every ${everyMs / 1000}s, limit ${limit}, all projects)`);
}

// Voice-of-customer trend mining (Module 9). One LLM call per (org, client)
// pair with enough recent lead/activity text (see
// voiceOfCustomer.service.ts) re-mines a rolling window and inserts a fresh
// crm_voc_themes snapshot. Also reachable via
// /api/v1/cron/voice-of-customer-sweep. Toggle with
// CRM_VOC_SWEEP_ENABLED=false; tune with CRM_VOC_SWEEP_INTERVAL_SEC
// (default 21600s / 6h -- a 14-day rolling window doesn't need a tighter
// cadence than this, and it's the only Module-9+ sweep that spends an LLM
// call per org rather than running pure stats).
if (String(process.env.CRM_VOC_SWEEP_ENABLED ?? 'true').toLowerCase() !== 'false') {
  const everyMs = Math.max(300, Number(process.env.CRM_VOC_SWEEP_INTERVAL_SEC ?? 21_600)) * 1000;
  setInterval(() => {
    forEachProject('voice-of-customer-sweep', () => runVoiceOfCustomerSweep())
      .catch((e) => logger.warn(`[voice-of-customer-sweep] tick failed: ${e?.message ?? e}`));
  }, everyMs).unref();
  logger.info(`[voice-of-customer-sweep] scheduler enabled (every ${everyMs / 1000}s, all projects)`);
}

// Module 2 (conversational pre-qualification bot): marks WhatsApp pre-qual
// sessions 'abandoned' once nothing has been heard from the lead for 48h (see
// leadPrequal.service.ts). Also reachable via the
// /api/v1/cron/lead-prequal-abandon-sweep endpoint. Toggle with
// CRM_PREQUAL_ABANDON_SWEEP_ENABLED=false; tune with
// CRM_PREQUAL_ABANDON_SWEEP_INTERVAL_SEC (default 3600s — this only needs to
// run hourly, not every few minutes like the ghost-risk sweep) and
// CRM_PREQUAL_ABANDON_SWEEP_LIMIT (default 300).
if (String(process.env.CRM_PREQUAL_ABANDON_SWEEP_ENABLED ?? 'true').toLowerCase() !== 'false') {
  const everyMs = Math.max(60, Number(process.env.CRM_PREQUAL_ABANDON_SWEEP_INTERVAL_SEC ?? 3600)) * 1000;
  const limit = Math.max(1, Number(process.env.CRM_PREQUAL_ABANDON_SWEEP_LIMIT) || 300);
  setInterval(() => {
    forEachProject('prequal-abandon-sweep', () => sweepAbandonedPrequalSessions({ limit }))
      .catch((e) => logger.warn(`[prequal-abandon-sweep] tick failed: ${e?.message ?? e}`));
  }, everyMs).unref();
  logger.info(`[prequal-abandon-sweep] scheduler enabled (every ${everyMs / 1000}s, ${limit}/tick, all projects)`);
}

// Activity reminders. Frequent tick that turns scheduled CRM activities (call /
// meeting / task) that have just come due into notification rows; delivery is
// left to the dispatch-pushes cron. Idempotent via crm_activities.reminded_at,
// so overlapping ticks never double-remind. Runs across all tenants. Toggle with
// CRM_ACTIVITY_REMINDER_ENABLED=false; tune with CRM_ACTIVITY_REMINDER_INTERVAL_SEC
// (default 300s).
if (String(process.env.CRM_ACTIVITY_REMINDER_ENABLED ?? 'true').toLowerCase() !== 'false') {
  const everyMs = Math.max(60, Number(process.env.CRM_ACTIVITY_REMINDER_INTERVAL_SEC ?? 300)) * 1000;
  setInterval(() => {
    forEachProject('activity-reminders', async () => {
      const due = await dispatchActivityReminders({ limit: 200 });
      // Opt-in per client (crm_settings.config.activity_reminders): 1 week / 3 days / 1 day before the due date.
      await dispatchUpcomingActivityReminders();
      return due;
    })
      .catch((e) => logger.warn(`[activity-reminders] tick failed: ${e?.message ?? e}`));
  }, everyMs).unref();
  logger.info(`[activity-reminders] scheduler enabled (every ${everyMs / 1000}s)`);
}

// First-response SLA breaches. Opt-in per client (crm_settings.config.first_response_sla),
// so a tenant that hasn't configured it is never scanned. Idempotent via
// crm_leads.sla_breach_notified_at, so overlapping ticks never double-notify. Toggle with
// CRM_FIRST_RESPONSE_SLA_ENABLED=false; tune with CRM_FIRST_RESPONSE_SLA_INTERVAL_SEC
// (default 300s).
if (String(process.env.CRM_FIRST_RESPONSE_SLA_ENABLED ?? 'true').toLowerCase() !== 'false') {
  const everyMs = Math.max(60, Number(process.env.CRM_FIRST_RESPONSE_SLA_INTERVAL_SEC ?? 300)) * 1000;
  setInterval(() => {
    forEachProject('first-response-sla', () => dispatchFirstResponseSlaBreaches({ limit: 500 }))
      .catch((e) => logger.warn(`[first-response-sla] tick failed: ${e?.message ?? e}`));
  }, everyMs).unref();
  logger.info(`[first-response-sla] scheduler enabled (every ${everyMs / 1000}s)`);
}

// KINI scheduled reminders. Drains kini_scheduled_tasks whose run_at has passed —
// the reminders a rep sets from the Kini copilot via `kini_schedule_reminder` —
// into notification rows; delivery is left to the push-dispatch tick above. `once`
// tasks complete, daily/weekly advance to their next run. Idempotent and safe on
// empty. Runs across ALL tenant projects: without this tick the drainer was only
// reachable via the unused /cron/kini-scheduled route, which additionally ran the
// DEFAULT (Tata) project only — so Kini reminders set on the Kinematic tenant were
// never delivered at all. Toggle with KINI_SCHEDULED_ENABLED=false; tune with
// KINI_SCHEDULED_INTERVAL_SEC (default 60s).
if (String(process.env.KINI_SCHEDULED_ENABLED ?? 'true').toLowerCase() !== 'false') {
  const everyMs = Math.max(30, Number(process.env.KINI_SCHEDULED_INTERVAL_SEC ?? 60)) * 1000;
  setInterval(() => {
    forEachProject('kini-scheduled', () => runScheduledTasks(200))
      .catch((e) => logger.warn(`[kini-scheduled] tick failed: ${e?.message ?? e}`));
  }, everyMs).unref();
  logger.info(`[kini-scheduled] scheduler enabled (every ${everyMs / 1000}s, all projects)`);
}

// CallerDesk recording reconcile. Periodic tick that PULLs recent answered calls
// from the Call Report API (call_list_v2) for every call_recording integration
// using the CallerDesk provider, and runs each recording through the same
// transcribe → analyze pipeline as the in-app recorder / webhook (Sarvam → KINI
// → the lead's Conversations). This is the reliable path when CallerDesk doesn't
// PUSH the Call Report to the webhook. Idempotent + dedup-safe via
// crm_telephony_calls (never double-ingests, never collides with the webhook);
// self-gating — a tenant with no CallerDesk integration is a no-op. Runs across
// all tenant projects. Toggle with CALL_RECORDING_PULL_ENABLED=false; tune with
// CALL_RECORDING_PULL_INTERVAL_SEC (default 300s).
if (String(process.env.CALL_RECORDING_PULL_ENABLED ?? 'true').toLowerCase() !== 'false') {
  const everyMs = Math.max(120, Number(process.env.CALL_RECORDING_PULL_INTERVAL_SEC ?? 300)) * 1000;
  setInterval(() => {
    forEachProject('call-recording-pull', () => reconcileCallRecordings({}))
      .catch((e) => logger.warn(`[call-recording-pull] tick failed: ${e?.message ?? e}`));
  }, everyMs).unref();
  logger.info(`[call-recording-pull] scheduler enabled (every ${everyMs / 1000}s, all projects)`);
}

// KINI proactive nudges. Once a day at the configured UTC hour, per org (gated
// behind the kini_agentic_v2 flag), scan a few high-signal conditions — cold deals
// and reps with no check-in today — and push a concise nudge via the same
// notifications path. Bounded, idempotent (same-day dedup) and self-gating, across
// all tenant projects. Like the scheduled-reminders drainer it was previously only
// reachable via the unused /cron/kini-proactive route. Toggle with
// KINI_PROACTIVE_ENABLED=false; set the hour with KINI_PROACTIVE_HOUR_UTC (0-23,
// default 5 ≈ 10:30 IST).
if (String(process.env.KINI_PROACTIVE_ENABLED ?? 'true').toLowerCase() !== 'false') {
  const hour = Math.min(23, Math.max(0, Number(process.env.KINI_PROACTIVE_HOUR_UTC ?? 5)));
  setInterval(() => {
    if (new Date().getUTCHours() !== hour) return;
    forEachProject('kini-proactive', () => runProactiveNudges())
      .catch((e) => logger.warn(`[kini-proactive] tick failed: ${e?.message ?? e}`));
  }, 3600 * 1000).unref();
  logger.info(`[kini-proactive] scheduler enabled (fires at ${hour}:00 UTC, all projects)`);
}

// Tracking watchdog. Phones kill the background location service; every few minutes find reps who are
// checked in but have gone quiet and send their phone a silent data-only wake-up push so it restarts
// tracking itself - no one has to change a phone setting. Conservative (see the service). Across all
// tenant projects. Toggle with TRACKING_WATCHDOG_ENABLED=false; tune with TRACKING_WATCHDOG_INTERVAL_SEC
// (default 300s).
if (String(process.env.TRACKING_WATCHDOG_ENABLED ?? 'true').toLowerCase() !== 'false') {
  const everyMs = Math.max(60, Number(process.env.TRACKING_WATCHDOG_INTERVAL_SEC ?? 300)) * 1000;
  setInterval(() => {
    forEachProject('tracking-watchdog', () => runTrackingWatchdog())
      .catch((e) => logger.warn(`[tracking-watchdog] tick failed: ${e?.message ?? e}`));
  }, everyMs).unref();
  logger.info(`[tracking-watchdog] scheduler enabled (every ${everyMs / 1000}s)`);
}

// Tracking-paused manager alerts. The watchdog above silently wakes quiet phones; when a checked-in rep's
// phone STAYS paused past the floor (battery saver / app closed / no signal, but location not switched off),
// tell that client's own admins/managers so someone can follow up. Re-alerts at most once per 3h per rep
// (notifications-ledger dedup). Across all tenant projects. Toggle TRACKING_PAUSED_ALERT_ENABLED=false; tune
// TRACKING_PAUSED_ALERT_INTERVAL_SEC (default 900s).
if (String(process.env.TRACKING_PAUSED_ALERT_ENABLED ?? 'true').toLowerCase() !== 'false') {
  const everyMs = Math.max(300, Number(process.env.TRACKING_PAUSED_ALERT_INTERVAL_SEC ?? 900)) * 1000;
  setInterval(() => {
    forEachProject('tracking-paused', () => runTrackingPausedScan())
      .catch((e) => logger.warn(`[tracking-paused] tick failed: ${e?.message ?? e}`));
  }, everyMs).unref();
  logger.info(`[tracking-paused] alert scheduler enabled (every ${everyMs / 1000}s)`);
}

// Forgotten check-outs, and missing check-ins. Every few minutes, across all tenant projects: auto-check-out
// any shift still open when its IST day ended (stamped 12:00 AM IST); remind reps who are still checked in
// 10 hours after they started; and, for clients with shift rules configured, remind a field rep who has not
// checked in once shift-start + grace has passed. All steps are idempotent (conditional update /
// notifications ledger), so overlapping ticks or several instances are harmless. A client with real overnight
// shifts opts out per org with org_settings `attendance_auto_checkout` / `attendance_checkout_reminder` =
// false. Both reminder kinds (`checkout_reminder`, `checkin_reminder`) are also gated by the ordinary Client
// Management → Notifications catalog, off by default. Toggle the whole job with ATTENDANCE_SWEEP_ENABLED=false;
// tune with ATTENDANCE_SWEEP_INTERVAL_SEC (default 300s).
if (String(process.env.ATTENDANCE_SWEEP_ENABLED ?? 'true').toLowerCase() !== 'false') {
  const everyMs = Math.max(60, Number(process.env.ATTENDANCE_SWEEP_INTERVAL_SEC ?? 300)) * 1000;
  setInterval(() => {
    forEachProject('attendance-sweep', () => runAttendanceSweep())
      .catch((e) => logger.warn(`[attendance-sweep] tick failed: ${e?.message ?? e}`));
  }, everyMs).unref();
  logger.info(`[attendance-sweep] scheduler enabled (every ${everyMs / 1000}s: 10h check-out reminder, 12:00 AM IST auto-checkout, check-in reminder)`);
}

// Field-force route-deviation scan. Periodic tick that alerts supervisors about
// off-route check-ins for clients granted the route_deviation module. Idempotent
// (deviation_alerted_at dedup) and a no-op when no client carries the module.
// Toggle with FF_DEVIATION_SCAN_ENABLED=false; tune with
// FF_DEVIATION_SCAN_INTERVAL_SEC (default 1800s).
if (String(process.env.FF_DEVIATION_SCAN_ENABLED ?? 'true').toLowerCase() !== 'false') {
  const everyMs = Math.max(300, Number(process.env.FF_DEVIATION_SCAN_INTERVAL_SEC ?? 1800)) * 1000;
  setInterval(() => {
    forEachProject('route-deviation', () => runRouteDeviationScan({ lookbackHours: 24 }))
      .catch((e) => logger.warn(`[route-deviation] tick failed: ${e?.message ?? e}`));
  }, everyMs).unref();
  logger.info(`[route-deviation] scan scheduler enabled (every ${everyMs / 1000}s)`);
}

// Daily Field-Force + Supply-Chain alert scans. One hourly tick fires each scan
// once a day at its configured UTC hour (all idempotent + self-gating, so a
// missed or doubled hour never double-notifies):
//   - missed-visit  → end of the IST working day (default 16:00 UTC ≈ 21:30 IST)
//   - stock-expiry  → morning (default 04:00 UTC ≈ 09:30 IST)
//   - low-stock     → morning (default 04:00 UTC ≈ 09:30 IST)
// Toggle the whole block with ALERT_SCANS_ENABLED=false; set each hour with
// MISSED_VISIT_SCAN_HOUR_UTC / STOCK_EXPIRY_SCAN_HOUR_UTC / LOW_STOCK_SCAN_HOUR_UTC.
if (String(process.env.ALERT_SCANS_ENABLED ?? 'true').toLowerCase() !== 'false') {
  const hourOf = (v: unknown, dflt: number) => Math.min(23, Math.max(0, Number(v ?? dflt)));
  const missedHour = hourOf(process.env.MISSED_VISIT_SCAN_HOUR_UTC, 16);
  const expiryHour = hourOf(process.env.STOCK_EXPIRY_SCAN_HOUR_UTC, 4);
  const lowStockHour = hourOf(process.env.LOW_STOCK_SCAN_HOUR_UTC, 4);
  setInterval(() => {
    const h = new Date().getUTCHours();
    if (h === missedHour) {
      forEachProject('missed-visit', () => runMissedVisitScan({ lookbackDays: 1 }))
        .catch((e) => logger.warn(`[missed-visit] tick failed: ${e?.message ?? e}`));
    }
    if (h === expiryHour) {
      forEachProject('stock-expiry', () => runStockExpiryScan({ defaultAlertDays: 30 }))
        .catch((e) => logger.warn(`[stock-expiry] tick failed: ${e?.message ?? e}`));
    }
    if (h === lowStockHour) {
      forEachProject('low-stock', () => runLowStockScan())
        .catch((e) => logger.warn(`[low-stock] tick failed: ${e?.message ?? e}`));
    }
  }, 3600 * 1000).unref();
  logger.info(`[alert-scans] daily scanners enabled (missed-visit@${missedHour}:00, stock-expiry@${expiryHour}:00, low-stock@${lowStockHour}:00 UTC)`);
}

// Finance recurring-invoice reminders. Hourly tick that fires once a day at the
// configured UTC hour: for every tenant, remind the finance admin to raise the
// next recurring invoice whose next_invoice_date has arrived (bell + push +
// email). Idempotent (next_invoice_date rolls forward once reminded) and
// self-gating (tenants without finance tables are a no-op), so a missed or
// doubled hour never double-reminds. Toggle with FINANCE_INVOICE_REMINDER_ENABLED=false;
// set the hour with FINANCE_INVOICE_REMINDER_HOUR_UTC (0-23, default 3 ≈ 08:30 IST).
if (String(process.env.FINANCE_INVOICE_REMINDER_ENABLED ?? 'true').toLowerCase() !== 'false') {
  const hour = Math.min(23, Math.max(0, Number(process.env.FINANCE_INVOICE_REMINDER_HOUR_UTC ?? 3)));
  setInterval(() => {
    if (new Date().getUTCHours() !== hour) return;
    forEachProject('finance-invoice-reminders', () => dispatchInvoiceRenewalReminders({ limit: 200 }))
      .catch((e) => logger.warn(`[finance-reminders] tick failed: ${e?.message ?? e}`));
  }, 3600 * 1000).unref();
  logger.info(`[finance-reminders] scheduler enabled (fires at ${hour}:00 UTC ≈ 08:30 IST, all projects)`);
}

// Graceful shutdown
const shutdown = (signal: string) => {
  logger.info(`${signal} received — shutting down gracefully`);
  server.close(() => {
    logger.info('HTTP server closed');
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000);
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled rejection:', reason);
});

export default server;
// Deploy Kick: 2026-07-22 — force redeploy + boot marker for OAuth token debug
