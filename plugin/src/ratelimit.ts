// src/ratelimit.ts — in-memory rate limiting. Nothing here touches the database.
//
//   * Per authenticated token (after the token has been verified), separate
//     read and write buckets.
//   * Per client IP for FAILED authentication: once the budget is spent, bad
//     tokens get 429 instead of 401. Valid tokens are never blocked.
// All maps are bounded (oldest entries are evicted first), so random bearer
// tokens cannot grow state without bound.

export interface Limits {
  readPerMin: number;
  writePerMin: number;
  adminPerMin: number;
  authFailuresPerMin: number;
}

export const DEFAULT_LIMITS: Limits = {
  readPerMin: 1000,
  writePerMin: 300,
  adminPerMin: 10000,
  authFailuresPerMin: 30,
};

export class TokenBucket {
  private tokens: number;
  private last: number;
  constructor(private capacity: number, private perMinute: number, private now: () => number = Date.now) {
    this.tokens = capacity;
    this.last = now();
  }
  private refill() {
    const t = this.now();
    // A clock that steps backwards (NTP, manual change) must not drain the
    // bucket: negative elapsed time counts as zero.
    const elapsed = Math.max(0, t - this.last);
    this.tokens = Math.min(this.capacity, this.tokens + (elapsed / 60_000) * this.perMinute);
    this.last = t;
  }
  consume(n = 1): boolean {
    this.refill();
    if (this.tokens >= n) {
      this.tokens -= n;
      return true;
    }
    return false;
  }
  peek(n = 1): boolean {
    this.refill();
    return this.tokens >= n;
  }
  remaining(): number {
    this.refill();
    return Math.floor(this.tokens);
  }
}

export class BoundedBuckets {
  private map = new Map<string, TokenBucket>();
  constructor(private max: number, private make: () => TokenBucket) {}
  get(key: string): TokenBucket {
    let b = this.map.get(key);
    if (b) {
      this.map.delete(key); // refresh recency
    } else {
      b = this.make();
      if (this.map.size >= this.max) this.map.delete(this.map.keys().next().value as string);
    }
    this.map.set(key, b);
    return b;
  }
  get size(): number {
    return this.map.size;
  }
}

export interface RateDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfter?: number;
}

export function createRateLimiter(limits: Limits = DEFAULT_LIMITS, now: () => number = Date.now, maxKeys = 10_000) {
  const reads = new BoundedBuckets(maxKeys, () => new TokenBucket(limits.readPerMin, limits.readPerMin, now));
  const writes = new BoundedBuckets(maxKeys, () => new TokenBucket(limits.writePerMin, limits.writePerMin, now));
  const admins = new BoundedBuckets(maxKeys, () => new TokenBucket(limits.adminPerMin, limits.adminPerMin, now));
  const failures = new BoundedBuckets(maxKeys, () => new TokenBucket(limits.authFailuresPerMin, limits.authFailuresPerMin, now));
  const writeMethods = new Set(["POST", "PUT", "PATCH", "DELETE"]);

  return {
    /** Call after the token is verified; key = token id. */
    checkToken(tokenKey: string, isAdmin: boolean, method: string): RateDecision {
      const isWrite = writeMethods.has(method.toUpperCase());
      const limit = isAdmin ? limits.adminPerMin : isWrite ? limits.writePerMin : limits.readPerMin;
      const bucket = (isAdmin ? admins : isWrite ? writes : reads).get(tokenKey);
      const allowed = bucket.consume();
      return { allowed, limit, remaining: bucket.remaining(), retryAfter: allowed ? undefined : Math.ceil(60 / limit) || 1 };
    },
    /** True once this client has exhausted its failed-auth budget. */
    authBlocked(ip: string): boolean {
      return !failures.get(ip).peek();
    },
    recordAuthFailure(ip: string): void {
      failures.get(ip).consume();
    },
    get trackedKeys(): number {
      return reads.size + writes.size + admins.size + failures.size;
    },
  };
}

export const rateLimiter = createRateLimiter();
