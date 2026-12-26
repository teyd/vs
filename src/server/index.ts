/** The Worker entry: exports the default native fetch handler and the Durable Object class. */
import type { Query } from "../shared/api.ts";
import { handle } from "./app.ts";
import { createStatsApi } from "./stats-api.ts";
import { StatsObject, type StatsObjectEnv } from "./stats-object.ts";

export { StatsObject };

export interface WorkerEnv extends StatsObjectEnv {
  readonly VS_REVISION?: string;
  readonly StatsObject: DurableObjectNamespace<StatsObject>;
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const visitor = request.headers.get("cf-connecting-ip") ?? "local";
    const api = createStatsApi((query: Query) => env.StatsObject.getByName("global").query(query, visitor));
    const url = new URL(request.url, "http://valstats");
    return handle(request.method, url, api, request.headers.get("if-none-match") ?? undefined, env.VS_REVISION);
  },
};
