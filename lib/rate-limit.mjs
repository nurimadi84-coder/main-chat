/**
 * In-memory sliding-window rate limiter (per process).
 * With WORKERS>1 each worker has its own map — effective limit ≈ workers×limit
 * (acceptable for 100–300 users; sticky proxy optional).
 *
 * Buckets store { times: number[], head: number } so prune is O(expired)
 * without Array.shift() on every check.
 */

const buckets = new Map();

function prune(bucket, windowMs, now) {
  const { times } = bucket;
  while (bucket.head < times.length && now - times[bucket.head] >= windowMs) {
    bucket.head += 1;
  }
  // Compact occasionally to keep memory bounded
  if (bucket.head > 64 && bucket.head * 2 > times.length) {
    bucket.times = times.slice(bucket.head);
    bucket.head = 0;
  }
}

function liveCount(bucket) {
  return bucket.times.length - bucket.head;
}

/**
 * @param {string} key
 * @param {{ limit: number, windowMs: number }} opts
 * @returns {{ ok: boolean, remaining: number, retryAfterSec: number }}
 */
export function rateLimit(key, { limit, windowMs }) {
  const now = Date.now();
  let bucket = buckets.get(key);
  if (!bucket) {
    bucket = { times: [], head: 0 };
    buckets.set(key, bucket);
  }
  prune(bucket, windowMs, now);
  const count = liveCount(bucket);
  if (count >= limit) {
    const oldest = bucket.times[bucket.head] || now;
    const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000));
    return { ok: false, remaining: 0, retryAfterSec };
  }
  bucket.times.push(now);
  return {
    ok: true,
    remaining: Math.max(0, limit - (count + 1)),
    retryAfterSec: 0,
  };
}

/** Drop empty buckets occasionally so Map does not grow forever. */
export function sweepRateLimits(maxAgeMs = 60 * 60 * 1000) {
  const now = Date.now();
  for (const [key, bucket] of buckets) {
    prune(bucket, maxAgeMs, now);
    if (liveCount(bucket) === 0) buckets.delete(key);
  }
}

export function clientIp(req, { trustProxy = false } = {}) {
  if (trustProxy) {
    const xff = String(req.headers?.["x-forwarded-for"] || "")
      .split(",")[0]
      .trim();
    if (xff) return xff;
    const real = String(req.headers?.["x-real-ip"] || "").trim();
    if (real) return real;
  }
  return (
    req.socket?.remoteAddress ||
    req.connection?.remoteAddress ||
    "unknown"
  );
}
