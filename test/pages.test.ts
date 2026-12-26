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

const get = (path: string, layer: Layer.Layer<StatsApi> = sample, method = "GET", ifNoneMatch?: string) =>
  handle(method, new URL(path, "http://valstats"), ifNoneMatch).pipe(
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
  it.effect("keeps every rating row and joins stored stats by match ID across gaps", () =>
    Effect.gen(function* () {
      const account = { name: "SampleFox", tag: "DEMO" };
      const history = ["Ascent", "Bind"].map((map, i) => ({
        map,
        matchId: sampleMatchId(i),
        tier: { id: 27, name: "Radiant" },
        rr: 100 - i,
        rrChange: 1,
        date: i === 0 ? "2026-12-02" : "2026-12-01",
      }));
      const page = yield* get(
        "/players/eu/SampleFox/DEMO",
        answering({
          account,
          mode: "competitive",
          rank: null,
          unavailable: [],
          history,
          matches: [1, 2].map((i) => ({
            matchId: sampleMatchId(i),
            startedAt: "2026-11-30",
            map: "Bind",
            agent: "Sova",
            kills: 15,
            deaths: 12,
            assists: 3,
            score: [13, 7],
          })),
        }),
      );
      const rows = page.body.split("</tr>").filter((row) => row.includes('href="/matches/'));
      assert.lengthOf(rows, 3);
      assert.include(rows[2]!, sampleMatchId(2));
      assert.include(rows[2]!, '<td class="n"></td><td class="n"></td>');
      assert.include(rows[0]!, sampleMatchId(0));
      assert.include(rows[0]!, ">Radiant<");
      assert.include(rows[0]!, ">100<");
      assert.include(rows[0]!, ">—<");
      assert.notInclude(rows[0]!, "Sova");
      assert.include(rows[1]!, sampleMatchId(1));
      assert.include(rows[1]!, ">Sova<");
    }),
  );
  it.effect.each([
    ["/", "Search player"],
    ["/about", "endorsed by Riot Games"],
    ["/players/eu/SampleFox/DEMO", "Match history"],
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

  it.effect("rounds damage per round on the scoreboard", () =>
    Effect.gen(function* () {
      const page = yield* get(`/matches/eu/${sampleMatchId(0)}`);
      assert.include(page.body, "Competitive, Europe, started ");
      assert.include(page.body, ", lasted 35 minutes");
      assert.include(page.body, 'aria-label="Round lead: Red above, Blue below"');
      assert.isBelow(page.body.lastIndexOf("</table>"), page.body.indexOf("<svg"));
      assert.include(page.body, 'class="pins"');
      assert.notInclude(page.body, ' style="');
      assert.include(page.body, ">ADR<");
      assert.include(page.body, ">175<");
    }),
  );
  it.effect("sends security headers with a style hash that matches the stylesheet", () =>
    Effect.gen(function* () {
      const page = yield* get("/");
      const hash = createHash("sha256").update(STYLE).digest("base64");
      assert.include(page.headers.get("content-security-policy"), `'sha256-${hash}'`);
      assert.include(page.body, `<style>${STYLE}</style>`);
      assert.strictEqual(page.headers.get("x-content-type-options"), "nosniff");
      assert.strictEqual(page.headers.get("cross-origin-opener-policy"), "same-origin");
      assert.strictEqual(page.headers.get("cross-origin-resource-policy"), "same-origin");
    }),
  );

  const statics = "public, max-age=3600, stale-while-revalidate=86400, stale-if-error=86400";
  const brief = "public, max-age=60, stale-while-revalidate=30, stale-if-error=300";
  it.effect.each([
    ["/", statics],
    ["/about", statics],
    ["/players/eu/SampleFox/DEMO", brief],
    ["/leaderboard/eu", brief],
    [`/matches/eu/${sampleMatchId(0)}`, "public, max-age=300, stale-while-revalidate=3600, stale-if-error=3600"],
    ["/robots.txt", "public, max-age=86400"],
    ["/leaderboard", "no-store"],
  ])("caches %s as %s", ([path, value]) =>
    Effect.gen(function* () {
      assert.strictEqual((yield* get(path as string)).headers.get("cache-control"), value);
    }),
  );

  it.effect("serves robots.txt", () =>
    Effect.gen(function* () {
      const robots = yield* get("/robots.txt");
      assert.strictEqual(robots.status, 200);
      assert.include(robots.headers.get("content-type"), "text/plain");
      for (const path of ["/players/", "/matches/", "/leaderboard", "/search"]) {
        assert.include(robots.body, `Disallow: ${path}\n`);
      }
    }),
  );

  it.effect("keeps player and match pages out of search engines", () =>
    Effect.gen(function* () {
      for (const path of ["/players/eu/SampleFox/DEMO", "/players/eu/Nobody/DEMO", `/matches/eu/${sampleMatchId(0)}`]) {
        assert.strictEqual((yield* get(path)).headers.get("x-robots-tag"), "noindex");
      }
      assert.isNull((yield* get("/")).headers.get("x-robots-tag"));
    }),
  );

  it.effect("answers 304 to a matching If-None-Match", () =>
    Effect.gen(function* () {
      const page = yield* get("/about");
      const etag = page.headers.get("etag") ?? "";
      assert.match(etag, /^W\/"[0-9a-f]{32}"$/);
      for (const value of [etag, etag.slice(2), `"other", ${etag}`, "*"]) {
        for (const method of ["GET", "HEAD"]) {
          const again = yield* get("/about", sample, method, value);
          assert.strictEqual(again.status, 304);
          assert.strictEqual(again.body, "");
          for (const name of ["etag", "cache-control", "content-security-policy", "cross-origin-opener-policy"]) {
            assert.strictEqual(again.headers.get(name), page.headers.get(name));
          }
        }
      }
      assert.strictEqual((yield* get("/about", sample, "GET", 'W/"other"')).status, 200);
      const missing = yield* get("/nope", sample, "GET", "*");
      assert.strictEqual(missing.status, 404);
      assert.isNull(missing.headers.get("etag"));
    }),
  );

  it.effect("answers 503 with Retry-After when the shared budget is spent", () =>
    Effect.gen(function* () {
      const page = yield* get("/leaderboard/eu", failing({ _tag: "UpstreamBusy", retryAfterSeconds: 9 }));
      assert.strictEqual(page.status, 503);
      assert.strictEqual(page.headers.get("retry-after"), "9");
      assert.strictEqual(page.headers.get("cache-control"), "no-store");
    }),
  );

  it.effect("answers a crash with an uncached 500", () =>
    Effect.gen(function* () {
      const page = yield* get(
        "/leaderboard/eu",
        StatsApi.layer(() => Effect.die("boom")),
      );
      assert.strictEqual(page.status, 500);
      assert.strictEqual(page.headers.get("cache-control"), "no-store");
      assert.notInclude(page.body, "boom");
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
          mode: "competitive",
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
      assert.notInclude(match.body, "<svg");
      assert.notInclude(match.body, "ADR");
      assert.notInclude(match.body, "2K+");
      assert.strictEqual(match.body.match(/Hidden player/g)?.length, 3);
    }),
  );

  it.effect("keeps the platform and separates mode ETags, content and invalid requests", () =>
    Effect.gen(function* () {
      const path = "/players/eu/SampleFox/DEMO?platform=console";
      const ranked = yield* get(path);
      assert.isBelow(ranked.body.indexOf("</table>"), ranked.body.indexOf("<svg"));
      assert.isBelow(ranked.body.lastIndexOf("</table>"), ranked.body.lastIndexOf("<svg"));
      assert.include(ranked.body, ">?</text>");
      assert.include(ranked.body, "Graph as text");
      assert.include(ranked.body, "Act history");
      assert.include(ranked.body, 'aria-label="RR after each ranked match"');
      assert.include(ranked.body, 'aria-label="Win rate by act"');
      assert.strictEqual(ranked.body.match(/aria-description=/g)?.length, 2);
      assert.notInclude(ranked.body, ' style="');
      assert.include(ranked.body, "E10 Act 6");
      assert.include(ranked.body, "Unranked");
      assert.include(ranked.body, "platform=console&amp;mode=unrated");
      assert.include(ranked.body, ">Change<");
      assert.notInclude(ranked.body, "Recent matches");
      const url = path + "&mode=unrated";
      const page = yield* get(url, sample, "GET", ranked.headers.get("etag")!);
      assert.strictEqual(page.status, 200);
      assert.include(page.body, 'aria-current="page">Unrated');
      assert.notInclude(page.body, ">Change<");
      assert.notInclude(page.body, ">RR<");
      assert.strictEqual((yield* get(url, sample, "GET", page.headers.get("etag")!)).status, 304);
      assert.strictEqual((yield* get(path + "&mode=constructor")).status, 400);
    }),
  );
  it.effect("omits scores and outcomes for stored deathmatches", () =>
    Effect.gen(function* () {
      const page = yield* get("/players/eu/SampleFox/DEMO?mode=deathmatch");
      assert.notInclude(page.body, "RR after each ranked match");
      assert.include(page.body, "Results unavailable.");
      assert.notInclude(page.body, ">Result<");
      assert.include(page.body, ">Jett<");
    }),
  );
  it.effect("shows no ranking for console and asks the data source for none", () =>
    Effect.gen(function* () {
      const untouched = StatsApi.layer(() => Effect.die("no lookup expected"));
      const page = yield* get("/leaderboard/eu?platform=console", untouched);
      assert.strictEqual(page.status, 200);
      assert.include(page.body, "no console leaderboard");
      assert.notInclude(page.body, "<table");
      assert.notInclude(page.body, 'href="/players/');
      assert.include(page.body, 'href="/leaderboard/eu"');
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
