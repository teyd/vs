/** The typed read API for the pages. Provide it in the Worker with `StatsApi.layer`. */
import type { Profile, Premier, ServiceStatus } from "./features.ts";
import { Context, Effect, Layer } from "effect";
import {
  type Account,
  type ErrorBody,
  InvalidRequest,
  type LeaderboardPage,
  type MatchDetail,
  NotFound,
  type Outcome,
  type PlayerOverview,
  type Query,
  RateLimited,
  type Read,
  type StatsError,
  UpstreamBusy,
  UpstreamError,
} from "../shared/api.ts";

export const toError = (body: ErrorBody): StatsError => {
  switch (body._tag) {
    case "NotFound":
      return new NotFound();
    case "RateLimited":
      return new RateLimited({ retryAfterSeconds: body.retryAfterSeconds });
    case "UpstreamBusy":
      return new UpstreamBusy({ retryAfterSeconds: body.retryAfterSeconds });
    case "UpstreamError":
      return new UpstreamError({ message: body.message });
    case "InvalidRequest":
      return new InvalidRequest({ message: body.message });
  }
};

export class StatsApi extends Context.Service<
  StatsApi,
  {
    readonly profile: (
      query: Extract<Query, { kind: "mastery" | "accolades" }>,
    ) => Effect.Effect<Read<Profile>, StatsError>;
    readonly premier: (request: {
      region: string;
      name: string;
      tag: string;
    }) => Effect.Effect<Read<Premier>, StatsError>;
    readonly status: (region: string) => Effect.Effect<Read<ServiceStatus>, StatsError>;
    readonly account: (request: { name: string; tag: string }) => Effect.Effect<Read<Account>, StatsError>;
    readonly player: (request: {
      readonly puuid: string;
      readonly mode?: string;
      readonly platform?: string;
    }) => Effect.Effect<Read<PlayerOverview>, StatsError>;
    readonly match: (request: {
      readonly region: string;
      readonly matchId: string;
    }) => Effect.Effect<Read<MatchDetail>, StatsError>;
    readonly leaderboard: (request: {
      readonly region: string;
      readonly page: number;
      readonly act?: string;
      readonly platform?: string;
    }) => Effect.Effect<Read<LeaderboardPage>, StatsError>;
  }
>()("valstats/StatsApi") {
  static readonly make = <E>(call: (query: Query) => Effect.Effect<Outcome, E>) => {
    const send = <A>(query: Query) =>
      call(query).pipe(
        Effect.mapError(() => new UpstreamError({ message: "stats service unavailable" })),
        Effect.flatMap((outcome): Effect.Effect<Read<A>, StatsError> =>
          outcome.ok ? Effect.succeed(outcome.value as Read<A>) : Effect.fail(toError(outcome.error)),
        ),
      );
    return StatsApi.of({
      profile: (query) => send(query),
      premier: (request) => send({ kind: "premier", ...request }),
      status: (region) => send({ kind: "status", region }),
      account: (request) => send({ kind: "account", ...request }),
      player: (request) => send({ kind: "player", ...request }),
      match: (request) => send({ kind: "match", ...request }),
      leaderboard: (request) => send({ kind: "leaderboard", ...request }),
    });
  };
  static readonly layer = <E, R>(call: (query: Query) => Effect.Effect<Outcome, E, R>) =>
    Layer.effect(
      StatsApi,
      Effect.map(Effect.context<R>(), (context) =>
        StatsApi.make((query) => Effect.provideContext(call(query), context)),
      ),
    );
}
