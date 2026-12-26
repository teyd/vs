/** Cache persistence behind a small synchronous interface; SQLite in the Durable Object, `node:sqlite` in tests. */

export type SqlValue = string | number;
export type SqlRow = Readonly<Record<string, unknown>>;
export type Statement = readonly [string, ReadonlyArray<SqlValue>];

export interface Sql {
  readonly batch: (statements: ReadonlyArray<Statement>) => void;
  readonly run: (query: string, bindings: ReadonlyArray<SqlValue>) => ReadonlyArray<SqlRow>;
}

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

export interface Store {
  readonly get: (key: string) => Entry | undefined;
  readonly put: (key: string, entry: Entry, now: number) => boolean;
  readonly putMany: (entries: ReadonlyArray<readonly [string, Entry]>, now: number) => boolean;
  /** Persisted 429 block, so an eviction does not forget a backoff. */
  readonly blockedUntil: () => number;
  readonly setBlockedUntil: (until: number) => void;
}

export const createStore = (
  sql: Sql,
  options: { readonly maxEntries: number; readonly pruneEvery: number } = {
    maxEntries: MAX_ENTRIES,
    pruneEvery: PRUNE_EVERY,
  },
): Store => {
  // Skip DDL transaction on cold DO wake-ups once the schema is already in place.
  const ready = sql.run("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'cache_fetched'", []);
  if (ready.length === 0) {
    sql.batch([
      [
        "CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, body TEXT, fetched_at REAL NOT NULL, fresh_until REAL NOT NULL, stale_until REAL NOT NULL) WITHOUT ROWID",
        [],
      ],
      ["CREATE TABLE IF NOT EXISTS budget (id INTEGER PRIMARY KEY, blocked_until REAL NOT NULL)", []],
      // Drop legacy 15k-chunk table if present to reclaim storage.
      ["DROP TABLE IF EXISTS board_chunks", []],
      ["CREATE INDEX IF NOT EXISTS cache_stale ON cache (stale_until)", []],
      ["CREATE INDEX IF NOT EXISTS cache_fetched ON cache (fetched_at DESC)", []],
    ]);
  }
  let puts = 0;

  const prune = (now: number) => {
    sql.run("DELETE FROM cache WHERE stale_until < ?", [now]);
    // Leave room for the puts that happen before the next prune.
    sql.run("DELETE FROM cache WHERE key IN (SELECT key FROM cache ORDER BY fetched_at DESC LIMIT -1 OFFSET ?)", [
      Math.max(0, options.maxEntries - options.pruneEvery),
    ]);
  };

  return {
    get: (key) => {
      const [row] = sql.run("SELECT body, fetched_at, fresh_until, stale_until FROM cache WHERE key = ?", [key]);
      if (row === undefined) return undefined;
      return {
        body: typeof row["body"] === "string" ? row["body"] : null,
        fetchedAt: Number(row["fetched_at"]),
        freshUntil: Number(row["fresh_until"]),
        staleUntil: Number(row["stale_until"]),
      };
    },
    put: (key, entry, now) => {
      if (entry.body !== null && entry.body.length > MAX_BODY_CHARS) return false;
      puts += 1;
      if (puts % options.pruneEvery === 0) prune(now);
      // An empty string stands for "not found" and is stored as NULL.
      sql.run(
        "INSERT OR REPLACE INTO cache (key, body, fetched_at, fresh_until, stale_until) VALUES (?, NULLIF(?, ''), ?, ?, ?)",
        [key, entry.body ?? "", entry.fetchedAt, entry.freshUntil, entry.staleUntil],
      );
      return true;
    },
    putMany: (entries, now) => {
      for (const [, entry] of entries) {
        if (entry.body !== null && entry.body.length > MAX_BODY_CHARS) return false;
      }
      puts += entries.length;
      if (puts >= options.pruneEvery) {
        puts %= options.pruneEvery;
        prune(now);
      }
      sql.batch(
        entries.map(([key, entry]) => [
          "INSERT OR REPLACE INTO cache (key, body, fetched_at, fresh_until, stale_until) VALUES (?, NULLIF(?, ''), ?, ?, ?)",
          [key, entry.body ?? "", entry.fetchedAt, entry.freshUntil, entry.staleUntil],
        ]),
      );
      return true;
    },
    blockedUntil: () => {
      const [row] = sql.run("SELECT blocked_until FROM budget WHERE id = 0", []);
      return Number(row?.["blocked_until"] ?? 0);
    },
    setBlockedUntil: (until) => {
      sql.run("INSERT OR REPLACE INTO budget (id, blocked_until) VALUES (0, ?)", [until]);
    },
  };
};
