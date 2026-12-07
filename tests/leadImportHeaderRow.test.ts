/**
 * Lead import: finding the header row, and telling the truth about the outcome.
 *
 * Both of these cost a real import. A customer's contact list — 99 rows — was
 * uploaded and every row was rejected as "No name, email, or phone", because
 * the sheet opened with a title and a note to whoever fills it in:
 *
 *     A1: All contacts – master list
 *     A2: Yellow columns are yours to fill as you send mails / call.
 *     A3: S.No | Region | City | Company | Contact Person | Phone | Email | …
 *
 * Row 1 was taken as the header, so the only "column" was the title, nothing
 * mapped, and the error blamed the data. A second list lost 62 rows the same
 * way that day.
 *
 * Worse, the job then reported `completed` with `{created: 0, merged: 101}` —
 * because getJob's self-heal reported `skipped` as `merged`. The operator read
 * that as success and believed 101 leads were in the CRM when none were.
 */
jest.mock('../src/lib/supabase', () => ({
  supabaseAdmin: {}, supabase: {}, getSupabase: () => ({}),
}));

import { pickHeaderRow, canonicalForHeader, parseHeadersAndSample, importOutcome } from '../src/services/crm/import.service';

/** The real file's opening rows, as a matrix. */
const MESSY = [
  ['All contacts – master list', '', '', '', ''],
  ["Yellow columns are yours to fill as you send mails / call. 'Mail-ready?' updates itself when an email is present.", '', '', '', ''],
  ['S.No', 'Company', 'Contact Person', 'Phone', 'Email'],
  ['1', 'Spectral Services Consultants Pvt Ltd', 'Ashish Rakheja', '+91 120 404 9000', 'ashish@spectral.net'],
];

describe('pickHeaderRow', () => {
  it('skips a title and an instruction line to find the real header', () => {
    expect(pickHeaderRow(MESSY)).toBe(2);
  });

  it('leaves a well-formed file alone', () => {
    // The common case must not regress: a header already on row 1 stays row 1.
    expect(pickHeaderRow([
      ['first_name', 'last_name', 'email', 'phone'],
      ['Jane', 'Doe', 'jane@acme.com', '9999900000'],
    ])).toBe(0);
  });

  it('prefers the earlier row when two rows score the same', () => {
    // Otherwise a data row that happens to look label-ish could win over the
    // header it sits under.
    const m = [
      ['company', 'phone'],
      ['company', 'phone'],
    ];
    expect(pickHeaderRow(m)).toBe(0);
  });

  it('falls back to row 0 when nothing looks like a header', () => {
    expect(pickHeaderRow([['just one cell'], ['another']])).toBe(0);
  });
});

describe('canonicalForHeader', () => {
  it('knows the headers this list actually used', () => {
    expect(canonicalForHeader('Company')).toBe('company');
    expect(canonicalForHeader('Contact Person')).toBe('first_name');
    expect(canonicalForHeader('Phone')).toBe('phone');
    expect(canonicalForHeader('Email')).toBe('email');
    expect(canonicalForHeader('City')).toBe('city');
    // "Designation" is the usual Indian-English header for a job title and was
    // previously left to the LLM.
    expect(canonicalForHeader('Designation')).toBe('title');
  });

  it('still puts owner_email before the generic email rule', () => {
    // Collapsing this onto `email` loses the lead's assignment.
    expect(canonicalForHeader('Owner Email')).toBe('owner_email');
    expect(canonicalForHeader('Assigned To')).toBe('owner_email');
  });

  it('refuses to guess at Region', () => {
    // In Indian lists "Region" is as often a city or a sales territory as a
    // state — in the file that prompted this it held Gurgaon / Delhi / Noida.
    expect(canonicalForHeader('Region')).toBeNull();
    expect(canonicalForHeader('State')).toBe('state');
  });

  it('returns null for a title line, which is what keeps it from scoring as a header', () => {
    expect(canonicalForHeader('All contacts – master list')).toBeNull();
    expect(canonicalForHeader('')).toBeNull();
  });
});

describe('parseHeadersAndSample', () => {
  const csv = (rows: string[][]) =>
    Buffer.from(rows.map((r) => r.map((c) => `"${c.replace(/"/g, '""')}"`).join(',')).join('\n'), 'utf-8');

  it('reads a CSV whose header is buried under a title and a note', async () => {
    const { headers, rows } = await parseHeadersAndSample('k List.csv', csv(MESSY));
    expect(headers).toEqual(['S.No', 'Company', 'Contact Person', 'Phone', 'Email']);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      Company: 'Spectral Services Consultants Pvt Ltd',
      'Contact Person': 'Ashish Rakheja',
      Email: 'ashish@spectral.net',
    });
    // The title and the note must NOT come through as data.
    expect(JSON.stringify(rows)).not.toContain('master list');
    expect(JSON.stringify(rows)).not.toContain('Yellow columns');
  });

  it('reads an ordinary CSV exactly as before', async () => {
    const { headers, rows } = await parseHeadersAndSample('leads.csv', csv([
      ['first_name', 'email'],
      ['Jane', 'jane@acme.com'],
      ['Ravi', 'ravi@acme.com'],
    ]));
    expect(headers).toEqual(['first_name', 'email']);
    expect(rows).toEqual([
      { first_name: 'Jane', email: 'jane@acme.com' },
      { first_name: 'Ravi', email: 'ravi@acme.com' },
    ]);
  });

  it('drops blank rows rather than importing them as empty leads', async () => {
    const { rows } = await parseHeadersAndSample('leads.csv', csv([
      ['first_name', 'email'],
      ['Jane', 'jane@acme.com'],
      ['', ''],
    ]));
    expect(rows).toHaveLength(1);
  });
});

describe('importOutcome', () => {
  it('calls a run that put nothing in the CRM a failure', () => {
    // The exact shape of the run that was reported as success.
    expect(importOutcome({ total: 101, created: 0, merged: 0, errorCount: 100 })).toEqual({
      status: 'failed',
      summary: { total: 101, created: 0, merged: 0, error_count: 100 },
    });
  });

  it('fails a whole-file miss even when no per-row errors were recorded', () => {
    // The old rule needed errors.length > 0 as well, so this case filed itself
    // next to a real success.
    expect(importOutcome({ total: 50, created: 0, merged: 0, errorCount: 0 }).status).toBe('failed');
  });

  it('completes when anything at all landed', () => {
    expect(importOutcome({ total: 10, created: 1, merged: 0, errorCount: 9 }).status).toBe('completed');
    expect(importOutcome({ total: 10, created: 0, merged: 3, errorCount: 7 }).status).toBe('completed');
  });

  it('completes an empty file rather than calling it a failure', () => {
    expect(importOutcome({ total: 0, created: 0, merged: 0, errorCount: 0 }).status).toBe('completed');
  });
});
