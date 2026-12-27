/**
 * A managed file inside a volume is the volume's: written as its owner before the server's
 * process starts, left out of the volume's backups unless the volume includes it, and written
 * again by the next start. One outside every volume is a read-only bind mount.
 */
import * as NodeZlib from "node:zlib";

import type { Ids } from "@alloco/contract";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { Backups } from "@alloco/server/backups/BackupService.ts";
import { OperationRunner } from "@alloco/server/ops/OperationRunner.ts";
import { Files } from "@alloco/server/storage/UnitFilesService.ts";
import * as VolumeRows from "@alloco/server/storage/VolumeRows.ts";
import { Volumes } from "@alloco/server/storage/VolumeService.ts";
import { ReadDb } from "@alloco/server/store/ReadDb.ts";
import * as TestLifecycle from "@alloco/server/units/TestLifecycle.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";

import { recipeOf, signedIn, volumeIn } from "#TestNode.ts";

import * as Lab from "./Lab.ts";

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** Its first line says how `/data/eula.txt` looked when the process started; then it echoes. */
const probeRecipe = (image: string) => `
slug: probe
name: Probe
runtime:
  image: ${image}
  user: { uid: 1000, gid: 1000 }
  cmd:
    - sh
    - -c
    - |
      echo "probe:$(stat -c '%a %u:%g' /data/eula.txt) $(cat /data/eula.txt)"
      while IFS= read -r line; do printf 'echo:%s\\n' "$line"; done
  workingDir: /data
  console: true
  stopGraceSeconds: 1
volumes:
  - name: world
    target: /data
managedFiles:
  - target: /data/eula.txt
    content: "eula=true"
  - target: /etc/motd.txt
    content: "hello"
  - target: /usr/local/bin/greet
    executable: true
    content: |
      #!/bin/sh
      echo "greets as $(id -u)"
install:
  - name: Install
    shell: { script: "true" }
`;

/** The probe created and started on a fresh uid-1000 volume. */
const probing = Effect.gen(function* () {
  const tools = yield* Lab.toolsImage;
  const worker = yield* Lab.workerImage;
  const signed = yield* signedIn("managed");
  const volume = yield* volumeIn(signed, signed.project.id, "world", worker);
  const runtime = yield* Lab.served(tools, "alloco-lab/tools");
  const revision = yield* recipeOf(signed, {
    slug: "probe",
    name: "Probe",
    yaml: probeRecipe(runtime),
  });
  const scene: Lab.Scene = { ...signed, volume, revision, tools, worker };
  const unit = yield* Lab.created(scene, {
    name: "probe",
    kind: "game",
    recipeRevisionId: revision,
    mounts: [{ volumeId: volume.id, target: "/data" }],
    start: true,
  });
  const { directory } = yield* Lab.allocationOf(scene);
  return { signed, volume, unit, directory, worker };
});

const serverOf = Effect.fn("serverOf")(function* (unitId: Ids.UnitId) {
  const engine = yield* Engine;
  const [server] = yield* engine.listContainers({ [Label.unit]: unitId, [Label.kind]: "server" });
  if (server === undefined) return yield* Effect.die(`no server container for ${unitId}`);
  return server.id;
});

/** Mode, owner and content of a file on the host, or `null` when it is not there. */
const onHost = Effect.fn("onHost")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs.exists(path);
  if (!exists) return null;
  const info = yield* fs.stat(path);
  const content = yield* fs.readFileString(path);
  return {
    mode: info.mode & 0o7777,
    owner: `${Option.getOrUndefined(info.uid)}:${Option.getOrUndefined(info.gid)}`,
    content,
  };
});

layer(Lab.platform, { excludeTestServices: true })("Lab: managed files", (it) => {
  it.effect(
    "writes the in-volume file before start, excludes it from default backups, and includes it when configured",
    () =>
      Lab.live(() =>
        Effect.gen(function* () {
          const { signed, volume, unit, directory, worker } = yield* probing;
          const broker = yield* ConsoleBroker;
          const probe = yield* broker.waitForLine(unit.id, "probe:", {
            afterSeq: 0,
            timeoutMs: 10_000,
          });
          assert.strictEqual(probe.text, "probe:644 1000:1000 eula=true");
          const eula = yield* onHost(`${directory}/eula.txt`);
          assert.deepStrictEqual(eula, { mode: 0o644, owner: "1000:1000", content: "eula=true" });

          const server = yield* serverOf(unit.id);
          const { mounts } = yield* Effect.flatMap(Engine, (engine) =>
            engine.inspectContainer(server),
          );
          const at = (destination: string) =>
            Arr.map(
              Arr.filter(mounts, (mount) => mount.destination === destination),
              (mount) => mount.readOnly,
            );
          assert.deepStrictEqual(at("/data/eula.txt"), []);
          assert.deepStrictEqual(at("/etc/motd.txt"), [true]);
          const motd = yield* Lab.exec(server, ["cat", "/etc/motd.txt"]);
          assert.strictEqual(motd, "hello");
          // Outside the volume, from the host's /run, which Debian and Ubuntu mount noexec.
          const greeted = yield* Lab.exec(server, ["/usr/local/bin/greet"]);
          assert.strictEqual(Str.trim(greeted), "greets as 1000");

          // Default backup excludes managed files: a restore brings no old copy back, a start rewrites it.
          const files = yield* Files;
          yield* files.writeFile(signed.admin, unit.id, "/data/eula.txt", encode("eula=false"));
          yield* files.writeFile(signed.admin, unit.id, "/data/save.txt", encode("saved"));

          const backups = yield* Backups;
          const operationRunner = yield* OperationRunner;
          const backingUp = yield* backups.backup(signed.admin, volume.id);
          const taken = yield* operationRunner.awaitOperation(backingUp.operationId);
          assert.strictEqual(taken.state, "done", taken.error ?? "");
          const listed = yield* backups.list(signed.admin, signed.project.id);
          const backup = yield* Effect.fromOption(
            Arr.findFirst(
              listed.value,
              (found) => found.kind === "manual" && found.state === "done",
            ),
          );
          const restoring = yield* backups.restore(signed.admin, backup.id, { keepStopped: true });
          const restored = yield* operationRunner.awaitOperation(restoring);
          assert.strictEqual(restored.state, "done", restored.error ?? "");
          // The rest of the volume came back; the managed file did not, old or new.
          const save = yield* files.readFile(signed.admin, unit.id, "/data/save.txt");
          assert.strictEqual(decode(save.content), "saved");
          const gone = yield* onHost(`${directory}/eula.txt`);
          assert.isNull(gone);

          const started = yield* TestLifecycle.startNow(unit.id);
          assert.strictEqual(started._tag, "started");
          const rewritten = yield* onHost(`${directory}/eula.txt`);
          assert.deepStrictEqual(rewritten, {
            mode: 0o644,
            owner: "1000:1000",
            content: "eula=true",
          });

          // With includeManagedFiles enabled, backups include it: skipped in-place, restored elsewhere.
          const volumes = yield* Volumes;
          const read = yield* volumes.get(signed.admin, volume.id);
          yield* volumes.setBackupPolicy(signed.admin, volume.id, {
            backupPolicyId: null,
            includeManagedFiles: true,
            revision: read.value.revision,
          });
          const backingUpIncluded = yield* backups.backup(signed.admin, volume.id);
          const takenIncluded = yield* operationRunner.awaitOperation(
            backingUpIncluded.operationId,
          );
          assert.strictEqual(takenIncluded.state, "done", takenIncluded.error ?? "");
          const listedIncluded = yield* backups.list(signed.admin, signed.project.id);
          const includedBackup = yield* Effect.fromOption(
            Arr.findFirst(
              listedIncluded.value,
              (found) => found.kind === "manual" && found.includesManagedFiles,
            ),
          );
          assert.isTrue(includedBackup.includesManagedFiles);
          const archive = yield* backups.download(signed.admin, includedBackup.id);
          const chunks = yield* Stream.runCollect(archive.bytes);
          const tar = NodeZlib.zstdDecompressSync(Buffer.concat(chunks));
          assert.include(tar.toString("latin1"), "eula=true");

          // In place, the server still manages it: the restore leaves it to the next start.
          const restoringInPlace = yield* backups.restore(signed.admin, includedBackup.id, {
            keepStopped: true,
          });
          const inPlace = yield* operationRunner.awaitOperation(restoringInPlace);
          assert.strictEqual(inPlace.state, "done", inPlace.error ?? "");
          const left = yield* onHost(`${directory}/eula.txt`);
          assert.isNull(left);

          // Into a volume nothing mounts, it is the ordinary file the archive holds.
          const copy = yield* volumeIn(signed, signed.project.id, "copy", worker);
          const copying = yield* backups.restore(signed.admin, includedBackup.id, {
            keepStopped: true,
            volumeId: copy.id,
          });
          const elsewhere = yield* operationRunner.awaitOperation(copying);
          assert.strictEqual(elsewhere.state, "done", elsewhere.error ?? "");
          const readDb = yield* ReadDb;
          const copied = yield* readDb.read(VolumeRows.fetchVolume(copy.id));
          if (copied.allocation === null)
            return yield* Effect.die("the copy does not have an allocation");
          const copiedEula = yield* onHost(`${copied.allocation.directory}/eula.txt`);
          assert.strictEqual(copiedEula?.content, "eula=true");
          yield* Lab.noLockOrderViolations;
        }),
      ),
  );
});
