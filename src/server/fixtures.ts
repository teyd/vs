import { MODES, type Mode } from "../shared/api.ts";
/** SAMPLE DATA: invented players and matches in the HenrikDev response shape. Nobody here is real. */
import type { Resource } from "./resource.ts";

export const SAMPLE_PLAYERS = [
  { name: "SampleFox", tag: "DEMO" },
  { name: "SampleOwl", tag: "DEMO" },
] as const;

const uuid = (kind: number, n: number) => `00000000-0000-4000-800${kind}-${String(n).padStart(12, "0")}`;
export const samplePuuid = (i: number) => uuid(0, i);
export const sampleMatchId = (n: number) => uuid(1, n);

const ROSTER = [
  "SampleFox",
  "SampleOwl",
  "SampleBadger",
  "SampleHeron",
  "SampleLynx",
  "SampleMoth",
  "SampleNewt",
  "SampleOtter",
  "SamplePike",
  "",
];
const AGENTS = ["Jett", "Sova", "Omen", "Killjoy", "Sage", "Raze", "Breach", "Viper", "Cypher", "Reyna"];
const MAPS = ["Ascent", "Bind", "Haven", "Split", "Lotus"];
const SEASON = { id: "d816f426-48ea-f052-117f-9697a155b319", short: "v26a6" };
const PREVIOUS = { id: "8102cd81-43a0-d0d7-bd59-47b8fe9bed1b", short: "v26a5" };
const TIER = { id: 18, name: "Diamond 1" };
const day = (n: number) => `2026-${n < 3 ? "12" : "09"}-${String(20 - n).padStart(2, "0")}T18:00:00.000Z`;
const mapOf = (n: number) => ({ id: uuid(3, n % MAPS.length), name: MAPS[n % MAPS.length] });

const match = (n: number) => {
  const redWon = n % 2 === 0;
  const red = redWon ? 13 : 13 - 2 - n;
  const blue = redWon ? 13 - 2 - n : 13;
  return {
    metadata: {
      match_id: sampleMatchId(n),
      map: mapOf(n),
      queue: { id: "competitive", name: "Competitive" },
      started_at: day(n),
      game_length_in_ms: 2_100_000 + n * 60_000,
      is_completed: true,
      season: n < 3 ? SEASON : PREVIOUS,
    },
    players: ROSTER.map((name, i) => ({
      puuid: uuid(0, i),
      name,
      tag: name === "" ? "" : "DEMO",
      team_id: i % 2 === 0 ? "Red" : "Blue",
      account_level: 100 + i,
      agent: { id: uuid(4, i), name: AGENTS[i] },
      tier: TIER,
      stats: {
        score: 5200 - i * 260 + n * 40,
        kills: 24 - i + (n % 3),
        deaths: 12 + i,
        assists: 3 + (i % 5),
        headshots: 18 - i,
        bodyshots: 40 + i,
        legshots: 4,
        damage: { dealt: 4200 - i * 180, received: 2900 + i * 90 },
      },
    })),
    kills: Array.from({ length: red + blue }, (_, round) =>
      [1, 3].map((offset, i) => ({
        round,
        time_in_round_in_ms: 10000 + i * 5000,
        killer: { puuid: uuid(0, round % 10), team: round % 2 ? "Blue" : "Red" },
        victim: { puuid: uuid(0, (round + offset) % 10), team: round % 2 ? "Red" : "Blue" },
      })),
    ).flat(),
    teams: [
      { team_id: "Red", won: redWon, rounds: { won: red, lost: blue } },
      { team_id: "Blue", won: !redWon, rounds: { won: blue, lost: red } },
    ],
    rounds: Array.from({ length: red + blue }, (_, id) => ({
      id,
      winning_team: (id < red * 2 && id % 2 === 0) || id >= blue * 2 ? "Red" : "Blue",
      result: id % 4 === 0 ? "Detonate" : "Elimination",
    })),
  };
};

const MATCHES = [0, 1, 2, 3, 4].map(match);

const modes = Object.keys(MODES) as Mode[];
const games = (mode: Mode) =>
  mode === "competitive"
    ? MATCHES
    : MATCHES.map((game, i) => {
        const ffa = mode === "deathmatch";
        return {
          ...game,
          metadata: {
            ...game.metadata,
            match_id: sampleMatchId(modes.indexOf(mode) * 10 + i),
            queue: { id: mode, name: MODES[mode] },
          },
          players: ffa ? game.players.map((p) => ({ ...p, team_id: p.puuid })) : game.players,
          teams: ffa
            ? game.players.map((p, j) => ({ team_id: p.puuid, won: j === 0, rounds: { won: 0, lost: 0 } }))
            : game.teams,
          rounds: ffa ? [] : game.rounds,
          kills: ffa ? [] : game.kills,
        };
      });
const account = (i: number) => ({
  puuid: uuid(0, i),
  region: "eu",
  platforms: i === 0 ? ["CONSOLE", "PC"] : ["CONSOLE"],
  name: ROSTER[i],
  tag: "DEMO",
  account_level: 100 + i,
  card: uuid(5, i),
  title: uuid(6, i),
});

const mmr = {
  current: {
    tier: TIER,
    rr: 47,
    last_change: 19,
    elo: 1547,
    games_needed_for_rating: 0,
    leaderboard_placement: null,
  },
  peak: { tier: { id: 21, name: "Ascendant 1" }, rr: 12, season: { short: "e10a6" } },
  ranked_state: { is_leaderboard_anonymized: false },
  seasonal: [
    { season: SEASON, end_tier: TIER, end_rr: 47, wins: 31, games: 58 },
    ...[1, 2, 3, 4, 5].map((i) => ({
      season: { short: `e10a${i}` },
      end_tier: TIER,
      end_rr: i * 10,
      wins: 4 + i,
      games: 14,
    })),
    { season: { short: "e10a6" }, end_tier: { id: 0, name: "Unranked" }, end_rr: 0, wins: 0, games: 0 },
  ],
};

const sampleRatings = [47, 28, 43, 24, 39];
const rankHistory = {
  history: MATCHES.map((m, n) => ({
    match_id: m.metadata.match_id,
    date: day(n),
    map: mapOf(n),
    tier: TIER,
    rr: sampleRatings[n],
    last_change: n % 2 === 0 ? 19 : -15,
    elo: 1500 + sampleRatings[n]!,
    season: m.metadata.season,
  })),
};

const leaderboard = (page: number) => {
  const start = (page - 1) * 100;
  const count = Math.max(0, Math.min(100, 200 - start));
  return {
    data: {
      updated_at: day(0),
      players: Array.from({ length: count }, (_, i) => {
        const rank = start + 1 + i;
        const anonymized = rank % 9 === 0;
        return {
          leaderboard_rank: rank,
          is_anonymized: anonymized,
          is_banned: false,
          puuid: anonymized ? null : uuid(7, rank),
          name: anonymized ? "" : `SamplePlayer${rank}`,
          tag: anonymized ? "" : "DEMO",
          rr: 900 - rank * 2,
          wins: 210 - Math.floor(rank / 2),
          tier: 27,
        };
      }),
    },
    results: { total: 200 },
  };
};

const playerIndex = (name: string, tag: string) =>
  SAMPLE_PLAYERS.findIndex(
    (p) => p.name.toLowerCase() === name.toLowerCase() && p.tag.toLowerCase() === tag.toLowerCase(),
  );

/** The sample response body, or undefined for "not found". */
export const sampleBody = (resource: Resource): unknown => {
  if (resource.kind === "status") return { data: { incidents: [], maintenances: [] } };
  if (resource.kind === "queues")
    return {
      data: [
        {
          mode: "Competitive",
          mode_id: "competitive",
          enabled: true,
          ranked: true,
          party_size: { min: 1, max: 5, invalid: [4] },
          maps: [],
        },
      ],
    };
  if (resource.kind === "premier")
    return resource.name === "Sample"
      ? {
          data: {
            id: uuid(2, 1),
            name: "Sample",
            tag: "DEMO",
            ranked: false,
            enrolled: false,
            member: [{ puuid: samplePuuid(0), ...SAMPLE_PLAYERS[0] }],
          },
        }
      : undefined;
  if (resource.kind === "premierHistory")
    return {
      data: {
        league_matches: [{ id: sampleMatchId(1), started_at: "2026-03-01", points_before: 0, points_after: 100 }],
        tournament_matches: [],
      },
    };
  if (resource.kind === "leaderboard") return leaderboard(resource.page);
  if (resource.kind === "match" || resource.kind === "matchIdentity") {
    const mode = modes[Math.floor(Number(resource.matchId.slice(-12)) / 10)];
    const found = mode && games(mode).find((m) => m.metadata.match_id === resource.matchId.toLowerCase());
    return found && { data: found };
  }
  if (resource.kind === "storedMatchesList") {
    if (resource.puuid.toLowerCase() !== samplePuuid(0)) return undefined;
    const list = games("competitive");
    return {
      results: { total: list.length },
      data: list.map((m) => ({
        meta: { id: m.metadata.match_id, started_at: m.metadata.started_at },
        stats: { puuid: samplePuuid(0), name: "", tag: "" },
      })),
    };
  }
  const index =
    resource.kind === "account"
      ? playerIndex(resource.name, resource.tag)
      : SAMPLE_PLAYERS.findIndex((_, i) => samplePuuid(i) === resource.puuid);
  if (index < 0) return undefined;
  switch (resource.kind) {
    case "accountByPuuid":
    case "account":
      return { data: account(index) };
    case "mastery":
      return {
        data: { account: account(index), agents: [{ agent: { name: "Sage" }, tracks: [{ level: 3, name: null }] }] },
      };
    case "accolades":
      return {
        data: {
          account: account(index),
          summary: { all_time: [{ id: "1", type: "kills", count: 3, best_value: 22 }], seasons: [] },
          matches: [],
        },
      };
    case "mmr":
      return { data: mmr };
    case "storedHistory":
      return { data: (resource.page ?? 1) > 1 ? [] : rankHistory.history.slice(1) };
    case "history":
      return { data: { history: rankHistory.history.slice(0, 3) } };
    case "matches":
      if ((resource.page ?? 1) > 1) return { data: [] };
      return {
        data: games(resource.mode ?? "competitive").map(({ metadata, players, teams }) => {
          const player = players[index]!;
          return {
            meta: {
              season: metadata.season,
              id: metadata.match_id,
              map: metadata.map,
              started_at: metadata.started_at,
            },
            stats: { ...player.stats, team: player.team_id, character: player.agent },
            teams: { red: teams[0]!.rounds.won, blue: teams[1]!.rounds.won },
          };
        }),
      };
  }
};
