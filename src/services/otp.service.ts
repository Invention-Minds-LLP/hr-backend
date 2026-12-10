import bcrypt from 'bcryptjs';

interface OtpData {
  hash: string;
  expiresAt: number;
  attempts: number;
}

// At most this many wrong guesses per code; then the code is discarded and a
// new one must be requested. Without it a 6-digit code could be brute-forced
// inside its 2-minute life.
const MAX_ATTEMPTS = 5;

const otpStore = new Map<string, OtpData>();

export class OtpService {

  async generate(key: string, otp: string) {
    const hash = await bcrypt.hash(otp, 10);

    otpStore.set(key, {
      hash,
      expiresAt: Date.now() + 2 * 60 * 1000, // 2 minutes
      attempts: 0,
    });
  }

  async verify(key: string, otp: string): Promise<boolean> {
    const record = otpStore.get(key);
    if (!record) return false;

    if (Date.now() > record.expiresAt || record.attempts >= MAX_ATTEMPTS) {
      otpStore.delete(key);
      return false;
    }

    // Count the attempt before the (slow) compare, so parallel guesses can't
    // all slip in under the limit.
    record.attempts += 1;
    const isValid = typeof otp === 'string' && await bcrypt.compare(otp, record.hash);
    if (!isValid) {
      if (record.attempts >= MAX_ATTEMPTS) otpStore.delete(key);
      return false;
    }

    otpStore.delete(key); // one-time OTP
    return true;
  }
}

export const otpService = new OtpService();
