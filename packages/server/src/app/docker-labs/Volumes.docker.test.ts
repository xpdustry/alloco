/**
 * The live engine and host, a uid-1000 volume prepared and mounted by real helpers, Files
 * through the contained helpers, and a real console attach.
 */
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { ConsoleBroker } from "#console/ConsoleBroker.ts";
import { Engine } from "#engine/Engine.ts";
import { Label } from "#engine/Labels.ts";
import { Host } from "#host/Host.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as Files from "#storage/Files.ts";
import { Compressions } from "#storage/files/Compressions.ts";
import { UPLOAD_CHUNK_BYTES } from "#storage/files/UploadChunks.ts";
import * as TestFiles from "#storage/TestFiles.ts";
import { Volumes } from "#storage/Volumes.ts";
import * as TestStore from "#store/TestStore.ts";
import * as AllocoWorker from "#worker/AllocoWorker.ts";

import * as Lab from "./Lab.ts";

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

layer(TestStore.platform, { excludeTestServices: true })(
  "Lab 1: engine, host, volumes, files and console",
  (it) => {
    it.effect(
      "probes the host and engine, then prepares, mounts, writes, uploads, archives and attaches",
      () =>
        Lab.live((dirs) =>
          Effect.gen(function* () {
            const host = yield* Host;
            const probe = yield* host.probeNode({ volumesDir: dirs.root });
            assert.strictEqual(probe.cgroup.version, "2");
            assert.isTrue(probe.cgroup.memory && probe.cgroup.pids && probe.cgroup.cpu);
            assert.isAbove(probe.storageHeadroom.totalBytes, 0);
            const engine = yield* Engine;
            const info = yield* engine.info;
            assert.strictEqual(info.cgroupVersion, "2");
            assert.isFalse(info.rootless, "the labs qualify a rootful engine");

            const scene = yield* Lab.setUp("/etc/eula.txt");
            const fs = yield* FileSystem.FileSystem;
            const allocation = yield* Lab.allocationOf(scene);
            const directory = allocation.directory;
            const handedOver = yield* fs.stat(directory);
            assert.deepStrictEqual(
              [Option.getOrUndefined(handedOver.uid), Option.getOrUndefined(handedOver.gid)],
              [1000, 1000],
            );

            const echo = Lab.echoGame(scene);
            // Written escaped, a value runs as the literal it names.
            const motd = { key: "MOTD", kind: "value", value: "$${{a.B}}" };
            const unit = yield* Lab.created(scene, {
              ...echo,
              variables: [...echo.variables, motd],
            });
            assert.strictEqual(unit.observedState, "running");
            const [server] = yield* engine.listContainers({
              [Label.unit]: unit.id,
              [Label.kind]: "server",
            });
            assert.isDefined(server);
            // The unit mounts the engine volume preparation made: a bind of the volume's directory.
            const inspected = yield* engine.inspectContainer(server.id);
            const mounted = Arr.findFirst(
              inspected.mounts,
              (mount) => mount.destination === "/data",
            );
            assert.isTrue(Option.isSome(mounted));
            if (Option.isNone(mounted)) return;
            assert.strictEqual(mounted.value.name, allocation.preparation.engineVolume);
            const engineVolume = yield* engine.inspectVolume(mounted.value.name ?? "");
            assert.strictEqual(engineVolume.options["device"], directory);
            const eula = yield* Lab.docker(["exec", server.id, "cat", "/etc/eula.txt"]);
            assert.strictEqual(eula, "eula=true");
            const ran = yield* Lab.docker(["exec", server.id, "printenv", "MOTD"]);
            assert.strictEqual(ran, "${{a.B}}");

            const broker = yield* ConsoleBroker;
            const attached = yield* broker.awaitAttached(unit.id, 10_000);
            assert.isTrue(attached);
            const sent = yield* broker.write(unit.id, "lab-one");
            const echoed = yield* broker.waitForLine(unit.id, "echo:lab-one", {
              afterSeq: sent,
              timeoutMs: 10_000,
            });
            assert.strictEqual(echoed.text, "echo:lab-one");
            const ring = yield* broker.readAfter(unit.id, 0);
            assert.isTrue(Arr.some(ring.lines, (line) => line.text === "echo:lab-one"));

            const files = yield* TestFiles.settling;
            const admin = scene.admin;
            yield* files.writeFile(admin, unit.id, "/data/a.txt", encode("first real write"));
            const written = yield* files.readFile(admin, unit.id, "/data/a.txt");
            assert.strictEqual(decode(written.content), "first real write");

            // Resumable: a full chunk, then the rest, each where the upload stands.
            const total = UPLOAD_CHUNK_BYTES + 5;
            const upload = yield* files.createUpload(admin, unit.id, "/data/upload.bin", total);
            const whole = new Uint8Array(total).fill(7);
            whole.set(encode("tail!"), UPLOAD_CHUNK_BYTES);
            yield* files.appendChunk(admin, upload.id, 0, whole.subarray(0, UPLOAD_CHUNK_BYTES));
            yield* files.appendChunk(
              admin,
              upload.id,
              UPLOAD_CHUNK_BYTES,
              whole.subarray(UPLOAD_CHUNK_BYTES),
            );
            yield* files.completeUpload(admin, upload.id);
            const landed = yield* fs.readFile(`${directory}/upload.bin`);
            assert.strictEqual(landed.length, total);
            assert.strictEqual(decode(landed.subarray(UPLOAD_CHUNK_BYTES)), "tail!");
            const uploaded = yield* fs.stat(`${directory}/upload.bin`);
            assert.strictEqual(Option.getOrUndefined(uploaded.uid), 1000);

            yield* files.rename(admin, unit.id, "/data/a.txt", "/data/renamed.txt");
            yield* files.compressArchive(
              admin,
              unit.id,
              ["/data/renamed.txt"],
              "/data/packed.tar.gz",
              true,
            );
            yield* files.mkdir(admin, unit.id, "/data/unpacked");
            yield* files.extractArchive(
              admin,
              unit.id,
              "/data/packed.tar.gz",
              "/data/unpacked",
              true,
            );
            const unpacked = yield* files.readFile(admin, unit.id, "/data/unpacked/renamed.txt");
            assert.strictEqual(decode(unpacked.content), "first real write");
            // Not asked to replace, the worker refuses what would land on an entry already there.
            yield* files.writeFile(admin, unit.id, "/data/unpacked/renamed.txt", encode("theirs"));
            const unasked = yield* Effect.flip(
              files.extractArchive(admin, unit.id, "/data/packed.tar.gz", "/data/unpacked", false),
            );
            assert.deepInclude(unasked, { _tag: "FilesExist", entries: 1 });
            const repacked = yield* Effect.flip(
              files.compressArchive(
                admin,
                unit.id,
                ["/data/unpacked"],
                "/data/packed.tar.gz",
                false,
              ),
            );
            assert.deepInclude(repacked, { _tag: "Conflict", code: "already_exists" });
            const kept = yield* files.readFile(admin, unit.id, "/data/unpacked/renamed.txt");
            assert.strictEqual(decode(kept.content), "theirs");

            yield* files.writeFile(admin, unit.id, "/data/unpacked/other.txt", encode("other"));
            yield* files.compressArchive(
              admin,
              unit.id,
              ["/data/unpacked", "/data/renamed.txt"],
              "/data/both.zip",
              false,
            );
            yield* files.mkdir(admin, unit.id, "/data/both");
            yield* files.extractArchive(admin, unit.id, "/data/both.zip", "/data/both", false);
            const both = yield* files.readFile(admin, unit.id, "/data/both/unpacked/other.txt");
            assert.strictEqual(decode(both.content), "other");

            // Sparse, and long enough to pack that the stop always finds the worker at it.
            yield* fs.truncate(`${directory}/renamed.txt`, 64 * 1024 ** 3);
            const packing = yield* fs.watch(directory).pipe(
              Stream.filter((event) => event.path.includes(".alloco-pack-")),
              Stream.runHead,
              Effect.forkChild({ startImmediately: true }),
            );
            const { compressArchive } = yield* Files.Files;
            const slow = yield* compressArchive(
              admin,
              unit.id,
              ["/data/renamed.txt"],
              "/data/packed.tar.gz",
              true,
            );
            yield* Fiber.join(packing);
            const compressions = yield* Compressions;
            const operationRunner = yield* OperationRunner;
            const told = yield* Lab.eventually(
              compressions
                .progressOf(slow)
                .pipe(
                  Effect.map(Option.filter((progress) => progress.done > 0)),
                  Effect.flatMap(Effect.fromOption),
                ),
            );
            assert.strictEqual(told.total, 64 * 1024 ** 3);
            yield* compressions.stop(admin, {
              id: slow,
              state: "running",
              scope: `unit:${unit.id}`,
            });
            const stopped = yield* operationRunner.awaitOperation(slow);
            assert.strictEqual(stopped.state, "failed");
            assert.deepInclude(stopped.steps[0]?.checkpoint.problem, {
              code: "compression_stopped",
            });
            const names = yield* fs.readDirectory(directory);
            assert.deepStrictEqual(
              Arr.filter(names, (name) => name.startsWith(".alloco-pack-")),
              [],
            );
            // The archive it would have replaced still holds what was packed first.
            yield* files.extractArchive(
              admin,
              unit.id,
              "/data/packed.tar.gz",
              "/data/unpacked",
              true,
            );
            const first = yield* files.readFile(admin, unit.id, "/data/unpacked/renamed.txt");
            assert.strictEqual(decode(first.content), "first real write");
            const [live] = yield* engine.listContainers({
              [Label.unit]: unit.id,
              [Label.kind]: "server",
            });
            assert.strictEqual(live?.id, server.id);

            const usage = yield* Effect.flatMap(Volumes, (volumes) =>
              volumes.measureUsage(scene.volume.id),
            );
            assert.isAtLeast(usage.bytesUsed, total);
            yield* Lab.noLockOrderViolations;
          }),
        ),
    );

    it.effect("zips a hundred thousand files within the limits its worker runs under", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const volume = yield* Lab.scratch("zip-");
        const { cpuMillis, memoryBytes, pidsLimit } = AllocoWorker.ARCHIVE_LIMITS;
        const [node, main] = AllocoWorker.WORKER_ENTRYPOINT;
        const image = yield* Lab.workerImage;
        const worker = [
          "run",
          "--rm",
          "--network=none",
          `--memory=${memoryBytes}`,
          `--memory-swap=${memoryBytes}`,
          `--cpus=${cpuMillis / 1000}`,
          `--pids-limit=${pidsLimit}`,
          `--env=${AllocoWorker.JOURNAL_KEY_ENV}=${"ab".repeat(32)}`,
          `--volume=${volume}:/v`,
          `--entrypoint=${node}`,
          image,
        ];
        const fill = `
          const fs = require("node:fs");
          for (let folder = 0; folder < 500; folder += 1) {
            fs.mkdirSync("/v/a/" + folder, { recursive: true });
            for (let file = 0; file < 200; file += 1) {
              fs.writeFileSync("/v/a/" + folder + "/" + file, "x".repeat(1500));
            }
          }`;
        yield* Lab.docker([...worker, "-e", fill]);
        // Killed for its memory, the worker would fail this.
        yield* Lab.docker([
          ...worker,
          main,
          ...AllocoWorker.commandOf("compress", {
            volume: "/v",
            sources: ["a"],
            archive: "a.zip",
            format: "zip",
            maxBytes: null,
            exclude: [],
            replace: false,
          }),
        ]);
        assert.isAbove(Number((yield* fs.stat(`${volume}/a.zip`)).size), 100_000 * 100);
      }),
    );
  },
);
