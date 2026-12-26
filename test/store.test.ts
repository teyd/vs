import { describe, expect, it } from "vitest";
import { createStore, MAX_BODY_CHARS } from "../src/server/store.ts";
import { createSqlite } from "./sqlite.ts";

const entry = (body: string | null, fetchedAt: number) => ({
  body,
  fetchedAt,
  freshUntil: fetchedAt + 1,
  staleUntil: 1_000_000,
});

describe("store", () => {
  it("round-trips, stays bounded, indexes prune queries and keeps the newest", () => {
    const sql = createSqlite();
    const store = createStore(sql, { maxEntries: 5, pruneEvery: 2 });
    store.put("none", entry(null, 1), 1);
    expect(store.get("none")?.body).toBeNull();
    for (let i = 2; i < 30; i++) store.put(`k${i}`, entry("{}", i), i);
    let kept = 0;
    for (let i = 2; i < 30; i++) kept += store.get(`k${i}`) === undefined ? 0 : 1;
    expect(kept).toBeLessThanOrEqual(5);
    expect(store.get("k29")).toBeDefined();
    expect(store.put("huge", entry("x".repeat(MAX_BODY_CHARS + 1), 30), 30)).toBe(false);
    expect(store.get("huge")).toBeUndefined();
    store.setBlockedUntil(42);
    expect(store.blockedUntil()).toBe(42);
    const plan = sql.run("EXPLAIN QUERY PLAN DELETE FROM cache WHERE stale_until < ?", [500]);
    expect(JSON.stringify(plan)).toContain("cache_stale");
  });
});
