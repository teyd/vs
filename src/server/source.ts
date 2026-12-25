/** Where upstream answers come from: the live HenrikDev API or sample fixtures. */
import { Context, Data, Effect, Layer, Redacted } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { sampleBody } from "./fixtures.ts";
import { type Resource, upstreamPath } from "./resource.ts";

export interface Answer {
  readonly status: number;
  /** Lower-cased names. */
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: unknown;
}

/** Deliberately carries no cause: a transport error could hold the request and its key. */
export class Unreachable extends Data.TaggedError("Unreachable")<{}> {}

export class DataSource extends Context.Service<
  DataSource,
  {
    readonly kind: "live" | "sample";
    readonly get: (resource: Resource) => Effect.Effect<Answer, Unreachable>;
  }
>()("valstats/DataSource") {}

export const BASE_URL = "https://api.henrikdev.xyz/valorant";
const TIMEOUT = "10 seconds";

export const liveSource = (key: Redacted.Redacted<string>) =>
  Layer.effect(
    DataSource,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      return DataSource.of({
        kind: "live",
        get: (resource) =>
          Effect.gen(function* () {
            const request = HttpClientRequest.get(`${BASE_URL}${upstreamPath(resource)}`).pipe(
              HttpClientRequest.setHeader("authorization", Redacted.value(key)),
            );
            const response = yield* client.execute(request);
            const body: unknown = response.status === 200 ? yield* response.json : null;
            return { status: response.status, headers: response.headers, body };
          }).pipe(
            Effect.timeout(TIMEOUT),
            Effect.catch(() => Effect.fail(new Unreachable())),
          ),
      });
    }),
  );

export const sampleSource = Layer.succeed(
  DataSource,
  DataSource.of({
    kind: "sample",
    get: (resource) =>
      Effect.sync(() => {
        const body = sampleBody(resource);
        return { status: body === undefined ? 404 : 200, headers: {}, body };
      }),
  }),
);
