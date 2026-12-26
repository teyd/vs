import type { LeaderboardPage } from "../src/shared/api.ts";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Redacted } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { TestClock } from "effect/testing";
import { makeBackend } from "../src/server/backend.ts";
import { samplePuuid, sampleBody } from "../src/server/fixtures.ts";
import { Gateway } from "../src/server/gateway.ts";
import type { Resource } from "../src/server/resource.ts";
import { type Answer, DataSource, liveSource, sampleSource, Unreachable } from "../src/server/source.ts";
import { Store } from "../src/server/store.ts";
import { StatsApi } from "../src/server/stats-api.ts";
import { sqlite } from "./sqlite.ts";

const resource = (name: string): Resource => ({ kind: "account", name, tag: "DEMO" });
const ok: Answer = { status: 200, headers: {}, body: sampleBody(resource("SampleFox")) };

const env = (perMinute = 30) => {
  const state = { calls: 0, next: ok as Answer | "down" };
  const source = Layer.succeed(
    DataSource,
    DataSource.of({
      kind: "live",
      get: () =>
        Effect.sleep("1 second").pipe(
          Effect.andThen(
            Effect.suspend(() => {
              state.calls += 1;
              return state.next === "down" ? Effect.fail(new Unreachable()) : Effect.succeed(state.next);
            }),
          ),
        ),
    }),
  );
  const layer = Gateway.layer(perMinute).pipe(Layer.provide([source, Store.layer.pipe(Layer.provide(sqlite))]));
  return { state, layer };
};

/** Runs a read while moving the test clock past the fake upstream latency. */
const read = (name: string) =>
  Effect.gen(function* () {
    const gateway = yield* Gateway;
    const fiber = yield* Effect.forkChild(Effect.result(gateway.read(resource(name))));
    yield* TestClock.adjust("1 second");
    return yield* Fiber.join(fiber);
  });

const outcome = <A, E>(result: { _tag: string; success?: A; failure?: E }) => result.failure ?? result.success;

describe("gateway", () => {
  it.effect("merges different pages of an act and serves later pages from the same snapshot", () => {
    const { state, layer } = env();
    const board = {
      kind: "leaderboard",
      platform: "pc",
      region: "eu",
      page: 1,
      act: "97b6e739-44cc-ffa7-49ad-398ba502ceb0",
    } as const;
    state.next = { ...ok, body: sampleBody(board) };
    return Effect.gen(function* () {
      const gateway = yield* Gateway;
      const fiber = yield* Effect.forkChild(
        Effect.all([gateway.read(board), gateway.read({ ...board, page: 2 })], { concurrency: "unbounded" }),
      );
      yield* TestClock.adjust("1 second");
      const [first, second] = yield* Fiber.join(fiber);
      assert.strictEqual((first.data as LeaderboardPage).entries.length, 100);
      assert.strictEqual((second.data as LeaderboardPage).entries[0]?.rank, 101);
      yield* TestClock.adjust("7 days");
      assert.deepEqual(yield* gateway.read({ ...board, page: 2 }), second);
      assert.strictEqual(state.calls, 1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("invalidates hot leaderboard pages when a snapshot refreshes", () => {
    const { state, layer } = env();
    const board = { kind: "leaderboard", platform: "pc", region: "eu", page: 1 } as const;
    const firstBody = structuredClone(sampleBody(board)) as { data: { players: Array<{ rr: number }> } };
    const nextBody = structuredClone(firstBody);
    nextBody.data.players[0]!.rr = 9999;
    state.next = { ...ok, body: firstBody };
    return Effect.gen(function* () {
      const gateway = yield* Gateway;
      const f1 = yield* Effect.forkChild(gateway.read(board));
      yield* TestClock.adjust("1 second");
      const r1 = (yield* Fiber.join(f1)).data as LeaderboardPage;
      assert.strictEqual(r1.entries[0]?.rr, firstBody.data.players[0]!.rr);
      // Warm hit serves from hot page cache.
      assert.strictEqual(((yield* gateway.read(board)).data as LeaderboardPage).entries[0]?.rr, r1.entries[0]?.rr);
      // After TTL expiry, refresh replaces cached pages.
      state.next = { ...ok, body: nextBody };
      yield* TestClock.adjust("11 minutes");
      const f2 = yield* Effect.forkChild(gateway.read(board));
      yield* TestClock.adjust("1 second");
      const r2 = (yield* Fiber.join(f2)).data as LeaderboardPage;
      assert.strictEqual(r2.entries[0]?.rr, 9999);
      assert.strictEqual(state.calls, 2);
    }).pipe(Effect.provide(layer));
  });
  it.effect("merges identical in-flight requests and caches", () => {
    const { state, layer } = env();
    return Effect.gen(function* () {
      const gateway = yield* Gateway;
      const fiber = yield* Effect.forkChild(
        Effect.all([gateway.read(resource("SampleFox")), gateway.read(resource("samplefox"))], {
          concurrency: "unbounded",
        }),
      );
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(fiber);
      yield* gateway.read(resource("SampleFox"));
      assert.strictEqual(state.calls, 1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("shares account data between Riot ID and PUUID lookups in either order", () => {
    const { state, layer } = env();
    return Effect.gen(function* () {
      const gateway = yield* Gateway;
      const direct = { kind: "accountByPuuid", puuid: samplePuuid(0) } as const;
      yield* read("SampleFox");
      yield* gateway.read(direct);
      yield* TestClock.adjust("2 hours");
      const fiber = yield* Effect.forkChild(gateway.read(direct));
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(fiber);
      yield* gateway.read(resource("samplefox"));
      assert.strictEqual(state.calls, 2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("serves stale when the upstream fails or throttles, and backs off", () => {
    const { state, layer } = env();
    return Effect.gen(function* () {
      yield* read("SampleFox");
      yield* TestClock.adjust("2 hours");
      state.next = "down";
      assert.deepInclude(outcome(yield* read("SampleFox")) as object, {
        meta: { source: "live", fetchedAt: 1000, stale: true },
      });
      state.next = { status: 429, headers: { "retry-after": "60" }, body: null };
      assert.deepInclude(outcome(yield* read("SampleFox")) as object, {
        meta: { source: "live", fetchedAt: 1000, stale: true },
      });
      const calls = state.calls;
      assert.deepInclude(outcome(yield* read("Other")) as object, { _tag: "UpstreamBusy", retryAfterSeconds: 60 });
      assert.strictEqual(state.calls, calls);
    }).pipe(Effect.provide(layer));
  });

  it.effect("caches not-found and stops at the budget", () => {
    const { state, layer } = env(2);
    return Effect.gen(function* () {
      state.next = { status: 404, headers: {}, body: null };
      assert.deepInclude(outcome(yield* read("a")) as object, { _tag: "NotFound" });
      assert.deepInclude(outcome(yield* read("a")) as object, { _tag: "NotFound" });
      assert.strictEqual(state.calls, 1);
      yield* read("b");
      assert.deepInclude(outcome(yield* read("c")) as object, { _tag: "UpstreamBusy" });
      assert.strictEqual(state.calls, 2);
    }).pipe(Effect.provide(layer));
  });
});

const sample = Gateway.layer(30).pipe(Layer.provide([sampleSource, Store.layer.pipe(Layer.provide(sqlite))]));
const player = { puuid: samplePuuid(1) };

describe("read API", () => {
  it.effect.each(["", "xx"])("stops at a missing or unsupported account region (%s)", (region) => {
    let calls = 0;
    const layer = Layer.succeed(
      Gateway,
      Gateway.of({
        read: () =>
          Effect.sync(() => {
            calls++;
            return {
              data: { region, platforms: ["pc"] },
              meta: { source: "live" as const, stale: false, fetchedAt: 0 },
            };
          }),
      }),
    );
    return Effect.gen(function* () {
      const backend = yield* makeBackend;
      const result = yield* backend.query({ kind: "player", ...player }, "test");
      assert.deepStrictEqual(result, {
        ok: false,
        error: { _tag: "UpstreamError", message: "Account region is missing or unsupported." },
      });
      assert.strictEqual(calls, 1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reads an overview from sample data with typed errors", () =>
    Effect.gen(function* () {
      const backend = yield* makeBackend;
      yield* Effect.gen(function* () {
        const api = yield* StatsApi;
        const { data, meta } = yield* api.player(player);
        assert.strictEqual(meta.source, "sample");
        assert.strictEqual(data.platform, "console");
        assert.deepStrictEqual(data.unavailable, []);
        // Three recent and four archived records overlap on two games.
        assert.lengthOf(data.history!, 5);
        assert.strictEqual(new Set(data.history?.map((row) => row.matchId)).size, 5);
        assert.strictEqual(data.matches?.[0]?.agent, "Sova");
        assert.strictEqual((yield* Effect.flip(api.player({ puuid: samplePuuid(99) })))._tag, "NotFound");
        assert.strictEqual((yield* Effect.flip(api.player({ puuid: "xx" })))._tag, "InvalidRequest");
        for (let i = 0; i < 27; i++) yield* api.leaderboard({ region: "eu", page: 1 });
        assert.strictEqual((yield* Effect.flip(api.leaderboard({ region: "eu", page: 1 })))._tag, "RateLimited");
      }).pipe(Effect.provide(StatsApi.layer((query) => backend.query(query, "visitor"))));
    }).pipe(Effect.provide(sample)),
  );
});

describe("live source", () => {
  it.effect("sends the key only as a header and drops transport details", () => {
    const seen: Array<{ url: string; authorization: string | undefined }> = [];
    const http = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        seen.push({ url: request.url, authorization: request.headers["authorization"] });
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response("{}", { status: 200, headers: { "Retry-After": "1" } })),
        );
      }),
    );
    return Effect.gen(function* () {
      const source = yield* DataSource;
      const answer = yield* source.get(resource("SampleFox"));
      assert.strictEqual(answer.headers["retry-after"], "1");
      assert.strictEqual(seen[0]?.authorization, "test-key");
      assert.notInclude(seen[0]?.url ?? "", "test-key");
    }).pipe(Effect.provide(liveSource(Redacted.make("test-key")).pipe(Layer.provide(http))));
  });
});
