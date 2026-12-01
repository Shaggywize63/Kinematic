import { db, fail, fetchAll, HrmsScope, isUniqueViolation, must, scopeCols, scoped } from '../scope';
import type { Row } from '../payroll/common';
import { invalid, notFound } from '../payroll/common';
import { logger } from '../../../lib/logger';
import { candidateOut, groupBy, logOut, openingOut } from './mapping';
import { approvedFor } from '../planning/planning.service';
import {
  canMove, headcountRoom, isLiveOpening, needHoldReason, needRejectNote, normaliseMobile, seatsLeft, todayIst,
  validateCandidateName, validateCandidateNumbers, validateConversionAge, validateEmail, validateOffer, validateOpening,
  validateScorecard, type OfferStatus, type RejectCode, type Source, type Stage,
} from './engine';

// HRMS phase 13: Recruitment on the server (the Talent area's recruitment slice). Mirrors the dashboard's
// lib/hrms/hiring/store.ts with the same rules and the same words: openings with their approval trail, candidates with
// their stage history, interview scorecards, and one offer per candidate.
//
// BLANK START, not a populated demo. Unlike Talent, nothing is seeded: an opening is a commitment against a real
// headcount plan and a candidate is a real person's application, so inventing either would put invented hiring in front
// of an administrator. Live mode starts empty and the page says so.
//
// THE APPROVED-SEATS CHECK IS WHOLLY THE SERVER'S since phase 15: the workforce plan lives in hrms_planning_lines, so
// assertRoom reads what the plan approves instead of taking it from the request (engine.ts headcountRoom records what
// changed). What this slice still does not own is the EMPLOYEE record: converting a candidate does not create an
// employee here; the dashboard's existing lifecycle path does that and hands this call the employee id, so there stays
// one way into hrms_employees.

const OP = 'hrms_recruitment_openings';
const AP = 'hrms_recruitment_approvals';
const CA = 'hrms_recruitment_candidates';
const MV = 'hrms_recruitment_stage_moves';
const SC = 'hrms_recruitment_scorecards';
const OF = 'hrms_recruitment_offers';
const LG = 'hrms_recruitment_log';

/** The financial year the dashboard's planning page works in (FY_END / fmtMonth in lib/hrms/hiring/engines.ts). */
const FY_END_DATE = '2027-03-31';
const FY_END_LABEL = 'March 2027';

// ───────────────────────────── reads ─────────────────────────────
const listOpenings = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(OP).select('*'), s).order('created_at', { ascending: true }).range(from, to));
const listApprovals = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(AP).select('*'), s).order('on_date', { ascending: true }).order('created_at', { ascending: true }).range(from, to));
const listCandidates = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(CA).select('*'), s).order('created_at', { ascending: true }).range(from, to));
const listMoves = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(MV).select('*'), s).order('on_date', { ascending: true }).order('created_at', { ascending: true }).range(from, to));
const listScorecards = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(SC).select('*'), s).order('on_date', { ascending: true }).order('created_at', { ascending: true }).range(from, to));
const listOffers = (s: HrmsScope): Promise<Row[]> =>
  fetchAll<Row>((from, to) => scoped(db().from(OF).select('*'), s).range(from, to));

async function listLog(s: HrmsScope, limit = 100): Promise<Row[]> {
  return must(await scoped(db().from(LG).select('*'), s).order('at', { ascending: false }).limit(limit)) as Row[];
}

/** Append to the activity log. The change itself is already saved, so a failed log line is reported, not thrown. */
async function log(s: HrmsScope, action: string, detail?: string): Promise<void> {
  const res = await db().from(LG).insert({ ...scopeCols(s), by_name: s.actor, action, detail: detail ?? null });
  if (res.error) logger.warn(`[hrms-recruitment] could not write the activity log (${action}): ${res.error.message}`);
}

async function findOpening(s: HrmsScope, id: string): Promise<Row | null> {
  return must(await scoped(db().from(OP).select('*'), s).eq('id', id).maybeSingle()) as Row | null;
}
async function mustOpening(s: HrmsScope, id: string): Promise<Row> {
  const o = await findOpening(s, id);
  if (!o) throw notFound('That opening no longer exists.');
  return o;
}
async function findCandidate(s: HrmsScope, id: string): Promise<Row | null> {
  return must(await scoped(db().from(CA).select('*'), s).eq('id', id).maybeSingle()) as Row | null;
}
async function mustCandidate(s: HrmsScope, id: string): Promise<Row> {
  const c = await findCandidate(s, id);
  if (!c) throw notFound('That candidate no longer exists.');
  return c;
}
async function findOffer(s: HrmsScope, candidateId: string): Promise<Row | null> {
  return must(await scoped(db().from(OF).select('*'), s).eq('candidate_id', candidateId).maybeSingle()) as Row | null;
}

/** One opening with its approval trail, in the wire shape. */
async function openingWire(s: HrmsScope, opening: Row): Promise<Row> {
  const appr = await scoped(db().from(AP).select('*'), s).eq('opening_id', opening.id)
    .order('on_date', { ascending: true }).order('created_at', { ascending: true });
  return openingOut(opening, must(appr) as Row[]);
}

/** One candidate with its history, scorecards and offer, in the wire shape. */
async function candidateWire(s: HrmsScope, candidate: Row): Promise<Row> {
  const [moves, cards, offer] = await Promise.all([
    scoped(db().from(MV).select('*'), s).eq('candidate_id', candidate.id).order('on_date', { ascending: true }).order('created_at', { ascending: true }),
    scoped(db().from(SC).select('*'), s).eq('candidate_id', candidate.id).order('on_date', { ascending: true }).order('created_at', { ascending: true }),
    findOffer(s, String(candidate.id)),
  ]);
  return candidateOut(candidate, must(moves) as Row[], must(cards) as Row[], offer);
}

const addApproval = (s: HrmsScope, openingId: unknown, decision: string, note: string, on: string) =>
  db().from(AP).insert({ ...scopeCols(s), opening_id: openingId, decision, by_name: s.actor, on_date: on, note: note.trim() });

const addMove = (s: HrmsScope, candidateId: unknown, from: Stage | null, to: Stage, on: string, reason: RejectCode | null, note: string) =>
  db().from(MV).insert({ ...scopeCols(s), candidate_id: candidateId, from_stage: from, to_stage: to, on_date: on, by_name: s.actor, reason, note: note.trim() });

// ───────────────────────────── the approved-seats check ─────────────────────────────
/** A department's or location's own name, for the refusal sentence. Missing row -> the dashboard's generic wording. */
async function nameOf(s: HrmsScope, table: string, id: string | null, fallback: string): Promise<string> {
  if (!id) return fallback;
  const row = must(await scoped(db().from(table).select('name'), s).eq('id', id).maybeSingle()) as Row | null;
  return String(row?.name ?? '').trim() || fallback;
}

/**
 * The dashboard's openingRoom, with EVERY figure counted here: `committed` and `otherUnfilled` from this slice's own
 * rows, and `approved` / `hasLine` from the workforce plan (phase 15, planning.service → approvedFor). The names in the
 * sentence are read from the masters too, so nothing a caller sends can change the outcome or the wording. Throws the
 * dashboard's own message when there is not enough room.
 */
async function assertRoom(s: HrmsScope, opening: Row, prefix: string): Promise<void> {
  const deptId = opening.department_id ? String(opening.department_id) : null;
  const locId = opening.location_id ? String(opening.location_id) : null;

  // People there or joining by the year end, in the same department and location. Mirrors isEmployedOn with
  // includeOnboarding = true: joined on or before the date, not exited, and still there on that date if they are leaving.
  let committed = 0;
  if (deptId && locId) {
    const rows = await fetchAll<Row>((from, to) => scoped(
      db().from('hrms_employees').select('id, status, join_date, last_working_date'), s,
    ).eq('department_id', deptId).eq('location_id', locId).is('deleted_at', null).range(from, to));
    committed = rows.filter((e) => {
      const join = e.join_date ? String(e.join_date) : '';
      if (!join || join > FY_END_DATE) return false;
      const lwd = e.last_working_date ? String(e.last_working_date) : '';
      if (lwd) return lwd >= FY_END_DATE;
      return String(e.status ?? '') !== 'exited';
    }).length;
  }

  // Seats the department's OTHER live openings still hold.
  let otherUnfilled = 0;
  if (deptId && locId) {
    const rows = await fetchAll<Row>((from, to) => scoped(
      db().from(OP).select('id, status, headcount, filled'), s,
    ).eq('department_id', deptId).eq('location_id', locId).range(from, to));
    otherUnfilled = rows
      .filter((x) => String(x.id) !== String(opening.id) && isLiveOpening(String(x.status ?? '')))
      .reduce((sum, x) => sum + seatsLeft({ headcount: Number(x.headcount ?? 0), filled: Number(x.filled ?? 0) }), 0);
  }

  // What the WORKFORCE PLAN approves for that department and location by the year end, and the names for the sentence.
  const [seats, department, location] = await Promise.all([
    approvedFor(s, deptId, locId),
    nameOf(s, 'hrms_departments', deptId, 'this department'),
    nameOf(s, 'hrms_locations', locId, 'this location'),
  ]);

  const check = headcountRoom(
    {
      hasLine: seats.hasLine,
      approved: Math.max(0, Math.round(seats.approved)),
      committed,
      otherUnfilled,
      need: seatsLeft({ headcount: Number(opening.headcount ?? 0), filled: Number(opening.filled ?? 0) }),
    },
    { department, location, fyEndLabel: FY_END_LABEL },
  );
  if (!check.ok) throw invalid(prefix ? `${prefix} ${check.message}` : check.message);
}

// ───────────────────────────── bootstrap ─────────────────────────────
/** Everything Recruitment needs for the org in one call. `today` is the server's date in India, used by the dashboard. */
export async function recruitmentBootstrap(s: HrmsScope) {
  const [openings, approvals, candidates, moves, cards, offers, entries] = await Promise.all([
    listOpenings(s), listApprovals(s), listCandidates(s), listMoves(s), listScorecards(s), listOffers(s), listLog(s),
  ]);
  const apprBy = groupBy(approvals, 'opening_id');
  const moveBy = groupBy(moves, 'candidate_id');
  const cardBy = groupBy(cards, 'candidate_id');
  const offerBy = new Map<string, Row>();
  for (const o of offers) offerBy.set(String(o.candidate_id), o);

  return {
    openings: openings.map((o) => openingOut(o, apprBy.get(String(o.id)) ?? [])),
    candidates: candidates.map((c) => candidateOut(
      c, moveBy.get(String(c.id)) ?? [], cardBy.get(String(c.id)) ?? [], offerBy.get(String(c.id)) ?? null,
    )),
    log: entries.map(logOut),
    today: todayIst(),
    server_time: new Date().toISOString(),
  };
}

// ───────────────────────────── openings ─────────────────────────────
export interface OpeningInput {
  id?: string;
  title: string;
  department_id?: string | null;
  location_id?: string | null;
  designation_id?: string | null;
  hiring_manager_id?: string | null;
  headcount: number;
  band_min: number;
  band_max: number;
}

/** Create or edit an opening. The dashboard's saveOpening. */
export async function saveOpening(s: HrmsScope, input: OpeningInput): Promise<Row> {
  const existing = input.id ? await findOpening(s, input.id) : null;
  if (input.id && !existing) throw notFound('That opening no longer exists.');
  if (existing && String(existing.status) === 'filled') throw invalid('A filled opening cannot be edited.');

  const filled = existing ? Number(existing.filled ?? 0) : 0;
  const fields = {
    title: input.title,
    departmentId: input.department_id ?? null,
    locationId: input.location_id ?? null,
    designationId: input.designation_id ?? null,
    hiringManagerId: input.hiring_manager_id ?? null,
    headcount: Math.round(input.headcount),
    bandMin: Math.round(input.band_min),
    bandMax: Math.round(input.band_max),
    filled,
  };
  const problem = validateOpening(fields);
  if (problem) throw invalid(problem);

  const cols = {
    title: fields.title.trim(),
    department_id: fields.departmentId,
    location_id: fields.locationId,
    designation_id: fields.designationId,
    hiring_manager_id: fields.hiringManagerId,
    headcount: fields.headcount,
    band_min: fields.bandMin,
    band_max: fields.bandMax,
  };

  if (existing) {
    // A live opening cannot grow past what the plan approves — checked against the headcount being saved.
    if (isLiveOpening(String(existing.status))) {
      await assertRoom(s, { ...existing, ...cols }, '');
    }
    const upd = await scoped(db().from(OP).update({ ...cols, updated_at: new Date().toISOString() }), s).eq('id', existing.id).select('*').single();
    if (upd.error) throw fail(upd.error);
    await log(s, 'Opening updated', cols.title);
    return openingWire(s, upd.data as Row);
  }

  const ins = await db().from(OP).insert({
    ...scopeCols(s), ...cols, filled: 0, status: 'draft', created_on: todayIst(), hold_reason: '',
  }).select('*').single();
  if (ins.error) throw fail(ins.error);
  await log(s, 'Opening created', cols.title);
  return openingWire(s, ins.data as Row);
}

/** Delete a draft opening. The dashboard's deleteOpening. */
export async function deleteOpening(s: HrmsScope, id: string): Promise<{ id: string; deleted: true }> {
  const o = await mustOpening(s, id);
  if (String(o.status) !== 'draft') throw invalid('Only a draft can be deleted. Put a live opening on hold instead.');
  const kids = must(await scoped(db().from(CA).select('id'), s).eq('opening_id', id).limit(1)) as Row[];
  if (kids.length) throw invalid('This opening has candidates, so it cannot be deleted.');
  const del = await scoped(db().from(OP).delete(), s).eq('id', id);
  if (del.error) throw fail(del.error);
  await log(s, 'Opening deleted', String(o.title));
  return { id, deleted: true };
}

/** Send a draft for approval. The dashboard's submitOpening. */
export async function submitOpening(s: HrmsScope, id: string, note: string): Promise<Row> {
  const o = await mustOpening(s, id);
  if (String(o.status) !== 'draft') throw invalid('Only a draft can be sent for approval.');
  const problem = validateOpening({
    title: String(o.title ?? ''),
    departmentId: o.department_id ? String(o.department_id) : null,
    locationId: o.location_id ? String(o.location_id) : null,
    designationId: o.designation_id ? String(o.designation_id) : null,
    hiringManagerId: o.hiring_manager_id ? String(o.hiring_manager_id) : null,
    headcount: Number(o.headcount ?? 0),
    bandMin: Number(o.band_min ?? 0),
    bandMax: Number(o.band_max ?? 0),
    filled: Number(o.filled ?? 0),
  });
  if (problem) throw invalid(problem);

  const today = todayIst();
  const upd = await scoped(db().from(OP).update({ status: 'pending_approval', updated_at: new Date().toISOString() }), s).eq('id', id).select('*').single();
  if (upd.error) throw fail(upd.error);
  const appr = await addApproval(s, id, 'submitted', note, today);
  if (appr.error) throw fail(appr.error);
  await log(s, 'Opening sent for approval', String(o.title));
  return openingWire(s, upd.data as Row);
}

/** Approve or reject a pending opening. The dashboard's decideOpening. */
export async function decideOpening(s: HrmsScope, id: string, decision: 'approve' | 'reject', note: string): Promise<Row> {
  const o = await mustOpening(s, id);
  if (String(o.status) !== 'pending_approval') throw invalid('This opening is not waiting for approval.');
  if (decision === 'reject') {
    const r = needRejectNote(note);
    if (r) throw invalid(r);
  } else {
    await assertRoom(s, o, 'Cannot go live.');
  }

  const today = todayIst();
  const patch = decision === 'approve'
    ? { status: 'open', opened_on: today, updated_at: new Date().toISOString() }
    : { status: 'draft', updated_at: new Date().toISOString() };
  const upd = await scoped(db().from(OP).update(patch), s).eq('id', id).select('*').single();
  if (upd.error) throw fail(upd.error);
  const appr = await addApproval(s, id, decision === 'approve' ? 'approved' : 'rejected', note, today);
  if (appr.error) throw fail(appr.error);
  await log(s, decision === 'approve' ? 'Opening approved' : 'Opening rejected', String(o.title));
  return openingWire(s, upd.data as Row);
}

/** Put an open opening on hold. The dashboard's holdOpening. */
export async function holdOpening(s: HrmsScope, id: string, reason: string): Promise<Row> {
  const o = await mustOpening(s, id);
  if (String(o.status) !== 'open') throw invalid('Only an open opening can be put on hold.');
  const r = needHoldReason(reason);
  if (r) throw invalid(r);

  const today = todayIst();
  const upd = await scoped(db().from(OP).update({ status: 'on_hold', hold_reason: reason.trim(), updated_at: new Date().toISOString() }), s).eq('id', id).select('*').single();
  if (upd.error) throw fail(upd.error);
  const appr = await addApproval(s, id, 'held', reason, today);
  if (appr.error) throw fail(appr.error);
  await log(s, 'Opening put on hold', String(o.title));
  return openingWire(s, upd.data as Row);
}

/** Take an opening off hold. The dashboard's resumeOpening. */
export async function resumeOpening(s: HrmsScope, id: string): Promise<Row> {
  const o = await mustOpening(s, id);
  if (String(o.status) !== 'on_hold') throw invalid('This opening is not on hold.');
  await assertRoom(s, o, 'Cannot resume.');

  const today = todayIst();
  const upd = await scoped(db().from(OP).update({ status: 'open', hold_reason: '', updated_at: new Date().toISOString() }), s).eq('id', id).select('*').single();
  if (upd.error) throw fail(upd.error);
  const appr = await addApproval(s, id, 'resumed', '', today);
  if (appr.error) throw fail(appr.error);
  await log(s, 'Opening resumed', String(o.title));
  return openingWire(s, upd.data as Row);
}

// ───────────────────────────── candidates ─────────────────────────────
export interface CandidateInput {
  opening_id: string;
  name: string;
  email: string;
  mobile: string;
  source: Source;
  experience_years: number;
  expected_ctc: number;
  notice_days: number;
}

/** Add a candidate to an open opening. The dashboard's addCandidate, checks in the same order. */
export async function addCandidate(s: HrmsScope, input: CandidateInput): Promise<Row> {
  const o = await findOpening(s, input.opening_id);
  if (!o) throw invalid('Choose an opening.');
  const status = String(o.status);
  if (status !== 'open') {
    throw invalid(status === 'on_hold'
      ? 'This opening is on hold. Resume it before adding candidates.'
      : 'Candidates can be added only to an open opening.');
  }

  const { name, error: nameErr } = validateCandidateName(input.name);
  if (nameErr) throw invalid(nameErr);
  const emailErr = validateEmail(input.email);
  if (emailErr) throw invalid(emailErr);
  const { mobile, error: mobileErr } = normaliseMobile(input.mobile);
  if (mobileErr) throw invalid(mobileErr);
  const numErr = validateCandidateNumbers({
    experienceYears: input.experience_years, expectedCtc: input.expected_ctc, noticeDays: input.notice_days,
  });
  if (numErr) throw invalid(numErr);

  const email = input.email.trim();
  // One application per email per opening, as the dashboard states it. Checked here, case-insensitively, rather than
  // leaning on the unique index alone: the index is on lower(btrim(email)) and is the race backstop, but a caller
  // deserves this sentence and not a database error, and the comparison must not depend on how the row was typed.
  const sameEmail = must(await scoped(db().from(CA).select('email'), s).eq('opening_id', input.opening_id)) as Row[];
  if (sameEmail.some((r) => String(r.email ?? '').trim().toLowerCase() === email.toLowerCase())) {
    throw invalid('This email is already on this opening.');
  }

  const today = todayIst();
  const ins = await db().from(CA).insert({
    ...scopeCols(s), opening_id: input.opening_id, name, email, mobile, source: input.source, applied_on: today,
    experience_years: input.experience_years, expected_ctc: Math.round(input.expected_ctc),
    notice_days: Math.round(input.notice_days), stage: 'applied', notes: '',
  }).select('*').single();
  if (ins.error) {
    // The unique index is the backstop for the same rule the dashboard states; both say the same thing.
    if (isUniqueViolation(ins.error)) throw invalid('This email is already on this opening.');
    throw fail(ins.error);
  }
  const row = ins.data as Row;
  const mv = await addMove(s, row.id, null, 'applied', today, null, '');
  if (mv.error) throw fail(mv.error);
  await log(s, 'Candidate added', `${name} for ${String(o.title)}`);
  return candidateWire(s, row);
}

const offerStatusOf = (offer: Row | null): OfferStatus | null => (offer ? (String(offer.status) as OfferStatus) : null);

/** Move a candidate between stages. The dashboard's moveCandidate. */
export async function moveCandidate(s: HrmsScope, id: string, to: Stage, reason: RejectCode | undefined, note: string): Promise<Row> {
  const c = await mustCandidate(s, id);
  const offer = await findOffer(s, id);
  const refusal = canMove(
    {
      stage: String(c.stage) as Stage,
      convertedEmployeeId: c.converted_employee_id ? String(c.converted_employee_id) : null,
      offerStatus: offerStatusOf(offer),
    },
    to,
  );
  if (refusal) throw invalid(refusal);
  if (to === 'rejected' && !reason) throw invalid('Choose a reason code before rejecting. It keeps the process fair and reviewable.');

  const from = String(c.stage) as Stage;
  const today = todayIst();
  const upd = await scoped(db().from(CA).update({
    stage: to, reject_reason: to === 'rejected' ? reason : null, updated_at: new Date().toISOString(),
  }), s).eq('id', id).select('*').single();
  if (upd.error) throw fail(upd.error);
  const mv = await addMove(s, id, from, to, today, to === 'rejected' ? (reason ?? null) : null, note);
  if (mv.error) throw fail(mv.error);
  await log(s, 'Candidate stage changed', `${String(c.name)}: ${from} to ${to}`);
  return candidateWire(s, upd.data as Row);
}

/** Save the free-text notes on a candidate. The dashboard's setCandidateNotes. */
export async function setCandidateNotes(s: HrmsScope, id: string, notes: string): Promise<Row> {
  await mustCandidate(s, id);
  const upd = await scoped(db().from(CA).update({ notes, updated_at: new Date().toISOString() }), s).eq('id', id).select('*').single();
  if (upd.error) throw fail(upd.error);
  return candidateWire(s, upd.data as Row);
}

export interface ScorecardInput {
  round: string;
  interviewer_id?: string | null;
  ratings: { competency: string; rating: number; comment?: string }[];
  summary?: string;
}

/** Add an interview scorecard. The dashboard's addScorecard. */
export async function addScorecard(s: HrmsScope, candidateId: string, input: ScorecardInput): Promise<Row> {
  const c = await mustCandidate(s, candidateId);
  if (c.converted_employee_id) throw invalid('This person is already an employee.');
  const problem = validateScorecard({
    round: input.round, interviewerId: input.interviewer_id ?? null, ratings: input.ratings,
  });
  if (problem) throw invalid(problem);

  const ins = await db().from(SC).insert({
    ...scopeCols(s), candidate_id: candidateId, round: input.round.trim(), interviewer_id: input.interviewer_id ?? null,
    on_date: todayIst(),
    ratings: input.ratings.map((r) => ({
      competency: r.competency.trim(), rating: Math.round(r.rating), ...(r.comment?.trim() ? { comment: r.comment.trim() } : {}),
    })),
    summary: input.summary?.trim() ?? '',
  });
  if (ins.error) throw fail(ins.error);
  await log(s, 'Scorecard added', `${String(c.name)}: ${input.round.trim()}`);
  return candidateWire(s, c);
}

/** Remove a scorecard. The dashboard's removeScorecard (which is forgiving about one that has gone). */
export async function removeScorecard(s: HrmsScope, candidateId: string, scorecardId: string): Promise<Row> {
  const c = await mustCandidate(s, candidateId);
  const del = await scoped(db().from(SC).delete(), s).eq('candidate_id', candidateId).eq('id', scorecardId);
  if (del.error) throw fail(del.error);
  await log(s, 'Scorecard removed', String(c.name));
  return candidateWire(s, c);
}

// ───────────────────────────── offers ─────────────────────────────
export interface OfferInput { ctc: number; joining_date: string; structure_id?: string | null }

/** Create or change the draft offer. The dashboard's saveOffer. Warnings are returned, never thrown. */
export async function saveOffer(s: HrmsScope, candidateId: string, input: OfferInput): Promise<Row> {
  const c = await mustCandidate(s, candidateId);
  const existing = await findOffer(s, candidateId);
  const status = offerStatusOf(existing);
  if (status === 'accepted' || status === 'declined') throw invalid('This offer is closed, so it cannot be changed.');
  if (String(c.stage) === 'rejected') throw invalid('Reopen the candidate before making an offer.');

  const opening = await findOpening(s, String(c.opening_id));
  const { error, warnings } = validateOffer(
    { ctc: input.ctc, joiningDate: input.joining_date, structureId: input.structure_id ?? null },
    opening ? { bandMin: Number(opening.band_min ?? 0), bandMax: Number(opening.band_max ?? 0) } : null,
    todayIst(),
  );
  if (error) throw invalid(error);

  const cols = {
    ctc: Math.round(input.ctc), joining_date: input.joining_date, structure_id: input.structure_id ?? null, status: 'draft',
  };
  if (existing) {
    const upd = await scoped(db().from(OF).update({ ...cols, updated_at: new Date().toISOString() }), s).eq('candidate_id', candidateId);
    if (upd.error) throw fail(upd.error);
  } else {
    const ins = await db().from(OF).insert({ ...scopeCols(s), candidate_id: candidateId, ...cols });
    if (ins.error) {
      if (isUniqueViolation(ins.error)) throw invalid('This candidate already has an offer.');
      throw fail(ins.error);
    }
  }
  await log(s, 'Offer saved', String(c.name));
  const wire = await candidateWire(s, c);
  return { ...wire, warnings };
}

/** Mark the offer extended. The dashboard's extendOffer — a SIMULATION there and here: no letter or e-mail is sent. */
export async function extendOffer(s: HrmsScope, candidateId: string): Promise<Row> {
  const c = await mustCandidate(s, candidateId);
  const offer = await findOffer(s, candidateId);
  if (!offer) throw invalid('Save the offer first.');
  if (String(offer.status) !== 'draft') throw invalid('This offer is already extended.');

  const today = todayIst();
  const upd = await scoped(db().from(OF).update({ status: 'extended', extended_on: today, updated_at: new Date().toISOString() }), s).eq('candidate_id', candidateId);
  if (upd.error) throw fail(upd.error);

  let row = c;
  if (String(c.stage) !== 'offer') {
    const mv = await addMove(s, candidateId, String(c.stage) as Stage, 'offer', today, null, '');
    if (mv.error) throw fail(mv.error);
    const cu = await scoped(db().from(CA).update({ stage: 'offer', reject_reason: null, updated_at: new Date().toISOString() }), s).eq('id', candidateId).select('*').single();
    if (cu.error) throw fail(cu.error);
    row = cu.data as Row;
  }
  await log(s, 'Offer extended', String(c.name));
  return candidateWire(s, row);
}

/** Record the candidate's answer. The dashboard's decideOffer. */
export async function decideOffer(s: HrmsScope, candidateId: string, decision: 'accepted' | 'declined'): Promise<Row> {
  const c = await mustCandidate(s, candidateId);
  const offer = await findOffer(s, candidateId);
  if (!offer || String(offer.status) !== 'extended') throw invalid('Only an extended offer can be accepted or declined.');

  const today = todayIst();
  const upd = await scoped(db().from(OF).update({ status: decision, decided_on: today, updated_at: new Date().toISOString() }), s).eq('candidate_id', candidateId);
  if (upd.error) throw fail(upd.error);

  const from = String(c.stage) as Stage;
  const to: Stage = decision === 'accepted' ? 'hired' : 'rejected';
  const mv = await addMove(
    s, candidateId, from, to, today, decision === 'accepted' ? null : 'withdrew',
    decision === 'accepted' ? 'Offer accepted' : 'Offer declined by the candidate',
  );
  if (mv.error) throw fail(mv.error);
  const cu = await scoped(db().from(CA).update({
    stage: to, reject_reason: decision === 'accepted' ? null : 'withdrew', updated_at: new Date().toISOString(),
  }), s).eq('id', candidateId).select('*').single();
  if (cu.error) throw fail(cu.error);
  await log(s, decision === 'accepted' ? 'Offer accepted' : 'Offer declined', String(c.name));
  return candidateWire(s, cu.data as Row);
}

// ───────────────────────────── conversion ─────────────────────────────
export interface ConvertInput { employee_id: string; dob: string; gender: 'male' | 'female' | 'other' }

/**
 * Record that a hired candidate became an employee, and fill one seat. The dashboard's convertToEmployee, minus the part
 * that creates the employee: that is the lifecycle path's job (startOnboarding), which already writes to the server, and
 * it hands us the employee it made. On the last seat the opening closes as `filled`, exactly as the dashboard does it.
 *
 * dob / gender are validated with the dashboard's words but NOT stored here — they live on the employee record. They are
 * accepted so that a conversion refused for an impossible date of birth is refused with the same sentence, before the
 * seat is filled.
 */
export async function convertCandidate(s: HrmsScope, candidateId: string, input: ConvertInput): Promise<Row> {
  const c = await mustCandidate(s, candidateId);
  if (c.converted_employee_id) throw invalid('Already converted to an employee.');
  const offer = await findOffer(s, candidateId);
  if (String(c.stage) !== 'hired' || !offer || String(offer.status) !== 'accepted') {
    throw invalid('Only a candidate with an accepted offer can be converted.');
  }
  const opening = await findOpening(s, String(c.opening_id));
  if (!opening) throw invalid('The opening no longer exists.');
  if (seatsLeft({ headcount: Number(opening.headcount ?? 0), filled: Number(opening.filled ?? 0) }) < 1) {
    throw invalid('Every seat on this opening is already filled.');
  }
  const ageProblem = validateConversionAge(input.dob, String(offer.joining_date), todayIst());
  if (ageProblem) throw invalid(ageProblem);

  const cu = await scoped(db().from(CA).update({
    converted_employee_id: input.employee_id, updated_at: new Date().toISOString(),
  }), s).eq('id', candidateId).is('converted_employee_id', null).select('*').single();
  // A second conversion of the same candidate finds no row to update: the filter above is what makes one seat, one hire.
  if (cu.error) throw fail(cu.error);
  if (!cu.data) throw invalid('Already converted to an employee.');

  const filled = Number(opening.filled ?? 0) + 1;
  const headcount = Number(opening.headcount ?? 0);
  const today = todayIst();
  const patch: Row = { filled, updated_at: new Date().toISOString() };
  if (filled >= headcount) { patch.status = 'filled'; patch.closed_on = today; patch.hold_reason = ''; }
  const ou = await scoped(db().from(OP).update(patch), s).eq('id', opening.id).select('*').single();
  if (ou.error) throw fail(ou.error);
  if (filled >= headcount) {
    const appr = await addApproval(s, opening.id, 'filled', `${String(c.name)} joined the last seat.`, today);
    if (appr.error) throw fail(appr.error);
  }

  await log(s, 'Candidate converted to employee', `${String(c.name)} for ${String(opening.title)}`);
  return {
    candidate: await candidateWire(s, cu.data as Row),
    opening: await openingWire(s, ou.data as Row),
  };
}
