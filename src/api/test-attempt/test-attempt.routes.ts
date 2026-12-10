import { Router, Request, Response, NextFunction } from 'express';
import { evaluateAttempt, getAllAttempts, getAssignedTest, getAssignedTestsForEmployee, startAssignedTestAttempt, submitAttempt, submitAttemptDescriptive } from './test-attempt.controller';
import { authenticateToken, requirePermission, requireSelfOrPermission, hasPermission } from '../../middleware/authMiddleware';
import { prisma } from '../../lib/prisma';

const router = Router();

// Evaluators work from the Training / Evaluation screen.
const EVALUATOR_KEY = 'admin.training.view';
const evaluator = requirePermission(EVALUATOR_KEY);

// The assigned test in :id must be the caller's own unless they evaluate.
// res.locals.evaluator tells the handler whether to include answer keys.
const ownAssignedTest = async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (await hasPermission(req, EVALUATOR_KEY)) {
      res.locals.evaluator = true;
      return next();
    }
    const me = Number((req as any).user?.empId ?? 0);
    const a = await prisma.assignedTest.findUnique({ where: { id: Number(req.params.id) }, select: { employeeId: true } });
    if (!a) return res.status(404).json({ error: 'Assigned test not found' });
    if (!me || a.employeeId !== me) return res.status(403).json({ error: 'Forbidden' });
    res.locals.evaluator = false;
    return next();
  } catch {
    return res.status(500).json({ error: 'Permission check failed' });
  }
};

router.get('/:id', authenticateToken, ownAssignedTest, getAssignedTest);
router.post('/submit', authenticateToken, submitAttempt);
router.post('/submit-files', authenticateToken, submitAttemptDescriptive);
router.post('/evaluate', authenticateToken, evaluator, evaluateAttempt);
router.get('/employee/:employeeId', authenticateToken, requireSelfOrPermission('employeeId', EVALUATOR_KEY), getAssignedTestsForEmployee);
router.get('/', authenticateToken, evaluator, getAllAttempts); // /api/evaluation-attempts
router.post('/:id/start', authenticateToken, ownAssignedTest, startAssignedTestAttempt);


export default router;
