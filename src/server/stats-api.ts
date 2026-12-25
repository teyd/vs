/** The typed read API for the pages. Provide it in the Worker with `StatsApi.layer`. */
import { Context, Effect, Layer } from "effect";
import {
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
    readonly player: (request: {
      readonly region: string;
      readonly name: string;
      readonly tag: string;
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
      readonly platform?: string;
    }) => Effect.Effect<Read<LeaderboardPage>, StatsError>;
  }
>()("valstats/StatsApi") {
  static readonly layer = <E, R>(call: (query: Query) => Effect.Effect<Outcome, E, R>) =>
    Layer.effect(
      StatsApi,
      Effect.gen(function* () {
        const context = yield* Effect.context<R>();
        const send = <A>(query: Query) =>
          call(query).pipe(
            Effect.provideContext(context),
            Effect.mapError(() => new UpstreamError({ message: "stats service unavailable" })),
            Effect.flatMap((outcome): Effect.Effect<Read<A>, StatsError> =>
              outcome.ok ? Effect.succeed(outcome.value as Read<A>) : Effect.fail(toError(outcome.error)),
            ),
          );
        return StatsApi.of({
          player: (request) => send({ kind: "player", ...request }),
          match: (request) => send({ kind: "match", ...request }),
          leaderboard: (request) => send({ kind: "leaderboard", ...request }),
        });
      }),
    );
}
