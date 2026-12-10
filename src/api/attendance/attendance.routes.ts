import { Router } from 'express';
import { approveAttendance, getAttendanceCalendar, getAttendanceHistory, getMonthlyAttendanceRegister, getTodayAttendanceList, getWeeklyAttendance } from './attendance.controller';
import { authenticateToken, requirePermission, requireSelfOrPermission } from '../../middleware/authMiddleware';

const router = Router();

//  GET /api/attendance-calendar/:employeeId?month=YYYY-MM
router.get('/today', authenticateToken, getTodayAttendanceList);
router.get('/history', authenticateToken, getAttendanceHistory);
router.get('/register', authenticateToken, getMonthlyAttendanceRegister);

// Own calendar, or attendance staff / managers.
router.get('/:employeeId', authenticateToken, requireSelfOrPermission('employeeId', 'admin.attendance.view', 'dashboard.manager.view'), getAttendanceCalendar);

router.get("/", authenticateToken, getWeeklyAttendance);
// Approving attendance marks someone present (→ payroll). Any employee could
// do it for anyone, themselves included.
router.post("/approve", authenticateToken, requirePermission("admin.attendance.view"), approveAttendance);



export default router;
