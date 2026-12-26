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
const Season = Schema.Struct({ id: maybe(S), short: maybe(S) });
const seasonId = (s: typeof Season.Type) => s.id?.toLowerCase() || s.short || "Unknown act";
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

const LeaderboardBody = Schema.Struct({
  data: Schema.Struct({
    updated_at: S,
    players: Schema.Array(
      Schema.Struct({
        leaderboard_rank: N,
        is_anonymized: B,
        is_banned: B,
        puuid: maybe(S),
        name: S,
        tag: S,
        rr: N,
        wins: N,
        tier: N,
      }),
    ),
  }),
  results: Schema.Struct({ total: N }),
});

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
  peak: data.peak ? { tier: data.peak.tier, rr: data.peak.rr, season: seasonId(data.peak.season) } : null,
  seasons: data.seasonal.map((s) => ({
    season: seasonId(s.season),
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
    season: seasonId(h.season),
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
  season: seasonId(match.metadata.season),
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
const decodeLeaderboardBody = using(LeaderboardBody, ({ data, results }) => ({
  total: Math.min(results.total, BOARD_SIZE),
  updatedAt: data.updated_at,
  entries: data.players.slice(0, LEADERBOARD_PAGE_SIZE).map((p) => ({
    rank: p.leaderboard_rank,
    player: p.is_anonymized || !p.name || !p.tag ? null : { puuid: p.puuid ?? null, name: p.name, tag: p.tag },
    rr: p.rr,
    wins: p.wins,
    tierId: p.tier,
    banned: p.is_banned,
  })),
}));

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
      return Result.map(decodeLeaderboardBody(body), (board): LeaderboardPage => ({
        ...board,
        page: resource.page,
        pageSize: LEADERBOARD_PAGE_SIZE,
      }));
  }
};

// Warm up lazy Effect Schema parsers during isolate startup (1 s budget) instead of the first request (10 ms).
(() => {
  const tier = { id: 3, name: "Iron 1" };
  const season = { short: "e1a1" };
  const named = { name: "Ascent" };
  const actor = { puuid: "00000000-0000-4000-8000-000000000000", team: "Red" };
  const hist = [{ match_id: "1", date: "2026-01-01", map: named, tier, rr: 0, last_change: 0, elo: 0, season }];
  decodeAccount({
    data: {
      puuid: actor.puuid,
      region: "eu",
      platforms: ["pc"],
      name: "a",
      tag: "1",
      account_level: 1,
      card: "",
      title: "",
    },
  });
  decodeMmr({
    data: {
      current: { tier, rr: 0, last_change: 0, elo: 0, games_needed_for_rating: 0 },
      seasonal: [{ season, end_tier: tier, end_rr: 0, wins: 0, games: 0 }],
    },
  });
  decodeHistory({ data: { history: hist } });
  decodeStoredHistory({ data: hist });
  decodeMatches({
    data: [
      {
        meta: { id: "1", map: named, started_at: "2026-01-01" },
        stats: { team: "Red", character: named, kills: 0, deaths: 0, assists: 0 },
        teams: { red: 1, blue: 0 },
      },
    ],
  });
  decodeMatch({
    data: {
      metadata: {
        match_id: "1",
        map: named,
        queue: { id: "competitive", name: "Competitive" },
        started_at: "2026-01-01",
        game_length_in_ms: 1,
        is_completed: true,
        season,
      },
      players: [
        {
          puuid: actor.puuid,
          name: "a",
          tag: "1",
          team_id: "Red",
          tier,
          stats: {
            score: 0,
            kills: 0,
            deaths: 0,
            assists: 0,
            headshots: 0,
            bodyshots: 0,
            legshots: 0,
            damage: { dealt: 0, received: 0 },
          },
        },
      ],
      teams: [{ team_id: "Red", won: true, rounds: { won: 1, lost: 0 } }],
      rounds: [{ id: 0, winning_team: "Red" }],
      kills: [{ killer: actor, victim: actor, round: 0, time_in_round_in_ms: 0 }],
    },
  });
  decodeLeaderboardBody({
    results: { total: 1 },
    data: {
      updated_at: "2026-01-01",
      players: [
        {
          leaderboard_rank: 1,
          is_anonymized: false,
          is_banned: false,
          puuid: actor.puuid,
          name: "a",
          tag: "1",
          rr: 0,
          wins: 0,
          tier: 27,
        },
      ],
    },
  });
  decodeStatus({ data: { incidents: [], maintenances: [] } });
  decodeQueues({ data: [] });
  decodeMastery({ data: { account: { puuid: actor.puuid }, agents: [] } });
  decodeAccolades({
    data: { account: { puuid: actor.puuid }, summary: { all_time: [], seasons: [] }, matches: [] },
  });
  decodePremier({ data: { id: actor.puuid, name: "a", tag: "1", enrolled: false, ranked: false, member: [] } });
  decodePremierHistory({ data: { league_matches: [], tournament_matches: [] } });
})();
