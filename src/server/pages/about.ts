import { lifetime, NOT_FOUND_TTL } from "../resource.ts";
import { MAX_ENTRIES } from "../store.ts";
import { VISITOR_LIMIT } from "../limiter.ts";
import type { Page } from "./layout.ts";

const duration = (ms: number): string => {
  const [size, unit] =
    ms >= 86_400_000 ? [86_400_000, "day"] : ms >= 3_600_000 ? [3_600_000, "hour"] : [60_000, "minute"];
  const count = ms / size;
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
};

const CACHED = [
  ["Account (name, tag, level, player ID)", lifetime.account],
  ["Rank", lifetime.mmr],
  ["Rating history", lifetime.history],
  ["Recent matches", lifetime.matches],
  ["Single match", lifetime.match],
  ["Leaderboard page", lifetime.leaderboard],
] as const;

export const aboutPage = (): Page => ({
  status: 200,
  title: "About and privacy",
  description: "Who runs the data, what is cached and for how long.",
  cacheControl: "public, max-age=3600",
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
    h.h2("Visitors"),
    h.p(
      `No cookies, accounts, analytics or scripts. Your IP address is held in memory only, to limit each visitor to ${VISITOR_LIMIT} lookups a minute. The site runs on Cloudflare, which may log requested addresses, including the Riot ID in them.`,
    ),
    h.p("Players who hide their identity are shown as hidden and are not linked."),
  ],
});
