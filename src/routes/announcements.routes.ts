/**
 * Platform announcements — mounted at /api/v1/announcements behind requireAuth.
 *
 *   GET  /new-design/recipients   who would be written to, by bucket. Reads nothing but the user list.
 *   GET  /new-design/preview      the rendered email (html + text), so the copy can be read before it goes.
 *   POST /new-design              the real send. Requires `confirm: "SEND"` in the body.
 *
 * NAMED PLATFORM OPERATORS ONLY. This reads every client admin across every org in the project, which
 * no tenant-scoped role may do, and then writes to our customers. `isPlatformOperator` is the existing
 * cross-org test (lib/tenantScope): role super_admin, no client_id, and an address on
 * CROSS_ORG_SUPERADMIN_EMAILS. A plain super_admin — including a tenant's own — gets 403.
 *
 * WHY A CONFIRM TOKEN. The service is dry by default and this route makes the caller say SEND in the
 * body as well, because the failure mode is not a bad response: it is two dozen customers receiving
 * an email twice. Belt and braces for the one operation here that cannot be undone.
 */
import { Router, Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { AppError } from '../utils';
import type { AuthRequest } from '../types';
import { isPlatformOperator } from '../lib/tenantScope';
import {
  renderNewDesignEmail, sendNewDesignAnnouncement,
  type RecipientClass,
} from '../services/announcements.service';
import { logger } from '../lib/logger';

const router = Router();

const BUCKETS: RecipientClass[] = ['customer', 'internal', 'placeholder'];

/**
 * The tenants this may be run against, named explicitly. `kinematic` is the default for every
 * announcement (see the repo's agent guide); `default` is Tata, whose admins live in their own
 * project and who must therefore be asked for by name. Anything else is refused rather than
 * silently falling back — a typo here would announce to the wrong tenant's customers.
 */
const PROJECTS = new Set(['kinematic', 'default']);

function projectFrom(raw: unknown): string | undefined {
  const v = String(raw ?? '').trim().toLowerCase();
  if (!v) return undefined;
  if (!PROJECTS.has(v)) throw new AppError(400, `Unknown tenant "${v}". Use kinematic (the default) or default (Tata).`, 'VALIDATION');
  return v;
}

router.use((req: Request, _res: Response, next) => {
  const user = (req as AuthRequest).user as { role?: string; email?: string; client_id?: string } | undefined;
  if (!isPlatformOperator(user)) {
    throw new AppError(403, 'Announcements are limited to the Kinematic platform team.', 'FORBIDDEN');
  }
  next();
});

/** The buckets asked for, validated against the three that exist. Empty / absent means the default. */
function includeFrom(raw: unknown): RecipientClass[] | undefined {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
  const picked = list.map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  if (picked.length === 0) return undefined;
  const bad = picked.filter((x) => !BUCKETS.includes(x as RecipientClass));
  if (bad.length) throw new AppError(400, `Unknown recipient group: ${bad.join(', ')}. Use customer, internal or placeholder.`, 'VALIDATION');
  return picked as RecipientClass[];
}

router.get('/new-design/recipients', asyncHandler(async (req: Request, res: Response) => {
  res.json(await sendNewDesignAnnouncement({
    dryRun: true,
    include: includeFrom(req.query.include),
    project: projectFrom(req.query.project),
  }));
}));

router.get('/new-design/preview', asyncHandler(async (req: Request, res: Response) => {
  const rendered = renderNewDesignEmail({ recipientName: String(req.query.name ?? '') || null });
  if (String(req.query.format ?? '') === 'html') { res.type('html').send(rendered.html); return; }
  res.json(rendered);
}));

router.post('/new-design', asyncHandler(async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  if (String(b.confirm ?? '') !== 'SEND') {
    throw new AppError(400, 'This sends a real email to real customers. Pass {"confirm":"SEND"} to go ahead, or use GET /new-design/recipients to see who would get it.', 'CONFIRM_REQUIRED');
  }
  const actor = (req as AuthRequest).user as { id?: string; email?: string } | undefined;
  const include = includeFrom(b.include);
  const project = projectFrom(b.project);
  const channels = {
    email: (b.channels as { email?: boolean } | undefined)?.email !== false,
    inApp: (b.channels as { in_app?: boolean } | undefined)?.in_app !== false,
  };
  logger.info(`[announce] new-design send by ${actor?.email ?? 'unknown'} project=${project ?? 'kinematic'} include=${(include ?? ['customer']).join(',')} email=${channels.email} inApp=${channels.inApp}`);
  const report = await sendNewDesignAnnouncement({
    dryRun: false, include, channels, project, actorUserId: actor?.id,
  });
  const failed = report.results.filter((r) => r.emailStatus === 'failed').length;
  logger.info(`[announce] new-design done: ${report.results.length - failed} sent, ${failed} failed`);
  res.json(report);
}));

export default router;
