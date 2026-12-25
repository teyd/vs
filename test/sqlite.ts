import { DatabaseSync } from "node:sqlite";
import { Effect, Layer } from "effect";
import { Sql, type SqlRow } from "../src/server/store.ts";

export const sqlite = Layer.sync(Sql, () => {
  const db = new DatabaseSync(":memory:");
  return Sql.of({
    run: (query, bindings) => Effect.sync(() => db.prepare(query).all(...bindings) as ReadonlyArray<SqlRow>),
  });
});
