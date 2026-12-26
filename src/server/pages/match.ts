import { pins } from "./rounds.ts";
import { leadChart } from "./charts.ts";
import type { MatchDetail, MatchPlayer, Read, Team } from "../../shared/api.ts";
import { formatNumber, percent, playerLink, ratio, REGION_NAMES } from "./format.ts";
import { type H, NO_STORE, type Page, CACHE_MATCH } from "./layout.ts";
import { dataNotices, table, time } from "./parts.ts";

/** `team` is null in free-for-all modes, where the upstream gives every player a team of their own. */
const scoreboard = (h: H, team: Team | null, players: MatchDetail["players"], rounds: number) => {
  const title = team === null ? "Players" : `${team.teamId} team`;
  const tdN = h.td.class("n");
  const bdiNo = h.bdi.attr("translate", "no");
  const playerCell = (player: MatchPlayer) =>
    h.td.children(
      player.name === null || player.tag === null
        ? "Hidden player"
        : h.a
            .attr("href", playerLink(player.puuid, player.name, player.tag))
            .children([bdiNo.children(player.name), h.span(`#${player.tag}`)]),
    );
  return h.section.children([
    h.h2.children(
      team === null
        ? title
        : [
            `${title}, ${team.roundsWon} rounds `,
            team.roundsWon === team.roundsLost
              ? "(draw)"
              : h.span.class(team.won ? "win" : "loss").children(team.won ? "(won)" : "(did not win)"),
          ],
    ),
    table(h, {
      label: `${title} scoreboard`,
      columns: [
        ["Player"],
        ...(rounds
          ? ([
              ["ADR", "n"],
              ["FB", "n"],
              ["2K+", "n"],
            ] as const)
          : []),
        ["Agent"],
        ["Rank"],
        [team === null ? "Score" : "ACS", "n"],
        ["K", "n"],
        ["D", "n"],
        ["A", "n"],
        ["K/D", "n"],
        ["HS%", "n"],
        ["Damage", "n"],
      ],
      rows: players
        .filter((player) => team === null || player.teamId === team.teamId)
        .toSorted((a, b) => b.stats.score - a.stats.score)
        .map((player) => {
          const s = player.stats;
          return h.tr.children([
            playerCell(player),
            ...(rounds
              ? [
                  tdN.children(formatNumber(s.damageDealt / rounds)),
                  tdN.children(String(player.rounds?.firstBloods ?? "—")),
                  tdN.children(String(player.rounds?.multiKills ?? "—")),
                ]
              : []),
            h.td(player.agent),
            h.td(player.tier.name),
            tdN.children(formatNumber(team === null ? s.score : s.score / Math.max(1, rounds))),
            tdN.children(String(s.kills)),
            tdN.children(String(s.deaths)),
            tdN.children(String(s.assists)),
            tdN.children(ratio(s.kills, s.deaths)),
            tdN.children(percent(s.headshots, s.headshots + s.bodyshots + s.legshots)),
            tdN.children(formatNumber(s.damageDealt)),
          ]);
        }),
    }),
  ]);
};

export const matchPage = (region: string, { data, meta }: Read<MatchDetail>): Page => {
  const sides = data.teams.length === 2 ? data.teams : null;
  // Free-for-all round winners are player ids, so they are not listed.
  const rounds = sides === null ? 0 : data.rounds.length;
  const score = sides?.map((team) => team.roundsWon).join(":") ?? "";
  const heading = sides === null ? data.map : `${data.map}, ${score}`;
  return {
    status: 200,
    title: `${heading} – match scoreboard`,
    description: `Scoreboard of a ${data.queue} match on ${data.map}.`,
    cacheControl: meta.stale ? NO_STORE : CACHE_MATCH,
    body: (h) => [
      h.h1(heading),
      h.p.children([
        `${data.queue}, ${REGION_NAMES[region] ?? region}, started `,
        time(h, data.startedAt),
        `, lasted ${Math.round(data.lengthMs / 60_000)} minutes`,
        data.completed ? "" : " (not completed)",
      ]),
      ...dataNotices(h, meta),
      ...(sides ?? [null]).map((team) => scoreboard(h, team, data.players, rounds)),
      ...(rounds > 0
        ? [
            h.p("ADR: damage per round. FB: first bloods. 2K+: rounds with at least two enemy kills."),
            leadChart(h, data),
            pins(h, data),
          ]
        : []),
    ],
  };
};
