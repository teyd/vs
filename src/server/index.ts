/** The Worker entry: exports the default Worker and the Durable Object class. */
import * as Cloudflare from "@alchemy.run/cloudflare";
import { Effect } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import type { Query } from "../shared/api.ts";
import { handle } from "./app.ts";
import { StatsApi } from "./stats-api.ts";
import { StatsObject } from "./stats-object.ts";

export { StatsObject };

// @effect-diagnostics-next-line anyUnknownInErrorContext:off -- Alchemy's DurableObject class type carries `any` in its requirements
export default class Valstats extends Cloudflare.Worker<Valstats>()(
  "Valstats",
  {
    name: "valstats",
    main: import.meta.url,
    // Newest date the installed workerd (1.20261117.1) accepts.
    compatibility: { date: "2026-11-17" },
    observability: { enabled: true },
    dev: { port: 8787 },
  },
  // @effect-diagnostics-next-line anyUnknownInErrorContext:off -- Alchemy's DurableObject class type carries `any` in its requirements
  Effect.gen(function* () {
    const objects = yield* StatsObject;
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const visitor = request.headers["cf-connecting-ip"] ?? "local";
        const stats = StatsApi.layer((query: Query) => objects.getByName("global").query(query, visitor));
        return yield* handle(request.method, new URL(request.url, "http://valstats")).pipe(Effect.provide(stats));
      }),
    };
  }),
) {}
