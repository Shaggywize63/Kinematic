/**
 * HRMS ↔ FIELD FORCE: the identity link. Mounted by hrms.routes.ts at /api/v1/hrms/identity, so it sits behind
 * requireAuth + requireHrmsAccess (master admin only, never while impersonating).
 *
 *   GET    report                      the worklist: suggestions, ambiguities, who has no login, who has no record
 *   POST   link                        { employee_id, user_id } -> { employee, login }
 *   POST   employees/:id/unlink        { reason } -> employee
 *   POST   from-logins                 bring logins across as employee records, pre-linked
 *
 * WHY THERE IS NO "LINK EVERYTHING" ENDPOINT. Matching people is a judgement call — shared family mobiles, a personal
 * address on one side and a work address on the other, two real people with the same name, a code typed into the
 * wrong row. A WRONG LINK SHOWS ONE PERSON ANOTHER PERSON'S SALARY and later pays one person's wages against
 * another's attendance. So `report` SUGGESTS with its evidence and a confidence, anything that matches more than one
 * row on either side is reported as ambiguous rather than guessed, and `link` confirms one pair at a time with every
 * check re-run at that moment.
 *
 * `from-logins` is the path that matters when HRMS is switched on for a tenant already running the field-force
 * module: people sign in every day and no employee record exists for any of them, so matching two lists is useless
 * when one is empty — the work is bringing the people across. It skips a login that is already linked rather than
 * duplicating it (so running it twice is safe), sets no pay (a new record has no structure and no CTC, so it cannot
 * be paid until someone deliberately gives it one), and reports every row it could not create instead of failing the
 * whole batch.
 *
 * Refusals are 400 VALIDATION with the service's own sentence ("That login is already linked to Bela Test
 * (EMP-0002).", "Say why the login is being unlinked.", "Choose a location for the new records."), 404 NOT_FOUND
 * ("This person was not found.", "That login was not found."), 503 HRMS_NOT_READY.
 */
import { Router, Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { AppError } from '../utils';
import { scopeOf, UUID_RE } from '../services/hrms/scope';
import { parse } from '../services/hrms/schemas';
import {
  confirmLink as confirmSchema, createFromLogins as fromLoginsSchema, unlink as unlinkSchema,
} from '../services/hrms/identity/schemas';
import * as identity from '../services/hrms/identity/identity.service';

const router = Router();

const idParam = (req: Request, name = 'id') => {
  const id = req.params[name];
  if (!UUID_RE.test(id)) throw new AppError(400, 'Invalid id', 'VALIDATION');
  return id;
};
const body = (req: Request) => req.body ?? {};

router.get('/report', asyncHandler(async (req: Request, res: Response) => {
  res.json(await identity.matchReport(scopeOf(req)));
}));

router.post('/link', asyncHandler(async (req: Request, res: Response) => {
  const p = parse(confirmSchema, body(req));
  res.json(await identity.confirmLink(scopeOf(req), p.employee_id, p.user_id));
}));

router.post('/employees/:id/unlink', asyncHandler(async (req: Request, res: Response) => {
  const p = parse(unlinkSchema, body(req));
  res.json(await identity.unlink(scopeOf(req), idParam(req), p.reason ?? ''));
}));

router.post('/from-logins', asyncHandler(async (req: Request, res: Response) => {
  const p = parse(fromLoginsSchema, body(req));
  res.json(await identity.createFromLogins(scopeOf(req), p.user_ids, {
    entity_id: p.entity_id,
    location_id: p.location_id,
    department_id: p.department_id,
    designation_id: p.designation_id,
    employment_type: p.employment_type,
    status: p.status,
    join_date: p.join_date,
  }));
}));

export default router;
