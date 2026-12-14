/**
 * Client onboarding API — /api/v1/onboarding.
 *
 * For the client's own admin:
 *   GET  /            where they are, and the steps they are asked (decided from their module grants)
 *   PUT  /answers     save progress; { step, answers: { <stepId>: {...} } }
 *   POST /draft       KINI drafts a lead form, the field forms, or the HR structure, from what they
 *                     have told us so far
 *   POST /applied     record that one setup job ran (the ledger that makes a re-run safe)
 *   POST /complete    finish; also gives KINI the business profile as standing context
 *   POST /skip        not now
 *
 * For the Kinematic team (Client Management):
 *   GET  /clients            where every opened client stands
 *   POST /clients/:id/start  open, or re-open, onboarding for a client
 *
 * Logic in services/onboarding/*.
 */
import type { Response } from 'express';
import type { AuthRequest } from '../types';
import { asyncHandler, ok, badRequest } from '../utils';
import {
  getState, saveAnswers, markApplied, completeOnboarding, skipOnboarding, listForOperator, startForClient,
  answersForOperator,
} from '../services/onboarding/onboarding.service';
import { draftLeadForm, draftForms, draftHrSetup } from '../services/onboarding/onboardingDraft';
import { ACTIVITY_IDS } from '../services/onboarding/onboardingModel';
import { HR_STEPS_BUILT } from '../services/onboarding/onboardingHrms';

const headerClient = (req: AuthRequest): string | null => (req.headers?.['x-client-id'] as string | undefined) || null;
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export const state = asyncHandler(async (req: AuthRequest, res: Response) => {
  ok(res, await getState(req.user!, headerClient(req)));
});

export const answers = asyncHandler(async (req: AuthRequest, res: Response) => {
  ok(res, await saveAnswers(req.user!, req.body ?? {}, headerClient(req)));
});

export const applied = asyncHandler(async (req: AuthRequest, res: Response) => {
  ok(res, await markApplied(req.user!, req.body ?? {}, headerClient(req)));
});

export const complete = asyncHandler(async (req: AuthRequest, res: Response) => {
  ok(res, await completeOnboarding(req.user!, headerClient(req)));
});

export const skip = asyncHandler(async (req: AuthRequest, res: Response) => {
  ok(res, await skipOnboarding(req.user!, headerClient(req)));
});

/**
 * KINI's drafts. The brief comes from the client's SAVED answers, not from the request body, so what is
 * drafted is always about the business they described — and a step they are not asked (a module they do
 * not have) cannot be drafted for at all.
 */
export const draft = asyncHandler(async (req: AuthRequest, res: Response) => {
  const s = await getState(req.user!, headerClient(req));
  if (!s.available || !s.can_run) { badRequest(res, 'There is no setup to draft for on this account.'); return; }
  const business = obj(s.answers.business);
  const brief = {
    company: s.client?.name ?? null,
    description: typeof business.description === 'string' ? business.description : null,
    industry: typeof business.industry === 'string' ? business.industry : null,
    sell_to: typeof business.sell_to === 'string' ? business.sell_to : null,
  };
  const kind = String((req.body ?? {}).kind ?? '');
  if (kind === 'lead_form') {
    if (!s.steps.includes('leads')) { badRequest(res, 'Lead management is not part of this account.'); return; }
    ok(res, await draftLeadForm(brief));
    return;
  }
  if (kind === 'forms') {
    if (!s.steps.includes('forms')) { badRequest(res, 'Forms are not part of this account.'); return; }
    const picked = obj(s.answers.activities).selected;
    const activities = (Array.isArray(picked) ? picked : []).map(String).filter((a) => ACTIVITY_IDS.includes(a)).slice(0, 8);
    ok(res, await draftForms(brief, activities));
    return;
  }
  if (kind === 'hr_setup') {
    // Any HR step being asked is enough: one draft covers the structure, the shifts and leave, and the
    // salary components, and each of the three steps that shows them is gated on its own modules.
    if (!HR_STEPS_BUILT.some((step) => s.steps.includes(step))) { badRequest(res, 'HR is not part of this account.'); return; }
    ok(res, await draftHrSetup(brief, s.modules.hr_areas));
    return;
  }
  badRequest(res, 'Unknown draft kind.');
});

export const operatorList = asyncHandler(async (req: AuthRequest, res: Response) => {
  ok(res, { clients: await listForOperator(req.user!) });
});

/** What one client chose during setup, for the Kinematic team. Operator-only; see answersForOperator. */
export const operatorAnswers = asyncHandler(async (req: AuthRequest, res: Response) => {
  ok(res, await answersForOperator(req.user!, String(req.params.id ?? '')));
});

export const operatorStart = asyncHandler(async (req: AuthRequest, res: Response) => {
  ok(res, await startForClient(req.user!, String(req.params.id ?? '')));
});
