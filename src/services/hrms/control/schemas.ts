import { z } from 'zod';
import { COVERAGE_KINDS, LEGAL_BASES } from './monitoringEngine';

// Request validation for the monitoring ledger (phase 23).
//
// NOTE WHAT IS NOT HERE: there is no `status` on the update body, and no "set status" schema at all. Status moves
// only through the named acts (switch on, switch off, block, unblock, consider), each with its own body and its own
// refusals, so no edit can switch surveillance on as a side effect. `status` on CREATE is accepted but the service
// refuses `on` — a practice is never added already running.
//
// The three sentences on the turn-on body are DELIBERATELY NOT duplicated here: the engine's validateTurnOn owns
// them, so the browser and the server refuse in the same words. zod only checks the shapes it must.

const UUID = z.string().uuid('Not a valid id');

export const coverage = z.object({
  kind: z.enum(COVERAGE_KINDS as [string, ...string[]]),
  locationId: UUID.nullish(),
  designationIds: z.array(UUID).max(100, 'Too many designations').optional(),
  label: z.string().trim().min(1, 'Say who this covers, in words').max(200, 'Too long'),
});

export const createPractice = z.object({
  practice_key: z.string().trim().regex(/^[a-z0-9_]{2,60}$/, 'A key is 2 to 60 characters of a-z, 0-9 and underscore'),
  name: z.string().trim().min(1, 'Name it').max(120, 'Too long'),
  collects: z.string().trim().min(1, 'Say what is collected, in plain words').max(500, 'Too long'),
  coverage,
  // 'on' is accepted by the shape and refused by the service, which gives the person the reason in a sentence.
  status: z.enum(['on', 'off', 'blocked', 'considering']).optional(),
  legal_basis: z.enum(LEGAL_BASES as [string, ...string[]]).optional(),
  consent_purpose: z.string().trim().max(200, 'Too long').nullish(),
  visible_to: z.array(z.string().trim().min(1).max(200)).max(50, 'Too many').optional(),
  purpose: z.string().trim().max(1000, 'Too long').nullish(),
  retention_days: z.number().int('Whole days').min(0).max(3650).nullish(),
  retention_rule_id: UUID.nullish(),
  blocked_reason: z.string().trim().max(1000, 'Too long').nullish(),
});

export const updatePractice = z.object({
  name: z.string().trim().min(1, 'Name it').max(120, 'Too long').optional(),
  collects: z.string().trim().min(1, 'Say what is collected, in plain words').max(500, 'Too long').optional(),
  coverage: coverage.optional(),
  legal_basis: z.enum(LEGAL_BASES as [string, ...string[]]).optional(),
  consent_purpose: z.string().trim().max(200, 'Too long').nullish(),
  visible_to: z.array(z.string().trim().min(1).max(200)).max(50, 'Too many').optional(),
  purpose: z.string().trim().max(1000, 'Too long').optional(),
  retention_rule_id: UUID.nullish(),
});

/** The service's validateTurnOn produces the refusals; these are optional so its sentences are the ones that show. */
export const turnOn = z.object({
  purpose: z.string().max(1000, 'Too long').optional(),
  retention_days: z.number().optional(),
  reviewer: z.string().max(200, 'Too long').optional(),
  retention_reason: z.string().trim().max(1000, 'Too long').nullish(),
});

export const turnOff = z.object({ note: z.string().trim().max(2000, 'Too long').nullish() });
export const blockPractice = z.object({ reason: z.string().max(1000, 'Too long').optional() });
export const unblockPractice = z.object({
  reason: z.string().max(1000, 'Too long').optional(),
  to: z.enum(['off', 'considering']).optional(),
});
export const considerPractice = z.object({ note: z.string().trim().max(2000, 'Too long').nullish() });

export const setRetention = z.object({
  retention_days: z.number().optional(),
  retention_rule_id: UUID.nullish(),
  retention_reason: z.string().trim().max(1000, 'Too long').nullish(),
});

export const reviewPractice = z.object({
  reviewer: z.string().max(200, 'Too long').optional(),
  note: z.string().trim().max(2000, 'Too long').nullish(),
});

// ─────────────────────────── phase 24: what-if scenarios ───────────────────────────
//
// zod checks the SHAPE only. Everything that needs to know the company — does this location exist, is anybody in
// this department, does this structure set basic as a percentage of CTC — is the engine's `validateInput`, whose
// field → sentence map the route returns in the 400 body. Duplicating those sentences here would let the two drift
// and give a person two different reasons for the same refusal.

const MONTH = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Pick a month');

const incrementInput = z.object({
  type: z.literal('increment'),
  percent: z.number(),
  scope: z.enum(['all', 'department', 'location', 'grade']),
  // 'all' carries no target; the engine ignores it.
  scopeValue: z.string().trim().max(200).default(''),
  fromMonth: MONTH,
});

const hiringInput = z.object({
  type: z.literal('hiring'),
  count: z.number(),
  designationId: UUID,
  annualCtc: z.number(),
  locationId: UUID,
  structureId: UUID,
  fromMonth: MONTH,
});

const structureInput = z.object({
  type: z.literal('structure'),
  structureId: UUID,
  basicPct: z.number(),
  pfOnActual: z.boolean().default(false),
  fromMonth: MONTH,
});

const statutoryInput = z.object({
  type: z.literal('statutory'),
  rule: z.enum(['pf_ceiling', 'esi_ceiling']),
  value: z.number(),
  fromMonth: MONTH,
});

export const scenarioInput = z.discriminatedUnion('type', [incrementInput, hiringInput, structureInput, statutoryInput]);

export const runScenarioBody = z.object({
  input: scenarioInput,
  /** Only used for the downloadable summary's heading. */
  name: z.string().trim().max(120).optional(),
});

export const saveScenario = z.object({
  name: z.string().trim().min(1, 'Name it').max(120, 'Too long'),
  note: z.string().trim().max(2000, 'Too long').nullish(),
  input: scenarioInput,
});

export const updateScenario = z.object({
  name: z.string().trim().min(1, 'Name it').max(120, 'Too long').optional(),
  note: z.string().trim().max(2000, 'Too long').nullish(),
  input: scenarioInput.optional(),
});

// ─────────────────────────── phase 24: the rule radar ───────────────────────────
// The "say why" rule for not_applicable lives in the service, so the sentence a person reads is the same one the
// database CHECK enforces.
export const radarStatus = z.object({
  status: z.enum(['new', 'acknowledged', 'applied', 'not_applicable']),
  note: z.string().trim().max(2000, 'Too long').nullish(),
});

export const radarTask = z.object({
  /** Omitted means "use the suggested date": two weeks before it bites, or a week out if already in force. */
  due_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter a valid date').optional(),
});
