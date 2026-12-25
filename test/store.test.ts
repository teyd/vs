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
