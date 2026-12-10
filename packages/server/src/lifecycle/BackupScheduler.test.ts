import { Catalog, Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { type SqlError, SqlClient } from "effect/sql";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import * as NodeHealth from "#catalog/NodeHealth.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import type { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";

import { Backups } from "./Backups.ts";
import * as BackupScheduler from "./BackupScheduler.ts";

const HOUR = 60 * 60 * 1000;

type Behaviour = "succeed" | "fail" | "hang" | "die";

/** What the scheduler asked of backups, and how each scheduled backup it submits turns out. */
interface Script {
  readonly behaviour: Ref.Ref<Behaviour>;
  readonly submitted: Ref.Ref<number>;
  readonly settles: Ref.Ref<number>;
  readonly checks: Ref.Ref<number>;
}

const write = (statement: Effect.Effect<unknown, SqlError.SqlError, SqlClient.SqlClient>) =>
  Effect.flatMap(CommitCoordinator, (commits) =>
    commits.commit(Effect.as(Effect.orDie(statement), { result: undefined })),
  );

const unused = () => Effect.die("not used by the scheduler");

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeCheck = Schema.decodeEffect(Schema.fromJsonString(Catalog.NodeHealthCheck));

type Scheduler = BackupScheduler.BackupScheduler["Service"];

/** One pass submits backups for exactly `expected`. */
const ticks = (running: Scheduler, expected: ReadonlyArray<Ids.VolumeId>, message?: string) =>
  Effect.map(running.tickOnce, (submitted) => assert.deepStrictEqual(submitted, expected, message));

/** The clock as a VM that slept `millis` sees it on waking: its monotonic clock missed them. */
const suspendedFor = (millis: number) =>
  Effect.clockWith((clock): Effect.Effect<Clock.Clock> => {
    const missed = BigInt(millis) * 1_000_000n;
    return Effect.succeed({
      currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
      currentTimeMillis: clock.currentTimeMillis,
      currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
      currentTimeNanos: clock.currentTimeNanos,
      monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe() - missed,
      monotonicTimeNanos: Effect.sync(() => clock.monotonicTimeNanosUnsafe() - missed),
      sleep: (duration) => clock.sleep(duration),
    });
  });

/** What `ref` counted so far is `expected`. */
const counted = (ref: Ref.Ref<number>, expected: number, message?: string) =>
  Effect.map(Ref.get(ref), (count) => assert.strictEqual(count, expected, message));

/**
 * Backups as the scheduler sees them: a submitted scheduled backup is at once a `done` backup
 * dated by the wall clock, or a failed operation, or a submission that never returns.
 */
const fakeBackups = (script: Script) =>
  Layer.effect(
    Backups,
    Effect.map(Effect.context<ReadDb | CommitCoordinator>(), (context) =>
      Backups.of({
        list: unused,
        get: unused,
        delete: unused,
        download: unused,
        dropUnfinishedUploads: Effect.succeed(0),
        upload: unused,
        backup: unused,
        restore: unused,
        restoreChecks: unused,
        finishDeletions: unused,
        expireFailed: unused,
        settle: Effect.as(
          Ref.update(script.settles, (n) => n + 1),
          [],
        ),
        checkArchives: Effect.as(
          Ref.update(script.checks, (n) => n + 1),
          {
            missing: [],
            found: [],
          },
        ),
        scheduled: (volume) =>
          submit(script, volume).pipe(Effect.provideContext(context), Effect.orDie),
      }),
    ),
  );

/** One scheduled backup of `volume`, turning out as the script says. */
const submit = Effect.fn("submit")(function* (script: Script, volume: Ids.VolumeId) {
  yield* Ref.update(script.submitted, (n) => n + 1);
  const behaviour = yield* Ref.get(script.behaviour);
  if (behaviour === "hang") return yield* Effect.never;
  if (behaviour === "die") return yield* Effect.die("the store broke");
  const operation = yield* Ids.make("op");
  if (behaviour === "fail") {
    yield* failed(volume, operation);
    return operation;
  }
  yield* backedUp(volume);
  return operation;
});

const backedUp = Effect.fn("backedUp")(function* (volume: Ids.VolumeId, at?: number) {
  const id = yield* Ids.make("bak");
  const now = at ?? (yield* Effect.clockWith((clock) => clock.currentTimeMillis));
  const project = yield* TestAccess.select`SELECT project_id FROM volume WHERE id = ${volume}`;
  yield* write(
    SqlClient.SqlClient.use(
      (sql) => sql`
        INSERT INTO backup (id, project_id, volume_id, volume_name, destination_json, kind,
          format, object_key, state, size_bytes, sha256, created_at, finished_at)
        VALUES (${id}, ${String(project[0]?.[0])}, ${volume}, 'world',
          '{"kind":"local"}', 'scheduled', 'tar.zst', ${`${volume}/${id}.tar.zst`}, 'done', 1, 'aa', ${now}, ${now})
      `,
    ),
  );
  return id;
});

const failed = Effect.fn("failed")(function* (volume: Ids.VolumeId, operation: Ids.OperationId) {
  const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
  const input = yield* Effect.orDie(encodeJson({ input: { volumeId: volume, kind: "scheduled" } }));
  yield* write(
    SqlClient.SqlClient.use(
      (sql) => sql`
        INSERT INTO operation
          (id, kind, actor, state, scope, volume_id, input_json, created_at, finished_at)
        VALUES (${operation}, 'volume.backup', 'system', 'failed', 'node', ${volume}, ${input},
          ${now}, ${now})
      `,
    ),
  );
});

/** A prepared volume following an hourly policy, and a scheduler over the fake backups. */
const onNode = <A, E>(
  test: (scene: {
    readonly volume: Ids.VolumeId;
    readonly script: Script;
    readonly held: Ref.Ref<boolean>;
    readonly starting: Ref.Ref<boolean>;
    readonly scheduler: () => Effect.Effect<
      BackupScheduler.BackupScheduler["Service"],
      never,
      ReadDb | CommitCoordinator
    >;
  }) => Effect.Effect<A, E, ReadDb | CommitCoordinator>,
) =>
  TestAccess.world(({ org }) =>
    Effect.gen(function* () {
      const project = yield* TestAccess.project(org, "games");
      const volume = yield* TestAccess.volume(project, "world", []);
      const policy = yield* Ids.make("bpl");
      const allocation = yield* Ids.make("val");
      yield* write(
        SqlClient.SqlClient.use((sql) =>
          Effect.andThen(
            sql`
              INSERT INTO backup_policy (id, organisation_id, name, tiers_json, destination_json,
                created_at, updated_at)
              VALUES (${policy}, ${org}, 'hourly', '{"hourly":3}', '{"kind":"local"}', 0, 0)
            `,
            Effect.andThen(
              sql`UPDATE volume SET backup_policy_id = ${policy} WHERE id = ${volume}`,
              sql`
                INSERT INTO volume_allocation (id, volume_id, directory, preparation_json, created_at)
                VALUES (${allocation}, ${volume}, '/srv/v', '{"engineVolume":"alloco.v"}', 0)
              `,
            ),
          ),
        ),
      );
      const script: Script = {
        behaviour: yield* Ref.make<Behaviour>("succeed"),
        submitted: yield* Ref.make(0),
        settles: yield* Ref.make(0),
        checks: yield* Ref.make(0),
      };
      const held = yield* Ref.make(false);
      const starting = yield* Ref.make(false);
      // Each call is a node starting afresh: nothing seen yet, only timestamps to go by.
      const scheduler = () =>
        Effect.provide(
          Effect.service(BackupScheduler.BackupScheduler),
          BackupScheduler.layer({ held: Ref.get(held), starting: Ref.get(starting) }).pipe(
            Layer.provide(fakeBackups(script)),
          ),
        );
      return yield* test({ volume, script, held, starting, scheduler });
    }),
  );

const finding = Effect.flatMap(
  TestAccess.select`SELECT check_json FROM health_finding WHERE id = ${BackupScheduler.HEALTH_FINDING}`,
  (rows) => Effect.orDie(decodeCheck(String(rows[0]?.[0]))),
);

const reports = (status: Catalog.HealthStatus) =>
  Effect.map(finding, (found) => assert.strictEqual(found.status, status));

layer(TestStore.platform, { buildPerTest: true })("BackupScheduler", (it) => {
  it.effect("paces backups by the time the node saw pass, whatever the wall clock did", () =>
    onNode(({ volume, scheduler }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(100 * HOUR);
        const running = yield* scheduler();
        yield* ticks(running, [volume]);
        yield* TestClock.adjust("30 minutes");
        yield* ticks(running, []);
        // The wall clock steps back two hours: the last backup now looks to be from the future.
        yield* TestClock.setTime(98 * HOUR + 30 * 60 * 1000);
        yield* ticks(running, []);
        yield* TestClock.adjust("30 minutes");
        yield* ticks(running, [volume], "no gap after a step back");

        // A node starting with its last backup dated 65 minutes ahead: taken now, not later.
        const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        yield* backedUp(volume, now + 65 * 60 * 1000);
        const restarted = yield* scheduler();
        yield* ticks(restarted, []);
        yield* TestClock.adjust("59 minutes");
        yield* ticks(restarted, []);
        yield* TestClock.adjust("1 minute");
        yield* ticks(restarted, [volume], "one interval, not 65 more");
      }),
    ),
  );

  it.effect("takes a backup due before a suspend on the first tick after waking", () =>
    onNode(({ volume, script, scheduler }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(100 * HOUR);
        const running = yield* scheduler();
        yield* ticks(running, [volume]);
        yield* TestClock.adjust("50 minutes");
        yield* ticks(running, []);
        // The VM sleeps three days: the wall clock moves on, the monotonic one stands still.
        yield* TestClock.adjust("3 days");
        const asleep = yield* suspendedFor(3 * 24 * HOUR);
        yield* ticks(running, [volume], "a backup overdue for days").pipe(
          Effect.provideService(Clock.Clock, asleep),
        );
        yield* Ref.set(script.behaviour, "fail");
        yield* TestClock.adjust("2 days");
        const longer = yield* suspendedFor(5 * 24 * HOUR);
        yield* ticks(running, [volume]).pipe(Effect.provideService(Clock.Clock, longer));
        // A failure's retry delay is wall-clock time too.
        yield* TestClock.adjust("1 day");
        const longest = yield* suspendedFor(6 * 24 * HOUR);
        yield* ticks(running, [volume], "retried after waking").pipe(
          Effect.provideService(Clock.Clock, longest),
        );
      }),
    ),
  );

  it.effect("retries a failed scheduled backup after its full delay, never every pass", () =>
    onNode(({ volume, script, scheduler }) =>
      Effect.gen(function* () {
        yield* Ref.set(script.behaviour, "fail");
        const running = yield* scheduler();
        yield* ticks(running, [volume]);
        for (const minutes of [1, 1, 5, 7]) {
          yield* TestClock.adjust(`${minutes} minutes`);
          yield* ticks(running, [], `${minutes} minutes on`);
        }
        yield* TestClock.adjust("1 minute");
        yield* ticks(running, [volume]);
        yield* counted(script.submitted, 2);
      }),
    ),
  );

  it.effect("says on Node Health which volume went intervals without a successful backup", () =>
    onNode(({ volume, script, scheduler }) =>
      Effect.gen(function* () {
        yield* Ref.set(script.behaviour, "fail");
        const running = yield* scheduler();
        yield* running.tickOnce;
        yield* reports("pass");
        yield* TestClock.adjust("119 minutes");
        yield* running.tickOnce;
        yield* reports("pass");
        yield* TestClock.adjust("1 minute");
        yield* running.tickOnce;
        const overdue = yield* finding;
        assert.strictEqual(overdue.status, "degraded");
        assert.include(overdue.found, "world (2 intervals)");
        yield* Ref.set(script.behaviour, "succeed");
        yield* TestClock.adjust("15 minutes");
        yield* ticks(running, [volume]);
        yield* running.tickOnce;
        yield* reports("pass");

        // Saying the same for an hour, it still writes often enough never to read as stale.
        for (let step = 0; step < 3; step++) {
          yield* TestClock.adjust("20 minutes");
          yield* running.tickOnce;
          const now = yield* Clock.currentTimeMillis;
          const current = yield* finding;
          const stale = NodeHealth.asOf([current], now)[0]?.status === "unknown";
          assert.isFalse(stale, `stale after ${(step + 1) * 20} minutes`);
        }
      }),
    ),
  );

  it.effect(
    "takes no overdue backup while the servers a boot starts are still starting, then takes it",
    () =>
      onNode(({ volume, script, starting, scheduler }) =>
        Effect.gen(function* () {
          yield* Ref.set(starting, true);
          const running = yield* scheduler();
          yield* ticks(running, [], "a backup would pause a volume a server is about to mount");
          yield* TestClock.adjust("10 minutes");
          yield* ticks(running, [], "still starting");
          yield* counted(script.submitted, 0);
          yield* Ref.set(starting, false);
          yield* ticks(running, [volume], "the boot's starts are through");
          yield* counted(script.submitted, 1);
        }),
      ),
  );

  it.effect("waits for a boot's starts half an hour at most, however long they take", () =>
    onNode(({ volume, script, starting, scheduler }) =>
      Effect.gen(function* () {
        yield* Ref.set(starting, true);
        const running = yield* scheduler();
        yield* ticks(running, []);
        yield* TestClock.adjust("29 minutes");
        yield* ticks(running, [], "within the wait");
        yield* counted(script.submitted, 0);
        yield* TestClock.adjust("1 minute");
        yield* ticks(running, [volume], "a start that never ends holds no backup for good");
        yield* TestClock.adjust("1 hour");
        yield* ticks(running, [volume], "nor the one after");
        yield* counted(script.submitted, 2);
      }),
    ),
  );

  it.effect(
    "keeps running past a pass that fails or hangs, and holds deletions during an update",
    () =>
      onNode(({ volume, script, held, scheduler }) =>
        Effect.gen(function* () {
          yield* Ref.set(script.behaviour, "hang");
          const running = yield* scheduler();
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* running.start;
              yield* TestClock.adjust("1 second");
              yield* counted(script.submitted, 1);
              // Cut off after five minutes; the next pass a minute later tries again.
              yield* Ref.set(script.behaviour, "die");
              yield* TestClock.adjust("6 minutes");
              yield* counted(script.submitted, 2);
              // Both passes went on to their deletion sweep, the hung one once it was cut off.
              yield* counted(script.settles, 2);
              yield* Ref.set(script.behaviour, "succeed");
              yield* TestClock.adjust("1 minute");
              yield* counted(script.submitted, 3);
              const records = yield* TestAccess.select`SELECT count(*) FROM backup`;
              assert.deepStrictEqual(records, [[1]]);
              yield* counted(script.checks, 1, "archives are listed hourly");

              const settles = yield* Ref.get(script.settles);
              yield* Ref.set(held, true);
              yield* TestClock.adjust("2 hours");
              yield* counted(script.settles, settles, "no deletion while held");
              yield* counted(script.submitted, 3, "no backup while held");
              yield* Effect.map(Ref.get(script.checks), (checks) => assert.isAbove(checks, 1));
              yield* Ref.set(held, false);
              yield* TestClock.adjust("1 minute");
              yield* Effect.map(Ref.get(script.settles), (count) => assert.isAbove(count, settles));
              yield* counted(script.submitted, 4);
              yield* ticks(running, [], `${volume} was just backed up`);
            }),
          );
        }),
      ),
  );
});
