import type { NextFunction, Request, Response } from 'express';

export interface RateLimitOptions {
  /** Prefix so different routes keep independent counters for the same client. */
  name: string;
  windowMs: number;
  max: number;
  message?: string;
  /** Override the client key (defaults to the request IP). */
  key?: (req: Request) => string;
}

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();

export function clientRateKey(req: Request): string {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

/**
 * Fixed-window in-memory limiter. This app runs as a single personal server, so
 * process-local counters are enough to stop one client from burning AI quota or
 * filling the recordings directory. Login lockouts stay in SQLite because they
 * must survive restarts; these short-lived counters do not.
 */
export function createRateLimiter(options: RateLimitOptions) {
  const { name, windowMs, max, message } = options;
  const keyOf = options.key ?? clientRateKey;

  return function rateLimiter(req: Request, res: Response, next: NextFunction) {
    const now = Date.now();
    const key = `${name}:${keyOf(req)}`;
    let bucket = buckets.get(key);

    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }

    const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    res.setHeader('RateLimit-Limit', String(max));
    res.setHeader('RateLimit-Reset', String(retryAfter));

    if (bucket.count >= max) {
      res.setHeader('RateLimit-Remaining', '0');
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({
        error: message || 'Too many requests. Please wait a moment and try again.'
      });
      return;
    }

    bucket.count += 1;
    res.setHeader('RateLimit-Remaining', String(max - bucket.count));
    next();
  };
}

/** Test helper; clears every counter without resetting the clock. */
export function resetRateLimits() {
  buckets.clear();
}

// Drop expired buckets so long-running servers do not retain one entry per IP.
const cleanup = setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
}, 60_000);
cleanup.unref?.();
