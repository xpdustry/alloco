import { Catalog, Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as EffectLogger from "effect/Logger";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import { OperationBusy } from "#ops/OperationErrors.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";
import * as NodeHealth from "#system/NodeHealth.ts";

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
  readonly sweeps: Ref.Ref<number>;
  /** Volumes another operation has locked. */
  readonly busy: Ref.Ref<ReadonlyArray<Ids.VolumeId>>;
}

const write = (strings: TemplateStringsArray, ...args: ReadonlyArray<unknown>) =>
  TestStore.write(Effect.orDie(WriteSql.use((sql) => sql(strings, ...args))));

const unused = () => Effect.die("not used by the scheduler");

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeCheck = Schema.decodeEffect(Schema.fromJsonString(Catalog.NodeHealthCheck));

type Scheduler = BackupScheduler.BackupScheduler["Service"];

/** One pass submits backups for exactly `expected`. */
const ticks = (running: Scheduler, expected: ReadonlyArray<Ids.VolumeId>, message?: string) =>
  Effect.map(running.tickOnce, (submitted) => assert.deepStrictEqual(submitted, expected, message));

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
        upload: unused,
        backup: unused,
        restore: unused,
        backupChecks: unused,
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
        sweepUploads: Ref.update(script.sweeps, (n) => n + 1),
        scheduled: Effect.fn("fakeBackups.scheduled")(function* (volume) {
          const busy = yield* Ref.get(script.busy);
          if (busy.includes(volume)) {
            return yield* OperationBusy.make({ locks: [`vol:${volume}`] });
          }
          return yield* Effect.orDie(submit(script, volume));
        }, Effect.provideContext(context)),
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
  yield* write`
        INSERT INTO backup (id, project_id, volume_id, volume_name, destination_json, kind,
          format, object_key, state, size_bytes, sha256, created_at, finished_at)
        VALUES (${id}, ${String(project[0]?.[0])}, ${volume}, 'world',
          '{"kind":"local"}', 'scheduled', 'tar.zst', ${`${volume}/${id}.tar.zst`}, 'done', 1, 'aa', ${now}, ${now})
      `;
  return id;
});

const failed = Effect.fn("failed")(function* (volume: Ids.VolumeId, operation: Ids.OperationId) {
  const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
  const input = yield* Effect.orDie(encodeJson({ input: { volumeId: volume, kind: "scheduled" } }));
  yield* write`
        INSERT INTO operation
          (id, kind, actor, state, scope, volume_id, input_json, error, created_at, finished_at)
        VALUES (${operation}, 'volume.backup', 'system', 'failed', 'node', ${volume}, ${input},
          'The bucket refused it.', ${now}, ${now})
      `;
});

/** Gives `volume` the directory and engine volume its first server start would. */
const prepared = Effect.fn("prepared")(function* (volume: Ids.VolumeId) {
  const allocation = yield* Ids.make("val");
  yield* write`
        INSERT INTO volume_allocation (id, volume_id, directory, preparation_json, created_at)
        VALUES (${allocation}, ${volume}, ${`/srv/${volume}`}, '{"engineVolume":"alloco.v","handOver":true,"permissions":"skipped"}', 0)
      `;
});

/** A prepared volume following a policy, hourly by default, and a scheduler over the fake backups. */
const onNode = <A, E>(
  test: (scene: {
    readonly project: Ids.ProjectId;
    readonly volume: Ids.VolumeId;
    readonly script: Script;
    readonly held: Ref.Ref<boolean>;
    readonly starting: Ref.Ref<boolean>;
    readonly engineReady: Ref.Ref<boolean>;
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
      yield* write`
        INSERT INTO backup_policy (id, organisation_id, name, tiers_json, destination_json,
          created_at, updated_at)
        VALUES (${policy}, ${org}, 'hourly', '{"hourly":3}', '{"kind":"local"}', 0, 0)
      `;
      yield* write`UPDATE volume SET backup_policy_id = ${policy} WHERE id = ${volume}`;
      yield* prepared(volume);
      const script: Script = {
        behaviour: yield* Ref.make<Behaviour>("succeed"),
        submitted: yield* Ref.make(0),
        settles: yield* Ref.make(0),
        checks: yield* Ref.make(0),
        sweeps: yield* Ref.make(0),
        busy: yield* Ref.make<ReadonlyArray<Ids.VolumeId>>([]),
      };
      const held = yield* Ref.make(false);
      const starting = yield* Ref.make(false);
      const engineReady = yield* Ref.make(true);
      // Each call is a node starting afresh: nothing seen yet, only timestamps to go by.
      const scheduler = () =>
        Effect.provide(
          Effect.service(BackupScheduler.BackupScheduler),
          BackupScheduler.layer({
            held: Ref.get(held),
            starting: Ref.get(starting),
            engineReady: Ref.get(engineReady),
          }).pipe(Layer.provide(fakeBackups(script))),
        );
      return yield* test({ project, volume, script, held, starting, engineReady, scheduler });
    }),
  );

const findingAt = (id: string) =>
  Effect.flatMap(
    TestAccess.select`SELECT check_json FROM health_finding WHERE id = ${id}`,
    (rows) => Effect.orDie(decodeCheck(String(rows[0]?.[0]))),
  );

const finding = findingAt("scheduled-backups");

layer(TestStore.platform, { buildPerTest: true })("BackupScheduler", (it) => {
  it.effect("skips a volume abandoned during seed, hand-over or restore", () =>
    onNode(({ volume, scheduler }) =>
      Effect.gen(function* () {
        const running = yield* scheduler();
        const prepare = (json: string) =>
          write`UPDATE volume_allocation SET preparation_json = ${json}`;
        const marker = (value: string | null) =>
          write`UPDATE volume SET interrupted_write = ${value} WHERE id = ${volume}`;
        yield* prepare('{"engineVolume":"v","seed":"started"}');
        yield* ticks(running, []);
        yield* prepare('{"engineVolume":"v","seed":"done"}');
        yield* ticks(running, []);
        yield* prepare('{"engineVolume":"v","handOver":true,"permissions":"done"}');
        yield* marker('{"operation":null}');
        yield* ticks(running, []);
        yield* marker(null);
        yield* ticks(running, [volume]);
      }),
    ),
  );

  it.effect(
    "backs up once per interval, retries a failure after 15 minutes, distrusts the future",
    () =>
      onNode(({ volume, script, scheduler }) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(100 * HOUR);
          const running = yield* scheduler();
          yield* ticks(running, [volume]);
          yield* TestClock.adjust("59 minutes");
          yield* ticks(running, []);
          yield* Ref.set(script.behaviour, "fail");
          yield* TestClock.adjust("1 minute");
          yield* ticks(running, [volume]);
          yield* TestClock.adjust("14 minutes");
          yield* ticks(running, []);
          yield* Ref.set(script.behaviour, "succeed");
          yield* TestClock.adjust("1 minute");
          yield* ticks(running, [volume]);

          const restarted = yield* scheduler();
          yield* ticks(restarted, []);
          yield* TestClock.setTime(50 * HOUR);
          yield* ticks(restarted, [volume], "the last backup is dated days ahead");
        }),
      ),
  );

  it.effect("submits two backups a pass, the oldest due first, past volumes that are busy", () =>
    onNode(({ project, volume, script, scheduler }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(100 * HOUR);
        const others = yield* Effect.forEach(
          [3, 4, 5, 6],
          Effect.fnUntraced(function* (hours) {
            const other = yield* TestAccess.volume(project, `${hours} hours`, []);
            yield* prepared(other);
            yield* write`
                  UPDATE volume SET backup_policy_id =
                    (SELECT backup_policy_id FROM volume WHERE id = ${volume})
                  WHERE id = ${other}
                `;
            yield* backedUp(other, (100 - hours) * HOUR);
            return other;
          }),
          { concurrency: 1 },
        );
        const [three, four, five, six] = others;
        yield* Ref.set(script.busy, Arr.filter([six], Predicate.isNotUndefined));
        const running = yield* scheduler();
        yield* ticks(running, Arr.filter([volume, five], Predicate.isNotUndefined));
        yield* Ref.set(script.busy, []);
        yield* TestClock.adjust("1 hour");
        yield* ticks(running, Arr.filter([six, four], Predicate.isNotUndefined));
        yield* TestClock.adjust("1 minute");
        const [first] = yield* running.tickOnce;
        assert.strictEqual(first, three, "one that waited goes before those backed up since");
      }),
    ),
  );

  it.effect("submits no second backup between a copy's end and its backup's record", () =>
    onNode(({ volume, script, scheduler }) =>
      Effect.gen(function* () {
        const operation = yield* Ids.make("op");
        yield* write`
              INSERT INTO operation (id, kind, actor, state, scope, volume_id, input_json, created_at)
              VALUES (${operation}, 'volume.backup', 'system', 'running', 'node', ${volume}, '{}', 0)
            `;
        const running = yield* scheduler();
        yield* ticks(running, [], "its operation still runs, as after a restart");
        yield* write`UPDATE operation SET state = 'done', finished_at = 1 WHERE id = ${operation}`;
        yield* ticks(running, [volume]);
        yield* counted(script.submitted, 1);
      }),
    ),
  );

  it.effect("says on Node Health which volumes are late, since when and why", () =>
    onNode(({ volume, script, scheduler }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(100 * HOUR);
        yield* Ref.set(script.behaviour, "fail");
        const running = yield* scheduler();
        yield* running.tickOnce;
        yield* TestClock.adjust("119 minutes");
        yield* running.tickOnce;
        const first = yield* finding;
        assert.strictEqual(first.status, "pass");
        assert.include(first.found, "Still waiting for a first backup: world.");
        assert.notInclude(first.effect, "can be restored");
        yield* TestClock.adjust("1 minute");
        yield* running.tickOnce;
        const failing = yield* finding;
        assert.strictEqual(failing.status, "degraded");
        assert.strictEqual(failing.found, "No recent scheduled backup of world.");
        assert.deepInclude(failing.volumes?.[0], {
          id: volume,
          action: "check_backups",
          note: "No scheduled backup has succeeded yet. The latest one failed: The bucket refused it.",
        });

        yield* Ref.set(script.behaviour, "succeed");
        yield* TestClock.adjust("15 minutes");
        yield* ticks(running, [volume]);
        yield* running.tickOnce;
        const backed = yield* finding;
        assert.strictEqual(backed.status, "pass");
        assert.include(backed.effect, "can be restored to their latest backup");
        yield* Ref.set(script.busy, [volume]);
        yield* TestClock.adjust("2 hours");
        yield* ticks(running, []);
        const waiting = yield* finding;
        assert.strictEqual(waiting.volumes?.[0]?.note, "Last scheduled backup 2 hours ago");

        // Saying the same for an hour, it still writes often enough never to read as stale.
        for (const minutes of [20, 40, 60]) {
          yield* TestClock.adjust("20 minutes");
          yield* running.tickOnce;
          const now = yield* Clock.currentTimeMillis;
          const current = yield* finding;
          const status = NodeHealth.asOf([current], now)[0]?.status;
          assert.strictEqual(status, "degraded", `after ${minutes} minutes`);
        }

        yield* write`UPDATE volume SET backup_policy_id = NULL`;
        yield* running.tickOnce;
        const without = yield* finding;
        assert.deepInclude(without, {
          status: "pass",
          found: "No volume follows a backup policy.",
          effect: "No volume is backed up on a schedule.",
        });
      }),
    ),
  );

  it.effect("lists mounted volumes nobody chose a backup policy for, until someone does", () =>
    onNode(({ project, scheduler }) =>
      Effect.gen(function* () {
        const terraria = yield* TestAccess.unit(project, "terraria");
        const data = yield* TestAccess.volume(project, "terraria-data", [terraria]);
        yield* prepared(data);
        const unmounted = yield* TestAccess.volume(project, "unmounted", []);
        yield* prepared(unmounted);
        const idle = yield* TestAccess.unit(project, "idle");
        yield* TestAccess.volume(project, "never-started", [idle]);
        const running = yield* scheduler();
        yield* running.tickOnce;
        const unprotected = findingAt("unprotected-volumes");
        const found = yield* unprotected;
        assert.strictEqual(found.status, "report");
        assert.strictEqual(found.title, "1 volume has no automatic backups");
        assert.deepStrictEqual(found.volumes, [
          {
            id: data,
            name: "terraria-data",
            projectId: project,
            projectName: found.volumes?.[0]?.projectName ?? "missing",
            organisationId: found.volumes?.[0]?.organisationId ?? Ids.OrgId.make("org_missing"),
            servers: [{ id: terraria, name: "terraria" }],
            action: "choose_backup_policy",
          },
        ]);
        yield* write`UPDATE volume SET backups_not_needed = 1 WHERE id = ${data}`;
        yield* running.tickOnce;
        const settled = yield* unprotected;
        assert.strictEqual(settled.status, "pass");
        assert.isUndefined(settled.volumes);
      }),
    ),
  );

  it.effect("waits half an hour at most for the servers a boot starts", () =>
    onNode(({ volume, starting, scheduler }) =>
      Effect.gen(function* () {
        yield* Ref.set(starting, true);
        const running = yield* scheduler();
        yield* TestClock.adjust("29 minutes");
        yield* ticks(running, [], "a backup would pause a volume a server is about to mount");
        const other = yield* scheduler();
        yield* Ref.set(starting, false);
        yield* ticks(other, [volume], "the boot's starts are through");
        yield* Ref.set(starting, true);
        yield* TestClock.adjust("1 hour");
        yield* ticks(running, [volume], "a start that never ends holds no backup for good");
      }),
    ),
  );

  it.effect("logs what holds scheduled backups once, and again when that changes", () =>
    onNode(({ volume, held, starting, engineReady, scheduler }) =>
      Effect.gen(function* () {
        const lines: Array<unknown> = [];
        const capture = EffectLogger.make(({ message }) => lines.push(message));
        const running = yield* scheduler();
        const waits = ticks(running, []).pipe(
          Effect.provideService(EffectLogger.CurrentLoggers, new Set([capture])),
        );
        yield* Ref.set(starting, true);
        yield* waits;
        yield* waits;
        yield* Ref.set(engineReady, false);
        yield* waits;
        yield* waits;
        yield* Ref.set(held, true);
        yield* waits;
        yield* waits;
        assert.lengthOf(lines, 3);
        for (const ref of [held, starting]) yield* Ref.set(ref, false);
        yield* Ref.set(engineReady, true);
        yield* ticks(running, [volume]);
        yield* Ref.set(held, true);
        yield* waits;
        assert.lengthOf(lines, 4, "a later update is a new wait");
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
              yield* counted(script.settles, 2);
              yield* Ref.set(script.behaviour, "succeed");
              yield* TestClock.adjust("1 minute");
              yield* counted(script.submitted, 3);
              const records = yield* TestAccess.select`SELECT count(*) FROM backup`;
              assert.deepStrictEqual(records, [[1]]);
              yield* counted(script.checks, 1, "archives are listed hourly");
              yield* counted(script.sweeps, 1, "and unfinished uploads cleared");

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
