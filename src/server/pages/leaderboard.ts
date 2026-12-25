import { type LeaderboardPage, type Platform, PLATFORMS, type Read, REGIONS } from "../../shared/api.ts";
import { MAX_LEADERBOARD_PAGE } from "../backend.ts";
import { formatNumber, leaderboardPath, PLATFORM_NAMES, playerPath, REGION_NAMES, tierName } from "./format.ts";
import { CACHE_STATIC, type H, NO_STORE, type Page, CACHE_LIVE } from "./layout.ts";
import { dataNotices, riotName, table, time } from "./parts.ts";

const switcher = <A extends string>(
  h: H,
  label: string,
  values: ReadonlyArray<A>,
  current: A,
  text: (value: A) => string,
  href: (value: A) => string,
) =>
  h.nav.attr("aria-label", label).children(
    h.ul.children(
      values.map((value) =>
        h.li.key(value).children(
          h.a
            .attr("href", href(value))
            .attr("aria-current", value === current ? "page" : undefined)
            .children(text(value)),
        ),
      ),
    ),
  );

const switchers = (h: H, region: string, platform: Platform) => [
  switcher(
    h,
    "Region",
    REGIONS,
    region as (typeof REGIONS)[number],
    (r) => REGION_NAMES[r] ?? r,
    (r) => leaderboardPath(r, platform),
  ),
  switcher(
    h,
    "Platform",
    PLATFORMS,
    platform,
    (p) => PLATFORM_NAMES[p],
    (p) => leaderboardPath(region, p),
  ),
];

/** HenrikDev answers a console leaderboard request with the PC ranking, so none is shown. */
export const consoleLeaderboardPage = (region: string): Page => {
  const name = REGION_NAMES[region] ?? region;
  return {
    status: 200,
    title: `${name} console leaderboard not available`,
    description: `There is no Valorant console leaderboard for ${name} here.`,
    cacheControl: CACHE_STATIC,
    body: (h) => [
      h.h1(`${name} leaderboard`),
      ...switchers(h, region, "console"),
      h.p
        .class("notice")
        .children(
          "There is no console leaderboard here: the data source answers console requests with the PC ranking.",
        ),
    ],
  };
};

export const leaderboardPage = (region: string, platform: Platform, { data, meta }: Read<LeaderboardPage>): Page => {
  const name = REGION_NAMES[region] ?? region;
  const pages = Math.min(MAX_LEADERBOARD_PAGE, Math.max(1, Math.ceil(data.total / Math.max(1, data.pageSize))));
  return {
    status: 200,
    title: `${name} leaderboard, page ${data.page}`,
    description: `Valorant ${PLATFORM_NAMES[platform]} leaderboard for ${name}.`,
    cacheControl: meta.stale ? NO_STORE : CACHE_LIVE,
    body: (h) => [
      h.h1(`${name} leaderboard`),
      ...switchers(h, region, platform),
      ...dataNotices(h, meta),
      h.p.children([`${formatNumber(data.total)} players. Updated `, time(h, data.updatedAt), "."]),
      data.entries.length === 0
        ? h.p("There are no players on this page.")
        : table(h, {
            label: `${name} leaderboard`,
            columns: [["#", "n"], ["Player"], ["Rank"], ["RR", "n"], ["Wins", "n"]],
            rows: data.entries.map((entry) =>
              h.tr
                .key(String(entry.rank))
                .children([
                  h.td.class("n").children(String(entry.rank)),
                  h.td.children([
                    entry.player === null
                      ? "Hidden player"
                      : h.a
                          .attr("href", playerPath(region, entry.player.name, entry.player.tag, platform))
                          .children([riotName(h, entry.player.name), `#${entry.player.tag}`]),
                    entry.banned && " (banned)",
                  ]),
                  h.td(tierName(entry.tierId)),
                  h.td.class("n").children(formatNumber(entry.rr)),
                  h.td.class("n").children(formatNumber(entry.wins)),
                ]),
            ),
          }),
      h.nav.attr("aria-label", "Pages").children(
        h.p.class("links").children([
          data.page > 1 &&
            h.a
              .attr("href", leaderboardPath(region, platform, Math.min(data.page - 1, pages)))
              .attr("rel", "prev")
              .children("Previous page"),
          h.span(`Page ${data.page} of ${pages}`),
          data.page < pages &&
            h.a
              .attr("href", leaderboardPath(region, platform, data.page + 1))
              .attr("rel", "next")
              .children("Next page"),
        ]),
      ),
    ],
  };
};
