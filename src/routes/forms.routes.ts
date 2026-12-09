import { Router } from 'express';
import * as ctrl from '../controllers/forms.controller';
import { requireAuth, requireAdminOrAbove, requireSupervisorOrAbove } from '../middleware/auth';

const router = Router();

router.use(requireAuth);

// Templates
router.get('/templates',                     ctrl.getTemplates);
router.get('/templates/:id',                 ctrl.getTemplate);
router.post('/templates',                    requireAdminOrAbove, ctrl.createTemplate);
router.post('/templates/:id/fields',         requireAdminOrAbove, ctrl.addField);

// Visiting-card OCR for the `card_scan` field type — auth-only so any
// form-filling rep can use it (no CRM module required).
router.post('/scan-card',                    ctrl.scanBusinessCard);

// Submissions
router.post('/submit',                       ctrl.submitForm);
router.get('/submissions',                   ctrl.getMySubmissions);
// The rep's own submissions folded by form — the apps' "My Reports" categories.
// MUST stay above '/submissions/:id' or the literal path is swallowed by the param.
router.get('/submissions/groups',            ctrl.getMySubmissionGroups);
router.get('/submissions/:id',               ctrl.getSubmission);
// Self-contained, downloadable export of one submission (owner or tenant admin).
router.get('/submissions/:id/export',        ctrl.exportSubmission);
// Edit a submitted report — a tenant admin (any rep's) or the submitter (own);
// the gate lives in the controller so the submitter keeps edit of their own.
router.patch('/submissions/:id',             ctrl.updateSubmission);
router.get('/submissions/:id/history',       ctrl.getSubmissionHistory);
router.get('/admin/submissions',             requireSupervisorOrAbove, ctrl.getAllSubmissions);

export default router;
