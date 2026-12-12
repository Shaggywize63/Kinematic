/**
 * The Live Trailing map froze on Harisha (Rajkamal): 2,471 heartbeats in one day, 169 distinct seconds,
 * 24 distinct coordinates — the same fix stored 10+ times a second by an old Android build. The trail
 * endpoint now collapses those repeats (the same rule as the write-side heartbeat guard) so the map and
 * the CSV get real pings.
 */
jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock } = require('./helpers/supabaseMock');
  const m = createSupabaseMock();
  (global as any).__supa = m;
  return { supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});

import { collapseDuplicatePings, dropUntrustworthyPings, isUntrustworthyFix, summarizeTrail, TRAIL_ACCURACY_LIMIT_M } from '../src/lib/trailThin';
import { getUserLocationTrail } from '../src/controllers/location-trail.controller';

const supa = () => (global as any).__supa;

const T0 = Date.parse('2026-10-08T04:30:00.000Z');
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const hb = (sec: number, lat = 12.7296, lng = 75.9534, activity_type = 'HEARTBEAT') =>
  ({ lat, lng, captured_at: at(sec), activity_type, battery_percentage: 55 });

describe('collapseDuplicatePings', () => {
  it('collapses a burst of identical fixes in the same second to one', () => {
    const burst = Array.from({ length: 12 }, () => hb(0));
    expect(collapseDuplicatePings(burst)).toHaveLength(1);
  });

  it('keeps a stationary rep\'s next ping once the window has passed (one point per window)', () => {
    const rows = [hb(0), hb(5), hb(19), hb(21), hb(30), hb(45)];
    // anchor 0 -> 5/19 dropped -> 21 kept (new anchor) -> 30 dropped -> 45 kept (>= 20 s after 21)
    expect(collapseDuplicatePings(rows).map((r) => r.captured_at)).toEqual([at(0), at(21), at(45)]);
  });

  it('never drops a ping where the rep actually moved, even a second later', () => {
    const rows = [hb(0, 12.7296), hb(1, 12.7297), hb(2, 12.7298)];
    expect(collapseDuplicatePings(rows)).toHaveLength(3);
  });

  it('a duplicate interleaved with a move is judged against the last KEPT ping', () => {
    const rows = [hb(0, 1, 1), hb(1, 2, 2), hb(2, 2, 2), hb(3, 1, 1)];
    // (1,1) again at +3 s is not a repeat of the immediately preceding kept fix (2,2), so it stays.
    expect(collapseDuplicatePings(rows).map((r) => [r.lat, r.lng])).toEqual([[1, 1], [2, 2], [1, 1]]);
  });

  it('always keeps check-in / check-out / form-submit rows, even on the same coordinates as a heartbeat', () => {
    const rows = [hb(0), hb(1, 12.7296, 75.9534, 'CHECK_IN'), hb(2), hb(3, 12.7296, 75.9534, 'FORM_SUBMIT'), hb(4, 12.7296, 75.9534, 'CHECK_OUT')];
    expect(collapseDuplicatePings(rows).map((r) => r.activity_type)).toEqual(['HEARTBEAT', 'CHECK_IN', 'FORM_SUBMIT', 'CHECK_OUT']);
  });

  it('drops 0,0 ("no fix") and rows without coordinates', () => {
    const rows = [hb(0, 0, 0), hb(1, 0, 0, 'CHECK_IN'), { ...hb(2), lat: null }, { ...hb(3), lng: null }, hb(4)];
    const out = collapseDuplicatePings(rows);
    expect(out).toHaveLength(1);
    expect(out[0].captured_at).toBe(at(4));
  });

  it('keeps a real position on the equator or prime meridian (only exactly 0,0 is "no fix")', () => {
    expect(collapseDuplicatePings([hb(0, 0, 36.8), hb(40, 51.5, 0)])).toHaveLength(2);
  });

  it('keeps extra columns untouched and does not mutate its input', () => {
    const rows = [hb(0), hb(1)];
    const snapshot = JSON.stringify(rows);
    const out = collapseDuplicatePings(rows);
    expect(out[0]).toMatchObject({ battery_percentage: 55 });
    expect(JSON.stringify(rows)).toBe(snapshot);
  });

  it('reproduces the production shape: ~2.4k rows over 24 coordinates collapse to a handful per coordinate', () => {
    const rows: ReturnType<typeof hb>[] = [];
    // 30 minute-slots; each slot repeats one of 24 coordinates ~80x within a few seconds.
    for (let slot = 0; slot < 30; slot++) {
      const lat = 12.7 + (slot % 24) * 0.001;
      for (let k = 0; k < 80; k++) rows.push(hb(slot * 60 + Math.floor(k / 20), lat, 75.95));
    }
    expect(rows).toHaveLength(2400);
    const out = collapseDuplicatePings(rows);
    expect(out.length).toBe(30); // one per minute-slot: the burst inside a slot is under 20 s
  });

  it('handles an empty list', () => {
    expect(collapseDuplicatePings([])).toEqual([]);
  });
});

describe('dropUntrustworthyPings', () => {
  const row = (over: Record<string, unknown> = {}) => ({ lat: 12.73, lng: 75.95, captured_at: at(0), activity_type: 'HEARTBEAT', ...over });

  it('drops a client-reported mock/simulated GPS fix', () => {
    expect(isUntrustworthyFix(row({ is_mock: true }))).toBe(true);
    expect(dropUntrustworthyPings([row({ is_mock: true }), row()])).toHaveLength(1);
  });

  it('drops a server-flagged impossible-speed (teleport) fix', () => {
    expect(isUntrustworthyFix(row({ is_suspect: true }))).toBe(true);
    expect(dropUntrustworthyPings([row({ is_suspect: true }), row()])).toHaveLength(1);
  });

  it('drops a coarse fix whose accuracy radius exceeds the limit (the Phoolchand Kori case: 4-8 km fixes)', () => {
    expect(isUntrustworthyFix(row({ accuracy_m: 5633 }))).toBe(true);
    expect(isUntrustworthyFix(row({ accuracy_m: 8016 }))).toBe(true);
    const out = dropUntrustworthyPings([row({ accuracy_m: 5633 }), row({ accuracy_m: 20 }), row({ accuracy_m: 8016 })]);
    expect(out.map((r) => r.accuracy_m)).toEqual([20]);
  });

  it('keeps a precise fix and one exactly at the limit; only strictly-greater is dropped', () => {
    expect(isUntrustworthyFix(row({ accuracy_m: 20 }))).toBe(false);
    expect(isUntrustworthyFix(row({ accuracy_m: TRAIL_ACCURACY_LIMIT_M }))).toBe(false);
    expect(isUntrustworthyFix(row({ accuracy_m: TRAIL_ACCURACY_LIMIT_M + 0.1 }))).toBe(true);
  });

  it('keeps a fix with no reported accuracy (unknown is not untrustworthy — e.g. a check-in bookend)', () => {
    expect(isUntrustworthyFix(row({ activity_type: 'CHECK_IN' }))).toBe(false);
    expect(isUntrustworthyFix(row({ accuracy_m: null }))).toBe(false);
    expect(dropUntrustworthyPings([row(), row({ activity_type: 'CHECK_OUT' })])).toHaveLength(2);
  });

  it('does not mutate its input', () => {
    const rows = [row({ is_mock: true }), row()];
    const snapshot = JSON.stringify(rows);
    dropUntrustworthyPings(rows);
    expect(JSON.stringify(rows)).toBe(snapshot);
  });
});

describe('GET /users/:id/location-trail', () => {
  /** Calls the handler and resolves with the JSON body (asyncHandler doesn't return its promise). */
  const fetchTrail = () => new Promise<any>((resolve, reject) => {
    const res: any = { status: () => res, json: (b: unknown) => { resolve(b); return res; } };
    (getUserLocationTrail as any)(
      { user: { id: 'admin-1', org_id: 'org-1' }, params: { id: 'u-harisha' }, query: { date: '2026-10-08' } }, res, (e: unknown) => reject(e));
  });

  beforeEach(() => supa().reset());

  it('sends the dashboard the collapsed trail, not every stored duplicate', async () => {
    const stored = [
      ...Array.from({ length: 40 }, () => hb(0)),
      hb(1, 12.73, 75.96, 'CHECK_IN'),
      ...Array.from({ length: 40 }, () => hb(600, 12.74, 75.97)),
      hb(900, 0, 0),
    ];
    supa().setDefault('work_activity', { data: stored });
    const body = await fetchTrail();
    expect(body.success).toBe(true);
    expect(body.data.map((r: any) => [r.activity_type, r.lat, r.lng])).toEqual([
      ['HEARTBEAT', 12.7296, 75.9534],
      ['CHECK_IN', 12.73, 75.96],
      ['HEARTBEAT', 12.74, 75.97],
    ]);
  });

  it('drops mock / teleport / coarse-accuracy pings before drawing the trail', async () => {
    const stored = [
      hb(0, 12.73, 75.95, 'CHECK_IN'),                                   // kept (bookend, no accuracy)
      { ...hb(60, 19.11, 72.92), accuracy_m: 4631 },                     // dropped: coarse (~4.6 km)
      { ...hb(120, 18.90, 72.81), accuracy_m: 20 },                      // kept: precise
      { ...hb(180, 28.70, 77.10), is_mock: true, accuracy_m: 15 },       // dropped: mock GPS
      { ...hb(240, 1.00, 1.00), is_suspect: true, accuracy_m: 15 },      // dropped: teleport
    ];
    supa().setDefault('work_activity', { data: stored });
    const body = await fetchTrail();
    expect(body.success).toBe(true);
    expect(body.data.map((r: any) => [r.activity_type, r.lat, r.lng])).toEqual([
      ['CHECK_IN', 12.73, 75.95],
      ['HEARTBEAT', 18.90, 72.81],
    ]);
  });

  it('still scopes the query to the caller\'s org and the requested user', async () => {
    supa().setDefault('work_activity', { data: [] });
    await fetchTrail();
    const eqs = supa().chainsFor('work_activity')[0].eqs;
    expect(eqs).toMatchObject({ org_id: 'org-1', user_id: 'u-harisha' });
  });
});

describe('summarizeTrail — says WHY a trail came back empty', () => {
  it('reports coarse_location when every fix is a km-scale "approximate location" radius', () => {
    // The real Phoolchand Kori shape: a day of heartbeats, every one 4.6-5.2 km accurate.
    const rows = [
      { ...hb(0, 19.114, 72.927), accuracy_m: 4632 },
      { ...hb(600, 19.120, 72.930), accuracy_m: 5213 },
      { ...hb(1200, 19.100, 72.940), accuracy_m: 4890 },
    ];
    const { points, meta } = summarizeTrail(rows);
    expect(points).toHaveLength(0);
    expect(meta.empty_reason).toBe('coarse_location');
    expect(meta.total).toBe(3);
    expect(meta.kept).toBe(0);
    expect(meta.dropped.coarse).toBe(3);
    expect(meta.coarse_accuracy_m).toEqual({ min: 4632, max: 5213 });
    expect(meta.accuracy_limit_m).toBe(TRAIL_ACCURACY_LIMIT_M);
  });

  it('reports no_pings when the day has no rows at all', () => {
    const { points, meta } = summarizeTrail([]);
    expect(points).toHaveLength(0);
    expect(meta.empty_reason).toBe('no_pings');
    expect(meta.total).toBe(0);
    expect(meta.coarse_accuracy_m).toBeNull();
  });

  it('leaves empty_reason null when the trail has drawable points', () => {
    const rows = [
      { ...hb(0, 12.73, 75.95), accuracy_m: 20 },
      { ...hb(600, 12.74, 75.96), accuracy_m: 30 },
      { ...hb(1200, 19.11, 72.92), accuracy_m: 5000 }, // one coarse ping among good ones
    ];
    const { points, meta } = summarizeTrail(rows);
    expect(points).toHaveLength(2);
    expect(meta.empty_reason).toBeNull();
    expect(meta.kept).toBe(2);
    expect(meta.dropped.coarse).toBe(1);
    // Still reports the coarse spread, so the UI can warn about partial loss.
    expect(meta.coarse_accuracy_m).toEqual({ min: 5000, max: 5000 });
  });

  it('counts collapsed duplicates and "no fix" rows separately', () => {
    const rows = [...Array.from({ length: 40 }, () => hb(0)), hb(5, 0, 0)];
    const { points, meta } = summarizeTrail(rows);
    expect(points).toHaveLength(1);
    expect(meta.dropped.no_fix).toBe(1);
    expect(meta.dropped.duplicate).toBe(39);
    expect(meta.dropped.coarse).toBe(0);
    expect(meta.total).toBe(41);
  });

  it('reports mock_location when spoofed / teleport pings dominate', () => {
    const rows = [
      { ...hb(0, 28.70, 77.10), is_mock: true, accuracy_m: 10 },
      { ...hb(60, 28.71, 77.11), is_mock: true, accuracy_m: 10 },
      { ...hb(120, 1.0, 1.0), is_suspect: true, accuracy_m: 10 },
    ];
    const { meta } = summarizeTrail(rows);
    expect(meta.empty_reason).toBe('mock_location');
    expect(meta.dropped.mock).toBe(2);
    expect(meta.dropped.suspect).toBe(1);
  });

  it('draws exactly what the old two-stage tidy drew (no behaviour change to the trail itself)', () => {
    const rows = [
      hb(0, 12.73, 75.95, 'CHECK_IN'),
      { ...hb(60, 19.11, 72.92), accuracy_m: 4631 },
      { ...hb(120, 18.90, 72.81), accuracy_m: 20 },
      ...Array.from({ length: 10 }, () => ({ ...hb(130, 18.90, 72.81), accuracy_m: 20 })),
    ];
    expect(summarizeTrail(rows).points)
      .toEqual(collapseDuplicatePings(dropUntrustworthyPings(rows)));
  });

  it('does not mutate its input', () => {
    const rows = [{ ...hb(0, 19.11, 72.92), accuracy_m: 4632 }];
    const copy = JSON.parse(JSON.stringify(rows));
    summarizeTrail(rows);
    expect(rows).toEqual(copy);
  });
});

describe('GET /users/:id/location-trail — meta explains a blank map', () => {
  const fetchTrail = () => new Promise<any>((resolve, reject) => {
    const res: any = { status: () => res, json: (b: unknown) => { resolve(b); return res; } };
    (getUserLocationTrail as any)(
      { user: { id: 'admin-1', org_id: 'org-1' }, params: { id: 'u-phoolchand' }, query: { date: '2026-12-12' } }, res, (e: unknown) => reject(e));
  });

  beforeEach(() => supa().reset());

  it('returns data plus a meta naming the coarse-location cause', async () => {
    supa().setDefault('work_activity', { data: [
      { ...hb(0, 19.114, 72.927), accuracy_m: 4632 },
      { ...hb(600, 19.120, 72.930), accuracy_m: 5213 },
    ] });
    const body = await fetchTrail();
    expect(body.success).toBe(true);
    expect(body.data).toEqual([]);                       // nothing drawable, as before
    expect(body.meta.empty_reason).toBe('coarse_location');
    expect(body.meta.dropped.coarse).toBe(2);
    expect(body.meta.coarse_accuracy_m).toEqual({ min: 4632, max: 5213 });
  });

  it('keeps the data array shape for existing callers on a healthy trail', async () => {
    supa().setDefault('work_activity', { data: [
      { ...hb(0, 12.73, 75.95), accuracy_m: 20 },
      { ...hb(600, 12.74, 75.96), accuracy_m: 25 },
    ] });
    const body = await fetchTrail();
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.data).toHaveLength(2);
    expect(body.meta.empty_reason).toBeNull();
  });
});
