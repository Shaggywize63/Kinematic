// Recruitment rules that run on the server with the same words as the dashboard's lib/hrms/hiring/engines.ts and
// store.ts. Pure functions, no database access.

export { todayIst } from '../timesheets/engine';

export const STAGES = ['applied', 'screen', 'interview', 'offer', 'hired', 'rejected'] as const;
export type Stage = (typeof STAGES)[number];
export const isStage = (v: unknown): v is Stage => (STAGES as readonly string[]).includes(String(v));

export const SOURCES = ['referral', 'job_board', 'agency', 'campus', 'linkedin'] as const;
export type Source = (typeof SOURCES)[number];

export const REJECT_CODES = [
  'skills_gap', 'experience_gap', 'compensation', 'notice_period', 'withdrew', 'no_response', 'role_closed', 'failed_checks',
] as const;
export type RejectCode = (typeof REJECT_CODES)[number];
export const isRejectCode = (v: unknown): v is RejectCode => (REJECT_CODES as readonly string[]).includes(String(v));

export const OPENING_STATUSES = ['draft', 'pending_approval', 'open', 'on_hold', 'filled'] as const;
export type OpeningStatus = (typeof OPENING_STATUSES)[number];

export type OfferStatus = 'draft' | 'extended' | 'accepted' | 'declined';

/** The dashboard's seatsLeft. */
export const seatsLeft = (o: { headcount: number; filled: number }): number => Math.max(0, o.headcount - o.filled);
/** The dashboard's isLive(opening) — "live" here means the opening is out in the world, not that data is server-backed. */
export const isLiveOpening = (status: string): boolean => status === 'open' || status === 'on_hold';

export interface OpeningFields {
  title: string;
  departmentId: string | null;
  locationId: string | null;
  designationId: string | null;
  hiringManagerId: string | null;
  headcount: number;
  bandMin: number;
  bandMax: number;
  filled: number;
}

/** The dashboard's validateOpening, same words and same order. Returns the first problem, or null. */
export function validateOpening(o: OpeningFields): string | null {
  if (!o.title.trim()) return 'Give the opening a title.';
  if (!o.departmentId) return 'Choose a department.';
  if (!o.locationId) return 'Choose a location.';
  if (!o.designationId) return 'Choose a designation.';
  if (!o.hiringManagerId) return 'Choose a hiring manager.';
  if (!Number.isInteger(o.headcount) || o.headcount < 1 || o.headcount > 50) return 'Headcount is a whole number from 1 to 50.';
  if (o.headcount < o.filled) return `${o.filled} seat${o.filled === 1 ? ' is' : 's are'} already filled, so headcount cannot go below that.`;
  if (!(o.bandMin > 0) || !(o.bandMax > 0)) return 'Enter the pay band as annual CTC in rupees.';
  if (o.bandMax < o.bandMin) return 'The top of the band must not be below the bottom.';
  if (o.bandMax > 100_000_000) return 'That band is above ₹10 crore, check the amount.';
  return null;
}

/**
 * The approved-headcount arithmetic, as the dashboard's headcountRoom states it.
 *
 * WHAT THE SERVER KNOWS AND WHAT IT DOES NOT. `committed` (people there or joining by the year end) and `otherUnfilled`
 * (seats held by the department's other live openings) are counted on the server from its own rows. `approved` — what the
 * WORKFORCE PLAN allows for that department and location — cannot be: workforce planning is still a browser-local slice
 * of the same area store (a later phase moves it), so the caller declares it and `has_line` says whether a plan line
 * exists at all. Until planning is server-side, a caller could therefore declare a larger `approved` than their plan
 * holds; the seat accounting that protects the DATA (filled <= headcount, other openings' seats, one conversion per
 * candidate) is the server's own and is not declarable. This is written down rather than papered over.
 */
export interface RoomInput {
  hasLine: boolean;
  approved: number;
  committed: number;
  otherUnfilled: number;
  need: number;
}
export interface RoomCheck { ok: boolean; room: number; message: string }

export function headcountRoom(input: RoomInput, names: { department: string; location: string; fyEndLabel: string }): RoomCheck {
  const room = input.approved - input.committed - input.otherUnfilled;
  const ok = input.hasLine && input.need <= Math.max(0, room);
  const where = `${names.department} at ${names.location}`;
  const s = (n: number) => `${n} seat${n === 1 ? '' : 's'}`;
  if (!input.hasLine) {
    return {
      ok: false,
      room,
      message: `The plan has no line for ${where}, so no headcount is approved there yet. Add a plan line on the Workforce planning page first.`,
    };
  }
  const base = `The plan approves ${input.approved} for ${where} by ${names.fyEndLabel}. ${input.committed} ${input.committed === 1 ? 'is' : 'are'} already there or joining and other open positions hold ${input.otherUnfilled}, which leaves ${s(Math.max(0, room))}. This opening needs ${input.need}.`;
  return { ok, room, message: ok ? base : `${base} Raise the plan on the Workforce planning page, or reduce the headcount.` };
}

// ── candidates ────────────────────────────────────────────────────────────────
export interface MoveSubject {
  stage: Stage;
  convertedEmployeeId: string | null;
  offerStatus: OfferStatus | null;
}

/** The dashboard's canMove, same words. Returns the refusal, or null when the move is allowed. */
export function canMove(c: MoveSubject, to: Stage): string | null {
  if (c.convertedEmployeeId) return 'This person is already an employee, so the stage is final.';
  if (to === c.stage) return 'Already at this stage.';
  if (c.offerStatus === 'extended' && to !== 'hired') return 'An offer is out. Record whether the candidate accepted or declined it first.';
  if (c.stage === 'rejected' && to !== 'applied') return 'A rejected candidate can only be reopened to Applied.';
  if (to === 'hired' && c.offerStatus !== 'accepted') return 'Mark the offer accepted first. Hired means an accepted offer.';
  return null;
}

/** The name rule the dashboard's addCandidate applies, same words. */
export function validateCandidateName(raw: string): { name: string; error: string | null } {
  const name = raw.trim().replace(/\s+/g, ' ');
  if (name.split(' ').length < 2 || !/^[A-Za-z][A-Za-z .'-]*$/.test(name)) {
    return { name, error: 'Enter the first and last name, letters only.' };
  }
  return { name, error: null };
}

/** The dashboard's checkEmail / checkMobile shapes, kept to what recruitment needs. */
export function validateEmail(raw: string): string | null {
  const v = raw.trim();
  if (!v) return 'Enter an email address.';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v)) return 'Enter a valid email address.';
  return null;
}
/** Indian mobile, stored without spaces, dashes or a +91 prefix — exactly as the dashboard stores it. */
export function normaliseMobile(raw: string): { mobile: string; error: string | null } {
  const mobile = raw.replace(/[\s-]/g, '').replace(/^\+?91/, '');
  if (!mobile) return { mobile, error: 'Enter a mobile number.' };
  if (!/^[6-9]\d{9}$/.test(mobile)) return { mobile, error: 'Enter a 10-digit Indian mobile number.' };
  return { mobile, error: null };
}

export interface CandidateNumbers { experienceYears: number; expectedCtc: number; noticeDays: number }
/** The numeric rules from the dashboard's addCandidate, same words. */
export function validateCandidateNumbers(n: CandidateNumbers): string | null {
  if (!(n.experienceYears >= 0 && n.experienceYears <= 50)) return 'Experience is 0 to 50 years.';
  if (!(n.expectedCtc > 0)) return 'Enter the expected annual CTC in rupees.';
  if (!(n.noticeDays >= 0 && n.noticeDays <= 180)) return 'Notice period is 0 to 180 days.';
  return null;
}

export interface RatingIn { competency: string; rating: number; comment?: string }
/** The dashboard's validateScorecard, same words, first problem only. */
export function validateScorecard(sc: { round: string; interviewerId: string | null; ratings: RatingIn[] }): string | null {
  if (!sc.round.trim()) return 'Choose the round.';
  if (!sc.interviewerId) return 'Choose the interviewer.';
  if (sc.ratings.length === 0) return 'Rate at least one competency.';
  if (sc.ratings.some((r) => !Number.isInteger(r.rating) || r.rating < 1 || r.rating > 5)) return 'Every rating is a whole number from 1 to 5.';
  return null;
}

// ── offers ────────────────────────────────────────────────────────────────────
export interface OfferIn { ctc: number; joiningDate: string; structureId: string | null }
export interface OfferBand { bandMin: number; bandMax: number }

/**
 * The dashboard's validateOffer. Errors refuse the save; warnings are returned to the screen and never block it (a CTC
 * outside the band is a person's call to make, with the band exception on record).
 */
export function validateOffer(o: OfferIn, band: OfferBand | null, today: string): { error: string | null; warnings: string[] } {
  const warnings: string[] = [];
  let error: string | null = null;
  if (!(o.ctc > 0)) error = 'Enter the annual CTC in rupees.';
  else if (o.ctc > 100_000_000) error = 'That CTC is above ₹10 crore, check the amount.';
  else if (!/^\d{4}-\d{2}-\d{2}$/.test(o.joiningDate)) error = 'Choose a joining date.';
  else if (o.joiningDate < today) error = 'The joining date cannot be in the past.';
  else if (!o.structureId) error = 'Choose a salary structure.';
  if (band && o.ctc > 0) {
    if (o.ctc > band.bandMax) warnings.push("This CTC is above the top of the opening's band. Get the band exception approved by a person before you extend it.");
    if (o.ctc < band.bandMin) warnings.push("This CTC is below the bottom of the opening's band.");
  }
  return { error, warnings };
}

/** The hold / rejection reason guard, as the dashboard words it for each. */
export const needHoldReason = (reason: string): string | null =>
  (reason.trim().length < 5 ? 'Give a reason for the hold, in a few words.' : null);
export const needRejectNote = (note: string): string | null =>
  (note.trim().length < 5 ? 'Say why you are rejecting it, in a few words. The hiring manager will see this.' : null);

/** Whole days between two ISO dates (a >= b gives a positive number). The dashboard's diffDays. */
export function diffDays(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / 86_400_000);
}

/** The age rules the dashboard's convertToEmployee applies before creating the employee, same words. */
export function validateConversionAge(dob: string, joiningDate: string, today: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) return 'Enter the date of birth.';
  if (dob >= today) return 'Date of birth must be in the past.';
  if (diffDays(dob, joiningDate) < 15 * 365) return 'The person must be at least 15 on the joining date.';
  if (diffDays(dob, today) > 100 * 366) return 'Check the year of birth.';
  return null;
}
