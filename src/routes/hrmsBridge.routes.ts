/**
 * HRMS ↔ FIELD FORCE, phase 21: the monthly payroll attendance, derived from the check-ins reps already make.
 * Mounted by hrms.routes.ts at /api/v1/hrms/bridge, behind requireAuth + requireHrmsAccess.
 *
 *   GET  attendance/:employeeId?month=YYYY-MM   derive one person's month — WRITES NOTHING
 *   GET  attendance?month=YYYY-MM               derive everyone linked, for a review screen
 *   POST attendance/:employeeId/accept          { month, unaccounted?, note? } -> writes hrms_attendance
 *   GET  log                                    who accepted what, and what they decided about the gaps
 *
 * FIELD FORCE STAYS THE CAPTURE SURFACE. Nothing in this module writes to `attendance`, `attendance_sessions`,
 * `attendance_regularizations` or the sweep. Reps keep checking in exactly as they do today; this reads those rows
 * and derives what payroll needs, so nobody types a month of attendance twice.
 *
 * ── Why accepting is a separate step ─────────────────────────────────────────
 *
 * A working day with NO attendance row means nothing was captured — a dead phone, an offline app, a sweep that did
 * not run, a day at a customer site. It is NOT evidence of absence. Calling it loss of pay docks a person's wages on
 * no evidence; calling it present pays for a day nobody can show.
 *
 * So `GET` refuses to choose: those days come back as `unaccounted`, listed by date, counted neither way, and `POST
 * accept` REQUIRES `unaccounted` to be one of `lop | present | paid_leave | weekly_off | leave_out` whenever there
 * are any. There is no default, because a default would be a silent policy about someone's pay, and the person who
 * chooses has their name on the log line.
 *
 * A day still checked in is never counted either way — it has no hours yet. For today that is normal; for an older
 * day it means a check-out went missing, and the fix for that lives in the field-force module, which already has a
 * sweep and a regularisation flow.
 *
 * A LOCKED MONTH IS REFUSED, not forced: payroll locks a month once it has paid on it.
 *
 * Refusals are 400 VALIDATION with the reason in words ("This person has no app login linked, so there are no
 * check-ins to derive from.", "3 working days have nothing recorded. Say how to treat them before accepting…",
 * "2026-11 is locked for this person because payroll has used it."), 404 NOT_FOUND, 503 HRMS_NOT_READY.
 */
import { Router, Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { AppError } from '../utils';
import { db, must, scoped, scopeOf, UUID_RE } from '../services/hrms/scope';
import { parse } from '../services/hrms/schemas';
import { acceptAttendance as acceptSchema } from '../services/hrms/bridge/schemas';
import * as bridge from '../services/hrms/bridge/attendanceBridge.service';

const router = Router();

const idParam = (req: Request, name = 'id') => {
  const id = req.params[name];
  if (!UUID_RE.test(id)) throw new AppError(400, 'Invalid id', 'VALIDATION');
  return id;
};

/** The month to derive. Defaults to the current IST month, which is what a screen opens on. */
const monthOf = (req: Request): string => {
  const raw = String((req.query.month ?? '') || '').trim();
  if (!raw) return new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 7);
  if (!bridge.MONTH_RE.test(raw)) throw new AppError(400, 'Use a month like 2026-11.', 'VALIDATION');
  return raw;
};

router.get('/attendance/:employeeId', asyncHandler(async (req: Request, res: Response) => {
  res.json(await bridge.derive(scopeOf(req), idParam(req, 'employeeId'), monthOf(req)));
}));

router.get('/attendance', asyncHandler(async (req: Request, res: Response) => {
  res.json(await bridge.deriveAll(scopeOf(req), monthOf(req)));
}));

router.post('/attendance/:employeeId/accept', asyncHandler(async (req: Request, res: Response) => {
  const p = parse(acceptSchema, req.body ?? {});
  res.json(await bridge.accept(scopeOf(req), idParam(req, 'employeeId'), p.month, {
    unaccounted: p.unaccounted,
    note: p.note,
  }));
}));

router.get('/log', asyncHandler(async (req: Request, res: Response) => {
  const s = scopeOf(req);
  const rows = (must(await scoped(db().from('hrms_bridge_log').select('*'), s)
    .order('at', { ascending: false }).limit(200)) as Record<string, unknown>[] | null) ?? [];
  res.json({
    log: rows.map((l) => ({
      id: String(l.id), at: (l.at as string | null) ?? null, by: String(l.by_name ?? ''),
      action: String(l.action ?? ''), detail: (l.detail as string | null) ?? null,
    })),
  });
}));

export default router;
