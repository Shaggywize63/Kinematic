/**
 * HRMS phase 19 (Site kiosk on the server) — the ADMIN side, mounted by hrms.routes.ts at /api/v1/hrms/kiosk, so it
 * sits behind requireAuth + requireHrmsAccess and inherits the phase 1 rules: master admin only (never while
 * impersonating), the caller's own org with client_id NULL (X-Client-Id ignored), no-store, 1 MB bodies, 503
 * HRMS_NOT_READY while the tables are missing, and HRMS's own error handler.
 *
 * THE PUNCH ITSELF IS NOT HERE. A tablet at a gate cannot be a master admin, so `POST /api/v1/kiosk/punch` is a
 * separate device-authenticated route (routes/kiosk-public.routes.ts), mounted before the auth gate. This file is
 * what HR and a supervisor use.
 *
 *   GET    bootstrap                  { rules, devices, pins, boards, exceptions, punches, log, today, … }
 *   GET    board/:locationId          one site's live board
 *   POST   rules                      save the rules -> rules
 *   POST   devices                    enrol a tablet -> { device, token }   ← the token is shown ONCE
 *   PATCH  devices/:id                rename / move a tablet -> device
 *   POST   devices/:id/rotate         issue a new token -> { device, token }  ← ONCE; the old token dies now
 *   POST   devices/:id/revoke         { reason? } -> device                   ← clears the token outright
 *   POST   pins/:employeeId           { pin, must_change? } -> pin state
 *   POST   pins/:employeeId/unlock    lift a lockout without changing the PIN -> pin state
 *   DELETE pins/:employeeId           clear the PIN -> { set: false }
 *   POST   sweep                      raise an exception per missing OUT -> { raised, found, sites }
 *   POST   exceptions/:id/resolve     { resolution } -> exception
 *   POST   punches                    add a punch by hand -> punch
 *   POST   purge                      delete punches past the retention window -> { removed, cutoff }
 *
 * WHAT NO RESPONSE EVER CONTAINS: a PIN, a PIN hash, or a device token hash. A device token appears exactly twice in
 * the lifetime of a tablet — in the enrolment response and in a rotation response — and is not recoverable
 * afterwards; `token_hint` (its last four characters) is what lists show.
 *
 * NO BIOMETRICS. The browser prototype had a simulated face-match step. Nothing in this module captures, stores or
 * compares a face or a fingerprint; `bootstrap.biometrics` is `false` and says so in words.
 *
 * Refusals are 400 VALIDATION carrying the dashboard's own sentence, unprefixed ("A PIN is four digits.", "That PIN
 * is too easy to guess. Pick another four digits.", "Keep punches for 30 days or more.", "Say what you decided, in a
 * few words.", "Say why this punch is being added by hand."), 404 NOT_FOUND ("That device no longer exists.", "No PIN
 * is set for this person.", "That exception no longer exists."), 503 HRMS_NOT_READY.
 */
import { Router, Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { AppError } from '../utils';
import { scopeOf, UUID_RE } from '../services/hrms/scope';
import { parse } from '../services/hrms/schemas';
import {
  addPunch as addPunchSchema, createDevice as createDeviceSchema, resolveException as resolveSchema,
  saveRules as saveRulesSchema, setPin as setPinSchema, updateDevice as updateDeviceSchema,
} from '../services/hrms/kiosk/schemas';
import * as kiosk from '../services/hrms/kiosk/kiosk.service';

const router = Router();

const idParam = (req: Request, name = 'id') => {
  const id = req.params[name];
  if (!UUID_RE.test(id)) throw new AppError(400, 'Invalid id', 'VALIDATION');
  return id;
};
const body = (req: Request) => req.body ?? {};
const reasonOf = (req: Request): string => {
  const v = (body(req) as { reason?: unknown }).reason;
  const s = typeof v === 'string' ? v.trim() : '';
  if (s.length > 1000) throw new AppError(400, 'reason: Too long', 'VALIDATION');
  return s;
};

router.get('/bootstrap', asyncHandler(async (req: Request, res: Response) => {
  res.json(await kiosk.kioskBootstrap(scopeOf(req)));
}));

router.get('/board/:locationId', asyncHandler(async (req: Request, res: Response) => {
  res.json(await kiosk.board(scopeOf(req), idParam(req, 'locationId')));
}));

router.post('/rules', asyncHandler(async (req: Request, res: Response) => {
  const p = parse(saveRulesSchema, body(req));
  res.json(await kiosk.saveRules(scopeOf(req), {
    duplicateWindowMin: p.duplicate_window_min,
    maxPinTries: p.max_pin_tries,
    lockoutMin: p.lockout_min,
    earlyWindowMin: p.early_window_min,
    lateWindowMin: p.late_window_min,
    retentionDays: p.retention_days,
  }));
}));

// ── devices ────────────────────────────────────────────────────────────────
router.post('/devices', asyncHandler(async (req: Request, res: Response) => {
  res.json(await kiosk.createDevice(scopeOf(req), parse(createDeviceSchema, body(req))));
}));

router.patch('/devices/:id', asyncHandler(async (req: Request, res: Response) => {
  res.json(await kiosk.renameDevice(scopeOf(req), idParam(req), parse(updateDeviceSchema, body(req))));
}));

router.post('/devices/:id/rotate', asyncHandler(async (req: Request, res: Response) => {
  res.json(await kiosk.rotateDeviceToken(scopeOf(req), idParam(req)));
}));

router.post('/devices/:id/revoke', asyncHandler(async (req: Request, res: Response) => {
  res.json(await kiosk.revokeDevice(scopeOf(req), idParam(req), reasonOf(req)));
}));

// ── PINs ───────────────────────────────────────────────────────────────────
router.post('/pins/:employeeId', asyncHandler(async (req: Request, res: Response) => {
  const p = parse(setPinSchema, body(req));
  res.json(await kiosk.setPin(scopeOf(req), idParam(req, 'employeeId'), p.pin, p.must_change === true));
}));

router.post('/pins/:employeeId/unlock', asyncHandler(async (req: Request, res: Response) => {
  res.json(await kiosk.unlockPin(scopeOf(req), idParam(req, 'employeeId')));
}));

router.delete('/pins/:employeeId', asyncHandler(async (req: Request, res: Response) => {
  res.json(await kiosk.clearPin(scopeOf(req), idParam(req, 'employeeId')));
}));

// ── exceptions and corrections ─────────────────────────────────────────────
router.post('/sweep', asyncHandler(async (req: Request, res: Response) => {
  res.json(await kiosk.sweepMissingOuts(scopeOf(req)));
}));

router.post('/exceptions/:id/resolve', asyncHandler(async (req: Request, res: Response) => {
  const { resolution } = parse(resolveSchema, body(req));
  res.json(await kiosk.resolveException(scopeOf(req), idParam(req), resolution ?? ''));
}));

router.post('/punches', asyncHandler(async (req: Request, res: Response) => {
  const p = parse(addPunchSchema, body(req));
  res.json(await kiosk.correctPunch(scopeOf(req), {
    employee_id: p.employee_id, date: p.date, minute: p.minute, direction: p.direction, note: p.note,
  }));
}));

router.post('/purge', asyncHandler(async (req: Request, res: Response) => {
  res.json(await kiosk.purgeOldPunches(scopeOf(req)));
}));

export default router;
