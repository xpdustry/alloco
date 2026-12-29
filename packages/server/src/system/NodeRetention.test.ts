import { Access, Ids } from "@alloco/contract";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import { bootstrapped } from "#access/TestAccess.ts";
import { Volumes } from "#storage/Volumes.ts";
import { VolumeWrites } from "#storage/VolumeWrites.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as Rows from "#store/Rows.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteDb } from "#store/WriteDb.ts";
import { WriteSql } from "#store/WriteSql.ts";
import * as TestLifecycle from "#units/TestLifecycle.ts";

import * as NodeRetention from "./NodeRetention.ts";

const DAY = 86_400_000;
const NOW = 1_000 * DAY;
const retention = NodeRetention.layer({ volumesDir: "/srv/alloco/volumes" });

const IdRow = Schema.Struct({ id: Schema.String });
const toJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const ids = (table: string) =>
  WriteDb.use(({ sql }) =>
    sql`SELECT CAST(id AS TEXT) AS id FROM ${sql.literal(table)} ORDER BY id`.pipe(
      Rows.all(IdRow),
      Effect.map(Arr.map((row) => row.id)),
    ),
  );

const holds = (table: string, expected: ReadonlyArray<string>) =>
  Effect.map(ids(table), (found) => assert.deepStrictEqual(found, expected.toSorted()));

const write = <A, E>(change: (sql: WriteSql["Service"]) => Effect.Effect<A, E>) =>
  CommitCoordinator.use((commits) =>
    commits.commit(WriteSql.use((sql) => Effect.as(change(sql), { result: undefined }))),
  );

const insert = (table: string, rows: ReadonlyArray<Record<string, string | number | null>>) =>
  write((sql) =>
    Effect.forEach(rows, (row) => sql`INSERT INTO ${sql.literal(table)} ${sql.insert(row)}`, {
      concurrency: 1,
    }),
  );

layer(TestStore.platform, { buildPerTest: true })("retention", (it) => {
  it.effect("deletes what is old, never what is open, in use or the newest of its owner", () =>
    // The clock is set before the node boots: a jump under a running node replays every pass.
    Effect.andThen(
      TestClock.setTime(NOW),
      TestLifecycle.bare(
        Effect.gen(function* () {
          const { org } = yield* bootstrapped;
          const [person = ""] = yield* ids("person");
          const project = yield* TestAccess.project(org, "kept");
          const busy = yield* TestAccess.unit(project, "busy");
          const quiet = yield* TestAccess.unit(project, "quiet");
          const daysAgo = (days: number) => NOW - days * DAY;

          const operation = (name: string, unit: string, days: number, finished = true) => ({
            id: `op_${name}`,
            kind: "unit.start",
            actor: "system",
            state: finished ? "done" : "needs_attention",
            scope: `unit:${unit}`,
            input_json: "{}",
            created_at: daysAgo(days),
            finished_at: finished ? daysAgo(days) : null,
          });
          const operations = [
            operation("busy_old", busy, 31),
            operation("busy_locked", busy, 40),
            operation("busy_open", busy, 50, false),
            operation("busy_recent", busy, 29),
            operation("quiet_older", quiet, 200),
            operation("quiet_newest", quiet, 199),
          ];
          yield* insert("operation", operations);
          yield* insert(
            "operation_step",
            Arr.map(operations, ({ id }) => ({
              operation_id: id,
              idx: 0,
              tag: "s",
              state: "done",
            })),
          );
          const lock = { resource_key: `unit:${busy}`, operation_id: "op_busy_locked" };
          yield* insert("operation_lock", [{ ...lock, acquired_at: 0 }]);

          const history = (id: string, days: number) => ({
            id,
            at: daysAgo(days),
            actor: "system",
            verb: "unit.started",
            detail_json: "{}",
          });
          const before = yield* ids("history_entry");
          yield* insert("history_entry", [history("aud_old", 366), history("aud_recent", 364)]);

          const run = (name: string, unit: string, started: number, exited: number | null) => ({
            id: `run_${name}`,
            unit_id: unit,
            container_id: name,
            generation: 0,
            started_at: daysAgo(started),
            engine_started_at: "0",
            exited_at: exited === null ? null : daysAgo(exited),
          });
          yield* insert("run", [
            run("busy_old", busy, 100, 91),
            run("busy_open", busy, 100, null),
            run("busy_shown", busy, 100, 91),
            run("busy_recent", busy, 100, 89),
            run("busy_newest", busy, 95, 94),
            run("quiet_newest", quiet, 200, 199),
          ]);
          yield* write(
            (sql) => sql`UPDATE unit SET observed_run_id = 'run_busy_shown' WHERE id = ${busy}`,
          );
          const stop = (id: number, ended: number | null) => ({
            id,
            unit_id: busy,
            container_id: "c",
            reason: "planned stop",
            recorded_at: 0,
            ended_at: ended === null ? null : daysAgo(ended),
          });
          yield* insert("stop_intent", [stop(1, 31), stop(2, 29), stop(3, null)]);

          const session = (id: string, days: number) => ({
            id,
            person_id: person,
            secret_hash: id,
            created_at: 0,
            last_seen_at: 0,
            expires_at: daysAgo(days),
          });
          const signedIn = yield* ids("session");
          yield* insert("session", [session("ses_old", 31), session("ses_recent", 29)]);

          const [role = ""] = yield* ids("role");
          const invite = (id: string, days: number) => ({
            id,
            organisation_id: org,
            role_id: role,
            scope: Access.orgScope(org),
            code_hash: id,
            created_by_person_id: person,
            created_at: 0,
            expires_at: daysAgo(days),
          });
          yield* insert("invite", [invite("inv_old", 31), invite("inv_recent", 29)]);

          const alert = (name: string, resolved: number | null) => ({
            id: `alr_${name}`,
            kind: "backup_failed",
            severity: "warning",
            scope: Access.projectScope(project),
            subject: `volume:${name}`,
            summary: "s",
            raised_at: 0,
            last_raised_at: 0,
            resolved_at: resolved === null ? null : daysAgo(resolved),
          });
          yield* insert("alert", [alert("open", null), alert("old", 91), alert("recent", 89)]);

          const node = yield* NodeRetention.NodeRetention;
          yield* node.pass;
          const kept = ["op_busy_locked", "op_busy_open", "op_busy_recent", "op_quiet_newest"];
          yield* holds("operation", kept);
          const steps =
            yield* TestAccess.select`SELECT operation_id FROM operation_step ORDER BY operation_id`;
          assert.deepStrictEqual(
            steps,
            Arr.map(kept, (id) => [id]),
          );
          // Only this seed has a finished operation hold a lock; alloco never commits one.
          yield* write((sql) => sql`DELETE FROM operation_lock`);
          yield* holds("history_entry", [...before, "aud_recent"]);
          yield* holds("run", [
            "run_busy_newest",
            "run_busy_open",
            "run_busy_recent",
            "run_busy_shown",
            "run_quiet_newest",
          ]);
          yield* holds("stop_intent", ["2", "3"]);
          yield* holds("session", [...signedIn, "ses_recent"]);
          yield* holds("invite", ["inv_recent"]);
          yield* holds("alert", ["alr_open", "alr_recent"]);
          const free = yield* TestAccess.select`SELECT freelist_count FROM pragma_freelist_count()`;
          assert.deepStrictEqual(free, [[0]]);

          yield* insert(
            "alert",
            Arr.makeBy(NodeRetention.ALERTS_KEPT, (n) => alert(`flap_${n}`, 1)),
          );
          yield* node.pass;
          const alerts = yield* ids("alert");
          assert.lengthOf(alerts, NodeRetention.ALERTS_KEPT + 1);
          assert.include(alerts, "alr_open");
          assert.notInclude(alerts, "alr_recent");
        }).pipe(Effect.provide(retention)),
      ),
    ),
  );

  it.effect("expires failed backups and sweeps scratch no unfinished operation names", () =>
    Effect.andThen(
      TestClock.setTime(100 * DAY),
      TestLifecycle.world(({ org }) =>
        Effect.gen(function* () {
          const project = yield* TestAccess.project(org, "kept");
          const volume = yield* TestAccess.volume(project, "gone", []);
          const host = yield* FakeHostControl;
          const commits = yield* CommitCoordinator;
          const backup = (state: string, kind: string, at: number) =>
            Effect.flatMap(Ids.make("bak"), (id) =>
              commits.commit(
                WriteSql.use((sql) =>
                  Effect.as(
                    sql`
                      INSERT INTO backup (id, project_id, volume_id, volume_name,
                        destination_json, kind, format, object_key, state, size_bytes, sha256,
                        created_at, finished_at)
                      VALUES (${id}, ${project}, ${volume}, 'gone', '{"kind":"local"}', ${kind}, 'tar',
                        ${`gone/${id}.tar`}, ${state}, ${state === "done" ? 1 : null},
                        ${state === "done" ? "0" : null}, ${at}, ${at})
                    `,
                    { result: id },
                  ),
                ),
              ),
            );
          yield* backup("failed", "scheduled", 60 * DAY);
          const recent = yield* backup("failed", "manual", 90 * DAY);
          const manual = yield* backup("done", "manual", DAY);
          const running = yield* Ids.make("op");
          const nodeInput = yield* toJson({ input: {} });
          yield* commits.commit(
            WriteSql.use((sql) =>
              Effect.as(
                sql`
                  INSERT INTO operation (id, kind, actor, state, scope, input_json, created_at)
                  VALUES (${running}, 'volume.restore', 'system', 'running', 'node',
                    ${nodeInput}, ${99 * DAY})
                `,
                { result: undefined },
              ),
            ),
          );
          const scratch = "/srv/alloco/volumes/.scratch";
          yield* host.addDirectory(scratch);
          yield* host.addDirectory(`${scratch}/${running}`);
          const stuck = `${scratch}/bak_0000000000000000000000000!`;
          yield* host.addDirectory(stuck);
          yield* host.failRemovals(stuck, "EIO");
          yield* host.addDirectory(`${scratch}/bak_00000000000000000000000000`);

          const node = yield* NodeRetention.NodeRetention;
          yield* node.pass;
          const left = yield* ids("backup");
          assert.deepStrictEqual(left, [manual, recent].toSorted());
          const realHost = yield* Host;
          const listing = yield* realHost.listDir(scratch, "", { limit: 10 });
          assert.deepStrictEqual(
            listing._tag === "listed" ? Arr.map(listing.entries, (entry) => entry.name) : [],
            ["bak_0000000000000000000000000!", running],
          );
        }).pipe(Effect.provide(retention)),
      ),
    ),
  );

  it.effect("removes a volume's cut-off temporaries once no write can be filling them", () =>
    TestLifecycle.world(({ admin, org }) =>
      Effect.gen(function* () {
        const commits = yield* CommitCoordinator;
        yield* commits.commit(
          WriteSql.use((sql) =>
            Effect.as(
              sql`UPDATE organisation SET budget_disk_bytes = ${1 << 30} WHERE id = ${org}`,
              { result: undefined },
            ),
          ),
        );
        const project = yield* TestAccess.project(org, "kept");
        const volumes = yield* Volumes;
        const volume = yield* volumes.create(admin, project, {
          name: "world",
          capBytes: 64 * 1024 * 1024,
          ownerUid: 1000,
          ownerGid: 1000,
        });
        const directory = yield* TestLifecycle.holds(volume.id, 0);
        const host = yield* FakeHostControl;
        for (const name of [".alloco-0a1b2c.tmp", ".alloco-pack-00ff.tmp", "keep.tmp"]) {
          yield* host.addFile(`${directory}/${name}`, new Uint8Array(8));
        }
        for (const name of [".alloco-extract-op_x", ".alloco-0d1e2f.tmp"]) {
          yield* host.addDirectory(`${directory}/${name}`);
        }
        const writes = yield* VolumeWrites;
        const saving = yield* Deferred.make<void>();
        const saved = yield* Deferred.make<void>();
        const save = yield* Effect.forkChild(
          writes.serialize(
            volume.id,
            Deferred.succeed(saving, undefined).pipe(Effect.andThen(Deferred.await(saved))),
          ),
        );
        yield* Deferred.await(saving);
        const node = yield* NodeRetention.NodeRetention;
        const passing = yield* Effect.forkChild(node.pass);
        yield* Effect.yieldNow;
        const during = yield* host.entry(`${directory}/.alloco-0a1b2c.tmp`);
        assert.isDefined(during, "a temporary went while a save held the volume");
        yield* Deferred.succeed(saved, undefined);
        yield* Fiber.join(save);
        yield* Fiber.join(passing);
        const realHost = yield* Host;
        const listing = yield* realHost.listDir(directory, "", { limit: 10 });
        assert.deepStrictEqual(
          listing._tag === "listed" ? Arr.map(listing.entries, (entry) => entry.name) : [],
          [".alloco-0d1e2f.tmp", ".alloco-extract-op_x", "keep.tmp"],
        );
      }).pipe(Effect.provide(retention)),
    ),
  );
});
