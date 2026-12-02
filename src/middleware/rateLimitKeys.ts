import { Request } from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import { AuthenticatedRequest } from './auth';

/**
 * Number of reverse-proxy hops in front of the app.
 *
 * Railway terminates TLS at its edge proxy and forwards to the container, so there is
 * exactly one hop. Express then reads the client address from the right-most
 * X-Forwarded-For entry added by that proxy. We deliberately never use `true`
 * (trust every hop), because that lets a client spoof any IP by sending its own
 * X-Forwarded-For header and sidestep IP rate limits.
 *
 * Override with TRUST_PROXY_HOPS (0 disables, e.g. when running without a proxy).
 */
export function getTrustProxyHops(raw: string | undefined = process.env.TRUST_PROXY_HOPS): number {
  if (raw === undefined || raw.trim() === '') return 1;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 5) return 1;
  return parsed;
}

/**
 * Client IP bucket key. ipKeyGenerator collapses IPv6 addresses to their /56 subnet so a
 * client cannot dodge limits by rotating addresses inside its own prefix.
 */
export function ipKey(req: Request): string {
  return `ip:${ipKeyGenerator(req.ip ?? 'unknown')}`;
}

/**
 * Bucket by authenticated Firebase uid when the auth middleware has already run,
 * otherwise fall back to the client IP. Only place limiters keyed with this AFTER
 * firebaseAuthMiddleware / optionalAuthMiddleware, or every request falls back to IP.
 */
export function userOrIpKey(req: Request): string {
  const uid = (req as AuthenticatedRequest).user?.uid;
  if (uid) return `uid:${uid}`;
  return ipKey(req);
}
