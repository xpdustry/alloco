/**
 * Deleting a server, project or organisation leaves no live row pointing at it. Every foreign key
 * of the schema is swept, so a table added later is covered the day it lands.
 */
import { Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { Organisations } from "#access/Organisations.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { Projects } from "#catalog/Projects.ts";
import { catalogTest, retire } from "#catalog/TestCatalog.ts";
import { Units } from "#catalog/Units.ts";
import { Variables } from "#catalog/Variables.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import * as TestStore from "#store/TestStore.ts";

import { tamper } from "./TestFiles.ts";

/** Kept on purpose after their parent is gone: what happened, and what cleanup still owes. */
const HISTORY = [
  "history_entry",
  "run",
  "stop_intent",
  "metric_rollup",
  "effective_spec",
  "volume_allocation",
  "backup",
];

const EdgeRow = Schema.Struct({
  child: Schema.String,
  column: Schema.String,
  parent: Schema.String,
  /** The child's own retirement column, if it has one: a row that has it set is not live. */
  retired: Schema.NullOr(Schema.String),
});

/** Each foreign key to a table whose rows are tombstoned, with the live rows left on tombstones. */
const orphans = Effect.gen(function* () {
  const sql = yield* ReadSql;
  const edges = yield* sql`
    SELECT t.name AS child, k."from" AS "column", k."table" AS parent, (
      SELECT name FROM pragma_table_info(t.name) WHERE name IN
        ('deleted_at', 'released_at', 'revoked_at', 'withdrawn_at', 'deactivated_at')
    ) AS retired
    FROM sqlite_master t, pragma_foreign_key_list(t.name) k
    WHERE t.type = 'table' AND NOT ${sql.in("t.name", HISTORY)}
      AND EXISTS (SELECT 1 FROM pragma_table_info(k."table") WHERE name = 'deleted_at')
  `.pipe(Rows.all(EdgeRow));
  return yield* Effect.forEach(
    edges,
    ({ child, column, parent, retired }) =>
      Effect.map(
        sql`
          SELECT count(*) AS count FROM ${sql(child)}
          WHERE ${sql(column)} IN (SELECT id FROM ${sql(parent)} WHERE deleted_at IS NOT NULL)
            ${retired === null ? sql`` : sql`AND ${sql(retired)} IS NULL`}
        `.pipe(Rows.count),
        (count) => ({ edge: `${child}.${column}`, count }),
      ),
    { concurrency: 1 },
  );
});

layer(TestStore.platform, { buildPerTest: true })("Retirement", (it) => {
  it.effect(
    "leaves no live row on a deleted server, project or organisation",
    catalogTest(function* ({ admin }) {
      const organisations = yield* Organisations;
      const projects = yield* Projects;
      const units = yield* Units;
      const variables = yield* Variables;
      const { id: org } = yield* organisations.create(admin, {
        name: "beta",
        budget: TestAccess.BUDGET,
      });
      yield* organisations.addPortRange(admin, org, { fromPort: 30_000, toPort: 30_010 });
      const { id: project } = yield* projects.create(admin, org, { name: "games" });
      const lobby = yield* units.create(admin, project, { name: "lobby", kind: "game" });
      const { id: paper } = yield* units.create(admin, project, {
        name: "paper",
        kind: "game",
        startsAfter: [lobby.id],
      });
      const port = yield* units.addPort(admin, paper, {
        containerPort: 25565,
        protocol: "tcp",
        http: true,
        hostPort: 30_001,
      });
      const secret = { op: "set", key: "TOKEN", kind: "secret", value: "hunter2" } as const;
      yield* variables.edit(admin, { kind: "unit", id: paper }, [secret]);
      yield* variables.edit(admin, { kind: "project", id: project }, [secret]);
      yield* TestAccess.volume(project, "world", [paper]);
      const file = yield* Ids.make("mfl");
      const domain = yield* Ids.make("dom");
      yield* tamper((sql) =>
        Effect.all(
          [
            sql`
              INSERT INTO managed_file (id, unit_id, target, kind, content, created_at, updated_at)
              VALUES (${file}, ${paper}, '/motd', 'text', 'hi', 0, 0)
            `,
            sql`
              INSERT INTO key_patch (unit_id, target, format, entries_json, created_at, updated_at)
              VALUES (${paper}, '/server.properties', 'properties', '{}', 0, 0)
            `,
            sql`
              INSERT INTO domain_claim (id, port_id, kind, hostname, verification_token,
                verified_at, acme_state, created_at, updated_at)
              VALUES (${domain}, ${port.id}, 'http', 'play.example.com', ${"0".repeat(32)}, 0,
                'active', 0, 0)
            `,
          ],
          { concurrency: 1 },
        ),
      );

      yield* retire(paper);
      yield* retire(lobby.id);
      yield* tamper((sql) => sql`UPDATE volume SET deleted_at = 1`);
      yield* projects.delete(admin, project);
      yield* organisations.delete(admin, org);

      const swept = yield* (yield* ReadDb).read(orphans);
      assert.includeMembers(
        swept.map(({ edge }) => edge),
        [
          "unit_port.unit_id",
          "unit_dependency.starts_after_unit_id",
          "variable.project_id",
          "mount.unit_id",
          "key_patch.unit_id",
          "port_range.organisation_id",
        ],
      );
      assert.deepStrictEqual(
        swept.filter(({ count }) => count > 0),
        [],
      );
    }),
  );

  it.effect(
    "is refused by the database itself where a live server still needs the row",
    catalogTest(function* ({ admin, org }) {
      const organisations = yield* Organisations;
      const units = yield* Units;
      const range = yield* organisations.addPortRange(admin, org, {
        fromPort: 30_000,
        toPort: 30_010,
      });
      const games = yield* TestAccess.project(org, "games");
      const web = yield* TestAccess.project(org, "web");
      const { id: paper } = yield* units.create(admin, games, { name: "paper", kind: "game" });
      const site = yield* TestAccess.unit(web, "site");
      const world = yield* TestAccess.volume(games, "world", [paper]);
      yield* units.addPort(admin, paper, {
        containerPort: 25565,
        protocol: "tcp",
        hostPort: 30_001,
      });
      const refusal = (edit: Parameters<typeof tamper>[0]) =>
        Effect.map(Effect.flip(tamper(edit)), (error) => Cause.pretty(Cause.fail(error)));
      const release: Parameters<typeof tamper>[0] = (sql) =>
        sql`UPDATE port_range SET released_at = 1 WHERE id = ${range.id}`;
      const released = yield* refusal(release);
      assert.include(released, "port range still publishes claimed ports");
      const attached = yield* refusal(
        (sql) =>
          sql`INSERT INTO mount (unit_id, volume_id, target) VALUES (${site}, ${world}, '/')`,
      );
      assert.include(attached, "a unit mounts only its own project's volumes");
      const moved = yield* refusal((sql) => sql`UPDATE mount SET unit_id = ${site}`);
      assert.include(moved, "a unit mounts only its own project's volumes");
      yield* retire(paper);
      yield* tamper(release);
    }),
  );
});
