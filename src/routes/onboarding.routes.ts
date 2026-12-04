import { Router } from 'express';
import * as ctrl from '../controllers/onboarding.controller';
import { requireAuth } from '../middleware/auth';

/**
 * Client onboarding (the KINI-led setup). Mounted at /api/v1/onboarding.
 *
 * No module gate on the router: which questions a client is asked IS the module check, and it is made
 * inside the service from their real grants. Who may write is decided there too (a client admin for their
 * own client; the Kinematic team for the /clients routes).
 */
const router = Router();
router.use(requireAuth);
router.get('/', ctrl.state);
router.put('/answers', ctrl.answers);
router.post('/draft', ctrl.draft);
router.post('/applied', ctrl.applied);
router.post('/complete', ctrl.complete);
router.post('/skip', ctrl.skip);
router.get('/clients', ctrl.operatorList);
router.get('/clients/:id/answers', ctrl.operatorAnswers);
router.post('/clients/:id/start', ctrl.operatorStart);

export default router;
