import { Router } from 'express';
import * as ctrl from '../../controllers/distribution/price-lists.controller';
import { requireAdminOrAbove } from '../../middleware/auth';
import { idempotency } from '../../middleware/idempotency';

const router = Router();
router.get('/', ctrl.list);
router.get('/:id', ctrl.get);
router.post('/', requireAdminOrAbove, idempotency, ctrl.create);
router.post('/:id/items:bulk', requireAdminOrAbove, idempotency, ctrl.bulkAddItems);
// Keep one product's price current without re-uploading the whole sheet.
router.patch('/:id/items/:itemId', requireAdminOrAbove, idempotency, ctrl.updateItem);
router.delete('/:id/items/:itemId', requireAdminOrAbove, idempotency, ctrl.removeItem);
// Prepare a revision without touching the list that prices today's orders.
router.post('/:id/clone', requireAdminOrAbove, idempotency, ctrl.clone);
router.post('/:id/activate', requireAdminOrAbove, idempotency, ctrl.activate);
export default router;
