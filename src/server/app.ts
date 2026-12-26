/** Maps a request to a page and its response: status, cache and security headers. */
import {
  type CachedHtml,
  type ErrorBody,
  isPuuid,
  isRiotName,
  isRiotTag,
  NotFound,
  type Query,
  type Read,
  REGIONS,
  type RouteDescriptor,
} from "../shared/api.ts";
import { errorBody, isStatsError } from "./backend.ts";
import { leaderboardPath, platformOf, playerPath, REGION_NAMES } from "./pages/format.ts";
import type { Page } from "./pages/layout.ts";
import {
  homeErrorHtml,
  LOADING_HTML,
  NAME_POLL_SCRIPT_HASH,
  NO_STORE,
  premierErrorHtml,
  type StaticReply,
  statusPageHtml,
  STYLE_HASH,
} from "./pages/shell.ts";
import { BOARD_SIZE, LEADERBOARD_PAGE_SIZE } from "./resource.ts";
import type { StatsApi } from "./stats-api.ts";

const encoder = new TextEncoder();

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
  "content-security-policy": `default-src 'none'; style-src 'sha256-${STYLE_HASH}'; script-src 'sha256-${NAME_POLL_SCRIPT_HASH}'; connect-src 'self'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "same-origin",
  "permissions-policy": "camera=(), geolocation=(), microphone=()",
  "strict-transport-security": "max-age=31536000",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
};

const waitText = (seconds: number): string => (seconds === 1 ? "1 second" : `${seconds} seconds`);

const sectionMessage = (error: ErrorBody): string => {
  switch (error._tag) {
    case "NotFound":
      return "There is no data here for this player.";
    case "RateLimited":
    case "UpstreamBusy":
      return `The request limit is used up. Reload in ${waitText(error.retryAfterSeconds)}.`;
    case "UpstreamError":
      return "The data source did not answer properly. Reload in a moment.";
    case "InvalidRequest":
      return "This could not be requested.";
  }
};

const staticError = (error: ErrorBody): StaticReply => {
  switch (error._tag) {
    case "NotFound":
      return statusPageHtml(404, "Not found", "Nothing matches this address. Check the address, then search again.");
    case "RateLimited":
      return statusPageHtml(429, "Too many requests", sectionMessage(error), {
        "retry-after": String(error.retryAfterSeconds),
      });
    case "UpstreamBusy":
      return statusPageHtml(503, "Data source busy", sectionMessage(error), {
        "retry-after": String(error.retryAfterSeconds),
      });
    case "UpstreamError":
      return statusPageHtml(
        502,
        "Data source unavailable",
        error.message.startsWith("Account ") ? error.message : sectionMessage(error),
      );
    case "InvalidRequest":
      return statusPageHtml(400, "Invalid request", `The address has a problem: ${error.message}.`);
  }
};

const parseRiotId = (value: string): { readonly name: string; readonly tag: string } | string => {
  const hash = value.lastIndexOf("#");
  if (hash < 0) return "Add the tag after a #, like name#tag.";
  const name = value.slice(0, hash).trim();
  const tag = value.slice(hash + 1).trim();
  if (!isRiotName(name)) return "Before the #, enter a name of 1 to 32 characters without / # or ?.";
  if (!isRiotTag(tag)) return "After the #, enter a tag of 1 to 8 letters or digits.";
  return { name, tag };
};

const handleSearch = async (params: URLSearchParams, api: StatsApi): Promise<Resolved> => {
  const value = (params.get("riot-id") ?? "").trim();
  const parsed = parseRiotId(value);
  if (typeof parsed === "string") return { staticReply: homeErrorHtml(value, parsed) };
  try {
    const { data } = await api.account(parsed);
    return { location: playerPath(data.puuid) };
  } catch (error) {
    if (!isStatsError(error)) throw error;
    const body = errorBody(error);
    const err = staticError(body);
    const message = body._tag === "NotFound" ? "Player not found. Check the name and tag." : sectionMessage(body);
    return { staticReply: homeErrorHtml(value, message, err.status, err.headers) };
  }
};

const handlePremierSearch = async (params: URLSearchParams): Promise<Resolved> => {
  if (!params.size) return (await import("./pages/premier.ts")).premierForm();
  const name = params.get("name")?.trim() ?? "";
  const tag = params.get("tag")?.trim().replace(/^#/, "") ?? "";
  const region = params.get("region") ?? "";
  if (!isRiotName(name) || !isRiotTag(tag) || !Object.hasOwn(REGION_NAMES, region)) {
    return { staticReply: premierErrorHtml(name.slice(0, 64), tag.slice(0, 16), region, 400) };
  }
  return { location: `/premier/${region}/${encodeURIComponent(name)}/${encodeURIComponent(tag)}` };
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
  | { readonly loading: true }
  | { readonly staticReply: StaticReply }
  | { readonly cached: CachedHtml; readonly cacheable: boolean };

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

const swrOrDirect = async <A>(
  api: StatsApi,
  htmlKey: string,
  route: RouteDescriptor,
  query: Query,
  fallback: () => Promise<Read<A>>,
  build: (read: Read<A>) => Promise<Page>,
): Promise<Resolved> => {
  if (api.checkHtml) {
    const res = await api.checkHtml(htmlKey, route, query);
    if (res.state === "building") return { loading: true };
    return { cached: res.cached, cacheable: res.state === "fresh" };
  }
  return build(await fallback());
};

const resolve = async (url: URL, api: StatsApi, revision?: string): Promise<Resolved> => {
  const parts = url.pathname.split("/").slice(1).map(decodeSegment);
  const [kind = "", region = "", first = ""] = parts;
  const platform = url.searchParams.get("platform") ?? "pc";
  const rev = revision ? revision.slice(0, 12) : "";

  if (url.pathname === "/") return (await import("./pages/home.ts")).homePage();
  if (url.pathname === "/about") return (await import("./pages/about.ts")).aboutPage(revision);
  if (url.pathname === "/search") return handleSearch(url.searchParams, api);
  if (url.pathname === "/leaderboard") return { location: leaderboardPath("eu") };

  const isRegion = (REGIONS as ReadonlyArray<string>).includes(region);
  if (kind === "leaderboard" && parts.length === 2 && platform === "console" && isRegion) {
    return (await import("./pages/leaderboard.ts")).consoleLeaderboardPage(region);
  }

  if (url.pathname === "/premier" || url.pathname === "/premier/search") return handlePremierSearch(url.searchParams);
  if (kind === "status" && parts.length === 2) {
    return swrOrDirect(
      api,
      `html:${rev}:status/${region}`,
      { kind: "status", region },
      { kind: "status", region },
      () => api.status(region),
      async (read) => (await import("./pages/service.ts")).servicePage(region, read),
    );
  }
  if (kind === "premier" && parts.length === 4) {
    const tag = parts[3]!;
    try {
      return await swrOrDirect(
        api,
        `html:${rev}:premier/${region}/${encodeURIComponent(first.toLowerCase())}/${encodeURIComponent(tag.toLowerCase())}`,
        { kind: "premier", region, name: first, tag },
        { kind: "premier", region, name: first, tag },
        () => api.premier({ region, name: first, tag }),
        async (read) => (await import("./pages/premier.ts")).premierPage(region, read),
      );
    } catch (error) {
      if (error instanceof NotFound) return { staticReply: premierErrorHtml(first, tag, region, 404) };
      throw error;
    }
  }
  if (kind === "players" && parts.length === 3 && first === "names") {
    const puuid = parts[1]!.toLowerCase();
    if (!isPuuid(puuid)) {
      return { staticReply: staticError({ _tag: "InvalidRequest", message: "invalid player ID" }) };
    }
    const rawRegion = url.searchParams.get("region")?.toLowerCase();
    const validRegion =
      rawRegion && (REGIONS as ReadonlyArray<string>).includes(rawRegion)
        ? (rawRegion as (typeof REGIONS)[number])
        : undefined;
    const history = api.nameHistory
      ? await api.nameHistory(puuid, validRegion)
      : { status: "empty" as const, segments: [], checked: 0, total: 0, updatedAt: 0 };
    const { renderNameHistoryFragment } = await import("./pages/player.ts");
    return {
      staticReply: {
        status: 200,
        body: renderNameHistoryFragment(puuid, history, validRegion),
        headers: { "x-robots-tag": "noindex" },
      },
    };
  }
  if (kind === "players" && parts.length === 3 && (first === "mastery" || first === "accolades")) {
    const hasPlatform = url.searchParams.has("platform");
    const query = { kind: first, puuid: region, ...(hasPlatform ? { platform } : {}) } as const;
    return swrOrDirect(
      api,
      `html:${rev}:profile/${first}/${region.toLowerCase()}/${hasPlatform ? platform : "default"}`,
      { kind: "profile" },
      query,
      () => api.profile(query),
      async (read) => (await import("./pages/profile.ts")).profilePage(read),
    );
  }
  if (kind === "players" && parts.length === 2) {
    const hasPlatform = url.searchParams.has("platform");
    const mode = url.searchParams.get("mode") ?? "competitive";
    const act = url.searchParams.get("act")?.toLowerCase();
    const page = Number(url.searchParams.get("page") ?? "1");
    const query = {
      kind: "player",
      puuid: parts[1]!,
      ...(hasPlatform ? { platform } : {}),
      mode,
      ...(act ? { act } : {}),
      page,
    } as const;
    return swrOrDirect(
      api,
      `html:${rev}:player/${parts[1]!.toLowerCase()}/${hasPlatform ? platform : "default"}/${encodeURIComponent(mode)}/${encodeURIComponent(act ?? "")}/${page}`,
      { kind: "player" },
      query,
      () => api.player(query),
      async (read) => (await import("./pages/player.ts")).playerPage(read),
    );
  }
  if (kind === "matches" && parts.length === 3) {
    return swrOrDirect(
      api,
      `html:${rev}:match/${region}/${first.toLowerCase()}`,
      { kind: "match", region },
      { kind: "match", region, matchId: first },
      () => api.match({ region, matchId: first }),
      async (read) => (await import("./pages/match.ts")).matchPage(region, read),
    );
  }
  if (kind === "leaderboard" && parts.length === 2) {
    const raw = url.searchParams.get("position");
    const position = raw ? Number(raw) : undefined;
    if (raw && (!/^[1-9]\d{0,4}$/.test(raw) || Number(raw) > BOARD_SIZE)) {
      return { staticReply: staticError({ _tag: "InvalidRequest", message: "choose a position from 1 to 15,000" }) };
    }
    const act = url.searchParams.get("act") || undefined;
    const page =
      position === undefined
        ? Number(url.searchParams.get("page") ?? "1")
        : Math.ceil(position / LEADERBOARD_PAGE_SIZE);
    const query = { kind: "leaderboard", region, page, platform, ...(act ? { act } : {}) } as const;
    const baseKey = `html:${rev}:board/${region}/${platform}/${act ?? "current"}/${page}/`;
    const baseRoute: RouteDescriptor = { kind: "leaderboard", region, platform, ...(act ? { act } : {}) };
    if (api.checkHtml) {
      const res = await api.checkHtml(baseKey, baseRoute, query);
      if (res.state === "building") return { loading: true };
      if (position !== undefined) {
        const patched = patchPositionHtml(res.cached.html, position);
        if (patched !== null) {
          const etag = res.state === "fresh" ? await entityTag(patched) : "";
          return { cached: { ...res.cached, html: patched, etag }, cacheable: res.state === "fresh" };
        }
        // Position not on this page (400): render exact out-of-range error page.
        const { leaderboardPage } = await import("./pages/leaderboard.ts");
        return leaderboardPage(region, platformOf(platform), await api.leaderboard(query), act, position);
      }
      return { cached: res.cached, cacheable: res.state === "fresh" };
    }
    return (await import("./pages/leaderboard.ts")).leaderboardPage(
      region,
      platformOf(platform),
      await api.leaderboard(query),
      act,
      position,
    );
  }
  return {
    staticReply: statusPageHtml(
      404,
      "Not found",
      "Nothing matches this address. Check the address, then search again.",
    ),
  };
};

interface Reply {
  readonly status: number;
  readonly contentType: string;
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly etag?: Promise<string>;
}

/** Cacheable 200s get an entity tag and answer a matching `If-None-Match` with 304. */
const send = async ({ status, contentType, body, headers, etag: precomputed }: Reply, ifNoneMatch?: string) => {
  const all: Record<string, string> = { ...SECURITY_HEADERS, ...headers, "content-type": contentType };
  if (status !== 200 || headers["cache-control"] === NO_STORE) {
    return new Response(body, { status, headers: all });
  }
  const etag = await (precomputed ?? entityTag(body));
  if (ifNoneMatch !== undefined && matchesTag(ifNoneMatch, etag)) {
    delete all["content-type"];
    return new Response(null, { status: 304, headers: { ...all, etag } });
  }
  return new Response(body, { status, headers: { ...all, etag } });
};

const sendStatic = (reply: StaticReply, extra: Readonly<Record<string, string>>) =>
  new Response(reply.body, {
    status: reply.status,
    headers: {
      ...SECURITY_HEADERS,
      ...extra,
      "cache-control": NO_STORE,
      ...reply.headers,
      "content-type": "text/html; charset=utf-8",
    },
  });

const sendCached = (
  cached: CachedHtml,
  cacheable: boolean,
  extra: Readonly<Record<string, string>>,
  ifNoneMatch?: string,
) => {
  const status = cached.status ?? 200;
  const cacheControl = cacheable && status === 200 ? cached.cacheControl : NO_STORE;
  const all: Record<string, string> = {
    ...SECURITY_HEADERS,
    ...extra,
    ...cached.headers,
    "cache-control": cacheControl,
  };
  if (cacheControl !== NO_STORE && cached.etag) {
    all["etag"] = cached.etag;
    if (ifNoneMatch !== undefined && matchesTag(ifNoneMatch, cached.etag)) {
      return new Response(null, { status: 304, headers: all });
    }
  }
  return new Response(cached.html, {
    status,
    headers: { ...all, "content-type": "text/html; charset=utf-8" },
  });
};

const render = async (page: Page, extra: Readonly<Record<string, string>>): Promise<Reply> => {
  const [{ Effect }, { renderDocument }] = await Promise.all([import("effect"), import("./pages/layout.ts")]);
  return {
    status: page.status,
    contentType: "text/html; charset=utf-8",
    body: Effect.runSync(renderDocument(page)),
    headers: { ...extra, "cache-control": page.cacheControl, ...page.headers },
  };
};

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
    return sendStatic(
      statusPageHtml(405, "Method not allowed", "Pages on this site can only be read.", { allow: "GET, HEAD" }),
      extra,
    );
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
    if (isStatsError(error)) {
      found = { staticReply: staticError(errorBody(error)) };
    } else {
      console.error(error);
      found = {
        staticReply: statusPageHtml(500, "Something went wrong", "This page could not be built. Reload in a moment."),
      };
    }
  }
  if ("location" in found) {
    return new Response(null, {
      status: 303,
      headers: { ...SECURITY_HEADERS, ...extra, location: found.location, "cache-control": NO_STORE },
    });
  }
  if ("loading" in found) {
    return new Response(LOADING_HTML, {
      status: 200,
      headers: {
        ...SECURITY_HEADERS,
        "x-robots-tag": "noindex",
        "cache-control": NO_STORE,
        "content-type": "text/html; charset=utf-8",
      },
    });
  }
  if ("staticReply" in found) return sendStatic(found.staticReply, extra);
  if ("cached" in found) return sendCached(found.cached, found.cacheable, extra, ifNoneMatch);
  return send(await render(found, extra), ifNoneMatch);
};
