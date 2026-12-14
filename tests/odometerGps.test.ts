/**
 * GPS beside each odometer photo — "Field executives must have an option to upload GPS photos for daily
 * travel verification with opening and closing kms" (Solar Seeds, Dec 2026).
 *
 * Two promises are pinned here:
 *   1. The coordinates are STORED whenever the device sends them, and DEMANDED only where the policy opts
 *      in with `odometer_gps_required` — so no other tenant's morning start starts failing.
 *   2. A tenant database that has not run migrations/expense_odometer_gps.sql still records the reading:
 *      the coordinates are stripped, never refused, because losing a location is far better than losing
 *      the day's travel.
 */
import { createSupabaseMock } from './helpers/supabaseMock';

jest.mock('../src/lib/supabase', () => {
  const { createSupabaseMock: make } = require('./helpers/supabaseMock');
  const m = make();
  return { __mock: m, supabaseAdmin: m.client, supabase: m.client, getUserClient: () => m.client };
});

import {
  coords, gpsRequired, startProblems, endProblems,
} from '../src/services/expenses/odometerTrip.service';
import {
  ODOMETER_GPS_KEYS, stripOdometerGps, _resetOdometerProbe,
} from '../src/services/expenses/vehicleAllowance';

const mock = (jest.requireMock('../src/lib/supabase') as { __mock: ReturnType<typeof createSupabaseMock> }).__mock;

const BIKE = { id: 'bike', label: 'Bike', rate_per_km: 4 };
const BASE = { vehicle_rates: [BIKE], odometer_daily_trip: true };
const PUNE = { lat: 18.52043, lng: 73.85674 };

beforeEach(() => { mock.reset(); _resetOdometerProbe(); });

describe('coords', () => {
  it('takes a real fix and keeps ~1 m of precision', () => {
    expect(coords(PUNE.lat, PUNE.lng)).toEqual({ lat: 18.52043, lng: 73.85674 });
    expect(coords('18.520431234', '73.856741234')).toEqual({ lat: 18.52043, lng: 73.85674 });
  });
  it('refuses a half-sent fix', () => {
    expect(coords(PUNE.lat, null)).toBeNull();
    expect(coords(null, PUNE.lng)).toBeNull();
    expect(coords(undefined, undefined)).toBeNull();
    expect(coords('', '')).toBeNull();
  });
  it('refuses (0, 0) — that is a phone with no fix, not the Gulf of Guinea', () => {
    expect(coords(0, 0)).toBeNull();
    expect(coords('0', '0')).toBeNull();
  });
  it('keeps a real zero on one axis only', () => {
    expect(coords(0, 73.85674)).toEqual({ lat: 0, lng: 73.85674 });
  });
  it('refuses an out-of-range value', () => {
    expect(coords(91, 73)).toBeNull();
    expect(coords(18, 181)).toBeNull();
    expect(coords(-90.1, 0)).toBeNull();
  });
  it('refuses something that is not a number at all', () => {
    expect(coords('here', 'there')).toBeNull();
    expect(coords(NaN, NaN)).toBeNull();
  });
});

describe('gpsRequired', () => {
  it('is off unless the policy explicitly turns it on', () => {
    expect(gpsRequired(undefined)).toBe(false);
    expect(gpsRequired(null)).toBe(false);
    expect(gpsRequired({})).toBe(false);
    expect(gpsRequired({ odometer_gps_required: false })).toBe(false);
    expect(gpsRequired({ odometer_gps_required: true })).toBe(true);
  });
});

describe('startProblems — the fix', () => {
  const start = { odometer_start: 10_000, vehicle_type: 'bike', start_photo_url: 'odo/a.jpg' };

  it('does not ask for a fix under a policy that has not opted in', () => {
    expect(startProblems(start, BASE)).toEqual([]);
  });

  it('asks for one when the policy requires it and the phone sent none', () => {
    const problems = startProblems(start, { ...BASE, odometer_gps_required: true });
    expect(problems.map((p) => p.code)).toEqual(['start_gps_missing']);
  });

  it('is satisfied by a real fix', () => {
    expect(startProblems(
      { ...start, start_lat: PUNE.lat, start_lng: PUNE.lng },
      { ...BASE, odometer_gps_required: true },
    )).toEqual([]);
  });

  it('is not satisfied by the (0, 0) a phone sends when it never got a fix', () => {
    const problems = startProblems(
      { ...start, start_lat: 0, start_lng: 0 },
      { ...BASE, odometer_gps_required: true },
    );
    expect(problems.map((p) => p.code)).toEqual(['start_gps_missing']);
  });

  it('reports the missing photo FIRST, so the rep is asked for one thing at a time', () => {
    const problems = startProblems(
      { odometer_start: 10_000, vehicle_type: 'bike' },
      { ...BASE, odometer_gps_required: true },
    );
    expect(problems.map((p) => p.code)).toEqual(['start_photo_missing', 'start_gps_missing']);
  });
});

describe('endProblems — the fix', () => {
  const end = { odometer_end: 10_120, end_photo_url: 'odo/b.jpg' };

  it('does not ask for a fix under a policy that has not opted in', () => {
    expect(endProblems(10_000, end, BASE)).toEqual([]);
  });

  it('asks for one when the policy requires it', () => {
    expect(endProblems(10_000, end, { ...BASE, odometer_gps_required: true }).map((p) => p.code))
      .toEqual(['end_gps_missing']);
  });

  it('is satisfied by a real fix', () => {
    expect(endProblems(10_000, { ...end, end_lat: PUNE.lat, end_lng: PUNE.lng }, { ...BASE, odometer_gps_required: true }))
      .toEqual([]);
  });

  it('still reports a reading that went backwards, fix or no fix', () => {
    const problems = endProblems(10_500, { ...end, end_lat: PUNE.lat, end_lng: PUNE.lng }, { ...BASE, odometer_gps_required: true });
    expect(problems.map((p) => p.code)).toEqual(['end_before_start']);
  });
});

describe('stripOdometerGps', () => {
  const line = {
    category: 'mileage', odometer_start: 10_000,
    odometer_start_lat: PUNE.lat, odometer_start_lng: PUNE.lng, odometer_start_at: '2026-12-14T03:30:00.000Z',
  };

  it('leaves the lines alone when the columns are there', async () => {
    mock.setDefault('expense_claim_items', { data: [], error: null });
    const out = await stripOdometerGps([line]);
    expect(out[0]).toEqual(line);
  });

  it('drops the coordinates — and keeps the reading — when the migration has not run', async () => {
    mock.setDefault('expense_claim_items', { data: null, error: { message: 'column expense_claim_items.odometer_start_lat does not exist', code: '42703' } });
    const [out] = await stripOdometerGps([line]);
    expect(out.odometer_start).toBe(10_000);
    for (const k of ODOMETER_GPS_KEYS) expect(out).not.toHaveProperty(k);
  });

  it('does not probe the database at all for lines that carry no coordinates', async () => {
    const plain = [{ category: 'meals', amount: 120 }];
    const out = await stripOdometerGps(plain);
    expect(out).toBe(plain);
    expect(mock.chainsFor('expense_claim_items')).toHaveLength(0);
  });
});
