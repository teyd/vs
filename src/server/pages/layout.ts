/** Server rendering of one page with Effect UI, plus the document shell around it. No client JavaScript. */
import { Effect, Schema } from "effect";
import { type Component, Head, type View } from "effect/ui";
import { Html, HtmlHead, HtmlServer } from "effect/ui/html";
import { CACHE_LIVE, CACHE_MATCH, CACHE_STATIC, FOOTER_HTML, NAV_HTML, NO_STORE, STYLE } from "./shell.ts";

export { CACHE_LIVE, CACHE_MATCH, CACHE_STATIC, NO_STORE, STYLE };

export type H = Component.ViewHelper<unknown, never, Html.Elements, {}, never, {}>;
export type Child = View.Content<never, unknown> | string | false;

export interface Page {
  readonly status: number;
  readonly title: string;
  readonly description: string;
  readonly cacheControl: string;
  readonly refreshSeconds?: number;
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

export const renderDocument = (page: Page) => {
  const refresh =
    page.refreshSeconds !== undefined && page.refreshSeconds > 0
      ? `<meta http-equiv="refresh" content="${Math.round(page.refreshSeconds)}">`
      : "";
  return (
    HtmlServer.renderToHtml(Document, page, { static: true, budget: 0 }) as Effect.Effect<HtmlServer.Rendered<Page>>
  ).pipe(
    Effect.map(
      ({ head, html, htmlAttributes }) =>
        `<!doctype html><html ${htmlAttributes}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#121212"><link rel="icon" href="data:,">${head}${refresh}<style>${STYLE}</style></head><body><div>${NAV_HTML}${html}${FOOTER_HTML}</div></body></html>`,
    ),
  );
};
