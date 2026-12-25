/** Maps a request to a page and its response: status, cache and security headers. */
import { Effect } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type { StatsError } from "../shared/api.ts";
import { errorBody } from "./backend.ts";
import { aboutPage } from "./pages/about.ts";
import { leaderboardPath, platformOf } from "./pages/format.ts";
import { homePage, search } from "./pages/home.ts";
import { NO_STORE, type Page, renderDocument, STYLE } from "./pages/layout.ts";
import { leaderboardPage } from "./pages/leaderboard.ts";
import { matchPage } from "./pages/match.ts";
import { playerPage } from "./pages/player.ts";
import { errorPage, methodNotAllowedPage, notFoundPage } from "./pages/status.ts";
import { StatsApi } from "./stats-api.ts";

let styleHash: Promise<string> | undefined;
const hashStyle = () =>
  (styleHash ??= crypto.subtle
    .digest("SHA-256", new TextEncoder().encode(STYLE))
    .then((digest) => btoa(String.fromCharCode(...new Uint8Array(digest)))));

const securityHeaders = Effect.map(Effect.promise(hashStyle), (hash): Record<string, string> => ({
  "content-security-policy": `default-src 'none'; style-src 'sha256-${hash}'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "same-origin",
  "permissions-policy": "camera=(), geolocation=(), microphone=()",
  "strict-transport-security": "max-age=31536000",
}));

const decodeSegment = (segment: string): string => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return "";
  }
};

const resolve = (url: URL) =>
  Effect.gen(function* () {
    const parts = url.pathname.split("/").slice(1).map(decodeSegment);
    const [kind = "", region = "", first = "", second = ""] = parts;
    const platform = url.searchParams.get("platform") ?? "pc";

    if (url.pathname === "/") return homePage();
    if (url.pathname === "/about") return aboutPage();
    if (url.pathname === "/search") return search(url.searchParams);
    if (url.pathname === "/leaderboard") return { location: leaderboardPath("eu") };

    const api = yield* StatsApi;
    if (kind === "players" && parts.length === 4) {
      const read = yield* api.player({ region, name: first, tag: second, platform });
      return playerPage(region, platformOf(platform), read);
    }
    if (kind === "matches" && parts.length === 3) {
      return matchPage(region, yield* api.match({ region, matchId: first }));
    }
    if (kind === "leaderboard" && parts.length === 2) {
      const page = Number(url.searchParams.get("page") ?? "1");
      const read = yield* api.leaderboard({ region, page, platform });
      return leaderboardPage(region, platformOf(platform), read);
    }
    return notFoundPage();
  });

const respond = (page: Page) =>
  Effect.gen(function* () {
    const html = yield* renderDocument(page);
    return HttpServerResponse.text(html, {
      status: page.status,
      contentType: "text/html; charset=utf-8",
      headers: { ...(yield* securityHeaders), "cache-control": page.cacheControl, ...page.headers },
    });
  });

export const handle = (method: string, url: URL) =>
  Effect.gen(function* () {
    if (method !== "GET" && method !== "HEAD") return yield* respond(methodNotAllowedPage());
    const found = yield* resolve(url).pipe(
      Effect.catch((error: StatsError) => Effect.succeed(errorPage(errorBody(error)))),
    );
    if (!("location" in found)) return yield* respond(found);
    return HttpServerResponse.empty({
      status: 303,
      headers: { ...(yield* securityHeaders), location: found.location, "cache-control": NO_STORE },
    });
  });
