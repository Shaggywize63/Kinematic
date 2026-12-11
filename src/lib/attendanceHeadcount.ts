/**
 * Who the Attendance card is counting today.
 *
 * The dashboard used to derive absence by subtracting one population from another:
 *
 *     total  = active users with role 'executive'   (the roster)
 *     absent = total - (every attendance row today)
 *
 * Those are not the same set of people. Roles other than 'executive' mark attendance — across the
 * estate on a single day, 21 of the check-ins were sub_admins, 2 supervisors and 1 admin — so for a
 * client whose field staff hold one of those roles the roster was 0 while 13 people had checked in,
 * and the card reported "13 of 0 checked in, 0%, Absent -13". The ring's total is the sum of its
 * four groups, so one negative group collapsed the whole card.
 *
 * Counting PEOPLE instead of totals removes the failure mode rather than clamping it:
 *
 *   - `absent` is the roster members with no attendance row. It cannot be negative, because it is
 *     the size of a subset of the roster.
 *   - `headcount` is the roster UNION everyone who actually attended, so somebody who checked in
 *     without being on the roster is still part of the day instead of pushing a count below zero.
 *
 * Pure and dependency-free so it can be tested without a database.
 */

export interface AttendanceHeadcount {
  /** Everyone the card accounts for: the roster plus anyone who attended without being on it. */
  headcount: number;
  /** Roster members with no attendance row today. Never negative. */
  absent: number;
  /** Distinct people with an attendance row today (a duplicate row counts once). */
  attended: number;
  /** People who attended but are not on the roster — a non-zero value means the roster is too narrow. */
  offRoster: number;
}

const ids = (xs: Iterable<string | null | undefined>): Set<string> => {
  const out = new Set<string>();
  for (const x of xs) if (typeof x === 'string' && x) out.add(x);
  return out;
};

/**
 * @param rosterUserIds  ids of the people expected to check in (active field staff in scope)
 * @param attendedUserIds ids off today's attendance rows — duplicates and blanks are tolerated
 */
export function attendanceHeadcount(
  rosterUserIds: Iterable<string | null | undefined>,
  attendedUserIds: Iterable<string | null | undefined>,
): AttendanceHeadcount {
  const roster = ids(rosterUserIds);
  const attended = ids(attendedUserIds);

  let absent = 0;
  for (const id of roster) if (!attended.has(id)) absent++;

  let offRoster = 0;
  for (const id of attended) if (!roster.has(id)) offRoster++;

  return {
    headcount: roster.size + offRoster,   // |roster ∪ attended|
    absent,
    attended: attended.size,
    offRoster,
  };
}

/** Attendance as a percentage of the headcount: 0 when there is nobody to count, never above 100. */
export function attendancePercent(attended: number, headcount: number): number {
  if (!Number.isFinite(headcount) || headcount <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((attended / headcount) * 100)));
}
