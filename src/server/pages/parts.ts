/** Pieces shared by several pages. */
import type { Meta } from "../../shared/api.ts";
import { formatDate } from "./format.ts";
import type { Child, H } from "./layout.ts";

export const time = (h: H, value: string | number) => {
  const date = new Date(value);
  return h.time.attr("datetime", date.getTime() ? date.toISOString() : "").children(formatDate(date));
};

export const dataNotices = (h: H, meta: Meta): ReadonlyArray<Child> => [
  meta.source === "sample" &&
    h.p.class("notice").children([h.strong("Sample data."), " These players and matches are invented."]),
  meta.stale &&
    h.p
      .class("notice")
      .children([h.strong("Stale data."), " It could not be refreshed. Last fetched ", time(h, meta.fetchedAt), "."]),
];

/** A table that scrolls sideways on narrow screens and stays reachable by keyboard. */
export const table = (
  h: H,
  options: {
    readonly label: string;
    readonly columns: ReadonlyArray<readonly [string, "n"?]>;
    readonly rows: ReadonlyArray<Child>;
  },
) =>
  h.div
    .class("scroll")
    .attr("role", "region")
    .attr("aria-label", options.label)
    .attr("tabindex", "0")
    .children(
      h.table.children([
        h.thead.children(
          h.tr.children(
            options.columns.map(([title, kind]) =>
              h.th
                .key(title)
                .attr("scope", "col")
                .class(kind ?? "")
                .children(title),
            ),
          ),
        ),
        h.tbody.children(options.rows),
      ]),
    );

/** A player-chosen string: never translated, and isolated so it cannot reorder the text around it. */
export const riotName = (h: H, name: string) => h.bdi.attr("translate", "no").children(name);

export const switcher = <A extends string>(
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
