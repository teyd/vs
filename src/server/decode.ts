/** Decodes only the HenrikDev fields the pages need and maps them to the shared views. */
import { Result, Schema } from "effect";
import { isPuuid, PLATFORMS } from "../shared/api.ts";
import type {
  Account,
  LeaderboardPage,
  MatchDetail,
  MatchInfo,
  MatchPlayer,
  MatchSummary,
  Rank,
  RankHistoryEntry,
} from "../shared/api.ts";
import { BOARD_SIZE, LEADERBOARD_PAGE_SIZE, type Resource } from "./resource.ts";

import {
  MasteryBody,
  AccoladesBody,
  personalAwards,
  TeamBody,
  TeamHistoryBody,
  StatusBody,
  QueuesBody,
  notices,
} from "./features.ts";
const S = Schema.String;
const N = Schema.Finite;
const B = Schema.Boolean;
const maybe = <T extends Schema.Constraint>(schema: T) => Schema.optional(Schema.NullOr(schema));

const Tier = Schema.Struct({ id: N, name: S });
const Season = Schema.Struct({ short: S });
const Named = Schema.Struct({ name: S });

const AccountBody = Schema.Struct({
  data: Schema.Struct({
    puuid: S,
    region: maybe(S),
    platforms: maybe(Schema.Array(S)),
    name: S,
    tag: S,
    account_level: N,
    card: S,
    title: S,
  }),
});

const MmrBody = Schema.Struct({
  data: Schema.Struct({
    current: Schema.Struct({
      tier: Tier,
      rr: N,
      last_change: N,
      elo: N,
      games_needed_for_rating: N,
      leaderboard_placement: maybe(Schema.Struct({ rank: N })),
    }),
    peak: maybe(Schema.Struct({ tier: Tier, rr: N, season: Season })),
    ranked_state: maybe(Schema.Struct({ is_leaderboard_anonymized: maybe(B) })),
    seasonal: Schema.Array(Schema.Struct({ season: Season, end_tier: Tier, end_rr: N, wins: N, games: N })),
  }),
});

const HistoryBody = Schema.Struct({
  data: Schema.Struct({
    history: Schema.Array(
      Schema.Struct({
        match_id: S,
        rr_before_update: maybe(N),
        date: S,
        map: Named,
        tier: Tier,
        rr: N,
        last_change: N,
        elo: N,
        season: Season,
      }),
    ),
  }),
});

const StoredHistoryBody = Schema.Struct({ data: HistoryBody.fields.data.fields.history });
const Player = Schema.Struct({
  puuid: maybe(S),
  name: S,
  tag: S,
  team_id: S,
  account_level: maybe(N),
  agent: maybe(Named),
  tier: Tier,
  stats: Schema.Struct({
    score: N,
    kills: N,
    deaths: N,
    assists: N,
    headshots: N,
    bodyshots: N,
    legshots: N,
    damage: Schema.Struct({ dealt: N, received: N }),
  }),
});

const Match = Schema.Struct({
  metadata: Schema.Struct({
    match_id: S,
    map: Named,
    queue: Schema.Struct({ id: S, name: maybe(S) }),
    started_at: S,
    game_length_in_ms: N,
    is_completed: B,
    season: Season,
  }),
  players: Schema.Array(Player),
  teams: Schema.Array(Schema.Struct({ team_id: S, won: B, rounds: Schema.Struct({ won: N, lost: N }) })),
  rounds: Schema.Array(Schema.Struct({ id: N, winning_team: S, winning_team_role: maybe(S), result: maybe(S) })),
});

const MatchListBody = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      meta: Schema.Struct({ id: S, map: Named, started_at: S }),
      stats: Schema.Struct({ team: S, character: Named, kills: N, deaths: N, assists: N }),
      teams: Schema.Struct({ red: N, blue: N }),
    }),
  ),
});
const Actor = Schema.Struct({ puuid: S, team: S });
const Kill = Schema.Struct({ killer: Actor, victim: Actor, round: N, time_in_round_in_ms: N });

// Aggregate before redacting identities. Never send the event log across RPC.
const roundStats = (kills: ReadonlyArray<typeof Kill.Type>, rounds: typeof Match.Type.rounds) => {
  const totals = new Map<string, { firstBloods: number; multiKills: number }>();
  const byRound = new Map(
    rounds.map(({ id }) => [
      id,
      {
        first: null as typeof Kill.Type | null,
        counts: new Map<string, number>(),
      },
    ]),
  );
  for (const event of kills) {
    const { killer, victim } = event;
    const round = byRound.get(event.round);
    if (!round || !killer.puuid || !victim.puuid || killer.puuid === victim.puuid || killer.team === victim.team)
      continue;
    if (!round.first || event.time_in_round_in_ms < round.first.time_in_round_in_ms) round.first = event;
    round.counts.set(killer.puuid, (round.counts.get(killer.puuid) ?? 0) + 1);
  }
  for (const { first, counts } of byRound.values()) {
    for (const [id, count] of counts) {
      const total = totals.get(id) ?? { firstBloods: 0, multiKills: 0 };
      if (first?.killer.puuid === id) total.firstBloods++;
      if (count >= 2) total.multiKills++;
      totals.set(id, total);
    }
  }
  return totals;
};

const MatchBody = Schema.Struct({ data: Schema.Struct({ ...Match.fields, kills: maybe(Schema.Array(Kill)) }) });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** Hand-validated fast path for 15,000-row leaderboards; reports field paths only, never values. */
const decodeLeaderboard = (body: unknown, page: number): Result.Result<LeaderboardPage, string> => {
  if (!isRecord(body)) return Result.fail("at []");
  const results = body["results"];
  if (!isRecord(results)) return Result.fail('at ["results"]');
  const total = results["total"];
  if (!isFiniteNumber(total)) return Result.fail('at ["results"]["total"]');
  const data = body["data"];
  if (!isRecord(data)) return Result.fail('at ["data"]');
  const updatedAt = data["updated_at"];
  if (typeof updatedAt !== "string") return Result.fail('at ["data"]["updated_at"]');
  const players = data["players"];
  if (!Array.isArray(players)) return Result.fail('at ["data"]["players"]');
  const limit = Math.min(players.length, BOARD_SIZE);
  const entries: Array<LeaderboardPage["entries"][number]> = [];
  for (let i = 0; i < players.length; i++) {
    const p = players[i];
    if (!isRecord(p)) return Result.fail(`at ["data"]["players"][${i}]`);
    const rank = p["leaderboard_rank"];
    if (!isFiniteNumber(rank)) return Result.fail(`at ["data"]["players"][${i}]["leaderboard_rank"]`);
    const isAnonymized = p["is_anonymized"];
    if (typeof isAnonymized !== "boolean") return Result.fail(`at ["data"]["players"][${i}]["is_anonymized"]`);
    const isBanned = p["is_banned"];
    if (typeof isBanned !== "boolean") return Result.fail(`at ["data"]["players"][${i}]["is_banned"]`);
    const puuid = p["puuid"];
    if (puuid !== undefined && puuid !== null && typeof puuid !== "string")
      return Result.fail(`at ["data"]["players"][${i}]["puuid"]`);
    const name = p["name"];
    if (typeof name !== "string") return Result.fail(`at ["data"]["players"][${i}]["name"]`);
    const tag = p["tag"];
    if (typeof tag !== "string") return Result.fail(`at ["data"]["players"][${i}]["tag"]`);
    const rr = p["rr"];
    if (!isFiniteNumber(rr)) return Result.fail(`at ["data"]["players"][${i}]["rr"]`);
    const wins = p["wins"];
    if (!isFiniteNumber(wins)) return Result.fail(`at ["data"]["players"][${i}]["wins"]`);
    const tierId = p["tier"];
    if (!isFiniteNumber(tierId)) return Result.fail(`at ["data"]["players"][${i}]["tier"]`);
    if (i < limit) {
      entries.push({
        rank,
        player: isAnonymized || !name || !tag ? null : { puuid: puuid ?? null, name, tag },
        rr,
        wins,
        tierId,
        banned: isBanned,
      });
    }
  }
  return Result.succeed({
    page,
    pageSize: LEADERBOARD_PAGE_SIZE,
    total: Math.min(total, players.length, BOARD_SIZE),
    updatedAt,
    entries,
  });
};

const account = ({ data }: typeof AccountBody.Type): Account => ({
  puuid: data.puuid.toLowerCase(),
  region: data.region?.toLowerCase() ?? "",
  platforms: PLATFORMS.filter((platform) => data.platforms?.some((value) => value.toLowerCase() === platform)),
  name: data.name,
  tag: data.tag,
  level: data.account_level,
  cardId: data.card,
  titleId: data.title,
});

const rank = ({ data }: typeof MmrBody.Type): Rank => ({
  current: {
    tier: data.current.tier,
    rr: data.current.rr,
    lastChange: data.current.last_change,
    elo: data.current.elo,
    // A player who anonymized their leaderboard entry must not be linked to a placement.
    leaderboardRank:
      data.ranked_state?.is_leaderboard_anonymized === true ? null : (data.current.leaderboard_placement?.rank ?? null),
    gamesNeededForRating: data.current.games_needed_for_rating,
  },
  peak: data.peak ? { tier: data.peak.tier, rr: data.peak.rr, season: data.peak.season.short } : null,
  seasons: data.seasonal.map((s) => ({
    season: s.season.short,
    tier: s.end_tier,
    rr: s.end_rr,
    wins: s.wins,
    games: s.games,
  })),
});

const history = ({ data }: typeof HistoryBody.Type): Array<RankHistoryEntry> =>
  data.history.map((h) => ({
    matchId: h.match_id,
    date: h.date,
    map: h.map.name,
    tier: h.tier,
    rr: h.rr,
    rrChange: h.last_change,
    rrBefore: h.rr_before_update ?? null,
    elo: h.elo,
    season: h.season.short,
  }));

/** Upstream blanks the Riot ID of players who hide it. */
const isHidden = (p: typeof Player.Type) => p.name === "" || p.tag === "";

const matchPlayer = (p: typeof Player.Type): MatchPlayer => {
  const hidden = isHidden(p);
  const { damage, ...stats } = p.stats;
  return {
    puuid: hidden ? null : (p.puuid ?? null),
    name: hidden ? null : p.name,
    tag: hidden ? null : p.tag,
    teamId: p.team_id,
    agent: p.agent?.name ?? "",
    tier: p.tier,
    level: hidden ? null : (p.account_level ?? null),
    stats: { ...stats, damageDealt: damage.dealt, damageReceived: damage.received },
  };
};

const info = (match: typeof Match.Type): MatchInfo => ({
  matchId: match.metadata.match_id,
  map: match.metadata.map.name,
  queueId: match.metadata.queue.id,
  queue: match.metadata.queue.name ?? match.metadata.queue.id,
  startedAt: match.metadata.started_at,
  lengthMs: match.metadata.game_length_in_ms,
  completed: match.metadata.is_completed,
  season: match.metadata.season.short,
  teams: match.teams.map((t) => ({
    teamId: t.team_id,
    won: t.won,
    roundsWon: t.rounds.won,
    roundsLost: t.rounds.lost,
  })),
});

const detail = ({ data }: typeof MatchBody.Type): MatchDetail => {
  const totals =
    data.teams.length === 2 && data.kills && data.rounds.length ? roundStats(data.kills, data.rounds) : null;
  return {
    ...info(data),
    players: data.players.map((p) => ({
      ...matchPlayer(p),
      rounds: totals && (totals.get(p.puuid ?? "") ?? { firstBloods: 0, multiKills: 0 }),
    })),
    rounds: data.rounds.map((r) => ({
      number: r.id + 1,
      winningTeam: r.winning_team,
      role: r.winning_team_role ?? null,
      result: r.result ?? "",
    })),
  };
};

const summaries = ({ data }: typeof MatchListBody.Type): Array<MatchSummary> =>
  data.map(({ meta, stats, teams }) => {
    const team = stats.team.toLowerCase();
    const sides = team === "red" || team === "blue";
    const own = team === "red" ? teams.red : teams.blue;
    const other = team === "red" ? teams.blue : teams.red;
    return {
      matchId: meta.id,
      map: meta.map.name,
      startedAt: meta.started_at,
      agent: stats.character.name,
      kills: stats.kills,
      deaths: stats.deaths,
      assists: stats.assists,
      score: sides && own + other > 0 ? [own, other] : null,
    };
  });
const using = <T extends Schema.ConstraintDecoder<unknown>, A>(schema: T, map: (body: T["Type"]) => A) => {
  const decode = Schema.decodeUnknownResult(schema);
  return (body: unknown): Result.Result<A, string> =>
    Result.mapBoth(decode(body), { onSuccess: map, onFailure: (error) => paths(String(error)) });
};

/** Keeps the "at [...]" lines of a schema error and drops the lines that quote response values. */
const paths = (message: string): string =>
  message
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("at "))
    .join(", ");

const decodeMastery = using(MasteryBody, (b) => b.data);
const decodeAccolades = using(AccoladesBody, (b) => b.data);
const decodePremier = using(TeamBody, (b) => b.data);
const decodePremierHistory = using(TeamHistoryBody, (b) => b.data);
const decodeStatus = using(StatusBody, ({ data }) => ({
  incidents: notices(data.incidents),
  maintenances: notices(data.maintenances),
}));
const decodeQueues = using(QueuesBody, (b) => b.data);
const decodeAccount = using(AccountBody, account);
const decodeMmr = using(MmrBody, rank);
const decodeStoredHistory = using(StoredHistoryBody, ({ data }) => history({ data: { history: data } }));
const decodeHistory = using(HistoryBody, history);
const decodeMatches = using(MatchListBody, summaries);
const decodeMatch = using(MatchBody, detail);

/** A failure means the upstream answered with a shape we do not understand; it names the fields. */
export const decodeResource = (resource: Resource, body: unknown): Result.Result<unknown, string> => {
  switch (resource.kind) {
    case "mastery":
      return Result.flatMap(decodeMastery(body), (d) =>
        d.account.puuid.toLowerCase() === resource.puuid ? Result.succeed(d.agents) : Result.fail("at account.puuid"),
      );
    case "accolades":
      return Result.flatMap(decodeAccolades(body), (d) =>
        d.account.puuid.toLowerCase() === resource.puuid
          ? Result.succeed(personalAwards(d, resource.puuid))
          : Result.fail("at account.puuid"),
      );
    case "premier":
      return decodePremier(body);
    case "premierHistory":
      return decodePremierHistory(body);
    case "status":
      return decodeStatus(body);
    case "queues":
      return decodeQueues(body);
    case "account":
    case "accountByPuuid":
      return Result.flatMap(decodeAccount(body), (value) =>
        isPuuid(value.puuid) && (resource.kind === "account" || value.puuid === resource.puuid)
          ? Result.succeed(value)
          : Result.fail('at ["data"]["puuid"]'),
      );
    case "mmr":
      return decodeMmr(body);
    case "storedHistory":
      return decodeStoredHistory(body);
    case "history":
      return decodeHistory(body);
    case "matches":
      return decodeMatches(body);
    case "match":
      return decodeMatch(body);
    case "leaderboard":
      return decodeLeaderboard(body, resource.page);
  }
};
