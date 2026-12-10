import { Router } from 'express';
import { authenticateToken, requirePermission, requireSelfOrPermission } from '../../middleware/authMiddleware';
import {
  listAssets, getAsset, upsertAsset, deleteAsset, getMeta,
  allocateAsset, returnAsset, acknowledgeAllocation,
  listMyAssets, listEmployeeAssets, getPendingForExit, getAssetSummary,
} from './assets.controller';

const router = Router();

// The register (create, allocate, return, delete) is the Asset Register
// screen's. Employees keep /my and acknowledging their own allocations.
const canManageAssets = requirePermission('admin.assets.view');

// Literal paths first so they are not swallowed by /:id.
router.get('/meta',    authenticateToken, getMeta);
router.get('/summary', authenticateToken, canManageAssets, getAssetSummary);
router.get('/my',      authenticateToken, listMyAssets);

router.get('/employee/:employeeId', authenticateToken, requireSelfOrPermission('employeeId', 'admin.assets.view', 'admin.resignation.view'), listEmployeeAssets);
router.get('/exit/:employeeId', authenticateToken, requireSelfOrPermission('employeeId', 'admin.assets.view', 'admin.resignation.view'), getPendingForExit);

// Allocation lifecycle
router.post('/allocations/:id/return', authenticateToken, canManageAssets, returnAsset);
router.patch('/allocations/:id/acknowledge', authenticateToken, acknowledgeAllocation);

// Register
router.get('/', authenticateToken, canManageAssets, listAssets);
router.post('/', authenticateToken, canManageAssets, upsertAsset);
router.get('/:id', authenticateToken, canManageAssets, getAsset);
router.patch('/:id', authenticateToken, canManageAssets, upsertAsset);
router.delete('/:id', authenticateToken, canManageAssets, deleteAsset);
router.post('/:id/allocate', authenticateToken, canManageAssets, allocateAsset);

export default router;
