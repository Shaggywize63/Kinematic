/**
 * HRMS phase 24 (the rule radar), over HTTP against the in-memory PostgREST double.
 *
 * THE RULE THIS FILE EXISTS FOR: the radar must never present an unconfirmed figure as a change somebody can be
 * held to.
 *
 * The rules tables say of themselves that `indicative` means "sample value for the preview" and that a real
 * payroll run must not go live until every reported and indicative row is confirmed. PT_RULES, LWF_RULES and
 * MIN_WAGES are indicative throughout, and the prototype tagged the items built from them `kind: 'rule'` with
 * confident titles. So the tests below pin:
 *
 *   - the four `kind: 'sample'` placeholder advisories are GONE (no invented notification is in the feed);
 *   - every item carries `actionable`, false exactly when its figure is indicative, with a reason;
 *   - the upcoming COUNT excludes unactionable items — a badge an admin reads as "things I must do";
 *   - a compliance task CANNOT be raised from an unactionable item, because a calendar entry is a deadline;
 *   - `tds-new-regime`, which claimed 'reported' while its own source said the slabs are sample values, is
 *     indicative here.
 *
 * And the half that IS real: impact is computed from this company's own employees through the actual payroll
 * engine, so "nobody works in Karnataka, so this does not touch us" is a true answer even about a table nobody has
 * confirmed.
 */
import express from 'express';
import request from 'supertest';

jest.mock('../src/lib/supabase', () => {
  const { createHrmsFakeDb } = require('./helpers/hrmsFakeDb');
  const db = createHrmsFakeDb();
  return { __db: db, supabaseAdmin: db.client, supabase: db.client, getUserClient: () => db.client };
});

import hrmsRouter from '../src/routes/hrms.routes';
import type { HrmsFakeDb } from './helpers/hrmsFakeDb';
import { IDS, MASTER, OTHER_ORG, seedCompany, seedEmployee } from './helpers/hrmsPayrollScenario';
import {
  buildRadarItems, effectiveWithin, suggestedTaskDue, upcomingCount, validateTaskDue, whenText,
} from '../src/services/hrms/control/radarEngine';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fake = (require('../src/lib/supabase') as { __db: HrmsFakeDb }).__db;

let user: any = MASTER;
const app = express();
app.use(express.json({ limit: '5mb' }));
app.use((req: any, _res, next) => { req.user = user; next(); });
app.use('/hrms', hrmsRouter);
const api = () => request(app);
const P = '/hrms/radar';

const ok = (res: request.Response, status = 200): any => {
  expect({ status: res.status, body: res.status === status ? undefined : res.body }).toEqual({ status, body: undefined });
  return res.body.data ?? res.body;
};

const TODAY = '2026-12-02';

const seedLive = () => {
  seedCompany(fake);
  seedEmployee(fake, { structure_id: IDS.STD, annual_ctc: 2400000, status: 'active', pf_member: true, pt_applicable: true });
  seedEmployee(fake, { structure_id: IDS.STD, annual_ctc: 240000, status: 'active', pf_member: true, pt_applicable: true, location_id: IDS.LOC_MUM });
};

describe('no invented notification is in the feed', () => {
  const items = buildRadarItems(TODAY);

  it('the four placeholder advisories from the prototype are gone', () => {
    const ids = items.map((i) => i.id);
    for (const gone of ['sample-pt-revision', 'sample-labour-state-rules', 'sample-esi-ceiling', 'sample-min-wage-revision']) {
      expect(ids).not.toContain(gone);
    }
    // And nothing else sneaked a placeholder in by another name.
    expect(ids.filter((id) => id.startsWith('sample-'))).toEqual([]);
    expect(items.some((i) => i.dateLabel === ('Placeholder date' as never))).toBe(false);
    expect(items.map((i) => i.source).join(' ')).not.toMatch(/Sample advisory written for this preview/);
  });

  it('every item says whether it is actionable, and an unactionable one says what has to happen first', () => {
    expect(items.length).toBeGreaterThan(5);
    for (const i of items) {
      expect(typeof i.actionable).toBe('boolean');
      // Actionable exactly when the figure is verified or reported.
      expect(i.actionable).toBe(i.confidence !== 'indicative');
      if (i.actionable) expect(i.whyNotActionable).toBeUndefined();
      else expect(i.whyNotActionable).toMatch(/Confirm/);
    }
  });

  it('the items resting on preview state tables are the unactionable ones', () => {
    const unactionable = items.filter((i) => !i.actionable).map((i) => i.id);
    expect(unactionable).toContain('tds-new-regime');
    expect(unactionable.some((id) => id.startsWith('min-wage-'))).toBe(true);
    expect(unactionable.some((id) => id.startsWith('lwf-'))).toBe(true);
    // The real notifications stay actionable.
    const actionable = items.filter((i) => i.actionable).map((i) => i.id);
    expect(actionable).toContain('pf-ceiling-2026-09-17');
    expect(actionable).toContain('labour-codes-in-force');
    expect(actionable).toContain('gratuity-fixed-term');
    expect(actionable).toContain('bonus-ceiling');
  });

  it("tds-new-regime is indicative, not the 'reported' the prototype showed", () => {
    const tds = items.find((i) => i.id === 'tds-new-regime')!;
    expect(tds.confidence).toBe('indicative');
    expect(tds.actionable).toBe(false);
    expect(tds.source).toMatch(/preview values in the rules tables/);
  });

  it('the upcoming count leaves unactionable items out', () => {
    const within = effectiveWithin(items, 3650, TODAY);
    const counted = upcomingCount(items, 3650, TODAY);
    expect(counted).toBe(within.filter((i) => i.actionable).length);
    // The point of the rule: there ARE unactionable items in that window, so the two numbers differ.
    expect(counted).toBeLessThan(within.length);
  });
});

describe('dates and wording', () => {
  const items = buildRadarItems(TODAY);

  it('a date in the past reads as past and one ahead reads as ahead', () => {
    const pf = items.find((i) => i.id === 'pf-ceiling-2026-09-17')!;
    expect(whenText(pf, TODAY)).toMatch(/Effective 17 Sep 2026, \d+ days ago/);
    const future = { ...pf, effectiveOn: '2026-12-09' };
    expect(whenText(future, TODAY)).toBe('Effective 9 Dec 2026, in 7 days');
    expect(whenText({ ...pf, effectiveOn: TODAY }, TODAY)).toBe('Effective today');
  });

  it('the suggested due date is two weeks early, or a week out when already in force', () => {
    expect(suggestedTaskDue({ effectiveOn: '2027-06-01' }, TODAY)).toBe('2027-05-18');
    // Already in force: a week from today, not a date in the past.
    expect(suggestedTaskDue({ effectiveOn: '2026-09-17' }, TODAY)).toBe('2026-12-09');
  });

  it('a due date in the past, or after the change bites, is refused', () => {
    expect(validateTaskDue({ effectiveOn: '2027-06-01' }, '2026-01-01', TODAY)).toBe('The due date cannot be in the past.');
    expect(validateTaskDue({ effectiveOn: '2027-06-01' }, '2027-06-02', TODAY)).toMatch(/must be due before the effective date, 1 Jun 2027/);
    expect(validateTaskDue({ effectiveOn: '2027-06-01' }, 'nonsense', TODAY)).toBe('Enter a valid date.');
    expect(validateTaskDue({ effectiveOn: '2027-06-01' }, '2027-05-18', TODAY)).toBeNull();
  });
});

describe('the feed, over HTTP', () => {
  beforeEach(() => { fake.reset(); user = MASTER; seedLive(); });

  it('works out impact from this company’s own payroll, and says so', async () => {
    const f = ok(await api().get(`${P}/feed`));
    expect(f.items.length).toBeGreaterThan(5);
    expect(f.counts.total).toBe(f.items.length);
    expect(f.counts.actionable + f.counts.needsConfirming).toBe(f.counts.total);
    expect(f.counts.upcoming).toBeLessThanOrEqual(f.counts.actionable);

    const esi = f.items.find((i: any) => i.id.startsWith('esi-ceiling-'));
    expect(esi.impact.basis).toMatch(/payroll run through the engine/);
    expect(typeof esi.impact.employees).toBe('number');

    // A state nobody works in answers truthfully rather than with zeroes.
    const absent = f.items.find((i: any) => i.id.startsWith('min-wage-') && i.impact.employees === 0);
    if (absent) expect(absent.impact.headline).toMatch(/does not touch us|Nobody works/);

    // The labour-codes item is computed from real breakups.
    const codes = f.items.find((i: any) => i.id === 'labour-codes-in-force');
    expect(codes.impact.headline).toMatch(/fail the 50% wages rule/);
  });

  it('says once, at the top, that some figures still need confirming', async () => {
    const f = ok(await api().get(`${P}/feed`));
    expect(f.counts.needsConfirming).toBeGreaterThan(0);
    expect(f.notice).toMatch(/preview values rather than confirmed notifications/);
    expect(f.notice).toMatch(/not counted as changes coming up/);
  });

  it('every item starts as new, and nothing is stored until somebody decides', async () => {
    const f = ok(await api().get(`${P}/feed`));
    expect(f.items.every((i: any) => i.status === 'new')).toBe(true);
    expect(fake.tables.hrms_radar_status ?? []).toHaveLength(0);
  });
});

describe('what the company has decided', () => {
  beforeEach(() => { fake.reset(); user = MASTER; seedLive(); });

  it('records a decision with who and when, and the feed reads it back', async () => {
    ok(await api().put(`${P}/items/pf-ceiling-2026-09-17/status`).send({ status: 'applied', note: 'Ceiling updated in payroll config.' }));
    const row = fake.tables.hrms_radar_status![0]!;
    expect(row).toMatchObject({ item_key: 'pf-ceiling-2026-09-17', status: 'applied', note: 'Ceiling updated in payroll config.', decided_by: MASTER.id });
    expect(row.decided_at).toBeTruthy();

    const f = ok(await api().get(`${P}/feed`));
    const pf = f.items.find((i: any) => i.id === 'pf-ceiling-2026-09-17');
    expect(pf.status).toBe('applied');
    expect(pf.statusLabel).toBe('Applied in config');
    expect(f.counts.byStatus.applied).toBe(1);
  });

  it('"does not apply to us" must say why', async () => {
    const res = await api().put(`${P}/items/pf-ceiling-2026-09-17/status`).send({ status: 'not_applicable' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Say why this does not apply to the company.');
    expect(fake.tables.hrms_radar_status ?? []).toHaveLength(0);

    ok(await api().put(`${P}/items/pf-ceiling-2026-09-17/status`).send({ status: 'not_applicable', note: 'No PF members in this entity.' }));
    expect(fake.tables.hrms_radar_status!).toHaveLength(1);
  });

  it('deciding twice updates the one row rather than adding a second answer', async () => {
    ok(await api().put(`${P}/items/bonus-ceiling/status`).send({ status: 'acknowledged' }));
    ok(await api().put(`${P}/items/bonus-ceiling/status`).send({ status: 'applied', note: 'Done.' }));
    expect(fake.tables.hrms_radar_status!).toHaveLength(1);
    expect(fake.tables.hrms_radar_status![0]!.status).toBe('applied');
  });

  it('a key that names no item is a 404, so no decision is stored about nothing', async () => {
    const res = await api().put(`${P}/items/made-up-item/status`).send({ status: 'applied' });
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'NOT_FOUND', error: 'That radar item was not found.' });
  });

  it('another org sees its own decisions only', async () => {
    ok(await api().put(`${P}/items/bonus-ceiling/status`).send({ status: 'applied', note: 'Ours.' }));
    user = { ...MASTER, org_id: OTHER_ORG };
    const f = ok(await api().get(`${P}/feed`));
    expect(f.items.find((i: any) => i.id === 'bonus-ceiling').status).toBe('new');
    expect(f.counts.byStatus.applied).toBe(0);
  });
});

describe('raising a compliance task', () => {
  beforeEach(() => { fake.reset(); user = MASTER; seedLive(); });

  it('an actionable item becomes a real calendar row, dated before the change bites', async () => {
    const out = ok(await api().post(`${P}/items/bonus-ceiling/task`).send({}), 201);
    expect(out.dueOn).toBeTruthy();
    expect(out.task.name).toMatch(/^Rule radar: Bonus eligibility ceiling/);
    expect(out.task.law).toBe('Bonus');
    expect(fake.tables.hrms_compliance_tasks!).toHaveLength(1);
    expect(fake.tables.hrms_compliance_tasks![0]!.due_on).toBe(out.dueOn);
  });

  it('an UNACTIONABLE item is refused — a preview figure must not become a deadline', async () => {
    const res = await api().post(`${P}/items/tds-new-regime/task`).send({});
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'NOT_CONFIRMED' });
    expect(res.body.error).toMatch(/cannot be raised from this item yet/);
    expect(res.body.error).toMatch(/Confirm the slabs/);
    expect(fake.tables.hrms_compliance_tasks ?? []).toHaveLength(0);
  });

  it('every unactionable item is refused, not just the one', async () => {
    const unactionable = buildRadarItems('2026-12-02').filter((i) => !i.actionable);
    expect(unactionable.length).toBeGreaterThan(1);
    for (const i of unactionable) {
      const res = await api().post(`${P}/items/${i.id}/task`).send({});
      expect({ id: i.id, status: res.status }).toEqual({ id: i.id, status: 400 });
      expect(res.body.code).toBe('NOT_CONFIRMED');
    }
    expect(fake.tables.hrms_compliance_tasks ?? []).toHaveLength(0);
  });

  it('a due date in the past is refused', async () => {
    const res = await api().post(`${P}/items/bonus-ceiling/task`).send({ due_on: '2020-01-01' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('The due date cannot be in the past.');
  });

  it('with no legal entity on file it says so rather than throwing', async () => {
    fake.reset();
    const res = await api().post(`${P}/items/bonus-ceiling/task`).send({});
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Add a legal entity before raising a compliance task.');
  });
});
