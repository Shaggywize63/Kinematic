// ── src/routes/skus.routes.ts ────────────────────────────────────────────────
import { Router } from 'express';
import { requireAuth, requireRole, requireAnyModule } from '../middleware/auth';
import { skusCtrl } from '../controllers/management.controller';

// Products are the SKU master and also what Distribution prices and sells, so a client with
// Distribution pricing (e.g. Solar Seeds) can manage them without the separate 'skus' module.
const PRODUCTS = requireAnyModule(['skus', 'distribution_pricing']);
const router = Router();
router.use(requireAuth);
router.get('/',       PRODUCTS, skusCtrl.list);
router.get('/:id',    PRODUCTS, skusCtrl.getOne);
router.post('/',      PRODUCTS, skusCtrl.create);
router.patch('/:id',  PRODUCTS, skusCtrl.update);
router.delete('/:id', PRODUCTS, skusCtrl.remove);
export default router;
