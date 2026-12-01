/**
 * HRMS phase 14 (Performance on the server), driven over HTTP through the real router and services against the
 * in-memory PostgREST double (tests/helpers/hrmsFakeDb.ts).
 *
 * The rules this exists to pin are the ones a person would be hurt by if they broke:
 *   - the EMPLOYEE cannot read what their manager wrote until the manager submits, and the MANAGER cannot read the self
 *     review until the employee submits — and the hidden form is absent from the RESPONSE, not merely hidden by a screen;
 *   - a submitted form is locked for good, for every role;
 *   - 360 answers appear only once three people have replied, and never the individual rows;
 *   - a calibration move needs a reason and never rewrites the manager's own rating;
 *   - a private 1:1 note reaches only its author's side, and the other side is told only how many it cannot see.
 * Plus the ordinary shape of the slice: the cycle skeleton, goals with key results and progress, and tenant scoping.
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
import { PERF_COMPETENCIES, todayIst, unitFromDb, unitToDb } from '../src/services/hrms/performance/engine';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fake = (require('../src/lib/supabase') as { __db: HrmsFakeDb }).__db;

let user: any = MASTER;
const app = express();
app.use(express.json({ limit: '5mb' }));
app.use((req: any, _res, next) => { req.user = user; next(); });
app.use('/hrms', hrmsRouter);
const api = () => request(app);
const P = '/hrms/performance';
const UNKNOWN = '99999999-9999-4999-8999-999999999999';
const TODAY = todayIst();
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

const boot = async (role?: string) => ok(await api().get(`${P}/bootstrap${role ? `?role=${role}` : ''}`));

/** A full set of ratings, so a form can be submitted. */
const FULL = Object.fromEntries(PERF_COMPETENCIES.map((c) => [c, 4]));
const FORM = { ratings: FULL, strengths: 'Owns the beat end to end.', development: 'Could delegate more.', overall: 4 };

/** A review row, planted directly: reviews are created by the cycle in the product, not by an endpoint. */
function seedReview(employeeId: string, managerId: string, id = 'ba000000-0000-4000-8000-000000000001'): string {
  (fake.tables.hrms_perf_reviews ??= []).push({
    id, org_id: MASTER.org_id, client_id: null, employee_id: employeeId, manager_id: managerId,
    created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
  });
  return id;
}

const GOAL = {
  title: 'Grow the Delhi beat',
  weight: 40,
  start_date: TODAY,
  due_date: FUTURE,
  key_results: [
    { title: 'New outlets billed', unit: 'count', start: 0, target: 40, current: 0, weight: 2 },
    { title: 'Revenue', unit: '₹', start: 0, target: 2_000_000, current: 0, weight: 1 },
  ],
};
const goalBody = (over: Row = {}) => ({ ...GOAL, employee_id: people.aarav!.id, ...over });
const makeGoal = async (over: Row = {}): Promise<Row> => ok(await api().post(`${P}/goals`).send(goalBody(over)));

describe('bootstrap', () => {
  it('creates the cycle skeleton and nothing else', async () => {
    const b = await boot();
    expect(b.cycle).toMatchObject({ name: 'FY 2026-27, first half', period_from: '2026-04-01', period_to: '2026-09-30' });
    expect(b.cycle.stages.map((s: Row) => s.key)).toEqual(['goals', 'self', 'manager', 'calibration', 'results']);
    expect(b.cycle.stages[0]).toMatchObject({ label: 'Goal setting', start: '2026-04-01', end: '2026-04-30' });
    expect(b.cycle.reminders).toEqual([]);
    // Goals and reviews are NOT invented: a goal is a commitment someone made.
    expect(b).toMatchObject({ goals: [], reviews: [], threads: [], role: 'hr', today: TODAY });
  });

  it('creates the cycle once, however many times it is asked for', async () => {
    await boot();
    await boot();
    await boot('manager');
    expect(fake.tables.hrms_perf_cycle!.filter((r) => r.org_id === MASTER.org_id)).toHaveLength(1);
    expect(fake.tables.hrms_perf_cycle_stages!.filter((r) => r.org_id === MASTER.org_id)).toHaveLength(5);
  });

  it('carries the role that asked', async () => {
    expect((await boot('employee')).role).toBe('employee');
    expect((await boot('manager')).role).toBe('manager');
    expect((await boot()).role).toBe('hr');
  });
});

describe('the cycle', () => {
  it('saves every stage\'s dates together, so one can be moved past another', async () => {
    await boot();
    const c = ok(await api().post(`${P}/cycle/dates`).send({
      stages: [
        { key: 'goals', start: '2026-04-01', end: '2026-04-15' },
        { key: 'self', start: '2026-09-01', end: '2026-09-10' },
        { key: 'manager', start: '2026-09-11', end: '2026-09-20' },
        { key: 'calibration', start: '2026-09-21', end: '2026-09-30' },
        { key: 'results', start: '2026-10-01', end: '2026-10-10' },
      ],
    }));
    expect(c.stages.map((s: Row) => [s.key, s.start, s.end])).toEqual([
      ['goals', '2026-04-01', '2026-04-15'], ['self', '2026-09-01', '2026-09-10'],
      ['manager', '2026-09-11', '2026-09-20'], ['calibration', '2026-09-21', '2026-09-30'],
      ['results', '2026-10-01', '2026-10-10'],
    ]);
  });

  it('refuses stages that overlap or run backwards, naming the stage', async () => {
    await boot();
    const send = (stages: Row[]) => api().post(`${P}/cycle/dates`).send({ stages });
    refused(
      await send([{ key: 'self', start: '2026-10-10', end: '2026-10-01' }]),
      400, 'VALIDATION', 'Self review: the end date cannot be before the start date.',
    );
    refused(
      await send([{ key: 'manager', start: '2026-04-15', end: '2026-04-20' }]),
      400, 'VALIDATION', 'Manager review cannot start before Self review ends.',
    );
  });

  it('records a reminder as a note that one was meant to go out', async () => {
    await boot();
    const c = ok(await api().post(`${P}/cycle/remind`).send({ department_id: IDS.DEP }));
    expect(c.reminders).toHaveLength(1);
    expect(c.reminders[0]).toMatchObject({ on: TODAY, department_id: IDS.DEP, by: MASTER.name });
    const all = ok(await api().post(`${P}/cycle/remind`).send({}));
    expect(all.reminders).toHaveLength(2);
    expect(all.reminders[0].department_id).toBeNull();
  });
});

describe('goals', () => {
  it('saves a goal with its key results, and maps the unit back to the dashboard\'s symbol', async () => {
    const g = await makeGoal();
    expect(g).toMatchObject({ employee_id: people.aarav!.id, title: 'Grow the Delhi beat', weight: 40, start_date: TODAY, due_date: FUTURE });
    expect(g.key_results).toHaveLength(2);
    expect(g.key_results[0]).toMatchObject({ title: 'New outlets billed', unit: 'count', start: 0, target: 40, weight: 2 });
    // '₹' is stored as the word 'rupees' and comes back as the symbol.
    expect(g.key_results[1]).toMatchObject({ title: 'Revenue', unit: '₹', target: 2_000_000 });
    expect(fake.tables.hrms_perf_key_results!.find((r) => r.title === 'Revenue')!.unit).toBe('rupees');
  });

  it('keeps the dashboard\'s validation words', async () => {
    const bad = (over: Row) => api().post(`${P}/goals`).send(goalBody(over));
    refused(await bad({ title: '   ' }), 400, 'VALIDATION', 'Write the objective.');
    refused(await bad({ weight: 0 }), 400, 'VALIDATION', 'Weight is a number from 1 to 100.');
    refused(await bad({ weight: 101 }), 400, 'VALIDATION', 'Weight is a number from 1 to 100.');
    refused(await bad({ due_date: TODAY }), 400, 'VALIDATION', 'The due date must be after the start date.');
    refused(await bad({ key_results: [] }), 400, 'VALIDATION', 'Add at least one key result.');
    refused(
      await bad({ key_results: [{ title: '', unit: 'count', start: 0, target: 1, current: 0, weight: 1 }] }),
      400, 'VALIDATION', 'Key result 1: write what will be measured.',
    );
    refused(
      await bad({ key_results: [{ title: 'Same', unit: 'count', start: 5, target: 5, current: 5, weight: 1 }] }),
      400, 'VALIDATION', 'Key result 1: the target must differ from the start.',
    );
    refused(
      await bad({ key_results: [{ title: 'Zero weight', unit: 'count', start: 0, target: 1, current: 0, weight: 0 }] }),
      400, 'VALIDATION', 'Key result 1: weight must be above zero.',
    );
  });

  it('replaces the key results it is sent, dropping one that was removed', async () => {
    const g = await makeGoal();
    const keep = g.key_results[0];
    const edited = ok(await api().post(`${P}/goals`).send(goalBody({
      id: g.id, key_results: [{ ...keep, title: 'New outlets billed (revised)', unit: 'count', start: 0, target: 50, current: 5, weight: 2 }],
    })));
    expect(edited.key_results).toHaveLength(1);
    expect(edited.key_results[0]).toMatchObject({ id: keep.id, title: 'New outlets billed (revised)', target: 50 });
    expect(fake.tables.hrms_perf_key_results!.filter((r) => r.goal_id === g.id)).toHaveLength(1);
  });

  it('records progress, moves the current value, and keeps the trail', async () => {
    const g = await makeGoal();
    const krId = g.key_results[0].id;
    const after = ok(await api().post(`${P}/goals/${g.id}/progress`).send({ kr_id: krId, value: 12, comment: 'Twelve new outlets billed in October.' }));
    expect(after.key_results[0].current).toBe(12);
    expect(after.updates).toHaveLength(1);
    expect(after.updates[0]).toMatchObject({ kr_id: krId, value: 12, comment: 'Twelve new outlets billed in October.', by: MASTER.name, on: TODAY });

    refused(
      await api().post(`${P}/goals/${g.id}/progress`).send({ kr_id: krId, value: 15, comment: '  ' }),
      400, 'VALIDATION', 'Add a short comment so the number has context.',
    );
    refused(
      await api().post(`${P}/goals/${g.id}/progress`).send({ kr_id: UNKNOWN, value: 15, comment: 'Somewhere else.' }),
      400, 'VALIDATION', 'That key result no longer exists.',
    );
    refused(
      await api().post(`${P}/goals/${UNKNOWN}/progress`).send({ kr_id: krId, value: 15, comment: 'No such goal.' }),
      404, 'NOT_FOUND', 'That goal no longer exists.',
    );
  });

  it('deletes a goal and its key results', async () => {
    const g = await makeGoal();
    expect(ok(await api().post(`${P}/goals/${g.id}/delete`))).toEqual({ id: g.id, deleted: true });
    expect((await boot()).goals).toEqual([]);
    // Deleting one that has gone is not an error, as in the dashboard.
    expect(ok(await api().post(`${P}/goals/${UNKNOWN}/delete`))).toEqual({ id: UNKNOWN, deleted: false });
  });

  it('refuses a goal for someone who does not work here', async () => {
    refused(await api().post(`${P}/goals`).send(goalBody({ employee_id: UNKNOWN })), 400, 'VALIDATION', 'Pick someone who works here.');
  });
});

describe('reviews — who may read what', () => {
  it('hides the manager\'s words from the employee until the manager submits — in the RESPONSE, not just the screen', async () => {
    const id = seedReview(people.aarav!.id, people.bela!.id);
    await api().post(`${P}/reviews/${id}/draft`).send({ which: 'manager', role: 'manager', ...FORM });

    const asEmployee = (await boot('employee')).reviews[0];
    expect(asEmployee.manager).toMatchObject({ visible: false, strengths: '', development: '', overall: null, ratings: {} });
    // Nothing the manager wrote is anywhere in the body.
    expect(JSON.stringify(asEmployee)).not.toContain('Owns the beat end to end.');

    // HR and the manager can read it.
    expect((await boot('hr')).reviews[0].manager).toMatchObject({ visible: true, strengths: 'Owns the beat end to end.' });
    expect((await boot('manager')).reviews[0].manager).toMatchObject({ visible: true, overall: 4 });

    // Once the manager submits, the employee can read it.
    ok(await api().post(`${P}/reviews/${id}/submit`).send({ which: 'manager', role: 'manager' }));
    const after = (await boot('employee')).reviews[0];
    expect(after.manager).toMatchObject({ visible: true, strengths: 'Owns the beat end to end.', submitted_on: TODAY });
  });

  it('hides the self review from the manager until the employee submits', async () => {
    const id = seedReview(people.aarav!.id, people.bela!.id);
    await api().post(`${P}/reviews/${id}/draft`).send({ which: 'self', role: 'employee', ...FORM, strengths: 'Kept every promise to the trade.' });

    const asManager = (await boot('manager')).reviews[0];
    expect(asManager.self).toMatchObject({ visible: false });
    expect(JSON.stringify(asManager)).not.toContain('Kept every promise to the trade.');

    ok(await api().post(`${P}/reviews/${id}/submit`).send({ which: 'self', role: 'employee' }));
    expect((await boot('manager')).reviews[0].self).toMatchObject({ visible: true, strengths: 'Kept every promise to the trade.' });
  });

  it('still says whether the other side has finished, which is not a secret', async () => {
    const id = seedReview(people.aarav!.id, people.bela!.id);
    await api().post(`${P}/reviews/${id}/draft`).send({ which: 'manager', role: 'manager', ...FORM });
    ok(await api().post(`${P}/reviews/${id}/submit`).send({ which: 'manager', role: 'manager' }));
    // Reading as the employee BEFORE they could see content would still show submitted_on; here it is visible anyway,
    // so check the inverse: an unsubmitted hidden form reports null rather than hiding the fact.
    const other = seedReview(people.chitra!.id, people.bela!.id, 'ba000000-0000-4000-8000-000000000002');
    await api().post(`${P}/reviews/${other}/draft`).send({ which: 'manager', role: 'manager', ...FORM });
    const hidden = (await boot('employee')).reviews.find((r: Row) => r.id === other);
    expect(hidden.manager).toMatchObject({ visible: false, submitted_on: null });
  });
});

describe('reviews — editing and locking', () => {
  it('lets only the author edit an unsubmitted form', async () => {
    const id = seedReview(people.aarav!.id, people.bela!.id);
    refused(
      await api().post(`${P}/reviews/${id}/draft`).send({ which: 'manager', role: 'employee', strengths: 'Not mine to write.' }),
      400, 'VALIDATION', 'Only the author can edit this review.',
    );
    refused(
      await api().post(`${P}/reviews/${id}/draft`).send({ which: 'self', role: 'manager', strengths: 'Not mine either.' }),
      400, 'VALIDATION', 'Only the author can edit this review.',
    );
    refused(
      await api().post(`${P}/reviews/${id}/draft`).send({ which: 'self', role: 'hr', strengths: 'HR does not write it.' }),
      400, 'VALIDATION', 'Only the author can edit this review.',
    );
  });

  it('locks a submitted form for good, for every role', async () => {
    const id = seedReview(people.aarav!.id, people.bela!.id);
    await api().post(`${P}/reviews/${id}/draft`).send({ which: 'self', role: 'employee', ...FORM });
    ok(await api().post(`${P}/reviews/${id}/submit`).send({ which: 'self', role: 'employee' }));

    for (const role of ['employee', 'manager', 'hr']) {
      refused(
        await api().post(`${P}/reviews/${id}/draft`).send({ which: 'self', role, strengths: 'Changed my mind.' }),
        400, 'VALIDATION', role === 'employee' ? 'This review is submitted and locked.' : 'This review is submitted and locked.',
      );
    }
    refused(
      await api().post(`${P}/reviews/${id}/submit`).send({ which: 'self', role: 'employee' }),
      400, 'VALIDATION', 'This review is already submitted.',
    );
    // And the stored words are untouched.
    expect((await boot('hr')).reviews[0].self).toMatchObject({ strengths: FORM.strengths, submitted_on: TODAY });
  });

  it('will not submit a form that is not finished, naming what is missing', async () => {
    const id = seedReview(people.aarav!.id, people.bela!.id);
    refused(
      await api().post(`${P}/reviews/${id}/submit`).send({ which: 'self', role: 'employee' }),
      400, 'VALIDATION', /Rate every competency \(Delivery, Quality of work, Collaboration, Ownership, Learning and growth not rated\)\. Write at least one strength\./,
    );
    await api().post(`${P}/reviews/${id}/draft`).send({ which: 'self', role: 'employee', ratings: FULL, strengths: 'Strong.', development: 'More delegation.' });
    refused(
      await api().post(`${P}/reviews/${id}/submit`).send({ which: 'self', role: 'employee' }),
      400, 'VALIDATION', 'Choose the overall rating.',
    );
  });

  it('merges a ratings patch rather than replacing the map', async () => {
    const id = seedReview(people.aarav!.id, people.bela!.id);
    await api().post(`${P}/reviews/${id}/draft`).send({ which: 'self', role: 'employee', ratings: { Delivery: 5 } });
    const after = ok(await api().post(`${P}/reviews/${id}/draft`).send({ which: 'self', role: 'employee', ratings: { Ownership: 3 } }));
    expect(after.self.ratings).toMatchObject({ Delivery: 5, Ownership: 3 });
  });

  it('404s an unknown review', async () => {
    refused(await api().post(`${P}/reviews/${UNKNOWN}/draft`).send({ which: 'self', role: 'employee' }), 404, 'NOT_FOUND', 'That review no longer exists.');
  });
});

describe('360 feedback', () => {
  const three = () => [people.chitra!.id as string, people.dev!.id as string, people.esha!.id as string];

  it('needs at least three people and never the person being reviewed', async () => {
    const id = seedReview(people.aarav!.id, people.bela!.id);
    refused(
      await api().post(`${P}/reviews/${id}/feedback`).send({ reviewer_ids: [people.aarav!.id] }),
      400, 'VALIDATION', 'You cannot ask for feedback from the person being reviewed.',
    );
    refused(
      await api().post(`${P}/reviews/${id}/feedback`).send({ reviewer_ids: [people.chitra!.id, people.dev!.id] }),
      400, 'VALIDATION', 'Ask at least 3 people, so the answers can be shown without pointing at anyone.',
    );
    const r = ok(await api().post(`${P}/reviews/${id}/feedback`).send({ reviewer_ids: three() }));
    expect(r.feedback).toHaveLength(3);
    expect(r.feedback[0]).toMatchObject({ status: 'requested', requested_on: TODAY, submitted_on: null });
    expect(r.feedback_summary).toMatchObject({ requested: 3, responded: 0, visible: false, remaining: 3, averages: [], comments: [] });
  });

  it('shows nothing but counts until three have answered, then the aggregate only', async () => {
    const id = seedReview(people.aarav!.id, people.bela!.id);
    const r = ok(await api().post(`${P}/reviews/${id}/feedback`).send({ reviewer_ids: three() }));
    const ids = r.feedback.map((f: Row) => f.id);

    const answer = (reqId: string, rating: number, comment: string) =>
      api().post(`${P}/reviews/${id}/feedback/${reqId}`).send({
        ratings: Object.fromEntries(PERF_COMPETENCIES.map((c) => [c, rating])), comment,
      });

    const one = ok(await answer(ids[0], 5, 'Unmistakably the strongest on the team.'));
    expect(one.feedback_summary).toMatchObject({ responded: 1, visible: false, remaining: 2, averages: [], comments: [] });
    // With one answer in, nothing that reviewer wrote may be readable.
    expect(JSON.stringify(one)).not.toContain('Unmistakably the strongest');

    const two = ok(await answer(ids[1], 3, 'Solid, with room on planning.'));
    expect(two.feedback_summary).toMatchObject({ responded: 2, visible: false, averages: [], comments: [] });
    expect(JSON.stringify(two)).not.toContain('Solid, with room on planning.');

    const three3 = ok(await answer(ids[2], 4, 'Dependable.'));
    expect(three3.feedback_summary).toMatchObject({ responded: 3, visible: true, remaining: 0 });
    // (5 + 3 + 4) / 3 = 4
    expect(three3.feedback_summary.averages).toEqual(PERF_COMPETENCIES.map((c) => ({ competency: c, average: 4 })));
    // Comments sorted by their own text, so the order says nothing about who answered when.
    expect(three3.feedback_summary.comments).toEqual(['Dependable.', 'Solid, with room on planning.', 'Unmistakably the strongest on the team.']);
    // The per-answer rows still carry no ratings or comment.
    expect(three3.feedback[0]).not.toHaveProperty('ratings');
    expect(three3.feedback[0]).not.toHaveProperty('comment');
  });

  it('answers once, and needs every competency rated', async () => {
    const id = seedReview(people.aarav!.id, people.bela!.id);
    const r = ok(await api().post(`${P}/reviews/${id}/feedback`).send({ reviewer_ids: three() }));
    const reqId = r.feedback[0].id;
    refused(
      await api().post(`${P}/reviews/${id}/feedback/${reqId}`).send({ ratings: { Delivery: 4 } }),
      400, 'VALIDATION', /Rate every competency \(Quality of work, Collaboration, Ownership, Learning and growth not rated\)\./,
    );
    const full = Object.fromEntries(PERF_COMPETENCIES.map((c) => [c, 4]));
    ok(await api().post(`${P}/reviews/${id}/feedback/${reqId}`).send({ ratings: full }));
    refused(
      await api().post(`${P}/reviews/${id}/feedback/${reqId}`).send({ ratings: full }),
      400, 'VALIDATION', 'This feedback is already submitted and locked.',
    );
  });

  it('does not ask the same person twice', async () => {
    const id = seedReview(people.aarav!.id, people.bela!.id);
    ok(await api().post(`${P}/reviews/${id}/feedback`).send({ reviewer_ids: three() }));
    const again = ok(await api().post(`${P}/reviews/${id}/feedback`).send({ reviewer_ids: [...three(), people.gus!.id] }));
    expect(again.feedback).toHaveLength(4);
  });
});

describe('calibration', () => {
  async function withSubmittedManager(): Promise<string> {
    const id = seedReview(people.aarav!.id, people.bela!.id);
    await api().post(`${P}/reviews/${id}/draft`).send({ which: 'manager', role: 'manager', ...FORM });
    ok(await api().post(`${P}/reviews/${id}/submit`).send({ which: 'manager', role: 'manager' }));
    return id;
  }

  it('moves the standing rating with a reason, and keeps the manager\'s own rating', async () => {
    const id = await withSubmittedManager();
    const moved = ok(await api().post(`${P}/reviews/${id}/calibrate`).send({ to: 3, reason: 'Calibrated down against the other beats in the region.' }));
    expect(moved.final_rating).toBe(3);
    expect(moved.moves).toHaveLength(1);
    expect(moved.moves[0]).toMatchObject({ from: 4, to: 3, by: MASTER.name, on: TODAY });
    // The manager's own rating is untouched: the move is a separate record.
    expect(moved.manager.overall).toBe(4);

    // A second move runs from the standing rating, not from the manager's.
    const again = ok(await api().post(`${P}/reviews/${id}/calibrate`).send({ to: 5, reason: 'Regional head overrode after the Delhi numbers landed.' }));
    expect(again.moves.map((m: Row) => [m.from, m.to])).toEqual([[4, 3], [3, 5]]);
    expect(again.final_rating).toBe(5);
  });

  it('keeps the dashboard\'s refusals', async () => {
    const empty = seedReview(people.chitra!.id, people.bela!.id, 'ba000000-0000-4000-8000-000000000009');
    refused(
      await api().post(`${P}/reviews/${empty}/calibrate`).send({ to: 3, reason: 'Nothing to move yet at all.' }),
      400, 'VALIDATION', 'The manager has not submitted a rating for this person yet.',
    );
    const id = await withSubmittedManager();
    refused(await api().post(`${P}/reviews/${id}/calibrate`).send({ to: 4, reason: 'Same as it already is here.' }), 400, 'VALIDATION', 'That is already the rating.');
    refused(await api().post(`${P}/reviews/${id}/calibrate`).send({ to: 9, reason: 'Out of the range entirely.' }), 400, 'VALIDATION', 'Choose a rating from 1 to 5.');
    refused(
      await api().post(`${P}/reviews/${id}/calibrate`).send({ to: 3, reason: 'too short' }),
      400, 'VALIDATION', 'Write the reason in a sentence (at least 10 characters). It is kept in the log.',
    );
  });
});

describe('1:1s', () => {
  const makeThread = async (): Promise<Row> => ok(await api().post(`${P}/threads`).send({
    manager_id: people.bela!.id, report_id: people.aarav!.id, cadence: 'fortnightly',
  }));

  it('starts a thread for a pair, once, and never with oneself', async () => {
    const t = await makeThread();
    expect(t).toMatchObject({ manager_id: people.bela!.id, report_id: people.aarav!.id, cadence: 'fortnightly' });
    expect(t.next_on).not.toBeNull();
    refused(
      await api().post(`${P}/threads`).send({ manager_id: people.bela!.id, report_id: people.aarav!.id, cadence: 'weekly' }),
      400, 'VALIDATION', 'These two already have a 1:1 thread.',
    );
    refused(
      await api().post(`${P}/threads`).send({ manager_id: people.bela!.id, report_id: people.bela!.id, cadence: 'weekly' }),
      400, 'VALIDATION', 'A person cannot hold a 1:1 with themselves.',
    );
  });

  it('keeps a private note to its author\'s side, and tells the others only a count', async () => {
    const t = await makeThread();
    await api().post(`${P}/threads/${t.id}/notes`).send({ author_role: 'manager', text: 'Shared: agreed the Q3 beat plan.' });
    await api().post(`${P}/threads/${t.id}/notes`).send({ author_role: 'manager', text: 'Private: thinking about a stretch role.', private: true });
    await api().post(`${P}/threads/${t.id}/notes`).send({ author_role: 'report', text: 'Private: worried about the travel load.', private: true });

    const asManager = (await boot('manager')).threads[0];
    expect(asManager.notes.map((n: Row) => n.text)).toEqual(expect.arrayContaining([
      'Shared: agreed the Q3 beat plan.', 'Private: thinking about a stretch role.',
    ]));
    expect(JSON.stringify(asManager)).not.toContain('worried about the travel load');
    expect(asManager.hidden_notes).toBe(1);

    const asReport = (await boot('employee')).threads[0];
    expect(asReport.notes.map((n: Row) => n.text)).toEqual(expect.arrayContaining([
      'Shared: agreed the Q3 beat plan.', 'Private: worried about the travel load.',
    ]));
    expect(JSON.stringify(asReport)).not.toContain('thinking about a stretch role');
    expect(asReport.hidden_notes).toBe(1);

    // HR sees the shared note only, and is told two are hidden.
    const asHr = (await boot('hr')).threads[0];
    expect(asHr.notes.map((n: Row) => n.text)).toEqual(['Shared: agreed the Q3 beat plan.']);
    expect(asHr.hidden_notes).toBe(2);
    expect(JSON.stringify(asHr)).not.toContain('Private:');
  });

  it('refuses an empty note or action', async () => {
    const t = await makeThread();
    refused(await api().post(`${P}/threads/${t.id}/notes`).send({ author_role: 'manager', text: '   ' }), 400, 'VALIDATION', 'Write the note first.');
    refused(await api().post(`${P}/threads/${t.id}/actions`).send({ text: '  ', owner: 'report' }), 400, 'VALIDATION', 'Write the action first.');
  });

  it('adds actions, changes their status, and sets the next date', async () => {
    const t = await makeThread();
    const withAction = ok(await api().post(`${P}/threads/${t.id}/actions`).send({ text: 'Draft the Q3 beat plan', owner: 'report', due: FUTURE }));
    expect(withAction.actions[0]).toMatchObject({ text: 'Draft the Q3 beat plan', owner: 'report', due: FUTURE, status: 'open', created_on: TODAY });

    const actionId = withAction.actions[0].id;
    expect(ok(await api().post(`${P}/threads/${t.id}/actions/${actionId}/status`).send({ status: 'done' })).actions[0].status).toBe('done');

    expect(ok(await api().post(`${P}/threads/${t.id}/next`).send({ date: FUTURE })).next_on).toBe(FUTURE);
    refused(await api().post(`${P}/threads/${t.id}/next`).send({ date: '2020-01-01' }), 400, 'VALIDATION', 'The next 1:1 cannot be in the past.');
  });

  it('404s an unknown thread', async () => {
    refused(await api().post(`${P}/threads/${UNKNOWN}/notes`).send({ author_role: 'manager', text: 'Nobody home.' }), 404, 'NOT_FOUND', 'That 1:1 no longer exists.');
  });
});

describe('the unit map', () => {
  it('round-trips every unit the dashboard uses', () => {
    for (const u of ['count', '₹', '%', 'days']) expect(unitFromDb(unitToDb(u))).toBe(u);
    expect(unitToDb('₹')).toBe('rupees');
    expect(unitToDb('%')).toBe('percent');
    // An unknown unit falls back rather than landing a value the CHECK constraint would refuse.
    expect(unitToDb('furlongs')).toBe('count');
    expect(unitFromDb('nonsense')).toBe('count');
  });
});

describe('tenant scoping', () => {
  it('ignores another org\'s rows', async () => {
    const g = await makeGoal();
    (fake.tables.hrms_perf_goals ??= []).push({
      id: UNKNOWN, org_id: OTHER_ORG, client_id: null, employee_id: people.aarav!.id, title: 'Someone else\'s goal',
      weight: 10, start_date: TODAY, due_date: FUTURE, note: '',
      created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    });
    const b = await boot();
    expect(b.goals.map((x: Row) => x.id)).toEqual([g.id]);
    refused(await api().post(`${P}/goals/${UNKNOWN}/progress`).send({ kr_id: UNKNOWN, value: 1, comment: 'Not mine.' }), 404, 'NOT_FOUND', 'That goal no longer exists.');
  });

  it('writes every row in the caller\'s own org with no client id', async () => {
    const g = await makeGoal();
    await api().post(`${P}/goals/${g.id}/progress`).send({ kr_id: g.key_results[0].id, value: 3, comment: 'Three so far.' });
    await api().post(`${P}/cycle/remind`).send({});
    for (const t of ['hrms_perf_cycle', 'hrms_perf_cycle_stages', 'hrms_perf_reminders', 'hrms_perf_goals', 'hrms_perf_key_results', 'hrms_perf_progress', 'hrms_perf_log']) {
      const rows = fake.tables[t] ?? [];
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) expect({ t, org: r.org_id, client: r.client_id }).toEqual({ t, org: MASTER.org_id, client: null });
    }
  });

  it('is closed to anyone but the master caller', async () => {
    user = { id: '44444444-4444-4444-8444-444444444444', org_id: OTHER_ORG, email: 'other@example.com', name: 'Other', role: 'admin' };
    refused(await api().get(`${P}/bootstrap`), 403, 'FORBIDDEN', 'HRMS is not available for your account');
  });
});

describe('the activity log', () => {
  it('records each change, newest first, naming who did it', async () => {
    const g = await makeGoal();
    await api().post(`${P}/goals/${g.id}/progress`).send({ kr_id: g.key_results[0].id, value: 7, comment: 'Seven outlets.' });
    const b = await boot();
    expect(b.log[0]).toMatchObject({ action: 'Progress updated', by: MASTER.name });
    expect(b.log.map((e: Row) => e.action)).toEqual(['Progress updated', 'Goal created']);
  });
});
