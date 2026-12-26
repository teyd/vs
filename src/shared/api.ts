/** The read API contract between the server and the pages. Plain JSON data; no runtime server code. */
import { Schema } from "effect";

// Approved order and offline labels. New HenrikDev queues follow these entries.
export const MODES: Readonly<Record<string, string>> = {
  competitive: "Competitive",
  unrated: "Unrated",
  deathmatch: "Deathmatch",
  swiftplay: "Swiftplay",
  spikerush: "Spike Rush",
  hurm: "Team Deathmatch",
  premier: "Premier",
  ggteam: "Escalation",
  onefa: "Replication",
  snowball: "Snowball Fight",
  custom: "Custom",
  fortcollins: "Retake",
  dodgeball: "Knockout",
  valaram: "All Random One Site",
  aros_replication: "AROS: Replication",
  abilitydraftarena: "Gauntlet",
  skirmish2v2: "Skirmish 2v2",
  skirmishascension1v1: "Ascension 1v1",
  skirmishascension2v2: "Ascension 2v2",
  newmap: "Summit",
} as const;
export type Mode = string;
export const REGIONS = ["na", "eu", "ap", "kr", "br", "latam"] as const;
export const PLATFORMS = ["pc", "console"] as const;
export type Region = (typeof REGIONS)[number];
export type Platform = (typeof PLATFORMS)[number];

/** No path or query characters, and no dot segments: URL parsing would resolve them into another upstream path. */
export const isRiotName = (value: string): boolean =>
  /^[^/#?\p{Cc}]{1,32}$/u.test(value) && value !== "." && value !== "..";
export const isRiotTag = (value: string): boolean => /^[\p{L}\p{N}]{1,8}$/u.test(value);

export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", {}) {}
export class RateLimited extends Schema.TaggedError<RateLimited>()("RateLimited", {
  retryAfterSeconds: Schema.Int,
}) {}
/** The shared upstream budget is spent. `RateLimited` is one visitor's own limit. */
export class UpstreamBusy extends Schema.TaggedError<UpstreamBusy>()("UpstreamBusy", {
  retryAfterSeconds: Schema.Int,
}) {}
export class UpstreamError extends Schema.TaggedError<UpstreamError>()("UpstreamError", { message: Schema.String }) {}
export class InvalidRequest extends Schema.TaggedError<InvalidRequest>()("InvalidRequest", {
  message: Schema.String,
}) {}

export type StatsError = NotFound | RateLimited | UpstreamBusy | UpstreamError | InvalidRequest;

/** Plain form of a StatsError, as it crosses the Durable Object RPC boundary and JSON. */
export type ErrorBody =
  | { readonly _tag: "NotFound" }
  | { readonly _tag: "RateLimited"; readonly retryAfterSeconds: number }
  | { readonly _tag: "UpstreamBusy"; readonly retryAfterSeconds: number }
  | { readonly _tag: "UpstreamError"; readonly message: string }
  | { readonly _tag: "InvalidRequest"; readonly message: string };

export interface Meta {
  /** "sample" means invented fixture data, not real players. */
  readonly source: "live" | "sample";
  /** Epoch milliseconds of the oldest upstream response in the data. */
  readonly fetchedAt: number;
  /** True when past its TTL because the upstream budget was spent or the upstream failed. */
  readonly stale: boolean;
  /** Epoch milliseconds until which all data in this response remains fresh. */
  readonly freshUntil?: number;
  /** Epoch milliseconds until which stale data/HTML may still be served while revalidating. */
  readonly staleUntil?: number;
}

export interface Read<A> {
  readonly data: A;
  readonly meta: Meta;
}

export const isPuuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

export interface Account {
  readonly platforms: readonly Platform[];
  readonly puuid: string;
  readonly region: string;
  readonly name: string;
  readonly tag: string;
  readonly level: number;
  readonly cardId: string;
  readonly titleId: string;
}

export interface Tier {
  readonly id: number;
  readonly name: string;
}

export interface Rank {
  readonly current: {
    readonly tier: Tier;
    readonly rr: number;
    readonly lastChange: number;
    readonly elo: number;
    readonly leaderboardRank: number | null;
    readonly gamesNeededForRating: number;
  };
  readonly peak: { readonly tier: Tier; readonly rr: number; readonly season: string } | null;
  readonly seasons: ReadonlyArray<{
    readonly season: string;
    readonly tier: Tier;
    readonly rr: number;
    readonly wins: number;
    readonly games: number;
  }>;
}

export interface RankHistoryEntry {
  readonly matchId: string;
  readonly date: string;
  readonly map: string;
  readonly tier: Tier;
  readonly rr: number;
  readonly rrChange: number;
  readonly rrBefore?: number | null;
  readonly elo: number;
  readonly season: string;
}

export interface Stats {
  readonly score: number;
  readonly kills: number;
  readonly deaths: number;
  readonly assists: number;
  readonly headshots: number;
  readonly bodyshots: number;
  readonly legshots: number;
  readonly damageDealt: number;
  readonly damageReceived: number;
}

export interface MatchPlayer {
  /** puuid, name and tag are null for players who hide their identity. */
  readonly puuid: string | null;
  readonly name: string | null;
  readonly tag: string | null;
  readonly teamId: string;
  readonly agent: string;
  readonly tier: Tier;
  readonly level: number | null;
  readonly stats: Stats;
}

export interface Team {
  readonly teamId: string;
  readonly won: boolean;
  readonly roundsWon: number;
  readonly roundsLost: number;
}

export interface MatchInfo {
  readonly matchId: string;
  readonly map: string;
  readonly queue: string;
  readonly queueId?: string;
  readonly startedAt: string;
  readonly lengthMs: number;
  readonly completed: boolean;
  readonly season: string;
  readonly teams: ReadonlyArray<Team>;
}

export interface MatchDetail extends MatchInfo {
  readonly players: ReadonlyArray<
    MatchPlayer & { readonly rounds?: { readonly firstBloods: number; readonly multiKills: number } | null }
  >;
  readonly rounds: ReadonlyArray<{
    readonly number: number;
    readonly winningTeam: string;
    readonly role?: string | null;
    readonly result: string;
  }>;
}

export interface MatchSummary
  extends Pick<MatchInfo, "matchId" | "map" | "startedAt">, Pick<Stats, "kills" | "deaths" | "assists"> {
  readonly season?: string;
  readonly agent: string;
  readonly score: readonly [number, number] | null;
}

export type OverviewSection = "rank" | "history" | "storedHistory" | "matches";

export interface NameHistorySegment {
  readonly name: string;
  readonly tag: string;
  readonly from: string;
  readonly to: string;
  readonly matches: number;
  readonly approx?: boolean;
}

export interface NameHistoryProgress {
  readonly phase: "listing" | "probing" | "refining";
  readonly pagesLoaded: number;
  readonly pagesTotal: number;
  readonly matchesLoaded: number;
  readonly listCapped: boolean;
  readonly spanFrom?: string;
  readonly spanTo?: string;
  readonly probesPlanned: number;
  readonly probesDone: number;
  readonly probeLookupsUsed: number;
  readonly refineLookupsUsed: number;
  readonly boundariesTotal: number;
  readonly boundariesRefined: number;
  readonly dataGaps: number;
  readonly maxDataGapDays: number;
  readonly planCapped: boolean;
  readonly currentAction: string;
  readonly recentChecks: ReadonlyArray<{ readonly date: string; readonly riotId: string | null }>;
}

export interface NameHistory {
  readonly status: "checking" | "probing" | "refining" | "done" | "empty";
  readonly segments: ReadonlyArray<NameHistorySegment>;
  readonly checked: number;
  readonly total: number;
  readonly spanFrom?: string;
  readonly spanTo?: string;
  readonly dataGaps?: number;
  readonly maxDataGapDays?: number;
  readonly planCapped?: boolean;
  readonly listCapped?: boolean;
  readonly matchesLoaded?: number;
  readonly progress?: NameHistoryProgress;
  readonly updatedAt: number;
}

export interface PlayerOverview {
  readonly platform: Platform;
  readonly mode: Mode;
  readonly act?: string;
  readonly acts?: ReadonlyArray<{ id: string; label: string }>;
  readonly page?: number;
  readonly older?: boolean;
  readonly modes?: Readonly<Record<string, string>>;
  readonly account: Account;
  /** null when the section could not be loaded; see `unavailable`. */
  readonly rank: Rank | null;
  readonly history: ReadonlyArray<RankHistoryEntry> | null;
  readonly matches: ReadonlyArray<MatchSummary> | null;
  readonly nameHistory?: NameHistory;
  readonly unavailable: ReadonlyArray<{ readonly section: OverviewSection; readonly error: ErrorBody }>;
}

export interface LeaderboardEntry {
  readonly rank: number;
  /** null for anonymized players. */
  readonly player: { readonly puuid: string | null; readonly name: string; readonly tag: string } | null;
  readonly rr: number;
  readonly wins: number;
  readonly tierId: number;
  readonly banned: boolean;
}

export interface LeaderboardPage {
  readonly acts?: ReadonlyArray<{ id: string; label: string }>;
  readonly unavailable?: boolean;
  readonly page: number;
  readonly pageSize: number;
  readonly total: number;
  readonly updatedAt: string;
  readonly entries: ReadonlyArray<LeaderboardEntry>;
}

export type Query =
  | { readonly kind: "mastery" | "accolades"; readonly puuid: string; readonly platform?: string }
  | { readonly kind: "premier"; readonly region: string; readonly name: string; readonly tag: string }
  | { readonly kind: "status"; readonly region: string }
  | { readonly kind: "account"; readonly name: string; readonly tag: string }
  | {
      readonly kind: "player";
      readonly mode?: string;
      readonly act?: string;
      readonly page?: number;
      readonly puuid: string;
      readonly platform?: string;
    }
  | { readonly kind: "match"; readonly region: string; readonly matchId: string }
  | {
      readonly kind: "leaderboard";
      readonly region: string;
      readonly page: number;
      readonly act?: string;
      readonly platform?: string;
    };

export type RouteDescriptor =
  | { readonly kind: "status"; readonly region: string }
  | { readonly kind: "premier"; readonly region: string; readonly name: string; readonly tag: string }
  | { readonly kind: "profile" }
  | { readonly kind: "player" }
  | { readonly kind: "match"; readonly region: string }
  | {
      readonly kind: "leaderboard";
      readonly region: string;
      readonly platform: string;
      readonly act?: string;
      readonly position?: number;
    };

export interface CachedHtml {
  readonly html: string;
  readonly etag: string;
  readonly cacheControl: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly status?: number;
}

export type Outcome<A = unknown> =
  | { readonly ok: true; readonly value: Read<A> }
  | { readonly ok: false; readonly error: ErrorBody };

export type SwrOutcome =
  | { readonly ok: true; readonly state: "fresh" | "stale" | "nostore"; readonly cached: CachedHtml }
  | { readonly ok: true; readonly state: "building" }
  | { readonly ok: false; readonly error: ErrorBody };
