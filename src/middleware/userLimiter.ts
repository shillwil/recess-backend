import rateLimit from 'express-rate-limit';
import { config } from '../config';
import { userOrIpKey } from './rateLimitKeys';

const isDevelopment = config.env === 'development';

/**
 * Per-account request budget. Mount it AFTER firebaseAuthMiddleware / optionalAuthMiddleware.
 *
 * Sizing: normal app use is a few dozen requests per 15 minutes; a starter-plan build is
 * ~25 requests after the iOS fix (3 template POSTs + program POST + activate + a handful of
 * exercise searches + refreshes). 300 per 15 minutes (~20 per minute) fits normal use plus
 * several plan builds, while one compromised or buggy account is still capped at a small
 * fraction of what the IP ceiling allows.
 *
 * Requests with no authenticated user (optional-auth public reads) are skipped here; they
 * are still covered by the per-IP generalLimiter.
 */
export const USER_LIMIT_WINDOW_MS = 15 * 60 * 1000;
export const USER_LIMIT_MAX = isDevelopment ? 3000 : 300;

export const userLimiter = rateLimit({
  windowMs: USER_LIMIT_WINDOW_MS,
  max: USER_LIMIT_MAX,
  keyGenerator: userOrIpKey,
  skip: (req) => !(req as { user?: { uid?: string } }).user?.uid,
  message: {
    success: false,
    message: 'Too many requests, please try again later',
    correlationId: 'rate-limit-user'
  },
  standardHeaders: true,
  legacyHeaders: false
});
