import type { Request, RequestHandler } from "express";
import { ApiError } from "../utils/api-error.js";

/**
 * Technical rate limiter for auth flows, AI chat, and payment initiation
 * (docs/07 §8.3). Exact production limits remain PENDING; the defaults here
 * are conservative safeguards and are communicated via RateLimit-* headers.
 *
 * In-memory state is per process; a shared store is required for multi-instance
 * production deployments.
 */
export interface RateLimitOptions {
  readonly windowMs: number;
  readonly maxRequests: number;
  readonly keyPrefix: string;
}

interface Bucket {
  readonly count: number;
  readonly resetAt: number;
}

const buckets = new Map<string, Bucket>();

function clientKey(req: Request, prefix: string): string {
  const forwarded = req.get("x-forwarded-for");
  const forwardedIp = forwarded?.split(",")[0]?.trim();
  const address = forwardedIp || req.socket.remoteAddress || "unknown";
  return `${prefix}:${address}`;
}

function evictExpired(now: number): void {
  if (buckets.size < 10_000) return;

  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) {
      buckets.delete(key);
    }
  }
}

export function rateLimit(options: RateLimitOptions): RequestHandler {
  return (req, res, next) => {
    const now = Date.now();
    const key = clientKey(req, options.keyPrefix);
    const existing = buckets.get(key);
    const resetAt = existing && existing.resetAt > now ? existing.resetAt : now + options.windowMs;
    const count = existing && existing.resetAt > now ? existing.count + 1 : 1;

    evictExpired(now);
    buckets.set(key, { count, resetAt });

    const remaining = Math.max(0, options.maxRequests - count);
    res.setHeader("RateLimit-Limit", String(options.maxRequests));
    res.setHeader("RateLimit-Remaining", String(remaining));
    res.setHeader("RateLimit-Reset", String(Math.ceil(resetAt / 1000)));

    if (count > options.maxRequests) {
      res.setHeader("Retry-After", String(Math.ceil((resetAt - now) / 1000)));
      next(
        new ApiError(
          429,
          "RATE_LIMITED",
          "Too many requests. Please try again later.",
        ),
      );
      return;
    }

    next();
  };
}

export const authRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  maxRequests: 60,
  keyPrefix: "auth",
});

export const aiRateLimit = rateLimit({
  windowMs: 60 * 1000,
  maxRequests: 20,
  keyPrefix: "ai",
});

export const paymentRateLimit = rateLimit({
  windowMs: 5 * 60 * 1000,
  maxRequests: 20,
  keyPrefix: "payment",
});

export const webhookRateLimit = rateLimit({
  windowMs: 60 * 1000,
  maxRequests: 120,
  keyPrefix: "webhook",
});

export const contactRateLimit = rateLimit({
  windowMs: 10 * 60 * 1000,
  maxRequests: 8,
  keyPrefix: "contact",
});
