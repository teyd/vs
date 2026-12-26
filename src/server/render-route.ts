/** Dynamic Effect UI page rendering for a resolved route, shared between app.ts and DO background alarms. */
import { Effect } from "effect";
import type { CachedHtml, LeaderboardPage, MatchDetail, PlayerOverview, Read, RouteDescriptor } from "../shared/api.ts";
import type { Premier, Profile, ServiceStatus } from "./features.ts";
import { platformOf } from "./pages/format.ts";
import { NO_STORE, type Page, renderDocument } from "./pages/layout.ts";

const encoder = new TextEncoder();

export const computeEtag = async (body: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(body));
  const bytes = new Uint8Array(digest, 0, 16);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) hex += bytes[i]!.toString(16).padStart(2, "0");
  return `W/"${hex}"`;
};

export const buildRoutePage = async (route: RouteDescriptor, read: Read<unknown>): Promise<Page> => {
  switch (route.kind) {
    case "status":
      return (await import("./pages/service.ts")).servicePage(route.region, read as Read<ServiceStatus>);
    case "premier":
      return (await import("./pages/premier.ts")).premierPage(route.region, read as Read<Premier>);
    case "profile":
      return (await import("./pages/profile.ts")).profilePage(read as Read<Profile>);
    case "player":
      return (await import("./pages/player.ts")).playerPage(read as Read<PlayerOverview>);
    case "match":
      return (await import("./pages/match.ts")).matchPage(route.region, read as Read<MatchDetail>);
    case "leaderboard":
      return (await import("./pages/leaderboard.ts")).leaderboardPage(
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

export const renderRouteHtml = async (route: RouteDescriptor, read: Read<unknown>): Promise<RenderedRoute> => {
  const page = await buildRoutePage(route, read);
  const html = Effect.runSync(renderDocument(page));
  const cacheable = page.status === 200 && page.cacheControl !== NO_STORE;
  const etag = cacheable ? await computeEtag(html) : "";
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
