/**
 * HRMS phase 18 (Verified onboarding on the server), driven over HTTP through the real router and services against
 * the in-memory PostgREST double (tests/helpers/hrmsFakeDb.ts).
 *
 * This slice handles other people's identity documents before they are even employees, so the rules pinned here are
 * the ones whose failure would be a privacy incident or a false assurance:
 *
 *   - NO PLAINTEXT LEAVES THE API. No response anywhere contains the PAN, the account number or the UAN that was
 *     typed in — only masks. Asserted by scanning the whole serialised response for the literal values.
 *   - THE FULL AADHAAR IS NEVER STORED. It is sent for the one check, and the stored row holds four digits and
 *     nothing else. Asserted against the table rows, not just the response.
 *   - AT REST IT IS SEALED. The case row's pan_enc / bank_enc / uan_enc are `h1:` payloads, and the plaintext does
 *     not appear anywhere in the serialised table.
 *   - A CHECK CANNOT RUN WITHOUT RECORDED CONSENT, and the consent text is stored verbatim as it was shown.
 *   - READINESS IS THE SERVER'S: a case cannot be cleared while a mandatory check is open, however the request asks,
 *     and clearing re-derives it from the step rows.
 *   - A SIMULATED RESULT IS LABELLED AS SIMULATED, every time, and the bootstrap says so too.
 *   - EDITING A CHECKED VALUE RESETS ITS CHECK, so a "verified" row always refers to the value on file.
 *   - RE-RUNNING DROPS AN EARLIER ACCEPTANCE, so an override cannot end up attached to a different answer.
 *   - FORGETTING THE DOCUMENTS keeps the history, which is how the consent line's "deleted within 30 days" promise is
 *     kept without losing the audit trail.
 * Plus tenant scoping and the activity log.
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
import { MASTER, OTHER_ORG, seedCompany, seedPeople } from './helpers/hrmsPayrollScenario';
import { consentLine, sampleAadhaar, STEP_ORDER } from '../src/services/hrms/verify/engine';
import { readPan } from '../src/services/hrms/verify/mapping';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fake = (require('../src/lib/supabase') as { __db: HrmsFakeDb }).__db;

let user: any = MASTER;
const app = express();
app.use(express.json({ limit: '5mb' }));
app.use((req: any, _res, next) => { req.user = user; next(); });
app.use('/hrms', hrmsRouter);
const api = () => request(app);
const P = '/hrms/verify';
const UNKNOWN = '99999999-9999-4999-8999-999999999999';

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

// ── the planted identities the simulated registries know ────────────────────
// Rahul is the fully clean case: his PAN, account and UAN all come back in his name.
const RAHUL = {
  name: 'Rahul Deshmukh',
  pan: 'CKTPD3390H',
  account: '50100234567891',          // not in BANK_BOOK, so the holder name is taken as typed
  ifsc: 'HDFC0001234',
  uan: '100412345678',
  aadhaar: sampleAadhaar(7),
};
// Shreya's PAN is spelt differently in the registry — the planted mismatch.
const SHREYA = { name: 'Shreya Banerjee', pan: 'BQMPB7781L' };

let people: Record<string, Row>;
beforeAll(() => { process.env.HRMS_DATA_KEY = 'api-test-hrms-data-key-0123456789abcdef'; });
beforeEach(() => {
  fake.reset(); user = MASTER; seedCompany(fake); people = seedPeople(fake);
  for (const level of ['error', 'warn'] as const) jest.spyOn(logger, level).mockImplementation((() => undefined) as never);
});
afterEach(() => { jest.restoreAllMocks(); });

const openCase = async (over: Record<string, unknown> = {}): Promise<Row> => ok(await api().post(`${P}/cases`).send({
  name: RAHUL.name,
  role: 'Site Supervisor',
  join_date: '2026-12-15',
  pan: RAHUL.pan,
  bank_account: RAHUL.account,
  ifsc: RAHUL.ifsc,
  account_holder: RAHUL.name,
  uan: RAHUL.uan,
  ...over,
}), 200);

const run = (id: string, step: string, over: Record<string, unknown> = {}) =>
  api().post(`${P}/cases/${id}/run`).send({ step, consent_by: RAHUL.name, ...over });

/** Run the four mandatory checks the way a real flow would, each with consent. */
async function runMandatory(id: string): Promise<Row> {
  let body: Row = {};
  body = ok(await run(id, 'pan'));
  body = ok(await run(id, 'aadhaar', { aadhaar: RAHUL.aadhaar }));
  body = ok(await run(id, 'bank'));
  body = ok(await run(id, 'uan'));
  return body;
}

const stepOf = (c: Row, key: string): Row => (c.steps as Row[]).find((s) => s.step === key)!;
const caseRow = (id: string): Row => (fake.tables.hrms_verify_cases ?? []).find((r) => r.id === id)!;

/** The text of a whole response (or table), for "this secret must not appear anywhere in it" assertions. */
const serialised = (v: unknown) => JSON.stringify(v);

describe('opening a case', () => {
  it('creates the six steps, all not started, and nothing is cleared yet', async () => {
    const c = await openCase();
    expect((c.steps as Row[]).map((s) => s.step)).toEqual(STEP_ORDER);
    expect((c.steps as Row[]).every((s) => s.status === 'not_started' && s.runs === 0)).toBe(true);
    expect(c.cleared).toBeNull();
    expect(c.readiness).toMatchObject({ mandatoryDone: 0, mandatoryTotal: 4, canClear: false, pct: 0 });
  });

  it('refuses a case with no joining date', async () => {
    refused(await api().post(`${P}/cases`).send({ name: RAHUL.name }), 400, 'VALIDATION');
  });

  it('seals the identity documents at rest: the row holds h1: payloads, never the numbers', async () => {
    const c = await openCase();
    const row = caseRow(String(c.id));
    for (const col of ['pan_enc', 'bank_enc', 'uan_enc']) expect(String(row[col])).toMatch(/^h1:/);
    // The numbers themselves appear nowhere in the stored row.
    const stored = serialised(row);
    for (const secret of [RAHUL.pan, RAHUL.account, RAHUL.uan]) expect(stored).not.toContain(secret);
    // And they are recoverable only with the case's own context.
    expect(readPan(row)).toBe(RAHUL.pan);
  });

  it('returns masks, never the values that were typed in', async () => {
    const c = await openCase();
    expect(c.pan_masked).toBe('XXXXXX390H');
    expect(c.bank_account_masked).toBe('••••••••••7891');
    expect(c.uan_masked).toBe('XXXXXXXX5678');
    expect(c.pan_on_file).toBe(true);
    const body = serialised(c);
    for (const secret of [RAHUL.pan, RAHUL.account, RAHUL.uan]) expect(body).not.toContain(secret);
    // The IFSC and the holder name are not secrets and are shown as typed.
    expect(c.bank_ifsc).toBe(RAHUL.ifsc);
  });
});

describe('consent', () => {
  it('refuses the first run of a check with no consent recorded', async () => {
    const c = await openCase();
    refused(await api().post(`${P}/cases/${c.id}/run`).send({ step: 'pan' }), 400, 'VALIDATION',
      "Record the person's consent before the PAN check.");
    // Nothing ran: the step is untouched and no consent row was written.
    const after = ok(await api().get(`${P}/cases/${c.id}`));
    expect(stepOf(after, 'pan')).toMatchObject({ status: 'not_started', runs: 0, consent_at: null });
    expect((fake.tables.hrms_verify_consents ?? []).length).toBe(0);
  });

  it('stores the consent text verbatim, with who accepted it, and does not ask again on a re-run', async () => {
    const c = await openCase();
    ok(await run(String(c.id), 'pan'));
    const { consents } = ok(await api().get(`${P}/cases/${c.id}/consents`));
    expect(consents).toHaveLength(1);
    expect(consents[0]).toMatchObject({ step: 'pan', accepted_by: RAHUL.name, method: 'typed', text: consentLine('pan') });
    // The stored sentence is the one the joiner was shown, not a key or a flag.
    expect(consents[0].text).toContain('to deduct income tax at the right rate');

    // A second run needs no new consent, and does not add a second record.
    ok(await api().post(`${P}/cases/${c.id}/run`).send({ step: 'pan' }));
    expect(ok(await api().get(`${P}/cases/${c.id}/consents`)).consents).toHaveLength(1);
  });
});

describe('running the checks', () => {
  it('verifies a clean PAN and labels the result as simulated', async () => {
    const c = await openCase();
    const after = ok(await run(String(c.id), 'pan'));
    const pan = stepOf(after, 'pan');
    expect(pan).toMatchObject({ status: 'verified', runs: 1, ran_by: MASTER.name, provider: 'simulation', simulated: true });
    expect(pan.evidence).toContain('RAHUL DESHMUKH');
    expect(pan.consent_at).not.toBeNull();
  });

  it('reports a name mismatch with both sides, and does not quietly accept a near miss', async () => {
    const c = await openCase({ name: SHREYA.name, pan: SHREYA.pan });
    const after = ok(await run(String(c.id), 'pan', { consent_by: SHREYA.name }));
    expect(stepOf(after, 'pan')).toMatchObject({
      status: 'mismatch',
      compare: { label: 'Name on PAN', ours: SHREYA.name, theirs: 'SHREYA BANERJI' },
    });
    expect(after.readiness.canClear).toBe(false);
    expect(after.readiness.blocking[0]).toMatchObject({ key: 'pan' });
  });

  it('keeps only the last four digits of an Aadhaar, and the full number is nowhere', async () => {
    const c = await openCase();
    const after = ok(await run(String(c.id), 'aadhaar', { aadhaar: RAHUL.aadhaar }));
    expect(stepOf(after, 'aadhaar').status).toBe('verified');
    expect(after.aadhaar_last4).toBe(RAHUL.aadhaar.slice(-4));
    expect(after.aadhaar_shown).toBe(`XXXX XXXX ${RAHUL.aadhaar.slice(-4)}`);

    // Not in the response, not in the case row, not in the step rows, not in the log.
    expect(serialised(after)).not.toContain(RAHUL.aadhaar);
    for (const t of ['hrms_verify_cases', 'hrms_verify_steps', 'hrms_verify_consents', 'hrms_verify_log']) {
      expect(serialised(fake.tables[t] ?? [])).not.toContain(RAHUL.aadhaar);
    }
    // The stored row carries four digits and no column for the rest.
    expect(Object.keys(caseRow(String(c.id))).filter((k) => k.includes('aadhaar'))).toEqual(['aadhaar_last4']);
  });

  it('refuses a malformed Aadhaar with the checksum message and stores nothing', async () => {
    const c = await openCase();
    const after = ok(await run(String(c.id), 'aadhaar', { aadhaar: '234567890123' }));
    expect(stepOf(after, 'aadhaar')).toMatchObject({ status: 'failed' });
    expect(stepOf(after, 'aadhaar').evidence).toContain('checksum');
    expect(after.aadhaar_last4).toBeNull();
  });

  it('a slow check comes back in progress first, then answers on the second run', async () => {
    const c = await openCase({ degree: 'B.E. Civil', institution: 'University of Mumbai', grad_year: '2019' });
    let after = ok(await run(String(c.id), 'education'));
    expect(stepOf(after, 'education')).toMatchObject({ status: 'in_progress', runs: 1 });
    after = ok(await api().post(`${P}/cases/${c.id}/run`).send({ step: 'education' }));
    expect(stepOf(after, 'education')).toMatchObject({ status: 'verified', runs: 2 });
    // Education is not mandatory: it was never blocking.
    expect(after.readiness.mandatoryTotal).toBe(4);
  });

  it('a generated UAN is sealed like any other, and only its mask is returned', async () => {
    const c = await openCase({ uan: '' });
    const after = ok(await run(String(c.id), 'uan'));
    const uanStep = stepOf(after, 'uan');
    expect(uanStep.status).toBe('verified');
    expect(after.results.uanStatus).toBe('generated');
    expect(String(caseRow(String(c.id)).uan_enc)).toMatch(/^h1:/);
    // The evidence sentence names the generated number — that is the point of it — but the stored UAN column does not.
    const made = /UAN, (\d{12}),/.exec(String(uanStep.evidence))?.[1];
    expect(made).toMatch(/^\d{12}$/);
    expect(after.uan_masked).toBe(`XXXXXXXX${made!.slice(-4)}`);
  });
});

describe('mismatches: accepting and correcting', () => {
  it('accepts a mismatch only with a reason, and only when it IS a mismatch', async () => {
    const c = await openCase({ name: SHREYA.name, pan: SHREYA.pan });
    ok(await run(String(c.id), 'pan', { consent_by: SHREYA.name }));

    refused(await api().post(`${P}/cases/${c.id}/accept`).send({ step: 'pan', reason: '  ' }), 400, 'VALIDATION',
      'Give a reason for accepting the mismatch.');
    // The bank check has not run, so it is not a mismatch and cannot be accepted.
    refused(await api().post(`${P}/cases/${c.id}/accept`).send({ step: 'bank', reason: 'looks fine' }), 400, 'VALIDATION',
      'Only a mismatch can be accepted.');

    const after = ok(await api().post(`${P}/cases/${c.id}/accept`).send({ step: 'pan', reason: 'Maiden-name spelling; PAN card seen in person.' }));
    expect(stepOf(after, 'pan').accepted).toMatchObject({ by: MASTER.name, reason: 'Maiden-name spelling; PAN card seen in person.' });
    // An accepted mismatch counts as done.
    expect(after.readiness.blocking.map((b: Row) => b.key)).not.toContain('pan');
  });

  it('re-running a step drops an earlier acceptance', async () => {
    const c = await openCase({ name: SHREYA.name, pan: SHREYA.pan });
    ok(await run(String(c.id), 'pan', { consent_by: SHREYA.name }));
    ok(await api().post(`${P}/cases/${c.id}/accept`).send({ step: 'pan', reason: 'Seen in person.' }));
    const after = ok(await api().post(`${P}/cases/${c.id}/run`).send({ step: 'pan' }));
    // Same answer, but the acceptance is gone: it was an acceptance of the previous run.
    expect(stepOf(after, 'pan')).toMatchObject({ status: 'mismatch', runs: 2, accepted: null });
    expect(after.readiness.blocking.map((b: Row) => b.key)).toContain('pan');
  });

  it('a requested correction is why the step is blocking', async () => {
    const c = await openCase({ name: SHREYA.name, pan: SHREYA.pan });
    ok(await run(String(c.id), 'pan', { consent_by: SHREYA.name }));
    const after = ok(await api().post(`${P}/cases/${c.id}/correction`).send({ step: 'pan', note: 'Send a PAN card copy.' }));
    expect(stepOf(after, 'pan').correction).toMatchObject({ note: 'Send a PAN card copy.', by: MASTER.name });
    expect(after.readiness.blocking.find((b: Row) => b.key === 'pan').why).toMatch(/Correction requested on/);
  });
});

describe('editing a case', () => {
  it('resets the check of a value that changed, and says so in the log', async () => {
    const c = await openCase();
    const id = String(c.id);
    let after = ok(await run(id, 'pan'));
    expect(stepOf(after, 'pan').status).toBe('verified');

    after = ok(await api().patch(`${P}/cases/${id}`).send({ pan: 'AJRPB4412K' }));
    // The earlier pass was a pass of a PAN that is no longer on file.
    expect(stepOf(after, 'pan')).toMatchObject({ status: 'not_started', runs: 0, evidence: null });
    const log = ok(await api().get(`${P}/bootstrap`)).log as Row[];
    expect(log.some((l) => String(l.action).includes('checks reset') && String(l.detail).includes('PAN'))).toBe(true);
  });

  it('leaves a check alone when its value did not change', async () => {
    const c = await openCase();
    const id = String(c.id);
    ok(await run(id, 'pan'));
    const after = ok(await api().patch(`${P}/cases/${id}`).send({ role: 'Senior Site Supervisor' }));
    expect(stepOf(after, 'pan').status).toBe('verified');
    expect(after.role).toBe('Senior Site Supervisor');
  });
});

describe('clearing to join', () => {
  it('refuses while a mandatory check is open, whatever the body says', async () => {
    const c = await openCase();
    const id = String(c.id);
    ok(await run(id, 'pan'));
    refused(await api().post(`${P}/cases/${id}/clear`).send({ write_to_employee: true, cleared: true, readiness: { canClear: true } }),
      400, 'VALIDATION', /Aadhaar check: Not started\./);
    expect(ok(await api().get(`${P}/cases/${id}`)).cleared).toBeNull();
  });

  it('clears once the four mandatory checks are done, and records that some results were simulated', async () => {
    const c = await openCase();
    const id = String(c.id);
    const ready = await runMandatory(id);
    expect(ready.readiness).toMatchObject({ mandatoryDone: 4, canClear: true, pct: 100 });

    const cleared = ok(await api().post(`${P}/cases/${id}/clear`).send({}));
    expect(cleared.cleared).toMatchObject({ by: MASTER.name, wroteToEmployee: false });  // no employee linked
    const log = ok(await api().get(`${P}/bootstrap`)).log as Row[];
    const line = log.find((l) => l.action === 'Cleared to join')!;
    expect(String(line.detail)).toContain('some results came from the simulation, not a registry');
  });

  it('writes the checked values into the linked employee record, re-sealed under that employee', async () => {
    const employeeId = String(people.aarav!.id);
    const c = await openCase({ employee_id: employeeId });
    const id = String(c.id);
    await runMandatory(id);
    const cleared = ok(await api().post(`${P}/cases/${id}/clear`).send({ write_to_employee: true }));
    expect(cleared.cleared.wroteToEmployee).toBe(true);

    const emp = (fake.tables.hrms_employees ?? []).find((r) => r.id === employeeId)!;
    expect(String(emp.pan_enc)).toMatch(/^h1:/);
    expect(String(emp.bank_enc)).toMatch(/^h1:/);
    expect(emp.aadhaar_last4).toBe(RAHUL.aadhaar.slice(-4));
    expect(emp.aadhaar_verified).toBe(true);
    expect(emp.uan).toBe(RAHUL.uan);
    // The employee's payload is sealed under the EMPLOYEE's context, so it is not the case's ciphertext copied over.
    expect(emp.pan_enc).not.toBe(caseRow(id).pan_enc);
    const { readPan: readEmployeePan } = require('../src/services/hrms/model');
    expect(readEmployeePan(emp)).toBe(RAHUL.pan);
  });

  it('refuses a second clearance, and a re-open needs a reason', async () => {
    const c = await openCase();
    const id = String(c.id);
    await runMandatory(id);
    ok(await api().post(`${P}/cases/${id}/clear`).send({}));
    refused(await api().post(`${P}/cases/${id}/clear`).send({}), 400, 'VALIDATION', 'This person has already been cleared.');
    refused(await api().post(`${P}/cases/${id}/reopen`).send({}), 400, 'VALIDATION', 'Say why the case is being re-opened.');
    const re = ok(await api().post(`${P}/cases/${id}/reopen`).send({ reason: 'Bank account changed before joining.' }));
    expect(re.cleared).toBeNull();
    // The checks themselves survive a re-open; only the clearance is lifted.
    expect(re.readiness.canClear).toBe(true);
  });

  it('a cleared case cannot be edited or re-checked until it is re-opened', async () => {
    const c = await openCase();
    const id = String(c.id);
    await runMandatory(id);
    ok(await api().post(`${P}/cases/${id}/clear`).send({}));
    refused(await api().patch(`${P}/cases/${id}`).send({ pan: 'AJRPB4412K' }), 400, 'VALIDATION', /has been cleared/);
    refused(await api().post(`${P}/cases/${id}/run`).send({ step: 'pan' }), 400, 'VALIDATION', /has been cleared/);
  });
});

describe('keeping the promise to delete', () => {
  it('forgets the documents but keeps the case, its evidence and its history', async () => {
    const c = await openCase();
    const id = String(c.id);
    await runMandatory(id);
    const after = ok(await api().post(`${P}/cases/${id}/forget`).send({ reason: 'Did not join' }));

    expect(after.pan_on_file).toBe(false);
    expect(after.pan_masked).toBeNull();
    expect(after.bank_account_masked).toBeNull();
    expect(after.uan_masked).toBeNull();
    expect(after.aadhaar_last4).toBeNull();
    expect(after.aadhaar_shown).toBe('Not collected');
    const row = caseRow(id);
    for (const col of ['pan_enc', 'bank_enc', 'uan_enc', 'aadhaar_last4']) expect(row[col]).toBeNull();
    // The record of WHAT was checked survives.
    expect(stepOf(after, 'pan').status).toBe('verified');
    expect(stepOf(after, 'pan').evidence).toContain('RAHUL DESHMUKH');
    const log = ok(await api().get(`${P}/bootstrap`)).log as Row[];
    expect(log.some((l) => l.action === 'Identity documents deleted')).toBe(true);
  });

  it('deleting the case takes its steps and consents, and leaves the log line behind', async () => {
    const c = await openCase();
    const id = String(c.id);
    ok(await run(id, 'pan'));
    const res = ok(await api().delete(`${P}/cases/${id}`).send({ reason: 'Offer withdrawn' }));
    expect(res).toMatchObject({ deleted: true, id });

    expect((fake.tables.hrms_verify_cases ?? []).some((r) => r.id === id)).toBe(false);
    expect((fake.tables.hrms_verify_steps ?? []).some((r) => r.case_id === id)).toBe(false);
    expect((fake.tables.hrms_verify_consents ?? []).some((r) => r.case_id === id)).toBe(false);
    // The audit trail survives the case: that the documents were checked and then deleted is itself the record.
    const log = ok(await api().get(`${P}/bootstrap`)).log as Row[];
    const line = log.find((l) => l.action === 'Case deleted')!;
    expect(line).toMatchObject({ case_id: null });
    expect(String(line.detail)).toContain('Offer withdrawn');
  });
});

describe('honesty, scoping and not-found', () => {
  it('the bootstrap says the external checks are simulated', async () => {
    const boot = ok(await api().get(`${P}/bootstrap`));
    expect(boot.provider).toMatchObject({ id: 'simulation', live: false });
    expect(boot.simulation_notice).toContain('simulated');
    expect(boot.simulation_notice).toContain('nothing is sent to the income-tax department');
    expect(boot.meta.mandatory).toEqual(['pan', 'aadhaar', 'bank', 'uan']);
    expect(boot.meta.consent_lines.bank).toBe(consentLine('bank'));
  });

  it('another org\'s case is invisible and cannot be read, run, cleared or deleted', async () => {
    // HRMS is master-admin only (middleware/hrmsAccess.ts), so the scoping to pin is that a row belonging to another
    // org is not reachable through any of these endpoints — not that a second user is refused.
    const foreign = 'ee000000-0000-4000-8000-000000000001';
    (fake.tables.hrms_verify_cases ??= []).push({
      id: foreign, org_id: OTHER_ORG, client_id: null, employee_id: null,
      name: 'Someone Else', role: '', join_date: '2026-12-01',
      aadhaar_last4: null, pan_enc: null, bank_enc: null, uan_enc: null,
      degree: '', institution: '', grad_year: '', employer_name: '', employer_from: null, employer_to: null, employer_email: '',
      bank_name: null, uan_status: null, cleared_by: null, cleared_on: null, wrote_to_employee: false,
      created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    });
    (fake.tables.hrms_verify_steps ??= []).push({
      id: 'ee000000-0000-4000-8000-000000000002', org_id: OTHER_ORG, client_id: null, case_id: foreign, step: 'pan',
      status: 'verified', evidence: 'should not be visible', provider: 'simulation', provider_ref: null,
      ran_at: '2026-01-01T00:00:00.000Z', ran_by: 'Them', runs: 1, consent_at: '2026-01-01T00:00:00.000Z',
      compare_label: null, compare_ours: null, compare_theirs: null,
      accepted_by: null, accepted_on: null, accepted_reason: null,
      correction_note: null, correction_by: null, correction_on: null,
      created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    });

    const mine = await openCase();
    const boot = ok(await api().get(`${P}/bootstrap`));
    expect((boot.cases as Row[]).map((x) => x.id)).toEqual([String(mine.id)]);
    expect(serialised(boot)).not.toContain('should not be visible');

    refused(await api().get(`${P}/cases/${foreign}`), 404, 'NOT_FOUND', 'That case no longer exists.');
    refused(await api().get(`${P}/cases/${foreign}/consents`), 404, 'NOT_FOUND');
    refused(await api().post(`${P}/cases/${foreign}/run`).send({ step: 'pan', consent_by: 'X' }), 404, 'NOT_FOUND');
    refused(await api().post(`${P}/cases/${foreign}/clear`).send({}), 404, 'NOT_FOUND');
    refused(await api().post(`${P}/cases/${foreign}/forget`).send({ reason: 'x' }), 404, 'NOT_FOUND');
    refused(await api().delete(`${P}/cases/${foreign}`).send({ reason: 'x' }), 404, 'NOT_FOUND');
    // Untouched.
    expect((fake.tables.hrms_verify_cases ?? []).some((r) => r.id === foreign)).toBe(true);
  });

  it('HRMS itself is closed to anyone but the master admin, as themselves', async () => {
    const c = await openCase();
    user = { ...MASTER, impersonated_by: 'someone' };
    refused(await api().get(`${P}/cases/${c.id}`), 403, 'FORBIDDEN', 'HRMS is not available while viewing as another user');
    user = { ...MASTER, role: 'admin', email: 'someone@example.com' };
    refused(await api().get(`${P}/bootstrap`), 403, 'FORBIDDEN', 'HRMS is not available for your account');
    user = MASTER;
    expect(ok(await api().get(`${P}/cases/${c.id}`)).id).toBe(String(c.id));
  });

  it('a case that does not exist is a 404, and a bad id a 400', async () => {
    refused(await api().get(`${P}/cases/${UNKNOWN}`), 404, 'NOT_FOUND');
    refused(await api().get(`${P}/cases/not-an-id`), 400, 'VALIDATION', 'Invalid id');
  });

  it('a step that is not one of the six is refused before anything runs', async () => {
    const c = await openCase();
    refused(await api().post(`${P}/cases/${c.id}/run`).send({ step: 'passport', consent_by: 'X' }), 400, 'VALIDATION');
  });
});
