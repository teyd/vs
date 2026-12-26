/** Effect UI page rendering for a resolved route, statically loaded so DO alarms avoid cold dynamic imports. */
import { Effect } from "effect";
import type { CachedHtml, LeaderboardPage, MatchDetail, PlayerOverview, Read, RouteDescriptor } from "../shared/api.ts";
import type { Premier, Profile, ServiceStatus } from "./features.ts";
import { platformOf } from "./pages/format.ts";
import { NO_STORE, type Page, renderDocument } from "./pages/layout.ts";
import { leaderboardPage } from "./pages/leaderboard.ts";
import { matchPage } from "./pages/match.ts";
import { playerPage } from "./pages/player.ts";
import { premierPage } from "./pages/premier.ts";
import { profilePage } from "./pages/profile.ts";
import { servicePage } from "./pages/service.ts";

/** Fast synchronous 64-bit weak ETag over UTF-16 code units; avoids TextEncoder + crypto.subtle overhead per render. */
export const computeEtag = (body: string): string => {
  let h1 = 0xdeadbeef ^ body.length;
  let h2 = 0x41c6ce57 ^ body.length;
  for (let i = 0; i < body.length; i++) {
    const ch = body.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `W/"${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}"`;
};

export const buildRoutePage = (route: RouteDescriptor, read: Read<unknown>): Page => {
  switch (route.kind) {
    case "status":
      return servicePage(route.region, read as Read<ServiceStatus>);
    case "premier":
      return premierPage(route.region, read as Read<Premier>);
    case "profile":
      return profilePage(read as Read<Profile>);
    case "player":
      return playerPage(read as Read<PlayerOverview>);
    case "match":
      return matchPage(route.region, read as Read<MatchDetail>);
    case "leaderboard":
      return leaderboardPage(
        route.region,
        platformOf(route.platform),
        read as Read<LeaderboardPage>,
        route.act,
        route.position,
      );
  }
};

export interface RenderedRoute {
  readonly status: number;
  readonly cacheable: boolean;
  readonly cached: CachedHtml;
}

export const renderRouteHtml = (route: RouteDescriptor, read: Read<unknown>): RenderedRoute => {
  const page = buildRoutePage(route, read);
  const html = Effect.runSync(renderDocument(page));
  const cacheable = page.status === 200 && page.cacheControl !== NO_STORE;
  const etag = cacheable ? computeEtag(html) : "";
  return {
    status: page.status,
    cacheable,
    cached: {
      html,
      etag,
      cacheControl: page.cacheControl,
      headers: page.headers ?? {},
    },
  };
};

// Warm up Effect UI's SSR runtime during isolate startup (1 s startup budget, outside the 10 ms invocation CPU limit).
const warmupPage: Page = {
  status: 200,
  title: "",
  description: "",
  cacheControl: "",
  body: (h) => [
    h.h1(""),
    h.p.class("links").children([h.a.attr("href", "/").children(""), h.span("")]),
    h.form
      .class("board")
      .attr("method", "get")
      .children([
        h.select.attr("name", "a").children([h.option.attr("value", "").children("")]),
        h.input.attr("type", "number").value(""),
        h.button.attr("type", "submit").children(""),
      ]),
    h.table.children([
      h.thead.children(h.tr.children([h.th.class("n").children(""), h.th("")])),
      h.tbody.children(
        h.tr.children([
          h.td.class("n").children("1"),
          h.td.children([h.a.attr("href", "/").children([h.bdi.attr("translate", "no").children("a"), "#1"])]),
        ]),
      ),
    ]),
  ],
};
for (let i = 0; i < 12; i++) Effect.runSync(renderDocument(warmupPage));
