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
  rounds: Schema.Unknown,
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

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

interface RawRound {
  readonly id: number;
  readonly winning_team: string;
  readonly winning_team_role: string | null;
  readonly result: string;
}

const validateRounds = (raw: unknown): Result.Result<RawRound[], string> => {
  if (!Array.isArray(raw)) return Result.fail('at ["data"]["rounds"]');
  const out: RawRound[] = [];
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i];
    if (!isObj(r)) return Result.fail(`at ["data"]["rounds"][${i}]`);
    const id = r["id"];
    if (!isNum(id)) return Result.fail(`at ["data"]["rounds"][${i}]["id"]`);
    const winning_team = r["winning_team"];
    if (typeof winning_team !== "string") return Result.fail(`at ["data"]["rounds"][${i}]["winning_team"]`);
    const role = r["winning_team_role"];
    if (role !== undefined && role !== null && typeof role !== "string")
      return Result.fail(`at ["data"]["rounds"][${i}]["winning_team_role"]`);
    const result = r["result"];
    if (result !== undefined && result !== null && typeof result !== "string")
      return Result.fail(`at ["data"]["rounds"][${i}]["result"]`);
    out.push({ id, winning_team, winning_team_role: role ?? null, result: result ?? "" });
  }
  return Result.succeed(out);
};

// Validate kills in a tight loop and aggregate before redacting identities. Never send the event log across RPC.
const validateAndAggregateKills = (
  raw: unknown,
  rounds: ReadonlyArray<RawRound>,
  aggregate: boolean,
): Result.Result<Map<string, { firstBloods: number; multiKills: number }> | null, string> => {
  if (raw === undefined || raw === null) return Result.succeed(null);
  if (!Array.isArray(raw)) return Result.fail('at ["data"]["kills"]');
  const byRound = aggregate
    ? new Map(rounds.map(({ id }) => [id, { firstPuuid: "", firstTime: Infinity, counts: new Map<string, number>() }]))
    : null;
  for (let i = 0; i < raw.length; i++) {
    const ev = raw[i];
    if (!isObj(ev)) return Result.fail(`at ["data"]["kills"][${i}]`);
    const killer = ev["killer"];
    if (!isObj(killer)) return Result.fail(`at ["data"]["kills"][${i}]["killer"]`);
    const kPuuid = killer["puuid"];
    if (typeof kPuuid !== "string") return Result.fail(`at ["data"]["kills"][${i}]["killer"]["puuid"]`);
    const kTeam = killer["team"];
    if (typeof kTeam !== "string") return Result.fail(`at ["data"]["kills"][${i}]["killer"]["team"]`);
    const victim = ev["victim"];
    if (!isObj(victim)) return Result.fail(`at ["data"]["kills"][${i}]["victim"]`);
    const vPuuid = victim["puuid"];
    if (typeof vPuuid !== "string") return Result.fail(`at ["data"]["kills"][${i}]["victim"]["puuid"]`);
    const vTeam = victim["team"];
    if (typeof vTeam !== "string") return Result.fail(`at ["data"]["kills"][${i}]["victim"]["team"]`);
    const roundId = ev["round"];
    if (!isNum(roundId)) return Result.fail(`at ["data"]["kills"][${i}]["round"]`);
    const timeMs = ev["time_in_round_in_ms"];
    if (!isNum(timeMs)) return Result.fail(`at ["data"]["kills"][${i}]["time_in_round_in_ms"]`);
    if (byRound) {
      const round = byRound.get(roundId);
      if (!round || !kPuuid || !vPuuid || kPuuid === vPuuid || kTeam === vTeam) continue;
      if (timeMs < round.firstTime) {
        round.firstTime = timeMs;
        round.firstPuuid = kPuuid;
      }
      round.counts.set(kPuuid, (round.counts.get(kPuuid) ?? 0) + 1);
    }
  }
  if (!byRound) return Result.succeed(null);
  const totals = new Map<string, { firstBloods: number; multiKills: number }>();
  for (const { firstPuuid, counts } of byRound.values()) {
    for (const [id, count] of counts) {
      const total = totals.get(id) ?? { firstBloods: 0, multiKills: 0 };
      if (firstPuuid === id) total.firstBloods++;
      if (count >= 2) total.multiKills++;
      totals.set(id, total);
    }
  }
  return Result.succeed(totals);
};

const MatchBody = Schema.Struct({ data: Schema.Struct({ ...Match.fields, kills: Schema.optional(Schema.Unknown) }) });
const QueuesOuter = Schema.Struct({ data: Schema.Array(Schema.Unknown) });

const validateQueues = (raw: ReadonlyArray<unknown>): Result.Result<typeof QueuesBody.Type.data, string> => {
  const out: Array<(typeof QueuesBody.Type.data)[number]> = [];
  for (let i = 0; i < raw.length; i++) {
    const q = raw[i];
    if (!isObj(q)) return Result.fail(`at ["data"][${i}]`);
    const mode = q["mode"];
    if (typeof mode !== "string") return Result.fail(`at ["data"][${i}]["mode"]`);
    const mode_id = q["mode_id"];
    if (typeof mode_id !== "string") return Result.fail(`at ["data"][${i}]["mode_id"]`);
    const enabled = q["enabled"];
    if (typeof enabled !== "boolean") return Result.fail(`at ["data"][${i}]["enabled"]`);
    const ranked = q["ranked"];
    if (typeof ranked !== "boolean") return Result.fail(`at ["data"][${i}]["ranked"]`);
    const ps = q["party_size"];
    if (!isObj(ps)) return Result.fail(`at ["data"][${i}]["party_size"]`);
    const min = ps["min"];
    if (!isNum(min)) return Result.fail(`at ["data"][${i}]["party_size"]["min"]`);
    const max = ps["max"];
    if (!isNum(max)) return Result.fail(`at ["data"][${i}]["party_size"]["max"]`);
    const rawInvalid = ps["invalid"];
    if (!Array.isArray(rawInvalid)) return Result.fail(`at ["data"][${i}]["party_size"]["invalid"]`);
    const invalid: number[] = [];
    for (let j = 0; j < rawInvalid.length; j++) {
      const n = rawInvalid[j];
      if (!isNum(n)) return Result.fail(`at ["data"][${i}]["party_size"]["invalid"][${j}]`);
      invalid.push(n);
    }
    const rawMaps = q["maps"];
    if (!Array.isArray(rawMaps)) return Result.fail(`at ["data"][${i}]["maps"]`);
    const maps: Array<{ enabled: boolean; map: { name?: string | null } }> = [];
    for (let j = 0; j < rawMaps.length; j++) {
      const m = rawMaps[j];
      if (!isObj(m)) return Result.fail(`at ["data"][${i}]["maps"][${j}]`);
      const mEnabled = m["enabled"];
      if (typeof mEnabled !== "boolean") return Result.fail(`at ["data"][${i}]["maps"][${j}]["enabled"]`);
      const mapObj = m["map"];
      if (!isObj(mapObj)) return Result.fail(`at ["data"][${i}]["maps"][${j}]["map"]`);
      const mName = mapObj["name"];
      if (mName !== undefined && mName !== null && typeof mName !== "string")
        return Result.fail(`at ["data"][${i}]["maps"][${j}]["map"]["name"]`);
      maps.push({ enabled: mEnabled, map: mName === undefined ? {} : { name: mName } });
    }
    out.push({ mode, mode_id, enabled, ranked, party_size: { min, max, invalid }, maps });
  }
  return Result.succeed(out);
};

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

const detail = ({ data }: typeof MatchBody.Type): Result.Result<MatchDetail, string> => {
  const roundsRes = validateRounds(data.rounds);
  if (Result.isFailure(roundsRes)) return Result.fail(roundsRes.failure);
  const rounds = roundsRes.success;
  const killsRes = validateAndAggregateKills(data.kills, rounds, data.teams.length === 2 && rounds.length > 0);
  if (Result.isFailure(killsRes)) return Result.fail(killsRes.failure);
  const totals = killsRes.success;
  return Result.succeed({
    ...info(data),
    players: data.players.map((p) => ({
      ...matchPlayer(p),
      rounds: totals && (totals.get(p.puuid ?? "") ?? { firstBloods: 0, multiKills: 0 }),
    })),
    rounds: rounds.map((r) => ({
      number: r.id + 1,
      winningTeam: r.winning_team,
      role: r.winning_team_role,
      result: r.result,
    })),
  });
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
const decodeQueuesOuter = using(QueuesOuter, (b) => b.data);
const decodeAccount = using(AccountBody, account);
const decodeMmr = using(MmrBody, rank);
const decodeStoredHistory = using(StoredHistoryBody, ({ data }) => history({ data: { history: data } }));
const decodeHistory = using(HistoryBody, history);
const decodeMatches = using(MatchListBody, summaries);
const decodeMatchOuter = using(MatchBody, (b) => b);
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
      return Result.flatMap(decodeQueuesOuter(body), validateQueues);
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
      return Result.flatMap(decodeMatchOuter(body), detail);
    case "leaderboard":
      return Result.map(decodeLeaderboardBody(body), (board): LeaderboardPage => ({
        ...board,
        page: resource.page,
        pageSize: LEADERBOARD_PAGE_SIZE,
      }));
  }
};
