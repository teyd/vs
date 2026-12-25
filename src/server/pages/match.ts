import type { MatchDetail, MatchPlayer, Read, Team } from "../../shared/api.ts";
import { formatNumber, percent, playerPath, ratio, REGION_NAMES } from "./format.ts";
import { type H, NO_STORE, type Page, CACHE_MATCH } from "./layout.ts";
import { dataNotices, riotName, table, time } from "./parts.ts";

const playerCell = (h: H, region: string, player: MatchPlayer) =>
  h.td.children(
    player.name === null || player.tag === null
      ? "Hidden player"
      : h.a
          .attr("href", playerPath(region, player.name, player.tag))
          .children([riotName(h, player.name), h.span.children(`#${player.tag}`)]),
  );

/** `team` is null in free-for-all modes, where the upstream gives every player a team of their own. */
const scoreboard = (h: H, region: string, team: Team | null, players: MatchDetail["players"], rounds: number) => {
  const title = team === null ? "Players" : `${team.teamId} team`;
  return h.section.key(team?.teamId ?? "all").children([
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
        .map((player, index) => {
          const s = player.stats;
          const metrics = rounds
            ? [
                formatNumber(s.damageDealt / rounds),
                String(player.rounds?.firstBloods ?? "—"),
                String(player.rounds?.multiKills ?? "—"),
              ]
            : [];
          const numbers = [
            formatNumber(team === null ? s.score : s.score / Math.max(1, rounds)),
            String(s.kills),
            String(s.deaths),
            String(s.assists),
            ratio(s.kills, s.deaths),
            percent(s.headshots, s.headshots + s.bodyshots + s.legshots),
            formatNumber(s.damageDealt),
          ];
          return h.tr.key(String(index)).children([
            playerCell(h, region, player),
            ...metrics.map((value, i) =>
              h.td
                .key("round" + i)
                .class("n")
                .children(value),
            ),
            h.td(player.agent),
            h.td(player.tier.name),
            ...numbers.map((value, i) => h.td.key(String(i)).class("n").children(value)),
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
        `${data.queue}, ${REGION_NAMES[region] ?? region}, ${Math.round(data.lengthMs / 60_000)} minutes, `,
        time(h, data.startedAt),
        data.completed ? "" : " (not completed)",
      ]),
      ...dataNotices(h, meta),
      ...(sides ?? [null]).map((team) => scoreboard(h, region, team, data.players, rounds)),
      ...(rounds > 0
        ? [
            h.p("ADR: damage per round. FB: first bloods. 2K+: rounds with at least two enemy kills."),
            h.h2("Rounds"),
            h.ol
              .class("rounds")
              .children(
                data.rounds.map((round) =>
                  h.li.key(String(round.number)).children(`${round.winningTeam}, ${round.result}`),
                ),
              ),
          ]
        : []),
    ],
  };
};
