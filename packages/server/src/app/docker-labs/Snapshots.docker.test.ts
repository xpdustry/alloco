/**
 * How long a backup pauses an app, against the live engine on the filesystems a node runs on. On
 * XFS, whose files clone, the server pauses only while its volume is snapshotted and runs again
 * while the archive is written; on ext4 it stays paused while the archive is written. Either way,
 * a restore gives back every byte the volume held when the server paused.
 *
 * `ALLOCO_LAB_SNAPSHOT_MIB` sizes the volume (256 MiB by default); set, it also has the lab write
 * what it measured to `snapshot-<filesystem>.json` in `ALLOCO_LAB_DIR`.
 */
import type { Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Str from "effect/String";
import type { TestContext } from "vitest";

import { Backups } from "#lifecycle/Backups.ts";
import * as Journal from "#ops/Journal.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as VolumeRows from "#storage/VolumeRows.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";

import { created, signedIn, volumeIn } from "../TestNode.ts";
import * as Lab from "./Lab.ts";
import { LISTING, parse } from "./VolumeTrees.ts";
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

/** The server writes into `live/` all the time, as a database's log would. */
const WRITER = "i=0; while :; do i=$((i+1)); echo $i > /data/live/counter; sleep 0.01; done";

const asUser = (engineVolume: string, tools: string) => (user: string, script: string) =>
  Lab.docker([
    "run",
    "--rm",
    "--network",
    "none",
    "--user",
    user,
    "-v",
    `${engineVolume}:/v`,
    tools,
    "sh",
    "-euc",
    script,
  ]);

/** Now, by the engine's clock, which stamps its events. */
const engineNow = Lab.docker(["info", "--format", "{{.SystemTime}}"]);

/** Milliseconds between each `pause` of `container` since `since` and the `unpause` after it. */
const pausesOf = Effect.fn("pausesOf")(function* (container: string, since: string) {
  const until = yield* engineNow;
  const events = yield* Lab.docker([
    "events",
    "--since",
    since,
    "--until",
    until,
    "--filter",
    `container=${container}`,
    "--filter",
    "event=pause",
    "--filter",
    "event=unpause",
    "--format",
    "{{.Action}} {{.TimeNano}}",
  ]);
  const pauses: Array<number> = [];
  let pausedAt: bigint | undefined;
  for (const line of Arr.filter(Str.split(events, "\n"), Str.isNonEmpty)) {
    const [action, at = "0"] = Str.split(Str.trim(line), " ");
    if (action === "pause") pausedAt = BigInt(at);
    else if (action === "unpause" && pausedAt !== undefined) {
      pauses.push(Number((BigInt(at) - pausedAt) / 1_000_000n));
      pausedAt = undefined;
    }
  }
  return pauses;
});

/** Whether the backup's `copy` left a snapshot for `store` to archive, as its checkpoint says. */
const snapshotted = Effect.fn("snapshotted")(function* (operation: Ids.OperationId) {
  const readDb = yield* ReadDb;
  const found = yield* readDb.read(Journal.readOperation(operation));
  const steps = Option.match(found, { onNone: () => [], onSome: (record) => record.steps });
  return Arr.some(steps, (step) => {
    const state: unknown = step.checkpoint.state;
    return (
      Predicate.hasProperty(state, "source") &&
      Predicate.hasProperty(state.source, "snapshot") &&
      state.source.snapshot !== undefined
    );
  });
});

const paused = Effect.fn("paused")(function* (ctx: TestContext, filesystem: "xfs" | "ext4") {
  const given = yield* SIZE_MIB;
  const mib = Option.getOrElse(given, () => 256);
  const size = `${mib * 5 + 2048}M`;
  const root = yield* filesystem === "xfs" ? xfsWithProjectQuotas(ctx, size) : ext4(ctx, size);
  const store = yield* TestStore.dataDir;
  yield* Lab.live(
    () =>
      Effect.gen(function* () {
        const tools = yield* Lab.toolsImage;
        const worker = yield* Lab.workerImage;
        const signed = yield* signedIn("snapshots");
        const volume = yield* volumeIn(signed, signed.project.id, "db", worker, {
          capBytes: Math.ceil(mib * 1.25) * MiB + 128 * MiB,
        });
        const readDb = yield* ReadDb;
        const record = yield* readDb.read(VolumeRows.fetchVolume(volume.id));
        const as = asUser(record.allocation?.preparation.engineVolume ?? "", tools);
        yield* as("1000:1000", databaseOf(mib));
        const unit = yield* created(signed, {
          name: "db",
          kind: "app",
          process: {
            image: "alpine:3.21",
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
        const since = yield* engineNow;
        const backingUp = yield* backups.backup(signed.admin, volume.id);
        const taken = yield* operationRunner.awaitOperation(backingUp.operationId);
        assert.strictEqual(taken.state, "done", taken.error ?? "");
        const pauses = yield* pausesOf(server, since);
        const snapshot = yield* snapshotted(backingUp.operationId);
        assert.lengthOf(pauses, 1, `pauses: ${pauses.join(", ")}`);
        const [pauseMs = 0] = pauses;
        // The writer ran on while the archive was written.
        const counted = yield* as("1000:1000", "cat /v/live/counter");
        assert.isAbove(Number(counted), 0);
        assert.strictEqual(snapshot, filesystem === "xfs");
        if (filesystem === "xfs") assert.isBelow(pauseMs, 1000, `paused ${pauseMs} ms`);

        const listedBefore = yield* as("0:0", LISTING);
        const before = parse(listedBefore);
        const listed = yield* backups.list(signed.admin, signed.project.id);
        const backup = yield* Effect.fromOption(
          Arr.findFirst(listed.value, (found) => found.kind === "manual"),
        );
        yield* as("1000:1000", "cd /v && rm -rf db && printf junk > stray.txt");
        const restoring = yield* backups.restore(signed.admin, backup.id, { keepStopped: true });
        const restored = yield* operationRunner.awaitOperation(restoring);
        assert.strictEqual(restored.state, "done", restored.error ?? "");
        const listedAfter = yield* as("0:0", LISTING);
        const after = parse(listedAfter);
        const kept = (entries: typeof before) =>
          Object.fromEntries(
            Object.entries(entries).filter(([path]) => !path.startsWith("./live/")),
          );
        assert.deepStrictEqual(kept(after), kept(before));
        assert.isAbove(Object.keys(kept(before)).length, 1000);

        if (Option.isSome(given)) {
          const fs = yield* FileSystem.FileSystem;
          const { dir } = yield* Lab.settings;
          const measured = yield* Lab.encodeJson({ filesystem, mib, pauseMs, snapshot });
          yield* fs.writeFileString(`${dir}/snapshot-${filesystem}.json`, `${measured}\n`);
        }
        yield* Lab.noLockOrderViolations;
      }),
    { root, store },
  );
});

layer(TestStore.platform, { excludeTestServices: true })("Lab: backup snapshots", (it) => {
  it.effect("pauses an app on XFS only while its volume is snapshotted", (ctx) =>
    paused(ctx, "xfs"),
  );

  it.effect("pauses an app on ext4 while its archive is written, and restores it whole", (ctx) =>
    paused(ctx, "ext4"),
  );
});
