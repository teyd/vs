import { DatabaseSync } from "node:sqlite";
import type { Sql, SqlRow } from "../src/server/store.ts";

export const createSqlite = (): Sql => {
  const db = new DatabaseSync(":memory:");
  return {
    batch: (statements) => {
      db.exec("BEGIN");
      try {
        for (const [query, args] of statements) db.prepare(query).run(...args);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    run: (query, bindings) => {
      const stmt = db.prepare(query);
      if (/^\s*(?:SELECT|EXPLAIN)/i.test(query)) return stmt.all(...bindings) as ReadonlyArray<SqlRow>;
      stmt.run(...bindings);
      return [];
    },
  };
};
