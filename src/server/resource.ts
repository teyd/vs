import type { Mode, Platform, Region } from "../shared/api.ts";

/** One cacheable upstream call. */
export type Resource =
  | {
      readonly kind: "mastery" | "accolades";
      readonly puuid: string;
      readonly platform: Platform;
      readonly region: Region;
      readonly name: string;
      readonly tag: string;
    }
  | { readonly kind: "premier"; readonly region: Region; readonly name: string; readonly tag: string }
  | { readonly kind: "premierHistory"; readonly id: string }
  | { readonly kind: "status"; readonly region: Region }
  | { readonly kind: "queues"; readonly region: Region }
  | { readonly kind: "accountByPuuid"; readonly puuid: string }
  | { readonly kind: "account"; readonly name: string; readonly tag: string }
  | {
      readonly kind: "mmr" | "history" | "storedHistory" | "matches";
      readonly region: Region;
      readonly platform: Platform;
      readonly puuid: string;
      readonly mode?: Mode;
      readonly page?: number;
    }
  | { readonly kind: "match"; readonly region: Region; readonly matchId: string }
  | { readonly kind: "storedMatchesList"; readonly region: Region; readonly puuid: string; readonly page?: number }
  | { readonly kind: "matchIdentity"; readonly region: Region; readonly matchId: string; readonly puuid: string }
  | {
      readonly kind: "leaderboard";
      readonly region: Region;
      readonly platform: Platform;
      readonly page: number;
      readonly act?: string;
    };

export const LEADERBOARD_PAGE_SIZE = 100;
export const BOARD_SIZE = 15_000;
export const MATCH_LIST_SIZE = 20;
export const MAX_MATCH_PAGE = 500;
const pageQuery = (page = 1) => (page > 1 ? `&page=${page}` : "");

const part = (value: string) => encodeURIComponent(value);
/** Riot IDs are case-insensitive. */
const riotId = (resource: { readonly name: string; readonly tag: string }) =>
  `${part(resource.name.toLowerCase())}/${part(resource.tag.toLowerCase())}`;

export const cacheKey = (resource: Resource): string => {
  switch (resource.kind) {
    case "status":
    case "queues":
      return `${resource.kind}/${resource.region}`;
    case "premier":
      return `premier/${resource.region}/${riotId(resource)}`;
    case "premierHistory":
      return `premierHistory/${resource.id}`;
    case "matches":
      return `stored/v2/${resource.region}/${resource.mode ?? "competitive"}/${resource.puuid}/${resource.page ?? 1}`;
    case "storedHistory":
      return `storedHistory/${resource.region}/${resource.platform}/${resource.puuid}/${resource.page ?? 1}`;
    case "account":
      return `account/v2/${riotId(resource)}`;
    case "accountByPuuid":
      return `account/v2/${resource.puuid}`;
    case "match":
      return `match/v3/${resource.region}/${resource.matchId.toLowerCase()}`;
    case "storedMatchesList":
      return `storedList/v2/${resource.region}/${resource.puuid.toLowerCase()}/${resource.page ?? 1}`;
    case "matchIdentity":
      return `matchId/v1/${resource.region}/${resource.matchId.toLowerCase()}/${resource.puuid.toLowerCase()}`;
    case "leaderboard":
      return `board/${resource.region}/${resource.platform}/${resource.act ?? "current"}/${resource.page}`;
    default:
      return `${resource.kind}/${resource.region}/${resource.platform}/${resource.puuid}`;
  }
};

const player = (r: { readonly name: string; readonly tag: string }) => `${part(r.name)}/${part(r.tag)}`;

/** Path and query below the API base. */
export const upstreamPath = (resource: Resource): string => {
  switch (resource.kind) {
    case "mastery":
    case "accolades":
      return `/v1/${resource.kind === "mastery" ? "agent-mastery" : "accolades"}/${resource.region}/${resource.platform}/${player(resource)}`;
    case "status":
      return `/v1/status/${resource.region}`;
    case "queues":
      return `/v1/queue-status/${resource.region}`;
    case "premier":
      return `/v1/premier/${player(resource)}?affinity=${resource.region}`;
    case "premierHistory":
      return `/v1/premier/${resource.id}/history`;
    case "account":
      return `/v2/account/${player(resource)}`;
    case "accountByPuuid":
      return `/v2/by-puuid/account/${resource.puuid}`;
    case "mmr":
      return `/v3/by-puuid/mmr/${resource.region}/${resource.platform}/${resource.puuid}`;
    case "storedHistory":
      return `/v2/by-puuid/stored-mmr-history/${resource.region}/${resource.platform}/${resource.puuid}?size=${MATCH_LIST_SIZE}${pageQuery(resource.page)}`;
    case "history":
      return `/v2/by-puuid/mmr-history/${resource.region}/${resource.platform}/${resource.puuid}`;
    case "matches":
      return `/v1/by-puuid/stored-matches/${resource.region}/${resource.puuid}?mode=${resource.mode ?? "competitive"}&size=${MATCH_LIST_SIZE}${pageQuery(resource.page)}`;
    case "match":
      return `/v4/match/${resource.region}/${part(resource.matchId)}`;
    case "storedMatchesList":
      return `/v1/by-puuid/stored-matches/${resource.region}/${resource.puuid}?size=1000${pageQuery(resource.page)}`;
    case "matchIdentity":
      return `/v4/match/${resource.region}/${part(resource.matchId)}`;
    case "leaderboard":
      return `/v3/leaderboard/${resource.region}/${resource.platform}?page=${resource.page}&size=${LEADERBOARD_PAGE_SIZE}${resource.act ? `&season_id=${resource.act}` : ""}`;
  }
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How long an answer counts as fresh, and how long it may still be served stale. */
export const lifetime: Record<Resource["kind"], { readonly ttl: number; readonly stale: number }> = {
  mastery: { ttl: 15 * MINUTE, stale: DAY },
  accolades: { ttl: 15 * MINUTE, stale: DAY },
  premier: { ttl: 15 * MINUTE, stale: DAY },
  premierHistory: { ttl: 15 * MINUTE, stale: DAY },
  status: { ttl: MINUTE, stale: 5 * MINUTE },
  queues: { ttl: 5 * MINUTE, stale: 15 * MINUTE },
  accountByPuuid: { ttl: HOUR, stale: 7 * DAY },
  account: { ttl: HOUR, stale: 7 * DAY },
  mmr: { ttl: 5 * MINUTE, stale: DAY },
  storedHistory: { ttl: 5 * MINUTE, stale: DAY },
  history: { ttl: 5 * MINUTE, stale: DAY },
  matches: { ttl: 3 * MINUTE, stale: DAY },
  storedMatchesList: { ttl: 12 * HOUR, stale: 7 * DAY },
  match: { ttl: 7 * DAY, stale: 30 * DAY },
  matchIdentity: { ttl: 365 * DAY, stale: 365 * DAY },
  leaderboard: { ttl: 10 * MINUTE, stale: DAY },
};
export const finishedBoard = { ttl: 30 * DAY, stale: 60 * DAY };
export const NOT_FOUND_TTL = 5 * MINUTE;
