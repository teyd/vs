/** Owns the upstream budget: cache, stale-serve, backoff and merging of identical in-flight requests. */
import { type Account, type Meta, NotFound, UpstreamBusy, type Read, UpstreamError } from "../shared/api.ts";
import { initial, observe, readHeaders, take } from "./budget.ts";
import { cacheKey, finishedBoard, lifetime, NOT_FOUND_TTL, type Resource } from "./resource.ts";
import type { Answer, DataSource } from "./source.ts";
import type { Entry, Store } from "./store.ts";

export type GatewayError = NotFound | UpstreamBusy | UpstreamError;

export interface Gateway {
  readonly read: (resource: Resource, options?: { readonly background?: boolean }) => Promise<Read<unknown>>;
  readonly hasFresh?: (resource: Resource) => boolean;
  readonly backgroundReadyInMs?: () => number;
}

const MAX_HOT = 64;

type HotEntry =
  | { readonly notFound: true; readonly freshUntil: number }
  | {
      readonly notFound: false;
      readonly data: unknown;
      readonly fetchedAt: number;
      readonly freshUntil: number;
      readonly staleUntil: number;
    };

const lruGet = <V>(map: Map<string, V>, key: string): V | undefined => {
  const value = map.get(key);
  if (value === undefined) return undefined;
  map.delete(key);
  map.set(key, value);
  return value;
};

const lruSet = <V>(map: Map<string, V>, key: string, value: V, max: number) => {
  if (map.has(key)) map.delete(key);
  else if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
};

export const createGateway = (options: {
  readonly source: DataSource;
  readonly store: Store;
  readonly perMinute: number;
  readonly now?: () => number;
}): Gateway => {
  const { source, store, perMinute } = options;
  const now = options.now ?? (() => Date.now());
  let budget = initial(perMinute, now(), store.blockedUntil());
  const inflight = new Map<string, Promise<Read<unknown>>>();
  // Bounded in-memory LRU for fresh decoded entries (<2 MB total).
  const hot = new Map<string, HotEntry>();

  const readResult = (
    data: unknown,
    fetchedAt: number,
    stale: boolean,
    freshUntil?: number,
    staleUntil?: number,
  ): Read<unknown> => ({
    data,
    meta: {
      source: source.kind,
      fetchedAt,
      stale,
      ...(freshUntil !== undefined ? { freshUntil } : {}),
      ...(staleUntil !== undefined ? { staleUntil } : {}),
    } satisfies Meta,
  });

  const served = (
    body: string,
    fetchedAt: number,
    stale: boolean,
    freshUntil?: number,
    staleUntil?: number,
  ): Read<unknown> => readResult(JSON.parse(body) as unknown, fetchedAt, stale, freshUntil, staleUntil);

  const fetchFresh = async (
    resource: Resource,
    key: string,
    cached: Entry | undefined,
    background = false,
  ): Promise<Read<unknown>> => {
    const started = now();
    const fallback = (error: UpstreamBusy | UpstreamError): Read<unknown> => {
      if (cached !== undefined && cached.body !== null && started < cached.staleUntil) {
        return served(cached.body, cached.fetchedAt, true);
      }
      throw error;
    };
    const limited = (ms: number) =>
      fallback(new UpstreamBusy({ retryAfterSeconds: Math.max(1, Math.ceil(ms / 1000)) }));

    const cost =
      resource.kind === "mastery" || resource.kind === "accolades" || resource.kind === "premierHistory" ? 2 : 1;
    // Background jobs yield when remaining tokens drop below 25% of capacity (7 of 30) so foreground lookups stay instant.
    const reserve = background ? Math.max(1, Math.floor(perMinute * 0.25)) : 0;
    const taken = take(budget, started, cost + reserve);
    if (!taken.granted) {
      budget = taken.budget;
      return limited(taken.retryAfterMs);
    }
    budget = background ? take(budget, started, cost).budget : taken.budget;

    let answer: Answer;
    try {
      answer = await source.get(resource);
    } catch {
      console.warn(`upstream unreachable: ${resource.kind}`);
      return fallback(new UpstreamError({ message: "upstream unreachable" }));
    }

    const arrived = now();
    const before = budget.blockedUntil;
    budget = observe(budget, arrived, readHeaders(answer.headers, arrived), answer.status === 429, perMinute);
    if (budget.blockedUntil !== before) store.setBlockedUntil(budget.blockedUntil);

    if (answer.status === 429) return limited(budget.blockedUntil - arrived);
    if (answer.status === 404 || answer.status === 400) {
      const until = arrived + NOT_FOUND_TTL;
      store.put(key, { body: null, fetchedAt: arrived, freshUntil: until, staleUntil: until }, arrived);
      lruSet(hot, key, { notFound: true, freshUntil: until }, MAX_HOT);
      throw new NotFound();
    }
    if (answer.status !== 200) {
      // Status and resource kind only: paths carry Riot IDs. A 401 or 403 means the key is wrong.
      console.warn(`upstream status ${answer.status}: ${resource.kind}`);
      return fallback(new UpstreamError({ message: `upstream status ${answer.status}` }));
    }

    // Lazy-import Effect Schema decoders only on an actual upstream 200 so cold DO cache/HTML hits never load Schema.
    const { decodeResource } = await import("./decode.ts");
    const decoded = decodeResource(resource, answer.body);
    if (decoded._tag === "Failure") {
      // Field paths only, never the values found there.
      console.warn(`unexpected upstream response: ${resource.kind} ${decoded.failure}`);
      return fallback(new UpstreamError({ message: "unexpected upstream response" }));
    }

    const value = decoded.success;
    const body = JSON.stringify(value);
    const { ttl, stale } = resource.kind === "leaderboard" && resource.act ? finishedBoard : lifetime[resource.kind];
    const entry = { body, fetchedAt: arrived, freshUntil: arrived + ttl, staleUntil: arrived + stale };
    // A search and a direct visit return the same account. Share its original expiry in one SQLite batch.
    if (resource.kind === "account" || resource.kind === "accountByPuuid") {
      const { puuid, name, tag } = value as Account;
      const alias =
        resource.kind === "account"
          ? cacheKey({ kind: "accountByPuuid", puuid })
          : cacheKey({ kind: "account", name, tag });
      const aliasKey = `${source.kind}:${alias}`;
      const saved = store.putMany(
        [
          [key, entry],
          [aliasKey, entry],
        ],
        arrived,
      );
      if (saved) {
        const hotEntry = {
          notFound: false as const,
          data: value,
          fetchedAt: arrived,
          freshUntil: entry.freshUntil,
          staleUntil: entry.staleUntil,
        };
        lruSet(hot, key, hotEntry, MAX_HOT);
        lruSet(hot, aliasKey, hotEntry, MAX_HOT);
      }
    } else {
      const saved = store.put(key, entry, arrived);
      if (saved) {
        lruSet(
          hot,
          key,
          {
            notFound: false,
            data: value,
            fetchedAt: arrived,
            freshUntil: entry.freshUntil,
            staleUntil: entry.staleUntil,
          },
          MAX_HOT,
        );
      }
    }
    return readResult(value, arrived, false, entry.freshUntil, entry.staleUntil);
  };

  return {
    backgroundReadyInMs: () => {
      const reserve = Math.max(1, Math.floor(perMinute * 0.25));
      const check = take(budget, now(), 1 + reserve);
      return check.granted ? 0 : check.retryAfterMs;
    },
    hasFresh: (resource) => {
      const key = `${source.kind}:${cacheKey(resource)}`;
      const t = now();
      const memo = hot.get(key);
      if (memo !== undefined && t < memo.freshUntil) return true;
      const cached = store.get(key);
      return cached !== undefined && t < cached.freshUntil;
    },
    read: async (resource, readOptions) => {
      const key = `${source.kind}:${cacheKey(resource)}`;
      const t = now();
      const memo = lruGet(hot, key);
      if (memo !== undefined) {
        if (t < memo.freshUntil) {
          if (memo.notFound) throw new NotFound();
          return readResult(memo.data, memo.fetchedAt, false, memo.freshUntil, memo.staleUntil);
        }
        hot.delete(key);
      }
      const cached = store.get(key);
      if (cached !== undefined && t < cached.freshUntil) {
        if (cached.body === null) {
          lruSet(hot, key, { notFound: true, freshUntil: cached.freshUntil }, MAX_HOT);
          throw new NotFound();
        }
        const data = JSON.parse(cached.body) as unknown;
        lruSet(
          hot,
          key,
          {
            notFound: false,
            data,
            fetchedAt: cached.fetchedAt,
            freshUntil: cached.freshUntil,
            staleUntil: cached.staleUntil,
          },
          MAX_HOT,
        );
        return readResult(data, cached.fetchedAt, false, cached.freshUntil, cached.staleUntil);
      }
      const running = inflight.get(key);
      if (running !== undefined) return running;
      const task = fetchFresh(resource, key, cached, readOptions?.background === true).finally(() => {
        inflight.delete(key);
      });
      inflight.set(key, task);
      return task;
    },
  };
};
