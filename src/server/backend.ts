/** What the Durable Object answers: validate, rate-limit the visitor, read through the gateway. */
import {
  type Account,
  type ErrorBody,
  InvalidRequest,
  isPuuid,
  isRiotName,
  isRiotTag,
  type MatchSummary,
  type MatchDetail,
  type LeaderboardPage,
  NotFound,
  type Outcome,
  type OverviewSection,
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
  UpstreamBusy,
  UpstreamError,
} from "../shared/api.ts";
import { createCatalog } from "./catalog.ts";
import type { Premier, Profile, ServiceStatus, Team } from "./features.ts";
import type { Gateway } from "./gateway.ts";
import { makeVisitorLimiter } from "./limiter.ts";
import type { NameJobs } from "./name-jobs.ts";
import {
  BOARD_SIZE,
  LEADERBOARD_PAGE_SIZE,
  MATCH_LIST_SIZE,
  MAX_MATCH_PAGE,
  lifetime,
  type Resource,
} from "./resource.ts";

export const MAX_LEADERBOARD_PAGE = BOARD_SIZE / LEADERBOARD_PAGE_SIZE;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isStatsError = (error: unknown): error is StatsError =>
  error instanceof NotFound ||
  error instanceof RateLimited ||
  error instanceof UpstreamBusy ||
  error instanceof UpstreamError ||
  error instanceof InvalidRequest;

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

const regionOf = (value: string): Region => {
  if ((REGIONS as ReadonlyArray<string>).includes(value)) return value as Region;
  throw new InvalidRequest({ message: "unknown region" });
};

const platformOf = (value = "pc"): Platform => {
  if ((PLATFORMS as ReadonlyArray<string>).includes(value)) return value as Platform;
  throw new InvalidRequest({ message: "unknown platform" });
};

const minOptional = (
  metas: ReadonlyArray<{ readonly freshUntil?: number; readonly staleUntil?: number }>,
  field: "freshUntil" | "staleUntil",
): number | undefined => {
  let min: number | undefined;
  for (const m of metas) {
    const v = m[field];
    if (v === undefined) return undefined;
    if (min === undefined || v < min) min = v;
  }
  return min;
};

const combined = (a: Read<unknown>, b: Read<unknown>) => {
  const freshUntil = minOptional([a.meta, b.meta], "freshUntil");
  const staleUntil = minOptional([a.meta, b.meta], "staleUntil");
  return {
    source: a.meta.source,
    stale: a.meta.stale || b.meta.stale,
    fetchedAt: Math.min(a.meta.fetchedAt, b.meta.fetchedAt),
    ...(freshUntil !== undefined ? { freshUntil } : {}),
    ...(staleUntil !== undefined ? { staleUntil } : {}),
  };
};

type Settled<A> = { readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: StatsError };

const settle = <A>(promise: Promise<A>): Promise<Settled<A>> =>
  promise.then(
    (value): Settled<A> => ({ ok: true, value }),
    (error): Settled<A> => ({
      ok: false,
      error: isStatsError(error) ? error : new UpstreamError({ message: "unexpected error" }),
    }),
  );

export const createBackend = (
  gateway: Gateway,
  now: () => number = () => Date.now(),
  catalog = createCatalog(undefined, undefined, now),
  nameJobs?: NameJobs,
) => {
  const visitors = makeVisitorLimiter();
  const read = <A>(resource: Resource) => gateway.read(resource) as Promise<Read<A>>;

  const playerAccount = async (query: { puuid: string; platform?: string }) => {
    if (!isPuuid(query.puuid)) throw new InvalidRequest({ message: "invalid player ID" });
    const requested = query.platform === undefined ? undefined : platformOf(query.platform);
    const puuid = query.puuid.toLowerCase();
    const account = await read<Account>({ kind: "accountByPuuid", puuid });
    if (!(REGIONS as ReadonlyArray<string>).includes(account.data.region)) {
      throw new UpstreamError({ message: "Account region is missing or unsupported." });
    }
    const region = account.data.region as Region;
    const platform = requested ?? account.data.platforms[0];
    if (!platform) throw new UpstreamError({ message: "Account platform is missing or unsupported." });
    if (!account.data.platforms.includes(platform))
      throw new InvalidRequest({ message: "platform unavailable for this account" });
    return { account, player: { region, platform, puuid } };
  };

  const overview = async (query: Extract<Query, { kind: "player" }>): Promise<Read<PlayerOverview>> => {
    const { mode = "competitive", act, page = 1 } = query;
    if (act && !UUID.test(act)) throw new InvalidRequest({ message: "invalid act" });
    if (!Number.isInteger(page) || page < 1 || page > MAX_MATCH_PAGE || (page > 1 && !act))
      throw new InvalidRequest({ message: "invalid match page" });
    if (!catalog.hasMode(mode)) throw new InvalidRequest({ message: "unknown mode" });
    const { account, player } = await playerAccount(query);
    const { platform } = player;
    const [rank, history, stored, matches] = await Promise.all([
      settle(read<Rank>({ kind: "mmr", ...player })),
      mode === "competitive" && page === 1
        ? settle(read<ReadonlyArray<RankHistoryEntry>>({ kind: "history", ...player }))
        : Promise.resolve(null),
      mode === "competitive"
        ? settle(read<ReadonlyArray<RankHistoryEntry>>({ kind: "storedHistory", ...player, page }))
        : Promise.resolve(null),
      settle(read<ReadonlyArray<MatchSummary>>({ kind: "matches", ...player, mode, page })),
    ]);
    const unavailable: Array<{ section: OverviewSection; error: ErrorBody }> = [];
    const metas = [account.meta];
    const section = <A>(label: OverviewSection, result: Settled<Read<A>>): A | null => {
      if (!result.ok) {
        unavailable.push({ section: label, error: errorBody(result.error) });
        return null;
      }
      metas.push(result.value.meta);
      return result.value.data;
    };
    const recent = history && section("history", history);
    const archive = stored && section("storedHistory", stored);
    // Live history supersedes archived records for the same match.
    const ratings = new Map([...(archive ?? []), ...(recent ?? [])].map((r) => [r.matchId, r]));
    const ranking = section("rank", rank);
    const ids = ranking?.seasons.map((s) => s.season) ?? [];
    if (ranking?.peak) ids.push(ranking.peak.season);
    for (const entry of ratings.values()) ids.push(entry.season);
    const games = section("matches", matches);
    for (const game of games ?? []) if (game.season) ids.push(game.season);
    await catalog.ensure(ids);
    const acts = catalog.playerActs();
    const seen = new Set(acts.map((a) => a.id));
    for (const id of ids) {
      if (!seen.has(id) && UUID.test(id)) {
        acts.push({ id, label: catalog.label(id) });
        seen.add(id);
      }
    }
    if (act && !seen.has(act)) throw new InvalidRequest({ message: "unknown act" });
    const nameHistory = nameJobs ? await nameJobs.readAndSchedule(player.puuid, player.region) : undefined;
    const data: PlayerOverview = {
      acts,
      ...(act ? { act } : {}),
      page,
      older:
        page < MAX_MATCH_PAGE && ((games?.length ?? 0) >= MATCH_LIST_SIZE || (archive?.length ?? 0) >= MATCH_LIST_SIZE),
      modes: catalog.modes(),
      account: account.data,
      platform,
      rank: ranking && {
        ...ranking,
        peak: ranking.peak && { ...ranking.peak, season: catalog.label(ranking.peak.season) },
        seasons: ranking.seasons.map((s) => ({ ...s, season: catalog.label(s.season) })),
      },
      mode,
      history: recent || archive ? [...ratings.values()] : null,
      matches: games,
      ...(nameHistory ? { nameHistory } : {}),
      unavailable,
    };
    const freshUntil = minOptional(metas, "freshUntil");
    const staleUntil = minOptional(metas, "staleUntil");
    return {
      data,
      meta: {
        source: account.meta.source,
        fetchedAt: Math.min(...metas.map((m) => m.fetchedAt)),
        stale: metas.some((m) => m.stale),
        ...(freshUntil !== undefined ? { freshUntil } : {}),
        ...(staleUntil !== undefined ? { staleUntil } : {}),
      },
    };
  };

  const answer = async (query: Query): Promise<Read<unknown>> => {
    switch (query.kind) {
      case "mastery":
      case "accolades": {
        const { account, player } = await playerAccount(query);
        const { name, tag } = account.data;
        if (!isRiotName(name) || !isRiotTag(tag))
          throw new InvalidRequest({ message: "account name or tag unavailable" });
        const base = { account: account.data, platform: player.platform };
        const resource = { ...player, name, tag };
        if (query.kind === "mastery") {
          const agents = await read<Extract<Profile, { kind: "mastery" }>["agents"]>({ kind: "mastery", ...resource });
          return { data: { ...base, kind: query.kind, agents: agents.data }, meta: combined(account, agents) };
        }
        const awards = await read<Extract<Profile, { kind: "accolades" }>["awards"]>({
          kind: "accolades",
          ...resource,
        });
        const { summary } = awards.data;
        await catalog.ensure(summary.seasons.map((s) => s.season.id ?? ""));
        const seasons = summary.seasons.map((s) => ({
          ...s,
          season: { short: catalog.label(s.season.id || s.season.short || "Unknown act") },
        }));
        return {
          data: { ...base, kind: query.kind, awards: { ...awards.data, summary: { ...summary, seasons } } },
          meta: combined(account, awards),
        };
      }
      case "premier": {
        const region = regionOf(query.region);
        if (!isRiotName(query.name) || !isRiotTag(query.tag))
          throw new InvalidRequest({ message: "invalid team name or tag" });
        const team = await read<Team>({ ...query, region });
        if (!UUID.test(team.data.id)) throw new UpstreamError({ message: "Invalid team ID" });
        const history = await settle(read<Premier["history"]>({ kind: "premierHistory", id: team.data.id }));
        const games = history.ok ? history.value : null;
        return {
          data: { team: team.data, history: games?.data ?? null },
          meta: games ? combined(team, games) : team.meta,
        };
      }
      case "status": {
        const region = regionOf(query.region);
        const [a, b] = await Promise.all([
          settle(read<ServiceStatus["reports"]>({ kind: "status", region })),
          settle(read<ServiceStatus["queues"]>({ kind: "queues", region })),
        ]);
        if (!a.ok && !b.ok) throw a.error;
        const reports = a.ok ? a.value : null;
        const queues = b.ok ? b.value : null;
        if (queues?.data)
          await catalog.ensure(
            [],
            queues.data.map((q) => ({ id: q.mode_id, name: q.mode })),
          );
        return {
          data: {
            reports: reports?.data ?? null,
            queues:
              queues?.data?.map((q) =>
                q.mode === "Unknown" && !q.mode_id.startsWith("premier-")
                  ? { ...q, mode: catalog.modeName(q.mode_id, q.mode) }
                  : q,
              ) ?? null,
          },
          meta: reports && queues ? combined(reports, queues) : (reports ?? queues)!.meta,
        };
      }
      case "account": {
        if (!isRiotName(query.name) || !isRiotTag(query.tag)) throw new InvalidRequest({ message: "invalid Riot ID" });
        return read<Account>(query);
      }
      case "player":
        return overview(query);
      case "match": {
        const region = regionOf(query.region);
        if (!UUID.test(query.matchId)) throw new InvalidRequest({ message: "invalid match id" });
        const match = await read<MatchDetail>({ kind: "match", region, matchId: query.matchId });
        const { queue, queueId, season } = match.data;
        await catalog.ensure([season], queueId ? [{ id: queueId, name: queue }] : []);
        return {
          ...match,
          data: {
            ...match.data,
            season: catalog.label(season),
            queue: queueId ? catalog.modeName(queueId, queue) : queue,
          },
        };
      }
      case "leaderboard": {
        const region = regionOf(query.region);
        const platform = platformOf(query.platform);
        const { page } = query;
        if (!Number.isInteger(page) || page < 1 || page > MAX_LEADERBOARD_PAGE)
          throw new InvalidRequest({ message: "invalid page" });
        if (platform !== "pc") throw new InvalidRequest({ message: "console leaderboard unavailable" });
        const act = query.act;
        await catalog.ensure();
        const acts = catalog.finished();
        if (act !== undefined && !acts.some((a) => a.id === act)) throw new InvalidRequest({ message: "unknown act" });
        try {
          const board = await read<LeaderboardPage>({
            kind: "leaderboard",
            region,
            platform,
            page,
            ...(act ? { act } : {}),
          });
          return {
            ...board,
            data: { ...board.data, acts },
            meta: {
              ...board.meta,
              ...(board.meta.freshUntil !== undefined
                ? { freshUntil: Math.min(board.meta.freshUntil, now() + lifetime.leaderboard.ttl) }
                : {}),
            },
          };
        } catch (error) {
          if (!(error instanceof NotFound)) throw error;
          return {
            data: {
              page,
              pageSize: LEADERBOARD_PAGE_SIZE,
              total: 0,
              entries: [],
              acts,
              updatedAt: "",
              unavailable: true,
            },
            meta: { source: "live", fetchedAt: now(), stale: false },
          };
        }
      }
    }
  };

  return {
    checkVisitor: (visitor: string): number => visitors.hit(visitor, now()),
    /** Internal background query used by DO alarms: skips per-visitor rate limit, keeps shared upstream budget. */
    queryInternal: async (query: Query): Promise<Outcome> => {
      try {
        return { ok: true, value: await answer(query) };
      } catch (error) {
        if (isStatsError(error)) return { ok: false, error: errorBody(error) };
        throw error;
      }
    },
    /** Never throws: errors cross the RPC boundary as data. `visitor` is only held in memory. */
    query: async (query: Query, visitor: string): Promise<Outcome> => {
      try {
        const wait = visitors.hit(visitor, now());
        if (wait > 0) return { ok: false, error: { _tag: "RateLimited", retryAfterSeconds: wait } };
        const value = await answer(query);
        return { ok: true, value };
      } catch (error) {
        if (isStatsError(error)) return { ok: false, error: errorBody(error) };
        throw error;
      }
    },
  };
};
