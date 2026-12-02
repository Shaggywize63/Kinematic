/**
 * The site-kiosk PUNCH endpoint (HRMS phase 19). NO user JWT: a shared tablet at a factory gate cannot sign in as the
 * master admin, so this is mounted at /api/v1/kiosk BEFORE the requireAuth catch-all, exactly like the Tally agent and
 * the consumer-capture routes.
 *
 *   POST punch   { code, pin, direction }  with  X-Kiosk-Token: <device token>
 *
 * ── Why this is safe to expose ────────────────────────────────────────────────
 *
 * 1. TWO CREDENTIALS, BOTH NEEDED. The device's token (32 random bytes, issued once at enrolment, stored only as a
 *    SHA-256 hash) authenticates the tablet; the worker's own four-digit PIN (stored only as a salted scrypt hash)
 *    authorises the punch. A stolen tablet cannot punch for someone whose PIN it does not know, and a known PIN is
 *    useless away from an enrolled device.
 * 2. THE TOKEN ALSO CARRIES THE TENANT. The org and the site come from the device row, never from the request, so
 *    there is no header a caller could set to punch into another company's attendance.
 * 3. THE TABLET IS TRUSTED FOR NOTHING IT COULD GET WRONG OR LIE ABOUT. The TIME is the server's (a gate tablet's
 *    clock is out of our control) and the verdict — accepted, flagged, or ignored as a double tap — is computed on
 *    the server from the person's roster, shift window, grace minutes and their own last counted punch.
 * 4. BRUTE FORCE IS BOUNDED TWICE. Per-IP rate limiting here, and a per-person lockout in the database: N wrong PINs
 *    in a row locks that worker for the lockout window, and the counter is server state, so restarting the app does
 *    not reset it.
 * 5. IT CANNOT BE USED TO ENUMERATE STAFF. An unknown employee number and a wrong PIN return the same 401 with the
 *    same sentence.
 *
 * ── What it refuses, and what it records instead ─────────────────────────────
 *
 * Refusals are only ever "we do not know who you are" or "this device may not do that":
 *   401 KIOSK_DEVICE_UNKNOWN   — no token, an unknown token, or a revoked device
 *   401 KIOSK_BAD_CREDENTIALS  — unknown employee number, wrong PIN, or no PIN set
 *   423 KIOSK_LOCKED           — too many wrong PINs; the message says how many minutes are left
 *   409 KIOSK_DEVICE_NO_SITE   — the tablet has no site, so it cannot know whose punches it may take
 *
 * A punch that breaks a RULE is never refused. Attendance is what people are paid on, so turning a real person away
 * at the gate is a wage dispute: a doubtful punch is RECORDED, FLAGGED for HR and raises an exception, and the person
 * is told so plainly. The only unrecorded case is an accidental double tap inside the duplicate window, and even
 * that is answered with "Already recorded".
 *
 * NO BIOMETRICS are captured, stored or compared here or anywhere in this module.
 */
import { Router, Request, Response } from 'express';
import { perRouteLimit } from '../middleware/security';
import { asyncHandler } from '../utils/asyncHandler';
import { AppError } from '../utils';
import { parse } from '../services/hrms/schemas';
import { punchBody } from '../services/hrms/kiosk/schemas';
import * as kiosk from '../services/hrms/kiosk/kiosk.service';

const router = Router();

// A gate sees a punch every few seconds at shift change, and a tablet retries. 60 a minute per IP is generous for a
// real gate and still a hard ceiling on guessing: the per-person lockout is the real defence.
const limit = perRouteLimit({ windowMs: 60_000, max: 60 });

const tokenOf = (req: Request): string => {
  const h = req.header('X-Kiosk-Token') ?? '';
  const t = String(h).trim();
  if (!t) throw new AppError(401, 'This device is not recognised.', 'KIOSK_DEVICE_UNKNOWN');
  return t;
};

router.post('/punch', limit, asyncHandler(async (req: Request, res: Response) => {
  const token = tokenOf(req);
  const p = parse(punchBody, req.body ?? {});
  // A punch response is about one person at one moment: never cache it, anywhere.
  res.set('Cache-Control', 'no-store');
  res.json(await kiosk.punch({ token, code: p.code, pin: p.pin, direction: p.direction }));
}));

export default router;
