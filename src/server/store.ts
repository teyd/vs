/** Cache persistence behind a small interface; SQLite in the Durable Object, `node:sqlite` in tests. */
import { Context, Effect, Layer } from "effect";

export type SqlValue = string | number;
export type SqlRow = Readonly<Record<string, unknown>>;

export class Sql extends Context.Service<
  Sql,
  { readonly run: (query: string, bindings: ReadonlyArray<SqlValue>) => Effect.Effect<ReadonlyArray<SqlRow>> }
>()("valstats/Sql") {}

export interface Entry {
  /** JSON of the decoded view; null records an upstream "not found". */
  readonly body: string | null;
  readonly fetchedAt: number;
  readonly freshUntil: number;
  readonly staleUntil: number;
}

export const MAX_ENTRIES = 600;
export const MAX_BODY_CHARS = 400_000;
export const PRUNE_EVERY = 20;

export class Store extends Context.Service<
  Store,
  {
    readonly get: (key: string) => Effect.Effect<Entry | undefined>;
    readonly put: (key: string, entry: Entry, now: number) => Effect.Effect<void>;
    /** Persisted 429 block, so an eviction does not forget a backoff. */
    readonly blockedUntil: Effect.Effect<number>;
    readonly setBlockedUntil: (until: number) => Effect.Effect<void>;
  }
>()("valstats/Store") {
  static readonly layerSql = (options: { readonly maxEntries: number; readonly pruneEvery: number }) =>
    Layer.effect(
      Store,
      Effect.gen(function* () {
        const sql = yield* Sql;
        yield* sql.run(
          "CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, body TEXT, fetched_at REAL NOT NULL, fresh_until REAL NOT NULL, stale_until REAL NOT NULL) WITHOUT ROWID",
          [],
        );
        yield* sql.run("CREATE TABLE IF NOT EXISTS budget (id INTEGER PRIMARY KEY, blocked_until REAL NOT NULL)", []);
        let puts = 0;

        const prune = (now: number) =>
          Effect.gen(function* () {
            yield* sql.run("DELETE FROM cache WHERE stale_until < ?", [now]);
            // Leave room for the puts that happen before the next prune.
            yield* sql.run(
              "DELETE FROM cache WHERE key IN (SELECT key FROM cache ORDER BY fetched_at DESC LIMIT -1 OFFSET ?)",
              [Math.max(0, options.maxEntries - options.pruneEvery)],
            );
          });

        return Store.of({
          get: (key) =>
            sql.run("SELECT body, fetched_at, fresh_until, stale_until FROM cache WHERE key = ?", [key]).pipe(
              Effect.map(([row]) =>
                row === undefined
                  ? undefined
                  : {
                      body: typeof row["body"] === "string" ? row["body"] : null,
                      fetchedAt: Number(row["fetched_at"]),
                      freshUntil: Number(row["fresh_until"]),
                      staleUntil: Number(row["stale_until"]),
                    },
              ),
            ),
          put: (key, entry, now) =>
            Effect.gen(function* () {
              if (entry.body !== null && entry.body.length > MAX_BODY_CHARS) return;
              if (puts % options.pruneEvery === 0) yield* prune(now);
              puts += 1;
              // An empty string stands for "not found" and is stored as NULL.
              yield* sql.run(
                "INSERT OR REPLACE INTO cache (key, body, fetched_at, fresh_until, stale_until) VALUES (?, NULLIF(?, ''), ?, ?, ?)",
                [key, entry.body ?? "", entry.fetchedAt, entry.freshUntil, entry.staleUntil],
              );
            }),
          blockedUntil: sql
            .run("SELECT blocked_until FROM budget WHERE id = 0", [])
            .pipe(Effect.map(([row]) => Number(row?.["blocked_until"] ?? 0))),
          setBlockedUntil: (until) =>
            Effect.asVoid(sql.run("INSERT OR REPLACE INTO budget (id, blocked_until) VALUES (0, ?)", [until])),
        });
      }),
    );
  static readonly layer = Store.layerSql({ maxEntries: MAX_ENTRIES, pruneEvery: PRUNE_EVERY });
}
