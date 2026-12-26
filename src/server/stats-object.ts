/** The single Durable Object: owns the upstream budget and the cache. */
import * as Cloudflare from "@alchemy.run/cloudflare";
import { Config, Context, Effect, Layer, Option, Redacted } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type { Query } from "../shared/api.ts";
import { makeBackend } from "./backend.ts";
import { Gateway } from "./gateway.ts";
import { liveSource, sampleSource } from "./source.ts";
import { Sql, type SqlRow, Store } from "./store.ts";

// @effect-diagnostics-next-line anyUnknownInErrorContext:off -- Alchemy's DurableObject class type carries `any` in its requirements
export class StatsObject extends Cloudflare.DurableObject<StatsObject>()(
  "StatsObject",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    // Yielded in the init phase so Alchemy binds them to the Worker.
    const key = yield* Config.Redacted("HENRIK_API_KEY").pipe(Config.option, Effect.orDie);
    const perMinute = yield* Config.Int("HENRIK_REQUESTS_PER_MINUTE").pipe(Config.withDefault(30), Effect.orDie);

    return Effect.gen(function* () {
      const sql = Layer.succeed(
        Sql,
        Sql.of({
          batch: (statements) =>
            Effect.sync(() =>
              state.raw.storage.transactionSync(() => {
                for (const [query, args] of statements) state.raw.storage.sql.exec(query, ...args);
              }),
            ),
          run: (query, bindings) =>
            Effect.sync(() => state.raw.storage.sql.exec(query, ...bindings).toArray() as ReadonlyArray<SqlRow>),
        }),
      );
      const source = Option.match(
        Option.filter(key, (value) => Redacted.value(value) !== ""),
        {
          onNone: () => sampleSource,
          onSome: (value) => liveSource(value).pipe(Layer.provide(FetchHttpClient.layer)),
        },
      );
      const services = yield* Layer.build(
        Gateway.layer(perMinute).pipe(Layer.provide([source, Store.layer.pipe(Layer.provide(sql))])),
      );
      const backend = yield* makeBackend.pipe(Effect.provideService(Gateway, Context.get(services, Gateway)));
      return {
        query: (query: Query, visitor: string) => backend.query(query, visitor),
      };
    });
  }),
) {}
