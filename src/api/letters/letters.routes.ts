import { Router } from 'express';
import { authenticateToken, requirePermission } from '../../middleware/authMiddleware';
import { requireDownloadGrant } from '../../middleware/requireDownloadGrant';
import {
  listTemplates, getTemplate, upsertTemplate, deleteTemplate, getTokens,
  previewLetter, issueLetter, downloadIssuedLetter, listIssued, listMyLetters,
  revokeIssued,
} from './letters.controller';

const router = Router();

// Issuing, revoking and templating letters is the Letters screen's. Employees
// keep /my and their own PDFs (ownership checked in downloadIssuedLetter).
const canManageLetters = requirePermission('admin.letters.view');

// Reference data for the template editor
router.get('/tokens', authenticateToken, canManageLetters, getTokens);

// Employee self-service — declared before the :id routes below.
router.get('/my', authenticateToken, listMyLetters);

// Issued-letter history
router.get('/issued', authenticateToken, canManageLetters, listIssued);
router.get('/issued/:id/pdf',        authenticateToken, requireDownloadGrant, downloadIssuedLetter);
router.patch('/issued/:id/revoke', authenticateToken, canManageLetters, revokeIssued);

// Render + issue
router.post('/preview', authenticateToken, canManageLetters, previewLetter);
router.post('/issue', authenticateToken, canManageLetters, issueLetter);

// Templates
router.get('/templates', authenticateToken, canManageLetters, listTemplates);
router.post('/templates', authenticateToken, canManageLetters, upsertTemplate);
router.get('/templates/:id', authenticateToken, canManageLetters, getTemplate);
router.patch('/templates/:id', authenticateToken, canManageLetters, upsertTemplate);
router.delete('/templates/:id', authenticateToken, canManageLetters, deleteTemplate);

export default router;
