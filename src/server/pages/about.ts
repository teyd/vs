import { finishedBoard, lifetime, NOT_FOUND_TTL } from "../resource.ts";
import { MAX_ENTRIES } from "../store.ts";
import { VISITOR_LIMIT } from "../limiter.ts";
import { CACHE_STATIC, type Page } from "./layout.ts";

const duration = (ms: number): string => {
  const [size, unit] =
    ms >= 86_400_000 ? [86_400_000, "day"] : ms >= 3_600_000 ? [3_600_000, "hour"] : [60_000, "minute"];
  const count = ms / size;
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
};

const CACHED = [
  ["Account (name, tag, level, player ID, region and platforms)", lifetime.account],
  ["Agent mastery and accolades", lifetime.mastery],
  ["Premier teams and history", lifetime.premier],
  ["Service status", lifetime.status],
  ["Queue availability", lifetime.queues],
  ["Rank", lifetime.mmr],
  ["Recent and stored ratings", lifetime.history],
  ["Stored matches per mode", lifetime.matches],
  ["Stored match list (name history)", lifetime.storedMatchesList],
  ["Single match", lifetime.match],
  ["Match-time player names", lifetime.matchIdentity],
  ["Current leaderboard", lifetime.leaderboard],
  ["Past leaderboard", finishedBoard],
] as const;

export const aboutPage = (revision = ""): Page => ({
  status: 200,
  title: "About and privacy",
  description: "Who runs the data, what is cached and for how long.",
  cacheControl: CACHE_STATIC,
  body: (h) => [
    h.h1("About & privacy"),
    /^[a-f0-9]{40}$/.test(revision) &&
      h.p.children([
        "Build ",
        h.a
          .attr("href", `https://github.com/teyd/vs/commit/${revision}`)
          .attr("rel", "noreferrer")
          .children(revision.slice(0, 7)),
      ]),
    h.p("This site isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games."),
    h.p.children([
      "Game data comes from the unofficial ",
      h.a.attr("href", "https://docs.henrikdev.xyz/").attr("rel", "noreferrer").children("HenrikDev API"),
      ". Thanks to HenrikDev for providing it.",
    ]),
    h.p(
      "A Riot ID search opens a player page using the permanent player ID (PUUID). The account supplies the region and platforms. If both platforms are available, you can switch between PC and Console.",
    ),
    h.h2("What is cached"),
    h.p(
      `Answers from HenrikDev are stored so repeat lookups don't ask again, up to ${MAX_ENTRIES} entries. After the fresh period, an entry is only shown if it can't be refreshed, and it is labelled stale.`,
    ),
    h.table
      .class("wrap")
      .children([
        h.thead.children(
          h.tr.children([h.th("Data"), h.th("Fresh"), h.th("Kept for")].map((th, i) => th.key(String(i)))),
        ),
        h.tbody.children(
          CACHED.map(([label, { ttl, stale }]) =>
            h.tr.key(label).children([h.td(label), h.td(duration(ttl)), h.td(duration(stale))]),
          ),
        ),
      ]),
    h.p(
      `A "not found" answer is remembered for ${duration(NOT_FOUND_TTL)}. Expired entries are deleted at the next cleanup, which runs as new data is stored.`,
    ),
    h.h2("Cached pages"),
    h.p(
      "Finished pages may also be cached in your browser and at Cloudflare's edge, on top of the data above. Home, About and Premier search: 1 hour, then up to 1 more day. Player, leaderboard, team and status pages: 1 minute, then 30 seconds while they are refreshed, or 5 minutes if refreshing fails. Match pages: 5 minutes, then up to 1 more hour. Stale or incomplete pages and errors are not cached.",
    ),
    h.p(
      "A cached page can therefore still show a player's name for as long as these windows after they hide their identity. Historical Riot IDs in Name history come from past match snapshots and are kept as match-time records.",
    ),
    h.h2("Name history sampling"),
    h.p(
      "Player pages reconstruct past Riot IDs without fetching every match. First, the site loads stored-match pages (1,000 matches per page, up to 10 pages / 10,000 matches, cached 12 hours). Riot enforces a 90-day cooldown between Riot ID changes, so the site plans K = ceil(spanDays / 85) + 1 probe matches spaced at most 85 days apart in match-date time (always including newest and oldest, capped at 18 probes).",
    ),
    h.p(
      "Whenever two adjacent checked matches at indices a and b show different Riot IDs, the site binary-searches the gap between them, taking at most ceil(log2(b − a)) extra match lookups per change (up to 24 match lookups per player round). Total cost is list pages + probes + boundary lookups, paced in the background while keeping 25% of the upstream budget free for live lookups. Match-time names are immutable snapshots cached for a year.",
    ),
    h.p(
      "Only names present in stored matches can appear. Names used before the first stored match, during long inactive gaps, or between probes on histories exceeding the 18-probe or 10,000-match cap can be missed, and hidden or blank names are skipped.",
    ),
    h.h2("Visitors"),
    h.p(
      `No cookies, accounts, analytics or scripts. Your IP address is held in memory only, to limit each visitor to ${VISITOR_LIMIT} lookups a minute. The site runs on Cloudflare, which may log requested addresses, including Riot IDs in searches and player IDs in links.`,
    ),
    h.p(
      "Hidden players on leaderboards and scoreboards are not linked. Premier rosters can link to player IDs even when names are missing.",
    ),
  ],
});
