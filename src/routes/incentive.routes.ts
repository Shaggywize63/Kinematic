/**
 * Daily sales incentive (unit-slab plans).
 *
 * Mounted at /api/v1/incentives. Distinct from
 * /api/v1/distribution/incentives, which is the flat-percentage-of-order-value
 * engine for the distribution module.
 *
 * No module gate: a client with no plan row gets an empty, `noPlan: true`
 * response, so the routes are inert for every tenant that has not configured
 * one. Visibility inside a client is the caller's org-role data_scope.
 */
import { Router } from 'express';
import { requireRole } from '../middleware/auth';
import {
  getMyDailyIncentive,
  getTeamDailyIncentive,
  getSlabPlans,
  listPlans,
  createPlan,
  updatePlan,
  deletePlan,
} from '../controllers/incentive.controller';

const router = Router();

// ── Reads, for everybody ───────────────────────────────────────────────────
router.get('/sales/me', getMyDailyIncentive);
router.get('/sales/team', getTeamDailyIncentive);
// The rate tables in force. Readable by any signed-in user because the apps
// render the slabs a rep is paid on; editing them is the admin routes below.
router.get('/sales/plans', getSlabPlans);

// ── Admin: editing the plans ───────────────────────────────────────────────
// Same tier as /clients: rates are money, so a manager cannot change them.
const adminOnly = requireRole('admin', 'super_admin');

router.get('/plans', adminOnly, listPlans);
router.post('/plans', adminOnly, createPlan);
router.patch('/plans/:id', adminOnly, updatePlan);
router.delete('/plans/:id', adminOnly, deletePlan);

export default router;
