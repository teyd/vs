/** What the Durable Object answers: validate, rate-limit the visitor, read through the gateway. */
import { Clock, Effect, Option, Result } from "effect";
import {
  type ErrorBody,
  InvalidRequest,
  isPuuid,
  UpstreamError,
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
import type { Team, Premier, Profile, ServiceStatus } from "./features.ts";
import { Gateway } from "./gateway.ts";
import { makeVisitorLimiter } from "./limiter.ts";
import { finishedActs } from "./acts.ts";
import { BOARD_SIZE, LEADERBOARD_PAGE_SIZE, type Resource } from "./resource.ts";

export const MAX_LEADERBOARD_PAGE = BOARD_SIZE / LEADERBOARD_PAGE_SIZE;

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

const combined = (a: Read<unknown>, b: Read<unknown>) => ({
  source: a.meta.source,
  stale: a.meta.stale || b.meta.stale,
  fetchedAt: Math.min(a.meta.fetchedAt, b.meta.fetchedAt),
});

export const makeBackend = Effect.gen(function* () {
  const gateway = yield* Gateway;
  const visitors = makeVisitorLimiter();
  const read = <A>(resource: Resource) => gateway.read(resource) as Effect.Effect<Read<A>, StatsError>;

  const playerAccount = (query: { puuid: string; platform?: string }) =>
    Effect.gen(function* () {
      if (!isPuuid(query.puuid)) return yield* invalid("invalid player ID");
      const requested = query.platform === undefined ? undefined : yield* platformOf(query.platform);
      const puuid = query.puuid.toLowerCase();
      const account = yield* read<Account>({ kind: "accountByPuuid", puuid });
      const region = yield* regionOf(account.data.region).pipe(
        Effect.mapError(() => new UpstreamError({ message: "Account region is missing or unsupported." })),
      );
      const platform = requested ?? account.data.platforms[0];
      if (!platform)
        return yield* Effect.fail(new UpstreamError({ message: "Account platform is missing or unsupported." }));
      if (!account.data.platforms.includes(platform)) return yield* invalid("platform unavailable for this account");
      return { account, player: { region, platform, puuid } };
    });
  const overview = (query: Extract<Query, { kind: "player" }>) =>
    Effect.gen(function* () {
      const { mode = "competitive" } = query;
      if (!Object.hasOwn(MODES, mode)) return yield* invalid("unknown mode");
      const { account, player } = yield* playerAccount(query);
      const { platform } = player;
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
        platform,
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
      case "mastery":
      case "accolades":
        return Effect.gen(function* () {
          const { account, player } = yield* playerAccount(query);
          const { name, tag } = account.data;
          if (!isRiotName(name) || !isRiotTag(tag)) return yield* invalid("account name or tag unavailable");
          const base = { account: account.data, platform: player.platform };
          const resource = { ...player, name, tag };
          if (query.kind === "mastery") {
            const agents = yield* read<Extract<Profile, { kind: "mastery" }>["agents"]>({
              kind: "mastery",
              ...resource,
            });
            return { data: { ...base, kind: query.kind, agents: agents.data }, meta: combined(account, agents) };
          }
          const awards = yield* read<Extract<Profile, { kind: "accolades" }>["awards"]>({
            kind: "accolades",
            ...resource,
          });
          return { data: { ...base, kind: query.kind, awards: awards.data }, meta: combined(account, awards) };
        });
      case "premier":
        return Effect.gen(function* () {
          const region = yield* regionOf(query.region);
          if (!isRiotName(query.name) || !isRiotTag(query.tag)) return yield* invalid("invalid team name or tag");
          const team = yield* read<Team>({ ...query, region });
          if (!UUID.test(team.data.id)) return yield* Effect.fail(new UpstreamError({ message: "Invalid team ID" }));
          const history = yield* Effect.option(read<Premier["history"]>({ kind: "premierHistory", id: team.data.id }));
          const games = Option.getOrNull(history);
          return {
            data: { team: team.data, history: games?.data ?? null },
            meta: games ? combined(team, games) : team.meta,
          };
        });
      case "status":
        return Effect.gen(function* () {
          const region = yield* regionOf(query.region);
          const [a, b] = yield* Effect.all(
            [
              Effect.result(read<ServiceStatus["reports"]>({ kind: "status", region })),
              Effect.result(read<ServiceStatus["queues"]>({ kind: "queues", region })),
            ],
            { concurrency: "unbounded" },
          );
          if (Result.isFailure(a) && Result.isFailure(b)) return yield* Effect.fail(a.failure);
          const reports = Result.getOrNull(a),
            queues = Result.getOrNull(b);
          return {
            data: { reports: reports?.data ?? null, queues: queues?.data ?? null },
            meta: reports && queues ? combined(reports, queues) : (reports ?? queues)!.meta,
          };
        });
      case "account":
        return isRiotName(query.name) && isRiotTag(query.tag) ? read<Account>(query) : invalid("invalid Riot ID");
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
          if (platform !== "pc") return yield* invalid("console leaderboard unavailable");
          const act = query.act;
          if (act !== undefined && !finishedActs().some((a) => a.id === act)) return yield* invalid("unknown act");
          return yield* read({ kind: "leaderboard", region, platform, page, ...(act ? { act } : {}) });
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
