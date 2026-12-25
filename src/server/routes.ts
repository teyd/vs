/** Temporary JSON routes proving the read API end to end; the page stage replaces them with HTML. */
import { Effect } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type { StatsError } from "../shared/api.ts";
import { errorBody } from "./backend.ts";
import { StatsApi } from "./stats-api.ts";

const STATUS: Record<StatsError["_tag"], number> = {
  InvalidRequest: 400,
  NotFound: 404,
  RateLimited: 429,
  UpstreamError: 502,
};

const decodeSegment = (segment: string): string => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return "";
  }
};

const read = (url: URL) =>
  Effect.gen(function* () {
    const api = yield* StatsApi;
    const [prefix, kind, region = "", first = "", second = ""] = url.pathname.split("/").slice(1).map(decodeSegment);
    const platform = url.searchParams.get("platform") ?? "pc";
    if (prefix !== "api") return undefined;
    if (kind === "player") return yield* api.player({ region, name: first, tag: second, platform });
    if (kind === "match") return yield* api.match({ region, matchId: first });
    if (kind === "leaderboard") return yield* api.leaderboard({ region, page: Number(first || "1"), platform });
    return undefined;
  });

const json = (body: unknown, status: number, headers: Record<string, string> = {}) =>
  HttpServerResponse.text(JSON.stringify(body), { status, contentType: "application/json", headers });

export const route = (url: URL) =>
  read(url).pipe(
    Effect.match({
      onSuccess: (result) => (result === undefined ? json({ error: "no such route" }, 404) : json(result, 200)),
      onFailure: (error) =>
        json(
          { error: errorBody(error) },
          STATUS[error._tag],
          error._tag === "RateLimited" ? { "retry-after": String(error.retryAfterSeconds) } : {},
        ),
    }),
  );
