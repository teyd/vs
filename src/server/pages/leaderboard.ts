import { BOARD_SIZE } from "../resource.ts";
import { type LeaderboardPage, type Platform, PLATFORMS, type Read, REGIONS } from "../../shared/api.ts";
import { MAX_LEADERBOARD_PAGE } from "../backend.ts";
import { formatNumber, leaderboardPath, PLATFORM_NAMES, playerLink, REGION_NAMES, tierName } from "./format.ts";
import { CACHE_STATIC, type H, NO_STORE, type Page, CACHE_LIVE } from "./layout.ts";
import { switcher, dataNotices, table, time } from "./parts.ts";

const switchers = (h: H, region: string, platform: Platform, act?: string) => [
  switcher(
    h,
    "Region",
    REGIONS,
    region as (typeof REGIONS)[number],
    (r) => REGION_NAMES[r] ?? r,
    (r) => leaderboardPath(r, platform, 1, act),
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

const ASCII = /^[\x20-\x7e]+$/;

export const leaderboardPage = (
  region: string,
  platform: Platform,
  { data, meta }: Read<LeaderboardPage>,
  act?: string,
  position?: number,
): Page => {
  const name = REGION_NAMES[region] ?? region;
  const missing = position !== undefined && !data.entries.some((e) => e.rank === position);
  const pages = Math.min(MAX_LEADERBOARD_PAGE, Math.max(1, Math.ceil(data.total / Math.max(1, data.pageSize))));
  return {
    status: missing ? 400 : 200,
    title: `${name} leaderboard, page ${data.page}`,
    description: `Valorant ${PLATFORM_NAMES[platform]} leaderboard for ${name}.`,
    cacheControl: data.unavailable || missing || meta.stale ? NO_STORE : CACHE_LIVE,
    body: (h) => [
      h.h1(`${name} leaderboard`),
      ...switchers(h, region, platform, act),
      h.form
        .class("board")
        .attr("method", "get")
        .attr("action", `/leaderboard/${region}#position`)
        .children([
          h.label.children([
            "Act ",
            h.select.attr("name", "act").children([
              h.option.attr("value", "").children("Current"),
              ...(data.acts ?? []).map(({ label, id }) =>
                h.option
                  .attr("value", id)
                  .attr("selected", id === act ? "" : undefined)
                  .children(label),
              ),
            ]),
          ]),
          h.label.children([
            "Position ",
            h.input
              .attr("type", "number")
              .attr("name", "position")
              .attr("min", "1")
              .attr("max", String(BOARD_SIZE))
              .attr("inputmode", "numeric")
              .attr("autocomplete", "off")
              .attr("aria-describedby", missing ? "position" : undefined)
              .attr("aria-invalid", missing ? "true" : undefined)
              .value(position === undefined ? "" : String(position)),
          ]),
          h.button.attr("type", "submit").children("Show"),
        ]),
      missing &&
        h.p
          .attr("id", "position")
          .class("loss")
          .children(
            data.total
              ? `Choose a position from 1 to ${formatNumber(data.total)}.`
              : "No positions available for this act.",
          ),
      ...dataNotices(h, meta),
      !data.unavailable &&
        h.p.children([`${formatNumber(data.total)} players. Updated `, time(h, data.updatedAt), "."]),
      data.entries.length === 0
        ? h.p(data.unavailable ? "No leaderboard available for this act." : "There are no players on this page.")
        : (() => {
            const tdN = h.td.class("n");
            const aNo = h.a.attr("translate", "no");
            const bdiNo = h.bdi.attr("translate", "no");
            const trPos = h.tr.attrs({ id: "position", "aria-current": "true" });
            return table(h, {
              label: `${name} leaderboard`,
              columns: [["#", "n"], ["Player"], ["Rank"], ["RR", "n"], ["Wins", "n"]],
              rows: data.entries.map((entry) =>
                (entry.rank === position ? trPos : h.tr).children([
                  tdN.children(String(entry.rank)),
                  h.td.children([
                    entry.player === null
                      ? "Hidden player"
                      : ASCII.test(entry.player.name)
                        ? aNo
                            .attr("href", playerLink(entry.player.puuid, entry.player.name, entry.player.tag))
                            .children(`${entry.player.name}#${entry.player.tag}`)
                        : h.a
                            .attr("href", playerLink(entry.player.puuid, entry.player.name, entry.player.tag))
                            .children([bdiNo.children(entry.player.name), `#${entry.player.tag}`]),
                    entry.banned && " (banned)",
                  ]),
                  h.td(tierName(entry.tierId)),
                  tdN.children(formatNumber(entry.rr)),
                  tdN.children(formatNumber(entry.wins)),
                ]),
              ),
            });
          })(),
      h.nav.attr("aria-label", "Pages").children(
        h.p.class("links").children([
          data.page > 1 &&
            h.a
              .attr("href", leaderboardPath(region, platform, Math.min(data.page - 1, pages), act))
              .attr("rel", "prev")
              .children("Previous page"),
          h.span(`Page ${data.page} of ${pages}`),
          data.page < pages &&
            h.a
              .attr("href", leaderboardPath(region, platform, data.page + 1, act))
              .attr("rel", "next")
              .children("Next page"),
        ]),
      ),
    ],
  };
};
