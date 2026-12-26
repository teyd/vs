import { DatabaseSync } from "node:sqlite";
import { Effect, Layer } from "effect";
import { Sql, type SqlRow } from "../src/server/store.ts";

export const sqlite = Layer.sync(Sql, () => {
  const db = new DatabaseSync(":memory:");
  return Sql.of({
    batch: (statements) =>
      Effect.sync(() => {
        db.exec("BEGIN");
        try {
          for (const [query, args] of statements) db.prepare(query).run(...args);
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      }),
    run: (query, bindings) => Effect.sync(() => db.prepare(query).all(...bindings) as ReadonlyArray<SqlRow>),
  });
});
