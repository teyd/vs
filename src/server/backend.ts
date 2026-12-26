/** What the Durable Object answers: validate, rate-limit the visitor, read through the gateway. */
import { Clock, Effect, Result } from "effect";
import {
  type ErrorBody,
  InvalidRequest,
  isRiotName,
  isRiotTag,
  type MatchSummary,
  MODES,
  type Mode,
  type OverviewSection,
  type Outcome,
  type Platform,
  PLATFORMS,
  type PlayerOverview,
  type Query,
  type Rank,
  type RankHistoryEntry,
  RateLimited,
  type Read,
  type Region,
  REGIONS,
  type StatsError,
  type Account,
} from "../shared/api.ts";
import { Gateway } from "./gateway.ts";
import { makeVisitorLimiter } from "./limiter.ts";
import type { Resource } from "./resource.ts";

export const MAX_LEADERBOARD_PAGE = 200;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const errorBody = (error: StatsError): ErrorBody => {
  switch (error._tag) {
    case "NotFound":
      return { _tag: error._tag };
    case "RateLimited":
    case "UpstreamBusy":
      return { _tag: error._tag, retryAfterSeconds: error.retryAfterSeconds };
    default:
      return { _tag: error._tag, message: error.message };
  }
};

const invalid = (message: string) => Effect.fail(new InvalidRequest({ message }));

const regionOf = (value: string): Effect.Effect<Region, InvalidRequest> =>
  (REGIONS as ReadonlyArray<string>).includes(value) ? Effect.succeed(value as Region) : invalid("unknown region");

const platformOf = (value: string = "pc"): Effect.Effect<Platform, InvalidRequest> =>
  (PLATFORMS as ReadonlyArray<string>).includes(value)
    ? Effect.succeed(value as Platform)
    : invalid("unknown platform");

export const makeBackend = Effect.gen(function* () {
  const gateway = yield* Gateway;
  const visitors = makeVisitorLimiter();
  const read = <A>(resource: Resource) => gateway.read(resource) as Effect.Effect<Read<A>, StatsError>;

  const overview = (query: Extract<Query, { kind: "player" }>) =>
    Effect.gen(function* () {
      const region = yield* regionOf(query.region);
      const platform = yield* platformOf(query.platform);
      const { name, tag, mode = "competitive" } = query;
      if (!Object.hasOwn(MODES, mode)) return yield* invalid("unknown mode");
      if (!isRiotName(name) || !isRiotTag(tag)) return yield* invalid("invalid Riot ID");
      const account = yield* read<Account>({ kind: "account", name, tag });
      const player = { region, platform, name, tag };
      const [rank, history, stored, matches] = yield* Effect.all(
        [
          Effect.result(read<Rank>({ kind: "mmr", ...player })),
          mode === "competitive"
            ? Effect.result(read<ReadonlyArray<RankHistoryEntry>>({ kind: "history", ...player }))
            : Effect.succeed(null),
          mode === "competitive"
            ? Effect.result(read<ReadonlyArray<RankHistoryEntry>>({ kind: "storedHistory", ...player }))
            : Effect.succeed(null),
          Effect.result(read<ReadonlyArray<MatchSummary>>({ kind: "matches", ...player, mode: mode as Mode })),
        ],
        { concurrency: "unbounded" },
      );
      const unavailable: Array<{ section: OverviewSection; error: ErrorBody }> = [];
      const metas = [account.meta];
      const section = <A>(label: OverviewSection, result: Result.Result<Read<A>, StatsError>): A | null => {
        if (Result.isFailure(result)) {
          unavailable.push({ section: label, error: errorBody(result.failure) });
          return null;
        }
        metas.push(result.success.meta);
        return result.success.data;
      };
      const recent = history && section("history", history);
      const archive = stored && section("storedHistory", stored);
      // Live history supersedes archived records for the same match.
      const ratings = new Map([...(archive ?? []), ...(recent ?? [])].map((r) => [r.matchId, r]));
      const data: PlayerOverview = {
        account: account.data,
        rank: section("rank", rank),
        mode: mode as Mode,
        history: recent || archive ? [...ratings.values()] : null,
        matches: section("matches", matches),
        unavailable,
      };
      return {
        data,
        meta: {
          source: account.meta.source,
          fetchedAt: Math.min(...metas.map((m) => m.fetchedAt)),
          stale: metas.some((m) => m.stale),
        },
      } satisfies Read<PlayerOverview>;
    });

  const answer = (query: Query): Effect.Effect<Read<unknown>, StatsError> => {
    switch (query.kind) {
      case "player":
        return overview(query);
      case "match":
        return Effect.gen(function* () {
          const region = yield* regionOf(query.region);
          if (!UUID.test(query.matchId)) return yield* invalid("invalid match id");
          return yield* read({ kind: "match", region, matchId: query.matchId });
        });
      case "leaderboard":
        return Effect.gen(function* () {
          const region = yield* regionOf(query.region);
          const platform = yield* platformOf(query.platform);
          const { page } = query;
          if (!Number.isInteger(page) || page < 1 || page > MAX_LEADERBOARD_PAGE) return yield* invalid("invalid page");
          return yield* read({ kind: "leaderboard", region, platform, page });
        });
    }
  };

  return {
    /** Never fails: errors cross the RPC boundary as data. `visitor` is only held in memory. */
    query: (query: Query, visitor: string): Effect.Effect<Outcome> =>
      Effect.gen(function* () {
        const wait = visitors.hit(visitor, yield* Clock.currentTimeMillis);
        if (wait > 0) return yield* Effect.fail(new RateLimited({ retryAfterSeconds: wait }));
        return yield* answer(query);
      }).pipe(
        Effect.match({
          onSuccess: (value): Outcome => ({ ok: true, value }),
          onFailure: (error): Outcome => ({ ok: false, error: errorBody(error) }),
        }),
      ),
  };
});
