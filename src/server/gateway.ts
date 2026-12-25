/** Owns the upstream budget: cache, stale-serve, backoff and merging of identical in-flight requests. */
import { Clock, Context, Deferred, Effect, Layer, Option, Result } from "effect";
import { type Meta, NotFound, UpstreamBusy, type Read, UpstreamError } from "../shared/api.ts";
import { initial, observe, readHeaders, take } from "./budget.ts";
import { decodeResource } from "./decode.ts";
import { cacheKey, lifetime, NOT_FOUND_TTL, type Resource } from "./resource.ts";
import { DataSource } from "./source.ts";
import { type Entry, Store } from "./store.ts";

export type GatewayError = NotFound | UpstreamBusy | UpstreamError;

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
        const inflight = new Map<string, Deferred.Deferred<Read<unknown>, GatewayError>>();

        const served = (body: string, fetchedAt: number, stale: boolean): Read<unknown> => ({
          data: JSON.parse(body) as unknown,
          meta: { source: source.kind, fetchedAt, stale } satisfies Meta,
        });

        const fetchFresh = (resource: Resource, key: string, cached: Entry | undefined) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const fallback = (error: UpstreamBusy | UpstreamError) =>
              cached !== undefined && cached.body !== null && now < cached.staleUntil
                ? Effect.succeed(served(cached.body, cached.fetchedAt, true))
                : Effect.fail(error);
            const limited = (ms: number) =>
              fallback(new UpstreamBusy({ retryAfterSeconds: Math.max(1, Math.ceil(ms / 1000)) }));

            const taken = take(budget, now);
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
            const body = JSON.stringify(decoded.success);
            const { ttl, stale } = lifetime[resource.kind];
            yield* store.put(
              key,
              { body, fetchedAt: arrived, freshUntil: arrived + ttl, staleUntil: arrived + stale },
              arrived,
            );
            return served(body, arrived, false);
          });

        return Gateway.of({
          read: (resource) =>
            Effect.gen(function* () {
              const key = `${source.kind}:${cacheKey(resource)}`;
              const cached = yield* store.get(key);
              const now = yield* Clock.currentTimeMillis;
              if (cached !== undefined && now < cached.freshUntil) {
                if (cached.body === null) return yield* Effect.fail(new NotFound());
                return served(cached.body, cached.fetchedAt, false);
              }
              const running = inflight.get(key);
              if (running !== undefined) return yield* Deferred.await(running);
              const shared = Deferred.makeUnsafe<Read<unknown>, GatewayError>();
              inflight.set(key, shared);
              yield* Deferred.into(fetchFresh(resource, key, cached), shared).pipe(
                Effect.ensuring(Effect.sync(() => inflight.delete(key))),
              );
              return yield* Deferred.await(shared);
            }),
        });
      }),
    );
}
