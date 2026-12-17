/**
 * APNs sender: an alert push and a SILENT (background) push are two different
 * things to Apple, and getting the pairing wrong fails in ways that are either
 * invisible (rejected with BadPriority) or very visible (a watchdog wake-up
 * buzzing a rep's phone every few minutes). These pin the wire format.
 */
const captured: Array<{ headers: Record<string, any>; payload: string }> = [];
let nextStatus = 200;
let nextBody = '';

jest.mock('node:http2', () => ({
  connect: () => {
    const client: any = {
      on: () => client,
      close: () => undefined,
      request: (headers: Record<string, any>) => {
        const handlers: Record<string, Function[]> = {};
        const req: any = {
          on: (ev: string, cb: Function) => { (handlers[ev] = handlers[ev] || []).push(cb); return req; },
          setEncoding: () => req,
          end: (payload: string) => {
            captured.push({ headers, payload });
            setImmediate(() => {
              (handlers['response'] || []).forEach((cb) => cb({ ':status': nextStatus }));
              if (nextBody) (handlers['data'] || []).forEach((cb) => cb(nextBody));
              (handlers['end'] || []).forEach((cb) => cb());
            });
          },
        };
        return req;
      },
    };
    return client;
  },
}));

process.env.APNS_AUTH_KEY_P8 = 'dGVzdGtleQ==';
process.env.APNS_KEY_ID = 'KEYID12345';
process.env.APNS_TEAM_ID = 'TEAMID1234';
process.env.APNS_BUNDLE_ID = 'com.kinematic.app';
process.env.APNS_PRODUCTION = 'true';

// Required (not imported) so the env above is in place when the module reads it.
const { sendApns, sendApnsSilent } = require('../src/lib/apns');

beforeEach(() => { captured.length = 0; nextStatus = 200; nextBody = ''; });

describe('silent (background) APNs push', () => {
  it('is sent as a background push at priority 5 — Apple rejects priority 10 for these', async () => {
    const r = await sendApnsSilent('devicetoken123', { kind: 'tracking_wakeup' });
    expect(r.ok).toBe(true);
    expect(captured).toHaveLength(1);
    expect(captured[0].headers['apns-push-type']).toBe('background');
    expect(captured[0].headers['apns-priority']).toBe('5');
    expect(captured[0].headers[':path']).toBe('/3/device/devicetoken123');
    expect(captured[0].headers['apns-topic']).toBe('com.kinematic.app');
  });

  it('carries content-available and NOTHING else in aps: an alert or sound would make it visible', async () => {
    await sendApnsSilent('devicetoken123', { kind: 'tracking_wakeup' });
    const body = JSON.parse(captured[0].payload);
    expect(body.aps).toEqual({ 'content-available': 1 });
    expect(body.aps.alert).toBeUndefined();
    expect(body.aps.sound).toBeUndefined();
    expect(body.aps.badge).toBeUndefined();
  });

  it('puts the caller data alongside aps, so the app can read `kind`', async () => {
    await sendApnsSilent('devicetoken123', { kind: 'tracking_wakeup' });
    expect(JSON.parse(captured[0].payload).kind).toBe('tracking_wakeup');
  });

  it('expires: a wake-up that arrives an hour late is worse than useless', async () => {
    const before = Math.floor(Date.now() / 1000);
    await sendApnsSilent('devicetoken123', { kind: 'tracking_wakeup' });
    const exp = Number(captured[0].headers['apns-expiration']);
    expect(exp).toBeGreaterThanOrEqual(before + 10 * 60);
    expect(exp).toBeLessThanOrEqual(before + 10 * 60 + 5);
  });

  it('coalesces on request, so a backlog collapses to one wake-up', async () => {
    await sendApnsSilent('devicetoken123', { kind: 'tracking_wakeup' }, { collapseId: 'tracking_wakeup' });
    expect(captured[0].headers['apns-collapse-id']).toBe('tracking_wakeup');
  });

  it('omits the collapse header when none was asked for', async () => {
    await sendApnsSilent('devicetoken123', { kind: 'tracking_wakeup' });
    expect(captured[0].headers['apns-collapse-id']).toBeUndefined();
  });

  it('reports a gone device so the caller can retire the token', async () => {
    nextStatus = 410;
    nextBody = JSON.stringify({ reason: 'Unregistered' });
    const r = await sendApnsSilent('devicetoken123', { kind: 'tracking_wakeup' });
    expect(r).toMatchObject({ ok: false, unregistered: true, status: 410 });
  });

  it('a transient APNs failure is NOT reported as a gone device, so the token survives an outage', async () => {
    nextStatus = 503;
    nextBody = JSON.stringify({ reason: 'ServiceUnavailable' });
    const r = await sendApnsSilent('devicetoken123', { kind: 'tracking_wakeup' });
    expect(r).toMatchObject({ ok: false, unregistered: false, status: 503 });
  });
});

describe('alert APNs push is unchanged by the silent one', () => {
  it('still goes out as an alert at priority 10 with the branded sound', async () => {
    await sendApns('devicetoken123', { title: 'New lead', body: 'Assigned to you' });
    expect(captured[0].headers['apns-push-type']).toBe('alert');
    expect(captured[0].headers['apns-priority']).toBe('10');
    const body = JSON.parse(captured[0].payload);
    expect(body.aps.alert).toEqual({ title: 'New lead', body: 'Assigned to you' });
    expect(body.aps.sound).toBe('kinematic_notification.wav');
    expect(body.aps['content-available']).toBeUndefined();
  });
});
