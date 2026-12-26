/** Maps a request to a page and its response: status, cache and security headers. */
import { Effect } from "effect";
import { type CachedHtml, type LeaderboardPage, NotFound, type Query, type Read, REGIONS } from "../shared/api.ts";
import { errorBody, isStatsError } from "./backend.ts";
import { leaderboardPath, platformOf } from "./pages/format.ts";
import { NO_STORE, type Page, renderDocument } from "./pages/layout.ts";
import { BOARD_SIZE, LEADERBOARD_PAGE_SIZE } from "./resource.ts";
import type { StatsApi } from "./stats-api.ts";

const encoder = new TextEncoder();
/** Precomputed SHA-256 of `STYLE` (verified by test/pages.test.ts) so cold isolates skip WebCrypto on headers. */
const STYLE_HASH = "2q5ciNdJbKJSehy+nIwcgcF9lsF5p+VZ82gvkgKDSy4=";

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
const entityTag = async (body: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(body));
  const bytes = new Uint8Array(digest, 0, 16);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) hex += bytes[i]!.toString(16).padStart(2, "0");
  return `W/"${hex}"`;
};

let robotsTag: Promise<string> | undefined;

/** `If-None-Match` uses the weak comparison: the `W/` prefix is ignored (RFC 9110 §13.1.2). */
const matchesTag = (ifNoneMatch: string, etag: string): boolean => {
  if (ifNoneMatch.trim() === "*") return true;
  const opaque = etag.slice(2);
  return (ifNoneMatch.match(/(?:W\/)?"[^"]*"/g) ?? []).some((tag) => tag.replace(/^W\//, "") === opaque);
};

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy": `default-src 'none'; style-src 'sha256-${STYLE_HASH}'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "same-origin",
  "permissions-policy": "camera=(), geolocation=(), microphone=()",
  "strict-transport-security": "max-age=31536000",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
};

const decodeSegment = (segment: string): string => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return "";
  }
};

type Resolved =
  | Page
  | { readonly location: string }
  | { readonly cached: CachedHtml }
  | { readonly page: Page; readonly htmlKey: string; readonly freshUntil?: number };

const fetchOrCached = async <A>(
  api: StatsApi,
  query: Query,
  htmlKey: string,
  fallback: () => Promise<Read<A>>,
  build: (read: Read<A>) => Promise<Page>,
): Promise<Resolved> => {
  if (api.queryOrHtml) {
    const res = await api.queryOrHtml<A>(query, htmlKey);
    if ("cached" in res) return { cached: res.cached };
    const page = await build(res.read);
    return {
      page,
      htmlKey,
      ...(res.read.meta.freshUntil !== undefined ? { freshUntil: res.read.meta.freshUntil } : {}),
    };
  }
  const read = await fallback();
  return build(read);
};

const resolve = async (url: URL, api: StatsApi, revision?: string): Promise<Resolved> => {
  const parts = url.pathname.split("/").slice(1).map(decodeSegment);
  const [kind = "", region = "", first = ""] = parts;
  const platform = url.searchParams.get("platform") ?? "pc";
  const rev = revision ? revision.slice(0, 12) : "";

  if (url.pathname === "/") return (await import("./pages/home.ts")).homePage();
  if (url.pathname === "/about") return (await import("./pages/about.ts")).aboutPage(revision);
  if (url.pathname === "/search") return (await import("./pages/home.ts")).search(url.searchParams, api);
  if (url.pathname === "/leaderboard") return { location: leaderboardPath("eu") };

  const isRegion = (REGIONS as ReadonlyArray<string>).includes(region);
  if (kind === "leaderboard" && parts.length === 2 && platform === "console" && isRegion) {
    return (await import("./pages/leaderboard.ts")).consoleLeaderboardPage(region);
  }

  if (url.pathname === "/premier") return (await import("./pages/premier.ts")).premierSearch(url.searchParams);
  if (kind === "status" && parts.length === 2) {
    return fetchOrCached(
      api,
      { kind: "status", region },
      `html:${rev}:status/${region}`,
      () => api.status(region),
      async (read) => (await import("./pages/service.ts")).servicePage(region, read),
    );
  }
  if (kind === "premier" && parts.length === 4) {
    const tag = parts[3]!;
    try {
      return await fetchOrCached(
        api,
        { kind: "premier", region, name: first, tag },
        `html:${rev}:premier/${region}/${encodeURIComponent(first.toLowerCase())}/${encodeURIComponent(tag.toLowerCase())}`,
        () => api.premier({ region, name: first, tag }),
        async (read) => (await import("./pages/premier.ts")).premierPage(region, read),
      );
    } catch (error) {
      if (error instanceof NotFound) return (await import("./pages/premier.ts")).premierForm(first, tag, region, 404);
      throw error;
    }
  }
  if (kind === "players" && parts.length === 3 && (first === "mastery" || first === "accolades")) {
    const hasPlatform = url.searchParams.has("platform");
    const query = { kind: first, puuid: region, ...(hasPlatform ? { platform } : {}) } as const;
    return fetchOrCached(
      api,
      query,
      `html:${rev}:profile/${first}/${region.toLowerCase()}/${hasPlatform ? platform : "default"}`,
      () => api.profile(query),
      async (read) => (await import("./pages/profile.ts")).profilePage(read),
    );
  }
  if (kind === "players" && parts.length === 2) {
    const hasPlatform = url.searchParams.has("platform");
    const mode = url.searchParams.get("mode") ?? "competitive";
    const query = { kind: "player", puuid: parts[1]!, ...(hasPlatform ? { platform } : {}), mode } as const;
    return fetchOrCached(
      api,
      query,
      `html:${rev}:player/${parts[1]!.toLowerCase()}/${hasPlatform ? platform : "default"}/${mode}`,
      () => api.player(query),
      async (read) => (await import("./pages/player.ts")).playerPage(read),
    );
  }
  if (kind === "matches" && parts.length === 3) {
    return fetchOrCached(
      api,
      { kind: "match", region, matchId: first },
      `html:${rev}:match/${region}/${first.toLowerCase()}`,
      () => api.match({ region, matchId: first }),
      async (read) => (await import("./pages/match.ts")).matchPage(region, read),
    );
  }
  if (kind === "leaderboard" && parts.length === 2) {
    const raw = url.searchParams.get("position");
    const position = raw ? Number(raw) : undefined;
    if (raw && (!/^[1-9]\d{0,4}$/.test(raw) || Number(raw) > BOARD_SIZE)) {
      return (await import("./pages/status.ts")).errorPage({
        _tag: "InvalidRequest",
        message: "choose a position from 1 to 15,000",
      });
    }
    const act = url.searchParams.get("act") || undefined;
    const page =
      position === undefined
        ? Number(url.searchParams.get("page") ?? "1")
        : Math.ceil(position / LEADERBOARD_PAGE_SIZE);
    const query = { kind: "leaderboard", region, page, platform, ...(act ? { act } : {}) } as const;
    const baseKey = `html:${rev}:board/${region}/${platform}/${act ?? "current"}/${page}/`;
    if (position !== undefined && api.queryOrHtml) {
      // Reuse the cached plain leaderboard page HTML for position jumps instead of re-rendering 900+ VNodes.
      const res = await api.queryOrHtml<LeaderboardPage>(query, baseKey);
      if ("cached" in res) {
        const patched = patchPositionHtml(res.cached.html, position);
        if (patched !== null) {
          const etag = await entityTag(patched);
          return { cached: { ...res.cached, html: patched, etag } };
        }
        // Position not on this page (400): fall through to full render from data.
        const { leaderboardPage } = await import("./pages/leaderboard.ts");
        return leaderboardPage(region, platformOf(platform), await api.leaderboard(query), act, position);
      }
      const { leaderboardPage } = await import("./pages/leaderboard.ts");
      return leaderboardPage(region, platformOf(platform), res.read, act, position);
    }
    return fetchOrCached(
      api,
      query,
      `${baseKey}${position ?? ""}`,
      () => api.leaderboard(query),
      async (read) =>
        (await import("./pages/leaderboard.ts")).leaderboardPage(region, platformOf(platform), read, act, position),
    );
  }
  return (await import("./pages/status.ts")).notFoundPage();
};

interface Reply {
  readonly status: number;
  readonly contentType: string;
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly etag?: Promise<string>;
}

/** Patch a cached plain leaderboard page for a `?position=N` jump without re-rendering 900+ VNodes. */
export const patchPositionHtml = (html: string, position: number): string | null => {
  const rowNeedle = `<tr><td class="n">${position}</td>`;
  const rowIdx = html.indexOf(rowNeedle);
  if (rowIdx < 0) return null;
  const inputNeedle = 'autocomplete="off" value>';
  const inputIdx = html.indexOf(inputNeedle);
  if (inputIdx < 0) return null;
  return (
    html.slice(0, inputIdx) +
    `autocomplete="off" value="${position}">` +
    html.slice(inputIdx + inputNeedle.length, rowIdx) +
    `<tr id="position" aria-current="true"><td class="n">${position}</td>` +
    html.slice(rowIdx + rowNeedle.length)
  );
};

/** Cacheable 200s get an entity tag and answer a matching `If-None-Match` with 304. */
const send = async (
  { status, contentType, body, headers, etag: precomputed }: Reply,
  ifNoneMatch?: string,
  onCache?: (etag: string) => void,
) => {
  const all: Record<string, string> = { ...SECURITY_HEADERS, ...headers, "content-type": contentType };
  if (status !== 200 || headers["cache-control"] === NO_STORE) {
    return new Response(body, { status, headers: all });
  }
  const etag = await (precomputed ?? entityTag(body));
  onCache?.(etag);
  if (ifNoneMatch !== undefined && matchesTag(ifNoneMatch, etag)) {
    delete all["content-type"];
    return new Response(null, { status: 304, headers: { ...all, etag } });
  }
  return new Response(body, { status, headers: { ...all, etag } });
};

const sendCached = (cached: CachedHtml, extra: Readonly<Record<string, string>>, ifNoneMatch?: string) => {
  const all: Record<string, string> = {
    ...SECURITY_HEADERS,
    ...extra,
    ...cached.headers,
    "cache-control": cached.cacheControl,
    etag: cached.etag,
  };
  if (ifNoneMatch !== undefined && matchesTag(ifNoneMatch, cached.etag)) {
    return new Response(null, { status: 304, headers: all });
  }
  return new Response(cached.html, { status: 200, headers: { ...all, "content-type": "text/html; charset=utf-8" } });
};

const render = (page: Page, extra: Readonly<Record<string, string>>): Reply => ({
  status: page.status,
  contentType: "text/html; charset=utf-8",
  body: Effect.runSync(renderDocument(page)),
  headers: { ...extra, "cache-control": page.cacheControl, ...page.headers },
});

export const handle = async (
  method: string,
  url: URL,
  api: StatsApi,
  ifNoneMatch?: string,
  revision?: string,
): Promise<Response> => {
  // Keep lookups and live service reports out of search indexes.
  const extra: Record<string, string> = /^\/(?:players\/|matches\/|premier(?:\/|$)|status\/|search$)/.test(url.pathname)
    ? { "x-robots-tag": "noindex" }
    : {};
  if (method !== "GET" && method !== "HEAD") {
    return send(render((await import("./pages/status.ts")).methodNotAllowedPage(), extra), undefined);
  }
  if (url.pathname === "/robots.txt") {
    robotsTag ??= entityTag(ROBOTS);
    return send(
      {
        status: 200,
        contentType: "text/plain; charset=utf-8",
        body: ROBOTS,
        headers: { "cache-control": ROBOTS_CACHE },
        etag: robotsTag,
      },
      ifNoneMatch,
    );
  }
  let found: Resolved;
  try {
    found = await resolve(url, api, revision);
  } catch (error) {
    const statusPages = await import("./pages/status.ts");
    if (isStatsError(error)) {
      found = statusPages.errorPage(errorBody(error));
    } else {
      console.error(error);
      found = statusPages.crashedPage();
    }
  }
  if ("location" in found) {
    return new Response(null, {
      status: 303,
      headers: { ...SECURITY_HEADERS, ...extra, location: found.location, "cache-control": NO_STORE },
    });
  }
  if ("cached" in found) return sendCached(found.cached, extra, ifNoneMatch);
  const page = "page" in found ? found.page : found;
  const reply = render(page, extra);
  const cacheEntry =
    "page" in found && found.freshUntil !== undefined && page.status === 200 && page.cacheControl !== NO_STORE
      ? { htmlKey: found.htmlKey, freshUntil: found.freshUntil }
      : undefined;
  return send(
    reply,
    ifNoneMatch,
    cacheEntry
      ? (etag) => {
          api.putHtml?.(
            cacheEntry.htmlKey,
            { html: reply.body, etag, cacheControl: page.cacheControl, headers: page.headers ?? {} },
            cacheEntry.freshUntil,
          );
        }
      : undefined,
  );
};
