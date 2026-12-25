import { createHash } from "node:crypto";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { handle } from "../src/server/app.ts";
import { makeBackend } from "../src/server/backend.ts";
import { sampleMatchId } from "../src/server/fixtures.ts";
import { Gateway } from "../src/server/gateway.ts";
import { STYLE } from "../src/server/pages/layout.ts";
import { sampleSource } from "../src/server/source.ts";
import { StatsApi } from "../src/server/stats-api.ts";
import { Store } from "../src/server/store.ts";
import type { ErrorBody, Outcome, Query } from "../src/shared/api.ts";
import { sqlite } from "./sqlite.ts";

const gateway = Gateway.layer(1000).pipe(Layer.provide([sampleSource, Store.layer.pipe(Layer.provide(sqlite))]));
const sample = Layer.unwrap(
  Effect.map(makeBackend, (backend) => StatsApi.layer((query: Query) => backend.query(query, "test"))),
).pipe(Layer.provide(gateway));
const failing = (error: ErrorBody) => StatsApi.layer(() => Effect.succeed<Outcome>({ ok: false, error }));
const answering = (value: unknown) =>
  StatsApi.layer(() =>
    Effect.succeed<Outcome>({ ok: true, value: { data: value, meta: { source: "live", fetchedAt: 0, stale: true } } }),
  );

const get = (path: string, layer: Layer.Layer<StatsApi> = sample, method = "GET") =>
  handle(method, new URL(path, "http://valstats")).pipe(
    Effect.provide(layer),
    Effect.flatMap((response) => {
      const web = HttpServerResponse.toWeb(response);
      return Effect.map(
        Effect.promise(() => web.text()),
        (body) => ({ status: web.status, headers: web.headers, body }),
      );
    }),
  );

const EVIL = '<script>alert("x")</script>&';
const stats = {
  score: 1,
  kills: 1,
  deaths: 1,
  assists: 1,
  headshots: 0,
  bodyshots: 0,
  legshots: 0,
  damageDealt: 1,
  damageReceived: 1,
};

describe("pages", () => {
  it.effect.each([
    ["/", "Search player"],
    ["/about", "endorsed by Riot Games"],
    ["/players/eu/SampleFox/DEMO", "Rating history"],
    [`/matches/eu/${sampleMatchId(0)}`, "Hidden player"],
    ["/leaderboard/eu?page=2", "Page 2 of 2"],
  ])("renders %s", ([path, text]) =>
    Effect.gen(function* () {
      const page = yield* get(path as string);
      assert.strictEqual(page.status, 200);
      assert.include(page.body, text as string);
      assert.include(page.body, '<html lang="en"');
      assert.notInclude(page.body, "<script");
    }),
  );

  it.effect("labels sample data", () =>
    Effect.gen(function* () {
      assert.include((yield* get("/players/eu/SampleFox/DEMO")).body, "Sample data.");
    }),
  );

  it.effect("sends security headers with a style hash that matches the stylesheet", () =>
    Effect.gen(function* () {
      const page = yield* get("/");
      const hash = createHash("sha256").update(STYLE).digest("base64");
      assert.include(page.headers.get("content-security-policy"), `'sha256-${hash}'`);
      assert.include(page.body, `<style>${STYLE}</style>`);
      assert.strictEqual(page.headers.get("x-content-type-options"), "nosniff");
      assert.strictEqual(page.headers.get("cache-control"), "public, max-age=3600");
    }),
  );

  it.effect.each([
    ["/nope", 404],
    ["/players/eu/Nobody/DEMO", 404],
    ["/players/xx/SampleFox/DEMO", 400],
    ["/leaderboard/eu?page=0", 400],
    ["/matches/eu/not-an-id", 400],
  ])("answers %s with %i", ([path, status]) =>
    Effect.gen(function* () {
      const page = yield* get(path as string);
      assert.strictEqual(page.status, status);
      assert.strictEqual(page.headers.get("cache-control"), "no-store");
    }),
  );

  it.effect("sends Retry-After when rate limited", () =>
    Effect.gen(function* () {
      const page = yield* get("/leaderboard/eu", failing({ _tag: "RateLimited", retryAfterSeconds: 42 }));
      assert.strictEqual(page.status, 429);
      assert.strictEqual(page.headers.get("retry-after"), "42");
      assert.include(page.body, "42 seconds");
    }),
  );

  it.effect("answers 502 when the source fails", () =>
    Effect.gen(function* () {
      const page = yield* get("/leaderboard/eu", failing({ _tag: "UpstreamError", message: "boom" }));
      assert.strictEqual(page.status, 502);
      assert.notInclude(page.body, "boom");
    }),
  );

  it.effect("answers 405 to other methods", () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* get("/", sample, "POST")).status, 405);
    }),
  );

  it.effect("shows missing sections and stale data on a player page", () =>
    Effect.gen(function* () {
      const account = { puuid: "p", region: "eu", name: EVIL, tag: "T", level: 1, cardId: "", titleId: "" };
      const page = yield* get(
        "/players/eu/x/T",
        answering({
          account,
          rank: null,
          history: [],
          matches: null,
          unavailable: [{ section: "rank", error: { _tag: "RateLimited", retryAfterSeconds: 7 } }],
        }),
      );
      assert.strictEqual(page.status, 200);
      assert.include(page.body, "Reload in 7 seconds");
      assert.include(page.body, "No ranked matches recorded.");
      assert.include(page.body, "Stale data.");
      assert.notInclude(page.body, "<script");
      assert.include(page.body, "&lt;script&gt;");
      assert.strictEqual(page.headers.get("cache-control"), "no-store");
    }),
  );

  it.effect("escapes player names on leaderboard and match pages, and never links hidden players", () =>
    Effect.gen(function* () {
      const entry = { rr: 1, wins: 1, tierId: 27, banned: false };
      const board = yield* get(
        "/leaderboard/eu",
        answering({
          page: 1,
          pageSize: 100,
          total: 2,
          updatedAt: "",
          entries: [
            { ...entry, rank: 1, player: { puuid: null, name: EVIL, tag: '"><b>' } },
            { ...entry, rank: 2, player: null },
          ],
        }),
      );
      assert.notInclude(board.body, "<script");
      assert.notInclude(board.body, '"><b>');
      assert.strictEqual(board.body.match(/href="\/players\//g)?.length, 1);
      const match = yield* get(
        `/matches/eu/${sampleMatchId(0)}`,
        answering({
          matchId: sampleMatchId(0),
          map: "Bind",
          queue: "Competitive",
          startedAt: "",
          lengthMs: 0,
          completed: true,
          season: "",
          rounds: [],
          teams: [{ teamId: "Red", won: true, roundsWon: 13, roundsLost: 0 }],
          players: [
            {
              puuid: null,
              name: null,
              tag: null,
              teamId: "Red",
              agent: EVIL,
              tier: { id: 3, name: "Iron 1" },
              level: null,
              stats,
            },
          ],
        }),
      );
      assert.notInclude(match.body, "<script");
      assert.include(match.body, "Hidden player");
      assert.notInclude(match.body, 'href="/players/');
    }),
  );

  it.effect("shows free-for-all matches as one table without per-player team ids", () =>
    Effect.gen(function* () {
      const ids = ["puuid-a", "puuid-b", "puuid-c"];
      const match = yield* get(
        `/matches/eu/${sampleMatchId(0)}`,
        answering({
          matchId: sampleMatchId(0),
          map: "Bind",
          queue: "Deathmatch",
          startedAt: "",
          lengthMs: 0,
          completed: true,
          season: "",
          rounds: [{ number: 1, winningTeam: "puuid-a", result: "" }],
          teams: ids.map((id) => ({ teamId: id, won: false, roundsWon: 0, roundsLost: 0 })),
          players: ids.map((id) => ({
            puuid: null,
            name: null,
            tag: null,
            teamId: id,
            agent: "Jett",
            tier: { id: 0, name: "Unrated" },
            level: null,
            stats,
          })),
        }),
      );
      assert.notInclude(match.body, "puuid-");
      assert.notInclude(match.body, ">ACS<");
      assert.strictEqual(match.body.match(/Hidden player/g)?.length, 3);
    }),
  );

  it.effect("shows no score for a free-for-all result in the match list", () =>
    Effect.gen(function* () {
      const self = { puuid: "a", name: "A", tag: "B", teamId: "a", agent: "Jett", tier: { id: 0, name: "Unrated" } };
      const page = yield* get(
        "/players/eu/A/B",
        answering({
          account: { puuid: "a", region: "eu", name: "A", tag: "B", level: 1, cardId: "", titleId: "" },
          rank: {
            current: {
              tier: { id: 27, name: "Radiant" },
              rr: 500,
              lastChange: 0,
              elo: 0,
              leaderboardRank: null,
              gamesNeededForRating: 0,
            },
            peak: { tier: { id: 27, name: "Radiant" }, rr: 0, season: "e1a1" },
            seasons: [],
          },
          history: null,
          unavailable: [],
          matches: [
            {
              matchId: sampleMatchId(0),
              map: "Bind",
              queue: "Deathmatch",
              startedAt: "",
              lengthMs: 0,
              completed: true,
              season: "",
              teams: ["a", "b", "c"].map((teamId) => ({ teamId, won: false, roundsWon: 6, roundsLost: 0 })),
              player: { ...self, level: 1, stats },
            },
          ],
        }),
      );
      assert.include(page.body, ">Lost<");
      assert.notInclude(page.body, "6:0");
      assert.include(page.body, "Radiant, season e1a1");
    }),
  );

  it.effect("keeps the platform on console leaderboard links", () =>
    Effect.gen(function* () {
      const page = yield* get("/leaderboard/eu?platform=console");
      assert.include(page.body, 'href="/players/eu/SamplePlayer1/DEMO?platform=console"');
      assert.include(page.body, 'href="/leaderboard/eu?platform=console&amp;page=2"');
    }),
  );
});

const search = (riotId: string, rest = "region=eu&platform=pc") =>
  get(`/search?riot-id=${encodeURIComponent(riotId)}&${rest}`);

describe("search form", () => {
  it.effect("asks for the Riot ID in one required field", () =>
    Effect.gen(function* () {
      const { body } = yield* get("/");
      const input = body.match(/<input[^>]*>/g) ?? [];
      assert.strictEqual(input.length, 1);
      assert.include(input[0], 'name="riot-id"');
      assert.include(input[0], 'placeholder="name#tag"');
      assert.include(input[0], "required");
    }),
  );

  it.effect.each([
    ["SampleFox#DEMO", "region=eu&platform=pc", "/players/eu/SampleFox/DEMO"],
    ["  Sample Fox # DEMO ", "region=na&platform=console", "/players/na/Sample%20Fox/DEMO?platform=console"],
    ["Ünï 狐#日本", "region=kr", `/players/kr/${encodeURIComponent("Ünï 狐")}/${encodeURIComponent("日本")}`],
  ])("redirects %s", ([riotId, rest, location]) =>
    Effect.gen(function* () {
      const response = yield* search(riotId as string, rest);
      assert.strictEqual(response.status, 303);
      assert.strictEqual(response.headers.get("location"), location);
      assert.strictEqual(response.headers.get("cache-control"), "no-store");
    }),
  );

  it.effect.each([
    ["SampleFox", "like name#tag"],
    ["SampleFox#", "tag of 1 to 8"],
    ["SampleFox#too-long-tag", "tag of 1 to 8"],
    ["#DEMO", "name of 1 to 32"],
    ["a#b#DEMO", "name of 1 to 32"],
  ])("rejects %s inline and keeps the value", ([riotId, message]) =>
    Effect.gen(function* () {
      const page = yield* search(riotId as string);
      assert.strictEqual(page.status, 400);
      assert.include(page.body, 'aria-invalid="true"');
      assert.match(page.body, new RegExp(`id="riot-id-error"[^>]*>[^<]*${message}`));
      assert.include(page.body, `value="${riotId}"`);
    }),
  );

  it.effect("escapes the typed value and ignores the old two fields", () =>
    Effect.gen(function* () {
      const page = yield* search('"><img>');
      assert.include(page.body, 'value="&quot;&gt;&lt;img&gt;"');
      assert.notInclude(page.body, "<img>");
      assert.strictEqual((yield* get("/search?name=SampleFox&tag=DEMO&region=eu")).status, 400);
    }),
  );
});
