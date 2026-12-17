/**
 * Distance travelled (services/travel.service.ts) — the PURE computation, driven with fixtures and injected
 * data fetchers, so no database is involved. Covers: trail legs, the straight-line fallback, no forms,
 * forms (legs between check-out and the next check-in), overlapping / out-of-order visits, an open shift,
 * a forgotten check-out, mock fixes, missing coordinates and the fetcher orchestration. Also pins that the
 * shared trail maths (expenses/trail.ts) still gives mileageFromTrail its old answer.
 */
import {
  buildDayTravel, computeDayTravel, getDayTravel, getDayTravelComputation, normalizeVisit, shiftWindow, OPEN_SHIFT_MAX_MS,
  type RawVisitRow, type TrailRow, type TravelAttendanceRow, type TravelFetchers,
} from '../src/services/travel.service';
import { haversineKm, sumTrailKm, MAX_SPEED_KMH } from '../src/services/expenses/trail';

const DATE = '2026-10-09';
const USER = '22222222-2222-4222-8222-222222222222';
const t = (hhmm: string, date = DATE) => new Date(Date.parse(`${date}T${hhmm}:00+05:30`)).toISOString();
const NOW_AFTER = Date.parse(`${DATE}T20:00:00+05:30`);

type Pt = [number, number];
const P = (k: number): Pt => [13.0 + 0.01 * k, 80.2];            // k hundredths of a degree north: ~1.11 km each
const kmBetween = (a: Pt, b: Pt) => haversineKm(a[0], a[1], b[0], b[1]);

const att = (over: Partial<TravelAttendanceRow> = {}): TravelAttendanceRow => ({
  id: 'att-1', status: 'checked_out',
  checkin_at: t('09:30'), checkout_at: t('18:00'),
  checkin_lat: 13.0, checkin_lng: 80.2, checkout_lat: 13.0, checkout_lng: 80.2,
  ...over,
});
const fix = (hhmm: string, p: Pt, extra: Partial<TrailRow> = {}): TrailRow => ({ lat: p[0], lng: p[1], captured_at: t(hhmm), ...extra });
const form = (id: string, inHm: string, outHm: string, inPt: Pt, outPt: Pt, extra: Record<string, any> = {}): RawVisitRow => ({
  source: 'form',
  row: {
    id, check_in_at: t(inHm), check_out_at: t(outHm),
    check_in_gps: `${inPt[0]},${inPt[1]}`, check_out_gps: `${outPt[0]},${outPt[1]}`,
    builder_forms: { title: 'Customer Visit' }, ...extra,
  },
});

const run = (over: { attendance?: TravelAttendanceRow | null; visits?: RawVisitRow[]; trail?: TrailRow[]; nowMs?: number; minHaltMinutes?: number } = {}) =>
  buildDayTravel({
    date: DATE, userId: USER,
    attendance: over.attendance === undefined ? att() : over.attendance,
    visits: over.visits ?? [], trail: over.trail ?? [], nowMs: over.nowMs ?? NOW_AFTER,
    minHaltMinutes: over.minHaltMinutes,
  });

describe('no attendance', () => {
  it('is an empty result, not an error', () => {
    expect(run({ attendance: null })).toEqual({
      date: DATE, user_id: USER, attendance_id: null, started_at: null, ended_at: null, in_progress: false,
      total_km: 0, method: 'none', legs: [], stops: [], halts: [], points_used: 0, points_excluded: 0,
    });
  });

  it('a row with no check-in (leave / absent placeholder) is zero travel but keeps its id', () => {
    const r = run({ attendance: att({ id: 'att-leave', checkin_at: null, checkout_at: null, status: 'on_leave' }), trail: [fix('10:00', P(1))] });
    expect(r).toMatchObject({ attendance_id: 'att-leave', started_at: null, ended_at: null, total_km: 0, method: 'none', legs: [], stops: [] });
  });

  it('a check-out before the check-in is unusable: zero travel', () => {
    const r = run({ attendance: att({ checkin_at: t('12:00'), checkout_at: t('09:00') }) });
    expect(r).toMatchObject({ total_km: 0, method: 'none', legs: [] });
  });
});

describe('no forms: one leg, check-in -> check-out', () => {
  it('sums the GPS trail between the two punches', () => {
    const r = run({
      attendance: att({ checkout_at: t('10:10'), checkout_lat: P(4)[0], checkout_lng: P(4)[1] }),
      trail: [fix('09:40', P(1)), fix('09:50', P(2)), fix('10:00', P(3))],
    });
    expect(r.legs).toHaveLength(1);
    expect(r.method).toBe('gps_trail');
    expect(r.legs[0]).toMatchObject({
      index: 0, method: 'gps_trail',
      from: { kind: 'checkin', label: 'Check-in', lat: 13.0, lng: 80.2, at: t('09:30') },
      to: { kind: 'checkout', label: 'Check-out', lat: P(4)[0], lng: P(4)[1], at: t('10:10') },
    });
    expect(Math.abs(r.total_km - kmBetween(P(0), P(4)))).toBeLessThan(0.011);
    expect(r.total_km).toBe(r.legs[0].km);
    expect(r).toMatchObject({ attendance_id: 'att-1', started_at: t('09:30'), ended_at: t('10:10'), in_progress: false, points_used: 3, points_excluded: 0, stops: [] });
  });

  it('falls back to the straight line when there is no trail', () => {
    const r = run({ attendance: att({ checkout_at: t('10:10'), checkout_lat: P(4)[0], checkout_lng: P(4)[1] }) });
    expect(r.method).toBe('straight_line');
    expect(r.legs[0].method).toBe('straight_line');
    expect(r.total_km).toBe(Math.round(kmBetween(P(0), P(4)) * 100) / 100);
  });

  it('a single fix is not a trail: straight line', () => {
    const r = run({ attendance: att({ checkout_at: t('10:10'), checkout_lat: P(4)[0], checkout_lng: P(4)[1] }), trail: [fix('09:50', P(2))] });
    expect(r.method).toBe('straight_line');
    expect(r.points_used).toBe(1);
  });

  it('counts the polyline across long gaps between real fixes (plausible speed), not just the anchors', () => {
    const r = run({
      attendance: att({ checkout_at: t('10:50'), checkout_lat: P(4)[0], checkout_lng: P(4)[1] }),
      trail: [fix('09:55', P(1)), fix('10:20', P(2))],       // 25-minute gaps — a sparse trail, not a lost one
    });
    // Two real fixes at plausible speed: the report rides the trail (check-in -> P1 -> P2 -> check-out),
    // which for these collinear points equals the P0 -> P4 distance. (The old rule dropped every >15-min
    // hop and fell back to the straight line; the expense-mileage path still does — see trail.ts.)
    expect(r.method).toBe('gps_trail');
    expect(r.total_km).toBe(Math.round(kmBetween(P(0), P(4)) * 100) / 100);
  });

  it('a sparse trail (a few close fixes + a far loop with long gaps) counts the whole polyline, not ~0 km', () => {
    // Regression for the real client day: 11 fixes over ~11 h. A couple of fixes near the start are
    // minutes apart (tiny segments the old 15-min-gap rule DID count); the loop fixes are ~1 h apart
    // (segments the old rule DROPPED). The old code summed only the tiny segments -> ~0.01 km while the
    // map drew the whole loop. Now every plausible hop counts, so the number matches the drawn route.
    const CI: Pt = [22.6955, 88.3937];
    const CO: Pt = [22.6920, 88.3959];                       // check-out near the check-in (it is a loop)
    const loop: Array<[string, Pt]> = [
      ['10:02', [22.6956, 88.3938]],                         // clustered near the start — small gaps, metres apart
      ['10:05', [22.6957, 88.3938]],
      ['11:30', [22.7200, 88.4000]],                         // ~1 h gaps from here — the "lost trail" the old rule dropped
      ['13:00', [22.7400, 88.4010]],
      ['15:00', [22.7250, 88.3960]],
      ['18:00', [22.7010, 88.3945]],
    ];
    const r = run({
      attendance: att({
        checkin_at: t('10:00'), checkout_at: t('21:00'),
        checkin_lat: CI[0], checkin_lng: CI[1], checkout_lat: CO[0], checkout_lng: CO[1],
      }),
      trail: loop.map(([hm, p]) => fix(hm, p)),
    });
    const ordered: Pt[] = [CI, ...loop.map(([, p]) => p), CO];
    const polyline = ordered.slice(1).reduce((s, p, i) => s + kmBetween(ordered[i], p), 0);
    expect(r.legs).toHaveLength(1);
    expect(r.method).toBe('gps_trail');
    expect(Math.abs(r.total_km - polyline)).toBeLessThan(0.05);   // the drawn route's length...
    expect(r.total_km).toBeGreaterThan(5);                        // ...not the old ~0.01 km
    expect(r.total_km).toBeGreaterThan(kmBetween(CI, CO) * 3);    // and far beyond the check-in/out straight line
  });

  it('is 0 km / none when a coordinate is missing and the trail cannot help', () => {
    const r = run({ attendance: att({ checkin_lat: null, checkin_lng: null, checkout_at: t('10:10') }) });
    expect(r).toMatchObject({ total_km: 0, method: 'none' });
    expect(r.legs).toHaveLength(1);
    expect(r.legs[0]).toMatchObject({ km: 0, method: 'none', from: { lat: null, lng: null } });
  });

  it('(0, 0) is the apps\' "no fix" placeholder: treated as a missing coordinate', () => {
    const r = run({ attendance: att({ checkin_lat: 0, checkin_lng: 0, checkout_at: t('10:10') }) });
    expect(r.method).toBe('none');
  });

  it('uses the trail with one anchor missing (the other anchor and the fixes still carry it)', () => {
    const r = run({
      attendance: att({ checkin_lat: null, checkin_lng: null, checkout_at: t('10:10'), checkout_lat: P(4)[0], checkout_lng: P(4)[1] }),
      trail: [fix('09:40', P(1)), fix('09:50', P(2)), fix('10:00', P(3))],
    });
    expect(r.method).toBe('gps_trail');
    expect(Math.abs(r.total_km - kmBetween(P(1), P(4)))).toBeLessThan(0.011);
  });

  it('skips mock / suspect fixes and reports them', () => {
    const r = run({
      attendance: att({ checkout_at: t('10:10'), checkout_lat: P(4)[0], checkout_lng: P(4)[1] }),
      trail: [fix('09:40', P(1)), fix('09:45', [14.5, 80.2], { is_mock: true }), fix('09:50', P(2)), fix('09:55', [14.5, 80.2], { is_suspect: true }), fix('10:00', P(3))],
    });
    expect(r.method).toBe('gps_trail');
    expect(Math.abs(r.total_km - kmBetween(P(0), P(4)))).toBeLessThan(0.011);
    expect(r.points_used).toBe(3);
    expect(r.points_excluded).toBe(2);
  });

  it('drops a teleport hop (> 150 km/h) instead of adding it', () => {
    const r = run({
      attendance: att({ checkout_at: t('10:20'), checkout_lat: P(2)[0], checkout_lng: P(2)[1] }),
      // 09:40 P1, 09:45 a point 20 km north in 5 min (240 km/h), 09:50 back at P2
      trail: [fix('09:40', P(1)), fix('09:45', [13.2, 80.2]), fix('09:50', P(2))],
    });
    expect(r.total_km).toBeLessThan(5);
  });

  it('ignores fixes outside the shift', () => {
    const r = run({
      attendance: att({ checkout_at: t('10:10'), checkout_lat: P(4)[0], checkout_lng: P(4)[1] }),
      trail: [fix('08:00', [20, 70]), fix('09:40', P(1)), fix('09:50', P(2)), fix('10:00', P(3)), fix('11:00', [20, 70])],
    });
    expect(Math.abs(r.total_km - kmBetween(P(0), P(4)))).toBeLessThan(0.011);
    expect(r.points_used).toBe(3);
  });
});

describe('with forms: travel is the legs between visits, not the visits', () => {
  const visits = [
    form('f1', '10:00', '10:20', P(3), P(3)),
    form('f2', '11:00', '11:15', P(6), P(6), { builder_forms: { title: 'Dealer Visit' } }),
  ];
  const trail = [
    fix('09:40', P(1)), fix('09:50', P(2)),
    fix('10:10', P(3)),                                         // inside visit 1: belongs to no leg
    fix('10:30', P(4)), fix('10:40', P(5)), fix('10:50', [13.055, 80.2]),
    fix('11:25', P(7)), fix('11:35', P(8)), fix('11:45', [13.085, 80.2]),
  ];
  const closing = { checkout_at: t('12:00'), checkout_lat: P(9)[0], checkout_lng: P(9)[1] };

  it('makes legs checkin->f1, f1->f2, f2->checkout and lists the stops', () => {
    const r = run({ attendance: att(closing), visits, trail });
    expect(r.legs.map((l) => [l.from.kind, l.to.kind])).toEqual([['checkin', 'form_checkin'], ['form_checkout', 'form_checkin'], ['form_checkout', 'checkout']]);
    expect(r.legs.map((l) => l.index)).toEqual([0, 1, 2]);
    expect(r.legs.map((l) => l.method)).toEqual(['gps_trail', 'gps_trail', 'gps_trail']);
    expect(r.legs[0].to).toMatchObject({ label: 'Customer Visit', at: t('10:00') });
    expect(r.legs[1].from).toMatchObject({ label: 'Customer Visit', at: t('10:20') });
    expect(r.legs[1].to).toMatchObject({ label: 'Dealer Visit', at: t('11:00') });
    expect(r.legs[2].from).toMatchObject({ label: 'Dealer Visit', at: t('11:15') });
    expect(r.method).toBe('gps_trail');
    // 3 legs of ~3.34 km each = the whole 0 -> 9 hundredths-of-a-degree run, with the time spent AT forms not counted.
    for (const l of r.legs) expect(Math.abs(l.km - kmBetween(P(0), P(3)))).toBeLessThan(0.011);
    expect(r.total_km).toBe(Math.round(r.legs.reduce((s, l) => s + l.km, 0) * 100) / 100);
    expect(r.stops).toEqual([
      { submission_id: 'f1', label: 'Customer Visit', customer_name: null, check_in_at: t('10:00'), check_out_at: t('10:20'), minutes: 20, lat: P(3)[0], lng: P(3)[1] },
      { submission_id: 'f2', label: 'Dealer Visit', customer_name: null, check_in_at: t('11:00'), check_out_at: t('11:15'), minutes: 15, lat: P(6)[0], lng: P(6)[1] },
    ]);
    // 8 fixes lie inside legs; the one during visit 1 is in no leg.
    expect(r.points_used).toBe(8);
  });

  it('the straight-line fallback works leg by leg', () => {
    const r = run({ attendance: att(closing), visits });
    expect(r.legs.map((l) => l.method)).toEqual(['straight_line', 'straight_line', 'straight_line']);
    expect(r.method).toBe('straight_line');
    expect(Math.abs(r.total_km - kmBetween(P(0), P(9)))).toBeLessThan(0.03);
  });

  it('reports `mixed` when some legs ride the trail and some fall back', () => {
    const r = run({ attendance: att(closing), visits, trail: [fix('09:40', P(1)), fix('09:50', P(2))] });
    expect(r.legs.map((l) => l.method)).toEqual(['gps_trail', 'straight_line', 'straight_line']);
    expect(r.method).toBe('mixed');
  });

  it('does not depend on the order the visits arrive in', () => {
    const a = run({ attendance: att(closing), visits, trail });
    const b = run({ attendance: att(closing), visits: [...visits].reverse(), trail: [...trail].reverse() });
    expect(b).toEqual(a);
  });

  it('a visit touching the shift start (check-in at the same instant) adds no empty leg', () => {
    const r = run({ attendance: att({ checkout_at: t('12:00') }), visits: [form('f0', '09:30', '10:00', P(0), P(0))] });
    expect(r.legs.map((l) => [l.from.kind, l.to.kind])).toEqual([['form_checkout', 'checkout']]);
  });
});

describe('overlapping and out-of-order visits drop their legs', () => {
  const closing = { checkout_at: t('12:00'), checkout_lat: P(9)[0], checkout_lng: P(9)[1] };

  it('no leg is drawn into a visit that overlaps the previous one; the later check-out carries on', () => {
    const r = run({
      attendance: att(closing),
      visits: [
        form('v1', '10:00', '10:30', P(3), P(3)),
        form('v2', '10:15', '10:45', P(5), P(5)),             // overlaps v1
        form('v3', '10:35', '10:40', P(4), P(4)),             // wholly inside v2: ignored for legs
      ],
    });
    expect(r.legs.map((l) => [l.from.kind, l.to.kind, l.from.at, l.to.at])).toEqual([
      ['checkin', 'form_checkin', t('09:30'), t('10:00')],
      ['form_checkout', 'checkout', t('10:45'), t('12:00')],
    ]);
    expect(r.stops.map((s) => s.submission_id)).toEqual(['v1', 'v2', 'v3']);
    expect(r.legs[1].from).toMatchObject({ lat: P(5)[0] });          // continues from where v2 ended
  });

  it('skips visits that are not usable: outside the shift, no check-out, out < in, no coordinates', () => {
    const r = run({
      attendance: att(closing),
      visits: [
        form('early', '09:00', '09:20', P(1), P(1)),                                   // before check-in
        form('late', '12:10', '12:20', P(1), P(1)),                                    // after check-out
        form('open', '10:00', '10:20', P(1), P(1), { check_out_at: null }),
        form('backwards', '11:00', '10:50', P(1), P(1)),
        form('nowhere', '10:00', '10:20', P(1), P(1), { check_in_gps: null, check_out_gps: null }),
        form('zero', '10:00', '10:20', P(1), P(1), { check_in_gps: '0,0', check_out_gps: '0.0, 0.0' }),
        form('good', '10:30', '10:40', P(3), P(3)),
      ],
    });
    expect(r.stops.map((s) => s.submission_id)).toEqual(['good']);
    expect(r.legs).toHaveLength(2);
  });
});

describe('where a visit\'s coordinates come from', () => {
  it('check_in_gps / check_out_gps first, then latitude/longitude (forms), then location_lat/lng (builder)', () => {
    const base = { id: 'x', check_in_at: t('10:00'), check_out_at: t('10:20') };
    const gps = normalizeVisit({ source: 'form', row: { ...base, check_in_gps: '13.5,80.5', check_out_gps: '13.6,80.6', latitude: 1, longitude: 1 } })!;
    expect([gps.inPt, gps.outPt]).toEqual([{ lat: 13.5, lng: 80.5 }, { lat: 13.6, lng: 80.6 }]);

    const formLatLng = normalizeVisit({ source: 'form', row: { ...base, latitude: 13.1, longitude: 80.1 } })!;
    expect([formLatLng.inPt, formLatLng.outPt]).toEqual([{ lat: 13.1, lng: 80.1 }, { lat: 13.1, lng: 80.1 }]);

    const builder = normalizeVisit({ source: 'builder', row: { ...base, location_lat: '13.2', location_lng: '80.2' } })!;
    expect(builder.inPt).toEqual({ lat: 13.2, lng: 80.2 });

    // builder rows do not read form_submissions' latitude/longitude, and vice versa
    expect(normalizeVisit({ source: 'builder', row: { ...base, latitude: 13.1, longitude: 80.1 } })).toBeNull();
    expect(normalizeVisit({ source: 'form', row: { ...base, location_lat: 13.2, location_lng: 80.2 } })).toBeNull();

    // one end missing reuses the other end
    const half = normalizeVisit({ source: 'form', row: { ...base, check_in_gps: '13.5,80.5' } })!;
    expect([half.inPt, half.outPt]).toEqual([{ lat: 13.5, lng: 80.5 }, { lat: 13.5, lng: 80.5 }]);
  });

  it('labels a visit with the form title, else the outlet name, else a generic name', () => {
    const base = { id: 'x', check_in_at: t('10:00'), check_out_at: t('10:20'), check_in_gps: '13.5,80.5' };
    expect(normalizeVisit({ source: 'form', row: { ...base, builder_forms: { title: 'Site Audit' }, outlet_name: 'ACME' } })!.label).toBe('Site Audit');
    expect(normalizeVisit({ source: 'form', row: { ...base, builder_forms: [{ title: 'Site Audit' }] } })!.label).toBe('Site Audit');
    expect(normalizeVisit({ source: 'form', row: { ...base, outlet_name: ' ACME ' } })!.label).toBe('ACME');
    expect(normalizeVisit({ source: 'form', row: base })!.label).toBe('Form visit');
  });

  it('carries the outlet / customer name (outlet_name, else store_name) independently of the label', () => {
    const base = { id: 'x', check_in_at: t('10:00'), check_out_at: t('10:20'), check_in_gps: '13.5,80.5' };
    // The form title is still the label, but the customer name is surfaced for the travel report.
    expect(normalizeVisit({ source: 'form', row: { ...base, builder_forms: { title: 'Site Audit' }, outlet_name: ' ACME Traders ' } })!.customerName).toBe('ACME Traders');
    expect(normalizeVisit({ source: 'builder', row: { ...base, location_lat: 13.5, location_lng: 80.5, store_name: 'Metro Store' } })!.customerName).toBe('Metro Store');
    expect(normalizeVisit({ source: 'form', row: base })!.customerName).toBeNull();
  });

  it('prefers the customer typed into the form (a "Customer Name" answer) over the outlet column', () => {
    const base = { id: 'x', check_in_at: t('10:00'), check_out_at: t('10:20'), check_in_gps: '13.5,80.5' };
    const responses = [
      { value_text: 'enquiry', builder_questions: { label: 'Purpose of Visit' } },
      { value_text: ' S3 electronics ', builder_questions: { label: 'Customer Name' } },
      { value_text: '8939433715', builder_questions: { label: 'Mobile Number' } },
    ];
    // the form answer wins even when an outlet_name is also present
    expect(normalizeVisit({ source: 'form', row: { ...base, outlet_name: 'Ignored Outlet', form_responses: responses } })!.customerName).toBe('S3 electronics');
    // label priority: a specific "Dealer Name" beats a generic "Name"
    expect(normalizeVisit({ source: 'form', row: { ...base, form_responses: [
      { value_text: 'Someone', builder_questions: { label: 'Name' } },
      { value_text: 'Raj Motors', builder_questions: { label: 'Dealer Name' } },
    ] } })!.customerName).toBe('Raj Motors');
    // a legacy builder submission carries its answers inline as `responses`
    expect(normalizeVisit({ source: 'builder', row: { ...base, location_lat: 13.5, location_lng: 80.5, responses: [
      { value_text: 'Metro Hardware', builder_questions: { label: 'Consumer Name' } },
    ] } })!.customerName).toBe('Metro Hardware');
    // no name-ish answer → fall back to the outlet column
    expect(normalizeVisit({ source: 'form', row: { ...base, outlet_name: 'Fallback Outlet', form_responses: [
      { value_text: 'blue', builder_questions: { label: 'Colour' } },
    ] } })!.customerName).toBe('Fallback Outlet');
  });

  it('accepts a timestamptz as the database prints it', () => {
    const v = normalizeVisit({ source: 'form', row: { id: 'x', check_in_at: '2026-10-09T04:30:00+00:00', check_out_at: '2026-10-09T04:50:00.123456+00:00', check_in_gps: '13.5,80.5' } })!;
    expect(v.outMs - v.inMs).toBe(20 * 60_000 + 123);
  });
});

describe('an open shift', () => {
  const open = { checkout_at: null, checkout_lat: null, checkout_lng: null, status: 'checked_in' };
  const now = Date.parse(`${DATE}T11:00:00+05:30`);

  it('runs to "now" and stands the latest fix in for the end point', () => {
    const r = run({ attendance: att(open), nowMs: now, trail: [fix('09:40', P(1)), fix('09:50', P(2)), fix('10:00', P(3)), fix('10:50', P(9))] });
    expect(r.in_progress).toBe(true);
    expect(r.ended_at).toBeNull();
    expect(r.legs).toHaveLength(1);
    expect(r.legs[0].to).toMatchObject({ kind: 'now', at: new Date(now).toISOString(), lat: P(9)[0], lng: P(9)[1], label: 'Now' });
    expect(r.method).toBe('gps_trail');
    // Every plausible-speed hop counts now, including 10:00 -> 10:50 (a 50-min gap, not a lost trail):
    // check-in P0 -> P1 -> P2 -> P3 -> latest-fix P9, collinear, so the P0 -> P9 distance.
    expect(Math.abs(r.total_km - kmBetween(P(0), P(9)))).toBeLessThan(0.02);
  });

  it('with no fix yet there is nowhere to measure to: 0 km / none (not a made-up number)', () => {
    const r = run({ attendance: att(open), nowMs: now });
    expect(r.in_progress).toBe(true);
    expect(r.legs).toHaveLength(1);
    expect(r.legs[0]).toMatchObject({ km: 0, method: 'none', to: { kind: 'now', lat: null, lng: null } });
  });

  it('a completed visit during the open shift is a stop, its time is not travel, and the last leg runs to now', () => {
    const r = run({
      attendance: att(open), nowMs: now,
      visits: [form('f1', '10:00', '10:20', P(3), P(3))],
      trail: [fix('09:40', P(1)), fix('09:50', P(2)), fix('10:30', P(4)), fix('10:40', P(5))],
    });
    expect(r.stops.map((s) => s.submission_id)).toEqual(['f1']);
    expect(r.legs.map((l) => [l.from.kind, l.to.kind])).toEqual([['checkin', 'form_checkin'], ['form_checkout', 'now']]);
  });

  it('an open shift whose check-in is over 24 h old is a forgotten check-out: not in progress, no final leg', () => {
    const later = Date.parse(`${DATE}T09:30:00+05:30`) + OPEN_SHIFT_MAX_MS + 3_600_000;
    const r = run({ attendance: att(open), nowMs: later, visits: [form('f1', '10:00', '10:20', P(3), P(3))], trail: [fix('09:40', P(1)), fix('09:50', P(2))] });
    expect(r.in_progress).toBe(false);
    expect(r.ended_at).toBeNull();
    expect(r.legs.map((l) => [l.from.kind, l.to.kind])).toEqual([['checkin', 'form_checkin']]);
  });

  it('shiftWindow reports the cases', () => {
    expect(shiftWindow(att(open), now)).toMatchObject({ open: true, stale: false, inProgress: true, endMs: now });
    expect(shiftWindow(att(), now)).toMatchObject({ open: false, inProgress: false, endMs: Date.parse(t('18:00')) });
    expect(shiftWindow(att({ checkin_at: 'garbage' }), now)).toBeNull();
  });
});

describe('getDayTravel (injected fetchers)', () => {
  const fetchers = (a: TravelAttendanceRow | null, visits: RawVisitRow[] = [], trail: TrailRow[] = []) => {
    const f = {
      attendance: jest.fn().mockResolvedValue(a),
      visits: jest.fn().mockResolvedValue(visits),
      trail: jest.fn().mockResolvedValue(trail),
    };
    return { f, asFetchers: f as unknown as TravelFetchers };
  };

  it('asks for the attendance of that user and date, then visits and trail over the shift window', async () => {
    const { f, asFetchers } = fetchers(att({ checkout_at: t('10:10'), checkout_lat: P(4)[0], checkout_lng: P(4)[1] }), [], [fix('09:40', P(1)), fix('09:50', P(2))]);
    const r = await getDayTravel(asFetchers, { userId: USER, date: DATE, nowMs: NOW_AFTER });
    expect(f.attendance).toHaveBeenCalledWith(USER, DATE);
    expect(f.visits).toHaveBeenCalledWith(USER, t('09:30'), t('10:10'));
    expect(f.trail).toHaveBeenCalledWith(USER, t('09:30'), t('10:10'));
    expect(r.method).toBe('gps_trail');
  });

  it('does not read visits or trail when there is no attendance that day', async () => {
    const { f, asFetchers } = fetchers(null);
    const r = await getDayTravel(asFetchers, { userId: USER, date: DATE, nowMs: NOW_AFTER });
    expect(r).toMatchObject({ attendance_id: null, total_km: 0, method: 'none', legs: [], stops: [] });
    expect(f.visits).not.toHaveBeenCalled();
    expect(f.trail).not.toHaveBeenCalled();
  });

  it('an open shift is fetched up to now', async () => {
    const now = Date.parse(`${DATE}T11:00:00+05:30`);
    const { f, asFetchers } = fetchers(att({ checkout_at: null, status: 'checked_in' }));
    await getDayTravel(asFetchers, { userId: USER, date: DATE, nowMs: now });
    expect(f.trail).toHaveBeenCalledWith(USER, t('09:30'), new Date(now).toISOString());
  });
});

describe('the shared trail maths is still mileageFromTrail\'s', () => {
  it('sumTrailKm applies the gap / hop / speed guards and the mock exclusion', () => {
    const pts = [
      { lat: 13.0, lng: 80.2, captured_at: t('10:00') },
      { lat: 13.01, lng: 80.2, captured_at: t('10:05') },                       // 1.11 km / 5 min: counted
      { lat: 13.02, lng: 80.2, captured_at: t('10:25') },                       // 20 min gap: skipped
      { lat: 13.03, lng: 80.2, captured_at: t('10:30'), is_mock: true },        // excluded
      { lat: 13.04, lng: 80.2, captured_at: t('10:35') },                       // 5 min after the 10:25 fix: counted
    ];
    const s = sumTrailKm(pts);
    expect(s.points_used).toBe(4);
    expect(s.points_excluded).toBe(1);
    expect(s.segments_counted).toBe(2);
    expect(s.segments_skipped).toBe(1);
    expect(s.km).toBeCloseTo(haversineKm(13.0, 80.2, 13.01, 80.2) + haversineKm(13.02, 80.2, 13.04, 80.2), 6);
  });

  it('the same instant twice is not a segment (skipped, no distance)', () => {
    const s = sumTrailKm([{ lat: 13, lng: 80, captured_at: t('10:00') }, { lat: 13, lng: 80, captured_at: t('10:00') }]);
    expect(s).toMatchObject({ km: 0, segments_counted: 0, segments_skipped: 1, points_used: 2 });
  });

  it('drops stationary GPS jitter (sub-50 m hops over a real gap) but keeps a dense real trail', () => {
    // A rep standing still: consecutive fixes jitter ~33 m, 10 min apart — GPS noise, not travel.
    const jitter = [
      { lat: 13.0,    lng: 80.2, captured_at: t('10:00') },
      { lat: 13.0003, lng: 80.2, captured_at: t('10:10') },   // ~33 m
      { lat: 13.0,    lng: 80.2, captured_at: t('10:20') },   // ~33 m back
      { lat: 13.0003, lng: 80.2, captured_at: t('10:30') },   // ~33 m
    ];
    const j = sumTrailKm(jitter, { maxGapMin: Infinity });
    expect(j).toMatchObject({ km: 0, segments_counted: 0, segments_stationary: 3, points_used: 4 });

    // The SAME short hops a few seconds apart are a real dense drive, not jitter — kept.
    const base = Date.parse(t('10:00'));
    const dense = [
      { lat: 13.0,    lng: 80.2, captured_at: base },
      { lat: 13.0003, lng: 80.2, captured_at: base + 10_000 },  // ~33 m in 10 s
      { lat: 13.0006, lng: 80.2, captured_at: base + 20_000 },  // ~33 m in 10 s
    ];
    const d = sumTrailKm(dense, { maxGapMin: Infinity });
    expect(d.segments_counted).toBe(2);
    expect(d.segments_stationary).toBe(0);
    expect(d.km).toBeGreaterThan(0.05);
  });

  // ── the hop ceiling goes with the gap ──────────────────────────────────────────────────────────
  // Real data, 16 Dec 2026: a rep drove Shivamogga -> Shikaripura while his phone stopped reporting for
  // 35 minutes. The journey came back as ONE 21.44 km hop at 36.8 km/h — ordinary highway driving — and
  // the fixed 20 km ceiling discarded it whole, so a 50 km leg reported 23 km. The report therefore
  // lifts the ceiling as well as the gap; the speed guard is what still rejects a bad fix.
  describe('maxSegmentKm', () => {
    // The two fixes either side of the silence, 35 min apart: 21.438 km at 36.8 km/h.
    const A = { lat: 13.9458908, lng: 75.5647360 };
    const B = { lat: 14.1244282, lng: 75.4897299 };
    const longHop = [
      { ...A, captured_at: t('10:39') },
      { ...B, captured_at: t('11:14') },
    ];
    const hopKm = haversineKm(A.lat, A.lng, B.lat, B.lng);

    it('the hop really is over the old ceiling and at a plausible speed', () => {
      expect(hopKm).toBeCloseTo(21.438, 2);                    // over the 20 km ceiling...
      expect(hopKm / (35 / 60)).toBeCloseTo(36.8, 1);           // ...at 36.8 km/h: a drive, not a teleport
      expect(hopKm / (35 / 60)).toBeLessThan(MAX_SPEED_KMH);
    });

    it('by default (the expense rule) the long hop is still dropped', () => {
      expect(sumTrailKm(longHop, { maxGapMin: Infinity })).toMatchObject({ km: 0, segments_counted: 0, segments_skipped: 1 });
    });

    it('with the ceiling lifted it is counted in full', () => {
      const s = sumTrailKm(longHop, { maxGapMin: Infinity, maxSegmentKm: Infinity });
      expect(s.segments_counted).toBe(1);
      expect(s.segments_skipped).toBe(0);
      expect(s.km).toBeCloseTo(hopKm, 6);
    });

    // Lifting the ceiling must not also admit teleports: the speed guard is now load-bearing.
    it('a teleport is still rejected with the ceiling lifted', () => {
      const teleport = [
        { lat: 13.0, lng: 80.2, captured_at: t('10:00') },
        { lat: 19.0, lng: 72.8, captured_at: t('10:30') },      // Chennai -> Mumbai in 30 min
      ];
      expect(sumTrailKm(teleport, { maxGapMin: Infinity, maxSegmentKm: Infinity }))
        .toMatchObject({ km: 0, segments_counted: 0, segments_skipped: 1 });
    });

    it('an explicit ceiling is honoured between the two', () => {
      expect(sumTrailKm(longHop, { maxGapMin: Infinity, maxSegmentKm: 21 }).segments_counted).toBe(0);
      expect(sumTrailKm(longHop, { maxGapMin: Infinity, maxSegmentKm: 22 }).segments_counted).toBe(1);
    });

    // The guards above are only half the fix: the REPORT has to ask for the lifted ceiling. Driving
    // sumTrailKm directly passes whether or not travel.service.ts does, so this case goes through the
    // day-travel computation itself — revert `maxSegmentKm: Infinity` at that call site and it fails.
    it('the day report counts the long hop (the call site asks for the lifted ceiling)', () => {
      // A lone long hop would fall back to the straight line and come out right by accident, which is
      // why the bug hid: the real leg carried 18 fixes, so it took the gps_trail branch and the dropped
      // hop just vanished from the sum. One short hop after the long one reproduces that exactly.
      const D = { lat: B.lat + 0.01, lng: B.lng };               // ~1.11 km on from B
      const r = run({
        attendance: att({
          checkin_at: t('10:38'), checkout_at: t('11:20'),
          checkin_lat: A.lat, checkin_lng: A.lng, checkout_lat: D.lat, checkout_lng: D.lng,
        }),
        trail: [
          { lat: A.lat, lng: A.lng, captured_at: t('10:39') },
          { lat: B.lat, lng: B.lng, captured_at: t('11:14') },   // the long hop: 35 min at 36.8 km/h
          { lat: D.lat, lng: D.lng, captured_at: t('11:19') },   // a normal 5-min hop
        ],
      });
      const shortHopKm = haversineKm(B.lat, B.lng, D.lat, D.lng);
      expect(r.method).toBe('gps_trail');                        // the branch the bug hid behind
      expect(r.total_km).toBeCloseTo(hopKm + shortHopKm, 1);     // the whole journey...
      expect(r.total_km).toBeGreaterThan(20);                    // ...not just the short hop (the bug: 1.11 km)
    });
  });
});

describe('halts in the day travel (EFocus wave 2)', () => {
  // A rep who rides 0 -> 2 (09:30-09:50), stands at P(2) for 40 minutes, then rides on to P(5).
  const closing = { checkout_at: t('11:00'), checkout_lat: P(5)[0], checkout_lng: P(5)[1] };
  const ride = [
    fix('09:40', P(1)), fix('09:50', P(2)),
    fix('10:00', P(2)), fix('10:10', P(2)), fix('10:20', P(2)), fix('10:30', P(2)),
    fix('10:40', P(3)), fix('10:50', P(4)),
  ];

  it('reports the stop AND anchors travel legs to and from it (the centroid is a waypoint)', () => {
    const withHalts = run({ attendance: att(closing), trail: ride });
    expect(withHalts.halts).toHaveLength(1);
    expect(withHalts.halts[0]).toMatchObject({
      index: 0, start_at: t('09:50'), end_at: t('10:30'), minutes: 40, lat: P(2)[0], lng: P(2)[1], points: 5,
    });
    // The halt is a waypoint now: a leg runs check-in -> the stop and another the stop -> check-out,
    // and the pings DURING the halt are not counted as travel.
    expect(withHalts.legs).toHaveLength(2);
    expect(withHalts.legs[0].to).toMatchObject({ kind: 'halt_in', lat: P(2)[0], lng: P(2)[1] });
    expect(withHalts.legs[1].from).toMatchObject({ kind: 'halt_out', lat: P(2)[0], lng: P(2)[1] });
    expect(withHalts.total_km).toBeGreaterThan(0);
    // The stop sits on the straight path here, so the SAME total distance is simply split across the two
    // legs. A day where the pings are never read as a halt (min 120 min) is one leg, same total.
    const noHalts = run({ attendance: att(closing), trail: ride, minHaltMinutes: 120 });
    expect(noHalts.halts).toEqual([]);
    expect(noHalts.legs).toHaveLength(1);
    expect(withHalts.total_km).toBeCloseTo(noHalts.total_km, 1);
  });

  it('a day of stops with no form visit still shows the distance across the stops (the Live Trailing bug)', () => {
    // Stand at P(2) 10:00-10:30, ride to P(5) and stand 11:30-12:00, then home to P(6). There are no pings
    // while moving, so the 60-min gap between stops would make the OLD single leg's trail drop to ~0 km.
    const r = run({
      attendance: att({ checkout_at: t('13:00'), checkout_lat: P(6)[0], checkout_lng: P(6)[1] }),
      trail: [
        fix('10:00', P(2)), fix('10:10', P(2)), fix('10:20', P(2)), fix('10:30', P(2)),
        fix('11:30', P(5)), fix('11:40', P(5)), fix('11:50', P(5)), fix('12:00', P(5)),
      ],
    });
    expect(r.halts).toHaveLength(2);
    // Three legs — check-in → stop 1, stop 1 → stop 2, stop 2 → check-out — each with a real distance.
    expect(r.legs).toHaveLength(3);
    expect(r.legs.every((l) => l.km > 0 && l.method === 'straight_line')).toBe(true);
    expect(r.total_km).toBeCloseTo(kmBetween(P(0), P(2)) + kmBetween(P(2), P(5)) + kmBetween(P(5), P(6)), 1);
  });

  it('uses the attendance check-in and check-out points as pings (a stop right at the start of the shift counts)', () => {
    // Checked in at P(0) at 09:30; the first fix is 09:45 at the same spot; the rep then leaves.
    const r = run({
      attendance: att({ checkout_at: t('10:30'), checkout_lat: P(6)[0], checkout_lng: P(6)[1] }),
      trail: [fix('09:45', P(0)), fix('10:00', [P(0)[0] + 0.0002, P(0)[1]]), fix('10:15', P(3)), fix('10:25', P(5))],
    });
    expect(r.halts).toHaveLength(1);
    expect(r.halts[0]).toMatchObject({ start_at: t('09:30'), end_at: t('10:00'), minutes: 30 });
  });

  it('the punches stored as CHECK_IN / CHECK_OUT fixes at the same instant are not counted twice', () => {
    const r = run({
      attendance: att({ checkout_at: t('10:00'), checkout_lat: P(0)[0], checkout_lng: P(0)[1] }),
      trail: [
        fix('09:30', P(0), { activity_type: 'CHECK_IN' }), fix('09:40', P(0)), fix('09:50', P(0)), fix('10:00', P(0), { activity_type: 'CHECK_OUT' }),
      ],
    });
    expect(r.halts).toHaveLength(1);
    expect(r.halts[0]).toMatchObject({ minutes: 30, points: 4 });
  });

  it('ignores mock and suspect fixes: a spoofed ping can neither make nor break a halt', () => {
    const spoofed = run({
      attendance: att({ checkout_at: t('10:30'), checkout_lat: P(8)[0], checkout_lng: P(8)[1] }),
      trail: [fix('09:40', P(0)), fix('09:50', P(0)), fix('10:00', P(0)), fix('10:10', P(1), { is_mock: true }), fix('10:20', P(0), { is_suspect: true })],
    });
    // 09:30 (check-in) .. 10:00 at P(0): the mock/suspect fixes are not pings, and the next real ping is the far check-out.
    expect(spoofed.halts).toHaveLength(1);
    expect(spoofed.halts[0]).toMatchObject({ start_at: t('09:30'), end_at: t('10:00'), points: 4 });
  });

  it('a halt that is really a customer visit is not reported twice (it is a stop)', () => {
    const visits = [form('f1', '10:00', '10:30', P(2), P(2))];
    const r = run({ attendance: att(closing), visits, trail: ride });
    expect(r.stops).toHaveLength(1);
    expect(r.halts).toEqual([]);                     // 10:00-10:30 of the 09:50-10:30 halt is inside the visit: 30/40 = 75 %
  });

  it('a halt only slightly overlapping a visit is kept', () => {
    const visits = [form('f1', '10:25', '10:45', P(2), P(3))];
    const r = run({ attendance: att(closing), visits, trail: ride });
    expect(r.halts).toHaveLength(1);                 // 5 of 40 minutes
  });

  it('honours min_halt_minutes (clamped 3..120)', () => {
    const shortStop = [fix('09:40', P(1)), fix('09:50', P(2)), fix('09:54', P(2)), fix('09:58', P(2)), fix('10:20', P(5))];
    const at = { attendance: att({ checkout_at: t('10:30'), checkout_lat: P(6)[0], checkout_lng: P(6)[1] }), trail: shortStop };
    expect(run(at).halts).toEqual([]);                                // 8 min < the default 10
    expect(run({ ...at, minHaltMinutes: 5 }).halts).toHaveLength(1);
    expect(run({ ...at, minHaltMinutes: 1 }).halts).toHaveLength(1);  // clamped to 3
    expect(run({ ...at, minHaltMinutes: 9 }).halts).toEqual([]);
  });

  it('no data is no halt: a long silence around a spot is not a stop', () => {
    const r = run({
      attendance: att({ checkout_at: t('12:00'), checkout_lat: P(9)[0], checkout_lng: P(9)[1] }),
      trail: [fix('09:40', P(1)), fix('11:30', P(1))],          // two fixes at one spot 110 minutes apart, nothing between
    });
    expect(r.halts).toEqual([]);
  });

  it('an open shift: halts run up to the last real fix (never padded to "now")', () => {
    const now = Date.parse(`${DATE}T12:00:00+05:30`);
    const r = run({
      attendance: att({ checkout_at: null, status: 'checked_in' }),
      trail: [fix('09:40', P(0)), fix('09:50', P(0)), fix('10:00', P(0)), fix('10:10', P(0))],
      nowMs: now,
    });
    expect(r.in_progress).toBe(true);
    expect(r.halts).toHaveLength(1);
    expect(r.halts[0]).toMatchObject({ start_at: t('09:30'), end_at: t('10:10'), minutes: 40 });
  });

  it('a day with no attendance, or with no pings, has no halts', () => {
    expect(run({ attendance: null }).halts).toEqual([]);
    expect(run({ trail: [] }).halts).toEqual([]);
  });

  it('is given the stops\' check-in coordinates', () => {
    const r = run({ visits: [form('f1', '10:00', '10:20', P(3), P(4))] });
    expect(r.stops[0]).toMatchObject({ lat: P(3)[0], lng: P(3)[1] });
  });

  it('computeDayTravel returns the ordered path the halts and the route are read from', () => {
    const c = computeDayTravel({
      date: DATE, userId: USER, attendance: att(closing), visits: [], trail: [fix('10:10', P(2)), fix('09:40', P(1), { activity_type: 'HEARTBEAT' }), fix('09:50', P(9), { is_mock: true })],
      nowMs: NOW_AFTER,
    });
    expect(c.path.map((x) => [x.ms, x.activity_type])).toEqual([
      [Date.parse(t('09:30')), 'CHECK_IN'], [Date.parse(t('09:40')), 'HEARTBEAT'], [Date.parse(t('10:10')), null], [Date.parse(t('11:00')), 'CHECK_OUT'],
    ]);
    expect(c.travel.halts).toEqual([]);
    expect(computeDayTravel({ date: DATE, userId: USER, attendance: null, visits: [], trail: [], nowMs: NOW_AFTER }).path).toEqual([]);
  });

  it('getDayTravelComputation passes min_halt_minutes through and reads the fetchers once each', async () => {
    const f = {
      attendance: jest.fn().mockResolvedValue(att({ checkout_at: t('10:30'), checkout_lat: P(6)[0], checkout_lng: P(6)[1] })),
      visits: jest.fn().mockResolvedValue([]),
      trail: jest.fn().mockResolvedValue([fix('09:40', P(1)), fix('09:50', P(2)), fix('09:54', P(2)), fix('09:58', P(2)), fix('10:20', P(5))]),
    };
    const base = { userId: USER, date: DATE, nowMs: NOW_AFTER };
    expect((await getDayTravelComputation(f as unknown as TravelFetchers, base)).travel.halts).toEqual([]);
    expect((await getDayTravelComputation(f as unknown as TravelFetchers, { ...base, minHaltMinutes: 5 })).travel.halts).toHaveLength(1);
    expect(f.attendance).toHaveBeenCalledTimes(2);
    expect(f.visits).toHaveBeenCalledTimes(2);
    expect(f.trail).toHaveBeenCalledTimes(2);
  });
});
