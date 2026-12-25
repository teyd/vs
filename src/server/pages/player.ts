import type {
  MatchSummary,
  OverviewSection,
  Platform,
  PlayerOverview,
  Rank,
  RankHistoryEntry,
  Read,
} from "../../shared/api.ts";
import { formatChange, formatNumber, matchPath, PLATFORM_NAMES, REGION_NAMES } from "./format.ts";
import { type Child, type H, NO_STORE, type Page, CACHE_LIVE } from "./layout.ts";
import { dataNotices, riotName, table, time } from "./parts.ts";
import { sectionMessage } from "./status.ts";

const change = (h: H, value: number) =>
  h.span.class(value > 0 ? "win" : value < 0 ? "loss" : "").children(formatChange(value));

const rankSection = (h: H, rank: Rank): Child => {
  const { current, peak } = rank;
  return h.dl.children([
    h.dt("Current"),
    h.dd.children([`${current.tier.name}, ${current.rr} RR (last match `, change(h, current.lastChange), ")"]),
    current.leaderboardRank !== null && h.dt("Leaderboard"),
    current.leaderboardRank !== null && h.dd(`#${formatNumber(current.leaderboardRank)}`),
    current.gamesNeededForRating > 0 && h.dt("Placement games left"),
    current.gamesNeededForRating > 0 && h.dd(String(current.gamesNeededForRating)),
    h.dt("Peak"),
    // The upstream sends 0 RR for peaks it has no rating for, so 0 is left out.
    h.dd(peak ? `${peak.tier.name}, ${peak.rr > 0 ? `${peak.rr} RR, ` : ""}season ${peak.season}` : "None recorded"),
  ]);
};

const historySection = (h: H, region: string, history: ReadonlyArray<RankHistoryEntry>): Child =>
  history.length === 0
    ? h.p("No ranked matches recorded.")
    : table(h, {
        label: "Rating history",
        columns: [["Date"], ["Map"], ["Rank"], ["RR", "n"], ["Change", "n"]],
        rows: history.map((entry) =>
          h.tr
            .key(entry.matchId)
            .children([
              h.td.children(h.a.attr("href", matchPath(region, entry.matchId)).children(time(h, entry.date))),
              h.td(entry.map),
              h.td(entry.tier.name),
              h.td.class("n").children(String(entry.rr)),
              h.td.class("n").children(change(h, entry.rrChange)),
            ]),
        ),
      });

const result = (h: H, match: MatchSummary) => {
  const own = match.teams.find((team) => team.teamId === match.player?.teamId);
  if (own === undefined) return h.td("Unknown");
  // In free-for-all modes every player is a team and its "rounds" are not a match score.
  const sides = match.teams.length === 2;
  const word = own.won ? "Won" : sides && own.roundsWon === own.roundsLost ? "Draw" : "Lost";
  return h.td
    .class(word === "Won" ? "win" : word === "Lost" ? "loss" : "")
    .children(sides ? `${word} ${own.roundsWon}:${own.roundsLost}` : word);
};

const matchesSection = (h: H, region: string, matches: ReadonlyArray<MatchSummary>): Child =>
  matches.length === 0
    ? h.p("No recent matches.")
    : table(h, {
        label: "Recent matches",
        columns: [["Match"], ["Result"], ["Agent"], ["K / D / A", "n"], ["Mode"], ["Date"]],
        rows: matches.map((match) => {
          const stats = match.player?.stats;
          return h.tr
            .key(match.matchId)
            .children([
              h.td.children(h.a.attr("href", matchPath(region, match.matchId)).children(match.map)),
              result(h, match),
              h.td(match.player?.agent ?? "Unknown"),
              h.td.class("n").children(stats ? `${stats.kills} / ${stats.deaths} / ${stats.assists}` : "Unknown"),
              h.td(match.queue),
              h.td.children(time(h, match.startedAt)),
            ]);
        }),
      });

export const playerPage = (region: string, platform: Platform, { data, meta }: Read<PlayerOverview>): Page => {
  const { account } = data;
  const riotId = `${account.name}#${account.tag}`;
  const section = <A>(h: H, id: OverviewSection, title: string, value: A | null, show: (value: A) => Child) => {
    const failed = data.unavailable.find((entry) => entry.section === id);
    return h.section
      .attr("aria-labelledby", id)
      .children([
        h.h2.attr("id", id).children(title),
        value === null
          ? h.p.class("notice").children(failed ? sectionMessage(failed.error) : "Not available.")
          : show(value),
      ]);
  };
  return {
    status: 200,
    title: `${riotId} – player stats`,
    description: `Rank, rating history and recent matches of ${riotId}.`,
    cacheControl: meta.stale || data.unavailable.length > 0 ? NO_STORE : CACHE_LIVE,
    body: (h) => [
      h.h1.children([riotName(h, account.name), h.span.attr("translate", "no").children(`#${account.tag}`)]),
      h.p(`Level ${account.level}, ${REGION_NAMES[region] ?? region}, ${PLATFORM_NAMES[platform]}`),
      ...dataNotices(h, meta),
      section(h, "rank", "Rank", data.rank, (rank) => rankSection(h, rank)),
      section(h, "history", "Rating history", data.history, (history) => historySection(h, region, history)),
      section(h, "matches", "Recent matches", data.matches, (matches) => matchesSection(h, region, matches)),
    ],
  };
};
