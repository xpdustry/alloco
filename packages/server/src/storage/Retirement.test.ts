/**
 * Deleting a unit (as its retirement step does), project or organisation through its service leaves no live row pointing at it:
 * every foreign key in the schema is swept, so a table added later is covered the day it lands.
 */
import { Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { SqlClient, type SqlError } from "effect/sql";
import * as Str from "effect/String";

import * as AccessLayer from "#access/AccessLayer.ts";
import { Organisations } from "#access/Organisations.ts";
import * as TestAccess from "#access/TestAccess.ts";
import * as CatalogLayer from "#catalog/CatalogLayer.ts";
import { Projects } from "#catalog/Projects.ts";
import * as TestCatalog from "#catalog/TestCatalog.ts";
import { Units } from "#catalog/Units.ts";
import { Variables } from "#catalog/Variables.ts";
import * as EventBus from "#events/EventBus.ts";
import * as FakeCloudflareDns from "#gateway/FakeCloudflareDns.ts";
import * as FakeHost from "#host/FakeHost.ts";
import * as QuotaGuard from "#host/QuotaGuard.ts";
import * as TestOps from "#ops/TestOps.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as KeyRing from "#store/KeyRing.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";
import * as Secrets from "#store/Secrets.ts";
import * as TestStore from "#store/TestStore.ts";

import * as StorageLayer from "./StorageLayer.ts";
import * as VolumeProvisioner from "./VolumeProvisioner.ts";
import * as Volumes from "./Volumes.ts";

const MiB = 1024 * 1024;

/** Kept on purpose after their parent is gone: what happened, and what cleanup still owes. */
const HISTORY = new Set([
  "history_entry",
  "run",
  "stop_intent",
  "metric_rollup",
  "effective_spec",
  "volume_allocation",
  "backup",
]);

/** A row carrying one of these, set, is retired itself rather than pointing at a live parent. */
const RETIRED = ["deleted_at", "released_at", "revoked_at", "withdrawn_at", "deactivated_at"];

const zone = (directory: string) =>
  TestOps.operationRunner(
    Effect.map(VolumeProvisioner.VolumeProvisioner, (provisioner) => ({
      steps: provisioner.steps,
    })),
  ).pipe(
    // No NodeProbe here: the seccomp guard probe passed.
    Layer.provideMerge(QuotaGuard.settled(true)),
    Layer.provideMerge(
      StorageLayer.layer({ volumesDir: "/srv/alloco/volumes", managedDir: "/srv/alloco/managed" }),
    ),
    Layer.provideMerge(QuotaGuard.layer),
    Layer.provideMerge(CatalogLayer.layer.pipe(Layer.provideMerge(FakeCloudflareDns.layer()))),
    Layer.provideMerge(TestCatalog.hostPorts),
    Layer.provideMerge(AccessLayer.layer({ passwordHash: TestAccess.CHEAP_PASSWORD_HASH })),
    Layer.provideMerge(Secrets.layer),
    Layer.provideMerge(KeyRing.layer({ path: TestStore.keyFile(directory) })),
    Layer.provideMerge(TestStore.database(directory)),
    Layer.provideMerge(EventBus.layer()),
    Layer.provideMerge(TestOps.workers),
    Layer.provideMerge(FakeHost.layer),
  );

/** Every message down an error's `cause` chain: SQLite's own sits a few levels in. */
const causes = (error: unknown): string => {
  const message =
    Predicate.hasProperty(error, "message") && typeof error.message === "string"
      ? error.message
      : "";
  return Predicate.hasProperty(error, "cause") ? `${message} ${causes(error.cause)}` : message;
};

const write = Effect.fn("write")(function* (
  statement: Effect.Effect<unknown, SqlError.SqlError, SqlClient.SqlClient>,
) {
  const commits = yield* CommitCoordinator;
  yield* commits.commit(Effect.as(statement, { result: undefined }));
});

const NameRow = Schema.Struct({ name: Schema.String });
const ForeignKeyRow = Schema.Struct({ table: Schema.String, from: Schema.String });

/** `child.from` references `parent`, whose rows are tombstoned rather than deleted. */
interface Edge {
  readonly child: string;
  readonly from: string;
  readonly parent: string;
  /** The child's own retirement columns: a row with one set is not live. */
  readonly retired: ReadonlyArray<string>;
}

const columnsOf = (table: string) =>
  SqlClient.SqlClient.use((sql) =>
    sql
      .unsafe(`PRAGMA table_info(${table})`)
      .pipe(Rows.all(NameRow), Effect.map(Arr.map(({ name }) => name))),
  );

const edgesFrom = Effect.fn("edgesFrom")(function* (child: string) {
  const sql = yield* SqlClient.SqlClient;
  const keys = yield* sql.unsafe(`PRAGMA foreign_key_list(${child})`).pipe(Rows.all(ForeignKeyRow));
  const own = yield* columnsOf(child);
  const edges: Array<Edge> = [];
  for (const { table: parent, from } of keys) {
    if ((yield* columnsOf(parent)).includes("deleted_at")) {
      edges.push({ child, from, parent, retired: Arr.filter(RETIRED, (c) => own.includes(c)) });
    }
  }
  return edges;
});

const tombstoneEdges = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
  `.pipe(Rows.all(NameRow));
  const edges = yield* Effect.forEach(tables, ({ name }) => edgesFrom(name), {
    concurrency: 1,
  });
  return Arr.flatten(edges);
});

/** Live rows, outside the history tables, that point at a tombstoned unit, project or organisation. */
const orphans = Effect.gen(function* () {
  const readDb = yield* ReadDb;
  return yield* readDb.read(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const edges = yield* tombstoneEdges;
      const live = Arr.filter(edges, ({ child }) => !HISTORY.has(child));
      const counted = yield* Effect.forEach(
        live,
        ({ child, from, parent, retired }) =>
          sql
            .unsafe(
              `SELECT count(*) AS count FROM ${child}
               WHERE ${from} IN (SELECT id FROM ${parent} WHERE deleted_at IS NOT NULL)
               ${Arr.join(
                 Arr.map(retired, (column) => ` AND ${column} IS NULL`),
                 "",
               )}`,
            )
            .pipe(
              Rows.count,
              Effect.map((count) => `${child}.${from} -> ${parent}: ${count}`),
            ),
        { concurrency: 1 },
      );
      return { edges: Arr.map(edges, ({ child, from }) => `${child}.${from}`), counted };
    }),
  );
});

layer(TestStore.platform, { buildPerTest: true })("retirement", (it) => {
  it.effect("leaves no live row pointing at a deleted unit, project or organisation", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      yield* Effect.gen(function* () {
        const { admin } = yield* TestAccess.bootstrapped;
        const organisations = yield* Organisations;
        const projects = yield* Projects;
        const units = yield* Units;
        const variables = yield* Variables;
        const volumes = yield* Volumes.Volumes;

        const org = yield* organisations.create(admin, {
          name: "beta",
          budget: TestAccess.BUDGET,
        });
        yield* organisations.addPortRange(admin, org.id, { fromPort: 30_000, toPort: 30_010 });
        const project = yield* projects.create(admin, org.id, { name: "games" });
        const lobby = yield* units.create(admin, project.id, { name: "lobby", kind: "game" });
        const paper = yield* units.create(admin, project.id, {
          name: "paper",
          kind: "game",
          startsAfter: [lobby.id],
        });
        const port = yield* units.addPort(admin, paper.id, {
          containerPort: 25565,
          protocol: "tcp",
          http: true,
          hostPort: 30_001,
        });
        const secret = { op: "set", key: "TOKEN", kind: "secret", value: "hunter2" } as const;
        yield* variables.edit(admin, { kind: "unit", id: paper.id }, [secret]);
        yield* variables.edit(admin, { kind: "project", id: project.id }, [secret]);
        const world = yield* volumes.create(admin, project.id, {
          name: "world",
          capBytes: 64 * MiB,
          ownerUid: 1000,
          ownerGid: 1000,
        });
        const managedFile = yield* Ids.make("mfl");
        const domain = yield* Ids.make("dom");
        yield* write(
          SqlClient.SqlClient.use(
            (sql) => sql`
            INSERT INTO mount (unit_id, volume_id, target) VALUES (${paper.id}, ${world.id}, '/data')
          `,
          ),
        );
        yield* write(
          SqlClient.SqlClient.use(
            (sql) => sql`
            INSERT INTO managed_file (id, unit_id, target, kind, content, created_at, updated_at)
            VALUES (${managedFile}, ${paper.id}, '/motd', 'text', 'hi', 0, 0)
          `,
          ),
        );
        yield* write(
          SqlClient.SqlClient.use(
            (sql) => sql`
            INSERT INTO key_patch (unit_id, target, format, entries_json, created_at, updated_at)
            VALUES (${paper.id}, '/server.properties', 'properties', '{}', 0, 0)
          `,
          ),
        );
        yield* write(
          SqlClient.SqlClient.use(
            (sql) => sql`
            INSERT INTO domain_claim
              (id, port_id, kind, hostname, verification_token, verified_at, acme_state,
                created_at, updated_at)
            VALUES (${domain}, ${port.id}, 'http', 'play.example.com', ${"0".repeat(32)}, 0,
              'active', 0, 0)
          `,
          ),
        );

        yield* TestCatalog.retire(paper.id);
        yield* TestCatalog.retire(lobby.id);
        yield* volumes.delete(admin, world.id, { deleteBackups: false });
        yield* projects.delete(admin, project.id);
        yield* organisations.delete(admin, org.id);
        const swept = yield* orphans;

        assert.includeMembers(swept.edges, [
          "unit_port.unit_id",
          "unit_dependency.starts_after_unit_id",
          "variable.project_id",
          "mount.unit_id",
          "key_patch.unit_id",
          "port_range.organisation_id",
        ]);
        assert.deepStrictEqual(
          Arr.filter(swept.counted, (line) => !Str.endsWith(": 0")(line)),
          [],
          "every live child of a tombstone",
        );
      }).pipe(TestStore.boot(zone(directory)));
    }),
  );

  it.effect("refuses, in the database itself, to release a port range a live unit publishes", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      yield* Effect.gen(function* () {
        const { admin, org } = yield* TestAccess.bootstrapped;
        const organisations = yield* Organisations;
        const projects = yield* Projects;
        const units = yield* Units;
        const range = yield* organisations.addPortRange(admin, org, {
          fromPort: 30_000,
          toPort: 30_010,
        });
        const project = yield* projects.create(admin, org, { name: "games" });
        const paper = yield* units.create(admin, project.id, { name: "paper", kind: "game" });
        yield* units.addPort(admin, paper.id, {
          containerPort: 25565,
          protocol: "tcp",
          hostPort: 30_001,
        });
        const release = write(
          SqlClient.SqlClient.use(
            (sql) => sql`UPDATE port_range SET released_at = 1 WHERE id = ${range.id}`,
          ),
        );

        const refused = yield* Effect.flip(release);
        yield* TestCatalog.retire(paper.id);
        yield* release;

        assert.strictEqual(refused._tag, "StoreError");
        assert.include(causes(refused), "port range still publishes claimed ports");
      }).pipe(TestStore.boot(zone(directory)));
    }),
  );

  it.effect("refuses, in the database itself, a mount of another project's volume", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      yield* Effect.gen(function* () {
        const { org } = yield* TestAccess.bootstrapped;
        const games = yield* TestAccess.project(org, "games");
        const web = yield* TestAccess.project(org, "web");
        const paper = yield* TestAccess.unit(games, "paper");
        const site = yield* TestAccess.unit(web, "site");
        const world = yield* TestAccess.volume(games, "world", [paper]);
        const attached = yield* write(
          SqlClient.SqlClient.use(
            (sql) => sql`
              INSERT INTO mount (unit_id, volume_id, target) VALUES (${site}, ${world}, '/data')
            `,
          ),
        ).pipe(Effect.flip);
        const moved = yield* write(
          SqlClient.SqlClient.use(
            (sql) => sql`UPDATE mount SET unit_id = ${site} WHERE unit_id = ${paper}`,
          ),
        ).pipe(Effect.flip);
        yield* write(
          SqlClient.SqlClient.use(
            (sql) => sql`UPDATE mount SET read_only = 1 WHERE unit_id = ${paper}`,
          ),
        );

        for (const refused of [attached, moved]) {
          assert.include(causes(refused), "a unit mounts only its own project's volumes");
        }
      }).pipe(TestStore.boot(zone(directory)));
    }),
  );
});
