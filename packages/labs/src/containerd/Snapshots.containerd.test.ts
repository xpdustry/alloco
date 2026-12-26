/**
 * How long a backup pauses an app, against the live engine on the filesystems a node runs on. On
 * XFS, whose files clone, the server pauses only while its volume is snapshotted and runs again
 * while the archive is written; on ext4 it stays paused while the archive is written, which only a
 * small volume may ask of it. Either way, a restore gives back every byte the volume held when the
 * server paused.
 *
 * `ALLOCO_LAB_SNAPSHOT_MIB` sizes the XFS volume (256 MiB by default); set, it also has the lab write
 * what it measured to `snapshot-<filesystem>.json` in `ALLOCO_LAB_DIR`.
 */
import type { Ids } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { ContainerId, EngineEvent } from "@alloco/runtime/engine/EngineTypes.ts";
import { Backups } from "@alloco/server/backups/BackupService.ts";
import { STEPS as BACKUP_STEPS } from "@alloco/server/backups/BackupStepStates.ts";
import * as Journal from "@alloco/server/ops/Journal.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import * as VolumeRows from "@alloco/server/storage/VolumeRows.ts";
import { ReadDb } from "@alloco/server/store/ReadDb.ts";
import * as TestStore from "@alloco/server/store/TestStore.ts";
import { UnitReconciler } from "@alloco/server/units/UnitReconciler.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Stream from "effect/Stream";
import type { TestContext } from "vitest";

import { created, signedIn, volumeIn } from "#TestNode.ts";

import * as Lab from "./Lab.ts";
import { parse, shellIn, SNAPSHOT_LISTING } from "./VolumeTrees.ts";
import { ext4, xfsWithProjectQuotas } from "./Xfs.ts";

const MiB = 1024 * 1024;
const SIZE_MIB = Config.Int("ALLOCO_LAB_SNAPSHOT_MIB").pipe(Config.option);

/** A database's volume: one large tablespace, a few tables, many small files. */
const databaseOf = (mib: number) =>
  [
    "cd /v",
    "mkdir -p db/schema live",
    `dd if=/dev/urandom of=db/ibdata1 bs=1M count=${Math.floor(mib * 0.6)} 2>/dev/null`,
    "for table in 1 2 3 4 5 6 7 8; do",
    `  dd if=/dev/urandom of=db/table$table.ibd bs=1M count=${Math.floor(mib * 0.05)} 2>/dev/null`,
    "done",
    "for row in $(seq 1 1000); do printf 'row %s\\n' $row > db/schema/$row.frm; done",
  ].join("\n");

/** The server writes into `live/` all the time, as a database's log would; a reader never finds it half written. */
const WRITER =
  "cd /data/live; i=0; while :; do i=$((i+1)); echo $i > next; mv next counter; sleep 0.01; done";

/**
 * What `run` made, with each `pause` of `container` while it ran: how long until the `unpause` after
 * it, and when that was.
 */
const pausesDuring = Effect.fn("pausesDuring")(function* <A, E, R>(
  container: string,
  run: Effect.Effect<A, E, R>,
) {
  const engine = yield* Engine;
  const events = yield* engine.events({ type: ["container"], event: ["pause", "unpause"] });
  const seen: Array<EngineEvent> = [];
  yield* events.pipe(
    Stream.filter((event) => event.id === container),
    Stream.runForEach((event) => Effect.sync(() => seen.push(event))),
    Effect.forkScoped({ startImmediately: true }),
  );
  const made = yield* run;
  yield* Lab.eventually(
    Effect.suspend(() => Effect.fromOption(Arr.last(seen))).pipe(
      Effect.filterOrFail(({ action }) => action === "unpause"),
    ),
  );
  const pauses: Array<{ readonly ms: number; readonly endedAt: number }> = [];
  let pausedAt: bigint | undefined;
  for (const { action, timeNano } of seen) {
    if (action === "pause") pausedAt = timeNano;
    else if (action === "unpause" && pausedAt !== undefined) {
      pauses.push({
        ms: Number((timeNano - pausedAt) / 1_000_000n),
        endedAt: Number(timeNano / 1_000_000n),
      });
      pausedAt = undefined;
    }
  }
  return { made, pauses };
}, Effect.scoped);

/** Whether the backup's `copy` left a snapshot, as its checkpoint says, and when `store` began to archive it. */
const archived = Effect.fn("archived")(function* (operation: Ids.OperationId) {
  const readDb = yield* ReadDb;
  const found = yield* readDb.read(Journal.readOperation(operation));
  const steps = Option.match(found, { onNone: () => [], onSome: (record) => record.steps });
  const snapshot = Arr.some(steps, (step) => {
    const state: unknown = step.checkpoint.state;
    return (
      Predicate.hasProperty(state, "source") &&
      Predicate.hasProperty(state.source, "snapshot") &&
      state.source.snapshot !== undefined
    );
  });
  const store = Arr.findFirst(steps, (step) => step.tag === BACKUP_STEPS.store);
  return { snapshot, archivingAt: Option.getOrNull(store)?.startedAt ?? 0 };
});

/** Grows the volume past what a running server is paused for: refused unpaused, copied once it stops. */
const refusedOnceLarge = Effect.fn("refusedOnceLarge")(function* (
  signed: Effect.Success<ReturnType<typeof signedIn>>,
  volume: Ids.VolumeId,
  unit: Ids.UnitId,
  server: ContainerId,
  as: ReturnType<typeof shellIn>,
) {
  const backups = yield* Backups;
  const operationRunner = yield* OperationRunner;
  const engine = yield* Engine;
  const reconciler = yield* UnitReconciler;
  const backup = Effect.flatMap(backups.backup(signed.admin, volume), ({ operationId }) =>
    operationRunner.awaitOperation(operationId),
  );
  yield* as("1000:1000", "dd if=/dev/urandom of=/v/large bs=1M count=200 2>/dev/null");
  const events = yield* engine.events({ type: ["container"], event: ["pause"] });
  const pauses: Array<EngineEvent> = [];
  yield* events.pipe(
    Stream.filter((event) => event.id === server),
    Stream.runForEach((event) => Effect.sync(() => pauses.push(event))),
    Effect.forkScoped({ startImmediately: true }),
  );
  const refused = yield* backup;
  assert.strictEqual(refused.state, "failed");
  assert.include(refused.error ?? "", "cannot make instant snapshots");
  assert.lengthOf(pauses, 0);
  yield* reconciler.stop(signed.admin, unit);
  const copied = yield* backup;
  assert.strictEqual(copied.state, "done", copied.error ?? "");
  yield* as("1000:1000", "rm /v/large");
}, Effect.scoped);

const paused = Effect.fn("paused")(function* (ctx: TestContext, filesystem: "xfs" | "ext4") {
  const given = yield* SIZE_MIB;
  const mib = filesystem === "ext4" ? 128 : Option.getOrElse(given, () => 256);
  const size = `${mib * 5 + 2048}M`;
  const root = yield* filesystem === "xfs" ? xfsWithProjectQuotas(ctx, size) : ext4(ctx, size);
  const store = yield* TestStore.dataDir;
  yield* Lab.live(
    () =>
      Effect.gen(function* () {
        const worker = yield* Lab.workerImage;
        const signed = yield* signedIn("snapshots");
        const volume = yield* volumeIn(signed, signed.project.id, "db", worker, {
          capBytes: Math.ceil(mib * 1.25) * MiB + 256 * MiB,
        });
        const readDb = yield* ReadDb;
        const record = yield* readDb.read(VolumeRows.fetchVolume(volume.id));
        const as = shellIn(record.allocation?.directory ?? "");
        yield* as("1000:1000", databaseOf(mib));
        const image = yield* Lab.alpineRuntime;
        const unit = yield* created(signed, {
          name: "db",
          kind: "app",
          process: {
            image,
            user: { uid: 1000, gid: 1000 },
            cmd: ["sh", "-c", WRITER],
          },
          mounts: [{ volumeId: volume.id, target: "/data" }],
          start: true,
        });
        const server = yield* Lab.serverOf(unit.id);

        // On disk, as a database's files long since written are: XFS writes a file's dirty pages
        // before it clones it.
        yield* Lab.host("sync", ["-f", root]);
        const backups = yield* Backups;
        const operationRunner = yield* OperationRunner;
        const { made: taken, pauses } = yield* pausesDuring(
          server,
          Effect.flatMap(backups.backup(signed.admin, volume.id), ({ operationId }) =>
            operationRunner.awaitOperation(operationId),
          ),
        );
        assert.strictEqual(taken.state, "done", taken.error ?? "");
        const { snapshot, archivingAt } = yield* archived(taken.id);
        const [pause = { ms: 0, endedAt: Infinity }] = pauses;
        assert.lengthOf(pauses, 1);
        // The writer ran on while the archive was written.
        const counted = yield* as("1000:1000", "cat /v/live/counter");
        assert.isAbove(Number(counted), 0);
        assert.strictEqual(snapshot, filesystem === "xfs");
        // How long a pause lasts is up to the disk; that it ends before the archive starts is not.
        if (filesystem === "xfs") assert.isAtMost(pause.endedAt, archivingAt);

        const listedBefore = yield* as("0:0", SNAPSHOT_LISTING);
        const before = parse(listedBefore);
        const listed = yield* backups.list(signed.admin, signed.project.id);
        const backup = yield* Effect.fromOption(
          Arr.findFirst(listed.value, (found) => found.kind === "manual"),
        );
        if (filesystem === "ext4") yield* refusedOnceLarge(signed, volume.id, unit.id, server, as);

        yield* as("1000:1000", "cd /v && rm -rf db && printf junk > stray.txt");
        const restoring = yield* backups.restore(signed.admin, backup.id, { keepStopped: true });
        const restored = yield* operationRunner.awaitOperation(restoring);
        assert.strictEqual(restored.state, "done", restored.error ?? "");
        const listedAfter = yield* as("0:0", SNAPSHOT_LISTING);
        const after = parse(listedAfter);
        assert.deepStrictEqual(after, before);
        assert.isAbove(Object.keys(before).length, 1000);

        if (Option.isSome(given)) {
          const fs = yield* FileSystem.FileSystem;
          const { dir } = yield* Lab.settings;
          const measured = yield* Lab.encodeJson({ filesystem, mib, pauseMs: pause.ms, snapshot });
          yield* fs.writeFileString(`${dir}/snapshot-${filesystem}.json`, `${measured}\n`);
        }
        yield* Lab.noLockOrderViolations;
      }),
    { root, store },
  );
});

layer(Lab.platform, { excludeTestServices: true })("Lab: backup snapshots", (it) => {
  it.effect("pauses an app on XFS only while its volume is snapshotted", (ctx) =>
    paused(ctx, "xfs"),
  );

  it.effect("pauses an app on ext4 while its archive is written, and restores it whole", (ctx) =>
    paused(ctx, "ext4"),
  );
});
