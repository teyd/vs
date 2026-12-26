/** The typed read API for the pages. */
import type { Premier, Profile, ServiceStatus } from "./features.ts";
import {
  type Account,
  type CachedHtml,
  type ErrorBody,
  InvalidRequest,
  type LeaderboardPage,
  type MatchDetail,
  NotFound,
  type Outcome,
  type PageOutcome,
  type PlayerOverview,
  type Query,
  RateLimited,
  type Read,
  type StatsError,
  UpstreamBusy,
  UpstreamError,
} from "../shared/api.ts";

export const toError = (body: ErrorBody): StatsError => {
  switch (body._tag) {
    case "NotFound":
      return new NotFound();
    case "RateLimited":
      return new RateLimited({ retryAfterSeconds: body.retryAfterSeconds });
    case "UpstreamBusy":
      return new UpstreamBusy({ retryAfterSeconds: body.retryAfterSeconds });
    case "UpstreamError":
      return new UpstreamError({ message: body.message });
    case "InvalidRequest":
      return new InvalidRequest({ message: body.message });
  }
};

export type PageData<A> = { readonly cached: CachedHtml } | { readonly read: Read<A> };

export interface StatsApi {
  readonly profile: (query: Extract<Query, { kind: "mastery" | "accolades" }>) => Promise<Read<Profile>>;
  readonly premier: (request: { region: string; name: string; tag: string }) => Promise<Read<Premier>>;
  readonly status: (region: string) => Promise<Read<ServiceStatus>>;
  readonly account: (request: { name: string; tag: string }) => Promise<Read<Account>>;
  readonly player: (request: {
    readonly puuid: string;
    readonly mode?: string;
    readonly platform?: string;
  }) => Promise<Read<PlayerOverview>>;
  readonly match: (request: { readonly region: string; readonly matchId: string }) => Promise<Read<MatchDetail>>;
  readonly leaderboard: (request: {
    readonly region: string;
    readonly page: number;
    readonly act?: string;
    readonly platform?: string;
  }) => Promise<Read<LeaderboardPage>>;
  readonly queryOrHtml?: <A>(query: Query, htmlKey: string) => Promise<PageData<A>>;
  readonly putHtml?: (htmlKey: string, page: CachedHtml, freshUntil: number) => void;
}

export interface HtmlCacheOps {
  readonly queryOrHtml: (query: Query, htmlKey: string) => Promise<PageOutcome>;
  readonly putHtml: (htmlKey: string, page: CachedHtml, freshUntil: number) => void;
}

export const createStatsApi = (call: (query: Query) => Promise<Outcome>, htmlOps?: HtmlCacheOps): StatsApi => {
  const send = async <A>(query: Query): Promise<Read<A>> => {
    let outcome: Outcome;
    try {
      outcome = await call(query);
    } catch {
      throw new UpstreamError({ message: "stats service unavailable" });
    }
    if (outcome.ok) return outcome.value as Read<A>;
    throw toError(outcome.error);
  };
  return {
    profile: (query) => send(query),
    premier: (request) => send({ kind: "premier", ...request }),
    status: (region) => send({ kind: "status", region }),
    account: (request) => send({ kind: "account", ...request }),
    player: (request) => send({ kind: "player", ...request }),
    match: (request) => send({ kind: "match", ...request }),
    leaderboard: (request) => send({ kind: "leaderboard", ...request }),
    ...(htmlOps
      ? {
          queryOrHtml: async <A>(query: Query, htmlKey: string): Promise<PageData<A>> => {
            let outcome: PageOutcome;
            try {
              outcome = await htmlOps.queryOrHtml(query, htmlKey);
            } catch {
              throw new UpstreamError({ message: "stats service unavailable" });
            }
            if (!outcome.ok) throw toError(outcome.error);
            if ("cached" in outcome) return { cached: outcome.cached };
            return { read: outcome.value as Read<A> };
          },
          putHtml: htmlOps.putHtml,
        }
      : {}),
  };
};
