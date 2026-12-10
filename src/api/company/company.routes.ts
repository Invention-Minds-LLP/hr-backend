import { Router } from 'express';
import { authenticateToken, requirePermission } from '../../middleware/authMiddleware';
import {
  listCompanies,
  getCompany,
  createCompany,
  updateCompany,
  setDefaultCompany,
  assignEmployees,
  runCompanyBackfill,
  getDefault,
  listStatutoryConfigs,
  upsertStatutoryConfig,
  deleteStatutoryConfig,
} from './company.controller';

const router = Router();

// Company list/default are read by the payroll and tax screens; changing a
// company or its PF/ESI statutory setup is the Companies & Statutory screen's.
const canManageCompanies = requirePermission('admin.companies.view');

// Companies (legal entities)
router.get('/',            authenticateToken, listCompanies);
router.get('/default',     authenticateToken, getDefault);
router.post('/backfill', authenticateToken, canManageCompanies, runCompanyBackfill);
router.post('/', authenticateToken, canManageCompanies, createCompany);
router.get('/:id',         authenticateToken, getCompany);
router.patch('/:id', authenticateToken, canManageCompanies, updateCompany);
router.patch('/:id/default', authenticateToken, canManageCompanies, setDefaultCompany);
router.post('/:id/employees', authenticateToken, canManageCompanies, assignEmployees);

// Statutory configuration, versioned per company
router.get('/:id/statutory', authenticateToken, canManageCompanies, listStatutoryConfigs);
router.post('/:id/statutory', authenticateToken, canManageCompanies, upsertStatutoryConfig);
router.delete('/:id/statutory/:configId', authenticateToken, canManageCompanies, deleteStatutoryConfig);

export default router;
