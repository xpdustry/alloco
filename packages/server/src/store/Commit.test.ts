import { type Events, Ids } from "@alloco/contract";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Metric from "effect/Metric";
import * as Ref from "effect/Ref";
import { SqlClient } from "effect/sql";
import * as TestClock from "effect/testing/TestClock";

import { CommitCoordinator } from "./Commit.ts";
import { Failpoints } from "./Failpoints.ts";
import * as TestStore from "./TestStore.ts";

const { durable } = TestStore;

const summary = (events: ReadonlyArray<Events.SequencedEvent>) =>
  Arr.map(events, ({ draft, eventSeq }) => `${eventSeq}:${draft.type}:${draft.resourceId}`);

/** A store whose hooks append every published batch to `published`. */
const harness = Effect.gen(function* () {
  const directory = yield* TestStore.dataDir;
  const batches = yield* Ref.make<ReadonlyArray<string>>([]);
  const store = TestStore.database(
    directory,
    TestStore.recording((events) => Ref.update(batches, (all) => [...all, ...summary(events)])),
  );
  return { directory, published: Ref.get(batches), boot: TestStore.boot(store) };
});

layer(TestStore.platform, { buildPerTest: true })("store/Commit", (it) => {
  it.effect("numbers a commit's events in order, rights changes first", () =>
    Effect.gen(function* () {
      const { boot, published } = yield* harness;
      yield* Effect.gen(function* () {
        const commits = yield* CommitCoordinator;
        const result = yield* commits.commit(
          Effect.succeed({
            result: "first",
            events: [
              TestStore.draft("resource.deleted", "a"),
              TestStore.draft("rights.changed", "b"),
              TestStore.draft("capabilities.invalidated", "c"),
              TestStore.draft("rights.changed", "d"),
            ],
          }),
        );
        yield* commits.commit(Effect.succeed({ result: "silent", events: [], hotUpdates: [] }));
        yield* commits.commit(
          Effect.succeed({ result: "second", events: [TestStore.draft("resource.deleted", "e")] }),
        );
        const events = yield* published;
        const state = yield* durable;
        assert.strictEqual(result, "first");
        assert.deepStrictEqual(events, [
          "1:rights.changed:b",
          "2:rights.changed:d",
          "3:resource.deleted:a",
          "4:capabilities.invalidated:c",
          "5:resource.deleted:e",
        ]);
        assert.strictEqual(state.eventSeq, 5);
      }).pipe(boot);
    }),
  );

  it.effect(
    "names the organisation, project and unit each event's scope sits in, deleted or not",
    () =>
      Effect.gen(function* () {
        const directory = yield* TestStore.dataDir;
        const seen = yield* Ref.make<ReadonlyArray<Events.EventDraft>>([]);
        const store = TestStore.database(
          directory,
          TestStore.recording((events) =>
            Ref.update(seen, (all) => [...all, ...Arr.map(events, ({ draft }) => draft)]),
          ),
        );
        const org = yield* Ids.make("org");
        const project = yield* Ids.make("prj");
        const unit = yield* Ids.make("unt");
        const gone = yield* Ids.make("unt");
        const at = (scope: Events.EventScope): Events.EventDraft => ({
          ...TestStore.draft("resource.deleted", unit),
          scope,
        });
        yield* Effect.gen(function* () {
          const commits = yield* CommitCoordinator;
          yield* TestStore.write(
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* TestStore.insertOrganisation(org, "xpdustry");
              yield* sql`
              INSERT INTO project (id, organisation_id, name, subnet, created_at, updated_at)
              VALUES (${project}, ${org}, 'web', '10.0.0.0/24', 0, 0)
            `;
              yield* sql`
              INSERT INTO unit
                (id, project_id, name, kind, bridge_ip, limits_json, wanted_state, created_at, updated_at)
              VALUES (${unit}, ${project}, 'paper', 'game', '10.42.9.2', '{}', 'stopped', 0, 0)
            `;
            }),
          );
          // Deleted in the very commit that tells of it: its path is still read.
          yield* commits.commit(
            Effect.as(
              SqlClient.SqlClient.use(
                (sql) => sql`UPDATE unit SET deleted_at = 1 WHERE id = ${unit}`,
              ),
              {
                result: undefined,
                events: [
                  at(`unit:${unit}`),
                  at(`project:${project}`),
                  at(`org:${org}`),
                  at("node"),
                  at(`unit:${gone}`),
                ],
              },
            ),
          );
          const drafts = yield* Ref.get(seen);
          const paths = Arr.map(drafts, (draft) => draft.path);
          assert.deepStrictEqual(paths, [
            { orgId: org, projectId: project, unitId: unit },
            { orgId: org, projectId: project, unitId: null },
            { orgId: org, projectId: null, unitId: null },
            undefined,
            // No row to read: no path, and a client aims as wide as it did before paths.
            undefined,
          ]);
        }).pipe(TestStore.boot(store));
      }),
  );

  it.effect("runs one commit at a time, hooks included", () =>
    Effect.gen(function* () {
      const directory = yield* TestStore.dataDir;
      const trace = yield* Ref.make<ReadonlyArray<string>>([]);
      const log = (line: string) => Ref.update(trace, (lines) => [...lines, line]);
      const store = TestStore.database(
        directory,
        TestStore.recording((events) => log(`events ${Arr.join(summary(events), ",")}`)),
      );
      yield* Effect.gen(function* () {
        const commits = yield* CommitCoordinator;
        const entered = yield* Deferred.make<void>();
        const applying = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        const slow = yield* commits
          .commit(
            Effect.gen(function* () {
              yield* log("slow body");
              yield* Deferred.succeed(entered, undefined);
              return {
                result: undefined,
                hotUpdates: [
                  Effect.gen(function* () {
                    yield* log("slow hot update");
                    yield* Deferred.succeed(applying, undefined);
                    yield* Deferred.await(gate);
                  }),
                ],
                events: [TestStore.draft("resource.deleted", "slow")],
              };
            }),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        const fast = yield* commits
          .commit(
            Effect.as(log("fast body"), {
              result: undefined,
              hotUpdates: [log("fast hot update")],
              events: [TestStore.draft("resource.deleted", "fast")],
            }),
          )
          .pipe(Effect.forkChild);
        // The slow commit is durable and has let go of the connection, but not of the commit lock.
        yield* Deferred.await(applying);
        yield* Effect.yieldNow;
        const whileApplying = yield* Ref.get(trace);
        assert.deepStrictEqual(whileApplying, ["slow body", "slow hot update"]);

        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(slow);
        yield* Fiber.join(fast);
        const whole = yield* Ref.get(trace);
        assert.deepStrictEqual(whole, [
          "slow body",
          "slow hot update",
          "events 1:resource.deleted:slow",
          "fast body",
          "fast hot update",
          "events 2:resource.deleted:fast",
        ]);
      }).pipe(TestStore.boot(store));
    }),
  );

  it.effect("finishes a commit whose fiber is interrupted midway", () =>
    Effect.gen(function* () {
      const { boot, published } = yield* harness;
      yield* Effect.gen(function* () {
        const commits = yield* CommitCoordinator;
        const id = yield* Ids.make("org");
        const entered = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        const applied = yield* Ref.make(false);
        const fiber = yield* commits
          .commit(
            Effect.gen(function* () {
              yield* TestStore.insertOrganisation(id, "acme");
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(gate);
              return {
                result: undefined,
                hotUpdates: [Ref.set(applied, true)],
                events: [
                  TestStore.draft("resource.deleted", id),
                  TestStore.draft("rights.changed", id),
                ],
              };
            }),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        fiber.interruptUnsafe();
        yield* Deferred.succeed(gate, undefined);
        const exit = yield* Fiber.await(fiber);
        const state = yield* durable;
        const hotUpdateApplied = yield* Ref.get(applied);
        const events = yield* published;

        assert.isTrue(Exit.hasInterrupts(exit), "the caller still sees its interruption");
        assert.deepStrictEqual(state, { organisations: 1, eventSeq: 2 });
        assert.isTrue(hotUpdateApplied);
        assert.deepStrictEqual(events, [`1:rights.changed:${id}`, `2:resource.deleted:${id}`]);
      }).pipe(boot);
    }),
  );

  it.effect.each(["beforeCommit", "beforeCommitFinish", "sqliteFull"] as const)(
    "rolls back and publishes nothing when the %s failpoint fires",
    (point) =>
      Effect.gen(function* () {
        const { boot, published } = yield* harness;
        yield* Effect.gen(function* () {
          const commits = yield* CommitCoordinator;
          const failpoints = yield* Failpoints;
          const applied = yield* Ref.make(false);
          const id = yield* Ids.make("org");
          const write = commits.commit(
            Effect.as(TestStore.insertOrganisation(id, "acme"), {
              result: undefined,
              hotUpdates: [Ref.set(applied, true)],
              events: [TestStore.draft("resource.deleted", id)],
            }),
          );

          yield* failpoints.arm(point);
          const error = yield* Effect.flip(write);
          const failed = yield* durable;
          const hotUpdateApplied = yield* Ref.get(applied);
          const eventsAfterFailure = yield* published;
          assert.strictEqual(
            error._tag,
            point === "sqliteFull" ? "StoreFull" : "FailpointTriggered",
          );
          assert.deepStrictEqual(failed, { organisations: 0, eventSeq: 0 });
          assert.isFalse(hotUpdateApplied);
          assert.deepStrictEqual(eventsAfterFailure, []);

          yield* write;
          const retried = yield* durable;
          const events = yield* published;
          assert.deepStrictEqual(retried, { organisations: 1, eventSeq: 1 });
          assert.deepStrictEqual(events, [`1:resource.deleted:${id}`]);
        }).pipe(boot);
      }),
  );

  it.effect("runs every hot update after a durable commit, a defective one only logged", () =>
    Effect.gen(function* () {
      const { boot, published } = yield* harness;
      yield* Effect.gen(function* () {
        const commits = yield* CommitCoordinator;
        const ran = yield* Ref.make<ReadonlyArray<string>>([]);
        const id = yield* Ids.make("org");
        const result = yield* commits.commit(
          Effect.as(TestStore.insertOrganisation(id, "acme"), {
            result: "kept",
            events: [TestStore.draft("resource.deleted", id)],
            hotUpdates: [
              Effect.die("the gateway signal broke"),
              Ref.update(ran, (all) => [...all, "after the broken one"]),
            ],
          }),
        );
        const after = yield* durable;
        const updates = yield* Ref.get(ran);
        assert.strictEqual(result, "kept");
        assert.strictEqual(after.organisations, 1);
        assert.deepStrictEqual(updates, ["after the broken one"]);
        const events = yield* published;
        assert.deepStrictEqual(events, [`1:resource.deleted:${id}`]);
      }).pipe(boot);
    }),
  );

  it.effect("keeps a commit that fails after COMMIT, as a crash there would", () =>
    Effect.gen(function* () {
      const { boot, published } = yield* harness;
      yield* Effect.gen(function* () {
        const commits = yield* CommitCoordinator;
        const failpoints = yield* Failpoints;
        const id = yield* Ids.make("org");
        yield* failpoints.arm("afterCommit");
        const error = yield* Effect.flip(
          commits.commit(
            Effect.as(TestStore.insertOrganisation(id, "acme"), {
              result: undefined,
              events: [TestStore.draft("resource.deleted", id)],
            }),
          ),
        );
        const state = yield* durable;
        const events = yield* published;
        assert.strictEqual(error._tag, "FailpointTriggered");
        assert.deepStrictEqual(state, { organisations: 1, eventSeq: 1 });
        assert.deepStrictEqual(events, []);
      }).pipe(boot);
    }),
  );

  it.effect("rolls back a body that fails, and keeps its error", () =>
    Effect.gen(function* () {
      const { boot, published } = yield* harness;
      yield* Effect.gen(function* () {
        const commits = yield* CommitCoordinator;
        const id = yield* Ids.make("org");
        const refused = yield* Effect.flip(
          commits.commit(
            TestStore.insertOrganisation(id, "acme").pipe(
              Effect.andThen(Effect.fail("refused" as const)),
              Effect.as({ result: undefined }),
            ),
          ),
        );
        const broken = yield* Effect.flip(
          commits.commit(
            SqlClient.SqlClient.use((sql) =>
              Effect.as(sql`INSERT INTO no_such_table (id) VALUES (1)`, { result: undefined }),
            ),
          ),
        );
        const state = yield* durable;
        const events = yield* published;
        const failures = (yield* Metric.snapshot).filter(
          (metric) => metric.id === "alloco_commit_failures_total",
        );
        assert.strictEqual(refused, "refused");
        assert.strictEqual(broken._tag, "StoreError");
        assert.deepStrictEqual(state, { organisations: 0, eventSeq: 0 });
        assert.deepStrictEqual(events, []);
        // Only the store's own trouble counts; a body's domain error is the store working.
        assert.deepStrictEqual(
          failures.map((metric) => metric.attributes),
          [{ kind: "store_error" }],
        );
      }).pipe(Effect.provideService(Metric.MetricRegistry, new Map()), boot);
    }),
  );

  it.effect("refuses a commit from inside a commit body instead of deadlocking", () =>
    Effect.gen(function* () {
      const { boot } = yield* harness;
      yield* Effect.gen(function* () {
        const commits = yield* CommitCoordinator;
        const nested = commits.commit(Effect.succeed({ result: undefined }));
        const exit = yield* Effect.exit(commits.commit(Effect.as(nested, { result: undefined })));
        assert.isTrue(Exit.isFailure(exit) && !Exit.hasInterrupts(exit));
      }).pipe(boot);
    }),
  );

  it.effect("waits out another writer with backoff instead of failing busy", () =>
    Effect.gen(function* () {
      const { boot, directory } = yield* harness;
      yield* Effect.gen(function* () {
        const commits = yield* CommitCoordinator;
        const other = yield* SqliteClient.make({
          filename: TestStore.databaseFile(directory),
          busyTimeout: 0,
        });
        const id = yield* Ids.make("org");

        yield* other.unsafe("BEGIN IMMEDIATE");
        const fiber = yield* commits
          .commit(Effect.as(TestStore.insertOrganisation(id, "acme"), { result: undefined }))
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        assert.isUndefined(fiber.pollUnsafe(), "the commit is backing off, not failed");

        yield* other.unsafe("ROLLBACK");
        yield* TestClock.adjust("20 millis");
        yield* Fiber.join(fiber);
        const state = yield* durable;
        assert.strictEqual(state.organisations, 1);
      }).pipe(boot);
    }),
  );
});
