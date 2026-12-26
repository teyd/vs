import { REGIONS, type Read } from "../../shared/api.ts";
import type { ServiceStatus } from "../features.ts";
import { REGION_NAMES } from "./format.ts";
import { CACHE_LIVE, NO_STORE, type H, type Page } from "./layout.ts";
import { dataNotices, switcher, table, time } from "./parts.ts";

const reports = (h: H, items: NonNullable<ServiceStatus["reports"]>["incidents"]) =>
  items.length
    ? items.map((r, i) =>
        h.article
          .key(String(i))
          .children([
            h.h3(r.title || "English title unavailable"),
            h.p.children([
              "Updated ",
              time(h, r.date),
              r.platforms.length ? ` · ${r.platforms.join(", ")}` : "",
              r.status ? ` · ${r.status}` : "",
            ]),
            ...r.updates.map((u, j) => h.p.key(String(j)).children([time(h, u.date), ` — ${u.text}`])),
            !r.updates.length && h.p("No English updates available."),
          ]),
      )
    : [h.p("None reported.")];

const party = ({ min, max, invalid }: NonNullable<ServiceStatus["queues"]>[number]["party_size"]) => {
  if (min === max) return String(min);
  if (!invalid.length) return `${min}–${max}`;
  return (
    Array.from({ length: Math.min(100, max - min + 1) }, (_, i) => min + i)
      .filter((n) => !invalid.includes(n))
      .join(", ") || "—"
  );
};
const premierModes: Record<string, string> = {
  "premier-seasonmatch": "Premier season match",
  "premier-weeklypatient": "Premier weekly",
  "premier-tournament": "Premier tournament",
  "premier-scrim": "Premier scrim",
};
const queues = (h: H, items: ServiceStatus["queues"]) => {
  if (!items) return h.p.class("notice").children("Queue status unavailable.");
  if (!items.length) return h.p("No queues reported.");
  return table(h, {
    label: "Queues",
    columns: [["Mode"], ["Enabled"], ["Party size"], ["Maps"]],
    rows: items.map((q) => {
      const mode = q.mode === "Unknown" ? (premierModes[q.mode_id] ?? q.mode_id) : q.mode;
      const maps = q.maps.filter((m) => m.enabled && m.map.name && m.map.name !== "Unknown").map((m) => m.map.name);
      return h.tr
        .key(q.mode_id)
        .children([
          h.td.class("wrap").children([h.strong(mode), h.br, q.ranked ? "Ranked" : "Unranked"]),
          h.td(q.enabled ? "Yes" : "No"),
          h.td.class("wrap").children(party(q.party_size)),
          h.td
            .class("wrap")
            .children(
              maps.length > 2
                ? h.details.children([
                    h.summary.attr("aria-label", `${mode}: ${maps.length} maps`).children(`${maps.length} maps`),
                    maps.join(", "),
                  ])
                : maps.join(", ") || "—",
            ),
        ]);
    }),
  });
};
export const servicePage = (region: string, { data, meta }: Read<ServiceStatus>): Page => ({
  status: 200,
  title: `Status – ${REGION_NAMES[region]}`,
  description: "Valorant incidents, maintenance and queues.",
  cacheControl: meta.stale || !data.reports || !data.queues ? NO_STORE : CACHE_LIVE,
  body: (h) => [
    h.h1(`Status · ${REGION_NAMES[region]}`),
    switcher(
      h,
      "Region",
      REGIONS,
      region,
      (r) => REGION_NAMES[r]!,
      (r) => `/status/${r}`,
    ),
    ...dataNotices(h, meta),
    ...(data.reports
      ? [
          h.h2("Incidents"),
          ...reports(h, data.reports.incidents),
          h.h2("Maintenance"),
          ...reports(h, data.reports.maintenances),
        ]
      : [h.p.class("notice").children("Incident and maintenance reports unavailable.")]),
    h.h2("Queues"),
    h.section.attr("aria-label", "Queue availability").children(queues(h, data.queues)),
  ],
});
