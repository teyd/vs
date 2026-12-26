import type { MatchDetail } from "../../shared/api.ts";
import type { H } from "./layout.ts";

type Round = MatchDetail["rounds"][number];
interface Group {
  title: string;
  rounds: readonly Round[];
}

export const reason = (result: string) => {
  switch (result.trim().toLowerCase()) {
    case "elimination":
      return "E";
    case "detonate":
      return "D";
    case "defuse":
      return "F";
    case "time":
    case "time expired":
    case "timeout":
      return "T";
    default:
      return "?";
  }
};

const attacker = (r: Round) => {
  if (r.winningTeam !== "Red" && r.winningTeam !== "Blue") return null;
  if (r.role === "Attacker") return r.winningTeam;
  if (r.role === "Defender") return r.winningTeam === "Blue" ? "Red" : "Blue";
  return null;
};
const switched = (a: Round, b: Round) => attacker(a) !== null && attacker(b) !== null && attacker(a) !== attacker(b);

export const roundGroups = ({ queueId, rounds }: Pick<MatchDetail, "queueId" | "rounds">): Group[] => {
  const mode = queueId?.replace(/^console_/, "");
  const half =
    mode === "competitive" || mode === "unrated" ? 12 : mode === "swiftplay" ? 4 : mode === "spikerush" ? 3 : 0;
  if (!half || rounds.some((r, i) => r.number !== i + 1)) return [{ title: "", rounds }];
  const groups: Group[] = [{ title: "First half", rounds: rounds.slice(0, half) }];
  if (rounds.length > half) {
    const swap = switched(rounds[half - 1]!, rounds[half]!);
    groups.push({ title: "Second half" + (swap ? " · sides switched" : ""), rounds: rounds.slice(half, half * 2) });
  }
  const extra = rounds.slice(half * 2);
  if (extra.length) {
    const alternating = extra.length > 1 && extra.slice(1).every((r, i) => switched(extra[i]!, r));
    const title =
      mode === "competitive" ? "Overtime" + (alternating ? " · sides switch each round" : "") : "Deciding round";
    groups.push({ title, rounds: extra });
  }
  return groups;
};

export const pins = (h: H, data: MatchDetail) => {
  const unknown = data.rounds.filter((r) => reason(r.result) === "?");
  const divPins = h.div.class("pins");
  const divImg = h.div.attr("role", "img");
  const divLoss = h.div.class("loss");
  const divBlue = h.div.class("blue");
  const star = h.div("*");
  return h.section.children([
    h.h2("Rounds"),
    h.small.children([
      h.span.class("loss").children("R Red"),
      " · ",
      h.span.class("blue").children("B Blue"),
      h.br,
      "E Elimination  D Detonate  F Defuse  T Time",
      unknown.length > 0 && "  ? Other or missing",
    ]),
    ...roundGroups(data).map(({ title, rounds }) =>
      h.figure.children([
        title !== "" && h.figcaption(title),
        divPins.children(
          rounds.map((r) => {
            const team = r.winningTeam === "Red" ? "R" : r.winningTeam === "Blue" ? "B" : "?";
            const badge = team === "R" ? divLoss : team === "B" ? divBlue : h.div;
            return divImg
              .attr(
                "aria-label",
                `Round ${r.number}: ${team === "?" ? "Unknown team" : r.winningTeam}, ${r.result || "unknown result"}`,
              )
              .children([h.small(String(r.number)), badge.children([star, h.b(team), h.br, reason(r.result)])]);
          }),
        ),
      ]),
    ),
    unknown.length > 0 &&
      h.small(unknown.map((r) => `Round ${r.number}: ${r.result || "result unavailable"}`).join("; ")),
  ]);
};
