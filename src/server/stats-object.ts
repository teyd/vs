/** The single Durable Object: owns the upstream budget, data cache, and SWR HTML rebuild alarms. */
import { DurableObject } from "cloudflare:workers";
import type { Outcome, Query, RouteDescriptor, SwrOutcome } from "../shared/api.ts";
import { createBackend } from "./backend.ts";
import { createCatalog } from "./catalog.ts";
import { createGateway } from "./gateway.ts";
import { liveSource, sampleSource } from "./source.ts";
import { createStore, type Sql, type SqlRow } from "./store.ts";
import { createSwrCoordinator } from "./swr.ts";

export interface StatsObjectEnv {
  readonly HENRIK_API_KEY?: string;
  readonly HENRIK_REQUESTS_PER_MINUTE?: string;
}

export class StatsObject extends DurableObject<StatsObjectEnv> {
  readonly #backend: ReturnType<typeof createBackend>;
  readonly #swr: ReturnType<typeof createSwrCoordinator>;

  constructor(ctx: DurableObjectState, env: StatsObjectEnv) {
    super(ctx, env);
    const sql: Sql = {
      batch: (statements) => {
        ctx.storage.transactionSync(() => {
          for (const [query, args] of statements) ctx.storage.sql.exec(query, ...args);
        });
      },
      run: (query, bindings) => ctx.storage.sql.exec(query, ...bindings).toArray() as ReadonlyArray<SqlRow>,
    };
    const key = env.HENRIK_API_KEY?.trim() ?? "";
    const parsed = Number(env.HENRIK_REQUESTS_PER_MINUTE);
    const perMinute = Number.isInteger(parsed) && parsed > 0 ? parsed : 30;
    const source = key ? liveSource(key) : sampleSource;
    const store = createStore(sql);
    const gateway = createGateway({ source, store, perMinute });
    this.#backend = createBackend(gateway, Date.now, createCatalog(key ? ctx.storage.kv : undefined));
    this.#swr = createSwrCoordinator({
      sql,
      store,
      backend: this.#backend,
      render: async (route, read) => (await import("./render-route.ts")).renderRouteHtml(route, read),
      scheduleAlarm: async (atMs) => {
        const existing = await ctx.storage.getAlarm();
        if (existing === null || existing > atMs) await ctx.storage.setAlarm(atMs);
      },
    });
  }

  query(query: Query, visitor: string): Promise<Outcome> {
    return this.#backend.query(query, visitor);
  }

  checkHtml(htmlKey: string, route: RouteDescriptor, query: Query, visitor: string): Promise<SwrOutcome> {
    return this.#swr.checkHtml(htmlKey, route, query, visitor);
  }

  override async alarm(): Promise<void> {
    await this.#swr.runAlarm();
  }
}
