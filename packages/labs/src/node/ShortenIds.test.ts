/**
 * Shortening old IDs on a node made before short IDs: every secret opens with what it held, every
 * token reaches what it did and nothing more, and the next boot starts what ran under its new ID.
 */
import { Access, Catalog, Ids } from "@alloco/contract";
import { ADMIN, select } from "@alloco/server/access/TestAccess.ts";
import {
  as,
  Created,
  harnessOf,
  PASSWORD,
  ROUTER_OPTIONS,
  sessionOf,
} from "@alloco/server/api/TestHttp.ts";
import * as Assembly from "@alloco/server/app/Assembly.ts";
import { ReadSql } from "@alloco/server/store/ReadSql.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { WriteSql } from "@alloco/server/store/WriteSql.ts";
import { rewrite } from "@alloco/server/system/ShortenIds.ts";
import { withDatabase } from "@alloco/server/system/TestRecovery.ts";
import * as TestLifecycle from "@alloco/server/units/TestLifecycle.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { booted, created, IMAGE, type Node, powered, signedIn, status } from "#TestNode.ts";

/** Mints as releases before short IDs did, or as the node does now. */
const useLongIds = () => Ids.mintWith(Ids.unprefixed());
const useShortIds = () => Ids.mintWith(Ids.counted(Ids.inMemory()));

const LONG = /(?:org|prj|unt)_[0-7][0-9a-z]{25}/gu;

const secret = (node: Pick<Node, "send" | "cookie">, path: string, key: string, value: string) =>
  node
    .send(`${path}/variables`, {
      method: "POST",
      cookie: node.cookie,
      json: { edits: [{ op: "set", key, kind: "secret", value, revision: null }] },
    })
    .pipe(Effect.flatMap((sent) => status(sent, 200)));

/** Every row and column still holding an old ID, as `table.column`. */
const longLeft = ReadSql.use((sql) =>
  Effect.gen(function* () {
    const found = new Set<string>();
    const tables = yield* sql<{ name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%'`;
    for (const { name } of tables) {
      const rows = yield* sql`SELECT * FROM ${sql(name)}`;
      for (const row of rows) {
        for (const [column, value] of Object.entries(row)) {
          if (typeof value === "string" && LONG.test(value)) found.add(`${name}.${column}`);
          LONG.lastIndex = 0;
        }
      }
    }
    return [...found].sort();
  }),
);

const schemaOf = ReadSql.use(
  (sql) => sql`SELECT type, name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name`,
);

layer(TestStore.platform, { buildPerTest: true })("shortening old IDs", (it) => {
  it.effect("keeps every secret, token and run, and the next boot starts what ran", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      useLongIds();
      const before = yield* booted(
        Effect.gen(function* () {
          const node = yield* signedIn("games");
          const { send, cookie } = node;
          const unit = yield* created(node, {
            name: "web",
            kind: "app",
            process: { image: IMAGE, user: { uid: 1000, gid: 1000 }, cmd: ["serve"] },
            start: true,
          });
          yield* TestLifecycle.started(unit.id);
          const other = yield* send(`/v1/orgs/${node.org}/projects`, {
            method: "POST",
            cookie,
            json: { name: "other" },
          }).pipe(Effect.flatMap((sent) => as(Catalog.Project)(sent.json)));
          const stopped = yield* created(
            node,
            {
              name: "idle",
              kind: "app",
              process: { image: IMAGE, user: { uid: 1000, gid: 1000 }, cmd: ["serve"] },
            },
            other.id,
          );
          yield* secret(node, `/v1/units/${unit.id}`, "AUDIT", "unit-value");
          // Named after the server: the name is sealed with the value.
          yield* secret(node, `/v1/units/${unit.id}`, `SEEN_${unit.id}`, "named-value");
          yield* secret(node, `/v1/projects/${node.project.id}`, "SHARED", "project-value");
          const token = yield* send("/v1/me/tokens", {
            method: "POST",
            cookie,
            json: {
              name: "watcher",
              expiresAt: null,
              grants: [{ scope: Access.unitScope(unit.id), roleId: Access.VIEWER_ROLE_ID }],
            },
          }).pipe(Effect.flatMap((sent) => as(Created)(sent.json)));
          const [run] = yield* select`SELECT container_id FROM run WHERE unit_id = ${unit.id}`;
          // The fake engine numbers containers and starts alike on every boot: the next one's
          // start must not repeat this one's, as the engine's never would.
          yield* TestClock.adjust("1 minute");
          return { node, unit, stopped, token, container: String(run?.[0]) };
        }),
        { directory },
      );
      assert.match(before.unit.id, LONG);

      // What the command does once every server stopped: the reason, then the database.
      useShortIds();
      const triggers = yield* withDatabase(directory, schemaOf);
      const map = yield* withDatabase(
        directory,
        Effect.gen(function* () {
          const sql = yield* WriteSql;
          yield* sql`
            INSERT INTO stop_intent (unit_id, container_id, reason, recorded_at)
            VALUES (${before.unit.id}, ${before.container}, 'Stopped to shorten its ID.', 1)`;
          const ids = yield* sql<{ id: string }>`
            SELECT id FROM organisation UNION ALL SELECT id FROM project UNION ALL SELECT id FROM unit`;
          const prefixOf = (id: string) =>
            id.startsWith("org") ? "org" : id.startsWith("prj") ? "prj" : "unt";
          const shorts = yield* Effect.forEach(ids, ({ id }) => Ids.make(prefixOf(id)), {
            concurrency: 1,
          });
          const shortened = new Map(ids.map(({ id }, i) => [id, shorts[i] ?? id]));
          yield* sql.withTransaction(rewrite(shortened));
          const left = yield* longLeft;
          const broken = yield* sql`PRAGMA foreign_key_check`;
          const after = yield* schemaOf;
          assert.deepStrictEqual(left, ["secret_version.key_name", "secret_version.scope"]);
          assert.deepStrictEqual(broken, []);
          assert.deepStrictEqual(after, triggers);
          return shortened;
        }),
      );
      const short = (id: string) => map.get(id) ?? id;
      const unit = Ids.UnitId.make(short(before.unit.id));
      const stopped = Ids.UnitId.make(short(before.stopped.id));
      const project = short(before.node.project.id);

      yield* booted(
        Effect.gen(function* () {
          const { send } = yield* harnessOf(Assembly.buildRouter(ROUTER_OPTIONS), Layer.empty);
          const login = yield* send("/v1/auth/login", {
            method: "POST",
            json: { username: ADMIN.username, password: PASSWORD },
          });
          const cookie = sessionOf(login).value;
          // The next boot starts what ran, under its new ID, and leaves what was stopped.
          yield* TestLifecycle.started(unit);
          const [ended] =
            yield* select`SELECT cause FROM run WHERE unit_id = ${unit} ORDER BY started_at`;
          assert.deepStrictEqual(ended, ["planned stop"]);
          const [idle] = yield* select`SELECT wanted_state FROM unit WHERE id = ${stopped}`;
          assert.deepStrictEqual(idle, ["stopped"]);

          const reveal = (path: string) =>
            send(`${path}/reveal`, { method: "POST", cookie }).pipe(
              Effect.map((sent) => sent.json),
            );
          const own = yield* reveal(`/v1/units/${unit}/variables/AUDIT`);
          const shared = yield* reveal(`/v1/projects/${project}/variables/SHARED`);
          const named = yield* reveal(`/v1/units/${unit}/variables/SEEN_${unit}`);
          assert.deepStrictEqual(own, { value: "unit-value" });
          assert.deepStrictEqual(named, { value: "named-value" });
          assert.deepStrictEqual(shared, { value: "project-value" });

          // The token reaches its server under the new ID, and still nothing else; old IDs go.
          const bearer = before.token.secret;
          const reached = yield* send(`/v1/units/${unit}`, { bearer });
          const other = yield* send(`/v1/units/${stopped}`, { bearer });
          const old = yield* send(`/v1/units/${before.unit.id}`, { cookie });
          yield* status(reached, 200);
          yield* status(other, 404);
          yield* status(old, 404);
          yield* powered({ send, cookie }, unit, "restart");
        }),
        { directory },
      );
    }),
  );

  it.effect("names where an old ID is left, and changes nothing", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      useLongIds();
      const org = yield* booted(
        Effect.map(signedIn("games"), (node) => node.org),
        { directory },
      );
      useShortIds();
      const refused = yield* withDatabase(
        directory,
        Effect.gen(function* () {
          const sql = yield* WriteSql;
          // An ID that maps to itself is one the replacement missed.
          const error = yield* Effect.flip(sql.withTransaction(rewrite(new Map([[org, org]]))));
          const kept = yield* sql<{ id: string }>`SELECT id FROM organisation`;
          assert.deepStrictEqual(
            kept.map((row) => row.id),
            [org],
          );
          return error.message;
        }),
      );
      assert.include(refused, "organisation.id");
      assert.include(refused, "nothing was changed");
    }),
  );
});
