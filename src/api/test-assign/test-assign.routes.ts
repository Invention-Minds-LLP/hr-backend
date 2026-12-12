import { Router } from 'express';
import { assignTestToEmployees, getAssignedTestOverview, getAssignedTests } from './test-assign.controller';
import { authenticateToken, requirePermission } from '../../middleware/authMiddleware';

const router = Router();

router.post('/',authenticateToken, assignTestToEmployees);
router.get('/',authenticateToken, requirePermission('admin.training.view'), getAssignedTests);
// Evaluator-only: returns the answers AND the answer key. Scope (whose test)
// is checked in the handler.
router.get('/:id/overview',authenticateToken, requirePermission('admin.training.view'), getAssignedTestOverview);


export default router;
