import { Effect } from "effect";
import { profileNav } from "./profile.ts";
import { actChart, actRate, ratingChart } from "./charts.ts";
import { isPuuid as isUuid, MODES, type Mode } from "../../shared/api.ts";
import type {
  MatchSummary,
  NameHistory,
  OverviewSection,
  Platform,
  PlayerOverview,
  Rank,
  RankHistoryEntry,
  Read,
} from "../../shared/api.ts";
import {
  formatDate,
  formatMonthYear,
  percent,
  playerPath,
  formatChange,
  formatNumber,
  matchPath,
  PLATFORM_NAMES,
  REGION_NAMES,
} from "./format.ts";
import { type Child, type H, NO_STORE, type Page, CACHE_LIVE, renderFragment } from "./layout.ts";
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
    h.dd(peak ? `${peak.tier.name}, ${peak.rr > 0 ? `${peak.rr} RR, ` : ""}${peak.season}` : "None recorded"),
  ]);
};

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
  const tdN = h.td.class("n");
  return seasons.length === 0
    ? h.p("No acts recorded.")
    : h.div.children([
        total !== "" && h.p(total),
        table(h, {
          label: "Act history",
          columns: [["Act"], ["Rank"], ["Wins", "n"], ["Games", "n"], ["Win %", "n"]],
          rows: seasons.map((s) =>
            h.tr.children([
              h.td(s.season),
              h.td(s.tier.id < 3 ? "Unranked" : s.tier.name),
              tdN.children(String(s.wins)),
              tdN.children(String(s.games)),
              tdN.children(actRate(s) !== null ? percent(s.wins, s.games) : "—"),
            ]),
          ),
        }),
        actChart(h, seasons),
      ]);
};

const result = (
  h: H,
  tdWin: ReturnType<H["td"]["class"]>,
  tdLoss: ReturnType<H["td"]["class"]>,
  match?: MatchSummary,
) => {
  if (!match?.score) return h.td("—");
  const [own, other] = match.score;
  const word = own > other ? "Won" : own < other ? "Lost" : "Draw";
  return (own > other ? tdWin : own < other ? tdLoss : h.td).children(`${word} ${own}:${other}`);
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
// Prefer a rating's UUID, then the stored game's. Short names alone cannot establish identity.
const season = (row: MatchRow) => (row.rating && isUuid(row.rating.season) ? row.rating.season : row.match?.season);
const historyRange = (rows: readonly MatchRow[]) => {
  const oldest = rows.at(-1);
  const newest = rows[0];
  if (!oldest || !newest) return "";
  const from = formatDate(oldest.date).split(",")[0];
  const to = formatDate(newest.date).split(",")[0];
  return from === to ? ` History date: ${from}.` : ` History dates: ${from} – ${to}.`;
};
const matchesSection = (h: H, region: string, platform: Platform, data: PlayerOverview): Child => {
  const { mode, account, history, matches, act, page = 1 } = data;
  const ranked = mode === "competitive";
  const ffa = mode === "deathmatch";
  const joined = matchRows(history, matches);
  const rows = act ? joined.filter((row) => season(row) === act) : joined;
  const missingAct = act && joined.some((row) => !isUuid(season(row) ?? ""));
  const historyPath = (n: number) => playerPath(account.puuid, platform, mode, act, n) + "#matches";
  const names = data.modes ?? MODES;
  const modes = Object.keys(names);
  const links = (list: Mode[]) =>
    h.ul.children(
      list.map((id) =>
        h.li.children(
          h.a
            .attr("href", playerPath(account.puuid, platform, id, act) + "#matches")
            .attr("aria-current", mode === id ? "page" : "false")
            .children(names[id] ?? id),
        ),
      ),
    );
  const more = modes.slice(7);
  const details = more.includes(mode) ? h.details.attr("open", "") : h.details;
  const gaps = rows.some((row) => !row.match);
  const tdN = h.td.class("n");
  const tdWin = h.td.class("win");
  const tdLoss = h.td.class("loss");
  return h.section.attr("aria-labelledby", "matches").children([
    h.h2.attr("id", "matches").children("Match history"),
    h.form
      .class("history-filter")
      .attr("method", "get")
      .attr("action", `/players/${account.puuid}#matches`)
      .children([
        h.input.attr("type", "hidden").attr("name", "platform").attr("value", platform),
        h.input.attr("type", "hidden").attr("name", "mode").attr("value", mode),
        h.label.attr("for", "act").children("Act"),
        h.select
          .attr("id", "act")
          .attr("name", "act")
          .children([
            h.option.attr("value", "").children("All acts"),
            ...(data.acts ?? []).map(({ id, label }) =>
              h.option
                .attr("value", id)
                .attr("selected", id === act ? "" : undefined)
                .children(label),
            ),
          ]),
        h.button.attr("type", "submit").children("Show"),
      ]),
    h.nav
      .attr("aria-label", "Match mode")
      .children([links(modes.slice(0, 7)), details.children([h.summary("More modes"), links(more)])]),
    ...data.unavailable
      .filter((e) => e.section !== "rank")
      .map((e) =>
        h.p
          .class("notice")
          .children(
            `${e.section === "matches" ? "Match stats" : e.section === "history" ? "Rating" : "Stored rating"}: ${sectionMessage(e.error)}`,
          ),
      ),
    (!ranked || rows.some((row) => !row.rating)) &&
      h.p(`Stored matches may have gaps and include both platforms.${ffa ? " Results unavailable." : ""}`),
    act &&
      (page > 1 || data.older) &&
      h.nav
        .attr("aria-label", "Match history pages")
        .children(
          h.ul.children([
            page > 1 && h.li.children(h.a.attr("href", historyPath(page - 1)).children("Newer")),
            h.li(`History page ${page}`),
            data.older && h.li.children(h.a.attr("href", historyPath(page + 1)).children("Older")),
          ]),
        ),
    missingAct && h.p("Matches without an act ID appear only under All acts."),
    gaps && h.p("— Missing match stats. Open the map link for the scoreboard."),
    rows.length === 0
      ? act
        ? matches === null && !history
          ? false
          : h.p(`No matches for this act and mode on this page.${historyRange(joined)}`)
        : history?.length === 0 && ranked
          ? h.p("No ranked matches recorded.")
          : matches === null
            ? false
            : h.p("No stored matches for this mode.")
      : table(h, {
          label: `${names[mode] ?? mode} matches`,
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
            return h.tr.children([
              h.td.children(h.a.attr("href", matchPath(region, id)).children(map)),
              !ffa && result(h, tdWin, tdLoss, match),
              ranked && tdN.children(rating ? change(h, rating.rrChange) : ""),
              ranked && tdN.children(String(rating?.rr ?? "")),
              h.td(match?.agent || "—"),
              tdN.children(match ? `${match.kills}/${match.deaths}/${match.assists}` : "—"),
              ranked && h.td(rating?.tier.name ?? "—"),
              h.td.children(time(h, date)),
            ]);
          }),
        }),
    ranked && ratingChart(h, rows),
  ]);
};
const nameRange = (from: string, to: string, approx?: boolean): string => {
  const a = formatMonthYear(from);
  const b = formatMonthYear(to);
  const base = a === b ? `seen in matches in ${a}` : `seen in matches between ${a} and ${b}`;
  return approx ? `${base} (within ~85 days)` : base;
};

const isActiveNameState = (status?: NameHistory["status"]): boolean =>
  status === "checking" || status === "probing" || status === "refining";

const spanText = (from?: string, to?: string): string => {
  if (!from || !to) return "";
  const a = formatMonthYear(from);
  const b = formatMonthYear(to);
  return a === b ? a : `${a} – ${b}`;
};

const progressView = (h: H, history: NameHistory): Child => {
  const p = history.progress;
  if (!p) return false;
  const span = spanText(p.spanFrom, p.spanTo);
  const loadedText =
    p.phase === "listing"
      ? p.pagesLoaded === 0
        ? "Loading stored match list..."
        : `Page ${p.pagesLoaded} of ${p.pagesTotal} (${formatNumber(p.matchesLoaded)} of ${formatNumber(history.total)} loaded)`
      : `${formatNumber(p.matchesLoaded)}${p.listCapped ? ` newest of ${formatNumber(history.total)}` : ""} stored (${p.pagesLoaded} page${p.pagesLoaded === 1 ? "" : "s"}${span ? `, ${span}` : ""})`;
  const planText =
    p.phase === "listing"
      ? "Planned once match list loads (≤85-day spacing, 90-day rename cooldown)"
      : p.planCapped
        ? `${p.probesPlanned} probes (capped; remaining >85-day gaps may miss names)`
        : `${p.probesPlanned} probes ≤85 days apart (90-day rename cooldown)`;
  const totalLookups = p.probeLookupsUsed + p.refineLookupsUsed;
  const doneText =
    p.phase === "listing"
      ? "Waiting for match list"
      : p.phase === "refining"
        ? `Coverage complete (${p.probesDone} probes); refining boundaries ${p.boundariesRefined} of ${p.boundariesTotal}, ${totalLookups} lookup${totalLookups === 1 ? "" : "s"} used`
        : `${p.probesDone} of ${p.probesPlanned} probes, ${totalLookups} lookup${totalLookups === 1 ? "" : "s"} used${p.boundariesTotal > 0 ? `, ${p.boundariesTotal} rename boundar${p.boundariesTotal === 1 ? "y" : "ies"} queued` : ""}`;
  return h.div.children([
    h.dl.children([
      h.dt("Matches"),
      h.dd(loadedText),
      h.dt("Plan"),
      h.dd(planText),
      h.dt("Progress"),
      h.dd(doneText),
      h.dt("Current"),
      h.dd(p.currentAction),
    ]),
    p.dataGaps > 0 &&
      h.p(
        `Inactive data gap${p.dataGaps === 1 ? "" : "s"}: ${p.dataGaps} stretch${p.dataGaps === 1 ? "" : "es"} >85 days with no stored matches (longest ${p.maxDataGapDays} days).`,
      ),
    p.recentChecks.length > 0 &&
      h.details.children([
        h.summary(`Recent checks (${p.recentChecks.length})`),
        h.ul.children(
          p.recentChecks.map((c) =>
            h.li.children([
              c.date.slice(0, 10),
              ": ",
              c.riotId ? h.span.attr("translate", "no").children(c.riotId) : "no visible name",
            ]),
          ),
        ),
      ]),
  ]);
};

export const nameHistorySection = (h: H, puuid: string, history: NameHistory, region?: string): Child => {
  const checked = formatNumber(history.checked);
  const total = formatNumber(history.total);
  const active = isActiveNameState(history.status);
  const pollUrl = `/players/${puuid}/names${region ? `?region=${region}` : ""}`;
  const span = spanText(history.spanFrom, history.spanTo);
  const stepNote = history.planCapped ? "probe cap reached" : "probes ≤85 days apart";
  const capNote =
    history.listCapped && history.matchesLoaded
      ? ` Covered newest ${formatNumber(history.matchesLoaded)} of ${total} stored matches.`
      : "";
  const gapNote =
    history.dataGaps && history.dataGaps > 0
      ? ` ${history.dataGaps} inactive gap${history.dataGaps === 1 ? "" : "s"} >85 days (longest ${history.maxDataGapDays} days) cannot rule out changes.`
      : "";
  const caveat = history.planCapped
    ? "Names before the first stored match, during inactive gaps, or beyond the probe cap can be missed."
    : "Names before the first stored match or during inactive stretches >85 days can be missed.";
  return h.section
    .attr("aria-labelledby", "names")
    .attr("data-names-state", history.status)
    .attr("data-names-url", active ? pollUrl : undefined)
    .children([
      h.h2.attr("id", "names").children("Name history"),
      active && progressView(h, history),
      history.status === "empty"
        ? h.p(
            history.total === 0
              ? "No stored matches with a visible name."
              : `No stored matches with a visible name (${checked} of ${total} stored matches checked).`,
          )
        : history.segments.length > 0 &&
          h.table
            .class("wrap")
            .children([
              h.thead.children(h.tr.children([h.th("Riot ID"), h.th("Checked matches")])),
              h.tbody.children(
                history.segments.map((seg) =>
                  h.tr.children([
                    h.td.children([riotName(h, seg.name), h.span.attr("translate", "no").children(`#${seg.tag}`)]),
                    h.td(nameRange(seg.from, seg.to, seg.approx)),
                  ]),
                ),
              ),
            ]),
      active
        ? h.p(
            history.status === "refining"
              ? `All covered names found (${checked} of ${total} stored matches checked); refining rename dates. This section updates on its own.`
              : history.checked > 0
                ? `Checked ${checked} of ${total} stored matches so far. This section updates on its own.`
                : "Checking stored matches for past Riot IDs. This section updates on its own.",
          )
        : history.status === "done" &&
          h.p(
            history.segments.length === 1 && !history.dataGaps && !history.planCapped
              ? `No name changes seen in ${checked} of ${total} stored matches checked${span ? ` (${span}, ${stepNote})` : ""}.${capNote} ${caveat}`
              : `Checked ${checked} of ${total} stored matches${span ? ` (${span}, ${stepNote})` : ""}.${capNote}${gapNote} ${caveat}`,
          ),
    ]);
};

export const renderNameHistoryFragment = (puuid: string, history: NameHistory, region?: string): string =>
  Effect.runSync(renderFragment((h) => nameHistorySection(h, puuid, history, region)));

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
  const checkingNames = isActiveNameState(data.nameHistory?.status);
  return {
    status: 200,
    title: `${riotId} – ${(data.modes ?? MODES)[data.mode] ?? data.mode} stats`,
    description: `Rank, act history and ${(data.modes ?? MODES)[data.mode] ?? data.mode} matches of ${riotId}.`,
    cacheControl: meta.stale || data.unavailable.length > 0 ? NO_STORE : CACHE_LIVE,
    ...(checkingNames ? { pollNames: true } : {}),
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
          (value) => playerPath(account.puuid, value, data.mode, data.act),
        ),
      ...dataNotices(h, meta),
      section(h, "rank", "Rank", data.rank, (rank) => rankSection(h, rank)),
      data.nameHistory !== undefined && nameHistorySection(h, account.puuid, data.nameHistory, region),
      matchesSection(h, region, platform, data),
      data.rank !== null &&
        h.section
          .attr("aria-labelledby", "acts")
          .children([h.h2.attr("id", "acts").children("Act history"), acts(h, data.rank)]),
    ],
  };
};
