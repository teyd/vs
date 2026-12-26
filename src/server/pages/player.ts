import { profileNav } from "./profile.ts";
import { actChart, actRate, ratingChart } from "./charts.ts";
import { MODES, type Mode } from "../../shared/api.ts";
import type {
  MatchSummary,
  OverviewSection,
  Platform,
  PlayerOverview,
  Rank,
  RankHistoryEntry,
  Read,
} from "../../shared/api.ts";
import { percent, playerPath, formatChange, formatNumber, matchPath, PLATFORM_NAMES, REGION_NAMES } from "./format.ts";
import { type Child, type H, NO_STORE, type Page, CACHE_LIVE } from "./layout.ts";
import { switcher, dataNotices, riotName, table, time } from "./parts.ts";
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
    h.dd(peak ? `${peak.tier.name}, ${peak.rr > 0 ? `${peak.rr} RR, ` : ""}${actName(peak.season)}` : "None recorded"),
  ]);
};

const actName = (code: string) =>
  code.replace(/^e(\d+)a(\d+)$/i, "Episode $1, Act $2").replace(/^v(\d+)a(\d+)$/i, "V$1, Act $2");

const order = new Intl.Collator("en", { numeric: true });
export const actTotal = (seasons: Rank["seasons"]) => {
  const played = seasons.filter((s) => actRate(s) !== null);
  if (!played.length) return "";
  const games = played.reduce((sum, s) => sum + s.games, 0);
  const wins = played.reduce((sum, s) => sum + s.wins, 0);
  return `Total: ${formatNumber(games)} competitive game${games === 1 ? "" : "s"}, ${formatNumber(wins)} win${wins === 1 ? "" : "s"} (${percent(wins, games)}), ${played.length} act${played.length === 1 ? "" : "s"}`;
};
const acts = (h: H, rank: Rank) => {
  const seasons = rank.seasons.toSorted((a, b) => order.compare(b.season, a.season));
  const total = actTotal(seasons);
  return seasons.length === 0
    ? h.p("No acts recorded.")
    : h.div.children([
        total !== "" && h.p(total),
        table(h, {
          label: "Act history",
          columns: [["Act"], ["Rank"], ["Wins", "n"], ["Games", "n"], ["Win %", "n"]],
          rows: seasons.map((s) =>
            h.tr
              .key(s.season)
              .children([
                h.td(actName(s.season).replace("Episode ", "E").replace(", Act ", " Act ")),
                h.td(s.tier.id < 3 ? "Unranked" : s.tier.name),
                h.td.class("n").children(String(s.wins)),
                h.td.class("n").children(String(s.games)),
                h.td.class("n").children(actRate(s) !== null ? percent(s.wins, s.games) : "—"),
              ]),
          ),
        }),
        actChart(h, seasons),
      ]);
};

const result = (h: H, match?: MatchSummary) => {
  if (!match?.score) return h.td("—");
  const [own, other] = match.score;
  const word = own > other ? "Won" : own < other ? "Lost" : "Draw";
  return h.td.class(own > other ? "win" : own < other ? "loss" : "").children(`${word} ${own}:${other}`);
};

export interface MatchRow {
  readonly matchId: string;
  readonly date: string;
  readonly map: string;
  readonly rating?: RankHistoryEntry;
  readonly match?: MatchSummary;
}

// A full outer join: a missing stored game must never hide a rating, or vice versa.
export const matchRows = (history: PlayerOverview["history"], matches: PlayerOverview["matches"]) => {
  const rows = new Map<string, MatchRow>();
  for (const match of matches ?? [])
    rows.set(match.matchId, { matchId: match.matchId, date: match.startedAt, map: match.map, match });
  for (const rating of history ?? [])
    rows.set(rating.matchId, {
      ...rows.get(rating.matchId),
      matchId: rating.matchId,
      date: rating.date,
      map: rating.map,
      rating,
    });
  return [...rows.values()].toSorted((a, b) => Date.parse(b.date) - Date.parse(a.date));
};
const matchesSection = (h: H, region: string, platform: Platform, data: PlayerOverview): Child => {
  const { mode, account, history, matches } = data;
  const ranked = mode === "competitive";
  const ffa = mode === "deathmatch";
  const rows = matchRows(history, matches);
  const modes = Object.keys(MODES) as Mode[];
  const links = (list: Mode[]) =>
    h.ul.children(
      list.map((id) =>
        h.li.key(id).children(
          h.a
            .attr("href", playerPath(account.puuid, platform, id))
            .attr("aria-current", mode === id ? "page" : "false")
            .children(MODES[id]),
        ),
      ),
    );
  const more = modes.slice(7);
  const details = more.includes(mode) ? h.details.attr("open", "") : h.details;
  const gaps = rows.some((row) => !row.match);
  return h.section.attr("aria-labelledby", "matches").children([
    h.h2.attr("id", "matches").children("Match history"),
    h.nav
      .attr("aria-label", "Match mode")
      .children([links(modes.slice(0, 7)), details.children([h.summary("More modes"), links(more)])]),
    ...data.unavailable
      .filter((e) => e.section !== "rank")
      .map((e) =>
        h.p
          .key(e.section)
          .class("notice")
          .children(
            `${e.section === "matches" ? "Match stats" : e.section === "history" ? "Rating" : "Stored rating"}: ${sectionMessage(e.error)}`,
          ),
      ),
    (!ranked || rows.some((row) => !row.rating)) &&
      h.p(`Stored matches may have gaps and include both platforms.${ffa ? " Results unavailable." : ""}`),
    gaps && h.p("— Missing match stats. Open the map link for the scoreboard."),
    rows.length === 0
      ? history?.length === 0 && ranked
        ? h.p("No ranked matches recorded.")
        : matches === null
          ? false
          : h.p("No stored matches for this mode.")
      : table(h, {
          label: `${MODES[mode]} matches`,
          columns: [
            ["Map"],
            ...(ffa ? [] : ([["Result"]] as const)),
            ...(ranked
              ? ([
                  ["Change", "n"],
                  ["RR", "n"],
                ] as const)
              : []),
            ["Agent"],
            ["K/D/A", "n"],
            ...(ranked ? ([["Rank"]] as const) : []),
            ["Date"],
          ],
          rows: rows.map(({ matchId: id, date, map, match, rating }) => {
            return h.tr
              .key(id)
              .children([
                h.td.children(h.a.attr("href", matchPath(region, id)).children(map)),
                !ffa && result(h, match),
                ranked && h.td.class("n").children(rating ? change(h, rating.rrChange) : ""),
                ranked && h.td.class("n").children(String(rating?.rr ?? "")),
                h.td(match?.agent || "—"),
                h.td.class("n").children(match ? `${match.kills}/${match.deaths}/${match.assists}` : "—"),
                ranked && h.td(rating?.tier.name ?? "—"),
                h.td.children(time(h, date)),
              ]);
          }),
        }),
    ranked && ratingChart(h, rows),
  ]);
};
export const playerPage = ({ data, meta }: Read<PlayerOverview>): Page => {
  const { account, platform } = data;
  const { region, platforms } = account;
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
    title: `${riotId} – ${MODES[data.mode]} stats`,
    description: `Rank, act history and ${MODES[data.mode]} matches of ${riotId}.`,
    cacheControl: meta.stale || data.unavailable.length > 0 ? NO_STORE : CACHE_LIVE,
    body: (h) => [
      h.h1.children([riotName(h, account.name), h.span.attr("translate", "no").children(`#${account.tag}`)]),
      h.p(
        `Level ${account.level}, ${REGION_NAMES[region] ?? region}${platforms.length === 1 ? `, ${PLATFORM_NAMES[platform]}` : ""}`,
      ),
      profileNav(h, account.puuid, platform),
      platforms.length === 2 &&
        switcher(
          h,
          "Platform",
          platforms,
          platform,
          (value) => PLATFORM_NAMES[value],
          (value) => playerPath(account.puuid, value, data.mode),
        ),
      ...dataNotices(h, meta),
      section(h, "rank", "Rank", data.rank, (rank) => rankSection(h, rank)),
      matchesSection(h, region, platform, data),
      data.rank !== null &&
        h.section
          .attr("aria-labelledby", "acts")
          .children([h.h2.attr("id", "acts").children("Act history"), acts(h, data.rank)]),
    ],
  };
};
