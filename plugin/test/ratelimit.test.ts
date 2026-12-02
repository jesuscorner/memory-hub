import { describe, expect, test } from "bun:test";
import { BoundedBuckets, TokenBucket, createRateLimiter } from "../src/ratelimit.ts";

describe("rate limiter", () => {
  test("token bucket refills over time", () => {
    let t = 0;
    const b = new TokenBucket(2, 60, () => t);
    expect(b.consume()).toBe(true);
    expect(b.consume()).toBe(true);
    expect(b.consume()).toBe(false);
    t += 1000; // 60/min -> one token per second
    expect(b.consume()).toBe(true);
  });

  test("state stays bounded no matter how many random keys arrive", () => {
    const buckets = new BoundedBuckets(100, () => new TokenBucket(1, 1));
    for (let i = 0; i < 10_000; i++) buckets.get(`random-${i}`);
    expect(buckets.size).toBe(100);
  });

  test("failed authentication blocks the client after the budget", () => {
    let t = 0;
    const rl = createRateLimiter({ readPerMin: 10, writePerMin: 5, adminPerMin: 100, authFailuresPerMin: 3 }, () => t);
    for (let i = 0; i < 3; i++) {
      expect(rl.authBlocked("1.2.3.4")).toBe(false);
      rl.recordAuthFailure("1.2.3.4");
    }
    expect(rl.authBlocked("1.2.3.4")).toBe(true);
    expect(rl.authBlocked("5.6.7.8")).toBe(false);
    t += 60_000;
    expect(rl.authBlocked("1.2.3.4")).toBe(false);
  });

  test("per-token write limit", () => {
    const rl = createRateLimiter({ readPerMin: 10, writePerMin: 2, adminPerMin: 100, authFailuresPerMin: 3 }, () => 0);
    expect(rl.checkToken("tok", false, "POST").allowed).toBe(true);
    expect(rl.checkToken("tok", false, "POST").allowed).toBe(true);
    const d = rl.checkToken("tok", false, "POST");
    expect(d.allowed).toBe(false);
    expect(d.retryAfter).toBeGreaterThan(0);
    expect(rl.checkToken("tok", false, "GET").allowed).toBe(true);
  });
});

describe("TokenBucket and a clock that steps backwards (CodeRabbit r2)", () => {
  test("a backwards step does not drain the bucket", async () => {
    const { TokenBucket } = await import("../src/ratelimit.ts");
    let now = 10_000_000;
    const b = new TokenBucket(10, 60, () => now);
    expect(b.consume()).toBe(true);
    now -= 3_600_000; // one hour back
    expect(b.remaining()).toBe(9);
    expect(b.consume()).toBe(true);
    now += 30_000; // time moves forward again from the new reading: +30 tokens, capped
    expect(b.remaining()).toBe(10);
  });
});
