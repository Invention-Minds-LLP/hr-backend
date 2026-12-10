import { Router } from 'express';
import { sendOtpSmsController } from './sms.controller';
import { authenticateToken, requirePermission } from '../../middleware/authMiddleware';

const router = Router();

/**
 * POST /api/sms/send-otp
 * This hits a paid SMS gateway with a caller-supplied phone number, name and
 * OTP under the hospital's DLT sender ID. No web/mobile client calls it, so it
 * is limited to administrators; otherwise any employee could send arbitrary
 * "OTP" texts to any number in the hospital's name.
 */
router.post('/send-otp', authenticateToken, requirePermission('masters.permissions.manage'), sendOtpSmsController);

export default router;
