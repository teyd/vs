/** Cache persistence behind a small interface; SQLite in the Durable Object, `node:sqlite` in tests. */
import { Context, Effect, Layer } from "effect";

import type { LeaderboardEntry } from "../shared/api.ts";
import { LEADERBOARD_PAGE_SIZE } from "./resource.ts";
export const MAX_BOARDS = 24;
const PAGES_PER_CHUNK = 15;
type Statement = readonly [string, ReadonlyArray<SqlValue>];

export type SqlValue = string | number;
export type SqlRow = Readonly<Record<string, unknown>>;

export class Sql extends Context.Service<
  Sql,
  {
    readonly batch: (statements: Statement[]) => Effect.Effect<void>;
    readonly run: (query: string, bindings: ReadonlyArray<SqlValue>) => Effect.Effect<ReadonlyArray<SqlRow>>;
  }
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

type PackedEntry =
  | readonly [number, number, number, number, 0 | 1]
  | readonly [number, number, number, number, 0 | 1, string | null, string, string];

const packEntry = (e: LeaderboardEntry): PackedEntry =>
  e.player === null
    ? [e.rank, e.rr, e.wins, e.tierId, e.banned ? 1 : 0]
    : [e.rank, e.rr, e.wins, e.tierId, e.banned ? 1 : 0, e.player.puuid, e.player.name, e.player.tag];

const unpackEntry = (raw: PackedEntry | LeaderboardEntry): LeaderboardEntry => {
  if (!Array.isArray(raw)) return raw as LeaderboardEntry;
  const [rank, rr, wins, tierId, banned, puuid, name, tag] = raw;
  return {
    rank,
    player: raw.length > 5 ? { puuid: puuid ?? null, name: name!, tag: tag! } : null,
    rr,
    wins,
    tierId,
    banned: banned === 1,
  };
};

export class Store extends Context.Service<
  Store,
  {
    readonly get: (key: string) => Effect.Effect<Entry | undefined>;
    readonly boardPage: (key: string, page: number) => Effect.Effect<ReadonlyArray<LeaderboardEntry>>;
    readonly put: (
      key: string,
      entry: Entry,
      now: number,
      entries?: ReadonlyArray<LeaderboardEntry>,
    ) => Effect.Effect<boolean>;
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
        yield* sql.run(
          "CREATE TABLE IF NOT EXISTS board_chunks (key TEXT REFERENCES cache(key) ON DELETE CASCADE, chunk INTEGER, pages TEXT NOT NULL, PRIMARY KEY(key, chunk)) WITHOUT ROWID",
          [],
        );
        yield* sql.run("CREATE INDEX IF NOT EXISTS cache_stale ON cache (stale_until)", []);
        yield* sql.run("CREATE INDEX IF NOT EXISTS cache_fetched ON cache (fetched_at DESC)", []);
        yield* sql.run(
          "CREATE INDEX IF NOT EXISTS cache_boards ON cache (fetched_at DESC) WHERE key GLOB '*:board/*'",
          [],
        );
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
          boardPage: (key, page) =>
            sql
              .run("SELECT json_extract(pages, ?) AS entries FROM board_chunks WHERE key = ? AND chunk = ?", [
                `$[${(page - 1) % PAGES_PER_CHUNK}]`,
                key,
                Math.floor((page - 1) / PAGES_PER_CHUNK),
              ])
              .pipe(
                Effect.map(([row]) =>
                  typeof row?.["entries"] === "string"
                    ? (JSON.parse(row["entries"]) as Array<PackedEntry | LeaderboardEntry>).map(unpackEntry)
                    : [],
                ),
              ),
          put: (key, entry, now, entries) =>
            Effect.gen(function* () {
              if (entry.body !== null && entry.body.length > MAX_BODY_CHARS) return false;
              if (puts % options.pruneEvery === 0) yield* prune(now);
              puts += 1;
              // An empty string stands for "not found" and is stored as NULL.
              const statements: Statement[] = [
                [
                  "INSERT OR REPLACE INTO cache (key, body, fetched_at, fresh_until, stale_until) VALUES (?, NULLIF(?, ''), ?, ?, ?)",
                  [key, entry.body ?? "", entry.fetchedAt, entry.freshUntil, entry.staleUntil],
                ],
              ];
              if (entries) {
                // One metadata entry counts toward the global cap. Its chunks cascade on eviction or refresh.
                statements.unshift([
                  "DELETE FROM cache WHERE key IN (SELECT key FROM cache WHERE key GLOB '*:board/*' AND key != ? ORDER BY fetched_at DESC LIMIT -1 OFFSET ?)",
                  [key, MAX_BOARDS - 1],
                ]);
                const chunkSize = LEADERBOARD_PAGE_SIZE * PAGES_PER_CHUNK;
                for (let chunk = 0, offset = 0; offset < entries.length; chunk++, offset += chunkSize) {
                  const chunkEnd = Math.min(entries.length, offset + chunkSize);
                  const chunkPages: PackedEntry[][] = [];
                  for (let p = offset; p < chunkEnd; p += LEADERBOARD_PAGE_SIZE) {
                    const pageEnd = Math.min(chunkEnd, p + LEADERBOARD_PAGE_SIZE);
                    const pageRows: PackedEntry[] = [];
                    for (let j = p; j < pageEnd; j++) pageRows.push(packEntry(entries[j]!));
                    chunkPages.push(pageRows);
                  }
                  const body = JSON.stringify(chunkPages);
                  if (body.length > MAX_BODY_CHARS) return false;
                  statements.push(["INSERT INTO board_chunks (key,chunk,pages) VALUES (?,?,?)", [key, chunk, body]]);
                }
              }
              yield* sql.batch(statements);
              return true;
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
