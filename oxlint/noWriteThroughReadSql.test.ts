import { describe } from "vitest";

import { noWriteThroughReadSql } from "./noWriteThroughReadSql.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(noWriteThroughReadSql);

describe("alloco/no-write-through-read-sql", () => {
  rule.invalid(
    "rejects a writable CTE on an alias",
    `
    import { ReadSql as Read } from "#store/ReadSql.ts";
    function* edit() {
      const sql = yield* Read;
      const alias = sql;
      yield* alias\`WITH RECURSIVE tree AS (SELECT 1) UPDATE token SET n = 1\`;
    }`,
  );
  rule.invalid(
    "follows explicit service lookup",
    "function* run() { const sql = yield* Effect.service(ReadSql); return sql`UPDATE unit SET name = 1` }",
  );
  rule.invalid("rejects writes inside use", "ReadSql.use(sql => sql`DELETE FROM unit`)");
  rule.invalid(
    "rejects schema changes on flatMap",
    "Effect.flatMap(ReadSql, db => db`DROP TABLE unit`)",
  );
  rule.invalid(
    "rejects mutating pragmas",
    "ReadSql.pipe(Effect.map(db => db`PRAGMA journal_mode = WAL`))",
  );
  rule.invalid(
    "rejects insert through a query helper",
    "const run = (db: Query) => db`INSERT INTO unit VALUES (1)`",
  );
  rule.invalid("rejects raw helpers", "ReadSql.use(sql => sql.unsafe(query))");
  rule.invalid("rejects a mutating literal", 'ReadSql.use(sql => sql.literal("DELETE FROM unit"))');
  rule.invalid("rejects raw service imports", 'import { SqlClient as Raw } from "effect/sql"');
  rule.valid("allows a read-only pragma", "ReadSql.use(sql => sql`PRAGMA foreign_key_check`)");
  rule.valid(
    "allows a column named release",
    "ReadSql.use(sql => sql`SELECT id AS release FROM installation`)",
  );
  rule.invalid(
    "rejects pragmas with side effects",
    "ReadSql.use(sql => sql`PRAGMA wal_checkpoint`)",
  );
  rule.valid("allows a type import", 'import { type SqlClient } from "effect/sql"');
  rule.valid(
    "ignores SQL comments and quoted values",
    `ReadSql.use(sql => sql\`SELECT 'delete', "update", replace(name, 'insert', '') /* DELETE */ -- drop
    FROM unit\`)`,
  );
  rule.valid(
    "resolves shadowed bindings",
    "ReadSql.use(sql => WriteSql.use(sql => sql`DELETE FROM unit`))",
  );
  ruleHarness(noWriteThroughReadSql, {
    filename: "packages/server/src/store/migrations/0030_baseline.ts",
  }).valid("permits migration infrastructure", 'import { SqlClient } from "effect/sql"');
});
