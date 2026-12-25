import { Option } from "effect";
import { describe, expect, it } from "vitest";
import { decodeResource } from "../src/server/decode.ts";
import { sampleBody, sampleMatchId } from "../src/server/fixtures.ts";
import { type Resource, upstreamPath } from "../src/server/resource.ts";

const player = { region: "eu", platform: "pc", name: "SampleFox", tag: "DEMO" } as const;
const decode = <A>(resource: Resource) => Option.getOrThrow(decodeResource(resource, sampleBody(resource))) as A;

describe("decode", () => {
  it("decodes every sample resource", () => {
    for (const resource of [
      { kind: "account", name: "samplefox", tag: "demo" },
      { kind: "mmr", ...player },
      { kind: "history", ...player },
      { kind: "matches", ...player },
      { kind: "match", region: "eu", matchId: sampleMatchId(0) },
      { kind: "leaderboard", region: "eu", platform: "pc", page: 1 },
    ] satisfies Array<Resource>) {
      expect(Option.isSome(decodeResource(resource, sampleBody(resource))), resource.kind).toBe(true);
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
    expect(Option.isNone(decodeResource({ kind: "account", name: "a", tag: "b" }, { data: {} }))).toBe(true);
    expect(upstreamPath({ kind: "account", name: "a b/?", tag: "x#1" })).toBe("/v2/account/a%20b%2F%3F/x%231");
  });
});
