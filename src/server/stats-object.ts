/** The single Durable Object: owns the upstream budget and the cache. */
import { DurableObject } from "cloudflare:workers";
import type { Outcome, Query } from "../shared/api.ts";
import { createBackend } from "./backend.ts";
import { createGateway } from "./gateway.ts";
import { liveSource, sampleSource } from "./source.ts";
import { createStore, type Sql, type SqlRow } from "./store.ts";

export interface StatsObjectEnv {
  readonly HENRIK_API_KEY?: string;
  readonly HENRIK_REQUESTS_PER_MINUTE?: string;
}

export class StatsObject extends DurableObject<StatsObjectEnv> {
  readonly #backend: ReturnType<typeof createBackend>;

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
    this.#backend = createBackend(gateway);
  }

  query(query: Query, visitor: string): Promise<Outcome> {
    return this.#backend.query(query, visitor);
  }
}
