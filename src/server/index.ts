/** The Worker entry: exports the default native fetch handler and the Durable Object class. */
import type { CachedHtml, Query } from "../shared/api.ts";
import { handle } from "./app.ts";
import { createStatsApi } from "./stats-api.ts";
import { StatsObject, type StatsObjectEnv } from "./stats-object.ts";

export { StatsObject };

export interface WorkerEnv extends StatsObjectEnv {
  readonly VS_REVISION?: string;
  readonly StatsObject: DurableObjectNamespace<StatsObject>;
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    const visitor = request.headers.get("cf-connecting-ip") ?? "local";
    const stub = env.StatsObject.getByName("global");
    const api = createStatsApi((query: Query) => stub.query(query, visitor), {
      queryOrHtml: (query: Query, htmlKey: string) => stub.queryOrHtml(query, visitor, htmlKey),
      putHtml: (htmlKey: string, page: CachedHtml, freshUntil: number) => {
        ctx.waitUntil(Promise.resolve(stub.putHtml(htmlKey, page, freshUntil)));
      },
    });
    const url = new URL(request.url, "http://valstats");
    return handle(request.method, url, api, request.headers.get("if-none-match") ?? undefined, env.VS_REVISION);
  },
};
