/** Server rendering of one page with Effect UI, plus the document shell around it. */
import { Effect, Schema } from "effect";
import { type Component, Head, type View } from "effect/ui";
import { Html, HtmlHead, HtmlServer } from "effect/ui/html";
import {
  CACHE_LIVE,
  CACHE_MATCH,
  CACHE_STATIC,
  FOOTER_HTML,
  NAME_POLL_SCRIPT,
  NAV_HTML,
  NO_STORE,
  STYLE,
} from "./shell.ts";

export { CACHE_LIVE, CACHE_MATCH, CACHE_STATIC, NO_STORE, STYLE };

export type H = Component.ViewHelper<unknown, never, Html.Elements, {}, never, {}>;
export type Child = View.Content<never, unknown> | string | false;

export interface Page {
  readonly status: number;
  readonly title: string;
  readonly description: string;
  readonly cacheControl: string;
  readonly pollNames?: boolean;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: (h: H) => ReadonlyArray<Child>;
}

const Document = Html.component({
  name: "Page",
  props: Schema.Any,
  model: Schema.Any,
  message: Schema.Never,
}).make({
  init: ($) => $.props as Page,
  update: ($) => $.model,
  head: ($) => [
    HtmlHead.lang("en"),
    Head.title(($.model as Page).title),
    HtmlHead.meta({ name: "description", content: ($.model as Page).description }),
  ],
  view: (h, model) => h.main.attr("id", "main").children((model as Page).body(h as H)),
});

const Fragment = Html.component({
  name: "Fragment",
  props: Schema.Any,
  model: Schema.Any,
  message: Schema.Never,
}).make({
  init: ($) => $.props as (h: H) => Child,
  update: ($) => $.model,
  view: (h, model) => h.div.children([(model as (h: H) => Child)(h as H)]),
});

export const renderFragment = (render: (h: H) => Child) =>
  (
    HtmlServer.renderToHtml(Fragment, render, { static: true, budget: 0 }) as Effect.Effect<
      HtmlServer.Rendered<(h: H) => Child>
    >
  ).pipe(Effect.map(({ html }) => html.slice(5, -6)));

export const renderDocument = (page: Page) => {
  const script = page.pollNames ? `<script>${NAME_POLL_SCRIPT}</script>` : "";
  return (
    HtmlServer.renderToHtml(Document, page, { static: true, budget: 0 }) as Effect.Effect<HtmlServer.Rendered<Page>>
  ).pipe(
    Effect.map(
      ({ head, html, htmlAttributes }) =>
        `<!doctype html><html ${htmlAttributes}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#121212"><link rel="icon" href="data:,">${head}<style>${STYLE}</style></head><body><div>${NAV_HTML}${html}${FOOTER_HTML}</div>${script}</body></html>`,
    ),
  );
};
