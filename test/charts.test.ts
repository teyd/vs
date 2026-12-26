import { Effect } from "effect";
import { renderDocument } from "../src/server/pages/layout.ts";
import { samplePuuid } from "../src/server/fixtures.ts";
import { reason, roundGroups } from "../src/server/pages/rounds.ts";
import { describe, expect, it } from "vitest";
import { actChart, actRate, band, geometry, leadWidth, leads, ratingSamples } from "../src/server/pages/charts.ts";
import { matchRows } from "../src/server/pages/player.ts";
import { cacheKey, upstreamPath } from "../src/server/resource.ts";

const tier = { id: 18, name: "Diamond 1" };
const rating = { tier, matchId: "b", map: "Bind", season: "e1a1", date: "2026-02-02", rr: 10, rrChange: 2, elo: 1510 };
describe("ranked history", () => {
  it("keeps games without ratings and ratings without games, newest first", () => {
    const game = {
      matchId: "a",
      startedAt: "2026-02-03",
      agent: "Omen",
      kills: 12,
      deaths: 5,
      assists: 1,
      score: null,
      map: "Split",
    };
    const rows = matchRows(
      [rating, { ...rating, matchId: "c", date: "2026-02-01" }],
      [game, { ...game, matchId: "b" }],
    );
    expect(rows.map((r) => [r.matchId, r.rating?.rr, r.match?.agent])).toEqual([
      ["a", undefined, "Omen"],
      ["b", 10, "Omen"],
      ["c", 10, undefined],
    ]);
  });
  it("separates stored ratings by platform", () => {
    const r = { kind: "storedHistory", region: "eu", platform: "console", puuid: samplePuuid(0) } as const;
    expect(upstreamPath(r)).toBe(`/v2/by-puuid/stored-mmr-history/eu/console/${samplePuuid(0)}?size=20`);
    expect(cacheKey(r)).not.toBe(cacheKey({ ...r, platform: "pc" }));
    for (const kind of ["matches", "storedHistory"] as const) {
      const first = { ...r, kind };
      const next = { ...first, page: 2 };
      expect(cacheKey(first)).not.toBe(cacheKey(next));
      expect(upstreamPath(next)).toBe(upstreamPath(first) + "&page=2");
    }
  });
});
describe("chart geometry", () => {
  it("keeps a fixed round pitch before the available width caps long graphs", () => {
    expect(leadWidth(8)).toBe(295);
    expect(leadWidth(28)).toBe(895);
    expect(leadWidth(8)).toBeLessThan(390 - 32);
    expect(leadWidth(28)).toBeGreaterThan(390 - 32);
  });
  it("omits short and invalid series; keeps constant values in range", () => {
    expect(geometry("rating", [{ value: 50 }, { value: null }, { value: 10 }])).toBeNull();
    expect(geometry("rating", [{ value: 0 }, { value: 1 }, { value: NaN }])).toBeNull();
    const plot = geometry(
      "rating",
      Array.from({ length: 3 }, () => ({ value: 0 })),
    );
    expect(plot?.points.map((p) => p?.y)).toEqual([152, 152, 152]);
  });
  it("places RR without snapping and leaves blank columns for gaps and unranked games", () => {
    const rows = [957, 974, null, 1009, 1123].map((rr) =>
      rr === null ? {} : { rating: { ...rating, rr, rrChange: rr === 1123 ? 114 : 17 } },
    );
    const samples = ratingSamples(rows.toReversed());
    const { points } = geometry("rating", samples)!;
    expect(points[0]!.y).toBeCloseTo(146.4);
    expect(points[1]!.y).toBeCloseTo(132.8);
    expect(points[2]).toEqual({ x: 50, y: null, value: null });
    expect(points[4]!.y).toBeCloseTo(13.6);
    expect(ratingSamples([{ rating: { ...rating, tier: { id: 0, name: "Unranked" } } }])).toEqual([{ value: null }]);
  });
  it("marks unexplained RR gaps without inventing gaps at act or tier boundaries", () => {
    const values = (...entries: Array<typeof rating & { rrBefore?: number }>) =>
      ratingSamples(entries.map((entry) => ({ rating: entry })).toReversed()).map((s) => s.value);
    const radiant = { ...rating, tier: { id: 27, name: "Radiant" }, rr: 974 };
    expect(values(radiant, { ...radiant, rr: 1009, rrChange: 16 })).toEqual([974, null, 1009]);
    expect(values(rating, { ...rating, season: "e1a2", rr: 12 })).toEqual([10, 12]);
    const promoted = { ...rating, tier: { id: 19, name: "Diamond 2" }, rr: 10, rrChange: 15, rrBefore: 98 };
    expect(values({ ...rating, rr: 98 }, promoted, { ...rating, rr: 70, rrChange: -20, rrBefore: 10 })).toEqual([
      98, 10, 70,
    ]);
    expect(values({ ...rating, rr: 76 }, promoted)).toEqual([76, null, 10]);
  });
  it("colors the visible percentages at the legend boundaries", () => {
    expect([44, 45, 49, 50, 54, 55].map(band)).toEqual(["loss", "amber", "amber", "", "", "win"]);
  });
  it("labels six acts per strip, breaking the line at unplayed acts", async () => {
    const seasons = [0, null, 47, 50, 55, 100, 51]
      .map((wins, i) => ({
        season: i === 6 ? "" : `V26 Act ${i + 1}`,
        tier,
        rr: 0,
        wins: wins ?? 0,
        games: wins === null ? 0 : 100,
      }))
      .toReversed();
    const html = await Effect.runPromise(
      renderDocument({
        status: 200,
        title: "Acts",
        description: "",
        cacheControl: "",
        body: (h) => [actChart(h, seasons)],
      }),
    );
    expect(html).toContain('aria-description="V26 Act 1: 0%; V26 Act 2: no games; V26 Act 3: 47%');
    expect(html).toContain("#7 Unknown act: 51%");
    expect(html).toContain("<summary>Graph as text</summary>");
    expect(html.match(/viewBox="0 0 600 96"/g)).toHaveLength(2);
    expect(html).toContain('d="M50 84M250 50L350 48L450 44L550 12"');
    expect(html).toMatch(
      />0%<\/text>.*>V26·1<\/text>.*>—<\/text>.*>V26·2<\/text>.*>47%<\/text>.*>100%<\/text>.*>#7<\/text>/,
    );
    expect(html).toContain(".strips svg{padding:0");
    expect(html).not.toContain(' style="');
  });
  it("distinguishes no games from zero wins", () => {
    const act = { season: "e1a2", tier, rr: 0, wins: 0, games: 0 };
    expect(actRate(act)).toBeNull();
    expect(actRate({ ...act, games: 2 })).toBe(0);
    expect(actRate({ ...act, games: 2, wins: 1 })).toBe(50);
  });
  it("plots each cumulative lead around zero and rejects incomplete or inconsistent rounds", () => {
    const teams = ["Red", "Blue"].map((teamId) => ({ teamId, won: false, roundsWon: 2, roundsLost: 2 }));
    const rounds = ["Red", "Blue", "Blue", "Red"].map((winningTeam, i) => ({
      number: i + 1,
      winningTeam,
      result: "Elimination",
    }));
    const samples = leads({ teams, rounds });
    expect(samples.map((s) => s.value)).toEqual([1, 0, -1, 0]);
    expect(geometry("lead", samples)?.points.map((p) => p?.y)).toEqual([10, 26, 42, 26]);
    expect(leads({ teams: [], rounds })).toEqual([]);
    expect(leads({ teams, rounds: rounds.slice(1) })).toEqual([]);
    expect(leads({ teams, rounds: rounds.toReversed() })).toEqual([]);
    expect(leads({ teams, rounds: rounds.map((r) => ({ ...r, winningTeam: "Red" })) })).toEqual([]);
  });
});

const groups = (queueId: string, count: number, roles = false) =>
  roundGroups({
    queueId,
    rounds: Array.from({ length: count }, (_, i) => ({
      number: i + 1,
      winningTeam: "Red",
      result: "Elimination",
      role: roles ? (i < 12 || (i >= 24 && i % 2 === 0) ? "Attacker" : "Defender") : null,
    })),
  });
describe("round pins", () => {
  it("uses observed side changes only", () => {
    expect(groups("competitive", 28, true).map((g) => g.title)).toEqual([
      "First half",
      "Second half · sides switched",
      "Overtime · sides switch each round",
    ]);
    expect(groups("competitive", 28).map((g) => g.title)).toEqual(["First half", "Second half", "Overtime"]);
  });
  it("respects shorter halves, deciding rounds and unsupported modes", () => {
    expect(groups("swiftplay", 9).map((g) => g.rounds.length)).toEqual([4, 4, 1]);
    expect(groups("spikerush", 7).map((g) => g.rounds.length)).toEqual([3, 3, 1]);
    expect(groups("unrated", 25).at(-1)?.title).toBe("Deciding round");
    expect(groups("deathmatch", 1)[0]?.title).toBe("");
    expect(groups("custom", 28, true)).toHaveLength(1);
  });
  it("never guesses an empty or unknown reason", () => {
    expect(["Elimination", "Detonate", "Defuse", "Time", "", "Other"].map(reason)).toEqual([
      "E",
      "D",
      "F",
      "T",
      "?",
      "?",
    ]);
  });
});
