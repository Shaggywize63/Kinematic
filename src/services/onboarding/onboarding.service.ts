/**
 * Client onboarding — the state behind the KINI-led setup wizard.
 *
 * How the pieces divide:
 *
 *  - **This service decides what a client is asked.** The step list comes from the client's real module
 *    grants (`v_client_enabled_modules`), read here on every call. The browser is told the steps; it
 *    never chooses them, so a client cannot answer their way into a module nobody activated.
 *  - **Applying the answers is done by the browser, through the product's ordinary endpoints** — the same
 *    `POST /users`, `/crm/custom-fields`, `/builder/forms`, `/expenses/policies` … that the Settings pages
 *    use. That is deliberate: every write keeps its existing validation, tenant scoping, RBAC and cache
 *    invalidation, and there is no second, drifting copy of that logic in here. What this service adds is
 *    the **ledger** (`applied`): each finished job is recorded, so a run interrupted half-way resumes
 *    without creating a second pipeline or a duplicate form.
 *  - The one thing written here directly is KINI's standing context for the client, on completion.
 *
 * A client with no row is not being onboarded and sees nothing — existing clients are untouched. The
 * table may also simply not exist (a project the migration has not reached); that reads as "not started"
 * rather than an error, so sign-in never breaks on it.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { supabaseAdmin } from '../../lib/supabase';
import { AppError, isUUID } from '../../utils';
import { logger } from '../../lib/logger';
import { isPlatformOperator } from '../../lib/tenantScope';
import { CLIENT_ADMIN_ROLES } from '../clientAdmins.service';
import {
  ACTIVITY_CATALOGUE, INDUSTRIES, JOB_ID, MAX_ANSWERS_BYTES, answersSummary, businessProfileText, isStepId,
  mergeAnswers, modulesFromRows, stepsFor, STEP_LABEL, type AnswerSection, type OnboardingModules, type StepId,
} from './onboardingModel';
import {
  ASSET_CATEGORIES, CUTOFF_CHOICES, EXIT_STEPS, JOINING_DOCUMENTS, LEAVE_TYPE_TEMPLATES, PAY_CYCLES,
  PRIVACY_AUDIENCES, PRIVATE_FIELDS, RATING_SCALES, REVIEW_CADENCES, RULE_FAMILIES, STATUTORY_FLAGS,
  SURVEY_CADENCES, TIMESHEET_GRAINS, WEEK_OFF_PATTERNS,
} from './onboardingHrms';

export type OnboardingStatus = 'not_started' | 'pending' | 'in_progress' | 'completed' | 'skipped';

export interface OnboardingUser {
  id: string;
  org_id: string;
  role?: string | null;
  name?: string | null;
  email?: string | null;
  client_id?: string | null;
}

interface ClientRow { id: string; org_id: string | null; name: string | null; login_org_id: string | null; is_active: boolean | null }
interface OnboardingRow {
  id: string; client_id: string; org_id: string; status: Exclude<OnboardingStatus, 'not_started'>;
  current_step: string | null; answers: Record<string, unknown>; applied: Record<string, unknown>;
  started_at: string | null; completed_at: string | null; skipped_at: string | null; updated_at: string | null;
}

export interface OnboardingState {
  /** False when there is nothing to show this person: no client, or no onboarding opened for it. */
  available: boolean;
  status: OnboardingStatus;
  /** Only a client admin runs the setup; everyone else may see that it is under way, not drive it. */
  can_run: boolean;
  client: { id: string; name: string } | null;
  user: { name: string };
  modules: OnboardingModules;
  steps: StepId[];
  current_step: string | null;
  answers: Record<string, unknown>;
  applied: Record<string, unknown>;
  /**
   * The lists the wizard renders its choices from. Served rather than duplicated in the browser so the
   * options a client is shown are the ones the sanitisers and the apply actually accept — a second copy
   * in the dashboard is how a choice that cannot be saved ends up on screen.
   */
  catalogue: {
    activities: typeof ACTIVITY_CATALOGUE;
    industries: typeof INDUSTRIES;
    hr: {
      week_offs: typeof WEEK_OFF_PATTERNS;
      leave_types: typeof LEAVE_TYPE_TEMPLATES;
      statutory: typeof STATUTORY_FLAGS;
      joining_documents: typeof JOINING_DOCUMENTS;
      exit_steps: typeof EXIT_STEPS;
      asset_categories: typeof ASSET_CATEGORIES;
      private_fields: typeof PRIVATE_FIELDS;
      privacy_audiences: typeof PRIVACY_AUDIENCES;
      rule_families: typeof RULE_FAMILIES;
      pay_cycles: typeof PAY_CYCLES;
      cutoffs: typeof CUTOFF_CHOICES;
      review_cadences: typeof REVIEW_CADENCES;
      rating_scales: typeof RATING_SCALES;
      timesheet_grains: typeof TIMESHEET_GRAINS;
      survey_cadences: typeof SURVEY_CADENCES;
    };
  };
}

const db = (): SupabaseClient => supabaseAdmin as unknown as SupabaseClient;
/**
 * Nothing granted. Derived rather than written out, so a flag added to `OnboardingModules` cannot be
 * forgotten here — which is how a new module would otherwise arrive silently switched ON for a client
 * whose grants could not be read.
 */
const NO_MODULES: OnboardingModules = modulesFromRows([]);

/** The table not being there yet is a normal state, not a failure — see the file comment. */
const tableMissing = (e: { code?: string; message?: string } | null | undefined): boolean =>
  !!e && (e.code === '42P01' || e.code === 'PGRST205' || /does not exist|schema cache/i.test(e.message ?? ''));

const isAdminRole = (role: string | null | undefined): boolean => {
  const r = String(role ?? '').toLowerCase();
  return r === 'super_admin' || (CLIENT_ADMIN_ROLES as readonly string[]).includes(r);
};

/**
 * Which client this caller's onboarding belongs to.
 *   1. A client-pinned user: their own client, always.
 *   2. A platform operator with a client picked (X-Client-Id): that client — so we can see, and if need be
 *      drive, exactly what the client sees.
 *   3. Org-per-client (every new client has its own org): the one client that org belongs to.
 * Anything ambiguous is null — an org with several clients and no pin does not get guessed at.
 */
export async function resolveClient(user: OnboardingUser, headerClientId?: string | null): Promise<ClientRow | null> {
  const cols = 'id, org_id, name, login_org_id, is_active';
  if (isUUID(user.client_id)) {
    const { data } = await db().from('clients').select(cols).eq('id', user.client_id as string).maybeSingle();
    return (data as ClientRow | null) ?? null;
  }
  if (isUUID(headerClientId) && isPlatformOperator(user)) {
    const { data } = await db().from('clients').select(cols).eq('id', headerClientId as string).maybeSingle();
    return (data as ClientRow | null) ?? null;
  }
  if (!isUUID(user.org_id)) return null;
  const { data } = await db().from('clients').select(cols).or(`org_id.eq.${user.org_id},login_org_id.eq.${user.org_id}`).limit(3);
  const rows = ((data ?? []) as ClientRow[]).filter((c) => c.is_active !== false);
  return rows.length === 1 ? rows[0] : null;
}

export async function modulesForClient(clientId: string): Promise<OnboardingModules> {
  const { data, error } = await db().from('v_client_enabled_modules').select('module_id, package').eq('client_id', clientId);
  if (error) {
    // Fail closed: with no readable grants the client is asked only the questions everyone gets.
    logger.warn(`[onboarding] module lookup failed for client=${clientId}: ${error.message}`);
    return NO_MODULES;
  }
  return modulesFromRows(data as Array<{ module_id: string; package: string | null }>);
}

async function readRow(clientId: string): Promise<OnboardingRow | null> {
  const { data, error } = await db().from('client_onboarding').select('*').eq('client_id', clientId).maybeSingle();
  if (error) {
    if (tableMissing(error)) return null;
    throw new AppError(500, error.message, 'DB_ERROR');
  }
  return (data as OnboardingRow | null) ?? null;
}

const asObject = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export async function getState(user: OnboardingUser, headerClientId?: string | null): Promise<OnboardingState> {
  const empty: OnboardingState = {
    available: false, status: 'not_started', can_run: false, client: null, user: { name: user.name ?? '' },
    modules: NO_MODULES, steps: [], current_step: null, answers: {}, applied: {},
    catalogue: {
      activities: ACTIVITY_CATALOGUE,
      industries: INDUSTRIES,
      hr: {
        week_offs: WEEK_OFF_PATTERNS,
        leave_types: LEAVE_TYPE_TEMPLATES,
        statutory: STATUTORY_FLAGS,
        joining_documents: JOINING_DOCUMENTS,
        exit_steps: EXIT_STEPS,
        asset_categories: ASSET_CATEGORIES,
        private_fields: PRIVATE_FIELDS,
        privacy_audiences: PRIVACY_AUDIENCES,
        rule_families: RULE_FAMILIES,
        pay_cycles: PAY_CYCLES,
        cutoffs: CUTOFF_CHOICES,
        review_cadences: REVIEW_CADENCES,
        rating_scales: RATING_SCALES,
        timesheet_grains: TIMESHEET_GRAINS,
        survey_cadences: SURVEY_CADENCES,
      },
    },
  };
  const client = await resolveClient(user, headerClientId);
  if (!client) return empty;
  const row = await readRow(client.id);
  const base = { ...empty, client: { id: client.id, name: client.name ?? 'your company' }, can_run: isAdminRole(user.role) };
  if (!row) return base;
  const modules = await modulesForClient(client.id);
  const steps = stepsFor(modules);
  return {
    ...base,
    available: true,
    status: row.status,
    modules,
    steps,
    // A step that no longer applies (a module was switched off since) is not somewhere to resume.
    current_step: row.current_step && steps.includes(row.current_step as StepId) ? row.current_step : null,
    answers: mergeAnswers(asObject(row.answers), {}, steps),
    applied: asObject(row.applied),
  };
}

/** The caller's client and its open onboarding row, or a refusal. Every write goes through this. */
async function requireRunnable(user: OnboardingUser, headerClientId?: string | null): Promise<{ client: ClientRow; row: OnboardingRow }> {
  const client = await resolveClient(user, headerClientId);
  if (!client) throw new AppError(404, 'There is no onboarding for this account.', 'NOT_FOUND');
  if (!isAdminRole(user.role)) throw new AppError(403, 'Only an admin of this account can run the setup.', 'FORBIDDEN');
  const row = await readRow(client.id);
  if (!row) throw new AppError(404, 'Onboarding has not been opened for this account yet.', 'NOT_FOUND');
  return { client, row };
}

async function patchRow(id: string, patch: Record<string, unknown>): Promise<void> {
  const { error } = await db().from('client_onboarding').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', id);
  if (error) throw new AppError(500, error.message, 'DB_ERROR');
}

export async function saveAnswers(
  user: OnboardingUser,
  body: { step?: unknown; answers?: unknown },
  headerClientId?: string | null,
): Promise<OnboardingState> {
  const { client, row } = await requireRunnable(user, headerClientId);
  const steps = stepsFor(await modulesForClient(client.id));
  const answers = mergeAnswers(asObject(row.answers), body.answers, steps);
  if (Buffer.byteLength(JSON.stringify(answers), 'utf8') > MAX_ANSWERS_BYTES) {
    throw new AppError(413, 'That is more than the setup can store. Shorten the longest answer and try again.', 'TOO_LARGE');
  }
  const patch: Record<string, unknown> = { answers };
  if (isStepId(body.step) && steps.includes(body.step)) patch.current_step = body.step;
  // Coming back to a finished or skipped setup and changing an answer reopens it.
  if (row.status !== 'in_progress') {
    patch.status = 'in_progress';
    if (!row.started_at) { patch.started_at = new Date().toISOString(); patch.started_by = user.id; }
  }
  await patchRow(row.id, patch);
  return getState(user, headerClientId);
}

/**
 * Record that one setup job has run. The browser calls this after each ordinary API call succeeds (or
 * fails), and reads the ledger back before a re-run so nothing is created twice.
 */
export async function markApplied(
  user: OnboardingUser,
  body: { job?: unknown; ok?: unknown; detail?: unknown; ref?: unknown },
  headerClientId?: string | null,
): Promise<{ applied: Record<string, unknown> }> {
  const { row } = await requireRunnable(user, headerClientId);
  const job = String(body.job ?? '');
  if (!JOB_ID.test(job)) throw new AppError(400, 'That is not a valid setup job.', 'VALIDATION_ERROR');
  const applied = { ...asObject(row.applied) };
  if (Object.keys(applied).length >= 400 && !(job in applied)) throw new AppError(400, 'Too many setup jobs recorded.', 'VALIDATION_ERROR');
  applied[job] = {
    ok: body.ok === true,
    at: new Date().toISOString(),
    ...(typeof body.detail === 'string' && body.detail ? { detail: body.detail.slice(0, 300) } : {}),
    ...(typeof body.ref === 'string' && body.ref ? { ref: body.ref.slice(0, 80) } : {}),
  };
  await patchRow(row.id, { applied });
  return { applied };
}

/**
 * Give KINI the client's own description of their business as standing context — but only where the org
 * has none yet. An org that already carries hand-written context keeps it; onboarding never overwrites
 * something a person curated.
 */
async function teachKini(client: ClientRow, answers: Record<string, unknown>, userId: string): Promise<boolean> {
  if (!isUUID(client.org_id)) return false;
  const text = businessProfileText(client.name ?? '', answers);
  if (text.length < 20) return false;
  try {
    const { data: existing } = await db().from('org_settings').select('id')
      .eq('org_id', client.org_id as string).eq('key', 'ai_domain_context').is('client_id', null).maybeSingle();
    if (existing) return false;
    const { error } = await db().from('org_settings').insert({
      org_id: client.org_id, key: 'ai_domain_context', value: { text }, client_id: null, updated_by: userId,
    });
    if (error) { logger.warn(`[onboarding] could not save KINI context for client=${client.id}: ${error.message}`); return false; }
    return true;
  } catch (e) {
    logger.warn(`[onboarding] could not save KINI context for client=${client.id}: ${(e as Error)?.message ?? e}`);
    return false;
  }
}

export async function completeOnboarding(user: OnboardingUser, headerClientId?: string | null): Promise<OnboardingState & { kini_taught: boolean }> {
  const { client, row } = await requireRunnable(user, headerClientId);
  const kini_taught = await teachKini(client, asObject(row.answers), user.id);
  await patchRow(row.id, { status: 'completed', completed_at: new Date().toISOString(), current_step: 'done' });
  return { ...(await getState(user, headerClientId)), kini_taught };
}

export async function skipOnboarding(user: OnboardingUser, headerClientId?: string | null): Promise<OnboardingState> {
  const { row } = await requireRunnable(user, headerClientId);
  // Skipping a finished setup would only hide the fact that it finished.
  if (row.status !== 'completed') await patchRow(row.id, { status: 'skipped', skipped_at: new Date().toISOString() });
  return getState(user, headerClientId);
}

// ── Operator side (Client Management) ────────────────────────────────────────

export interface OperatorRow {
  client_id: string; client_name: string; status: OnboardingStatus; current_step: string | null;
  started_at: string | null; completed_at: string | null; updated_at: string | null; jobs_done: number; jobs_failed: number;
}

const requireOperator = (user: OnboardingUser): void => {
  if (!isPlatformOperator(user)) throw new AppError(403, 'Only the Kinematic team can manage onboarding.', 'FORBIDDEN');
};

/** Where every client that has been opened for onboarding currently stands. */
export async function listForOperator(user: OnboardingUser): Promise<OperatorRow[]> {
  requireOperator(user);
  const { data, error } = await db().from('client_onboarding')
    .select('client_id, status, current_step, started_at, completed_at, updated_at, applied');
  if (error) {
    if (tableMissing(error)) return [];
    throw new AppError(500, error.message, 'DB_ERROR');
  }
  const rows = (data ?? []) as Array<OnboardingRow>;
  if (!rows.length) return [];
  const { data: clients } = await db().from('clients').select('id, name').in('id', rows.map((r) => r.client_id));
  const names = new Map(((clients ?? []) as Array<{ id: string; name: string | null }>).map((c) => [c.id, c.name ?? '']));
  return rows.map((r) => {
    const jobs = Object.values(asObject(r.applied)) as Array<{ ok?: boolean }>;
    return {
      client_id: r.client_id, client_name: names.get(r.client_id) ?? '', status: r.status, current_step: r.current_step,
      started_at: r.started_at, completed_at: r.completed_at, updated_at: r.updated_at,
      jobs_done: jobs.filter((j) => j?.ok === true).length, jobs_failed: jobs.filter((j) => j?.ok === false).length,
    };
  });
}

/**
 * WHAT ONE CLIENT CHOSE, for the Kinematic team to read.
 *
 * Operator-only, and per client on purpose: the operator LIST is a status board and must stay cheap, so it does
 * not carry anybody's answers. Sending every client's answers to the browser to show one client's would be both
 * wasteful and more of their business than the page needs.
 *
 * It returns three things, and the third is the one that earns its place:
 *
 *   `sections`  every answer, grouped by the step it was given in and rendered for a person (answersSummary).
 *   `raw`       the stored jsonb, for the times a summary is not enough — a disputed figure, or an answer shape
 *               that changed since.
 *   `failures`  the jobs that did NOT apply, with the reason the server gave at the time.
 *
 * `failures` exists because of how this gap was found. A client's setup reported success while four of its jobs
 * had failed on a database constraint, and the only record was the `applied` ledger, which nothing displayed. The
 * admin's report was "onboarding is not happening"; what had actually happened was that the Insights step was
 * refused four times and nobody could see it. A summary of what somebody chose is worth little beside the fact
 * that part of it was never applied, so both are here.
 */
/** The steps in the wizard that ask the client nothing: they carry no answer and never count as blank. */
const NO_ANSWER_STEPS = new Set<StepId>(['welcome', 'build', 'done']);

export interface OperatorAnswers {
  client: { id: string; name: string };
  status: OnboardingStatus;
  started_at: string | null;
  completed_at: string | null;
  skipped_at: string | null;
  updated_at: string | null;
  /** The steps this client was asked, from their module grants — so an unanswered step reads as unanswered, not absent. */
  steps: StepId[];
  /**
   * The steps that can actually CARRY an answer, with their labels. `steps` always includes welcome / build /
   * done, which ask nothing, so counting `steps` against `sections` would report those three as blank forever.
   */
  answerable: Array<{ step: StepId; label: string }>;
  sections: AnswerSection[];
  jobs_done: number;
  jobs_failed: number;
  failures: Array<{ id: string; detail: string; at: string | null }>;
  /** The business profile KINI was taught on completion, or null if it has not completed. */
  kini_profile: string | null;
  raw: Record<string, unknown>;
}

export async function answersForOperator(user: OnboardingUser, clientId: string): Promise<OperatorAnswers> {
  requireOperator(user);
  if (!isUUID(clientId)) throw new AppError(400, 'That is not a valid client.', 'VALIDATION_ERROR');

  const { data: client } = await db().from('clients').select('id, name').eq('id', clientId).maybeSingle();
  const c = client as { id: string; name: string | null } | null;
  if (!c) throw new AppError(404, 'That client could not be found.', 'NOT_FOUND');

  const row = await readRow(clientId);
  if (!row) throw new AppError(404, 'This client has not been opened for onboarding.', 'NOT_FOUND');

  const answers = asObject(row.answers);
  const applied = asObject(row.applied) as Record<string, { ok?: boolean; detail?: string; at?: string }>;
  const entries = Object.entries(applied);
  const asked = stepsFor(await modulesForClient(clientId));

  return {
    client: { id: c.id, name: c.name ?? '' },
    status: row.status,
    started_at: row.started_at,
    completed_at: row.completed_at,
    skipped_at: row.skipped_at,
    updated_at: row.updated_at,
    steps: asked,
    answerable: asked.filter((x) => !NO_ANSWER_STEPS.has(x)).map((step) => ({ step, label: STEP_LABEL[step] })),
    sections: answersSummary(answers),
    jobs_done: entries.filter(([, j]) => j?.ok === true).length,
    jobs_failed: entries.filter(([, j]) => j?.ok === false).length,
    failures: entries
      .filter(([, j]) => j?.ok === false)
      .map(([id, j]) => ({ id, detail: String(j?.detail ?? 'No reason was recorded.'), at: j?.at ?? null }))
      .sort((x, y) => x.id.localeCompare(y.id)),
    kini_profile: row.status === 'completed' ? businessProfileText(c.name ?? '', answers) || null : null,
    raw: answers,
  };
}

/**
 * Open (or re-open) onboarding for a client. Re-opening keeps their answers and, above all, the ledger of
 * jobs already applied — asking again must never mean configuring again.
 */
export async function startForClient(user: OnboardingUser, clientId: string): Promise<{ client_id: string; status: OnboardingStatus }> {
  requireOperator(user);
  if (!isUUID(clientId)) throw new AppError(400, 'That is not a valid client.', 'VALIDATION_ERROR');
  return openForClient(clientId);
}

/** The same, without the operator check — for the server's own use when a client is created. */
export async function openForClient(clientId: string): Promise<{ client_id: string; status: OnboardingStatus }> {
  const { data: client } = await db().from('clients').select('id, org_id, login_org_id').eq('id', clientId).maybeSingle();
  const c = client as { id: string; org_id: string | null; login_org_id: string | null } | null;
  if (!c) throw new AppError(404, 'That client could not be found.', 'NOT_FOUND');
  const orgId = c.org_id ?? c.login_org_id;
  if (!isUUID(orgId)) throw new AppError(400, 'That client has no organisation to set up.', 'VALIDATION_ERROR');
  const existing = await readRow(clientId);
  if (existing) {
    if (existing.status === 'completed' || existing.status === 'skipped') await patchRow(existing.id, { status: 'pending', current_step: null });
    return { client_id: clientId, status: 'pending' };
  }
  const { error } = await db().from('client_onboarding').insert({ client_id: clientId, org_id: orgId, status: 'pending' });
  if (error) {
    if (tableMissing(error)) throw new AppError(503, 'Onboarding is not available on this project yet.', 'UNAVAILABLE');
    // A concurrent open is fine: the row exists, which is all that was asked for.
    if (error.code !== '23505') throw new AppError(500, error.message, 'DB_ERROR');
  }
  return { client_id: clientId, status: 'pending' };
}
