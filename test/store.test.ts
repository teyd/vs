import { assert, describe, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { MAX_BODY_CHARS, Store } from "../src/server/store.ts";
import { sqlite } from "./sqlite.ts";

const entry = (body: string | null, fetchedAt: number) => ({
  body,
  fetchedAt,
  freshUntil: fetchedAt + 1,
  staleUntil: 1_000_000,
});

describe("store", () => {
  layer(Store.layerSql({ maxEntries: 5, pruneEvery: 2 }).pipe(Layer.provide(sqlite)))((it) => {
    it.effect("reads chunk boundaries and removes every chunk with its parent", () =>
      Effect.gen(function* () {
        const store = yield* Store;
        const rows = Array.from({ length: 15000 }, (_, i) => ({
          rank: i + 1,
          player: null,
          rr: 0,
          wins: 0,
          tierId: 27,
          banned: false,
        }));
        const key = "live:board/eu/pc/current";
        yield* store.put(key, entry("{}", 1), 1, rows);
        assert.strictEqual((yield* store.boardPage(key, 16))[0]?.rank, 1501);
        assert.strictEqual((yield* store.boardPage(key, 150))[99]?.rank, 15000);
        yield* store.put(key, entry("{}", 2), 2, rows.slice(0, 100));
        assert.deepEqual(yield* store.boardPage(key, 16), []);
        for (let i = 3; i < 12; i++) yield* store.put(String(i), entry("{}", i), i);
        assert.isUndefined(yield* store.get(key));
        assert.deepEqual(yield* store.boardPage(key, 1), []);
      }),
    );
    it.effect("round-trips, stays bounded and keeps the newest", () =>
      Effect.gen(function* () {
        const store = yield* Store;
        yield* store.put("none", entry(null, 1), 1);
        assert.strictEqual((yield* store.get("none"))?.body, null);
        for (let i = 2; i < 30; i++) yield* store.put(`k${i}`, entry("{}", i), i);
        let kept = 0;
        for (let i = 2; i < 30; i++) kept += (yield* store.get(`k${i}`)) === undefined ? 0 : 1;
        assert.isAtMost(kept, 5);
        assert.isDefined(yield* store.get("k29"));
        yield* store.put("huge", entry("x".repeat(MAX_BODY_CHARS + 1), 30), 30);
        assert.isUndefined(yield* store.get("huge"));
        yield* store.setBlockedUntil(42);
        assert.strictEqual(yield* store.blockedUntil, 42);
      }),
    );
  });
});
