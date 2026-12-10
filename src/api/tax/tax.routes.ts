import { Router } from 'express';
import { authenticateToken, requirePermission, requireSelfOrPermission } from '../../middleware/authMiddleware';
import { requireDownloadGrant } from '../../middleware/requireDownloadGrant';
import {
  getTaxProfile,
  updateTaxProfile,
  getDeclaration,
  saveDeclaration,
  submitDeclaration,
  reviewDeclaration,
  listDeclarations,
  getRegimeComparison,
  getTaxProjection,
  getDeclarationSections,
} from './tax.controller';
import { downloadForm16, emailForm16Batch, listForm16 } from './form16';

const router = Router();

// Self-service routes act on the caller, but the handlers also honour an
// explicit ?employeeId= / :employeeId — which let any employee read or change
// anyone's tax profile and download their Form 16. Another employee's record
// now needs the tax/payroll keys; reviewing and bulk Form 16 are HR's alone.
const TAX_KEYS = ['admin.taxDeclarations.view', 'admin.payroll.view'];
const selfOrTax = requireSelfOrPermission('employeeId', ...TAX_KEYS);
const taxAdmin = requirePermission(...TAX_KEYS);

// Reference data for the declaration form
router.get('/sections', authenticateToken, getDeclarationSections);

// ── Employee self-service ─────────────────────────────────────────────────────
// No :employeeId → acts on the caller (req.user.employeeId).
router.get('/profile',        authenticateToken, selfOrTax, getTaxProfile);
router.patch('/profile',      authenticateToken, selfOrTax, updateTaxProfile);
router.get('/declaration',    authenticateToken, selfOrTax, getDeclaration);
router.post('/declaration',   authenticateToken, selfOrTax, saveDeclaration);
router.post('/declaration/submit', authenticateToken, selfOrTax, submitDeclaration);
router.get('/projection',     authenticateToken, selfOrTax, getTaxProjection);
router.get('/comparison',     authenticateToken, selfOrTax, getRegimeComparison);

// ── HR ────────────────────────────────────────────────────────────────────────
router.get('/declarations',   authenticateToken, taxAdmin, listDeclarations);
router.patch('/declarations/:id/review', authenticateToken, taxAdmin, reviewDeclaration);

// Per-employee views for HR. Declared after the self-service routes so the
// literal paths above are matched first.
router.get('/profile/:employeeId',    authenticateToken, selfOrTax, getTaxProfile);
router.patch('/profile/:employeeId',  authenticateToken, selfOrTax, updateTaxProfile);
router.get('/projection/:employeeId', authenticateToken, selfOrTax, getTaxProjection);
router.get('/comparison/:employeeId', authenticateToken, selfOrTax, getRegimeComparison);

// ── Form 16 ───────────────────────────────────────────────────────────────────
router.get('/form16',            authenticateToken, taxAdmin, listForm16);
router.post('/form16/email',     authenticateToken, taxAdmin, emailForm16Batch);
router.get('/form16/download',   authenticateToken, selfOrTax, requireDownloadGrant, downloadForm16);
router.get('/form16/download/:employeeId', authenticateToken, selfOrTax, requireDownloadGrant, downloadForm16);

export default router;
