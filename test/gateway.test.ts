import { describe, expect, it } from "vitest";
import { createBackend } from "../src/server/backend.ts";
import { sampleBody, samplePuuid } from "../src/server/fixtures.ts";
import { createGateway } from "../src/server/gateway.ts";
import type { Resource } from "../src/server/resource.ts";
import { type Answer, type DataSource, liveSource, sampleSource, Unreachable } from "../src/server/source.ts";
import { createStatsApi } from "../src/server/stats-api.ts";
import { createStore } from "../src/server/store.ts";
import type { LeaderboardPage } from "../src/shared/api.ts";
import { createSqlite } from "./sqlite.ts";

const resource = (name: string): Resource => ({ kind: "account", name, tag: "DEMO" });
const ok: Answer = { status: 200, headers: {}, body: sampleBody(resource("SampleFox")) };

const env = (perMinute = 30) => {
  let time = 0;
  const state = { calls: 0, next: ok as Answer | "down" | ((r: Resource) => Answer), delay: 0 };
  const source: DataSource = {
    kind: "live",
    get: async (r) => {
      await Promise.resolve();
      if (state.delay > 0) time += state.delay;
      state.calls += 1;
      if (state.next === "down") throw new Unreachable();
      return typeof state.next === "function" ? state.next(r) : state.next;
    },
  };
  const store = createStore(createSqlite());
  const gateway = createGateway({ source, store, perMinute, now: () => time });
  return {
    state,
    gateway,
    advance: (ms: number) => {
      time += ms;
    },
  };
};

const settle = <A>(p: Promise<A>) =>
  p.then(
    (v) => v,
    (e) => e,
  );

describe("gateway", () => {
  it("shares stored pages between acts and only fetches older pages on demand", async () => {
    const { state, gateway } = env();
    state.next = (r) => ({ ...ok, body: sampleBody(r) });
    const backend = createBackend(gateway);
    const api = createStatsApi((q) => backend.queryInternal(q));
    const puuid = samplePuuid(0);
    const act = "8102cd81-43a0-d0d7-bd59-47b8fe9bed1b";
    await api.player({ puuid });
    expect(state.calls).toBe(5);
    await api.player({ puuid, act });
    expect(state.calls).toBe(5);
    await api.player({ puuid, act, page: 2 });
    expect(state.calls).toBe(7);
    await api.player({ puuid, act, page: 2, mode: "unrated" });
    expect(state.calls).toBe(8);
    await api.player({ puuid, act: "4f0864e2-40af-28a4-de2c-0e9e64e75f23", page: 2, mode: "unrated" });
    expect(state.calls).toBe(8);
  });
  it("fetches and caches leaderboard pages independently and keeps past acts fresh for 30 days", async () => {
    const { state, gateway, advance } = env();
    const board = {
      kind: "leaderboard",
      platform: "pc",
      region: "eu",
      page: 1,
      act: "97b6e739-44cc-ffa7-49ad-398ba502ceb0",
    } as const;
    state.next = (r) => ({ ...ok, body: sampleBody(r) });
    const [first, second] = await Promise.all([gateway.read(board), gateway.read({ ...board, page: 2 })]);
    expect((first.data as LeaderboardPage).entries).toHaveLength(100);
    expect((second.data as LeaderboardPage).entries[0]?.rank).toBe(101);
    advance(7 * 86_400_000);
    expect(await gateway.read({ ...board, page: 2 })).toEqual(second);
    expect(state.calls).toBe(2);
  });

  it("refreshes a cached leaderboard page after TTL expiry", async () => {
    const { state, gateway, advance } = env();
    const board = { kind: "leaderboard", platform: "pc", region: "eu", page: 1 } as const;
    const firstBody = structuredClone(sampleBody(board)) as { data: { players: Array<{ rr: number }> } };
    const nextBody = structuredClone(firstBody);
    nextBody.data.players[0]!.rr = 9999;
    state.next = { ...ok, body: firstBody };
    const r1 = (await gateway.read(board)).data as LeaderboardPage;
    expect(r1.entries[0]?.rr).toBe(firstBody.data.players[0]!.rr);
    expect(((await gateway.read(board)).data as LeaderboardPage).entries[0]?.rr).toBe(r1.entries[0]?.rr);
    state.next = { ...ok, body: nextBody };
    advance(11 * 60_000);
    const r2 = (await gateway.read(board)).data as LeaderboardPage;
    expect(r2.entries[0]?.rr).toBe(9999);
    expect(state.calls).toBe(2);
  });

  it("merges identical in-flight requests and caches", async () => {
    const { state, gateway } = env();
    await Promise.all([gateway.read(resource("SampleFox")), gateway.read(resource("samplefox"))]);
    await gateway.read(resource("SampleFox"));
    expect(state.calls).toBe(1);
  });

  it("shares account data between Riot ID and PUUID lookups in either order", async () => {
    const { state, gateway, advance } = env();
    const direct = { kind: "accountByPuuid", puuid: samplePuuid(0) } as const;
    await gateway.read(resource("SampleFox"));
    await gateway.read(direct);
    advance(2 * 3_600_000);
    await gateway.read(direct);
    await gateway.read(resource("samplefox"));
    expect(state.calls).toBe(2);
  });

  it("serves stale when the upstream fails or throttles, and backs off", async () => {
    const { state, gateway, advance } = env();
    state.delay = 1000;
    await gateway.read(resource("SampleFox"));
    advance(2 * 3_600_000);
    state.next = "down";
    expect(await gateway.read(resource("SampleFox"))).toMatchObject({
      meta: { source: "live", fetchedAt: 1000, stale: true },
    });
    state.next = { status: 429, headers: { "retry-after": "60" }, body: null };
    expect(await gateway.read(resource("SampleFox"))).toMatchObject({
      meta: { source: "live", fetchedAt: 1000, stale: true },
    });
    const calls = state.calls;
    expect(await settle(gateway.read(resource("Other")))).toMatchObject({
      _tag: "UpstreamBusy",
      retryAfterSeconds: 60,
    });
    expect(state.calls).toBe(calls);
  });

  it("caches not-found and stops at the budget", async () => {
    const { state, gateway } = env(2);
    state.next = { status: 404, headers: {}, body: null };
    expect(await settle(gateway.read(resource("a")))).toMatchObject({ _tag: "NotFound" });
    expect(await settle(gateway.read(resource("a")))).toMatchObject({ _tag: "NotFound" });
    expect(state.calls).toBe(1);
    await settle(gateway.read(resource("b")));
    expect(await settle(gateway.read(resource("c")))).toMatchObject({ _tag: "UpstreamBusy" });
    expect(state.calls).toBe(2);
  });
});

describe("read API", () => {
  it.each(["", "xx"])("stops at a missing or unsupported account region (%s)", async (region) => {
    let calls = 0;
    const backend = createBackend({
      read: async () => {
        calls++;
        return {
          data: { region, platforms: ["pc"] },
          meta: { source: "live" as const, stale: false, fetchedAt: 0 },
        };
      },
    });
    const result = await backend.query({ kind: "player", puuid: samplePuuid(1) }, "test");
    expect(result).toEqual({
      ok: false,
      error: { _tag: "UpstreamError", message: "Account region is missing or unsupported." },
    });
    expect(calls).toBe(1);
  });

  it("reads an overview from sample data with typed errors", async () => {
    const gateway = createGateway({ source: sampleSource, store: createStore(createSqlite()), perMinute: 30 });
    const backend = createBackend(gateway);
    const api = createStatsApi((query) => backend.query(query, "visitor"));
    const { data, meta } = await api.player({ puuid: samplePuuid(1) });
    expect(meta.source).toBe("sample");
    expect(data.platform).toBe("console");
    expect(data.unavailable).toEqual([]);
    // Three recent and four archived records overlap on two games.
    expect(data.history).toHaveLength(5);
    expect(new Set(data.history?.map((row) => row.matchId)).size).toBe(5);
    expect(data.matches?.[0]?.agent).toBe("Sova");
    expect((await settle(api.player({ puuid: samplePuuid(99) })))._tag).toBe("NotFound");
    expect((await settle(api.player({ puuid: "xx" })))._tag).toBe("InvalidRequest");
    for (let i = 0; i < 27; i++) await api.leaderboard({ region: "eu", page: 1 });
    expect((await settle(api.leaderboard({ region: "eu", page: 1 })))._tag).toBe("RateLimited");
  });
});

describe("live source", () => {
  it("sends the key only as a header and drops transport details", async () => {
    const seen: Array<{ url: string; authorization: string | null }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      seen.push({ url, authorization: headers.get("authorization") });
      return new Response("{}", { status: 200, headers: { "Retry-After": "1" } });
    };
    const source = liveSource("test-key", fakeFetch);
    const answer = await source.get(resource("SampleFox"));
    expect(answer.headers["retry-after"]).toBe("1");
    expect(seen[0]?.authorization).toBe("test-key");
    expect(seen[0]?.url ?? "").not.toContain("test-key");
  });
});
