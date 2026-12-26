/** Owns the upstream budget: cache, stale-serve, backoff and merging of identical in-flight requests. */
import { Clock, Context, Deferred, Effect, Layer, Option, Result, Semaphore } from "effect";
import {
  type Account,
  type LeaderboardEntry,
  type LeaderboardPage,
  type Meta,
  NotFound,
  UpstreamBusy,
  type Read,
  UpstreamError,
} from "../shared/api.ts";
import { initial, observe, readHeaders, take } from "./budget.ts";
import { decodeResource } from "./decode.ts";
import { cacheKey, finishedBoard, LEADERBOARD_PAGE_SIZE, lifetime, NOT_FOUND_TTL, type Resource } from "./resource.ts";
import { DataSource } from "./source.ts";
import { type Entry, Store } from "./store.ts";

export type GatewayError = NotFound | UpstreamBusy | UpstreamError;

const MAX_HOT = 64;
const MAX_HOT_PAGES = 16;

type HotEntry =
  | { readonly notFound: true; readonly freshUntil: number }
  | { readonly notFound: false; readonly data: unknown; readonly fetchedAt: number; readonly freshUntil: number };

interface HotPage {
  readonly entries: ReadonlyArray<LeaderboardEntry>;
  readonly freshUntil: number;
}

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

export class Gateway extends Context.Service<
  Gateway,
  { readonly read: (resource: Resource) => Effect.Effect<Read<unknown>, GatewayError> }
>()("valstats/Gateway") {
  static readonly layer = (perMinute: number) =>
    Layer.effect(
      Gateway,
      Effect.gen(function* () {
        const source = yield* DataSource;
        const store = yield* Store;
        let budget = initial(perMinute, yield* Clock.currentTimeMillis, yield* store.blockedUntil);
        // Bound simultaneous multi-megabyte responses without queueing player and match lookups.
        const boards = Semaphore.makeUnsafe(2);
        const inflight = new Map<string, Deferred.Deferred<Read<unknown>, GatewayError>>();
        // Bounded in-memory LRU for fresh decoded entries and leaderboard pages (<2 MB total).
        const hot = new Map<string, HotEntry>();
        const hotPages = new Map<string, HotPage>();

        const clearBoardPages = (boardKey: string) => {
          const prefix = `${boardKey}#`;
          for (const k of hotPages.keys()) {
            if (k.startsWith(prefix)) hotPages.delete(k);
          }
        };

        const readResult = (data: unknown, fetchedAt: number, stale: boolean): Read<unknown> => ({
          data,
          meta: { source: source.kind, fetchedAt, stale } satisfies Meta,
        });

        const served = (body: string, fetchedAt: number, stale: boolean): Read<unknown> =>
          readResult(JSON.parse(body) as unknown, fetchedAt, stale);

        const fetchFresh = (resource: Resource, key: string, cached: Entry | undefined) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const fallback = (error: UpstreamBusy | UpstreamError) =>
              cached !== undefined && cached.body !== null && now < cached.staleUntil
                ? Effect.succeed(served(cached.body, cached.fetchedAt, true))
                : Effect.fail(error);
            const limited = (ms: number) =>
              fallback(new UpstreamBusy({ retryAfterSeconds: Math.max(1, Math.ceil(ms / 1000)) }));

            const taken = take(budget, now, ["mastery", "accolades", "premierHistory"].includes(resource.kind) ? 2 : 1);
            budget = taken.budget;
            if (!taken.granted) return yield* limited(taken.retryAfterMs);

            const answered = yield* Effect.option(source.get(resource));
            if (Option.isNone(answered)) {
              yield* Effect.logWarning(`upstream unreachable: ${resource.kind}`);
              return yield* fallback(new UpstreamError({ message: "upstream unreachable" }));
            }
            const answer = answered.value;
            const arrived = yield* Clock.currentTimeMillis;
            const before = budget.blockedUntil;
            budget = observe(budget, arrived, readHeaders(answer.headers, arrived), answer.status === 429, perMinute);
            if (budget.blockedUntil !== before) yield* store.setBlockedUntil(budget.blockedUntil);

            if (answer.status === 429) return yield* limited(budget.blockedUntil - arrived);
            if (answer.status === 404 || answer.status === 400) {
              const until = arrived + NOT_FOUND_TTL;
              yield* store.put(key, { body: null, fetchedAt: arrived, freshUntil: until, staleUntil: until }, arrived);
              lruSet(hot, key, { notFound: true, freshUntil: until }, MAX_HOT);
              return yield* Effect.fail(new NotFound());
            }
            if (answer.status !== 200) {
              // Status and resource kind only: paths carry Riot IDs. A 401 or 403 means the key is wrong.
              yield* Effect.logWarning(`upstream status ${answer.status}: ${resource.kind}`);
              return yield* fallback(new UpstreamError({ message: `upstream status ${answer.status}` }));
            }
            const decoded = decodeResource(resource, answer.body);
            if (Result.isFailure(decoded)) {
              // Field paths only, never the values found there.
              yield* Effect.logWarning(`unexpected upstream response: ${resource.kind} ${decoded.failure}`);
              return yield* fallback(new UpstreamError({ message: "unexpected upstream response" }));
            }
            const board = resource.kind === "leaderboard" ? (decoded.success as LeaderboardPage) : undefined;
            const value = board
              ? { total: board.total, updatedAt: board.updatedAt, pageSize: board.pageSize }
              : decoded.success;
            const body = JSON.stringify(value);
            const { ttl, stale } =
              resource.kind === "leaderboard" && resource.act ? finishedBoard : lifetime[resource.kind];
            const entry = { body, fetchedAt: arrived, freshUntil: arrived + ttl, staleUntil: arrived + stale };
            const saved = yield* store.put(key, entry, arrived, board?.entries);
            if (board && !saved) return yield* fallback(new UpstreamError({ message: "leaderboard too large" }));
            if (saved) {
              lruSet(
                hot,
                key,
                { notFound: false, data: value, fetchedAt: arrived, freshUntil: entry.freshUntil },
                MAX_HOT,
              );
              if (board && resource.kind === "leaderboard") {
                clearBoardPages(key);
                const start = (resource.page - 1) * LEADERBOARD_PAGE_SIZE;
                lruSet(
                  hotPages,
                  `${key}#${resource.page}`,
                  { entries: board.entries.slice(start, start + LEADERBOARD_PAGE_SIZE), freshUntil: entry.freshUntil },
                  MAX_HOT_PAGES,
                );
              }
            }
            // A search and a direct visit return the same account. Share its original expiry.
            if (resource.kind === "account" || resource.kind === "accountByPuuid") {
              const { puuid, name, tag } = decoded.success as Account;
              const alias =
                resource.kind === "account"
                  ? cacheKey({ kind: "accountByPuuid", puuid })
                  : cacheKey({ kind: "account", name, tag });
              const aliasKey = `${source.kind}:${alias}`;
              yield* store.put(aliasKey, entry, arrived);
              lruSet(
                hot,
                aliasKey,
                { notFound: false, data: value, fetchedAt: arrived, freshUntil: entry.freshUntil },
                MAX_HOT,
              );
            }
            return readResult(value, arrived, false);
          });

        const snapshot = (resource: Resource) =>
          Effect.gen(function* () {
            const key = `${source.kind}:${cacheKey(resource)}`;
            const now = yield* Clock.currentTimeMillis;
            const memo = lruGet(hot, key);
            if (memo !== undefined) {
              if (now < memo.freshUntil) {
                if (memo.notFound) return yield* Effect.fail(new NotFound());
                return readResult(memo.data, memo.fetchedAt, false);
              }
              hot.delete(key);
            }
            const cached = yield* store.get(key);
            if (cached !== undefined && now < cached.freshUntil) {
              if (cached.body === null) {
                lruSet(hot, key, { notFound: true, freshUntil: cached.freshUntil }, MAX_HOT);
                return yield* Effect.fail(new NotFound());
              }
              const data = JSON.parse(cached.body) as unknown;
              lruSet(
                hot,
                key,
                { notFound: false, data, fetchedAt: cached.fetchedAt, freshUntil: cached.freshUntil },
                MAX_HOT,
              );
              return readResult(data, cached.fetchedAt, false);
            }
            const running = inflight.get(key);
            if (running !== undefined) return yield* Deferred.await(running);
            const shared = Deferred.makeUnsafe<Read<unknown>, GatewayError>();
            inflight.set(key, shared);
            const refresh = fetchFresh(resource, key, cached);
            yield* Deferred.into(resource.kind === "leaderboard" ? boards.withPermit(refresh) : refresh, shared).pipe(
              Effect.ensuring(Effect.sync(() => inflight.delete(key))),
            );
            return yield* Deferred.await(shared);
          });
        return Gateway.of({
          read: (resource) =>
            Effect.gen(function* () {
              const result = yield* snapshot(resource);
              if (resource.kind !== "leaderboard") return result;
              const boardKey = `${source.kind}:${cacheKey(resource)}`;
              const pageKey = `${boardKey}#${resource.page}`;
              const now = yield* Clock.currentTimeMillis;
              if (!result.meta.stale) {
                const cachedPage = lruGet(hotPages, pageKey);
                if (cachedPage !== undefined && now < cachedPage.freshUntil) {
                  return {
                    meta: result.meta,
                    data: { ...(result.data as LeaderboardPage), page: resource.page, entries: cachedPage.entries },
                  };
                }
              }
              const entries = yield* store.boardPage(boardKey, resource.page);
              if (!result.meta.stale) {
                const memo = hot.get(boardKey);
                if (memo && !memo.notFound) {
                  lruSet(hotPages, pageKey, { entries, freshUntil: memo.freshUntil }, MAX_HOT_PAGES);
                }
              }
              return { meta: result.meta, data: { ...(result.data as LeaderboardPage), page: resource.page, entries } };
            }),
        });
      }),
    );
}
