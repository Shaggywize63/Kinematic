import { Response, NextFunction } from 'express';
import { AuthRequest } from '../types';
import { requireModule, requireAnyModule } from './rbac';

/**
 * The package gate in front of everything mounted under /api/v1/crm.
 *
 * Every /crm route needs the `crm` module, with one exception: the Field Force analytics page keeps its
 * per-user widget layout at `/crm/dashboard-layouts/ffm`, because layouts were built for CRM first and
 * the field-force page reused the store. That page itself is a field-force page (`analytics` module,
 * the same module its widgets' data is gated on in ffm-analytics.routes.ts), so a client who holds
 * `analytics` without `crm` could open the page but got 403 loading or saving its layout.
 *
 * So the `ffm` layout, and only that, is admitted on `crm` OR `analytics`. Nothing else is widened:
 * the other layout pages (analytics / overview / home) and every other /crm route still need `crm`,
 * and a client who holds `crm` is decided exactly as before, since `crm` satisfies both gates.
 */
export const FFM_LAYOUT_MODULES = ['crm', 'analytics'];

/**
 * `path` is the request path below the /crm mount. The match is deliberately exact and case-sensitive:
 * anything it does not recognise falls to the `crm` gate, so a miss can only ever refuse. What it does
 * recognise always reaches the layouts router with `:page` equal to `ffm`.
 */
const FFM_LAYOUT_PATH = /^\/dashboard-layouts\/ffm(?:\/|$)/;
export const isFfmLayoutPath = (path: string): boolean => FFM_LAYOUT_PATH.test(path);

export function requireCrmPackage() {
  const crm = requireModule('crm');
  const ffmLayout = requireAnyModule(FFM_LAYOUT_MODULES);
  return (req: AuthRequest, res: Response, next: NextFunction) =>
    (isFfmLayoutPath(req.path) ? ffmLayout : crm)(req, res, next);
}
