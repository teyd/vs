import { actTotal } from "../src/server/pages/player.ts";
import { createHash } from "node:crypto";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { handle } from "../src/server/app.ts";
import { createBackend } from "../src/server/backend.ts";
import { sampleMatchId, samplePuuid } from "../src/server/fixtures.ts";
import { createGateway } from "../src/server/gateway.ts";
import { STYLE } from "../src/server/pages/layout.ts";
import { sampleSource } from "../src/server/source.ts";
import { createStatsApi, type StatsApi } from "../src/server/stats-api.ts";
import { createStore } from "../src/server/store.ts";
import type { ErrorBody, Outcome, Query } from "../src/shared/api.ts";
import { createSqlite } from "./sqlite.ts";

const makeSampleApi = (): StatsApi => {
  const gateway = createGateway({ source: sampleSource, store: createStore(createSqlite()), perMinute: 1000 });
  const backend = createBackend(gateway);
  let seq = 0;
  return createStatsApi((query: Query) => backend.query(query, `test-${++seq}`));
};
const sample = makeSampleApi();
const failing = (error: ErrorBody): StatsApi => createStatsApi(async (): Promise<Outcome> => ({ ok: false, error }));
const answering = (value: unknown): StatsApi =>
  createStatsApi(async (): Promise<Outcome> => ({
    ok: true,
    value: { data: value, meta: { source: "live", fetchedAt: 0, stale: true } },
  }));

const get = (path: string, api: StatsApi = sample, method = "GET", ifNoneMatch?: string, revision?: string) =>
  Effect.promise(async () => {
    const web = await handle(method, new URL(path, "http://valstats"), api, ifNoneMatch, revision);
    const body = await web.text();
    return { status: web.status, headers: web.headers, body };
  });

const fox = `/players/${samplePuuid(0)}`;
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
  it.effect("places competitive totals before the act table and ignores unplayed acts", () =>
    Effect.gen(function* () {
      const html = (yield* get(fox)).body;
      const total = "Total: 128 competitive games, 66 wins (52%), 6 acts";
      assert.include(html, total);
      assert.isBelow(html.indexOf("Act history"), html.indexOf(total));
      assert.isBelow(html.indexOf(total), html.indexOf('aria-label="Act history"'));
      const empty = { season: "e1a1", tier: { id: 0, name: "" }, games: 0, wins: 0, rr: 0 };
      assert.strictEqual(actTotal([empty]), "");
      assert.strictEqual(
        actTotal([{ ...empty, games: 7842, wins: 4201 }, empty]),
        "Total: 7,842 competitive games, 4,201 wins (54%), 1 act",
      );
    }),
  );
  it.effect("selects a past act, jumps across pages and rejects invalid positions and acts", () =>
    Effect.gen(function* () {
      const act = "97b6e739-44cc-ffa7-49ad-398ba502ceb0";
      const page = yield* get(`/leaderboard/eu?act=${act}&position=109`);
      assert.include(page.body, "Page 2 of 2");
      assert.include(page.body, `value="${act}" selected`);
      assert.include(page.body, `href="/leaderboard/eu?act=${act}"`);
      assert.include(page.body, 'id="position" aria-current="true"><td class="n">109');
      for (const query of ["position=0", "position=201", "position=15001", "position=1.5", "act=fake"])
        assert.strictEqual((yield* get(`/leaderboard/eu?${query}`)).status, 400);
    }),
  );
  it.effect("keeps every rating row and joins stored stats by match ID across gaps", () =>
    Effect.gen(function* () {
      const account = { puuid: samplePuuid(0), region: "eu", platforms: ["pc"], name: "SampleFox", tag: "DEMO" };
      const history = ["Ascent", "Bind"].map((map, i) => ({
        map,
        matchId: sampleMatchId(i),
        tier: { id: 27, name: "Radiant" },
        rr: 100 - i,
        rrChange: 1,
        date: i === 0 ? "2026-12-02" : "2026-12-01",
      }));
      const page = yield* get(
        fox,
        answering({
          account,
          platform: "pc",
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
    [fox, "Match history"],
    [fox + "/mastery?platform=console", fox + "/accolades?platform=console"],
    [fox + "/accolades", "Kills"],
    ["/premier", "Find team"],
    ["/premier/eu/Sample/DEMO", "/matches/eu/" + sampleMatchId(1)],
    ["/status/eu", "1, 2, 3, 5"],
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

  it.effect("links only validated builds using a short label", () =>
    Effect.gen(function* () {
      const hash = "08e9faf" + "a".repeat(33);
      const page = yield* get("/about", sample, "GET", undefined, hash);
      assert.include(
        page.body,
        `Build <a href="https://github.com/teyd/vs/commit/${hash}" rel="noreferrer">08e9faf</a></p>`,
      );
      for (const invalid of ["unknown", hash + "-dirty", hash + "/other"])
        assert.notInclude((yield* get("/about", sample, "GET", undefined, invalid)).body, "Build ");
    }),
  );
  it.effect("validates Premier searches and handles missing teams", () =>
    Effect.gen(function* () {
      const redirect = yield* get("/premier?region=eu&name=Team+Name&tag=%23ABC");
      assert.strictEqual(redirect.headers.get("location"), "/premier/eu/Team%20Name/ABC");
      assert.strictEqual((yield* get("/premier?region=eu&name=..&tag=ABC")).status, 400);
      const missing = yield* get("/premier/eu/Missing/ABC");
      assert.strictEqual(missing.status, 404);
      assert.include(missing.body, "Team not found");
    }),
  );
  it.effect("keeps dynamic lookups out of search and supports revalidation", () =>
    Effect.gen(function* () {
      for (const path of [fox + "/mastery", fox + "/accolades", "/premier/eu/Sample/DEMO", "/status/eu"]) {
        const page = yield* get(path);
        assert.strictEqual(page.headers.get("x-robots-tag"), "noindex");
        assert.strictEqual((yield* get(path, sample, "GET", page.headers.get("etag")!)).status, 304);
      }
    }),
  );
  it.effect("labels sample data", () =>
    Effect.gen(function* () {
      assert.include((yield* get(fox)).body, "Sample data.");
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
    [fox, brief],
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
      for (const path of [fox, "/players/eu/Nobody/DEMO", `/matches/eu/${sampleMatchId(0)}`]) {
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
      const page = yield* get("/leaderboard/eu", {
        ...sample,
        leaderboard: async () => {
          throw new Error("boom");
        },
      });
      assert.strictEqual(page.status, 500);
      assert.strictEqual(page.headers.get("cache-control"), "no-store");
      assert.notInclude(page.body, "boom");
    }),
  );

  it.effect.each([
    ["/nope", 404],
    ["/players/eu/Nobody/DEMO", 404],
    ["/players/eu/SampleFox/DEMO", 404],
    ["/players/bad", 400],
    [fox + "%2Fmore", 400],
    [fox + "%0A", 400],
    [fox + "?platform=other", 400],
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
      const account = {
        puuid: samplePuuid(0),
        platforms: ["pc"],
        region: "eu",
        name: EVIL,
        tag: "T",
        level: 1,
        cardId: "",
        titleId: "",
      };
      const page = yield* get(
        fox,
        answering({
          account,
          platform: "pc",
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
      assert.strictEqual(board.body.match(/href="\/search\?riot-id=/g)?.length, 1);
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

  it.effect("uses stable links and only offers available platforms", () =>
    Effect.gen(function* () {
      const match = yield* get(`/matches/eu/${sampleMatchId(0)}`);
      assert.include(match.body, `href="${fox}"`);
      const board = yield* get("/leaderboard/eu");
      assert.include(board.body, 'href="/players/00000000-0000-4000-8007-000000000001"');
      const owl = yield* get(`/players/${samplePuuid(1)}`);
      assert.include(owl.body, "Europe, Console");
      assert.notInclude(owl.body, 'aria-label="Platform"');
      const pc = yield* get(fox);
      assert.include(pc.body, 'aria-current="page">PC');
      const consolePage = yield* get(fox + "?platform=console", sample, "GET", pc.headers.get("etag")!);
      assert.strictEqual(consolePage.status, 200);
      assert.include(consolePage.body, 'aria-current="page">Console');
    }),
  );

  it.effect("keeps the platform and separates mode ETags, content and invalid requests", () =>
    Effect.gen(function* () {
      const path = `${fox}?platform=console`;
      const ranked = yield* get(path);
      assert.isBelow(ranked.body.indexOf("</table>"), ranked.body.indexOf("<svg"));
      assert.isBelow(ranked.body.lastIndexOf("</table>"), ranked.body.lastIndexOf("<svg"));
      assert.include(ranked.body, ">—</text>");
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
  it.effect("filters joined and unranked matches by act and keeps the mode and platform without scripts", () =>
    Effect.gen(function* () {
      const act = "8102cd81-43a0-d0d7-bd59-47b8fe9bed1b";
      const path = `${fox}?platform=console&act=${act}`;
      const ranked = yield* get(path);
      assert.include(ranked.body, sampleMatchId(3));
      assert.notInclude(ranked.body, sampleMatchId(0));
      assert.include(ranked.body, `platform=console&amp;mode=unrated&amp;act=${act}#matches`);
      const filtered = yield* get(path + "&mode=unrated");
      assert.include(filtered.body, 'aria-current="page">Unrated');
      assert.include(filtered.body, 'name="mode" value="unrated"');
      assert.include(filtered.body, 'name="platform" value="console"');
      assert.include(filtered.body, 'method="get"');
      assert.include(filtered.body, "selected>V26 Act 5");
      assert.include(filtered.body, ">All acts<");
      assert.include(filtered.body, ">Lotus<");
      assert.notInclude(filtered.body, ">Ascent<");
      assert.notInclude(filtered.body, "<script");
      const cleared = yield* get(fox + "?mode=unrated&act=");
      assert.include(cleared.body, ">Ascent<");
      const empty = yield* get(fox + "?mode=unrated&act=4f0864e2-40af-28a4-de2c-0e9e64e75f23");
      assert.include(empty.body, "No matches for this act and mode on this page.");
      const older = yield* get(path + "&page=2");
      assert.include(older.body, "Newer");
      assert.notInclude(older.body, sampleMatchId(0));
      for (const query of ["act=oops", "act=" + samplePuuid(123), "page=2", "act=" + act + "&page=0"])
        assert.strictEqual((yield* get(fox + "?" + query)).status, 400);
    }),
  );
  it.effect("omits scores and outcomes for stored deathmatches", () =>
    Effect.gen(function* () {
      const page = yield* get(`${fox}?mode=deathmatch`);
      assert.notInclude(page.body, "RR after each ranked match");
      assert.include(page.body, "Results unavailable.");
      assert.notInclude(page.body, ">Result<");
      assert.include(page.body, ">Jett<");
    }),
  );
  it.effect("shows no ranking for console and asks the data source for none", () =>
    Effect.gen(function* () {
      const untouched = createStatsApi(async () => {
        throw new Error("no lookup expected");
      });
      const page = yield* get("/leaderboard/eu?platform=console", untouched);
      assert.strictEqual(page.status, 200);
      assert.include(page.body, "no console leaderboard");
      assert.notInclude(page.body, "<table");
      assert.notInclude(page.body, 'href="/players/');
      assert.include(page.body, 'href="/leaderboard/eu"');
    }),
  );
});

const search = (riotId: string) => get(`/search?riot-id=${encodeURIComponent(riotId)}`);

describe("search form", () => {
  it.effect("asks for the Riot ID in one required field", () =>
    Effect.gen(function* () {
      const { body } = yield* get("/");
      const input = body.match(/<input[^>]*>/g) ?? [];
      assert.strictEqual(input.length, 1);
      assert.include(input[0], 'name="riot-id"');
      assert.include(input[0], 'placeholder="name#tag"');
      assert.include(input[0], "required");
      assert.notInclude(body, "<select");
    }),
  );

  it.effect.each(["SampleFox#DEMO", "  SampleFox # demo "])("redirects %s", (riotId) =>
    Effect.gen(function* () {
      const response = yield* search(riotId);
      const location = fox;
      assert.strictEqual(response.headers.get("x-robots-tag"), "noindex");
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

  it.effect("keeps unknown players and service errors inline", () =>
    Effect.gen(function* () {
      const page = yield* search("Nobody#DEMO");
      assert.strictEqual(page.status, 404);
      assert.include(page.body, "Player not found");
      assert.include(page.body, 'value="Nobody#DEMO"');
      const busy = yield* get("/search?riot-id=Name%23TAG", failing({ _tag: "UpstreamBusy", retryAfterSeconds: 7 }));
      assert.strictEqual(busy.status, 503);
      assert.strictEqual(busy.headers.get("retry-after"), "7");
      assert.include(busy.body, "Reload in 7 seconds");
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

  it.effect(
    "runs SWR loading shell, 2-stage alarm rebuild, stale-while-revalidate, dedup, position jump and error paths",
    () =>
      Effect.gen(function* () {
        const { createSwrCoordinator } = yield* Effect.promise(() => import("../src/server/swr.ts"));
        const { renderRouteHtml } = yield* Effect.promise(() => import("../src/server/render-route.ts"));
        let clock = Date.now();
        let alarms = 0;
        const sql = createSqlite();
        const store = createStore(sql);
        const gateway = createGateway({ source: sampleSource, store, perMinute: 1000, now: () => clock });
        const backend = createBackend(gateway, () => clock);
        const swr = createSwrCoordinator({
          sql,
          store,
          backend,
          render: renderRouteHtml,
          scheduleAlarm: () => {
            alarms++;
          },
          now: () => clock,
        });
        const api = createStatsApi(
          (query) => backend.query(query, "v1"),
          (htmlKey, route, query) => swr.checkHtml(htmlKey, route, query, "v1"),
        );

        // 1. Never built -> returns bare self-refreshing loading shell (no-store, noindex) and schedules 1 alarm.
        const shell1 = yield* get(fox, api);
        assert.strictEqual(shell1.status, 200);
        assert.strictEqual(shell1.headers.get("cache-control"), "no-store");
        assert.strictEqual(shell1.headers.get("x-robots-tag"), "noindex");
        assert.include(shell1.body, '<meta http-equiv="refresh" content="2">');
        assert.include(shell1.body, "Fetching data, this page refreshes itself.");
        assert.strictEqual(alarms, 1);

        // 2. Concurrent / repeat visit while building is deduped (no extra alarm).
        const shell2 = yield* get(`${fox}?cb=1`, api);
        assert.include(shell2.body, "Fetching data, this page refreshes itself.");
        assert.strictEqual(alarms, 1);

        // 3. Alarm stage 1 (fetch) + stage 2 (render) builds and caches HTML.
        yield* Effect.promise(() => swr.runAlarm());
        assert.strictEqual(alarms, 2);
        yield* Effect.promise(() => swr.runAlarm());

        // 4. Fresh hit serves rendered HTML + ETag + 304.
        const fresh = yield* get(`${fox}?cb=2`, api);
        assert.strictEqual(fresh.status, 200);
        assert.include(fresh.body, "SampleFox");
        assert.isNotNull(fresh.headers.get("etag"));
        assert.notStrictEqual(fresh.headers.get("cache-control"), "no-store");
        const notModified = yield* get(`${fox}?cb=3`, api, "GET", fresh.headers.get("etag") ?? undefined);
        assert.strictEqual(notModified.status, 304);

        const filtered = yield* get(fox + "?act=8102cd81-43a0-d0d7-bd59-47b8fe9bed1b", api);
        assert.include(filtered.body, "Fetching data");
        yield* Effect.promise(() => swr.runAlarm());
        yield* Effect.promise(() => swr.runAlarm());

        // 5. Past freshUntil (within staleUntil) -> serves stale HTML immediately (no-store) + schedules background rebuild.
        clock += 10 * 60_000;
        const alarmsBeforeStale = alarms;
        const staleHit = yield* get(`${fox}?cb=4`, api);
        assert.strictEqual(staleHit.status, 200);
        assert.strictEqual(staleHit.headers.get("cache-control"), "no-store");
        assert.include(staleHit.body, "SampleFox");
        assert.strictEqual(alarms, alarmsBeforeStale + 1);
        // Finish background rebuild -> fresh again!
        yield* Effect.promise(() => swr.runAlarm());
        yield* Effect.promise(() => swr.runAlarm());
        const rebuilt = yield* get(`${fox}?cb=5`, api);
        assert.notStrictEqual(rebuilt.headers.get("cache-control"), "no-store");

        // 6. Past staleUntil -> falls back to loading shell again.
        clock += 2 * 86_400_000;
        const expired = yield* get(`${fox}?cb=6`, api);
        assert.include(expired.body, "Fetching data, this page refreshes itself.");
        yield* Effect.promise(() => swr.runAlarm());
        yield* Effect.promise(() => swr.runAlarm());

        // 7. Position jump reuses cached plain leaderboard HTML byte-for-byte.
        yield* get("/leaderboard/eu?page=2", api);
        yield* Effect.promise(() => swr.runAlarm());
        yield* Effect.promise(() => swr.runAlarm());
        const jumpedCached = yield* get("/leaderboard/eu?position=109", api);
        const jumpedFresh = yield* get("/leaderboard/eu?position=109", makeSampleApi());
        assert.strictEqual(jumpedCached.status, 200);
        assert.strictEqual(jumpedCached.body, jumpedFresh.body);
        assert.strictEqual(jumpedCached.headers.get("etag"), jumpedFresh.headers.get("etag"));

        // 8. Error path (404 NotFound) surfaces real 404 after alarm fetch instead of looping on shell.
        const missingPath = `/players/${samplePuuid(99)}`;
        const missingShell = yield* get(missingPath, api);
        assert.include(missingShell.body, "Fetching data, this page refreshes itself.");
        yield* Effect.promise(() => swr.runAlarm());
        const missing404 = yield* get(missingPath, api);
        assert.strictEqual(missing404.status, 404);
        assert.strictEqual(missing404.headers.get("cache-control"), "no-store");

        // 9. Burst of 3 distinct pages: processes at most ONE stage per alarm invocation and reschedules fairly without busy-looping.
        const burstPaths = ["/status/eu", "/leaderboard/na?page=1", `/matches/eu/${sampleMatchId(0)}`];
        for (const p of burstPaths) {
          const r = yield* get(p, api);
          assert.include(r.body, "Fetching data, this page refreshes itself.");
        }
        // 3 pages * 2 stages (fetch + render) = exactly 6 alarm invocations.
        for (let step = 0; step < 6; step++) {
          const ran = yield* Effect.promise(() => swr.runAlarm());
          assert.strictEqual(ran, true);
        }
        // 7th alarm does nothing (no busy-loop).
        assert.strictEqual(yield* Effect.promise(() => swr.runAlarm()), false);
        for (const p of burstPaths) {
          const r = yield* get(p, api);
          assert.strictEqual(r.status, 200);
          assert.notInclude(r.body, "Fetching data, this page refreshes itself.");
        }
      }),
  );

  it.effect("pre-renders static assets matching Worker output and handles /premier/search", () =>
    Effect.gen(function* () {
      const { mkdtempSync, readFileSync, rmSync } = yield* Effect.promise(() => import("node:fs"));
      const { tmpdir } = yield* Effect.promise(() => import("node:os"));
      const { join } = yield* Effect.promise(() => import("node:path"));
      const { buildAssets } = yield* Effect.promise(() => import("../scripts/build-assets.ts"));
      const dir = mkdtempSync(join(tmpdir(), "vs-assets-"));
      try {
        const rev = "a".repeat(40);
        buildAssets(dir, rev);
        assert.strictEqual(readFileSync(join(dir, "index.html"), "utf8"), (yield* get("/")).body);
        assert.strictEqual(
          readFileSync(join(dir, "about.html"), "utf8"),
          (yield* get("/about", sample, "GET", undefined, rev)).body,
        );
        assert.strictEqual(readFileSync(join(dir, "premier.html"), "utf8"), (yield* get("/premier")).body);
        assert.strictEqual(readFileSync(join(dir, "robots.txt"), "utf8"), (yield* get("/robots.txt")).body);
        const headers = readFileSync(join(dir, "_headers"), "utf8");
        assert.include(headers, (yield* get("/")).headers.get("content-security-policy")!);
        assert.include(headers, "Cache-Control: public, max-age=86400");
        const submit = yield* get("/premier/search?region=eu&name=Team+Name&tag=%23ABC");
        assert.strictEqual(submit.status, 303);
        assert.strictEqual(submit.headers.get("location"), "/premier/eu/Team%20Name/ABC");
        assert.strictEqual((yield* get("/premier/search?region=eu&name=..&tag=ABC")).status, 400);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }),
  );
});
