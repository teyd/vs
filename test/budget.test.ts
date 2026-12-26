import { describe, expect, it } from "vitest";
import { initial, observe, readHeaders, take } from "../src/server/budget.ts";
import { makeVisitorLimiter } from "../src/server/limiter.ts";

const drain = (perMinute: number) => {
  let budget = initial(perMinute, 0);
  for (let i = 0; i < perMinute; i++) budget = take(budget, 0).budget;
  return budget;
};

describe("budget", () => {
  it("grants up to capacity, then refills over time", () => {
    const empty = drain(30);
    expect(take(empty, 0)).toMatchObject({ granted: false, retryAfterMs: 2000 });
    expect(take(empty, 2000).granted).toBe(true);
  });

  it("trusts a lower remaining and limit, never raising above the configured budget", () => {
    const budget = observe(initial(30, 0), 0, { limit: 90, remaining: 1 }, false, 30);
    expect(budget.capacity).toBe(30);
    expect(take(take(budget, 0).budget, 0).granted).toBe(false);
  });

  it("waits for the reset when nothing remains", () => {
    const budget = observe(initial(30, 0), 0, { remaining: 0, resetMs: 40_000 }, false, 30);
    expect(take(budget, 39_000)).toMatchObject({ granted: false, retryAfterMs: 1000 });
    expect(take(budget, 40_000).granted).toBe(true);
  });

  it("honours Retry-After and backs off exponentially without it", () => {
    expect(observe(initial(30, 0), 0, { retryAfterMs: 7000 }, true, 30).blockedUntil).toBe(7000);
    const once = observe(initial(30, 0), 0, {}, true, 30);
    const twice = observe(once, 0, {}, true, 30);
    expect([once.blockedUntil, twice.blockedUntil]).toEqual([5000, 10_000]);
    expect(observe(twice, 0, {}, false, 30).strikes).toBe(0);
  });

  it("reads headers in seconds or epoch seconds", () => {
    expect(readHeaders({ "x-ratelimit-reset": "30", "retry-after": "2" }, 0)).toEqual({
      resetMs: 30_000,
      retryAfterMs: 2000,
    });
    expect(readHeaders({ "x-ratelimit-reset": "2000000000" }, 1_999_999_990_000)).toEqual({ resetMs: 10_000 });
    expect(readHeaders({ "x-ratelimit-remaining": "nope" }, 0)).toEqual({});
  });
});

describe("visitor limiter", () => {
  it("limits per visitor per window", () => {
    const limiter = makeVisitorLimiter(2, 1000);
    expect([limiter.hit("a", 0), limiter.hit("a", 0), limiter.hit("a", 0), limiter.hit("b", 0)]).toEqual([0, 0, 1, 0]);
    expect(limiter.hit("a", 1000)).toBe(0);
  });
});

it("ignores replayed quota headers and charges multi-unit calls locally", () => {
  const foreign = { "x-ratelimit-limit": "1", "x-ratelimit-remaining": "0", "x-ratelimit-reset": "600" };
  for (const cache of [{ "x-cache-status": "HIT" }, { "cf-cache-status": "hit" }, { age: "20" }]) {
    const headers = readHeaders({ ...foreign, ...cache }, 0);
    expect(headers).toEqual({});
    expect(observe(take(initial(30, 0), 0, 2).budget, 0, headers, false, 30)).toMatchObject({
      capacity: 30,
      tokens: 28,
      blockedUntil: 0,
    });
  }
  expect(take(take(initial(3, 0), 0, 2).budget, 0, 2)).toMatchObject({ granted: false, retryAfterMs: 20000 });
});
