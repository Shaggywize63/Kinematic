/**
 * CSV/XLSX lead import. Three-stage flow:
 *   1. upload  → parses headers + rows, stashes full row set in jobs.data,
 *                heuristic + LLM-suggested column mapping
 *   2. preview → applies mapping to a 25-row sample, flags duplicates
 *   3. commit  → iterates the stored rows via findOrCreateLead (the same
 *                dedup orchestrator integrations use), returning
 *                {created, merged, errors} synchronously.
 *
 * The commit path used to dispatch to a Supabase Edge Function; now it
 * runs inline so we get atomic dedup + immediate response + a single
 * code path shared with provider webhooks.
 */
import { parse } from 'csv-parse/sync';
import * as ExcelJS from 'exceljs';
import { supabaseAdmin } from '../../lib/supabase';
import { AppError } from '../../utils';
import { complete as aiComplete } from './ai/aiClient';
import { findOrCreateLead, type NormalizedLead } from './integrations/dedup.orchestrator';

const CANONICAL_FIELDS = [
  'first_name','last_name','email','phone','alternate_mobiles','company','title','industry',
  'source','owner_email','owner_name','status','city','state','district','block','country','postal_code',
  'address_line1','address_line2','date_of_birth','gender','preferred_contact_method',
  'marketing_consent','whatsapp_consent','is_b2c','latitude','longitude','notes','tags',
];

// Cap on rows persisted to crm_import_jobs.data so the JSONB column stays
// reasonable (~10MB at 5KB/row × 10k rows). Larger files truncate with a
// row in `summary.errors` flagging the dropped tail.
const MAX_PERSISTED_ROWS = 10_000;

const IMPORT_SOURCE_NAME = 'Excel/CSV Import';

/**
 * How an import run is reported, in ONE place.
 *
 * The background finaliser and getJob's self-heal both have to answer "did this
 * work?", and they used to answer differently. The heal reported `skipped` as
 * `merged` and always said 'completed', so a file where every row was rejected
 * came back as "completed — 101 merged". That reads as success, and an operator
 * acted on it: they believed 101 leads were in the CRM when none were.
 *
 * The rule: nothing created and nothing merged means nothing reached the CRM,
 * which is a failure however the rows were lost.
 */
export function importOutcome(args: { total: number; created: number; merged: number; errorCount: number }) {
  const { total, created, merged, errorCount } = args;
  return {
    status: (total > 0 && created + merged === 0 ? 'failed' : 'completed') as 'failed' | 'completed',
    summary: { total, created, merged, error_count: errorCount },
  };
}

export async function uploadFile(org_id: string, user_id: string | undefined, fileName: string, buffer: Buffer): Promise<{ job_id: string; headers: string[]; sample: Record<string, unknown>[]; suggested_mapping: Record<string, string> }> {
  const { headers, rows } = await parseHeadersAndSample(fileName, buffer);
  const suggested = await suggestMapping(org_id, headers);

  // Cap rows persisted so the JSONB doesn't blow up; remainder dropped
  // with a note in the eventual commit summary.
  const capped = rows.slice(0, MAX_PERSISTED_ROWS);
  const truncated = rows.length > MAX_PERSISTED_ROWS;

  const { data, error } = await supabaseAdmin.from('crm_import_jobs').insert({
    org_id,
    kind: 'leads',
    file_name: fileName,
    total_rows: rows.length,
    processed_rows: 0,
    inserted: 0,
    skipped: 0,
    errors: truncated
      ? [{ row: -1, reason: `File has ${rows.length} rows; only the first ${MAX_PERSISTED_ROWS} will be imported. Split the file and re-upload to import the rest.` }]
      : [],
    status: 'mapping',
    mapping: suggested,
    sample_rows: capped.slice(0, 10),
    data: { headers, rows: capped },
    created_by: user_id ?? null,
  }).select('id').single();
  if (error) throw new AppError(500, error.message, 'DB_ERROR');

  return { job_id: data.id, headers, sample: capped.slice(0, 25), suggested_mapping: suggested };
}

/**
 * Which row holds the column names.
 *
 * Row 1 is NOT a safe assumption. A real-world sheet routinely opens with a
 * title and a note to whoever fills it in:
 *
 *     A1: All contacts – master list
 *     A2: Yellow columns are yours to fill as you send mails / call.
 *     A3: S.No | Region | City | Company | Contact Person | Phone | Email | …
 *
 * Taking row 1 gave a single column called "All contacts – master list", an
 * empty mapping, and then every data row rejected as "No name, email, or
 * phone" — an error that blames the data for a header that was simply read in
 * the wrong place. One such file lost 99 rows; a second lost 62 the same day.
 *
 * So score the first few rows and pick the best candidate. The signals, in the
 * order they matter: how many cells map to a field we actually import, how many
 * non-empty cells there are, and whether the cells read like labels rather than
 * prose. A title row scores 0 on the first and 1 on the second; the real header
 * wins comfortably. Ties go to the EARLIER row, so a well-formed file whose
 * first row is already the header is unaffected.
 */
const HEADER_SEARCH_DEPTH = 15;

export function pickHeaderRow(matrix: string[][]): number {
  let bestIdx = 0;
  let bestScore = -1;
  for (let i = 0; i < Math.min(matrix.length, HEADER_SEARCH_DEPTH); i++) {
    const cells = (matrix[i] ?? []).map((c) => (c ?? '').trim());
    const filled = cells.filter(Boolean);
    if (filled.length < 2) continue;                 // a title line is one cell
    // Cells that look like labels: short, and not a sentence.
    const labelish = filled.filter((c) => c.length <= 60 && !/[.!?]\s/.test(c)).length;
    // Cells our heuristic can actually place. This is what separates a header
    // from an incidental two-cell line of prose.
    const mappable = filled.filter((c) => canonicalForHeader(c) !== null).length;
    const distinct = new Set(filled.map((c) => c.toLowerCase())).size;
    const score = mappable * 10 + labelish * 2 + distinct;
    if (score > bestScore) { bestScore = score; bestIdx = i; }
  }
  return bestScore < 0 ? 0 : bestIdx;
}

/** Build row objects from a matrix, given the header row's index. */
function matrixToRows(matrix: string[][], headerIdx: number, raw?: unknown[][]): { headers: string[]; rows: Record<string, unknown>[] } {
  const headers = (matrix[headerIdx] ?? []).map((c) => (c ?? '').trim());
  const rows: Record<string, unknown>[] = [];
  for (let i = headerIdx + 1; i < matrix.length; i++) {
    const source = raw?.[i] ?? matrix[i];
    if (!source || !source.some((c) => c !== null && c !== undefined && String(c).trim() !== '')) continue;
    const r: Record<string, unknown> = {};
    headers.forEach((h, c) => { if (h) r[h] = source[c]; });
    rows.push(r);
  }
  return { headers: headers.filter(Boolean), rows };
}

export async function parseHeadersAndSample(fileName: string, buffer: Buffer): Promise<{ headers: string[]; rows: Record<string, unknown>[] }> {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.csv') || lower.endsWith('.tsv')) {
    // Parsed WITHOUT `columns: true` so the header row is chosen below rather
    // than assumed to be the first line.
    const matrix = parse(buffer.toString('utf-8'), {
      columns: false, skip_empty_lines: true, trim: true, bom: true, relax_column_count: true,
    }) as string[][];
    return matrixToRows(matrix, pickHeaderRow(matrix));
  }
  if (lower.endsWith('.xlsx') || lower.endsWith('.xls')) {
    const wb = new ExcelJS.Workbook();
    // exceljs's typings expect a strict ArrayBuffer; Node's Buffer is a Uint8Array view over one.
    await wb.xlsx.load(buffer as unknown as ArrayBuffer);
    const ws = wb.worksheets[0];
    const width = ws.columnCount;
    const text: string[][] = [];
    const raw: unknown[][] = [];
    ws.eachRow({ includeEmpty: true }, (row, rowNumber) => {
      const t: string[] = [];
      const v: unknown[] = [];
      for (let c = 1; c <= width; c++) {
        const cell = row.getCell(c);
        v[c - 1] = cell.value;
        // A cell can hold rich text or a formula result, neither of which
        // stringifies usefully on its own.
        const val: unknown = cell.value && typeof cell.value === 'object' && 'result' in (cell.value as object)
          ? (cell.value as { result?: unknown }).result
          : cell.value && typeof cell.value === 'object' && 'richText' in (cell.value as object)
            ? (cell.value as { richText: { text: string }[] }).richText.map((p) => p.text).join('')
            : cell.value;
        t[c - 1] = val === null || val === undefined ? '' : String(val).trim();
      }
      text[rowNumber - 1] = t;
      raw[rowNumber - 1] = v;
    });
    const dense = text.map((r) => r ?? []);
    return matrixToRows(dense, pickHeaderRow(dense), raw);
  }
  throw new AppError(400, 'Only .csv, .tsv, .xlsx supported', 'UNSUPPORTED');
}

/**
 * One header → canonical field, by name alone. Extracted so the header-row
 * detector above and the mapping suggester below agree on what "looks like a
 * column we import" means — if they disagreed, the detector could pick a row
 * the mapper then refuses to map.
 */
export function canonicalForHeader(header: string): string | null {
  const k = header.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!k) return null;
  if (/^(firstname|fname|givenname|first)$/.test(k)) return 'first_name';
  if (/^(lastname|lname|surname|familyname|last)$/.test(k)) return 'last_name';
  // Owner / assignee email MUST be checked before the generic email rule,
  // otherwise "owner_email" collapses onto `email` and the lead loses its
  // assignment (every imported lead then falls back to the importer).
  if (/(owner|assignee|assignedto|leadowner|repemail|salesrep)/.test(k) && /(email|mail)/.test(k)) return 'owner_email';
  if (/^(owneremail|leadowner|assignee|assignedto)$/.test(k)) return 'owner_email';
  if (/(email|mail)/.test(k)) return 'email';
  if (/(phone|mobile|tel)/.test(k)) return 'phone';
  if (/(company|org|account|business)/.test(k)) return 'company';
  // "Designation" is the usual Indian-English header for a job title.
  if (/(title|role|position|jobtitle|designation)/.test(k)) return 'title';
  if (/(country)/.test(k)) return 'country';
  if (/(city|town)/.test(k)) return 'city';
  if (/(industry|vertical|sector)/.test(k)) return 'industry';
  if (/(source|channel)/.test(k)) return 'source';
  if (/(note|comment|description)/.test(k)) return 'notes';
  // Not in the heuristic's own list, but unmistakable as a column name and a
  // strong vote that this row is the header rather than a title.
  if (/^(contactperson|contactname|personname|name|fullname)$/.test(k)) return 'first_name';
  if (/^(address|addressline1|street)$/.test(k)) return 'address_line1';
  // Deliberately NOT `region`: in Indian lists "Region" is as often a city or a
  // sales territory as a state, so leave it for the operator to place.
  if (/^(state|province)$/.test(k)) return 'state';
  return null;
}

async function suggestMapping(org_id: string, headers: string[]): Promise<Record<string, string>> {
  const heuristic: Record<string, string> = {};
  for (const h of headers) {
    const c = canonicalForHeader(h);
    if (c) heuristic[h] = c;
  }
  // Fill remaining via LLM if any header is unmapped
  const unmapped = headers.filter(h => !heuristic[h]);
  if (unmapped.length === 0) return heuristic;
  try {
    const reply = await aiComplete({
      org_id,
      model: process.env.CRM_LEAD_SCORING_MODEL || 'claude-haiku-4-5',
      system: `You map CSV headers to canonical lead fields. Allowed: ${CANONICAL_FIELDS.join(', ')}. Output JSON {"<header>": "<canonical>" | null}. JSON only.`,
      messages: [{ role: 'user', content: JSON.stringify({ headers: unmapped }) }],
      max_tokens: 400,
    });
    const json = JSON.parse(extractJson(reply));
    for (const h of unmapped) {
      const v = json[h];
      if (typeof v === 'string' && CANONICAL_FIELDS.includes(v)) heuristic[h] = v;
    }
  } catch {}
  return heuristic;
}

export async function previewJob(org_id: string, job_id: string, mapping: Record<string, string>) {
  // Filter by kind='leads' so a wrong job id (e.g. an activity-import
  // job id pasted in by mistake) returns 404 instead of being treated
  // as a lead import.
  const { data: job } = await supabaseAdmin.from('crm_import_jobs').select('*')
    .eq('org_id', org_id).eq('id', job_id).eq('kind', 'leads').single();
  if (!job) throw new AppError(404, 'Import job not found', 'NOT_FOUND');

  const sample = (job.sample_rows ?? []) as Record<string, unknown>[];
  const mapped = sample.map(row => mapRow(row, mapping));
  const warnings: Array<{ row: number; reason: string }> = [];
  const emails = mapped.map(r => (r.email as string)?.toLowerCase()).filter(Boolean);
  if (emails.length) {
    const { data: dups } = await supabaseAdmin.from('crm_leads').select('email')
      .eq('org_id', org_id).in('email', emails).is('deleted_at', null);
    const dupSet = new Set((dups ?? []).map(d => d.email?.toLowerCase()));
    mapped.forEach((r, i) => {
      if (r.email && dupSet.has((r.email as string).toLowerCase())) {
        warnings.push({ row: i, reason: 'Duplicate (will merge into existing lead)' });
      }
    });
  }

  // Persist the mapping AND return the refreshed job alongside the
  // mapped sample so the dashboard's Map → Review step can render
  // sample rows + the total_rows / status pills without a second
  // fetch. Keeps the {mapped_sample, warnings} keys for any older
  // callers that still read them.
  const { data: updatedJob } = await supabaseAdmin
    .from('crm_import_jobs')
    .update({ status: 'previewing', mapping })
    .eq('id', job_id)
    .select('*')
    .single();
  return {
    job: updatedJob ?? job,
    sample: mapped.slice(0, 25),
    mapped_sample: mapped.slice(0, 25),
    warnings,
  };
}

/**
 * Kicks off the import in the background and returns the job row IMMEDIATELY
 * (status='running', processed_rows=0). Long-running imports would otherwise
 * exceed the Railway request timeout and the FE would never see the result.
 *
 * The processing loop runs as an unawaited promise — Node keeps the work in
 * the event loop until it's done. The FE polls /jobs/:id to track progress
 * (processed_rows / total_rows) and detect completion (status='completed' /
 * 'failed').
 *
 * `user_id` is positional-last + optional so existing call sites
 * (crm.routes.ts:1521 `commitJob(orgId(req), body.job_id)`) keep working
 * without a route-file edit. When supplied, it stamps `created_by` on the
 * auto-created lead source so audit logs attribute the first import
 * correctly.
 */
export async function commitJob(
  org_id: string,
  job_id: string,
  user_id: string | null = null,
  client_id: string | null = null,
  // The importer may not choose lead owners (lead_form.owner_assignment = 'admin_only' and they are not an
  // admin): the file's owner / owner_email columns are ignored and every lead takes the default owner.
  ignoreOwnerColumns = false,
  // Admin's "assign every imported lead to this one team member". When set, it
  // overrides any per-row owner_email / owner_name column so the whole file goes
  // to that user. The route only passes it for a caller who may choose owners.
  defaultOwnerId: string | null = null,
) {
  const { data: job, error: loadErr } = await supabaseAdmin.from('crm_import_jobs').select('*')
    .eq('org_id', org_id).eq('id', job_id).eq('kind', 'leads').single();
  if (loadErr || !job) throw new AppError(404, 'Import job not found', 'NOT_FOUND');

  // A chosen assignee must be a real user in this org, or the whole file would
  // silently fall back to the normal assignment chain. Fail fast with a 400.
  if (defaultOwnerId) {
    const { data: ownerUser } = await supabaseAdmin.from('users')
      .select('id').eq('org_id', org_id).eq('id', defaultOwnerId).maybeSingle();
    if (!ownerUser) throw new AppError(400, 'Assignee is not a user in your organization', 'INVALID_OWNER');
  }

  const stored = (job.data ?? {}) as { headers?: string[]; rows?: Record<string, unknown>[] };
  const rows = stored.rows ?? [];

  // Refuse a file that cannot produce a single lead, and say WHY.
  //
  // findOrCreateLead needs at least one of name / email / phone, so if the
  // mapping points at none of them every row will be rejected — and the old
  // behaviour was to grind through the whole file and emit one "No name,
  // email, or phone" per row. That blames the data for what is almost always
  // a header that was read in the wrong place, and buries the real cause under
  // a hundred identical messages.
  const mapping = (job.mapping ?? {}) as Record<string, string>;
  const targets = new Set(Object.values(mapping));
  const hasIdentity = ['first_name', 'last_name', 'email', 'phone'].some((f) => targets.has(f));
  if (rows.length > 0 && !hasIdentity) {
    const headers = stored.headers ?? [];
    const detail = headers.length
      ? `The columns found were: ${headers.slice(0, 8).join(', ')}${headers.length > 8 ? ', …' : ''}.`
      : 'No columns could be read from the file.';
    const reason = `No column is mapped to a name, email or phone, so no lead can be created. ${detail} If your sheet starts with a title or instructions above the column names, delete those rows and upload again.`;
    await supabaseAdmin.from('crm_import_jobs').update({
      status: 'failed',
      processed_rows: 0, inserted: 0, skipped: rows.length,
      errors: [{ row: 0, reason }],
      summary: { total: rows.length, created: 0, merged: 0, error_count: 1 },
      data: null,
    }).eq('id', job_id);
    throw new AppError(400, reason, 'NO_IDENTITY_COLUMN');
  }

  // Flip to running + reset counters so the FE's first poll sees a clean state.
  await supabaseAdmin.from('crm_import_jobs').update({
    status: 'running', processed_rows: 0, inserted: 0, skipped: 0,
    total_rows: rows.length,
  }).eq('id', job_id);

  // Fire-and-forget. Node keeps this in the event loop until it finishes,
  // even after the HTTP response has been returned to the FE.
  void runCommitInBackground(org_id, job_id, user_id, client_id, rows, (job.mapping ?? {}) as Record<string, string>, Array.isArray(job.errors) ? job.errors : [], ignoreOwnerColumns, defaultOwnerId);

  return { ...job, status: 'running', processed_rows: 0, total_rows: rows.length };
}

async function runCommitInBackground(
  org_id: string,
  job_id: string,
  user_id: string | null,
  client_id: string | null,
  rows: Record<string, unknown>[],
  mapping: Record<string, string>,
  existingErrors: any[],
  ignoreOwnerColumns = false,
  defaultOwnerId: string | null = null,
) {
  // Auto-create or fetch the single "Excel/CSV Import" lead source per org
  // so every import attributes its leads consistently. Reports and
  // assignment rules can then target this source by name.
  const source_id = await getOrCreateImportSource(org_id, user_id, client_id);
  // If the CSV maps a `source` column, resolve each value to an existing lead
  // source (org-level or this client's) by name; unmatched rows keep the
  // default import source above. We never auto-create new sources here.
  const sourceByName = await buildSourceNameMap(org_id, client_id);

  // Resolve the CSV's `owner_email` column to user ids up front. One query
  // for the whole org (tens of users, not thousands) → an email→id map,
  // so the parallel row loop below stays lookup-free and race-free. Without
  // this, owner_email was silently dropped and every lead fell back to the
  // importer as owner.
  const ownerByEmail = await buildOwnerEmailMap(org_id);
  const ownerByName = await buildOwnerNameMap(org_id);

  let created = 0;
  let merged  = 0;
  const errors: Array<{ row: number; reason: string }> = [];
  // Parallelise findOrCreateLead. Each row was ~150-400ms sequentially
  // (3-6 DB roundtrips for hash lookup + insert + attribution); 8-way
  // parallel × in-process JS event loop drops a 1130-row import from
  // ~3-5 min to ~25-40s. Pool stays well under Supabase's default
  // connection ceiling, and per-row writes don't conflict because each
  // hits a different lead row.
  const CONCURRENCY = 10;
  // Write progress every PROGRESS_BATCH rows so the FE's poll sees the bar
  // tick. 50 keeps the DB write load light even on 10k-row imports.
  const PROGRESS_BATCH = 50;

  let nextProgressFlush = PROGRESS_BATCH;
  for (let chunkStart = 0; chunkStart < rows.length; chunkStart += CONCURRENCY) {
    const chunk = rows.slice(chunkStart, chunkStart + CONCURRENCY);
    await Promise.all(chunk.map(async (rawRow, j) => {
      const i = chunkStart + j;
      const mapped = mapRow(rawRow, mapping);
      // Custom-field columns are mapped with a `custom_fields.<key>` target and
      // collected into the jsonb bag; createLead validates/coerces them against
      // the client's crm_custom_field_defs.
      const custom_fields: Record<string, unknown> = {};
      for (const [dest, val] of Object.entries(mapped)) {
        if (dest.startsWith('custom_fields.')) {
          const cfKey = dest.slice('custom_fields.'.length);
          if (cfKey) custom_fields[cfKey] = val;
        }
      }
      const normalized: NormalizedLead = {
        first_name: textOrNull(mapped.first_name),
        last_name:  textOrNull(mapped.last_name),
        email:      textOrNull(mapped.email),
        phone:      textOrNull(mapped.phone),
        company:    textOrNull(mapped.company),
        title:      textOrNull(mapped.title),
        industry:   textOrNull(mapped.industry),
        country:    textOrNull(mapped.country),
        city:       textOrNull(mapped.city),
        state:      textOrNull(mapped.state),
        notes:      textOrNull(mapped.notes),
        date_of_birth:            textOrNull(mapped.date_of_birth),
        gender:                   textOrNull(mapped.gender),
        preferred_contact_method: textOrNull(mapped.preferred_contact_method),
        address_line1:            textOrNull(mapped.address_line1),
        address_line2:            textOrNull(mapped.address_line2),
        postal_code:              textOrNull(mapped.postal_code),
        district:                 textOrNull(mapped.district),
        block:                    textOrNull(mapped.block),
        status:                   textOrNull(mapped.status),
        tags:              splitList(mapped.tags),
        alternate_mobiles: splitList(mapped.alternate_mobiles),
        is_b2c:            parseBool(mapped.is_b2c),
        marketing_consent: parseBool(mapped.marketing_consent),
        whatsapp_consent:  parseBool(mapped.whatsapp_consent),
        latitude:          parseNum(mapped.latitude),
        longitude:         parseNum(mapped.longitude),
        custom_fields: Object.keys(custom_fields).length ? custom_fields : undefined,
      };

      if (!normalized.email && !normalized.phone && !normalized.first_name && !normalized.last_name) {
        errors.push({ row: i + 2, reason: 'No name, email, or phone' });
        return;
      }
      // Map the row's owner_email → user id. When present and matched, the
      // lead is assigned to that user; when absent or unmatched, owner_id
      // stays null and createLead's assignment chain (rule → creator →
      // default owner) takes over as before.
      // Owner can be given as an email OR a name column — and either column
      // may actually contain the other, so try both lookups on whatever value
      // is present. Email wins when both columns are mapped.
      const ownerVal = textOrNull(mapped.owner_email) ?? textOrNull(mapped.owner_name);
      const ownerKey = ownerVal ? ownerVal.toLowerCase() : null;
      const resolvedOwnerId = ownerKey && !ignoreOwnerColumns ? (ownerByEmail.get(ownerKey) ?? ownerByName.get(ownerKey) ?? null) : null;
      // "Assign all to <user>" (admin-chosen) wins over any per-row owner
      // column: the whole file goes to that one team member. ignoreOwnerColumns
      // still forces null (a non-admin import can't assign at all), and the
      // route never passes a defaultOwnerId when the caller may not choose owners.
      const owner_id = ignoreOwnerColumns ? null : (defaultOwnerId ?? resolvedOwnerId);
      const srcName = textOrNull(mapped.source);
      const rowSourceId = (srcName && sourceByName.get(srcName.toLowerCase())) || source_id;
      try {
        const r = await findOrCreateLead({
          org_id, source_id: rowSourceId, normalized, owner_id,
          integration_id: null, raw_event_id: null, user_id,
          client_id: client_id ?? undefined,
        });
        // Counter increments in JS are safe under Promise.all — the event
        // loop runs synchronous code without preemption between awaits.
        if (r.was_new) created++; else merged++;
      } catch (e) {
        errors.push({ row: i + 2, reason: (e as Error).message?.slice(0, 200) ?? 'unknown' });
      }
    }));

    const processed = Math.min(chunkStart + chunk.length, rows.length);
    if (processed >= nextProgressFlush || processed === rows.length) {
      nextProgressFlush = processed + PROGRESS_BATCH;
      await supabaseAdmin.from('crm_import_jobs').update({
        processed_rows: processed,
        inserted: created,
        skipped: merged + errors.length,
      }).eq('id', job_id);
    }
  }

  // crm_import_jobs.status is enum-constrained to
  // pending|mapping|previewing|running|completed|failed. Writing 'done'
  // here used to fail the CHECK constraint silently — the entire final
  // write got rolled back, the row stayed at status='running' with
  // summary=null, and the FE polled forever.
  const { status, summary } = importOutcome({
    total: rows.length, created, merged, errorCount: errors.length,
  });
  await supabaseAdmin.from('crm_import_jobs').update({
    status,
    processed_rows: rows.length,
    inserted: created,
    skipped: merged + errors.length,
    errors: [...existingErrors, ...errors.slice(0, 100)],
    summary,
    // Free the parsed-rows payload now that we're done — no need to keep
    // ~10k row JSON around once the import has run.
    data: null,
  }).eq('id', job_id);
}

export async function getJob(org_id: string, job_id: string) {
  const { data, error } = await supabaseAdmin.from('crm_import_jobs').select('*')
    .eq('org_id', org_id).eq('id', job_id).eq('kind', 'leads').single();
  if (error) throw new AppError(404, 'Import job not found', 'NOT_FOUND');

  // Self-heal: if the background loop wrote all rows but the final
  // summary update failed for any reason (CHECK violation, process
  // recycle, DB blip), the row stays at status='running' with
  // summary=null and the FE polls forever. Detect that on poll and
  // finalize inline so the user never sees a perpetually-stuck import.
  const row = data as any;
  const total = (row.total_rows as number) || 0;
  const processed = (row.processed_rows as number) || 0;
  if (row.status === 'running' && total > 0 && processed >= total && !row.summary) {
    const created = (row.inserted as number) ?? 0;
    const errorCount = Array.isArray(row.errors) ? row.errors.length : 0;
    // `skipped` is merged + errored, so it CANNOT be reported as `merged` —
    // doing that is what turned a total failure into "completed, 101 merged".
    const merged = Math.max(0, ((row.skipped as number) ?? 0) - errorCount);
    const { status, summary } = importOutcome({ total, created, merged, errorCount });
    const { data: healed } = await supabaseAdmin
      .from('crm_import_jobs')
      .update({ status, summary, data: null })
      .eq('id', job_id).eq('org_id', org_id)
      .select('*').single();
    return healed ?? { ...row, status, summary };
  }
  return data;
}

export async function listJobs(org_id: string) {
  const { data } = await supabaseAdmin.from('crm_import_jobs').select('*')
    .eq('org_id', org_id).eq('kind', 'leads').order('created_at', { ascending: false }).limit(50);
  return data ?? [];
}

// ── Helpers ─────────────────────────────────────────────────────────────────

// Builds a lowercased email → user-id map for the org so the import loop can
// resolve each row's `owner_email` to an owner without a per-row SELECT.
// Users with no email are skipped. Returns an empty map on error so the
// import degrades to the previous "assign to creator" behaviour rather than
// failing outright.
async function buildOwnerEmailMap(org_id: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const { data: users } = await supabaseAdmin.from('users')
    .select('id, email').eq('org_id', org_id);
  for (const u of users ?? []) {
    const email = (u as { email?: string | null }).email;
    if (email) map.set(String(email).toLowerCase().trim(), (u as { id: string }).id);
  }
  return map;
}

// name(lowercased) → user id for this org. So a CSV can assign an owner by
// NAME as well as by email. Names aren't unique, so a name shared by two users
// is treated as ambiguous and dropped (the lead falls back to the normal
// assignment chain) rather than assigned to an arbitrary one.
async function buildOwnerNameMap(org_id: string): Promise<Map<string, string>> {
  const { data: users } = await supabaseAdmin.from('users')
    .select('id, name').eq('org_id', org_id);
  const seen = new Map<string, string | null>();
  for (const u of users ?? []) {
    const name = String((u as { name?: string | null }).name ?? '').toLowerCase().trim();
    if (!name) continue;
    seen.set(name, seen.has(name) ? null : (u as { id: string }).id); // 2nd sighting → ambiguous
  }
  const map = new Map<string, string>();
  for (const [name, id] of seen) if (id) map.set(name, id);
  return map;
}

async function getOrCreateImportSource(
  org_id: string,
  user_id: string | null,
  client_id: string | null = null,
): Promise<string> {
  // The lead-sources router is clientScoped — so when a tenant-scoped
  // rep queries /lead-sources, only sources matching their client_id
  // come back. Stamp the import source with the same client_id as the
  // leads being imported so the source appears in that tenant's
  // dropdown filter (and reports, and the leads-list source column).
  let q = supabaseAdmin.from('crm_lead_sources')
    .select('id').eq('org_id', org_id).eq('name', IMPORT_SOURCE_NAME);
  if (client_id) q = q.eq('client_id', client_id);
  else q = q.is('client_id', null);
  const { data: existing } = await q.maybeSingle();
  if (existing?.id) return existing.id as string;

  const { data: created, error } = await supabaseAdmin.from('crm_lead_sources')
    .insert({ org_id, name: IMPORT_SOURCE_NAME, created_by: user_id, client_id })
    .select('id').single();
  if (error || !created) {
    // Lost a race or a unique constraint blew up — re-fetch.
    let again = supabaseAdmin.from('crm_lead_sources')
      .select('id').eq('org_id', org_id).eq('name', IMPORT_SOURCE_NAME);
    if (client_id) again = again.eq('client_id', client_id);
    else again = again.is('client_id', null);
    const { data: row } = await again.maybeSingle();
    if (row?.id) return row.id as string;
    throw new AppError(500, `Failed to create import lead source: ${error?.message ?? 'unknown'}`, 'DB_ERROR');
  }
  return created.id as string;
}

function mapRow(row: Record<string, unknown>, mapping: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [src, dest] of Object.entries(mapping)) {
    if (!dest) continue;
    const val = row[src];
    // First-non-empty wins. When two source columns map to the same
    // destination (a common auto-mapper accident — e.g. both `email`
    // and `owner_email` accidentally pointing at `email`), the second
    // one used to silently overwrite the first, and an empty CSV cell
    // would wipe a real value. Keep the earlier non-empty value
    // instead of nuking it.
    if (val === undefined || val === null) continue;
    if (typeof val === 'string' && val.trim() === '') continue;
    const existing = out[dest];
    if (existing !== undefined && existing !== null && !(typeof existing === 'string' && existing.trim() === '')) {
      continue;
    }
    out[dest] = val;
  }
  return out;
}

function textOrNull(v: unknown): string | null {
  if (v == null) return null;
  const s = String(v).trim();
  return s.length === 0 ? null : s;
}

// Split a delimited cell (comma / semicolon / pipe) into a trimmed string list.
// Returns undefined when the cell is empty so the field is left untouched.
function splitList(v: unknown): string[] | undefined {
  const s = textOrNull(v);
  if (!s) return undefined;
  const arr = s.split(/[;,|]/).map((x) => x.trim()).filter(Boolean);
  return arr.length ? arr : undefined;
}

// Parse a spreadsheet boolean. Returns undefined for anything unrecognised so
// the column is only set when the CSV clearly says true/false.
function parseBool(v: unknown): boolean | undefined {
  const s = textOrNull(v);
  if (s == null) return undefined;
  const t = s.toLowerCase();
  if (['true', '1', 'yes', 'y', 'on'].includes(t)) return true;
  if (['false', '0', 'no', 'n', 'off'].includes(t)) return false;
  return undefined;
}

function parseNum(v: unknown): number | undefined {
  const s = textOrNull(v);
  if (s == null) return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}

// name(lowercased) → source id for this org's lead sources visible to the
// client (org-level or client-scoped). Used to resolve a mapped `source`
// column to an existing source; unmatched values fall back to the import
// source. Never creates new sources.
async function buildSourceNameMap(org_id: string, client_id: string | null): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const { data } = await supabaseAdmin
    .from('crm_lead_sources')
    .select('id, name, client_id')
    .eq('org_id', org_id);
  for (const s of (data ?? []) as Array<{ id: string; name: string | null; client_id: string | null }>) {
    if (s.client_id && client_id && s.client_id !== client_id) continue; // other client's source
    const name = String(s.name ?? '').toLowerCase().trim();
    if (name && !map.has(name)) map.set(name, s.id);
  }
  return map;
}

function extractJson(s: string): string {
  const m = s.match(/\{[\s\S]*\}/);
  return m ? m[0] : '{}';
}
