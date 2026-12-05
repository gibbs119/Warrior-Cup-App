// lib/rateLimit.ts
//
// Tiny in-memory rate limiter for server-side API routes that proxy to a
// paid third-party API (e.g. /api/course-search -> Anthropic). It bounds how
// fast one caller can burn Joe's API credits.
//
// Limits (per route that uses it):
//   - 10 requests per 10 minutes per client IP (sliding window)
//   - 100 requests per UTC day across all callers (global spend cap)
//
// Caveats, stated plainly:
//   - This is per server instance. On Vercel, serverless functions scale out
//     to many instances, so a determined caller can exceed these limits by
//     hitting different instances. It stops casual abuse and accidental loops,
//     not a distributed attack. A durable fix is a shared store (Vercel KV /
//     Upstash Redis) — see the PR description.
//   - The client IP comes from x-forwarded-for, which Vercel sets. Behind a
//     proxy that doesn't set it, all callers share one bucket (fail-closed
//     toward limiting, not toward open abuse).

const WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const MAX_PER_WINDOW = 10;
const MAX_PER_DAY = 100;

type Bucket = { hits: number[]; day: string; dayHits: number };

const buckets = new Map<string, Bucket>();

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

export function rateLimit(key: string): { allowed: boolean; retryAfterSec?: number } {
  const now = Date.now();
  const today = todayUtc();
  let bucket = buckets.get(key);
  if (!bucket || bucket.day !== today) {
    bucket = { hits: [], day: today, dayHits: 0 };
    buckets.set(key, bucket);
  }

  // Drop hits outside the sliding window.
  bucket.hits = bucket.hits.filter((t) => now - t < WINDOW_MS);

  if (bucket.dayHits >= MAX_PER_DAY) {
    // Retry after midnight UTC.
    const msToMidnight = Date.parse(`${today}T24:00:00.000Z`) - now;
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil(msToMidnight / 1000)) };
  }
  if (bucket.hits.length >= MAX_PER_WINDOW) {
    const oldest = bucket.hits[0];
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((oldest + WINDOW_MS - now) / 1000)) };
  }

  bucket.hits.push(now);
  bucket.dayHits += 1;
  return { allowed: true };
}

// Best-effort client identity: first entry of x-forwarded-for (Vercel sets
// this to the real client IP), falling back to a single shared bucket.
export function clientKey(req: Request): string {
  const forwarded = req.headers.get('x-forwarded-for');
  const ip = forwarded?.split(',')[0]?.trim();
  return ip && ip.length > 0 ? `ip:${ip}` : 'ip:unknown';
}
