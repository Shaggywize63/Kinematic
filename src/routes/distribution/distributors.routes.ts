import { Router } from 'express';
import * as ctrl from '../../controllers/distribution/distributors.controller';
import { requireAdminOrAbove } from '../../middleware/auth';
import { idempotency } from '../../middleware/idempotency';

const router = Router();
router.get('/', ctrl.list);
router.get('/ageing', ctrl.ageingPortfolio);
router.get('/:id', ctrl.get);
router.get('/:id/billing-summary', ctrl.billingSummary);
// Excel / PDF dealer account statement (?format=json|xlsx|pdf).
router.get('/:id/statement', ctrl.statement);
router.post('/import', requireAdminOrAbove, idempotency, ctrl.bulkImport);
// Carry-forward balances for dealers that already exist (the dealer import skips those).
router.post('/opening-balances', requireAdminOrAbove, idempotency, ctrl.uploadOpeningBalances);
// Territory sheet: dealer + rep, UPDATEs salesman_id on dealers that already exist.
router.post('/rep-assignments', requireAdminOrAbove, idempotency, ctrl.uploadRepAssignments);
router.post('/', requireAdminOrAbove, idempotency, ctrl.create);
router.patch('/:id', requireAdminOrAbove, idempotency, ctrl.update);
router.delete('/:id', requireAdminOrAbove, idempotency, ctrl.remove);
export default router;
