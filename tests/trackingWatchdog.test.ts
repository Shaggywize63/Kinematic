/**
 * Tracking watchdog: wakes a checked-in rep's phone with a silent data-only push when its location has
 * gone stale, so tracking restarts without anyone changing a phone setting. It must be conservative: only
 * stale reps, only tenants that track, never spam, never a visible notification.
 */
const send = jest.fn();

jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock } = require('./helpers/supabaseMock');
  const m = createSupabaseMock();
  (global as any).__supa = m;
  return { supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});
jest.mock('../src/lib/firebase', () => ({ messaging: { send: (...a: unknown[]) => send(...a) }, default: {} }));
const sendApnsSilent = jest.fn();
let apnsOn = false;
jest.mock('../src/lib/apns', () => ({
  // A getter, not a value: `apnsEnabled` is read on each access by the service, so a test can
  // switch iOS push on and off the way the deployment's env does.
  get apnsEnabled() { return apnsOn; },
  sendApnsSilent: (...a: unknown[]) => sendApnsSilent(...a),
}));

import { runTrackingWatchdog, resetTrackingWatchdog, staleAfterMs, REWAKE_MS, WAKEUP_KIND } from '../src/services/trackingWatchdog.service';
import { clearClientFlagCache } from '../src/lib/clientFlags';
import { dbToday } from '../src/utils';

const supa = () => (global as any).__supa;
const NOW = Date.parse('2026-10-08T10:00:00Z');
const minsAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();
const rep = (id: string, o: Record<string, unknown> = {}) => ({
  id, org_id: 'org-1', client_id: 'client-rk', fcm_token: `token-${id}-xxxxxxxxxxxx`, last_location_updated_at: minsAgo(185), ...o,
});
/** An iPhone: its push token lives in apns_token and it has no FCM token at all. */
const iosRep = (id: string, o: Record<string, unknown> = {}) =>
  rep(id, { fcm_token: null, apns_token: `apns-${id}-xxxxxxxxxxxx`, ...o });
function seed(reps: Array<Record<string, any>>, opts: { cadence?: number; clientSettings?: Record<string, unknown> } = {}) {
  supa().setDefault('attendance', { data: reps.map((r) => ({ user_id: r.id })) });
  supa().setDefault('users', { data: reps });
  supa().setDefault('org_settings', { data: opts.cadence ? [{ org_id: 'org-1', value: opts.cadence }] : [] });
  supa().setDefault('clients', { data: { settings: opts.clientSettings ?? {} } });
}

beforeEach(() => {
  supa().reset(); send.mockReset(); send.mockResolvedValue('projects/p/messages/1');
  apnsOn = false;
  sendApnsSilent.mockReset(); sendApnsSilent.mockResolvedValue({ ok: true, unregistered: false, status: 200 });
  resetTrackingWatchdog(); clearClientFlagCache();
});

describe('tracking watchdog', () => {
  it('wakes a checked-in rep whose phone has been silent, with a silent data-only high-priority push', async () => {
    seed([rep('murthy')]); // silent for 185 min
    const r = await runTrackingWatchdog({ now: NOW });
    expect(r).toMatchObject({ checked: 1, stale: 1, sent: 1, failed: 0, credential_error: false });
    expect(send).toHaveBeenCalledTimes(1);
    const msg = send.mock.calls[0][0];
    expect(msg.token).toBe('token-murthy-xxxxxxxxxxxx');
    expect(msg.data).toEqual({ kind: WAKEUP_KIND });
    expect(msg.notification).toBeUndefined();               // nothing is shown to the user
    expect(msg.android).toMatchObject({ priority: 'high', collapseKey: WAKEUP_KIND });
    expect(msg.android.ttl).toBeLessThanOrEqual(15 * 60_000); // a late wake-up is pointless
  });

  it('only looks at reps checked in today and not checked out (IST date)', async () => {
    seed([rep('a')]);
    await runTrackingWatchdog({ now: NOW });
    const att = supa().chainsFor('attendance')[0];
    expect(att.eqs.date).toBe(dbToday());
    const has = (method: string, ...args: unknown[]) =>
      att.ops.some((o: any) => o.method === method && args.every((a, i) => o.args[i] === a));
    expect(has('not', 'checkin_at', 'is', null)).toBe(true);  // checked in
    expect(has('is', 'checkout_at', null)).toBe(true);        // not checked out
  });

  it('leaves a rep whose location is fresh alone', async () => {
    seed([rep('harisha', { last_location_updated_at: minsAgo(8) })]);
    const r = await runTrackingWatchdog({ now: NOW });
    expect(r).toMatchObject({ checked: 1, stale: 0, sent: 0 });
    expect(send).not.toHaveBeenCalled();
  });

  it('wakes a rep who has never sent a fix', async () => {
    seed([rep('new', { last_location_updated_at: null })]);
    expect((await runTrackingWatchdog({ now: NOW })).sent).toBe(1);
  });

  it('respects a long configured cadence: one period plus the grace, not a flat floor', async () => {
    seed([rep('slow', { last_location_updated_at: minsAgo(40) })], { cadence: 3600 }); // hourly pings: 40 min is normal
    expect((await runTrackingWatchdog({ now: NOW })).sent).toBe(0);
    resetTrackingWatchdog();
    seed([rep('slow', { last_location_updated_at: minsAgo(70) })], { cadence: 3600 }); // > 1 h 5 min: genuinely stale
    expect((await runTrackingWatchdog({ now: NOW })).sent).toBe(1);
  });

  it('wakes a quiet phone at 15 min on the default cadence, where the old 30-min floor waited twice as long', async () => {
    // The bug this replaced: a phone that stopped at 10:39 IST went unnoticed until 11:09 and only recovered
    // on the next 5-minute tick, hiding ~20 km of road behind one straight chord.
    seed([rep('quiet', { last_location_updated_at: minsAgo(16) })]); // no cadence row -> 600s default
    expect((await runTrackingWatchdog({ now: NOW })).sent).toBe(1);
    resetTrackingWatchdog();
    seed([rep('quiet', { last_location_updated_at: minsAgo(14) })]);
    expect((await runTrackingWatchdog({ now: NOW })).sent).toBe(0); // still inside one cadence + grace
  });

  it('never wakes the same rep twice inside the re-wake window, then wakes again after it', async () => {
    seed([rep('murthy')]);
    await runTrackingWatchdog({ now: NOW });
    await runTrackingWatchdog({ now: NOW + 5 * 60_000 });
    await runTrackingWatchdog({ now: NOW + REWAKE_MS - 1_000 });
    expect(send).toHaveBeenCalledTimes(1);
    await runTrackingWatchdog({ now: NOW + REWAKE_MS + 1_000 });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('skips tenants that opted out of live tracking (data flag and the hardcoded Tata id)', async () => {
    seed([rep('p1', { client_id: 'client-pasa' })], { clientSettings: { disable_live_tracking: true } });
    expect((await runTrackingWatchdog({ now: NOW })).sent).toBe(0);
    seed([rep('t1', { client_id: 'a1f67468-526e-4734-be3a-2cb132cc2804' })]);
    expect((await runTrackingWatchdog({ now: NOW })).sent).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('does nothing when nobody is checked in', async () => {
    supa().setDefault('attendance', { data: [] });
    const r = await runTrackingWatchdog({ now: NOW });
    expect(r).toMatchObject({ checked: 0, sent: 0 });
    expect(supa().chainsFor('users')).toHaveLength(0);
  });

  it('stops the whole run when Google rejects our credential (every send would fail)', async () => {
    seed([rep('a'), rep('b')]);
    send.mockRejectedValue(Object.assign(new Error('x'), { errorInfo: { code: 'app/invalid-credential' } }));
    const r = await runTrackingWatchdog({ now: NOW });
    expect(r).toMatchObject({ credential_error: true, failed: 1, sent: 0 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a sender-id mismatch stops the run like any credential problem and never clears a token', async () => {
    seed([rep('a'), rep('b')]);
    send.mockRejectedValue(Object.assign(new Error('x'), { errorInfo: { code: 'messaging/mismatched-credential' } }));
    const r = await runTrackingWatchdog({ now: NOW });
    expect(r).toMatchObject({ credential_error: true, failed: 1, sent: 0 });
    const clears = supa().chainsFor('users').flatMap((c: any) => c.ops.filter((o: any) => o.method === 'update' && o.args[0]?.fcm_token === null));
    expect(clears).toHaveLength(0);
  });

  it('keeps the token when a wake-up fails for a reason that is not the token (e.g. an outage)', async () => {
    seed([rep('a')]);
    send.mockRejectedValue(Object.assign(new Error('x'), { errorInfo: { code: 'messaging/server-unavailable' } }));
    await runTrackingWatchdog({ now: NOW });
    const clears = supa().chainsFor('users').flatMap((c: any) => c.ops.filter((o: any) => o.method === 'update' && o.args[0]?.fcm_token === null));
    expect(clears).toHaveLength(0);
  });

  it('clears the token of a phone that has uninstalled the app', async () => {
    seed([rep('gone')]);
    send.mockRejectedValue(Object.assign(new Error('x'), { errorInfo: { code: 'messaging/registration-token-not-registered' } }));
    await runTrackingWatchdog({ now: NOW });
    const clears = supa().chainsFor('users').flatMap((c: any) => c.ops.filter((o: any) => o.method === 'update' && o.args[0]?.fcm_token === null));
    expect(clears).toHaveLength(1);
  });

  it('stale threshold is one cadence period plus a 5-min grace, floored at 8 min', () => {
    expect(staleAfterMs(300)).toBe(10 * 60_000);   // 5 min cadence  -> 10 min
    expect(staleAfterMs(600)).toBe(15 * 60_000);   // 10 min default -> 15 min (was 30)
    expect(staleAfterMs(900)).toBe(20 * 60_000);   // 15 min cadence -> 20 min (was 30)
    expect(staleAfterMs(3600)).toBe(65 * 60_000);  // a long cadence is still respected
  });

  it('the floor catches a cadence so short that one period plus the grace would be under 8 min', () => {
    expect(staleAfterMs(30)).toBe(8 * 60_000);
    expect(staleAfterMs(120)).toBe(8 * 60_000);    // 2 min + 5 min grace = 7 min -> floored
    expect(staleAfterMs(180)).toBe(8 * 60_000);    // exactly 8 min: the floor stops binding here
    expect(staleAfterMs(240)).toBe(9 * 60_000);    // past it, the cadence leads again
  });

  it('re-wakes a phone that keeps dying every 10 min, not once every half hour', () => {
    // Five of six stale phones used to get nothing on a tick because they sat in the 30-min cooldown.
    expect(REWAKE_MS).toBe(10 * 60_000);
  });
});

/**
 * iOS reps were invisible to this service: the users query filtered on `fcm_token`, and an iPhone's token
 * lives in `apns_token`. They were not woken, not counted, and nothing in the logs said so.
 */
describe('tracking watchdog — iPhones', () => {
  it('wakes a stale iPhone over APNs (it used to skip every iOS rep in silence)', async () => {
    apnsOn = true;
    seed([iosRep('reddy')]);
    const r = await runTrackingWatchdog({ now: NOW });
    expect(r).toMatchObject({ checked: 1, stale: 1, sent: 1, sent_ios: 1, failed: 0, tokenless: 0 });
    expect(sendApnsSilent).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });

  it('sends the same wake-up kind the app listens for, coalesced', async () => {
    apnsOn = true;
    seed([iosRep('reddy')]);
    await runTrackingWatchdog({ now: NOW });
    expect(sendApnsSilent).toHaveBeenCalledWith(
      'apns-reddy-xxxxxxxxxxxx',
      { kind: WAKEUP_KIND },
      { collapseId: WAKEUP_KIND },
    );
  });

  it('reports an iPhone as unreachable, rather than woken, when APNs is not configured', async () => {
    apnsOn = false;
    seed([iosRep('reddy')]);
    const r = await runTrackingWatchdog({ now: NOW });
    expect(r).toMatchObject({ checked: 0, sent: 0, tokenless: 1 });
    expect(sendApnsSilent).not.toHaveBeenCalled();
  });

  it('prefers FCM for a rep holding both tokens: Android restarting the service is the stronger mechanism', async () => {
    apnsOn = true;
    seed([rep('both', { apns_token: 'apns-both-xxxxxxxxxxxx' })]);
    const r = await runTrackingWatchdog({ now: NOW });
    expect(r).toMatchObject({ sent: 1, sent_ios: 0 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(sendApnsSilent).not.toHaveBeenCalled();
  });

  it('retires an APNs token APNs says is gone — and only that column', async () => {
    apnsOn = true;
    seed([iosRep('gone')]);
    sendApnsSilent.mockResolvedValue({ ok: false, unregistered: true, status: 410, reason: 'Unregistered' });
    const r = await runTrackingWatchdog({ now: NOW });
    expect(r).toMatchObject({ sent: 0, failed: 1 });
    const updates = supa().chainsFor('users').flatMap((c: any) => c.ops.filter((o: any) => o.method === 'update'));
    expect(updates).toHaveLength(1);
    expect(updates[0].args[0]).toEqual({ apns_token: null });
  });

  it('keeps an APNs token through a transient failure, so an Apple outage does not unregister the fleet', async () => {
    apnsOn = true;
    seed([iosRep('a')]);
    sendApnsSilent.mockResolvedValue({ ok: false, unregistered: false, status: 503, reason: 'ServiceUnavailable' });
    const r = await runTrackingWatchdog({ now: NOW });
    expect(r).toMatchObject({ sent: 0, failed: 1, credential_error: false });
    const clears = supa().chainsFor('users').flatMap((c: any) => c.ops.filter((o: any) => o.method === 'update'));
    expect(clears).toHaveLength(0);
  });

  it('an APNs failure never stops the run the way a rejected Google credential does', async () => {
    apnsOn = true;
    seed([iosRep('a'), iosRep('b')]);
    sendApnsSilent.mockResolvedValue({ ok: false, unregistered: false, status: 503 });
    const r = await runTrackingWatchdog({ now: NOW });
    expect(r).toMatchObject({ failed: 2, credential_error: false });
    expect(sendApnsSilent).toHaveBeenCalledTimes(2);
  });

  it('counts a rep with no token on either platform as unreachable without inflating `checked`', async () => {
    apnsOn = true;
    seed([rep('android'), iosRep('iphone'), rep('nobody', { fcm_token: null, apns_token: null })]);
    const r = await runTrackingWatchdog({ now: NOW });
    expect(r).toMatchObject({ checked: 2, sent: 2, sent_ios: 1, tokenless: 1 });
  });

  it('still does nothing at all when neither transport is configured', async () => {
    apnsOn = false;
    seed([iosRep('a')]);
    const r = await runTrackingWatchdog({ now: NOW });
    expect(r.sent).toBe(0);
    expect(sendApnsSilent).not.toHaveBeenCalled();
  });
});
