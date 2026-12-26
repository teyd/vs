import { Result } from "effect";
import { describe, expect, it } from "vitest";
import { decodeResource } from "../src/server/decode.ts";
import { samplePuuid, sampleBody, sampleMatchId } from "../src/server/fixtures.ts";
import { type Resource, upstreamPath } from "../src/server/resource.ts";
import { isRiotName } from "../src/shared/api.ts";

const player = { region: "eu", platform: "pc", puuid: samplePuuid(0) } as const;
const decode = <A>(resource: Resource) => Result.getOrThrow(decodeResource(resource, sampleBody(resource))) as A;

describe("decode", () => {
  it("rejects malformed or mismatched account IDs", () => {
    const r = { kind: "accountByPuuid", puuid: samplePuuid(0) } as const;
    expect(upstreamPath(r)).toBe(`/v2/by-puuid/account/${r.puuid}`);
    const { data } = sampleBody(r) as { data: object };
    for (const puuid of ["../match", samplePuuid(1)])
      expect(Result.isFailure(decodeResource(r, { data: { ...data, puuid } }))).toBe(true);
  });
  it("uses the updated tier for RR history and the match tier for the scoreboard", () => {
    const history = { kind: "history", ...player } as const;
    const match = { kind: "match", region: "eu", matchId: sampleMatchId(0) } as const;
    const before = { id: 24, name: "Immortal 1" };
    const after = { id: 27, name: "Radiant" };
    const rating = structuredClone(sampleBody(history)) as {
      data: { history: Array<{ tier: typeof after; tier_before_update: typeof before }> };
    };
    const game = structuredClone(sampleBody(match)) as { data: { players: Array<{ tier: typeof before }> } };
    rating.data.history[0]!.tier_before_update = before;
    rating.data.history[0]!.tier = after;
    game.data.players[0]!.tier = before;
    expect(Result.getOrThrow(decodeResource(history, rating))).toMatchObject(
      expect.arrayContaining([expect.objectContaining({ matchId: match.matchId, tier: after })]),
    );
    expect(Result.getOrThrow(decodeResource(match, game))).toMatchObject({
      players: expect.arrayContaining([expect.objectContaining({ name: "SampleFox", tier: before })]),
    });
  });
  it("decodes every sample resource", () => {
    for (const resource of [
      { kind: "account", name: "samplefox", tag: "demo" },
      { kind: "mmr", ...player },
      { kind: "history", ...player },
      { kind: "matches", ...player },
      { kind: "match", region: "eu", matchId: sampleMatchId(0) },
      { kind: "leaderboard", region: "eu", platform: "pc", page: 1 },
    ] satisfies Array<Resource>) {
      expect(Result.isSuccess(decodeResource(resource, sampleBody(resource))), resource.kind).toBe(true);
    }
  });

  it("hides anonymized leaderboard and hidden match players", () => {
    const board = decode<{ entries: Array<{ rank: number; player: unknown }> }>({
      kind: "leaderboard",
      region: "eu",
      platform: "pc",
      page: 1,
    });
    expect(board.entries[8]).toMatchObject({ rank: 9, player: null });
    const match = decode<{ players: Array<Record<string, unknown>> }>({
      kind: "match",
      region: "eu",
      matchId: sampleMatchId(0),
    });
    expect(match.players[9]).toMatchObject({ puuid: null, name: null, tag: null, level: null });
  });

  it("rejects unknown shapes and encodes path parts", () => {
    expect(Result.isFailure(decodeResource({ kind: "account", name: "a", tag: "b" }, { data: {} }))).toBe(true);
    expect(upstreamPath({ kind: "account", name: "a b/?", tag: "x#1" })).toBe("/v2/account/a%20b%2F%3F/x%231");
    expect(upstreamPath({ kind: "leaderboard", region: "eu", platform: "pc", page: 76 })).toBe(
      "/v3/leaderboard/eu/pc?page=76&size=100",
    );
  });

  it("names the failing field without quoting response values", () => {
    const result = decodeResource({ kind: "account", name: "a", tag: "b" }, { data: { puuid: 12345 } });
    const message = Result.isFailure(result) ? result.failure : "";
    expect(message).toContain('["data"]["puuid"]');
    expect(message).not.toContain("12345");
  });

  it("validates leaderboard shapes without leaking values", () => {
    const lb = { kind: "leaderboard", region: "eu", platform: "pc", page: 1 } as const;
    const bad = decodeResource(lb, {
      results: { total: 1 },
      data: {
        updated_at: "2026-12-26T00:00:00.000Z",
        players: [
          {
            leaderboard_rank: 1,
            is_anonymized: false,
            is_banned: false,
            puuid: null,
            name: "SecretPlayer",
            tag: "TAG",
            rr: "bad-rr-value",
            wins: 10,
            tier: 27,
          },
        ],
      },
    });
    expect(Result.isFailure(bad)).toBe(true);
    const failure = Result.isFailure(bad) ? bad.failure : "";
    expect(failure).toContain('["rr"]');
    expect(failure).not.toContain("bad-rr-value");
    expect(failure).not.toContain("SecretPlayer");
  });

  it("requests only the selected queue and orients scores to the player", () => {
    const r = { kind: "matches", ...player, puuid: samplePuuid(1), mode: "hurm" } as const;
    expect(upstreamPath(r)).toBe(`/v1/by-puuid/stored-matches/eu/${samplePuuid(1)}?mode=hurm&size=20`);
    expect(decode<unknown[]>(r)[0]).toMatchObject({ score: [11, 13], agent: "Sova" });
  });
  it("rejects dot segments as names", () => {
    expect([".", "..", "a/b", "..."].map(isRiotName)).toEqual([false, false, false, true]);
  });
});

it("counts the earliest enemy kill and one multikill per round, including hidden players", () => {
  const r = { kind: "match", region: "eu", matchId: sampleMatchId(0) } as const;
  const { data } = sampleBody(r) as { data: { players: Array<{ puuid: string; team_id: string }> } };
  const actor = (i: number) => ({ puuid: data.players[i]!.puuid, team: data.players[i]!.team_id });
  const kill = (a: number, b: number, time: number, round = 0) => ({
    killer: actor(a),
    victim: actor(b),
    time_in_round_in_ms: time,
    round,
  });
  const kills = [
    kill(0, 0, 0),
    kill(0, 2, 1),
    kill(0, 1, 7),
    kill(9, 2, 2),
    kill(9, 4, 3),
    kill(9, 6, 4),
    kill(0, 3, 1, 1),
  ];
  const result = Result.getOrThrow(decodeResource(r, { data: { ...data, kills } })) as { players: unknown[] };
  expect(result.players[0]).toMatchObject({ rounds: { firstBloods: 1, multiKills: 0 } });
  expect(result.players[9]).toMatchObject({ puuid: null, rounds: { firstBloods: 1, multiKills: 1 } });
});

it("keeps only the requested player's accolades, including unnamed awards", () => {
  const resource = { ...player, kind: "accolades", name: "SampleFox", tag: "DEMO" } as const;
  const data = {
    account: { puuid: player.puuid },
    summary: { all_time: [], seasons: [] },
    matches: [
      {
        match_id: "1",
        started_at: "2026-03-01",
        players: [
          { puuid: samplePuuid(1), accolades: [{ id: "other" }] },
          { puuid: player.puuid, accolades: [{ id: "own", type: null, value: 7 }] },
        ],
      },
    ],
  };
  expect(Result.getOrThrow(decodeResource(resource, { data }))).toEqual({
    summary: data.summary,
    matches: [{ id: "1", date: "2026-03-01", awards: [{ id: "own", type: null, value: 7 }] }],
  });
  expect(Result.isFailure(decodeResource(resource, { data: { ...data, account: { puuid: samplePuuid(1) } } }))).toBe(
    true,
  );
});

it("validates match rounds/kills and queue maps without leaking response values", () => {
  const mr = { kind: "match", region: "eu", matchId: sampleMatchId(0) } as const;
  const base = structuredClone(sampleBody(mr)) as { data: Record<string, unknown> };
  const badRound = decodeResource(mr, { data: { ...base.data, rounds: [{ id: "bad-round", winning_team: "Red" }] } });
  expect(Result.isFailure(badRound)).toBe(true);
  expect(Result.isFailure(badRound) ? badRound.failure : "").toBe('at ["data"]["rounds"][0]["id"]');
  expect(Result.isFailure(badRound) ? badRound.failure : "").not.toContain("bad-round");

  const badKill = decodeResource(mr, {
    data: {
      ...base.data,
      kills: [
        {
          killer: { puuid: "secret-id", team: "Red" },
          victim: { puuid: "b", team: "Blue" },
          round: 0,
          time_in_round_in_ms: "NaN",
        },
      ],
    },
  });
  expect(Result.isFailure(badKill)).toBe(true);
  expect(Result.isFailure(badKill) ? badKill.failure : "").toBe('at ["data"]["kills"][0]["time_in_round_in_ms"]');
  expect(Result.isFailure(badKill) ? badKill.failure : "").not.toContain("secret-id");

  const qr = { kind: "queues", region: "eu" } as const;
  const goodQ = decodeResource(qr, {
    data: [
      {
        mode: "Competitive",
        mode_id: "competitive",
        enabled: true,
        ranked: true,
        party_size: { min: 1, max: 5, invalid: [4] },
        maps: [
          { enabled: true, map: { name: "Ascent" } },
          { enabled: false, map: { name: null } },
        ],
      },
    ],
  });
  expect(Result.isSuccess(goodQ)).toBe(true);

  const badQ = decodeResource(qr, {
    data: [
      {
        mode: "Competitive",
        mode_id: "competitive",
        enabled: true,
        ranked: true,
        party_size: { min: 1, max: 5, invalid: [4] },
        maps: [{ enabled: true, map: { name: 99999 } }],
      },
    ],
  });
  expect(Result.isFailure(badQ)).toBe(true);
  expect(Result.isFailure(badQ) ? badQ.failure : "").toBe('at ["data"][0]["maps"][0]["map"]["name"]');
  expect(Result.isFailure(badQ) ? badQ.failure : "").not.toContain("99999");

  const hr = { kind: "storedHistory", ...player } as const;
  const badHist = decodeResource(hr, {
    data: [
      { match_id: "m1", date: "2026-01-01", map: { name: "Ascent" }, tier: { id: 1, name: "Iron" }, rr: "secret-rr" },
    ],
  });
  expect(Result.isFailure(badHist)).toBe(true);
  expect(Result.isFailure(badHist) ? badHist.failure : "").toBe('at ["data"][0]["rr"]');
  expect(Result.isFailure(badHist) ? badHist.failure : "").not.toContain("secret-rr");

  const mlr = { kind: "matches", ...player } as const;
  const badMl = decodeResource(mlr, {
    data: [
      {
        meta: { id: "m1", map: { name: "Ascent" }, started_at: "2026-01-01" },
        stats: { team: "Red", character: { name: "Jett" }, kills: "secret-k" },
      },
    ],
  });
  expect(Result.isFailure(badMl)).toBe(true);
  expect(Result.isFailure(badMl) ? badMl.failure : "").toBe('at ["data"][0]["stats"]["kills"]');
  expect(Result.isFailure(badMl) ? badMl.failure : "").not.toContain("secret-k");
});
