import type { MatchDetail, Rank, RankHistoryEntry } from "../../shared/api.ts";
import type { Child, H } from "./layout.ts";

type Sample = { readonly value: number | null };
type Kind = "rating" | "lead";
type Label = readonly [number, string];
const pct = (x: number) => `${x.toFixed(3)}%`;

export const geometry = (kind: Kind, samples: readonly Sample[]) => {
  const values = samples.flatMap((s) => (s.value === null ? [] : [s.value]));
  if (values.length < 3 || values.some((v) => !Number.isFinite(v))) return null;
  const min = Math.min(...values),
    max = Math.max(...values);
  const extent = Math.max(1, Math.abs(min), Math.abs(max));
  const unit = [1, 2, 5, 10, 20, 50, 100].find((step) => max - min <= 18 * step) ?? 200;
  const low = kind === "rating" ? Math.floor(min / unit) * unit : -extent;
  const high = kind === "rating" ? Math.max(low + 4 * unit, Math.ceil(max / unit) * unit) : extent;
  const top = kind === "lead" ? 10 : 8;
  const bottom = kind === "lead" ? top + 2 * Math.min(64, extent * 16) : 152;
  const y = (v: number) => top + ((high - v) * (bottom - top)) / (high - low);
  const spacing = kind === "lead" ? (bottom - top) / 2 / extent : (bottom - top) / Math.max(16, (high - low) / unit);
  const ticks = [high, low];
  if (kind === "rating") {
    const increment = unit * Math.ceil((high - low) / unit / 4);
    for (let v = Math.ceil(low / increment) * increment; v < high; v += increment) {
      if (y(v) - top >= 18 && bottom - y(v) >= 18) ticks.push(v);
    }
  } else ticks.push(0);
  const points = samples.map(({ value }, i) => ({
    x: (100 * (i + 0.5)) / samples.length,
    y: value === null ? null : y(value),
    value,
  }));
  return { points, ticks: ticks.map((value) => ({ value, y: y(value) })), top, bottom, spacing };
};

// A dashed stroke draws every column of a series in one <path> VNode instead of dozens of <line> VNodes.
const dotSegment = (x: number, start: number, end: number, step: number, size: number, square = false): string => {
  const dash = square ? size : 0;
  const from = start - dash / 2;
  const last = start + Math.floor((end - start + 0.001) / step) * step;
  return `M${x.toFixed(2)} ${from.toFixed(2)}V${(last + dash / 2 + 0.01).toFixed(2)}`;
};

const dotPath = (h: H, d: string, step: number, size: number, color: string, square = false): Child => {
  if (!d) return false;
  const dash = square ? size : 0;
  return h.path.attrs({
    d,
    fill: "none",
    stroke: color,
    "stroke-width": String(size),
    "stroke-linecap": square ? "butt" : "round",
    "stroke-dasharray": `${dash} ${step - dash}`,
    "vector-effect": "non-scaling-stroke",
  });
};

interface Chart {
  kind: Kind;
  title: string;
  samples: readonly Sample[];
  labels: readonly Label[];
  text: string;
  legend?: Child;
}
// Include the left axis and right padding. CSS caps the viewport on narrow screens.
export const leadWidth = (rounds: number) => 55 + 30 * rounds;

const chart = (h: H, { kind, title, samples, labels, text, legend }: Chart): Child => {
  const plot = geometry(kind, samples);
  if (!plot) return false;
  const { top, bottom, ticks, points, spacing } = plot;
  const gaps = points.some((p) => p.value === null);
  let bg = "";
  let dA = "";
  let dB = "";
  let dC = "";
  let dD = "";
  const circles: Child[] = [];
  const gapTexts: Child[] = [];
  const mid = (top + bottom) / 2;
  const gapY = String(mid + 4);
  const gapText = h.svgText.attrs({ y: gapY, "text-anchor": "middle" });
  const tickText = h.svgText.attrs({ x: "-8", "text-anchor": "end" });
  const labelY = String(bottom + 20);
  const circle = h.circle.attrs({ r: "4" });

  for (let i = 0; i < points.length; i++) {
    const { x, y, value } = points[i]!;
    const cx = pct(x);
    const vx = x * 10;
    if (value === null || y === null) {
      gapTexts.push(gapText.attr("x", cx).children("?"));
      continue;
    }
    const gridEnd = kind === "lead" ? bottom : y - 5;
    if (gridEnd >= top) bg += dotSegment(vx, top, gridEnd, spacing, 2.4);
    if (kind === "rating") {
      if (bottom - y >= spacing) dA += dotSegment(vx, y + spacing, bottom, spacing, 3);
      circles.push(circle.attrs({ cx, cy: String(y) }));
    } else {
      const first = Math.min(y, mid + spacing),
        last = Math.max(y, mid - spacing);
      if (value === 0) dA += dotSegment(vx, y, y, 7, 6, true);
      else if (value > 0) dB += dotSegment(vx, first, last, spacing, 5.8);
      else {
        dC += dotSegment(vx, first, last, spacing, 6.7);
        dD += dotSegment(vx, first, last, spacing, 3.7);
      }
    }
  }

  const height = bottom + 26;
  const paths: Child[] =
    kind === "rating"
      ? [dotPath(h, bg, spacing, 2.4, "#333"), dotPath(h, dA, spacing, 3, "#86703d")]
      : [
          dotPath(h, bg, spacing, 2.4, "#333"),
          dotPath(h, dA, 7, 6, "currentColor", true),
          dotPath(h, dB, spacing, 5.8, "#f99"),
          dotPath(h, dC, spacing, 6.7, "LinkText"),
          dotPath(h, dD, spacing, 3.7, "Canvas"),
        ];

  return h.figure.children([
    h.figcaption(title),
    h.svg
      .attrs({
        role: "img",
        "aria-label": title,
        "aria-description": text,
        width: kind === "lead" ? String(leadWidth(samples.length)) : "100%",
        height: String(height),
        fill: "currentColor",
      })
      .children([
        ...ticks.map(({ value, y }) =>
          tickText
            .attr("y", String(y + 4))
            .children(
              kind === "lead" ? (value === 0 ? "tied" : `${value > 0 ? "R" : "B"} +${Math.abs(value)}`) : String(value),
            ),
        ),
        h.svg
          .attrs({
            viewBox: `0 0 1000 ${height}`,
            preserveAspectRatio: "none",
            width: "100%",
            height: String(height),
          })
          .children(paths),
        circles.length > 0 && h.g.attr("fill", "#fc6").children(circles),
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
    gaps && h.p.class("key").children(ratingGap),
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
export const band = (value: number) => (value < 45 ? "loss" : value < 50 ? "amber" : value < 55 ? "" : "win");

export const actChart = (h: H, seasons: readonly Act[]) => {
  if (!seasons.length) return false;
  const acts = seasons.toReversed().map((s, i) => {
    const rate = actRate(s);
    const value = rate === null ? null : Math.round(rate);
    const name = s.season || "Unknown act";
    const short = /^([EV]\d{1,2}) Act (\d)$/.exec(name);
    const label = short ? `${short[1]}·${short[2]}` : `#${i + 1}`;
    const text = value === null ? (s.games === 0 ? "no games" : "unavailable") : `${value}%`;
    return { value, label, name, text, short };
  });
  const values = acts.flatMap(({ value }) => (value === null ? [] : [value]));
  const low = Math.min(50, ...values),
    high = Math.max(50, ...values);
  const y = (v: number) => (high === low ? 48 : 12 + Math.round((72 * (high - v)) / (high - low)));
  const baseline = y(50);
  const strips: Child[] = [];
  const point = h.svgText.attr("text-anchor", "middle");
  const tick = point.attrs({ y: "111", fill: "#bbb" });
  const guide = h.path.attrs({
    d: `M0 ${baseline}H600`,
    stroke: "#888",
    "stroke-dasharray": "3 2",
    "vector-effect": "non-scaling-stroke",
  });
  for (let start = 0; start < acts.length; start += 6) {
    const labels: Child[] = [];
    let path = "";
    let move = true;
    for (const [i, { value, label, text }] of acts.slice(start, start + 6).entries()) {
      const x = pct((100 * (i + 0.5)) / 6);
      const top = y(value ?? 50);
      if (value !== null) path += `${move ? "M" : "L"}${100 * i + 50} ${top}`;
      move = value === null;
      labels.push(
        point
          .class(value === null ? "gap" : band(value))
          .attrs({ x, y: String(top + 5) })
          .children(value === null ? (text === "no games" ? "—" : "?") : text),
        tick.attr("x", x).children(label),
      );
    }
    // Stretch only the strokes; percentage positions keep the type at its natural width.
    strips.push(
      h.svg.attrs({ width: "100%", height: "122" }).children([
        h.svg.attrs({ width: "100%", height: "96", viewBox: "0 0 600 96", preserveAspectRatio: "none" }).children([
          guide,
          path &&
            h.path.attrs({
              d: path,
              stroke: "#aaa",
              fill: "none",
              "stroke-width": "1.5",
              "vector-effect": "non-scaling-stroke",
            }),
        ]),
        ...labels,
      ]),
    );
  }
  const example = acts.find((a) => a.short);
  const description = acts.map((a) => `${a.short ? "" : a.label + " "}${a.name}: ${a.text}`).join("; ");
  return h.figure
    .class("trend")
    .children([
      h.figcaption("Win rate by act"),
      h.div
        .class("key")
        .children(
          `Dashed line at 50%.${high > low ? ` Each strip uses the same ${low}–${high}% scale.` : ""}${example ? ` ${example.label} = ${example.name}.` : ""}`,
        ),
      h.div
        .class("strips")
        .attrs({ role: "img", "aria-label": "Win rate by act", "aria-description": description })
        .children(strips),
      h.p
        .class("key")
        .children([
          h.span.class("loss").children("Under 45%"),
          h.span.class("amber").children("45–49%"),
          h.span("50–54%"),
          h.span.class("win").children("55% and up"),
          acts.some((a) => a.text === "no games") && h.span("— no games"),
          acts.some((a) => a.text === "unavailable") && h.span("? unavailable"),
        ]),
      h.details.children([h.summary("Graph as text"), h.p(description)]),
    ]);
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
