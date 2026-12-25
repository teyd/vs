import { Result } from "effect";
import { describe, expect, it } from "vitest";
import { decodeResource } from "../src/server/decode.ts";
import { sampleBody, sampleMatchId } from "../src/server/fixtures.ts";
import { type Resource, upstreamPath } from "../src/server/resource.ts";
import { isRiotName } from "../src/shared/api.ts";

const player = { region: "eu", platform: "pc", name: "SampleFox", tag: "DEMO" } as const;
const decode = <A>(resource: Resource) => Result.getOrThrow(decodeResource(resource, sampleBody(resource))) as A;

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
  });

  it("names the failing field without quoting response values", () => {
    const result = decodeResource({ kind: "account", name: "a", tag: "b" }, { data: { puuid: 12345 } });
    const message = Result.isFailure(result) ? result.failure : "";
    expect(message).toContain('["data"]["puuid"]');
    expect(message).not.toContain("12345");
  });

  it("finds the player in a match list by puuid after a rename", () => {
    const resource = { kind: "matches", ...player, name: "NewName" } as const;
    const self = (puuid?: string) =>
      Result.getOrThrow(
        decodeResource({ ...resource, ...(puuid ? { puuid } : {}) }, sampleBody({ kind: "matches", ...player })),
      ) as Array<{
        player: { puuid: string } | null;
      }>;
    const known = sampleBody({ kind: "matches", ...player }) as {
      data: Array<{ players: Array<{ puuid: string; name: string }> }>;
    };
    const puuid = known.data[0]?.players.find((p) => p.name === "SampleFox")?.puuid ?? "";
    expect(self()[0]?.player).toBeNull();
    expect(self(puuid)[0]?.player?.puuid).toBe(puuid);
  });

  it("rejects dot segments as names", () => {
    expect([".", "..", "a/b", "..."].map(isRiotName)).toEqual([false, false, false, true]);
  });
});
