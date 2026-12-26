import type { Mode, Platform, Region } from "../shared/api.ts";

/** One cacheable upstream call. */
export type Resource =
  | { readonly kind: "account"; readonly name: string; readonly tag: string }
  | {
      readonly kind: "mmr" | "history" | "storedHistory" | "matches";
      readonly region: Region;
      readonly platform: Platform;
      readonly name: string;
      readonly tag: string;
      readonly mode?: Mode;
    }
  | { readonly kind: "match"; readonly region: Region; readonly matchId: string }
  | { readonly kind: "leaderboard"; readonly region: Region; readonly platform: Platform; readonly page: number };

export const LEADERBOARD_PAGE_SIZE = 100;
export const MATCH_LIST_SIZE = 20;

const part = (value: string) => encodeURIComponent(value);
/** Riot IDs are case-insensitive. */
const riotId = (resource: { readonly name: string; readonly tag: string }) =>
  `${part(resource.name.toLowerCase())}/${part(resource.tag.toLowerCase())}`;

export const cacheKey = (resource: Resource): string => {
  switch (resource.kind) {
    case "matches":
      return `stored/${resource.region}/${resource.mode ?? "competitive"}/${riotId(resource)}`;
    case "account":
      return `account/${riotId(resource)}`;
    case "match":
      return `match/v3/${resource.region}/${resource.matchId.toLowerCase()}`;
    case "leaderboard":
      return `leaderboard/${resource.region}/${resource.platform}/${resource.page}`;
    default:
      return `${resource.kind}/${resource.region}/${resource.platform}/${riotId(resource)}`;
  }
};

const player = (r: { readonly name: string; readonly tag: string }) => `${part(r.name)}/${part(r.tag)}`;

/** Path and query below the API base. */
export const upstreamPath = (resource: Resource): string => {
  switch (resource.kind) {
    case "account":
      return `/v2/account/${player(resource)}`;
    case "mmr":
      return `/v3/mmr/${resource.region}/${resource.platform}/${player(resource)}`;
    case "storedHistory":
      return `/v2/stored-mmr-history/${resource.region}/${resource.platform}/${player(resource)}?size=${MATCH_LIST_SIZE}`;
    case "history":
      return `/v2/mmr-history/${resource.region}/${resource.platform}/${player(resource)}`;
    case "matches":
      return `/v1/stored-matches/${resource.region}/${player(resource)}?mode=${resource.mode ?? "competitive"}&size=${MATCH_LIST_SIZE}`;
    case "match":
      return `/v4/match/${resource.region}/${part(resource.matchId)}`;
    case "leaderboard":
      return `/v3/leaderboard/${resource.region}/${resource.platform}?page=${resource.page}&size=${LEADERBOARD_PAGE_SIZE}`;
  }
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How long an answer counts as fresh, and how long it may still be served stale. */
export const lifetime: Record<Resource["kind"], { readonly ttl: number; readonly stale: number }> = {
  account: { ttl: HOUR, stale: 7 * DAY },
  mmr: { ttl: 5 * MINUTE, stale: DAY },
  storedHistory: { ttl: 5 * MINUTE, stale: DAY },
  history: { ttl: 5 * MINUTE, stale: DAY },
  matches: { ttl: 3 * MINUTE, stale: DAY },
  match: { ttl: 7 * DAY, stale: 30 * DAY },
  leaderboard: { ttl: 10 * MINUTE, stale: DAY },
};
export const NOT_FOUND_TTL = 5 * MINUTE;
