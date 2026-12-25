import { describe } from "vitest";

import { noCallbackIntoTx } from "./noCallbackIntoTx.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(noCallbackIntoTx, {
  filename: "packages/server/src/units/UnitWrites.ts",
});
const commit = ruleHarness(noCallbackIntoTx, { filename: "packages/server/src/store/Commit.ts" });

describe("alloco/no-callback-into-tx", () => {
  rule.valid(
    "allows a SqlClient with plain data",
    `export const reclaim = (sql: SqlClient.SqlClient, stopped: ReadonlySet<string>) => sql\`\`;`,
  );

  rule.valid(
    "allows a callback without a SqlClient",
    `export const each = (items: ReadonlyArray<number>, f: (n: number) => void) => items.forEach(f);`,
  );

  rule.valid(
    "allows an unexported helper",
    `const local = (sql: SqlClient, f: () => boolean) => f();`,
  );

  commit.valid(
    "allows the commit coordinator's own body callbacks",
    `export const commit = (body: (sql: SqlClient.SqlClient) => Effect) => body;
     export const run = (sql: SqlClient.SqlClient, body: () => Effect) => body();`,
  );

  rule.invalid(
    "reports a narrowed query capability",
    'export const edit = (sql: ReadSql["Service"], run: () => void) => run()',
  );
  rule.invalid(
    "reports a write capability",
    "export const edit = (sql: WriteSql, run: () => void) => run()",
  );
  rule.invalid(
    "reports both capabilities",
    "export const edit = (sql: Tx, run: () => void) => run()",
  );

  rule.invalid(
    "reports an exported arrow taking a SqlClient and a callback",
    `export const reclaimOrphaned = (sql: SqlClient.SqlClient, isUserStopped: (id: string) => boolean) => sql\`\`;`,
  );

  rule.invalid(
    "reports an Effect.fn generator",
    `export const reclaim = Effect.fn("Reclaim")(function* (
       sql: SqlClient.SqlClient,
       decide?: ((id: string) => Effect.Effect<boolean>) | undefined,
     ) {});`,
  );

  rule.invalid(
    "reports an exported function declaration with a bare SqlClient",
    `export function sweep(sql: SqlClient, onRow: (row: unknown) => void) {}`,
  );
});
