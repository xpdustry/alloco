/**
 * A volume is deleted whole or not at all. A container that runs with it mounted refuses the
 * delete before anything changes, named, whoever made it; saving a server without the mount never
 * restarts it, so its container keeps the volume until it is restarted. A delete that committed
 * answers that it did, and what Docker or the host would not remove yet the watcher's next pass
 * finishes, each volume apart.
 */
import type { Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Formatter from "effect/Formatter";

import * as TestAccess from "#access/TestAccess.ts";
import { refused, type Sent } from "#api/TestHttp.ts";
import { Engine } from "#engine/Engine.ts";
import * as FakeEngine from "#engine/FakeEngine.ts";
import { objectName } from "#engine/Labels.ts";
import { FakeHostControl } from "#host/FakeHost.ts";
import { hostGid, hostUid } from "#host/Ownership.ts";
import { EngineWatcher } from "#lifecycle/EngineWatcher.ts";
import * as TestLifecycle from "#lifecycle/TestLifecycle.ts";
import * as VolumeRows from "#storage/VolumeRows.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";

import { booted, created, edited, IMAGE, type Node, powered, setUp, volumeIn } from "./TestNode.ts";

const status = (sent: Sent, expected: number) =>
  Effect.sync(() => assert.strictEqual(sent.status, expected, Formatter.format(sent.json)));
const deleteVolume = (node: Node, volume: Ids.VolumeId) =>
  node.send(`/v1/volumes/${volume}`, { method: "DELETE", cookie: node.cookie });

const directoryOf = Effect.fn("directoryOf")(function* (volume: Ids.VolumeId) {
  const record = yield* (yield* ReadDb).read(VolumeRows.fetchVolume(volume));
  return yield* Effect.fromNullishOr(record.allocation?.directory);
});

/** A volume holding `world.dat`, as a server that played on it left it. */
const played = Effect.fn("played")(function* (node: Node, name: string) {
  const volume = yield* volumeIn(node, node.project.id, name);
  const directory = yield* directoryOf(volume.id);
  const path = `${directory}/world.dat`;
  const host = yield* FakeHostControl;
  yield* host.addFile(path, new TextEncoder().encode("played"), {
    uid: hostUid(1000),
    gid: hostGid(1000),
  });
  return { volume, path };
});

/** Asserts whether `path` is still a file on the host. */
const expectOnDisk = Effect.fn("expectOnDisk")(function* (path: string, expected: boolean) {
  const entry = yield* (yield* FakeHostControl).entry(path);
  assert.strictEqual(entry?.type === "file", expected, path);
});

/** Asserts whether the catalog deleted `volume`, and that a read of it answers as much. */
const expectDeleted = Effect.fn("expectDeleted")(function* (
  node: Node,
  volume: Ids.VolumeId,
  expected: boolean,
) {
  const [row] =
    yield* TestAccess.select`SELECT deleted_at IS NOT NULL FROM volumes WHERE id = ${volume}`;
  const read = yield* node.send(`/v1/volumes/${volume}`, { cookie: node.cookie });
  assert.deepStrictEqual(
    { catalog: row?.[0] === 1, status: read.status },
    { catalog: expected, status: expected ? 404 : 200 },
  );
});

/** A server running with `volume` mounted, then saved without it: it is not restarted. */
const keptMounted = Effect.fn("keptMounted")(function* (node: Node, volume: Ids.VolumeId) {
  const unit = yield* created(node, {
    name: "web",
    kind: "app",
    limits: { cpuMillis: 1000, memoryMiB: 128, pidsLimit: 256 },
    process: { image: IMAGE, user: { uid: 1000, gid: 1000 }, cmd: ["serve"] },
    mounts: [{ volumeId: volume, target: "/data" }],
    start: true,
  });
  yield* TestLifecycle.started(unit.id);
  const after = yield* edited(node, unit.id, { mounts: [] });
  assert.strictEqual(after.observedState, "running");
  assert.isTrue(after.config?.pendingRestart);
  return unit;
});

layer(TestStore.platform, { buildPerTest: true })("deleting a volume", (it) => {
  it.effect("refuses while a server still runs with it mounted, naming it, then deletes", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const { volume, path } = yield* played(node, "data");
        const unit = yield* keptMounted(node, volume.id);

        const problem = yield* refused(deleteVolume(node, volume.id), 409);
        assert.strictEqual(problem.code, "volume_in_use");
        assert.include(problem.detail ?? "", "web");
        assert.include(problem.detail ?? "", "Restart");
        yield* expectDeleted(node, volume.id, false);
        yield* expectOnDisk(path, true);

        yield* powered(node, unit.id, "restart");
        const gone = yield* deleteVolume(node, volume.id);
        yield* status(gone, 204);
        yield* expectDeleted(node, volume.id, true);
        yield* expectOnDisk(path, false);
      }),
    ),
  );

  it.effect("refuses while a container alloco does not own runs with it, naming it", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const { volume, path } = yield* played(node, "data");
        const engine = yield* Engine;
        const control = yield* FakeEngine.FakeEngineControl;
        yield* control.plantForeignContainer(
          "backup-agent",
          {},
          {
            mounts: [
              {
                type: "volume",
                name: objectName(engine.installation, volume.id),
                target: "/data",
                readOnly: true,
              },
            ],
          },
        );
        const problem = yield* refused(deleteVolume(node, volume.id), 409);
        assert.strictEqual(problem.code, "volume_in_use");
        assert.include(problem.detail ?? "", "backup-agent");
        yield* expectDeleted(node, volume.id, false);
        yield* expectOnDisk(path, true);
      }),
    ),
  );

  it.effect("answers a committed delete, and the next pass finishes what Docker kept", () =>
    booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        const held = yield* played(node, "held");
        const free = yield* played(node, "free");
        // Stopped, its container still names the volume: Docker will not remove it yet.
        const unit = yield* keptMounted(node, held.volume.id);
        yield* powered(node, unit.id, "stop");
        const control = yield* FakeEngine.FakeEngineControl;

        const answered = yield* deleteVolume(node, held.volume.id);
        yield* status(answered, 204);
        yield* expectDeleted(node, held.volume.id, true);
        yield* expectOnDisk(held.path, true);

        // A delete Docker could not finish holds up no other.
        yield* control.failNext("remove volume");
        const freed = yield* deleteVolume(node, free.volume.id);
        yield* status(freed, 204);
        yield* expectOnDisk(free.path, true);
        // The refusal read as a lost engine: it answers again.
        yield* TestLifecycle.engineUp(false);
        const watcher = yield* EngineWatcher;
        yield* watcher.reconcile;
        yield* expectOnDisk(held.path, true);
        yield* expectOnDisk(free.path, false);

        // Started, the server gets a container without it: the next pass finishes.
        yield* powered(node, unit.id, "start");
        yield* watcher.reconcile;
        yield* expectOnDisk(held.path, false);
      }),
    ),
  );
});
