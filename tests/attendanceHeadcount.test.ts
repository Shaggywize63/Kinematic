import { attendanceHeadcount, attendancePercent } from '../src/lib/attendanceHeadcount';

/**
 * The dashboard's Attendance card read "13 of 0 checked in, 0%, Absent -13".
 *
 * `absent` was `rosterCount - attendanceRowCount`, where the roster counted only active users with
 * role 'executive' while the rows counted everyone. For a client whose field staff hold a different
 * role the roster was 0 against 13 check-ins, so the subtraction went negative — and because the
 * ring's total is the sum of its four groups, one negative group collapsed the whole card.
 */

const R = (n: number, p = 'r') => Array.from({ length: n }, (_, i) => `${p}-${i}`);

describe('attendanceHeadcount', () => {
  it('the reported bug: a roster of nobody and 13 people checked in', () => {
    const h = attendanceHeadcount([], R(13, 'u'));
    expect(h.absent).toBe(0);          // was -13
    expect(h.headcount).toBe(13);      // was 0, which made the card read "13 of 0"
    expect(h.attended).toBe(13);
    expect(h.offRoster).toBe(13);      // every one of them is off the roster — the roster is too narrow
    expect(attendancePercent(h.attended, h.headcount)).toBe(100);  // was 0%
  });

  it('an ordinary day: some of the roster checked in, the rest are absent', () => {
    const roster = R(10);
    const h = attendanceHeadcount(roster, roster.slice(0, 7));
    expect(h).toEqual({ headcount: 10, absent: 3, attended: 7, offRoster: 0 });
    expect(attendancePercent(h.attended, h.headcount)).toBe(70);
  });

  it('counts someone who attended without being on the roster, instead of going negative', () => {
    const h = attendanceHeadcount(R(3), [...R(3), 'guest-1', 'guest-2']);
    expect(h.headcount).toBe(5);       // the roster UNION everyone who attended
    expect(h.absent).toBe(0);
    expect(h.offRoster).toBe(2);
  });

  it('nobody on the roster and nobody in: an empty day, not a divide by zero', () => {
    const h = attendanceHeadcount([], []);
    expect(h).toEqual({ headcount: 0, absent: 0, attended: 0, offRoster: 0 });
    expect(attendancePercent(0, 0)).toBe(0);
  });

  it('a duplicate attendance row counts the person once', () => {
    const h = attendanceHeadcount(['a', 'b'], ['a', 'a', 'a']);
    expect(h.attended).toBe(1);
    expect(h.absent).toBe(1);          // b never checked in
    expect(h.headcount).toBe(2);
  });

  it('ignores blank and missing ids rather than counting them as people', () => {
    const h = attendanceHeadcount(['a', '', null, undefined], ['a', null, '']);
    expect(h).toEqual({ headcount: 1, absent: 0, attended: 1, offRoster: 0 });
  });

  it('everyone on the roster is absent when none of them checked in', () => {
    const h = attendanceHeadcount(R(4), []);
    expect(h).toEqual({ headcount: 4, absent: 4, attended: 0, offRoster: 0 });
    expect(attendancePercent(h.attended, h.headcount)).toBe(0);
  });
});

describe('attendancePercent', () => {
  it('never exceeds 100, however the two counts are mismatched', () => {
    expect(attendancePercent(13, 1)).toBe(100);   // the old code reported 1300%
    expect(attendancePercent(7, 10)).toBe(70);
  });

  it('is 0 when there is nobody to divide by, rather than NaN or Infinity', () => {
    for (const bad of [0, -1, NaN, Infinity]) expect(attendancePercent(5, bad)).toBe(0);
  });
});
