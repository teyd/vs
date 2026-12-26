/** The single Durable Object: owns the upstream budget, data cache, and rendered HTML cache. */
import { DurableObject } from "cloudflare:workers";
import type { CachedHtml, Outcome, PageOutcome, Query } from "../shared/api.ts";
import { createCatalog } from "./catalog.ts";
import { createBackend } from "./backend.ts";
import { createGateway } from "./gateway.ts";
import { liveSource, sampleSource } from "./source.ts";
import { createStore, type Sql, type SqlRow, type Store } from "./store.ts";

export interface StatsObjectEnv {
  readonly HENRIK_API_KEY?: string;
  readonly HENRIK_REQUESTS_PER_MINUTE?: string;
}

const MAX_HOT_HTML = 32;

interface HotHtml {
  readonly page: CachedHtml;
  readonly freshUntil: number;
}

export class StatsObject extends DurableObject<StatsObjectEnv> {
  readonly #backend: ReturnType<typeof createBackend>;
  readonly #store: Store;
  readonly #hotHtml = new Map<string, HotHtml>();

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
    this.#store = createStore(sql);
    const gateway = createGateway({ source, store: this.#store, perMinute });
    this.#backend = createBackend(gateway, Date.now, createCatalog(key ? ctx.storage.kv : undefined));
  }

  #getHtml(htmlKey: string, now: number): CachedHtml | undefined {
    const memo = this.#hotHtml.get(htmlKey);
    if (memo !== undefined) {
      if (now < memo.freshUntil) {
        this.#hotHtml.delete(htmlKey);
        this.#hotHtml.set(htmlKey, memo);
        return memo.page;
      }
      this.#hotHtml.delete(htmlKey);
    }
    const row = this.#store.get(htmlKey);
    if (row === undefined || row.body === null || now >= row.freshUntil) return undefined;
    const page = JSON.parse(row.body) as CachedHtml;
    this.#setHotHtml(htmlKey, { page, freshUntil: row.freshUntil });
    return page;
  }

  #setHotHtml(htmlKey: string, entry: HotHtml) {
    if (this.#hotHtml.has(htmlKey)) this.#hotHtml.delete(htmlKey);
    else if (this.#hotHtml.size >= MAX_HOT_HTML) {
      const oldest = this.#hotHtml.keys().next().value;
      if (oldest !== undefined) this.#hotHtml.delete(oldest);
    }
    this.#hotHtml.set(htmlKey, entry);
  }

  query(query: Query, visitor: string): Promise<Outcome> {
    return this.#backend.query(query, visitor);
  }

  async queryOrHtml(query: Query, visitor: string, htmlKey?: string): Promise<PageOutcome> {
    if (htmlKey !== undefined) {
      const cached = this.#getHtml(htmlKey, Date.now());
      if (cached !== undefined) {
        const wait = this.#backend.checkVisitor(visitor);
        if (wait > 0) return { ok: false, error: { _tag: "RateLimited", retryAfterSeconds: wait } };
        return { ok: true, cached };
      }
    }
    return this.#backend.query(query, visitor);
  }

  putHtml(htmlKey: string, page: CachedHtml, freshUntil: number): void {
    const now = Date.now();
    if (freshUntil <= now) return;
    this.#setHotHtml(htmlKey, { page, freshUntil });
    this.#store.put(htmlKey, { body: JSON.stringify(page), fetchedAt: now, freshUntil, staleUntil: freshUntil }, now);
  }
}
