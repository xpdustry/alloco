import { Access, Catalog } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { Authenticator } from "#access/Authenticator.ts";
import { Users } from "#access/PeopleService.ts";
import { join, refusal } from "#access/TestAccess.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { catalogTest } from "#catalog/TestCatalog.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import { layer as nodeHealth, NodeHealth } from "./NodeHealth.ts";

const encodeChecks = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Catalog.NodeHealthCheck)),
);

const refused = <A, E extends { readonly _tag: string }, R>(
  call: Effect.Effect<A, E, R>,
  tag: E["_tag"],
) => Effect.map(refusal(call), (got) => assert.strictEqual(got, tag));

layer(TestStore.platform, { buildPerTest: true })("system/NodeHealth", (it) => {
  it.effect(
    "keeps the latest check results for the node admin alone",
    catalogTest(function* ({ admin, org }) {
      const health = yield* Effect.provide(NodeHealth, nodeHealth);
      // The live database's own check is always there, read as it stands.
      const empty = yield* health.read(admin);
      const live = Arr.findFirst(empty.value.checks, ({ id }) => id === "store-integrity").pipe(
        Option.getOrUndefined,
      );
      const always = Arr.filter(empty.value.checks, ({ id }) => id !== "store-integrity");
      if (live === undefined) return assert.fail("no live database check");
      assert.deepStrictEqual(
        empty.value.checks.map((check) => [check.id, check.status]),
        [
          ["offsite-database-backup", "report"],
          ["master-key-backup", "report"],
          ["store-integrity", "pass"],
        ],
      );
      const report: Catalog.NodeHealthReport = {
        checks: [
          {
            id: "project-quotas",
            status: "degraded",
            title: "Project quotas",
            found: "ext4 without prjquota",
            effect: "Disk limits fall back to soft limits.",
            fix: [{ text: "Mount /srv/alloco/volumes with prjquota." }],
            ranAt: DateTime.makeUnsafe(0),
          },
        ],
      };
      const json = yield* encodeChecks(report.checks);
      yield* TestStore.write(
        WriteSql.use(
          (sql) => sql`UPDATE installation SET health_checks_json = ${json} WHERE singleton = 1`,
        ),
      );
      const stored = yield* health.read(admin);
      assert.deepStrictEqual(stored.value, { checks: [...always, ...report.checks, live] });
      const bob = yield* join(admin, "bob", Access.orgScope(org), Access.OWNER_ROLE_ID);
      yield* refused(health.read(bob.principal), "Forbidden");
      const reader = yield* TestAccess.agent(admin, [
        { scope: Access.NODE_SCOPE, permission: "node.read" },
      ]);
      const read = yield* health.read(reader);
      assert.deepStrictEqual(read.value, stored.value);
    }),
  );

  it.effect(
    "tells its status to whoever holds a role on the node, and no one else",
    catalogTest(function* ({ admin, org }) {
      const health = yield* Effect.provide(NodeHealth, nodeHealth);
      const users = yield* Users;
      const authenticator = yield* Authenticator;
      const bob = yield* join(admin, "bob", Access.orgScope(org), Access.VIEWER_ROLE_ID);
      const bobs = yield* TestAccess.agent(bob.principal, [
        { scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID },
      ]);
      yield* users.create(admin, { username: "loner", password: TestAccess.PASSWORD });
      const loner = yield* authenticator.login("loner", TestAccess.PASSWORD);

      for (const caller of [admin, bob.principal, bobs]) {
        const summary = yield* health.summary(caller);
        assert.isFalse(summary.value.degraded);
      }
      yield* refused(health.summary(loner.principal), "Forbidden");
    }),
  );
});
