import { lifetime, NOT_FOUND_TTL } from "../resource.ts";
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
  ["Account (name, tag, level, player ID)", lifetime.account],
  ["Rank", lifetime.mmr],
  ["Recent and stored ratings", lifetime.history],
  ["Stored matches per mode", lifetime.matches],
  ["Single match", lifetime.match],
  ["Leaderboard page", lifetime.leaderboard],
] as const;

export const aboutPage = (): Page => ({
  status: 200,
  title: "About and privacy",
  description: "Who runs the data, what is cached and for how long.",
  cacheControl: CACHE_STATIC,
  body: (h) => [
    h.h1("About & privacy"),
    h.p("This site isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games."),
    h.p.children([
      "Game data comes from the unofficial ",
      h.a.attr("href", "https://docs.henrikdev.xyz/").attr("rel", "noreferrer").children("HenrikDev API"),
      ". Thanks to HenrikDev for providing it.",
    ]),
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
      "Finished pages may also be cached in your browser and at Cloudflare's edge, on top of the data above. The home and about pages: 1 hour, then up to 1 more day. Player and leaderboard pages: 1 minute, then 30 seconds while they are refreshed, or 5 minutes if refreshing fails. Match pages: 5 minutes, then up to 1 more hour. Stale or incomplete pages and errors are not cached.",
    ),
    h.p(
      "A cached page can therefore still show a player's name for as long as these windows after they hide their identity.",
    ),
    h.h2("Visitors"),
    h.p(
      `No cookies, accounts, analytics or scripts. Your IP address is held in memory only, to limit each visitor to ${VISITOR_LIMIT} lookups a minute. The site runs on Cloudflare, which may log requested addresses, including the Riot ID in them.`,
    ),
    h.p("Players who hide their identity are shown as hidden and are not linked."),
  ],
});
