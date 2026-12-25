/** Decodes only the HenrikDev fields the pages need and maps them to the shared views. */
import { Result, Schema } from "effect";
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
import { LEADERBOARD_PAGE_SIZE, type Resource } from "./resource.ts";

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
    region: S,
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

const Player = Schema.Struct({
  puuid: S,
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
  rounds: Schema.Array(Schema.Struct({ id: N, winning_team: S, result: S })),
});

const MatchListBody = Schema.Struct({ data: Schema.Array(Match) });
const MatchBody = Schema.Struct({ data: Match });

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
  puuid: data.puuid,
  region: data.region,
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
    elo: h.elo,
    season: h.season.short,
  }));

/** Upstream blanks the Riot ID of players who hide it. */
const isHidden = (p: typeof Player.Type) => p.name === "" || p.tag === "";

const matchPlayer = (p: typeof Player.Type): MatchPlayer => {
  const hidden = isHidden(p);
  const { damage, ...stats } = p.stats;
  return {
    puuid: hidden ? null : p.puuid,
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

const detail = ({ data }: typeof MatchBody.Type): MatchDetail => ({
  ...info(data),
  players: data.players.map(matchPlayer),
  rounds: data.rounds.map((r) => ({ number: r.id + 1, winningTeam: r.winning_team, result: r.result })),
});

const summaries = (
  { data }: typeof MatchListBody.Type,
  { name, tag, puuid }: { readonly name: string; readonly tag: string; readonly puuid?: string },
): Array<MatchSummary> =>
  data.map((match) => {
    const self =
      match.players.find((p) => p.puuid === puuid) ??
      match.players.find(
        (p) => p.name.toLowerCase() === name.toLowerCase() && p.tag.toLowerCase() === tag.toLowerCase(),
      );
    return { ...info(match), player: self ? matchPlayer(self) : null };
  });

const leaderboard = ({ data, results }: typeof LeaderboardBody.Type, page: number): LeaderboardPage => ({
  page,
  pageSize: LEADERBOARD_PAGE_SIZE,
  total: results.total,
  updatedAt: data.updated_at,
  entries: data.players.map((p) => ({
    rank: p.leaderboard_rank,
    player: p.is_anonymized ? null : { puuid: p.puuid ?? null, name: p.name, tag: p.tag },
    rr: p.rr,
    wins: p.wins,
    tierId: p.tier,
    banned: p.is_banned,
  })),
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

/** A failure means the upstream answered with a shape we do not understand; it names the fields. */
export const decodeResource = (resource: Resource, body: unknown): Result.Result<unknown, string> => {
  switch (resource.kind) {
    case "account":
      return using(AccountBody, account)(body);
    case "mmr":
      return using(MmrBody, rank)(body);
    case "history":
      return using(HistoryBody, history)(body);
    case "matches":
      return using(MatchListBody, (decoded) => summaries(decoded, resource))(body);
    case "match":
      return using(MatchBody, detail)(body);
    case "leaderboard":
      return using(LeaderboardBody, (decoded) => leaderboard(decoded, resource.page))(body);
  }
};
