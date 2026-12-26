import { isPuuid, type Platform, type Read } from "../../shared/api.ts";
import type { Profile } from "../features.ts";
import { formatNumber, matchPath, PLATFORM_NAMES, playerPath } from "./format.ts";
import { CACHE_LIVE, NO_STORE, type H, type Page } from "./layout.ts";
import { dataNotices, riotName, switcher, table, time } from "./parts.ts";

export const profileNav = (h: H, id: string, platform: Platform, current = "Overview") =>
  switcher(
    h,
    "Player",
    ["Overview", "Mastery", "Accolades"],
    current,
    (x) => x,
    (x) =>
      x === "Overview"
        ? playerPath(id, platform)
        : `/players/${id}/${x.toLowerCase()}${platform === "console" ? "?platform=console" : ""}`,
  );

const mastery = (h: H, agents: Extract<Profile, { kind: "mastery" }>["agents"]) =>
  agents.length === 0
    ? h.p("No agent mastery reported.")
    : table(h, {
        label: "Agent mastery",
        columns: [["Agent"], ["Short", "n"], ["Long", "n"], ["Track levels", "n"]],
        rows: agents
          .toSorted((a, b) => (b.flourish?.long_level ?? -1) - (a.flourish?.long_level ?? -1))
          .map((a, i) =>
            h.tr
              .key(String(i))
              .children([
                h.td(a.agent.name || "Unknown"),
                h.td.class("n").children(String(a.flourish?.short_level ?? "—")),
                h.td.class("n").children(String(a.flourish?.long_level ?? "—")),
                h.td
                  .class("n wrap")
                  .children(a.tracks.map((t) => `${t.name ? t.name + ": " : ""}${t.level ?? "—"}`).join(", ") || "—"),
              ]),
          ),
      });
const label = (item: { type?: string | null | undefined; id: string }) =>
  item.type
    ? item.type
        .replaceAll("_", " ")
        .replace(/^./, (c) => c.toUpperCase())
        .replace(/^Mvp$/, "MVP")
    : `Unknown (${item.id.slice(0, 8)})`;
const decimal = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const percentage = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });
const metric = (type: string | null | undefined, value: number | null | undefined) =>
  value == null ? "—" : (type === "headshot_percentage" ? percentage : decimal).format(value);
const accolades = (h: H, { summary, matches }: Extract<Profile, { kind: "accolades" }>["awards"], region: string) => {
  const totals = (title: string, items: typeof summary.all_time) =>
    items.length
      ? table(h, {
          label: title,
          columns: [["Accolade"], ["Count", "n"], ["Best", "n"]],
          rows: items.map((a) =>
            h.tr
              .key(a.id)
              .children([
                h.td.class("wrap").children(label(a)),
                h.td.class("n").children(formatNumber(a.count)),
                h.td.class("n").children(metric(a.type, a.best_value)),
              ]),
          ),
        })
      : h.p("No accolades reported.");
  return [
    h.h2("All-time accolades"),
    totals("All time", summary.all_time),
    h.h2("By act"),
    ...summary.seasons.map((s, i) =>
      h.details
        .key(String(i))
        .children([h.summary(s.season.short?.toUpperCase() || "Unknown act"), totals("Act accolades", s.accolades)]),
    ),
    !summary.seasons.length && h.p("No act totals reported."),
    h.h2("Recent matches"),
    matches.length
      ? table(h, {
          label: "Recent accolades",
          columns: [["Date"], ["Accolades"]],
          rows: matches
            .toSorted((a, b) => Date.parse(b.date) - Date.parse(a.date))
            .map((m) =>
              h.tr
                .key(m.id)
                .children([
                  h.td
                    .class("wrap")
                    .children(
                      isPuuid(m.id)
                        ? h.a.attr("href", matchPath(region, m.id)).children(time(h, m.date))
                        : time(h, m.date),
                    ),
                  h.td
                    .class("wrap")
                    .children(
                      m.awards
                        .map(
                          (a) =>
                            `${label(a)}${a.value == null ? "" : `: ${metric(a.type, a.value)}`}${a.is_act_record ? " (act record)" : ""}`,
                        )
                        .join(", ") || "None",
                    ),
                ]),
            ),
        })
      : h.p("No recent matches reported."),
  ];
};
export const profilePage = ({ data, meta }: Read<Profile>): Page => {
  const { account, platform } = data;
  const title = data.kind === "mastery" ? "Mastery" : "Accolades";
  const name = `${account.name}#${account.tag}`;
  return {
    status: 200,
    title: `${name} – ${title}`,
    description: `${title} for ${name} on ${PLATFORM_NAMES[platform]}.`,
    cacheControl: meta.stale ? NO_STORE : CACHE_LIVE,
    body: (h) => [
      h.h1.children([riotName(h, name), ` · ${PLATFORM_NAMES[platform]}`]),
      profileNav(h, account.puuid, platform, title),
      ...dataNotices(h, meta),
      ...(data.kind === "mastery"
        ? [
            h.h2("Agent mastery"),
            h.p("Short and long flourish levels, followed by each agent’s track levels."),
            mastery(h, data.agents),
          ]
        : accolades(h, data.awards, account.region)),
    ],
  };
};
