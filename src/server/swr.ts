/**
 * Stale-while-revalidate HTML cache + 2-stage background rebuild coordinator for the Durable Object.
 *
 * Invocation split (keeps every Free-tier invocation under 10 ms CPU):
 * 1. Worker fetch -> DO `checkHtml`: returns fresh HTML, stale HTML (+ enqueues rebuild), recent error/no-store, or "building" (0 Schema, 0 Effect UI).
 * 2. DO alarm (stage "fetch"): runs upstream fetch + Effect Schema decode + SQLite data cache, transitions job to "render", schedules next alarm.
 * 3. DO alarm (stage "render"): lazy-imports Effect UI + 1 route module, renders HTML + ETag, stores in HTML cache (or short-lived no-store/error slot).
 */
import type { CachedHtml, ErrorBody, Outcome, Query, Read, RouteDescriptor, SwrOutcome } from "../shared/api.ts";
import type { RenderedRoute } from "./render-route.ts";
import type { Sql, Store } from "./store.ts";

const MAX_HOT_HTML = 32;
const MAX_RECENT = 32;
const MAX_PENDING_STALE = 16;
const RECENT_TTL_MS = 15_000;
const JOB_STALE_MS = 30_000;

interface HotHtml {
  readonly page: CachedHtml;
  readonly freshUntil: number;
  readonly staleUntil: number;
}

type RecentOutcome =
  | { readonly kind: "error"; readonly error: ErrorBody; readonly expiresAt: number }
  | { readonly kind: "nostore"; readonly page: CachedHtml; readonly expiresAt: number };

interface StoredJob {
  readonly htmlKey: string;
  readonly route: RouteDescriptor;
  readonly query: Query;
  readonly stage: "fetch" | "render";
  readonly data?: Read<unknown>;
  readonly createdAt: number;
}

export interface SwrBackend {
  readonly checkVisitor: (visitor: string) => number;
  readonly queryInternal: (query: Query) => Promise<Outcome>;
}

export const createSwrCoordinator = (options: {
  readonly sql: Sql;
  readonly store: Store;
  readonly backend: SwrBackend;
  readonly render: (route: RouteDescriptor, read: Read<unknown>) => Promise<RenderedRoute> | RenderedRoute;
  readonly scheduleAlarm: (atMs: number) => Promise<void> | void;
  readonly now?: () => number;
}) => {
  const { sql, store, backend, render, scheduleAlarm } = options;
  const now = options.now ?? (() => Date.now());
  const hotHtml = new Map<string, HotHtml>();
  const recent = new Map<string, RecentOutcome>();
  const inQueue = new Set<string>();

  // Ensure jobs table exists without a write transaction if already created.
  const hasJobs = sql.run("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'jobs'", []);
  if (hasJobs.length === 0) {
    sql.run(
      "CREATE TABLE IF NOT EXISTS jobs (key TEXT PRIMARY KEY, stage TEXT NOT NULL, payload TEXT NOT NULL, created_at REAL NOT NULL) WITHOUT ROWID",
      [],
    );
  }

  const setHotHtml = (key: string, entry: HotHtml) => {
    if (hotHtml.has(key)) hotHtml.delete(key);
    else if (hotHtml.size >= MAX_HOT_HTML) {
      const oldest = hotHtml.keys().next().value;
      if (oldest !== undefined) hotHtml.delete(oldest);
    }
    hotHtml.set(key, entry);
  };

  const setRecent = (key: string, entry: RecentOutcome) => {
    if (recent.has(key)) recent.delete(key);
    else if (recent.size >= MAX_RECENT) {
      const oldest = recent.keys().next().value;
      if (oldest !== undefined) recent.delete(oldest);
    }
    recent.set(key, entry);
  };

  const getHtml = (key: string, t: number): { readonly state: "fresh" | "stale"; readonly page: CachedHtml } | null => {
    const memo = hotHtml.get(key);
    if (memo !== undefined) {
      if (t < memo.freshUntil) {
        hotHtml.delete(key);
        hotHtml.set(key, memo);
        return { state: "fresh", page: memo.page };
      }
      if (t < memo.staleUntil) {
        hotHtml.delete(key);
        hotHtml.set(key, memo);
        return { state: "stale", page: memo.page };
      }
      hotHtml.delete(key);
    }
    const row = store.get(key);
    if (row === undefined || row.body === null || t >= row.staleUntil) return null;
    const page = JSON.parse(row.body) as CachedHtml;
    setHotHtml(key, { page, freshUntil: row.freshUntil, staleUntil: row.staleUntil });
    return { state: t < row.freshUntil ? "fresh" : "stale", page };
  };

  const enqueue = async (htmlKey: string, route: RouteDescriptor, query: Query, delayMs: number, stale = false) => {
    const t = now();
    if (inQueue.has(htmlKey)) return;
    if (stale && inQueue.size >= MAX_PENDING_STALE) return;
    const existing = sql.run("SELECT created_at FROM jobs WHERE key = ?", [htmlKey]);
    if (existing.length > 0 && t - Number(existing[0]!["created_at"]) < JOB_STALE_MS) {
      inQueue.add(htmlKey);
      return;
    }
    inQueue.add(htmlKey);
    const job: StoredJob = { htmlKey, route, query, stage: "fetch", createdAt: t };
    sql.run("INSERT OR REPLACE INTO jobs (key, stage, payload, created_at) VALUES (?, ?, ?, ?)", [
      htmlKey,
      "fetch",
      JSON.stringify(job),
      t,
    ]);
    await scheduleAlarm(t + delayMs);
  };

  const checkHtml = async (
    htmlKey: string,
    route: RouteDescriptor,
    query: Query,
    visitor: string,
  ): Promise<SwrOutcome> => {
    const wait = backend.checkVisitor(visitor);
    if (wait > 0) return { ok: false, error: { _tag: "RateLimited", retryAfterSeconds: wait } };
    const t = now();

    const cached = getHtml(htmlKey, t);
    if (cached !== null) {
      if (cached.state === "fresh") return { ok: true, state: "fresh", cached: cached.page };
      // Stale-while-revalidate: serve stale HTML immediately, schedule background rebuild.
      await enqueue(htmlKey, route, query, 50, true);
      return { ok: true, state: "stale", cached: cached.page };
    }

    const prev = recent.get(htmlKey);
    if (prev !== undefined) {
      recent.delete(htmlKey);
      if (t < prev.expiresAt) {
        if (prev.kind === "error") return { ok: false, error: prev.error };
        return { ok: true, state: "nostore", cached: prev.page };
      }
    }

    await enqueue(htmlKey, route, query, 20);
    return { ok: true, state: "building" };
  };

  const runAlarm = async (): Promise<boolean> => {
    // Run at most ONE job step per alarm invocation so CPU stays well under 10 ms.
    const rows = sql.run("SELECT key, stage, payload FROM jobs ORDER BY created_at ASC LIMIT 1", []);
    if (rows.length === 0) return false;
    const key = String(rows[0]!["key"]);
    const job = JSON.parse(String(rows[0]!["payload"])) as StoredJob;

    const finishJob = () => {
      sql.run("DELETE FROM jobs WHERE key = ?", [key]);
      inQueue.delete(key);
    };

    try {
      if (job.stage === "fetch") {
        const outcome = await backend.queryInternal(job.query);
        if (!outcome.ok) {
          setRecent(key, { kind: "error", error: outcome.error, expiresAt: now() + RECENT_TTL_MS });
          finishJob();
        } else {
          const next: StoredJob = { ...job, stage: "render", data: outcome.value };
          sql.run("UPDATE jobs SET stage = ?, payload = ? WHERE key = ?", ["render", JSON.stringify(next), key]);
          await scheduleAlarm(now() + 20);
          return true;
        }
      } else {
        if (job.data === undefined) {
          finishJob();
        } else {
          const rendered = await render(job.route, job.data);
          const freshUntil = job.data.meta.freshUntil;
          const staleUntil = job.data.meta.staleUntil;
          const doneAt = now();
          if (rendered.cacheable && freshUntil !== undefined && staleUntil !== undefined && freshUntil > doneAt) {
            setHotHtml(key, { page: rendered.cached, freshUntil, staleUntil });
            store.put(
              key,
              { body: JSON.stringify(rendered.cached), fetchedAt: doneAt, freshUntil, staleUntil },
              doneAt,
            );
          } else {
            setRecent(key, {
              kind: "nostore",
              page: { ...rendered.cached, status: rendered.status },
              expiresAt: doneAt + RECENT_TTL_MS,
            });
          }
          finishJob();
        }
      }
    } catch (error) {
      console.error(error);
      finishJob();
    }

    const remaining = sql.run("SELECT 1 FROM jobs LIMIT 1", []);
    if (remaining.length > 0) await scheduleAlarm(now() + 20);
    return true;
  };

  const invalidatePlayer = (puuid: string) => {
    const marker = `:player/${puuid.toLowerCase()}/`;
    for (const key of hotHtml.keys()) {
      if (key.includes(marker)) hotHtml.delete(key);
    }
    for (const key of recent.keys()) {
      if (key.includes(marker)) recent.delete(key);
    }
    // Mark cached player HTML stale (rather than deleting) so visitors still get instant SWR HTML while rebuilding.
    sql.run("UPDATE cache SET fresh_until = 0 WHERE key LIKE ?", [`html:%${marker}%`]);
  };

  return { checkHtml, runAlarm, invalidatePlayer };
};
