import { REGIONS, isPuuid, isRiotName, isRiotTag, type Read } from "../../shared/api.ts";
import type { Premier } from "../features.ts";
import { formatChange, matchPath, playerPath, REGION_NAMES } from "./format.ts";
import { CACHE_LIVE, CACHE_STATIC, NO_STORE, type H, type Page } from "./layout.ts";
import { dataNotices, riotName, table, time } from "./parts.ts";

export const premierForm = (name = "", tag = "", region = "eu", status = 200): Page => ({
  status,
  title: "Premier team search",
  description: "Find a Premier team by name, tag and region.",
  cacheControl: status === 200 ? CACHE_STATIC : NO_STORE,
  body: (h) => [
    h.h1("Premier team search"),
    status !== 200 &&
      h.p
        .class("loss")
        .attr("role", "alert")
        .children(
          status === 404
            ? "Team not found. Check the exact name, tag and region."
            : "Enter a team name, a tag of up to 8 letters or digits and a valid region.",
        ),
    h.form
      .attr("action", "/premier/search")
      .attr("method", "get")
      .children([
        ...(["name", "tag"] as const).map((field) =>
          h.p.key(field).children([
            h.label.attr("for", field).children(field === "name" ? "Team name" : "Tag"),
            h.br,
            h.input
              .attr("type", "text")
              .attr("required", "")
              .attr("autocomplete", "off")
              .attr("spellcheck", "false")
              .attr("maxlength", field === "name" ? "64" : "16")
              .attr("id", field)
              .attr("name", field)
              .value(field === "name" ? name : tag),
          ]),
        ),
        h.p.children([
          h.label.attr("for", "region").children("Region"),
          h.br,
          h.select
            .attr("id", "region")
            .attr("name", "region")
            .children(
              REGIONS.map((r) =>
                h.option
                  .key(r)
                  .attr("value", r)
                  .attr("selected", region === r ? "" : undefined)
                  .children(REGION_NAMES[r]!),
              ),
            ),
        ]),
        h.button.attr("type", "submit").children("Find team"),
      ]),
  ],
});
export const premierSearch = (params: URLSearchParams) => {
  if (!params.size) return premierForm();
  const name = params.get("name")?.trim() ?? "",
    tag = params.get("tag")?.trim().replace(/^#/, "") ?? "",
    region = params.get("region") ?? "";
  if (!isRiotName(name) || !isRiotTag(tag) || !Object.hasOwn(REGION_NAMES, region))
    return premierForm(name.slice(0, 64), tag.slice(0, 16), region, 400);
  return { location: `/premier/${region}/${encodeURIComponent(name)}/${encodeURIComponent(tag)}` };
};
const historyTable = (h: H, region: string, games: Premier["history"]) => {
  if (!games) return h.p.class("notice").children("Match history unavailable.");
  const { league_matches: league, tournament_matches: tournaments } = games;
  if (!league.length && !tournaments.length) return h.p("No matches reported.");
  const change = (game: { points_before: number; points_after: number }) => [
    h.td.class("n").children(String(game.points_after)),
    h.td.class("n").children(formatChange(game.points_after - game.points_before)),
  ];
  return table(h, {
    label: "Premier history",
    columns: [["Date or tournament"], ["Points", "n"], ["Change", "n"]],
    rows: [
      ...league
        .toSorted((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at))
        .map((m, i) =>
          h.tr
            .key(`l${i}`)
            .children([
              h.td
                .class("wrap")
                .children(
                  m.id && isPuuid(m.id)
                    ? h.a.attr("href", matchPath(region, m.id)).children(time(h, m.started_at))
                    : time(h, m.started_at),
                ),
              ...change(m),
            ]),
        ),
      ...tournaments.map((t, i) =>
        h.tr.key(`t${i}`).children([
          h.td.class("wrap").children([
            `Tournament · place ${t.placement}`,
            ...t.matches.filter(isPuuid).map((id, j) =>
              h.a
                .key(id)
                .attr("href", matchPath(region, id))
                .children(` Match ${j + 1}`),
            ),
          ]),
          ...change(t),
        ]),
      ),
    ],
  });
};
export const premierPage = (region: string, { data: { team, history }, meta }: Read<Premier>): Page => {
  const name = `${team.name}#${team.tag}`,
    p = team.placement,
    s = team.stats;
  return {
    status: 200,
    title: `${name} – Premier`,
    description: `Premier roster, record and matches for ${name}.`,
    cacheControl: meta.stale || !history ? NO_STORE : CACHE_LIVE,
    body: (h) => [
      h.h1.children(riotName(h, name)),
      h.p(
        `${REGION_NAMES[region]} · ${team.enrolled ? "Enrolled" : "Not enrolled"} · ${team.ranked ? (p?.place ? `Rank ${p.place}` : "Ranked") : "Unranked"}`,
      ),
      ...dataNotices(h, meta),
      h.dl.children([
        h.dt("Record"),
        h.dd(s ? `${s.wins} wins, ${s.losses} losses` : "Unavailable"),
        h.dt("Rounds"),
        h.dd(s ? `${s.rounds_won} won, ${s.rounds_lost} lost` : "Unavailable"),
        h.dt("Conference"),
        h.dd(p?.conference || "—"),
        h.dt("Division"),
        h.dd(String(p?.division ?? "—")),
        h.dt("Points"),
        h.dd(String(p?.points ?? "—")),
      ]),
      h.h2("Roster"),
      team.member.length
        ? h.ul.children(
            team.member.map((m) => {
              const label = riotName(
                h,
                m.name ? `${m.name}${m.tag ? "#" + m.tag : ""}` : `Unnamed player (${m.puuid.slice(0, 8)})`,
              );
              return h.li
                .key(m.puuid)
                .children(isPuuid(m.puuid) ? h.a.attr("href", playerPath(m.puuid)).children(label) : label);
            }),
          )
        : h.p("No roster reported."),
      h.h2("Match history"),
      historyTable(h, region, history),
    ],
  };
};
