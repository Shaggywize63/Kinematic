/**
 * "Zapier / Make" marketplace card — the inbound half. A client pastes a
 * `kin_live_...` key (minted at Settings → Integrations → Developer) into
 * their own Zap/Scenario as a Bearer token so it can look up a CRM record.
 * Mounted BEFORE the global requireAuth gate — it authenticates itself via
 * the key, not a user JWT. Deliberately a tiny, read-only surface (not
 * parity with the full authenticated CRM API): this is for a Zap's
 * "look up a record" search step, not a general integration backend.
 */
import { Router } from 'express';
import { resolveKey, type ResolvedKey } from '../services/crm/developerApi/apiKeys.service';
import { get as crudGet, list as crudList } from '../services/crm/crud.service';
import { runWithProject } from '../lib/projects';
import { AppError, asyncHandler } from '../utils';
import type { Request } from 'express';

const router = Router();

interface ScopedRequest extends Request { apiKeyScope?: ResolvedKey }

const auth = asyncHandler<ScopedRequest>(async (req, _res, next) => {
  const header = req.headers.authorization || '';
  const raw = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!raw) throw new AppError(401, 'Missing API key', 'NO_API_KEY');
  const scope = await resolveKey(raw);
  if (!scope) throw new AppError(401, 'Invalid or revoked API key', 'INVALID_API_KEY');
  req.apiKeyScope = scope;
  next();
});

/** Every call below runs inside the key's own tenant project — resolveKey
 *  already found it (see that function's docstring for why). */
function withScope<T>(req: ScopedRequest, fn: () => Promise<T>): Promise<T> {
  return runWithProject(req.apiKeyScope!.project, fn);
}

router.get('/leads', auth, asyncHandler<ScopedRequest>(async (req, res) => {
  const scope = req.apiKeyScope!;
  const query: Record<string, unknown> = {};
  if (typeof req.query.phone === 'string') query.phone = req.query.phone;
  if (typeof req.query.email === 'string') query.email = req.query.email;
  if (scope.client_id) query.client_id = scope.client_id;
  const data = await withScope(req, () => crudList('crm_leads', scope.org_id, { ...query, limit: 20 }));
  res.json(data);
}));

router.get('/leads/:id', auth, asyncHandler<ScopedRequest>(async (req, res) => {
  const scope = req.apiKeyScope!;
  const data = await withScope(req, () => crudGet('crm_leads', scope.org_id, req.params.id, true, scope.client_id));
  res.json(data);
}));

router.get('/deals/:id', auth, asyncHandler<ScopedRequest>(async (req, res) => {
  const scope = req.apiKeyScope!;
  const data = await withScope(req, () => crudGet('crm_deals', scope.org_id, req.params.id, true, scope.client_id));
  res.json(data);
}));

export default router;
