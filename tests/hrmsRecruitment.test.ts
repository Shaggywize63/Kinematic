/**
 * HRMS phase 13 (Recruitment on the server), driven over HTTP through the real router and services against the in-memory
 * PostgREST double (tests/helpers/hrmsFakeDb.ts).
 *
 * What it pins, in the dashboard's own words (lib/hrms/hiring/store.ts + engines.ts):
 *   - the bootstrap starts BLANK — this slice deliberately seeds nothing;
 *   - an opening's lifecycle (draft -> pending_approval -> open -> on_hold -> filled) and every refusal along it;
 *   - the approved-seats check: every figure in it is the server's own, read from the workforce plan (phase 15), and a
 *     figure a caller sends alongside cannot change the answer;
 *   - candidates: added only to an open opening, unique email per opening, the stage-move rules, scorecards;
 *   - offers: validation, band warnings that never refuse, extend, accept / decline;
 *   - conversion: one seat per hire, the last seat closing the opening, and no second conversion;
 *   - tenant scoping: another org cannot see or touch these rows.
 */
import express from 'express';
import request from 'supertest';
import { logger } from '../src/lib/logger';

jest.mock('../src/lib/supabase', () => {
  const { createHrmsFakeDb } = require('./helpers/hrmsFakeDb');
  const db = createHrmsFakeDb();
  return { __db: db, supabaseAdmin: db.client, supabase: db.client, getUserClient: () => db.client };
});

import hrmsRouter from '../src/routes/hrms.routes';
import type { HrmsFakeDb, Row } from './helpers/hrmsFakeDb';
import { IDS, MASTER, OTHER_ORG, seedCompany, seedPeople } from './helpers/hrmsPayrollScenario';
import { todayIst } from '../src/services/hrms/recruitment/engine';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fake = (require('../src/lib/supabase') as { __db: HrmsFakeDb }).__db;

let user: any = MASTER;
const app = express();
app.use(express.json({ limit: '5mb' }));
app.use((req: any, _res, next) => { req.user = user; next(); });
app.use('/hrms', hrmsRouter);
const api = () => request(app);
const P = '/hrms/recruitment';
const UNKNOWN = '99999999-9999-4999-8999-999999999999';
const TODAY = todayIst();
/** A joining date comfortably in the future, so "cannot be in the past" never fires by accident. */
const FUTURE = `${Number(TODAY.slice(0, 4)) + 1}-06-01`;

const ok = (res: request.Response, status = 200): any => {
  expect({ status: res.status, body: res.status === status ? undefined : res.body }).toEqual({ status, body: undefined });
  return res.body.data ?? res.body;
};
const refused = (res: request.Response, status: number, code: string, error?: string | RegExp): void => {
  expect(res.status).toBe(status);
  expect(res.body).toMatchObject({ success: false, code });
  if (typeof error === 'string') expect(res.body.error).toBe(error);
  else if (error) expect(res.body.error).toMatch(error);
};

let people: Record<string, Row>;
beforeAll(() => { process.env.HRMS_DATA_KEY = 'api-test-hrms-data-key-0123456789abcdef'; });
beforeEach(() => {
  fake.reset(); user = MASTER; seedCompany(fake); people = seedPeople(fake);
  for (const level of ['error', 'warn'] as const) jest.spyOn(logger, level).mockImplementation((() => undefined) as never);
});
afterEach(() => { jest.restoreAllMocks(); });

const boot = async () => ok(await api().get(`${P}/bootstrap`));

/**
 * The seeded company has six people in Sales at Delhi HQ (aarav, chitra, dev, esha, gus and fay, who is still
 * onboarding and counts because joiners count), so a plan must approve more than six for a Delhi Sales seat to be free.
 */
const COMMITTED_DELHI_SALES = 6;

/**
 * Since phase 15 the approved figure is the PLAN's, not the request's, so these tests write it where the screen does:
 * through the planning API. Adding the line starts its twelve cells from the people already there, and the year-end
 * cell is then set to the figure the test wants. Called again, it raises the same line.
 */
const PLAN = '/hrms/planning';
const FY_END_MONTH = '2027-03';
async function setPlan(approved: number, where: { department_id?: string; location_id?: string } = {}): Promise<void> {
  const dep = where.department_id ?? IDS.DEP;
  const loc = where.location_id ?? IDS.LOC_DEL;
  const found = (p: Row): Row | undefined => p.lines.find((l: Row) => l.department_id === dep && l.location_id === loc);
  let line = found(ok(await api().get(`${PLAN}/bootstrap`)).plan);
  if (!line) line = found(ok(await api().post(`${PLAN}/plan/lines`).send({ department_id: dep, location_id: loc })));
  ok(await api().post(`${PLAN}/plan/cells`).send({ changes: [{ line_id: line!.id, month: FY_END_MONTH, value: approved }] }));
}

/** A plan figure a caller might send in the body. It is ignored — kept here to prove exactly that. */
const declared = (approved: number) => ({
  has_line: true, approved, department_name: 'Fictional dept', location_name: 'Fictional place', fy_end_label: 'March 2099',
});

const OPENING = {
  title: 'Area Sales Executive',
  department_id: IDS.DEP,
  location_id: IDS.LOC_DEL,
  designation_id: IDS.DSG,
  hiring_manager_id: null as string | null,
  headcount: 1,
  band_min: 400_000,
  band_max: 700_000,
};
const openingBody = (over: Row = {}) => ({ ...OPENING, hiring_manager_id: people.aarav!.id, ...over });

/** A draft opening. */
const makeDraft = async (over: Row = {}): Promise<Row> => ok(await api().post(`${P}/openings`).send(openingBody(over)));
/**
 * An opening taken all the way live, with enough plan room for its seats. `roomFor` raises the plan when other live
 * openings in the same place already hold seats — the server counts those, so a second opening needs room for both.
 */
async function makeOpen(over: Row = {}, roomFor = 0): Promise<Row> {
  const d = await makeDraft(over);
  await api().post(`${P}/openings/${d.id}/submit`).send({});
  const seats = Number(over.headcount ?? OPENING.headcount);
  await setPlan(COMMITTED_DELHI_SALES + seats + roomFor);
  return ok(await api().post(`${P}/openings/${d.id}/decide`).send({ decision: 'approve' }));
}

const CANDIDATE = {
  name: 'Rohit Sharma',
  email: 'rohit@example.com',
  mobile: '9876500011',
  source: 'referral',
  experience_years: 4,
  expected_ctc: 600_000,
  notice_days: 30,
};
async function makeCandidate(openingId: string, over: Row = {}): Promise<Row> {
  return ok(await api().post(`${P}/candidates`).send({ ...CANDIDATE, opening_id: openingId, ...over }));
}

/** Walk a candidate to an accepted offer: the only state a conversion is allowed from. */
async function makeHired(openingId: string, over: Row = {}): Promise<Row> {
  const c = await makeCandidate(openingId, over);
  await api().post(`${P}/candidates/${c.id}/offer`).send({ ctc: 600_000, joining_date: FUTURE, structure_id: IDS.STD });
  await api().post(`${P}/candidates/${c.id}/offer/extend`).send({});
  return ok(await api().post(`${P}/candidates/${c.id}/offer/decide`).send({ decision: 'accepted' }));
}

describe('bootstrap', () => {
  it('starts blank — this slice seeds nothing', async () => {
    const b = await boot();
    expect(b).toMatchObject({ openings: [], candidates: [], log: [], today: TODAY });
    expect(typeof b.server_time).toBe('string');
  });

  it('returns openings with their approval trail and candidates with history, scorecards and offer', async () => {
    const o = await makeOpen();
    await makeHired(o.id);
    const b = await boot();

    expect(b.openings).toHaveLength(1);
    expect(b.openings[0]).toMatchObject({ id: o.id, status: 'open', headcount: 1, filled: 0, opened_on: TODAY });
    expect(b.openings[0].approvals.map((a: Row) => a.decision)).toEqual(['submitted', 'approved']);

    expect(b.candidates).toHaveLength(1);
    const c = b.candidates[0];
    expect(c).toMatchObject({ opening_id: o.id, name: CANDIDATE.name, stage: 'hired', applied_on: TODAY });
    // applied -> offer (on extend) -> hired (on accept), in order.
    expect(c.history.map((h: Row) => h.to)).toEqual(['applied', 'offer', 'hired']);
    expect(c.offer).toMatchObject({ status: 'accepted', ctc: 600_000, joining_date: FUTURE, decided_on: TODAY });
    expect(b.log.length).toBeGreaterThan(0);
  });
});

describe('openings — the lifecycle', () => {
  it('creates a draft and keeps the dashboard\'s validation words', async () => {
    const d = await makeDraft();
    expect(d).toMatchObject({ status: 'draft', filled: 0, created_on: TODAY, approvals: [] });

    refused(await api().post(`${P}/openings`).send(openingBody({ title: '   ' })), 400, 'VALIDATION', 'Give the opening a title.');
    refused(await api().post(`${P}/openings`).send(openingBody({ department_id: null })), 400, 'VALIDATION', 'Choose a department.');
    refused(await api().post(`${P}/openings`).send(openingBody({ location_id: null })), 400, 'VALIDATION', 'Choose a location.');
    refused(await api().post(`${P}/openings`).send(openingBody({ designation_id: null })), 400, 'VALIDATION', 'Choose a designation.');
    refused(await api().post(`${P}/openings`).send(openingBody({ hiring_manager_id: null })), 400, 'VALIDATION', 'Choose a hiring manager.');
    refused(await api().post(`${P}/openings`).send(openingBody({ headcount: 0 })), 400, 'VALIDATION', 'Headcount is a whole number from 1 to 50.');
    refused(await api().post(`${P}/openings`).send(openingBody({ headcount: 51 })), 400, 'VALIDATION', 'Headcount is a whole number from 1 to 50.');
    refused(await api().post(`${P}/openings`).send(openingBody({ band_min: 0 })), 400, 'VALIDATION', 'Enter the pay band as annual CTC in rupees.');
    refused(await api().post(`${P}/openings`).send(openingBody({ band_min: 900_000 })), 400, 'VALIDATION', 'The top of the band must not be below the bottom.');
    refused(await api().post(`${P}/openings`).send(openingBody({ band_max: 200_000_000 })), 400, 'VALIDATION', 'That band is above ₹10 crore, check the amount.');
  });

  it('edits a draft, and refuses an edit once the opening is filled', async () => {
    const d = await makeDraft();
    const edited = ok(await api().post(`${P}/openings`).send(openingBody({ id: d.id, title: 'Senior Area Sales Executive' })));
    expect(edited).toMatchObject({ id: d.id, title: 'Senior Area Sales Executive' });

    // Take one all the way to filled, then try to edit it.
    const open = await makeOpen();
    const hired = await makeHired(open.id);
    await api().post(`${P}/candidates/${hired.id}/convert`).send({ employee_id: people.gus!.id, dob: '1995-05-05', gender: 'male' });
    refused(
      await api().post(`${P}/openings`).send(openingBody({ id: open.id, title: 'Changed' })),
      400, 'VALIDATION', 'A filled opening cannot be edited.',
    );
  });

  it('refuses a headcount below the seats already filled', async () => {
    // Three seats, two of them taken: the opening is still `open` (so editable), and dropping to one seat would strand
    // a hire. Equal to the filled count is allowed — the rule is strictly below.
    const open = await makeOpen({ headcount: 3 });
    const first = await makeHired(open.id);
    await api().post(`${P}/candidates/${first.id}/convert`).send({ employee_id: people.gus!.id, dob: '1995-05-05', gender: 'male' });
    const second = await makeHired(open.id, { email: 'two@example.com', name: 'Asha Rao', mobile: '9876500022' });
    await api().post(`${P}/candidates/${second.id}/convert`).send({ employee_id: people.dev!.id, dob: '1994-04-04', gender: 'female' });

    refused(
      await api().post(`${P}/openings`).send(openingBody({ id: open.id, headcount: 1 })),
      400, 'VALIDATION', '2 seats are already filled, so headcount cannot go below that.',
    );
    expect(ok(await api().post(`${P}/openings`).send(openingBody({ id: open.id, headcount: 2 }))))
      .toMatchObject({ headcount: 2, filled: 2 });
  });

  it('deletes only a draft, and never one with candidates', async () => {
    const open = await makeOpen();
    refused(await api().post(`${P}/openings/${open.id}/delete`), 400, 'VALIDATION', 'Only a draft can be deleted. Put a live opening on hold instead.');
    await makeCandidate(open.id);

    const d = await makeDraft({ title: 'Another' });
    expect(ok(await api().post(`${P}/openings/${d.id}/delete`))).toEqual({ id: d.id, deleted: true });
    expect((await boot()).openings.map((o: Row) => o.id)).toEqual([open.id]);

    refused(await api().post(`${P}/openings/${UNKNOWN}/delete`), 404, 'NOT_FOUND', 'That opening no longer exists.');
  });

  it('sends a draft for approval, once', async () => {
    const d = await makeDraft();
    const sent = ok(await api().post(`${P}/openings/${d.id}/submit`).send({ note: 'Backfill for the Delhi beat' }));
    expect(sent).toMatchObject({ status: 'pending_approval' });
    expect(sent.approvals).toEqual([
      expect.objectContaining({ decision: 'submitted', on: TODAY, note: 'Backfill for the Delhi beat', by: MASTER.name }),
    ]);
    refused(await api().post(`${P}/openings/${d.id}/submit`).send({}), 400, 'VALIDATION', 'Only a draft can be sent for approval.');
  });

  it('rejects back to draft, and insists on a reason', async () => {
    const d = await makeDraft();
    await api().post(`${P}/openings/${d.id}/submit`).send({});
    refused(
      await api().post(`${P}/openings/${d.id}/decide`).send({ decision: 'reject', note: 'no' }),
      400, 'VALIDATION', 'Say why you are rejecting it, in a few words. The hiring manager will see this.',
    );
    const r = ok(await api().post(`${P}/openings/${d.id}/decide`).send({ decision: 'reject', note: 'Hold until the Q2 budget is signed off.' }));
    expect(r).toMatchObject({ status: 'draft' });
    expect(r.approvals.map((a: Row) => a.decision)).toEqual(['submitted', 'rejected']);
  });

  it('only decides an opening that is waiting for approval', async () => {
    const d = await makeDraft();
    refused(await api().post(`${P}/openings/${d.id}/decide`).send({ decision: 'approve' }), 400, 'VALIDATION', 'This opening is not waiting for approval.');
  });

  it('holds and resumes, with a reason for the hold', async () => {
    const open = await makeOpen();
    refused(await api().post(`${P}/openings/${open.id}/hold`).send({ reason: 'na' }), 400, 'VALIDATION', 'Give a reason for the hold, in a few words.');
    const held = ok(await api().post(`${P}/openings/${open.id}/hold`).send({ reason: 'Budget freeze until April.' }));
    expect(held).toMatchObject({ status: 'on_hold', hold_reason: 'Budget freeze until April.' });
    refused(await api().post(`${P}/openings/${open.id}/hold`).send({ reason: 'Budget freeze until April.' }), 400, 'VALIDATION', 'Only an open opening can be put on hold.');

    const resumed = ok(await api().post(`${P}/openings/${open.id}/resume`).send({}));
    expect(resumed).toMatchObject({ status: 'open', hold_reason: null });
    expect(resumed.approvals.map((a: Row) => a.decision)).toEqual(['submitted', 'approved', 'held', 'resumed']);
    refused(await api().post(`${P}/openings/${open.id}/resume`).send({}), 400, 'VALIDATION', 'This opening is not on hold.');
  });
});

describe('openings — the approved-seats check', () => {
  it('refuses to go live when the plan has no line for that department and location', async () => {
    const d = await makeDraft();
    await api().post(`${P}/openings/${d.id}/submit`).send({});
    refused(
      await api().post(`${P}/openings/${d.id}/decide`).send({ decision: 'approve' }),
      400, 'VALIDATION', /Cannot go live\. The plan has no line for Sales at Delhi HQ/,
    );
  });

  it('ignores a plan figure the caller sends: with no plan line there is still no room', async () => {
    // Phase 13 took `approved` and the names from the request, so this body alone would have taken the opening live.
    // Phase 15 reads the plan and the masters, so a generous declaration changes neither the answer nor the wording.
    const d = await makeDraft();
    await api().post(`${P}/openings/${d.id}/submit`).send({});
    refused(
      await api().post(`${P}/openings/${d.id}/decide`).send({ decision: 'approve', plan: declared(999) }),
      400, 'VALIDATION', /Cannot go live\. The plan has no line for Sales at Delhi HQ/,
    );
  });

  it('uses the plan line over anything declared, down to the names in the sentence', async () => {
    await setPlan(COMMITTED_DELHI_SALES);        // the plan covers only the people already there
    const d = await makeDraft();
    await api().post(`${P}/openings/${d.id}/submit`).send({});
    refused(
      await api().post(`${P}/openings/${d.id}/decide`).send({ decision: 'approve', plan: declared(999) }),
      400, 'VALIDATION',
      new RegExp(`The plan approves ${COMMITTED_DELHI_SALES} for Sales at Delhi HQ by March 2027\\.`),
    );
  });

  it('counts the people already there itself: a plan that only covers them leaves no room', async () => {
    await setPlan(COMMITTED_DELHI_SALES);
    const d = await makeDraft();
    await api().post(`${P}/openings/${d.id}/submit`).send({});
    refused(
      await api().post(`${P}/openings/${d.id}/decide`).send({ decision: 'approve' }),
      400, 'VALIDATION',
      new RegExp(`The plan approves ${COMMITTED_DELHI_SALES} for Sales at Delhi HQ by March 2027\\. ${COMMITTED_DELHI_SALES} are already there or joining and other open positions hold 0, which leaves 0 seats\\. This opening needs 1\\. Raise the plan`),
    );
  });

  it('starts a new plan line from the people who are there, so it does not look like a gap', async () => {
    // addPlanLine's own rule, seen from this side: the year-end cell already equals the six in Sales at Delhi HQ, so a
    // line added and never edited approves exactly the people it already has and no seat is free.
    ok(await api().post(`${PLAN}/plan/lines`).send({ department_id: IDS.DEP, location_id: IDS.LOC_DEL }));
    const d = await makeDraft();
    await api().post(`${P}/openings/${d.id}/submit`).send({});
    refused(
      await api().post(`${P}/openings/${d.id}/decide`).send({ decision: 'approve' }),
      400, 'VALIDATION', new RegExp(`The plan approves ${COMMITTED_DELHI_SALES} for Sales at Delhi HQ`),
    );
  });

  it('counts the seats another live opening holds, so two cannot share one seat', async () => {
    await makeOpen();                                  // takes the one free seat
    const second = await makeDraft({ title: 'Second' });
    await api().post(`${P}/openings/${second.id}/submit`).send({});
    refused(
      await api().post(`${P}/openings/${second.id}/decide`).send({ decision: 'approve' }),
      400, 'VALIDATION', /other open positions hold 1, which leaves 0 seats/,
    );
    // Raise the plan by one more and it fits.
    await setPlan(COMMITTED_DELHI_SALES + 2);
    expect(ok(await api().post(`${P}/openings/${second.id}/decide`).send({ decision: 'approve' })))
      .toMatchObject({ status: 'open' });
  });

  it('re-checks the room when a live opening grows', async () => {
    const open = await makeOpen();
    refused(
      await api().post(`${P}/openings`).send(openingBody({ id: open.id, headcount: 5 })),
      400, 'VALIDATION', /This opening needs 5\./,
    );
    await setPlan(COMMITTED_DELHI_SALES + 5);
    expect(ok(await api().post(`${P}/openings`).send(openingBody({ id: open.id, headcount: 5 }))))
      .toMatchObject({ headcount: 5 });
  });
});

describe('candidates', () => {
  it('adds a candidate only to an open opening', async () => {
    const draft = await makeDraft();
    refused(
      await api().post(`${P}/candidates`).send({ ...CANDIDATE, opening_id: draft.id }),
      400, 'VALIDATION', 'Candidates can be added only to an open opening.',
    );
    refused(
      await api().post(`${P}/candidates`).send({ ...CANDIDATE, opening_id: UNKNOWN }),
      400, 'VALIDATION', 'Choose an opening.',
    );

    const open = await makeOpen({ title: 'Open one' });
    await api().post(`${P}/openings/${open.id}/hold`).send({ reason: 'Budget freeze until April.' });
    refused(
      await api().post(`${P}/candidates`).send({ ...CANDIDATE, opening_id: open.id }),
      400, 'VALIDATION', 'This opening is on hold. Resume it before adding candidates.',
    );
  });

  it('checks the name, email, mobile and numbers with the dashboard\'s words', async () => {
    const open = await makeOpen();
    const bad = (over: Row) => api().post(`${P}/candidates`).send({ ...CANDIDATE, opening_id: open.id, ...over });
    refused(await bad({ name: 'Rohit' }), 400, 'VALIDATION', 'Enter the first and last name, letters only.');
    refused(await bad({ name: 'Rohit 99' }), 400, 'VALIDATION', 'Enter the first and last name, letters only.');
    refused(await bad({ email: 'not-an-email' }), 400, 'VALIDATION', 'Enter a valid email address.');
    refused(await bad({ mobile: '12345' }), 400, 'VALIDATION', 'Enter a 10-digit Indian mobile number.');
    refused(await bad({ experience_years: 51 }), 400, 'VALIDATION', 'Experience is 0 to 50 years.');
    refused(await bad({ expected_ctc: 0 }), 400, 'VALIDATION', 'Enter the expected annual CTC in rupees.');
    refused(await bad({ notice_days: 200 }), 400, 'VALIDATION', 'Notice period is 0 to 180 days.');
  });

  it('stores the mobile without spaces or a +91 prefix, and trims the name', async () => {
    const open = await makeOpen();
    const c = await makeCandidate(open.id, { name: '  Rohit   Sharma ', mobile: '+91 98765 00011' });
    expect(c).toMatchObject({ name: 'Rohit Sharma', mobile: '9876500011' });
  });

  it('refuses the same email twice on one opening, and allows it on another', async () => {
    const a = await makeOpen({ title: 'A' });
    await makeCandidate(a.id);
    refused(
      await api().post(`${P}/candidates`).send({ ...CANDIDATE, opening_id: a.id, name: 'Rohit Verma' }),
      400, 'VALIDATION', 'This email is already on this opening.',
    );
    // Case and surrounding space do not get a second application in either.
    refused(
      await api().post(`${P}/candidates`).send({ ...CANDIDATE, opening_id: a.id, email: '  ROHIT@example.com ' }),
      400, 'VALIDATION', 'This email is already on this opening.',
    );
    const b = await makeOpen({ title: 'B', headcount: 1 }, 1);   // room for A's seat as well as its own
    expect(await makeCandidate(b.id)).toMatchObject({ opening_id: b.id });
  });

  it('records the first stage in the history', async () => {
    const open = await makeOpen();
    const c = await makeCandidate(open.id);
    expect(c.stage).toBe('applied');
    expect(c.history).toEqual([expect.objectContaining({ from: null, to: 'applied', on: TODAY, by: MASTER.name })]);
  });
});

describe('candidates — stage moves', () => {
  it('moves forward and appends to the history', async () => {
    const open = await makeOpen();
    const c = await makeCandidate(open.id);
    const moved = ok(await api().post(`${P}/candidates/${c.id}/move`).send({ to: 'screen', note: 'CV looks right' }));
    expect(moved).toMatchObject({ stage: 'screen' });
    expect(moved.history.map((h: Row) => h.to)).toEqual(['applied', 'screen']);
    expect(moved.history[1]).toMatchObject({ from: 'applied', to: 'screen', note: 'CV looks right' });
  });

  it('refuses a move to the stage it is already at', async () => {
    const open = await makeOpen();
    const c = await makeCandidate(open.id);
    refused(await api().post(`${P}/candidates/${c.id}/move`).send({ to: 'applied' }), 400, 'VALIDATION', 'Already at this stage.');
  });

  it('insists on a reason code before rejecting, and stores it', async () => {
    const open = await makeOpen();
    const c = await makeCandidate(open.id);
    refused(
      await api().post(`${P}/candidates/${c.id}/move`).send({ to: 'rejected' }),
      400, 'VALIDATION', 'Choose a reason code before rejecting. It keeps the process fair and reviewable.',
    );
    const r = ok(await api().post(`${P}/candidates/${c.id}/move`).send({ to: 'rejected', reason: 'skills_gap' }));
    expect(r).toMatchObject({ stage: 'rejected', reject_reason: 'skills_gap' });
    expect(r.history[1]).toMatchObject({ to: 'rejected', reason: 'skills_gap' });
  });

  it('reopens a rejected candidate only to Applied, and clears the reason', async () => {
    const open = await makeOpen();
    const c = await makeCandidate(open.id);
    await api().post(`${P}/candidates/${c.id}/move`).send({ to: 'rejected', reason: 'no_response' });
    refused(await api().post(`${P}/candidates/${c.id}/move`).send({ to: 'interview' }), 400, 'VALIDATION', 'A rejected candidate can only be reopened to Applied.');
    expect(ok(await api().post(`${P}/candidates/${c.id}/move`).send({ to: 'applied' }))).toMatchObject({ stage: 'applied', reject_reason: null });
  });

  it('will not mark someone hired without an accepted offer', async () => {
    const open = await makeOpen();
    const c = await makeCandidate(open.id);
    refused(await api().post(`${P}/candidates/${c.id}/move`).send({ to: 'hired' }), 400, 'VALIDATION', 'Mark the offer accepted first. Hired means an accepted offer.');
  });

  it('holds the stage still while an offer is out', async () => {
    const open = await makeOpen();
    const c = await makeCandidate(open.id);
    await api().post(`${P}/candidates/${c.id}/offer`).send({ ctc: 600_000, joining_date: FUTURE, structure_id: IDS.STD });
    await api().post(`${P}/candidates/${c.id}/offer/extend`).send({});
    refused(
      await api().post(`${P}/candidates/${c.id}/move`).send({ to: 'screen' }),
      400, 'VALIDATION', 'An offer is out. Record whether the candidate accepted or declined it first.',
    );
  });

  it('freezes the stage once the person is an employee', async () => {
    const open = await makeOpen();
    const hired = await makeHired(open.id);
    await api().post(`${P}/candidates/${hired.id}/convert`).send({ employee_id: people.gus!.id, dob: '1995-05-05', gender: 'male' });
    refused(
      await api().post(`${P}/candidates/${hired.id}/move`).send({ to: 'applied' }),
      400, 'VALIDATION', 'This person is already an employee, so the stage is final.',
    );
  });

  it('404s an unknown candidate', async () => {
    refused(await api().post(`${P}/candidates/${UNKNOWN}/move`).send({ to: 'screen' }), 404, 'NOT_FOUND', 'That candidate no longer exists.');
  });
});

describe('candidates — notes and scorecards', () => {
  it('saves the notes', async () => {
    const open = await makeOpen();
    const c = await makeCandidate(open.id);
    expect(ok(await api().post(`${P}/candidates/${c.id}/notes`).send({ notes: 'Strong on distribution maths.' })))
      .toMatchObject({ notes: 'Strong on distribution maths.' });
  });

  it('adds a scorecard and keeps its ratings', async () => {
    const open = await makeOpen();
    const c = await makeCandidate(open.id);
    const withCard = ok(await api().post(`${P}/candidates/${c.id}/scorecards`).send({
      round: 'Role / technical round',
      interviewer_id: people.aarav!.id,
      ratings: [{ competency: 'Role knowledge', rating: 4, comment: 'Knows the beat' }, { competency: 'Communication', rating: 3 }],
      summary: 'Would hire',
    }));
    expect(withCard.scorecards).toHaveLength(1);
    expect(withCard.scorecards[0]).toMatchObject({
      round: 'Role / technical round', interviewer_id: people.aarav!.id, on: TODAY, summary: 'Would hire',
      ratings: [{ competency: 'Role knowledge', rating: 4, comment: 'Knows the beat' }, { competency: 'Communication', rating: 3 }],
    });
  });

  it('checks a scorecard with the dashboard\'s words', async () => {
    const open = await makeOpen();
    const c = await makeCandidate(open.id);
    const bad = (over: Row) => api().post(`${P}/candidates/${c.id}/scorecards`).send({
      round: 'Manager round', interviewer_id: people.aarav!.id, ratings: [{ competency: 'Ownership', rating: 3 }], ...over,
    });
    refused(await bad({ round: '  ' }), 400, 'VALIDATION', 'Choose the round.');
    refused(await bad({ interviewer_id: null }), 400, 'VALIDATION', 'Choose the interviewer.');
    refused(await bad({ ratings: [] }), 400, 'VALIDATION', 'Rate at least one competency.');
    refused(await bad({ ratings: [{ competency: 'Ownership', rating: 6 }] }), 400, 'VALIDATION', 'Every rating is a whole number from 1 to 5.');
  });

  it('removes a scorecard', async () => {
    const open = await makeOpen();
    const c = await makeCandidate(open.id);
    const withCard = ok(await api().post(`${P}/candidates/${c.id}/scorecards`).send({
      round: 'HR round', interviewer_id: people.aarav!.id, ratings: [{ competency: 'Teamwork', rating: 4 }],
    }));
    const cardId = withCard.scorecards[0].id;
    expect(ok(await api().post(`${P}/candidates/${c.id}/scorecards/${cardId}/delete`)).scorecards).toEqual([]);
  });

  it('refuses a scorecard once the person is an employee', async () => {
    const open = await makeOpen();
    const hired = await makeHired(open.id);
    await api().post(`${P}/candidates/${hired.id}/convert`).send({ employee_id: people.gus!.id, dob: '1995-05-05', gender: 'male' });
    refused(
      await api().post(`${P}/candidates/${hired.id}/scorecards`).send({
        round: 'HR round', interviewer_id: people.aarav!.id, ratings: [{ competency: 'Teamwork', rating: 4 }],
      }),
      400, 'VALIDATION', 'This person is already an employee.',
    );
  });
});

describe('offers', () => {
  it('saves a draft offer and checks it with the dashboard\'s words', async () => {
    const open = await makeOpen();
    const c = await makeCandidate(open.id);
    const bad = (over: Row) => api().post(`${P}/candidates/${c.id}/offer`).send({ ctc: 600_000, joining_date: FUTURE, structure_id: IDS.STD, ...over });
    refused(await bad({ ctc: 0 }), 400, 'VALIDATION', 'Enter the annual CTC in rupees.');
    refused(await bad({ ctc: 200_000_000 }), 400, 'VALIDATION', 'That CTC is above ₹10 crore, check the amount.');
    refused(await bad({ joining_date: '2020-01-01' }), 400, 'VALIDATION', 'The joining date cannot be in the past.');
    refused(await bad({ structure_id: null }), 400, 'VALIDATION', 'Choose a salary structure.');

    const saved = ok(await api().post(`${P}/candidates/${c.id}/offer`).send({ ctc: 600_000, joining_date: FUTURE, structure_id: IDS.STD }));
    expect(saved.offer).toMatchObject({ status: 'draft', ctc: 600_000, joining_date: FUTURE, structure_id: IDS.STD });
    expect(saved.warnings).toEqual([]);
  });

  it('warns about a CTC outside the band but never refuses it', async () => {
    const open = await makeOpen();                     // band 400,000 to 700,000
    const c = await makeCandidate(open.id);
    const above = ok(await api().post(`${P}/candidates/${c.id}/offer`).send({ ctc: 900_000, joining_date: FUTURE, structure_id: IDS.STD }));
    expect(above.offer).toMatchObject({ ctc: 900_000, status: 'draft' });
    expect(above.warnings).toEqual(["This CTC is above the top of the opening's band. Get the band exception approved by a person before you extend it."]);

    const below = ok(await api().post(`${P}/candidates/${c.id}/offer`).send({ ctc: 100_000, joining_date: FUTURE, structure_id: IDS.STD }));
    expect(below.warnings).toEqual(["This CTC is below the bottom of the opening's band."]);
  });

  it('extends once, and moves the candidate to Offer when it does', async () => {
    const open = await makeOpen();
    const c = await makeCandidate(open.id);
    refused(await api().post(`${P}/candidates/${c.id}/offer/extend`), 400, 'VALIDATION', 'Save the offer first.');
    await api().post(`${P}/candidates/${c.id}/offer`).send({ ctc: 600_000, joining_date: FUTURE, structure_id: IDS.STD });
    const ext = ok(await api().post(`${P}/candidates/${c.id}/offer/extend`));
    expect(ext).toMatchObject({ stage: 'offer' });
    expect(ext.offer).toMatchObject({ status: 'extended', extended_on: TODAY });
    refused(await api().post(`${P}/candidates/${c.id}/offer/extend`), 400, 'VALIDATION', 'This offer is already extended.');
  });

  it('accepts: the candidate becomes hired', async () => {
    const open = await makeOpen();
    const hired = await makeHired(open.id);
    expect(hired).toMatchObject({ stage: 'hired' });
    expect(hired.offer).toMatchObject({ status: 'accepted', decided_on: TODAY });
    expect(hired.history.map((h: Row) => h.to)).toEqual(['applied', 'offer', 'hired']);
  });

  it('declines: the candidate is rejected as withdrawn', async () => {
    const open = await makeOpen();
    const c = await makeCandidate(open.id);
    await api().post(`${P}/candidates/${c.id}/offer`).send({ ctc: 600_000, joining_date: FUTURE, structure_id: IDS.STD });
    await api().post(`${P}/candidates/${c.id}/offer/extend`).send({});
    const d = ok(await api().post(`${P}/candidates/${c.id}/offer/decide`).send({ decision: 'declined' }));
    expect(d).toMatchObject({ stage: 'rejected', reject_reason: 'withdrew' });
    expect(d.history[2]).toMatchObject({ to: 'rejected', reason: 'withdrew', note: 'Offer declined by the candidate' });
  });

  it('decides only an extended offer, and a closed offer cannot be changed', async () => {
    const open = await makeOpen();
    const c = await makeCandidate(open.id);
    refused(await api().post(`${P}/candidates/${c.id}/offer/decide`).send({ decision: 'accepted' }), 400, 'VALIDATION', 'Only an extended offer can be accepted or declined.');
    const hired = await makeHired(open.id, { email: 'two@example.com', name: 'Asha Rao', mobile: '9876500022' });
    refused(
      await api().post(`${P}/candidates/${hired.id}/offer`).send({ ctc: 700_000, joining_date: FUTURE, structure_id: IDS.STD }),
      400, 'VALIDATION', 'This offer is closed, so it cannot be changed.',
    );
  });

  it('refuses an offer for a rejected candidate', async () => {
    const open = await makeOpen();
    const c = await makeCandidate(open.id);
    await api().post(`${P}/candidates/${c.id}/move`).send({ to: 'rejected', reason: 'compensation' });
    refused(
      await api().post(`${P}/candidates/${c.id}/offer`).send({ ctc: 600_000, joining_date: FUTURE, structure_id: IDS.STD }),
      400, 'VALIDATION', 'Reopen the candidate before making an offer.',
    );
  });
});

describe('conversion', () => {
  const convert = (candidateId: string, employeeId: string, over: Row = {}) =>
    api().post(`${P}/candidates/${candidateId}/convert`).send({ employee_id: employeeId, dob: '1995-05-05', gender: 'male', ...over });

  it('fills one seat and closes the opening on the last one', async () => {
    const open = await makeOpen();                      // headcount 1
    const hired = await makeHired(open.id);
    const res = ok(await convert(hired.id, people.gus!.id));
    expect(res.candidate).toMatchObject({ converted_employee_id: people.gus!.id });
    expect(res.opening).toMatchObject({ filled: 1, status: 'filled', closed_on: TODAY, hold_reason: null });
    expect(res.opening.approvals.map((a: Row) => a.decision)).toEqual(['submitted', 'approved', 'filled']);
    expect(res.opening.approvals[2].note).toBe('Rohit Sharma joined the last seat.');
  });

  it('leaves a multi-seat opening open until the seats run out', async () => {
    const open = await makeOpen({ headcount: 2 });
    const first = await makeHired(open.id);
    const afterOne = ok(await convert(first.id, people.gus!.id));
    expect(afterOne.opening).toMatchObject({ filled: 1, status: 'open', closed_on: null });

    const second = await makeHired(open.id, { email: 'two@example.com', name: 'Asha Rao', mobile: '9876500022' });
    const afterTwo = ok(await convert(second.id, people.dev!.id));
    expect(afterTwo.opening).toMatchObject({ filled: 2, status: 'filled' });
  });

  it('converts only a candidate with an accepted offer', async () => {
    const open = await makeOpen();
    const c = await makeCandidate(open.id);
    refused(await convert(c.id, people.gus!.id), 400, 'VALIDATION', 'Only a candidate with an accepted offer can be converted.');
  });

  it('never converts the same candidate twice', async () => {
    const open = await makeOpen({ headcount: 2 });
    const hired = await makeHired(open.id);
    ok(await convert(hired.id, people.gus!.id));
    refused(await convert(hired.id, people.dev!.id), 400, 'VALIDATION', 'Already converted to an employee.');
    // The seat count did not move a second time.
    expect((await boot()).openings[0]).toMatchObject({ filled: 1 });
  });

  it('checks the date of birth with the dashboard\'s words, before filling the seat', async () => {
    const open = await makeOpen();
    const hired = await makeHired(open.id);
    refused(await convert(hired.id, people.gus!.id, { dob: '' }), 400, 'VALIDATION', 'Enter the date of birth.');
    refused(await convert(hired.id, people.gus!.id, { dob: '2099-01-01' }), 400, 'VALIDATION', 'Date of birth must be in the past.');
    refused(await convert(hired.id, people.gus!.id, { dob: `${Number(FUTURE.slice(0, 4)) - 10}-01-01` }), 400, 'VALIDATION', 'The person must be at least 15 on the joining date.');
    refused(await convert(hired.id, people.gus!.id, { dob: '1880-01-01' }), 400, 'VALIDATION', 'Check the year of birth.');
    // None of those filled a seat.
    expect((await boot()).openings[0]).toMatchObject({ filled: 0, status: 'open' });
  });

  it('does not store the date of birth or gender on the candidate', async () => {
    const open = await makeOpen();
    const hired = await makeHired(open.id);
    ok(await convert(hired.id, people.gus!.id));
    const row = fake.tables.hrms_recruitment_candidates!.find((r) => r.id === hired.id)!;
    expect(Object.keys(row)).not.toContain('dob');
    expect(Object.keys(row)).not.toContain('gender');
  });
});

describe('tenant scoping', () => {
  it('ignores another org\'s rows entirely', async () => {
    const open = await makeOpen();
    const mine = await makeCandidate(open.id);

    // Another org's opening and candidate, planted straight into the store (HRMS itself is master-admin-only, so this
    // cannot be reached over HTTP at all — the case below pins that too; what matters here is that `scoped()` filters).
    fake.tables.hrms_recruitment_openings!.push({
      id: UNKNOWN, org_id: OTHER_ORG, client_id: null, title: 'Someone else\'s role', headcount: 1, filled: 0,
      band_min: 1, band_max: 2, status: 'open', created_on: TODAY, hold_reason: '',
      created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    });
    fake.tables.hrms_recruitment_candidates!.push({
      id: '88888888-8888-4888-8888-888888888888', org_id: OTHER_ORG, client_id: null, opening_id: UNKNOWN,
      name: 'Not Mine', email: 'notmine@example.com', mobile: '9999999999', source: 'referral', applied_on: TODAY,
      experience_years: 1, expected_ctc: 1, notice_days: 0, stage: 'applied', notes: '', reject_reason: null,
      converted_employee_id: null, created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    });

    const b = await boot();
    expect(b.openings.map((o: Row) => o.id)).toEqual([open.id]);
    expect(b.candidates.map((c: Row) => c.id)).toEqual([mine.id]);
    // And the other org's rows are not reachable by id either.
    refused(await api().post(`${P}/openings/${UNKNOWN}/submit`).send({}), 404, 'NOT_FOUND', 'That opening no longer exists.');
    refused(
      await api().post(`${P}/candidates/88888888-8888-4888-8888-888888888888/move`).send({ to: 'screen' }),
      404, 'NOT_FOUND', 'That candidate no longer exists.',
    );
  });

  it('is closed to anyone but the master caller, whatever their org', async () => {
    user = { id: '44444444-4444-4444-8444-444444444444', org_id: OTHER_ORG, email: 'other@example.com', name: 'Other', role: 'admin' };
    refused(await api().get(`${P}/bootstrap`), 403, 'FORBIDDEN', 'HRMS is not available for your account');
    refused(await api().post(`${P}/openings`).send(openingBody()), 403, 'FORBIDDEN', 'HRMS is not available for your account');
  });

  it('writes every row in the caller\'s own org with no client id', async () => {
    const open = await makeOpen();
    await makeCandidate(open.id);
    for (const t of ['hrms_recruitment_openings', 'hrms_recruitment_candidates', 'hrms_recruitment_approvals', 'hrms_recruitment_stage_moves', 'hrms_recruitment_log']) {
      const rows = fake.tables[t] ?? [];
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) expect({ t, org: r.org_id, client: r.client_id }).toEqual({ t, org: MASTER.org_id, client: null });
    }
  });
});

describe('the activity log', () => {
  it('records each change, newest first, naming who did it', async () => {
    const open = await makeOpen();
    const c = await makeCandidate(open.id);
    await api().post(`${P}/candidates/${c.id}/move`).send({ to: 'screen' });

    const b = await boot();
    expect(b.log[0]).toMatchObject({ action: 'Candidate stage changed', by: MASTER.name, detail: 'Rohit Sharma: applied to screen' });
    expect(b.log.map((e: Row) => e.action)).toEqual([
      'Candidate stage changed', 'Candidate added', 'Opening approved', 'Opening sent for approval', 'Opening created',
    ]);
  });
});
