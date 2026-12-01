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
import {
  getMyDailyIncentive,
  getTeamDailyIncentive,
  getSlabPlans,
} from '../controllers/incentive.controller';

const router = Router();

router.get('/sales/me', getMyDailyIncentive);
router.get('/sales/team', getTeamDailyIncentive);
router.get('/sales/plans', getSlabPlans);

export default router;
