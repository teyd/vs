import type { MatchDetail, Rank, RankHistoryEntry } from "../../shared/api.ts";
import type { Child, H } from "./layout.ts";

type Sample = { readonly value: number | null };
type Kind = "rating" | "rate" | "lead";
type Label = readonly [number, string];
const pct = (x: number) => `${x.toFixed(3)}%`;

export const geometry = (kind: Kind, samples: readonly Sample[]) => {
  const values = samples.flatMap((s) => (s.value === null ? [] : [s.value]));
  if (values.length < 3 || values.some((v) => !Number.isFinite(v))) return null;
  const min = Math.min(...values),
    max = Math.max(...values);
  const extent = Math.max(1, Math.abs(min), Math.abs(max));
  const unit = [1, 2, 5, 10, 20, 50, 100].find((step) => max - min <= 18 * step) ?? 200;
  const low = kind === "rating" ? Math.floor(min / unit) * unit : kind === "rate" ? 0 : -extent;
  const high =
    kind === "rating" ? Math.max(low + 4 * unit, Math.ceil(max / unit) * unit) : kind === "rate" ? 100 : extent;
  const top = kind === "lead" ? 10 : 8;
  const bottom = kind === "lead" ? top + 2 * Math.min(64, extent * 16) : kind === "rating" ? 152 : 148;
  const y = (v: number) => top + ((high - v) * (bottom - top)) / (high - low);
  const spacing =
    kind === "rate"
      ? 7
      : kind === "lead"
        ? (bottom - top) / 2 / extent
        : (bottom - top) / Math.max(16, (high - low) / unit);
  const ticks = [high, low];
  if (kind === "rating") {
    const increment = unit * Math.ceil((high - low) / unit / 4);
    for (let v = Math.ceil(low / increment) * increment; v < high; v += increment) {
      if (y(v) - top >= 18 && bottom - y(v) >= 18) ticks.push(v);
    }
  } else ticks.push(kind === "lead" ? 0 : 50);
  const points = samples.map(({ value }, i) => ({
    x: (100 * (i + 0.5)) / samples.length,
    y: value === null ? null : y(value),
    value,
  }));
  return { points, ticks: ticks.map((value) => ({ value, y: y(value) })), top, bottom, spacing };
};

export const band = (value: number) => (value < 45 ? "ring" : value < 50 ? "small" : value < 55 ? "solid" : "square");

// A dashed stroke draws a whole column with one node. Shared stroke styles are hoisted onto one <g> per series.
const dotLine = (h: H, x: string, start: number, end: number, step: number, size: number, square = false) => {
  const dash = square ? size : 0;
  const from = start - dash / 2;
  const last = start + Math.floor((end - start + 0.001) / step) * step;
  return h.line.attrs({ x1: x, x2: x, y1: String(from), y2: String(last + dash / 2 + 0.01) });
};

const dotGroup = (h: H, lines: Child[], step: number, size: number, color: string, square = false): Child => {
  if (!lines.length) return false;
  const dash = square ? size : 0;
  return h.g
    .attrs({
      stroke: color,
      "stroke-width": String(size),
      "stroke-linecap": square ? "butt" : "round",
      "stroke-dasharray": `${dash} ${step - dash}`,
    })
    .children(lines);
};

interface Chart {
  kind: Kind;
  title: string;
  caption?: string;
  samples: readonly Sample[];
  labels: readonly Label[];
  text: string;
  legend?: Child;
}
// Include the left axis and right padding. CSS caps the viewport on narrow screens.
export const leadWidth = (rounds: number) => 55 + 30 * rounds;

const chart = (h: H, { kind, title, caption, samples, labels, text, legend }: Chart): Child => {
  const plot = geometry(kind, samples);
  if (!plot) return false;
  const { top, bottom, ticks, points, spacing } = plot;
  const gaps = points.some((p) => p.value === null);
  const bgLines: Child[] = [];
  const gapTexts: Child[] = [];
  const seriesA: Child[] = [];
  const seriesB: Child[] = [];
  const seriesC: Child[] = [];
  const seriesD: Child[] = [];
  const seriesE: Child[] = [];
  const mid = (top + bottom) / 2;
  const gapY = String(mid + 4);
  const gapText = h.svgText.attrs({ y: gapY, "text-anchor": "middle" });
  const tickText = h.svgText.attrs({ x: "-8", "text-anchor": "end" });
  const labelY = String(bottom + 20);
  const circle = h.circle.attrs({ r: "4" });

  for (let i = 0; i < points.length; i++) {
    const { x, y, value } = points[i]!;
    const cx = pct(x);
    if (value === null || y === null) {
      gapTexts.push(gapText.attr("x", cx).children("?"));
      continue;
    }
    const gridEnd = kind === "lead" ? bottom : y - 5;
    if (gridEnd >= top) bgLines.push(dotLine(h, cx, top, gridEnd, spacing, 2.4));
    if (kind === "rating") {
      if (bottom - y >= spacing) seriesA.push(dotLine(h, cx, y + spacing, bottom, spacing, 3));
      seriesB.push(circle.attrs({ cx, cy: String(y) }));
    } else if (kind === "rate") {
      switch (band(value)) {
        case "ring":
          seriesA.push(dotLine(h, cx, y, bottom, 7, 5.3));
          seriesB.push(dotLine(h, cx, y, bottom, 7, 2.7));
          break;
        case "small":
          seriesC.push(dotLine(h, cx, y, bottom, 7, 3.4));
          break;
        case "solid":
          seriesD.push(dotLine(h, cx, y, bottom, 7, 5.8));
          break;
        case "square":
          seriesE.push(dotLine(h, cx, y, bottom, 7, 6, true));
          break;
      }
    } else {
      const first = Math.min(y, mid + spacing),
        last = Math.max(y, mid - spacing);
      if (value === 0) seriesA.push(dotLine(h, cx, y, y, 7, 6, true));
      else if (value > 0) seriesB.push(dotLine(h, cx, first, last, spacing, 5.8));
      else {
        seriesC.push(dotLine(h, cx, first, last, spacing, 6.7));
        seriesD.push(dotLine(h, cx, first, last, spacing, 3.7));
      }
    }
  }

  const series: Child[] =
    kind === "rating"
      ? [
          dotGroup(h, bgLines, spacing, 2.4, "#333"),
          dotGroup(h, seriesA, spacing, 3, "#86703d"),
          seriesB.length > 0 && h.g.attr("fill", "#fc6").children(seriesB),
        ]
      : kind === "rate"
        ? [
            dotGroup(h, bgLines, spacing, 2.4, "#333"),
            dotGroup(h, seriesA, 7, 5.3, "#f99"),
            dotGroup(h, seriesB, 7, 2.7, "Canvas"),
            dotGroup(h, seriesC, 7, 3.4, "#fc6"),
            dotGroup(h, seriesD, 7, 5.8, "currentColor"),
            dotGroup(h, seriesE, 7, 6, "#8d8", true),
          ]
        : [
            dotGroup(h, bgLines, spacing, 2.4, "#333"),
            dotGroup(h, seriesA, 7, 6, "currentColor", true),
            dotGroup(h, seriesB, spacing, 5.8, "#f99"),
            dotGroup(h, seriesC, spacing, 6.7, "LinkText"),
            dotGroup(h, seriesD, spacing, 3.7, "Canvas"),
          ];

  return h.figure.children([
    h.figcaption(caption ?? title),
    h.svg
      .attrs({
        role: "img",
        "aria-label": title,
        "aria-description": text,
        width: kind === "lead" ? String(leadWidth(samples.length)) : "100%",
        height: String(bottom + 26),
        fill: "currentColor",
      })
      .children([
        ...ticks.map(({ value, y }) =>
          tickText
            .attr("y", String(y + 4))
            .children(
              kind === "lead"
                ? value === 0
                  ? "tied"
                  : `${value > 0 ? "R" : "B"} +${Math.abs(value)}`
                : `${value}${kind === "rate" ? "%" : ""}`,
            ),
        ),
        ...series,
        ...gapTexts,
        ...labels.map(([x, label]) =>
          h.svgText
            .attrs({
              x: pct(x),
              y: labelY,
              "text-anchor": x === 0 ? "start" : x === 100 ? "end" : "middle",
            })
            .children(label),
        ),
      ]),
    legend ?? false,
    gaps && h.p.class("key").children(kind === "rating" ? ratingGap : "? No win rate"),
    h.details.children([h.summary("Graph as text"), h.p(text)]),
  ]);
};

const ratingGap = "? Missing RR or a gap between reported ratings";
export const ratingSamples = (rows: ReadonlyArray<{ readonly rating?: RankHistoryEntry }>) => {
  const samples: Array<{ value: number | null; tier?: string }> = [];
  let previous: RankHistoryEntry | undefined;
  for (const { rating } of rows.toReversed()) {
    if (!rating || rating.tier.id < 3) {
      samples.push({ value: null });
      previous = undefined;
      continue;
    }
    if (previous) {
      // Immortal and Radiant share a scale. Lower-tier promotions and demotions can reset RR.
      const shared = previous.tier.id === rating.tier.id || (previous.tier.id >= 24 && rating.tier.id >= 24);
      const before = shared ? rating.rr - rating.rrChange : rating.rrBefore;
      if (before != null && previous.rr !== before) samples.push({ value: null });
    }
    samples.push({ value: rating.rr, tier: rating.tier.name });
    previous = rating;
  }
  return samples;
};
export const ratingChart = (h: H, rows: ReadonlyArray<{ readonly rating?: RankHistoryEntry }>) => {
  const samples = ratingSamples(rows);
  const tiers = new Set(rows.map((r) => r.rating?.tier.id).filter(Boolean));
  return chart(h, {
    kind: "rating",
    title: "RR after each ranked match",
    samples,
    labels: [
      [0, "oldest"],
      [100, "latest"],
    ],
    legend:
      tiers.size > 1 &&
      h.p.class("key").children("RR is relative to each match’s rank. See the table for tier changes."),
    text: `Oldest to latest: ${samples.map((s) => (s.value === null ? ratingGap : `${s.tier}, ${s.value} RR`)).join("; ")}.`,
  });
};

type Act = Rank["seasons"][number];
export const actRate = (s: Act) => (s.games > 0 && s.wins >= 0 && s.wins <= s.games ? (100 * s.wins) / s.games : null);
export const actChart = (h: H, seasons: readonly Act[]) => {
  const ordered = seasons.toReversed();
  const name = (s: Act) => s.season.replace(/^e(\d+)a(\d+)$/i, "E$1 Act $2");
  if (!ordered.length) return false;
  const samples = ordered.map((s) => ({ value: actRate(s) }));
  const labels: Label[] = [];
  for (const [i, s] of ordered.entries()) {
    const episode = /^e(\d+)a/i.exec(s.season)?.[1];
    if (episode && labels.at(-1)?.[1] !== episode) labels.push([(100 * (i + 0.5)) / ordered.length, episode]);
  }
  return chart(h, {
    kind: "rate",
    title: "Win rate by act",
    caption: `Win rate by act, ${name(ordered[0]!)} to ${name(ordered.at(-1)!).replaceAll(" ", "\u00a0")}`,
    samples,
    labels,
    legend: h.div.children([
      h.p
        .class("key")
        .children([
          h.span.class("loss").children("○ under 45%"),
          h.span.class("amber").children("· 45–49%"),
          h.span("● 50–54%"),
          h.span.class("win").children("■ 55% and up"),
        ]),
      h.p.class("key").children("Dots are 5 points apart. Axis numbers are episodes."),
    ]),
    text: ordered
      .map((s, i) => `${name(s)}: ${samples[i]!.value === null ? "no games" : `${samples[i]!.value!.toFixed(1)}%`}`)
      .join("; "),
  });
};
export const leads = ({ teams, rounds }: Pick<MatchDetail, "teams" | "rounds">) => {
  const [a, b] = teams;
  if (teams.length !== 2 || !a || !b || a.teamId === b.teamId || rounds.length !== a.roundsWon + b.roundsWon) return [];
  const samples: Sample[] = [];
  let diff = 0;
  for (const [i, round] of rounds.entries()) {
    if (round.number !== i + 1) return [];
    if (round.winningTeam === a.teamId) diff++;
    else if (round.winningTeam === b.teamId) diff--;
    else return [];
    samples.push({ value: diff });
  }
  return diff === a.roundsWon - b.roundsWon ? samples : [];
};

export const leadChart = (h: H, data: MatchDetail): Child => {
  const red = data.teams.find((t) => t.teamId === "Red"),
    blue = data.teams.find((t) => t.teamId === "Blue");
  if (data.teams.length !== 2 || !red || !blue) return false;
  const samples = leads({ teams: [red, blue], rounds: data.rounds });
  const labels: Label[] = [];
  const step = Math.max(1, Math.ceil(samples.length / 5));
  for (let i = 0; i < samples.length; i += step) labels.push([(100 * (i + 0.5)) / samples.length, String(i + 1)]);
  return chart(h, {
    kind: "lead",
    title: "Round lead: Red above, Blue below",
    samples,
    labels,
    legend: h.p
      .class("key")
      .children([
        h.span.class("loss").children("● Red leads"),
        h.span.class("blue").children("○ Blue leads"),
        h.span("■ tied"),
      ]),
    text: samples
      .map(
        ({ value }, i) =>
          "Round " +
          (i + 1) +
          ": " +
          (value === 0 ? "tied" : value! > 0 ? "Red +" + value : "Blue +" + Math.abs(value!)),
      )
      .join("; "),
  });
};
