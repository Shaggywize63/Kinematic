/**
 * Authenticated admin CRUD for distribution integrations. Mounted at
 * /api/v1/distribution/integrations AFTER requireAuth in app.ts.
 */
import { Router } from 'express';
import { requireAdminOrAbove } from '../../middleware/auth';
import {
  listIntegrations,
  getIntegration,
  createIntegration,
  updateIntegration,
  deleteIntegration,
  listIntegrationEvents,
  getEventXml,
  pushDistributorNow,
  pushAllMasters,
  retryFailedEvents,
  syncLog,
} from '../../controllers/distribution/integrations.controller';
import {
  createPairingCode, getHealth, createMissingLedgers, requestMasterPull, requestVoucherPull, requestInvoicePull, listPulledInvoices, listMasters, actOnMasters,
  applyMasterBalances,
} from '../../controllers/distribution/tally-onboarding.controller';

const router = Router();

// Integration config + the Tally bridge-agent credentials are admin-only (same
// gate the other distribution admin routes use). The bridge agent itself does NOT
// come through here — it authenticates with its own agent key on the public
// /api/v1/integrations/tally/* routes (tally-agent-public.routes.ts).
router.use(requireAdminOrAbove);

router.get('/',                       listIntegrations);
router.post('/',                      createIntegration);
router.get('/:id',                    getIntegration);
router.patch('/:id',                  updateIntegration);
router.delete('/:id',                 deleteIntegration);
router.post('/:id/pairing-code',      createPairingCode);
router.get('/:id/health',             getHealth);
router.post('/:id/create-ledgers',    createMissingLedgers);
router.post('/:id/pull-masters',      requestMasterPull);
// Fetch-back half of two-way order sync: pull voucher/order status from Tally.
router.post('/:id/pull-vouchers',     requestVoucherPull);
// Invoices raised in TALLY itself, pulled through to the dealer's rep (item 8).
router.post('/:id/pull-invoices',     requestInvoicePull);
router.get('/:id/invoices',            listPulledInvoices);
router.get('/:id/masters',            listMasters);
router.post('/:id/masters/act',       actOnMasters);
// Carry Tally's ledger balances onto dealers that are already linked (opening balance).
router.post('/:id/apply-balances',    applyMasterBalances);
// On-demand push of a single dealer's ledger to Tally (Create or Alter).
router.post('/:id/push/distributor/:distributorId', pushDistributorNow);
router.get('/:id/events',             listIntegrationEvents);
// Send every dealer / product to Tally (masters backfill), retry failed pushes, and the sync log.
router.post('/:id/push-masters',      pushAllMasters);
router.post('/:id/retry-failed',      retryFailedEvents);
router.get('/:id/sync-log',           syncLog);
// Manual XML download (admin fallback when the bridge agent isn't running).
router.get('/events/:eventId/xml',    getEventXml);

export default router;
