/** Maps a request to a page and its response: status, cache and security headers. */
import { Effect } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { REGIONS, type StatsError } from "../shared/api.ts";
import { errorBody } from "./backend.ts";
import { aboutPage } from "./pages/about.ts";
import { leaderboardPath, platformOf } from "./pages/format.ts";
import { homePage, search } from "./pages/home.ts";
import { NO_STORE, type Page, renderDocument, STYLE } from "./pages/layout.ts";
import { consoleLeaderboardPage, leaderboardPage } from "./pages/leaderboard.ts";
import { matchPage } from "./pages/match.ts";
import { profilePage } from "./pages/profile.ts";
import { premierSearch, premierPage, premierForm } from "./pages/premier.ts";
import { servicePage } from "./pages/service.ts";
import { playerPage } from "./pages/player.ts";
import { crashedPage, errorPage, methodNotAllowedPage, notFoundPage } from "./pages/status.ts";
import { BOARD_SIZE, LEADERBOARD_PAGE_SIZE } from "./resource.ts";
import { StatsApi } from "./stats-api.ts";

const encoder = new TextEncoder();
let styleHash: Promise<string> | undefined;
const hashStyle = () =>
  (styleHash ??= crypto.subtle
    .digest("SHA-256", encoder.encode(STYLE))
    .then((digest) => btoa(String.fromCharCode(...new Uint8Array(digest)))));

const ROBOTS = `User-agent: *
Disallow: /players/
Disallow: /matches/
Disallow: /leaderboard
Disallow: /search
Disallow: /premier/
Disallow: /premier?
Disallow: /status/
`;
const ROBOTS_CACHE = "public, max-age=86400";

/** Weak, because the edge may re-encode the body. */
const entityTag = (body: string) =>
  Effect.promise(async () => {
    const digest = await crypto.subtle.digest("SHA-256", encoder.encode(body));
    const hex = Array.from(new Uint8Array(digest, 0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `W/"${hex}"`;
  });

/** `If-None-Match` uses the weak comparison: the `W/` prefix is ignored (RFC 9110 §13.1.2). */
const matchesTag = (ifNoneMatch: string, etag: string): boolean => {
  if (ifNoneMatch.trim() === "*") return true;
  const opaque = etag.slice(2);
  return (ifNoneMatch.match(/(?:W\/)?"[^"]*"/g) ?? []).some((tag) => tag.replace(/^W\//, "") === opaque);
};

let cachedSecurityHeaders: Readonly<Record<string, string>> | undefined;
const securityHeaders: Effect.Effect<Readonly<Record<string, string>>> = Effect.suspend(() =>
  cachedSecurityHeaders !== undefined
    ? Effect.succeed(cachedSecurityHeaders)
    : Effect.map(Effect.promise(hashStyle), (hash) => {
        cachedSecurityHeaders = {
          "content-security-policy": `default-src 'none'; style-src 'sha256-${hash}'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
          "referrer-policy": "same-origin",
          "permissions-policy": "camera=(), geolocation=(), microphone=()",
          "strict-transport-security": "max-age=31536000",
          "cross-origin-opener-policy": "same-origin",
          "cross-origin-resource-policy": "same-origin",
        };
        return cachedSecurityHeaders;
      }),
);

const decodeSegment = (segment: string): string => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return "";
  }
};

const resolve = (url: URL, revision?: string) =>
  Effect.gen(function* () {
    const parts = url.pathname.split("/").slice(1).map(decodeSegment);
    const [kind = "", region = "", first = ""] = parts;
    const platform = url.searchParams.get("platform") ?? "pc";

    if (url.pathname === "/") return homePage();
    if (url.pathname === "/about") return aboutPage(revision);
    if (url.pathname === "/search") return yield* search(url.searchParams);
    if (url.pathname === "/leaderboard") return { location: leaderboardPath("eu") };

    const isRegion = (REGIONS as ReadonlyArray<string>).includes(region);
    if (kind === "leaderboard" && parts.length === 2 && platform === "console" && isRegion) {
      return consoleLeaderboardPage(region);
    }

    if (url.pathname === "/premier") return premierSearch(url.searchParams);
    const api = yield* StatsApi;
    if (kind === "status" && parts.length === 2) return servicePage(region, yield* api.status(region));
    if (kind === "premier" && parts.length === 4) {
      const tag = parts[3]!;
      return yield* api.premier({ region, name: first, tag }).pipe(
        Effect.map((read) => premierPage(region, read)),
        Effect.catchTag("NotFound", () => Effect.succeed(premierForm(first, tag, region, 404))),
      );
    }
    if (kind === "players" && parts.length === 3 && (first === "mastery" || first === "accolades")) {
      return profilePage(
        yield* api.profile({ kind: first, puuid: region, ...(url.searchParams.has("platform") ? { platform } : {}) }),
      );
    }
    if (kind === "players" && parts.length === 2) {
      const read = yield* api.player({
        puuid: parts[1]!,
        ...(url.searchParams.has("platform") ? { platform } : {}),
        mode: url.searchParams.get("mode") ?? "competitive",
      });
      return playerPage(read);
    }
    if (kind === "matches" && parts.length === 3) {
      return matchPage(region, yield* api.match({ region, matchId: first }));
    }
    if (kind === "leaderboard" && parts.length === 2) {
      const raw = url.searchParams.get("position");
      const position = raw ? Number(raw) : undefined;
      if (raw && (!/^[1-9]\d{0,4}$/.test(raw) || Number(raw) > BOARD_SIZE))
        return errorPage({ _tag: "InvalidRequest", message: "choose a position from 1 to 15,000" });
      const act = url.searchParams.get("act") || undefined;
      const page =
        position === undefined
          ? Number(url.searchParams.get("page") ?? "1")
          : Math.ceil(position / LEADERBOARD_PAGE_SIZE);
      const read = yield* api.leaderboard({ region, page, platform, ...(act ? { act } : {}) });
      return leaderboardPage(region, platformOf(platform), read, act, position);
    }
    return notFoundPage();
  });

interface Reply {
  readonly status: number;
  readonly contentType: string;
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** Cacheable 200s get an entity tag and answer a matching `If-None-Match` with 304. */
const send = ({ status, contentType, body, headers }: Reply, ifNoneMatch: string | undefined) =>
  Effect.gen(function* () {
    const all = { ...(yield* securityHeaders), ...headers };
    if (status !== 200 || headers["cache-control"] === NO_STORE) {
      return HttpServerResponse.text(body, { status, contentType, headers: all });
    }
    const etag = yield* entityTag(body);
    if (ifNoneMatch !== undefined && matchesTag(ifNoneMatch, etag)) {
      return HttpServerResponse.empty({ status: 304, headers: { ...all, etag } });
    }
    return HttpServerResponse.text(body, { status, contentType, headers: { ...all, etag } });
  });

const render = (page: Page, extra: Readonly<Record<string, string>>) =>
  Effect.map(renderDocument(page), (body): Reply => ({
    status: page.status,
    contentType: "text/html; charset=utf-8",
    body,
    headers: { ...extra, "cache-control": page.cacheControl, ...page.headers },
  }));

export const handle = (method: string, url: URL, ifNoneMatch?: string, revision?: string) =>
  Effect.gen(function* () {
    // Keep lookups and live service reports out of search indexes.
    const extra: Record<string, string> = /^\/(?:players\/|matches\/|premier(?:\/|$)|status\/|search$)/.test(
      url.pathname,
    )
      ? { "x-robots-tag": "noindex" }
      : {};
    if (method !== "GET" && method !== "HEAD") {
      return yield* send(yield* render(methodNotAllowedPage(), extra), undefined);
    }
    if (url.pathname === "/robots.txt") {
      const robots = { status: 200, contentType: "text/plain; charset=utf-8", body: ROBOTS };
      return yield* send({ ...robots, headers: { "cache-control": ROBOTS_CACHE } }, ifNoneMatch);
    }
    const found = yield* resolve(url, revision).pipe(
      Effect.catch((error: StatsError) => Effect.succeed(errorPage(errorBody(error)))),
      // A bug must still answer with our headers: without Cache-Control the edge would guess a lifetime.
      Effect.catchDefect((defect) => Effect.as(Effect.logError(defect), crashedPage())),
    );
    if (!("location" in found)) return yield* send(yield* render(found, extra), ifNoneMatch);
    return HttpServerResponse.empty({
      status: 303,
      headers: { ...(yield* securityHeaders), ...extra, location: found.location, "cache-control": NO_STORE },
    });
  });
