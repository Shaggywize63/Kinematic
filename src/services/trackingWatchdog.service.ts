/**
 * Tracking watchdog — keeps live tracking alive without asking anyone to change a phone setting.
 *
 * Phones (Motorola/Xiaomi/Oppo/Android 12+) kill a background location service, and the app can't always
 * restart itself from the background. Android DOES let a high-priority FCM message start it again, so every
 * few minutes this finds reps who are CHECKED IN but whose last fix is stale and sends their phone a silent,
 * data-only `tracking_wakeup`. The app's FCM handler restarts LocationTrackingService (which sends an
 * immediate heartbeat); nothing is shown to the user and no notification row is written.
 *
 * iOS gets the same wake-up over APNs as a background push (`content-available: 1`). That is a WEAKER promise
 * than the Android one and should not be read as parity: iOS throttles background pushes as it sees fit and
 * will not deliver one at all to an app the user force-quit, so an iPhone can still go quiet. It is sent
 * because the alternative — what this service did until now — was to skip every iOS rep in silence. Until this
 * change the query filtered on `fcm_token` alone, so an iOS rep (whose token lives in `apns_token`) was never
 * even counted as checked, let alone woken, and nothing in the logs said so. `tokenless` in the result now
 * reports the checked-in reps we cannot reach by push at all, for the same reason.
 *
 * Deliberately conservative:
 *   - only checked-in, not checked-out reps (today, IST), active, reachable by push on either platform;
 *   - skips tenants that opted out of live tracking (Tata hardcoded, `disable_live_tracking` flag);
 *   - "stale" = no fix for one whole ping cadence plus [STALE_GRACE_MS], never less than [STALE_FLOOR_MS],
 *     so a healthy phone is not woken and a long configured cadence is still respected;
 *   - at most one wake-up per rep per [REWAKE_MS], and a bounded number per run.
 *
 * How long we wait before nudging is the whole ballgame, and it used to be far too long. See
 * [staleAfterMs] for why.
 */
import { supabaseAdmin } from '../lib/supabase';
import { messaging } from '../lib/firebase';
import { logger } from '../lib/logger';
import { isLiveTrackingDisabled } from '../lib/liveTracking';
import { classifyFcmError } from '../lib/fcmErrors';
import { sendApnsSilent, apnsEnabled } from '../lib/apns';
import { dbToday } from '../utils';

export const WAKEUP_KIND = 'tracking_wakeup';
const DEFAULT_CADENCE_S = 600;

/**
 * Never call a phone stale sooner than this, however short its cadence. Was 30 min, which made this the
 * binding constraint at every cadence an admin can choose (300s, 600s and 900s all resolved to 30 min
 * under the old `2 x cadence` rule), so configuring a faster cadence did nothing for recovery speed.
 */
const STALE_FLOOR_MS = 8 * 60_000;

/**
 * Slack on top of one cadence period before a quiet phone counts as stale. A healthy phone reports about
 * once per cadence, so "one period plus a few minutes" means roughly one missed ping — enough to ride out
 * a slow fix or a slow upload without waking anybody.
 */
const STALE_GRACE_MS = 5 * 60_000;

/** At most one wake-up per rep per this long. Was 30 min, which left five of six stale phones un-woken. */
export const REWAKE_MS = 10 * 60_000;
const MAX_PER_RUN = 200;

const lastWoken = new Map<string, number>();

/** Test helper. */
export function resetTrackingWatchdog(): void { lastWoken.clear(); }

/**
 * How long a rep may go without a fix before we nudge the phone.
 *
 * This number is the size of the hole a killed tracking service leaves in the day's travel. The old rule,
 * `max(30 min, 2 x cadence)`, meant a phone that stopped at 10:39 was not noticed until 11:09 and only
 * recovered on the next 5-minute tick — a 30-to-35 minute blind spot. Measured over 91 KOF shifts
 * (8-16 Dec 2026) that signature is unmistakable: the gap histogram decays to 39 gaps in the 21-26 min
 * band, then RISES to 48 and spikes to 155 in the 31-36 min band before collapsing to 6 above it. Those
 * 155 gaps are this function recovering, not reps driving, and at 40 km/h each one hides about 20 km of
 * road that the trail then crosses as a single straight chord.
 *
 * So: one cadence period (what a healthy phone actually takes) plus [STALE_GRACE_MS], floored at
 * [STALE_FLOOR_MS]. At KOF's effective 600s cadence that is 15 min rather than 30. The floor only binds
 * below a 3-minute cadence, which is deliberate — a flat 8 min at a 10-minute cadence would have called
 * two healthy intervals in five "stale" and roughly doubled every phone's GPS work.
 */
export function staleAfterMs(cadenceSeconds: number): number {
  return Math.max(STALE_FLOOR_MS, cadenceSeconds * 1000 + STALE_GRACE_MS);
}

function cadenceFrom(raw: unknown): number {
  if (typeof raw === 'number' && raw > 0) return raw;
  if (raw && typeof raw === 'object' && typeof (raw as any).value === 'number' && (raw as any).value > 0) return (raw as any).value;
  return DEFAULT_CADENCE_S;
}

export interface WatchdogResult {
  checked: number;
  stale: number;
  sent: number;
  /** Of `sent`, how many went to an iPhone over APNs rather than to Android over FCM. */
  sent_ios: number;
  failed: number;
  /** Checked-in, active reps with no usable push token on either platform — we cannot wake these at all. */
  tokenless: number;
  credential_error: boolean;
}

export async function runTrackingWatchdog(opts: { now?: number } = {}): Promise<WatchdogResult> {
  const now = opts.now ?? Date.now();
  const result: WatchdogResult = { checked: 0, stale: 0, sent: 0, sent_ios: 0, failed: 0, tokenless: 0, credential_error: false };
  if (!messaging && !apnsEnabled) return result; // neither transport is configured: nothing to wake anyone with

  // Reps checked in today and not checked out.
  const { data: att, error: attErr } = await supabaseAdmin
    .from('attendance')
    .select('user_id')
    .eq('date', dbToday())
    .not('checkin_at', 'is', null)
    .is('checkout_at', null)
    .limit(2000);
  if (attErr) { logger.warn(`[tracking-watchdog] attendance query failed: ${attErr.message}`); return result; }
  const userIds = Array.from(new Set(((att ?? []) as Array<{ user_id: string | null }>).map((a) => a.user_id).filter((x): x is string => !!x)));
  if (userIds.length === 0) return result;

  const { data: users, error: uErr } = await supabaseAdmin
    .from('users')
    .select('id, org_id, client_id, fcm_token, apns_token, last_location_updated_at')
    .in('id', userIds)
    .eq('is_active', true)
    .is('deleted_at', null);
  if (uErr) { logger.warn(`[tracking-watchdog] users query failed: ${uErr.message}`); return result; }
  const checkedIn = (users ?? []) as Array<{ id: string; org_id: string | null; client_id: string | null; fcm_token: string | null; apns_token: string | null; last_location_updated_at: string | null }>;
  // A rep is reachable only if we hold a token for a transport that is actually configured. Partitioning here
  // (rather than filtering in the query) is what lets `tokenless` be reported instead of silently dropped.
  const reps = checkedIn.filter((r) => (r.fcm_token && messaging) || (r.apns_token && apnsEnabled));
  result.tokenless = checkedIn.length - reps.length;
  result.checked = reps.length;
  if (reps.length === 0) {
    if (result.tokenless > 0) logger.warn(`[tracking-watchdog] ${result.tokenless} checked-in rep(s) have no usable push token`);
    return result;
  }

  // Each org's configured ping cadence.
  const orgIds = Array.from(new Set(reps.map((r) => r.org_id).filter((x): x is string => !!x)));
  const cadenceByOrg = new Map<string, number>();
  if (orgIds.length) {
    const { data: rows } = await supabaseAdmin.from('org_settings').select('org_id, value').eq('key', 'location_ping_interval_seconds').in('org_id', orgIds);
    for (const r of (rows ?? []) as Array<{ org_id: string; value: unknown }>) cadenceByOrg.set(r.org_id, cadenceFrom(r.value));
  }

  const disabledByClient = new Map<string, boolean>();
  for (const rep of reps) {
    if (result.sent >= MAX_PER_RUN) break;
    const viaFcm = !!rep.fcm_token && !!messaging;
    if (!viaFcm && !(rep.apns_token && apnsEnabled)) continue;

    if (rep.client_id) {
      if (!disabledByClient.has(rep.client_id)) disabledByClient.set(rep.client_id, await isLiveTrackingDisabled(rep.client_id));
      if (disabledByClient.get(rep.client_id)) continue;
    }

    const lastFix = rep.last_location_updated_at ? Date.parse(rep.last_location_updated_at) : 0;
    const cadence = (rep.org_id && cadenceByOrg.get(rep.org_id)) || DEFAULT_CADENCE_S;
    if (lastFix && now - lastFix < staleAfterMs(cadence)) continue;
    result.stale++;

    const prev = lastWoken.get(rep.id);
    if (prev && now - prev < REWAKE_MS) continue;
    lastWoken.set(rep.id, now);

    try {
      if (viaFcm) {
        await messaging!.send({
          token: rep.fcm_token as string,
          // DATA-ONLY + high priority: the only kind of push Android lets (re)start a foreground service from the
          // background. A short TTL: a wake-up that arrives hours later is pointless.
          data: { kind: WAKEUP_KIND },
          android: { priority: 'high', ttl: 10 * 60_000, collapseKey: WAKEUP_KIND },
        });
        result.sent++;
      } else {
        // iOS: a silent background push. sendApnsSilent resolves rather than throwing, so its failures are
        // handled here and never reach the catch below (which reads FCM error shapes).
        const r = await sendApnsSilent(rep.apns_token as string, { kind: WAKEUP_KIND }, { collapseId: WAKEUP_KIND });
        if (r.ok) {
          result.sent++;
          result.sent_ios++;
        } else {
          result.failed++;
          if (r.unregistered) {
            // The app is gone from this device; stop trying. Clears only apns_token, so an Android token the
            // same person may pick up later is untouched.
            await supabaseAdmin.from('users').update({ apns_token: null }).eq('id', rep.id);
          } else {
            logger.warn(`[tracking-watchdog] iOS wake-up to ${rep.id} failed: ${r.status} ${r.reason || ''}`.trim());
          }
        }
      }
    } catch (err: any) {
      result.failed++;
      const msg = String(err?.errorInfo?.code || err?.message || err);
      const failure = classifyFcmError(err);
      if (failure === 'credential') {
        // Our own credential is rejected: every send will fail. Stop; the push dispatcher already logs this loudly.
        result.credential_error = true;
        break;
      }
      if (failure === 'dead-token') {
        await supabaseAdmin.from('users').update({ fcm_token: null }).eq('id', rep.id);
      } else {
        logger.warn(`[tracking-watchdog] wake-up to ${rep.id} failed: ${msg}`);
      }
    }
  }

  if (result.sent > 0) {
    logger.info(
      `[tracking-watchdog] woke ${result.sent} stale phone(s) (checked ${result.checked}, stale ${result.stale}`
      + `${result.sent_ios ? `, ios ${result.sent_ios}` : ''}${result.tokenless ? `, unreachable ${result.tokenless}` : ''})`
    );
  } else if (result.tokenless > 0 && result.stale > 0) {
    logger.warn(`[tracking-watchdog] ${result.tokenless} stale-eligible rep(s) have no usable push token`);
  }
  return result;
}
