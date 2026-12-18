import { Router } from 'express';
import * as ctrl from '../../controllers/distribution/schemes.controller';
import { requireAdminOrAbove } from '../../middleware/auth';
import { idempotency } from '../../middleware/idempotency';

const router = Router();
router.get('/', ctrl.list);
// Before '/:id', or the literal path is swallowed as a scheme id.
router.get('/active', ctrl.active);
router.get('/:id', ctrl.get);
router.post('/', requireAdminOrAbove, idempotency, ctrl.create);
router.post('/:id/deactivate', requireAdminOrAbove, idempotency, ctrl.deactivate);
router.post('/:id/extend', requireAdminOrAbove, ctrl.extend);
// The offer artwork — presentation only, so it changes in place like the window.
router.post('/:id/image', requireAdminOrAbove, ctrl.setImage);
router.post('/preview', ctrl.preview);
export default router;
