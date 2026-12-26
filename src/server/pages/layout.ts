/** Server rendering of one page with Effect UI, plus the document shell around it. No client JavaScript. */
import { Effect, Schema } from "effect";
import { type Component, Head, type View } from "effect/ui";
import { Html, HtmlHead, HtmlServer } from "effect/ui/html";

export type H = Component.ViewHelper<unknown, never, Html.Elements, {}, never, {}>;
export type Child = View.Content<never, unknown> | string | false;

export interface Page {
  readonly status: number;
  readonly title: string;
  readonly description: string;
  readonly cacheControl: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: (h: H) => ReadonlyArray<Child>;
}

export const NO_STORE = "no-store";
/** For Workers Cache and browsers. No `s-maxage` or `must-revalidate`: they would forbid serving stale. */
export const CACHE_STATIC = "public, max-age=3600, stale-while-revalidate=86400, stale-if-error=86400";
export const CACHE_LIVE = "public, max-age=60, stale-while-revalidate=30, stale-if-error=300";
export const CACHE_MATCH = "public, max-age=300, stale-while-revalidate=3600, stale-if-error=3600";

export const STYLE = `:root{color-scheme:dark;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;line-height:1.5}
body{max-width:62rem;margin:0 auto;padding:0 max(1rem,env(safe-area-inset-right)) 2rem max(1rem,env(safe-area-inset-left));overflow-wrap:break-word}
h1{font-size:1.5rem;margin:1.5rem 0 .5rem;text-wrap:balance}
h2{font-size:1.15rem;margin:2rem 0 .5rem}
nav ul,.links{display:flex;flex-wrap:wrap;gap:0 1rem;list-style:none;margin:0;padding:.75rem 0}
[aria-current=page]{font-weight:700;text-decoration:none}
a{touch-action:manipulation}
a:hover{text-decoration-thickness:2px}
:focus-visible{outline:2px solid #fc6;outline-offset:2px}
.skip{position:absolute;left:-999rem}
.skip:focus{position:static}
input,select,button{font:inherit;padding:.25rem .5rem;max-width:100%}
.board{display:flex;align-items:center;gap:.75rem;flex-wrap:wrap;margin:1rem 0}
.board input{width:7ch}
tr#position{scroll-margin-top:30vh;background:#493914;color:#fc6}
tr#position a{color:inherit}
.scroll{overflow-x:auto}
summary{cursor:pointer}
nav details{margin-bottom:.75rem}
@media(max-width:40rem){
[aria-label="Queues"] table,[aria-label="Agent mastery"] table,[aria-label="Premier history"] table,[aria-label="Recent accolades"] table{font-size:.875rem}
[aria-label="Queues"] th{white-space:normal}
[aria-label="Queues"] td{vertical-align:top}
[aria-label="Queues"] summary{white-space:nowrap}
[aria-label="Recent accolades"] td:first-child{width:12ch}
th,td{padding:.25rem}
main section :is(th,td):first-child{position:sticky;left:0;background:Canvas}
[aria-label$="scoreboard"] td:first-child{min-width:14ch;max-width:14ch;white-space:normal;overflow-wrap:anywhere}
[aria-label$="scoreboard"] td a span{display:inline-block}
[aria-labelledby=acts] table,[aria-labelledby=matches] table{font-size:.875rem}}
table{border-collapse:collapse;width:100%;white-space:nowrap}
th,td{padding:.25rem .5rem;text-align:left;border-bottom:1px solid #444}
.wrap{white-space:normal}
.n{text-align:right;font-variant-numeric:tabular-nums}
.win{color:#8d8}
.error{display:block}
.loss{color:#f99}
.notice{border:1px dashed #fc6;padding:.25rem .75rem}
figure{margin:1rem 0 1.25rem}
figcaption{margin-bottom:.5rem}
figure svg{display:block;box-sizing:border-box;padding:0 .25rem 0 6ch;overflow:visible;font-size:.875rem}
.key{display:flex;flex-wrap:wrap;gap:0 1.25rem;margin:.25rem 0;font-size:.875rem}
figure details{font-size:.875rem;color:#999}
.amber{color:#fc6}
.blue{color:LinkText}
figure svg[width]:not([width="100%"]){max-width:100%;padding-inline:51px 4px}
.pins{display:grid;grid-template-columns:repeat(12,minmax(0,30px));justify-content:start;text-align:center}
.pins>div>div>div{line-height:1}
dl{display:grid;grid-template-columns:max-content 1fr;gap:0 1rem}
dd{margin:0}
footer{margin-top:3rem;border-top:1px solid #444}
@view-transition{navigation:auto}
@media (prefers-reduced-motion:reduce){@view-transition{navigation:none}}`;

const nav = (h: H) =>
  h.header.children([
    h.a.class("skip").attr("href", "#main").children("Skip to content"),
    h.nav
      .attr("aria-label", "Site")
      .children(
        h.ul.children([
          h.li.children(h.a.attr("href", "/").children("Player search")),
          h.li.children(h.a.attr("href", "/leaderboard/eu").children("Leaderboard")),
          h.li.children(h.a.attr("href", "/premier").children("Premier")),
        ]),
      ),
  ]);

const footer = (h: H) =>
  h.footer.children([
    h.p
      .class("links")
      .children([
        h.a.attr("href", "/status/eu").children("Status"),
        h.a.attr("href", "/about").children("About & privacy"),
      ]),
    h.p.children("This site isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games."),
    h.p.children([
      "Data from the unofficial ",
      h.a.attr("href", "https://docs.henrikdev.xyz/").attr("rel", "noreferrer").children("HenrikDev API"),
      ".",
    ]),
  ]);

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
  view: (h, model) =>
    h.div.children([nav(h as H), h.main.attr("id", "main").children((model as Page).body(h as H)), footer(h as H)]),
});

export const renderDocument = (page: Page) =>
  (
    HtmlServer.renderToHtml(Document, page, { static: true, budget: 0 }) as Effect.Effect<HtmlServer.Rendered<Page>>
  ).pipe(
    Effect.map(
      ({ head, html, htmlAttributes }) =>
        `<!doctype html><html ${htmlAttributes}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#121212"><link rel="icon" href="data:,">${head}<style>${STYLE}</style></head><body>${html}</body></html>`,
    ),
  );

// Warm up Effect UI's synchronous renderer across all element kinds during isolate startup (1 s budget) instead of the first request (10 ms).
Effect.runSync(
  renderDocument({
    status: 200,
    title: "",
    description: "",
    cacheControl: NO_STORE,
    body: (h) => [
      h.h1(""),
      h.h2(""),
      h.form
        .attrs({ method: "get", action: "/" })
        .children([
          h.label.children([h.select.attr("name", "a").children(h.option.attr("value", "").children(""))]),
          h.input.attrs({ type: "number", name: "p" }).value(""),
          h.button.attr("type", "submit").children(""),
        ]),
      h.dl.children([h.dt(""), h.dd("")]),
      h.div
        .class("scroll")
        .children(
          h.table.children([
            h.thead.children(h.tr.children(h.th.attr("scope", "col").class("n").children(""))),
            h.tbody.children(
              h.tr.children([
                h.td.class("n").children(h.bdi.attr("translate", "no").children("")),
                h.td.children(h.time.attr("datetime", "").children("")),
              ]),
            ),
          ]),
        ),
      h.figure.children([
        h.figcaption(""),
        h.svg
          .attrs({ role: "img", width: "100%", height: "10" })
          .children([
            h.g
              .attrs({ stroke: "#333", "stroke-width": "2" })
              .children(h.line.attrs({ x1: "0", x2: "0", y1: "0", y2: "1" })),
            h.circle.attrs({ cx: "0", cy: "0", r: "1" }),
            h.svgText.attrs({ x: "0", y: "0" }).children(""),
          ]),
        h.details.children([h.summary(""), h.p("")]),
      ]),
    ],
  }),
);
