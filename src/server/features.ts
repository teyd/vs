import { Schema } from "effect";
import { type Account, type Platform } from "../shared/api.ts";

const S = Schema.String,
  N = Schema.Finite,
  B = Schema.Boolean;
const maybe = <T extends Schema.Constraint>(s: T) => Schema.optional(Schema.NullOr(s));
const identity = Schema.Struct({ puuid: S });
const Agent = Schema.Struct({
  agent: Schema.Struct({ name: maybe(S) }),
  flourish: maybe(Schema.Struct({ short_level: maybe(N), long_level: maybe(N) })),
  tracks: Schema.Array(Schema.Struct({ name: maybe(S), level: maybe(N) })),
});
export const MasteryBody = Schema.Struct({ data: Schema.Struct({ account: identity, agents: Schema.Array(Agent) }) });
const metric = { id: S, type: maybe(S) };
const totals = Schema.Array(Schema.Struct({ ...metric, count: N, best_value: maybe(N) }));
const awards = Schema.Array(Schema.Struct({ ...metric, value: maybe(N), is_act_record: maybe(B) }));
export const AccoladesBody = Schema.Struct({
  data: Schema.Struct({
    account: identity,
    summary: Schema.Struct({
      all_time: totals,
      seasons: Schema.Array(
        Schema.Struct({ season: Schema.Struct({ id: maybe(S), short: maybe(S) }), accolades: totals }),
      ),
    }),
    matches: Schema.Array(
      Schema.Struct({
        match_id: S,
        started_at: S,
        players: Schema.Array(Schema.Struct({ puuid: S, accolades: awards })),
      }),
    ),
  }),
});
export const personalAwards = (data: typeof AccoladesBody.Type.data, puuid: string) => ({
  summary: data.summary,
  matches: data.matches.slice(0, 20).flatMap((m) => {
    const player = m.players.find((p) => p.puuid.toLowerCase() === puuid);
    return player ? [{ id: m.match_id, date: m.started_at, awards: player.accolades }] : [];
  }),
});
export type Profile = { account: Account; platform: Platform } & (
  | { kind: "mastery"; agents: typeof MasteryBody.Type.data.agents }
  | { kind: "accolades"; awards: ReturnType<typeof personalAwards> }
);
export const TeamBody = Schema.Struct({
  data: Schema.Struct({
    id: S.check(Schema.isPattern(/^[a-f0-9-]{36}$/i)),
    name: S,
    tag: S,
    enrolled: B,
    ranked: B,
    stats: maybe(Schema.Struct({ wins: N, losses: N, rounds_won: N, rounds_lost: N })),
    placement: maybe(Schema.Struct({ conference: maybe(S), division: maybe(N), place: maybe(N), points: maybe(N) })),
    member: Schema.Array(Schema.Struct({ puuid: S, name: maybe(S), tag: maybe(S) })),
  }),
});
const points = { points_before: N, points_after: N };
export const TeamHistoryBody = Schema.Struct({
  data: Schema.Struct({
    league_matches: Schema.Array(Schema.Struct({ ...points, started_at: S, id: maybe(S) })),
    tournament_matches: Schema.Array(Schema.Struct({ ...points, placement: N, matches: Schema.Array(S) })),
  }),
});
export type Team = typeof TeamBody.Type.data;
export type Premier = { team: Team; history: typeof TeamHistoryBody.Type.data | null };
const localized = Schema.Array(Schema.Struct({ locale: S, content: S }));
const incidents = Schema.Array(
  Schema.Struct({
    titles: localized,
    platforms: Schema.Array(S),
    updated_at: maybe(S),
    created_at: S,
    maintenance_status: maybe(S),
    updates: Schema.Array(Schema.Struct({ translations: localized, publish: maybe(B), created_at: S })),
  }),
);
export const StatusBody = Schema.Struct({ data: Schema.Struct({ incidents, maintenances: incidents }) });
const english = (items: typeof localized.Type) =>
  items.find((i) => i.locale === "en_US")?.content ?? items.find((i) => i.locale.startsWith("en"))?.content;
export const notices = (items: typeof incidents.Type) =>
  items.map((item) => ({
    title: english(item.titles),
    platforms: item.platforms,
    date: item.updated_at ?? item.created_at,
    status: item.maintenance_status,
    updates: item.updates
      .filter((u) => u.publish !== false)
      .map((u) => ({ date: u.created_at, text: english(u.translations) }))
      .filter((u) => u.text),
  }));
export const QueuesBody = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      mode: S,
      mode_id: S,
      enabled: B,
      ranked: B,
      party_size: Schema.Struct({ min: N, max: N, invalid: Schema.Array(N) }),
      maps: Schema.Array(Schema.Struct({ enabled: B, map: Schema.Struct({ name: maybe(S) }) })),
    }),
  ),
});
export type ServiceStatus = {
  reports: { incidents: ReturnType<typeof notices>; maintenances: ReturnType<typeof notices> } | null;
  queues: typeof QueuesBody.Type.data | null;
};
