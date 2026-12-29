import { Access, FileMode } from "@alloco/contract";
import { VolumeStartLocks } from "@alloco/core/locks/VolumeStartLocks.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label, objectName } from "@alloco/runtime/engine/Labels.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { containerGid, containerUid, hostGid, hostUid } from "@alloco/runtime/host/Ownership.ts";
import { inodeCapOf } from "@alloco/runtime/host/ProjectQuota.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import * as TestWorker from "@alloco/runtime/worker/TestWorker.ts";
import { assert, layer } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import { Tokens } from "#access/Tokens.ts";
import * as Locks from "#ops/Locks.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestOps from "#ops/TestOps.ts";
import type { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";

import { versionOf } from "./files/PathAccess.ts";
import * as TestFiles from "./TestFiles.ts";
import { UnitFiles } from "./UnitFiles.ts";
import { VolumeWrites } from "./VolumeWrites.ts";

const { gives, MiB, refuses } = TestFiles;
const { refusal } = TestAccess;
const bytesOf = (text: string) => new TextEncoder().encode(text);

type Worker = (command: ReadonlyArray<string>) => Effect.Effect<TestWorker.Outcome>;

const says =
  (result: AllocoWorker.Result, exitCode = 0): Worker =>
  () =>
    Effect.map(TestWorker.resultLine(result), (logs) => ({ exitCode, logs }));

const DONE = says({ status: "ok" });

interface Scene extends TestFiles.Scene {
  /** How each worker from now on runs. It is done at once, unless set. */
  readonly workers: Ref.Ref<Worker>;
}

const onNode = Effect.fn("onNode")(function* <A, E, R>(
  test: (scene: Scene) => Effect.Effect<A, E, R>,
  options: TestFiles.NodeOptions = {},
) {
  const workers = yield* Ref.make(DONE);
  return yield* TestFiles.onNode((scene) => test({ ...scene, workers }), {
    ...options,
    workers: TestOps.scriptedWorkers((resolved) =>
      Effect.flatMap(Ref.get(workers), (worker) => worker(resolved.process.cmd ?? [])),
    ),
  });
});

const JOBS = new Set(["rename", "remove", "extract", "compress"]);

/** The Files workers created so far, and what each was told to do. */
const jobs = FakeEngineControl.use((engine) =>
  Effect.flatMap(engine.created, (created) =>
    Effect.forEach(
      created.filter(({ resolved }) => JOBS.has(resolved.process.cmd?.[0] ?? "")),
      ({ resolved }) => Effect.map(TestWorker.jobOf(resolved), (job) => ({ ...job, resolved })),
      { concurrency: 1 },
    ),
  ),
);

const locksHeld = Effect.map(
  TestAccess.select`SELECT count(*) FROM operation_lock`,
  (rows) => rows[0]?.[0],
);

/** The unit's server, running as the container alloco recorded for it. */
const serverRunning = Effect.fn("serverRunning")(function* ({ directory, unit }: Scene) {
  const engine = yield* FakeEngineControl;
  const server = yield* engine.plantForeignContainer(
    objectName("test", unit),
    { [Label.unit]: unit, [Label.kind]: "server", [Label.installation]: "test" },
    { mounts: [{ type: "folder", source: directory, target: "/data", readOnly: false }] },
  );
  yield* TestFiles.tamper(
    (sql) => sql`UPDATE unit SET applied_container_id = ${server} WHERE id = ${unit}`,
  );
  /** How it is now. */
  const state = Engine.use((live) => live.inspectContainer(server)).pipe(
    Effect.map(({ state }) => (state.running && !state.paused ? "running" : "stopped or paused")),
  );
  return { state };
});

layer(TestStore.platform, { buildPerTest: true })("Files", (it) => {
  it.effect("refuses paths that lead out of the volume or to alloco's own names", () =>
    onNode(({ admin, directory, unit }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        yield* host.addSymlink(`${directory}/link`, "/etc");
        yield* host.addFile(`${directory}/.alloco-1.tmp`, bytesOf("half a save"));
        yield* host.addFile(`${directory}/a`);
        const kept = "this name is reserved for alloco. Choose another path.";
        const reasons = {
          "/data/../etc/passwd": "not a plain absolute path",
          "/data/a//b": "not a plain absolute path",
          "data/relative": "not a plain absolute path",
          "/etc/passwd": "not inside any of the server's volumes",
          "/data/a\0b": "paths cannot contain a NUL byte",
          "/data/\uD800": "not valid Unicode",
          "/data/link/passwd": "it passes through a symbolic link",
          "/data/a/inside": "a parent path is a file, not a folder. Choose another path.",
          "/data": "the volume's own mount point",
          "/data/.alloco-2.tmp": kept,
          "/data/.alloco-extract-op/f": kept,
        };
        for (const [path, reason] of Object.entries(reasons)) {
          const changes: Record<string, TestFiles.Call> = {
            save: files.writeFile(admin, unit, path, bytesOf("x")),
            folder: files.mkdir(admin, unit, path),
            upload: files.createUpload(admin, unit, path, 1),
            remove: files.remove(admin, unit, path),
            "rename from": files.rename(admin, unit, path, "/data/b"),
            "rename onto": files.rename(admin, unit, "/data/a", path),
            compress: files.compressArchive(admin, unit, [path], "/data/b.tar", true),
            "compress into": files.compressArchive(admin, unit, ["/data/a"], `${path}.tar`, true),
          };
          for (const [name, change] of Object.entries(changes)) {
            if (path === "/data" && name === "compress into") continue;
            yield* refuses(change, { _tag: "FilesPathRefused", reason }, `${name} ${path}`);
          }
        }
        const into = files.extractArchive(admin, unit, "/data/a", "/data/.alloco-extract-op", true);
        yield* refuses(into, { reason: kept });
        const read = yield* Effect.flip(files.readFile(admin, unit, "/data/link/passwd"));
        assert.deepInclude(read, { reason: reasons["/data/link/passwd"] });
        yield* gives(jobs, []);
        // Only names at the root are alloco's.
        yield* files.mkdir(admin, unit, "/data/sub/.alloco-flat-1");
      }),
    ),
  );

  it.effect("refuses every change through a mount that only reads", () =>
    onNode(({ admin, unit }) =>
      Effect.gen(function* () {
        const files = yield* UnitFiles;
        const upload = yield* files.createUpload(admin, unit, "/data/up.bin", 1);
        yield* TestFiles.mountReadOnly(unit);
        const changes: ReadonlyArray<TestFiles.Call> = [
          files.writeFile(admin, unit, "/data/a.txt", bytesOf("a")),
          files.mkdir(admin, unit, "/data/world"),
          files.remove(admin, unit, "/data/a.txt"),
          files.appendChunk(admin, upload.id, 0, bytesOf("b")),
          files.completeUpload(admin, upload.id),
        ];
        for (const change of changes) {
          yield* gives(refusal(change), "FilesPathRefused");
        }
      }),
    ),
  );

  it.effect.each([
    { of: "an exclusive volume", options: {}, gid: 1000, file: 0o644, directory: 0o755 },
    {
      of: "a shared volume",
      options: { shareGroupGid: 2000 },
      gid: 2000,
      file: 0o664,
      directory: 0o2775,
    },
  ])("writes as the owner of $of", (expected) =>
    onNode(
      ({ admin, directory, unit }) =>
        Effect.gen(function* () {
          const files = yield* TestFiles.settling;
          const host = yield* FakeHostControl;
          yield* files.writeFile(admin, unit, "/data/a.txt", bytesOf("a"));
          yield* files.mkdir(admin, unit, "/data/world/region");
          const upload = yield* files.createUpload(admin, unit, "/data/up.bin", 1);
          yield* files.appendChunk(admin, upload.id, 0, bytesOf("u"));
          yield* files.completeUpload(admin, upload.id);
          const owner = { uid: hostUid(1000), gid: hostGid(expected.gid) };
          for (const path of ["a.txt", "up.bin"]) {
            const mode = FileMode.fromStat(expected.file);
            const made = yield* host.entry(`${directory}/${path}`);
            assert.deepInclude(made, { ...owner, mode });
          }
          for (const path of ["world", "world/region"]) {
            const made = yield* host.entry(`${directory}/${path}`);
            assert.deepInclude(made, { type: "directory", ...owner });
            assert.strictEqual(made?.type === "directory" && Number(made.mode), expected.directory);
          }
        }),
      expected.options,
    ),
  );

  it.effect("saves only over what the caller read", () =>
    onNode(({ admin, unit }) =>
      Effect.gen(function* () {
        const files = yield* UnitFiles;
        const save = (path: string, text: string, base: Parameters<typeof files.writeFile>[4]) =>
          Effect.match(files.writeFile(admin, unit, path, bytesOf(text), base), {
            onSuccess: () => "saved",
            onFailure: (error) => ("code" in error ? error.code : error._tag),
          });
        yield* files.mkdir(admin, unit, "/data/world");
        const outcomes = [
          yield* save("/data/ops.json", "one", { createOnly: true }),
          yield* save("/data/ops.json", "two", { createOnly: true }),
          yield* save("/data/world", "two", { createOnly: true }),
          yield* save("/data/ops.json", "two", { ifMatch: versionOf(bytesOf("one")) }),
          yield* save("/data/ops.json", "three", { ifMatch: versionOf(bytesOf("one")) }),
          yield* save("/data/gone.json", "three", { ifMatch: versionOf(bytesOf("one")) }),
          yield* save("/data/no/parent.json", "three", { createOnly: true }),
        ];
        assert.deepStrictEqual(outcomes, [
          "saved",
          "already_exists",
          "already_exists",
          "saved",
          "stale_revision",
          "stale_revision",
          "FilesNotFound",
        ]);
        const read = yield* files.readFile(admin, unit, "/data/ops.json");
        assert.strictEqual(new TextDecoder().decode(read.content), "two");
        assert.strictEqual(read.version, versionOf(bytesOf("two")));
      }),
    ),
  );

  it.effect("lists a folder's first thousand entries, following no link", () =>
    onNode(({ admin, directory, unit }) =>
      Effect.gen(function* () {
        const files = yield* UnitFiles;
        const host = yield* FakeHostControl;
        yield* host.addDirectory(`${directory}/world`);
        yield* host.addDirectory(`${directory}/world/region`);
        yield* host.addFile(`${directory}/world/two\nlines.txt`, new Uint8Array(3));
        yield* host.addSymlink(`${directory}/world/escape`, "/etc");
        const listing = yield* files.listDir(admin, unit, "/data/world");
        assert.deepStrictEqual(
          listing.entries.map(({ name, size, type }) => [name, type, size]),
          [
            ["escape", "symlink", 4],
            ["region", "directory", 0],
            ["two\nlines.txt", "file", 3],
          ],
        );
        yield* host.addDirectory(`${directory}/crowd`);
        yield* Effect.forEach(
          Array.from({ length: 1001 }, (_, index) => `${directory}/crowd/f${index}`),
          (path) => host.addFile(path),
          { concurrency: 1, discard: true },
        );
        const crowd = yield* files.listDir(admin, unit, "/data/crowd");
        assert.deepStrictEqual([crowd.entries.length, crowd.truncated], [1000, true]);
        const refused = [
          yield* refusal(files.listDir(admin, unit, "/data/nope")),
          yield* refusal(files.listDir(admin, unit, "/data/world/two\nlines.txt")),
          yield* refusal(files.listDir(admin, unit, "/data/world/escape")),
          yield* refusal(files.readFile(admin, unit, "/data/nope")),
          yield* refusal(files.readFile(admin, unit, "/data/world")),
          yield* refusal(files.download(admin, unit, "/data/world")),
        ];
        assert.deepStrictEqual(refused, [
          "FilesNotFound",
          "FilesPathRefused",
          "FilesPathRefused",
          "FilesNotFound",
          "FilesPathRefused",
          "FilesPathRefused",
        ]);
      }),
    ),
  );

  it.effect.each([
    ["alloco", { softQuota: true }],
    ["the kernel", {}],
  ] as const)("holds every write to the volume's cap, whose quota is %s's", ([, options]) =>
    onNode(
      ({ admin, directory, unit, volume }) =>
        Effect.gen(function* () {
          const files = yield* TestFiles.settling;
          const { capBytes } = volume;
          const inodesCap = inodeCapOf(capBytes);
          yield* files.writeFile(admin, unit, "/data/old.txt", bytesOf("0123456789"));
          yield* files.writeFile(admin, unit, "/data/old.tar", bytesOf("old"));
          const changes: Record<string, TestFiles.Call> = {
            save: files.writeFile(admin, unit, "/data/new.txt", new Uint8Array(100)),
            folder: files.mkdir(admin, unit, "/data/a/b"),
            upload: files.createUpload(admin, unit, "/data/up.bin", 100),
            compress: files.compressArchive(admin, unit, ["/data/world"], "/data/b.tar", true),
            extract: files.extractArchive(admin, unit, "/data/old.txt", "/data", true),
          };
          const refusals = Effect.fnUntraced(function* (
            usage: NonNullable<Parameters<typeof TestFiles.setUsage>[1]>,
          ) {
            yield* TestFiles.setUsage(directory, usage);
            for (const [name, change] of Object.entries(changes)) {
              const refused = yield* Effect.flip(change);
              assert.strictEqual(refused._tag, "FilesOverDiskLimit", name);
              const resource = "resource" in refused ? refused.resource : "disk";
              assert.strictEqual(resource, usage.inodesUsed === inodesCap ? "inodes" : "disk");
            }
            yield* gives(TestFiles.textAt(`${directory}/new.txt`), undefined);
          });
          yield* refusals({ bytesUsed: capBytes, inodesUsed: 5 });
          yield* refusals({ bytesUsed: 0, inodesUsed: inodesCap });
          // Neither takes a new inode.
          yield* files.writeFile(admin, unit, "/data/old.txt", bytesOf("new"));
          yield* files.compressArchive(admin, unit, ["/data/world"], "/data/old.tar", true);
          // What it replaces is given back.
          yield* TestFiles.setUsage(directory, { bytesUsed: capBytes, inodesUsed: 5 });
          yield* files.writeFile(admin, unit, "/data/old.txt", bytesOf("NEW"));
        }),
      options,
    ),
  );

  it.effect("refuses writes to a volume it cannot measure, saying why", () =>
    onNode(
      ({ admin, directory, unit }) =>
        Effect.gen(function* () {
          const files = yield* TestFiles.settling;
          yield* TestFiles.setUsage(directory, {
            bytesUsed: 4096,
            inodesUsed: 5,
            unmeasured: { reason: "depth", path: "world/a/a/a/a" },
          });
          const saved = yield* Effect.flip(files.writeFile(admin, unit, "/data/a", bytesOf("a")));
          assert.strictEqual(
            saved.message,
            "Can't measure this volume: world/a/a/… exceeds 128 levels of folders. Move its contents to a shallower folder or remove them.",
          );
          const packed = files.compressArchive(admin, unit, ["/data/a"], "/data/a.tar", true);
          yield* gives(refusal(packed), "FilesOverDiskLimit");
        }),
      { softQuota: true },
    ),
  );

  it.effect(
    "reports the kernel refusing a write as the volume's cap, and other faults as such",
    () =>
      onNode(({ admin, directory, unit, volume }) =>
        Effect.gen(function* () {
          const files = yield* UnitFiles;
          const host = yield* FakeHostControl;
          yield* files.writeFile(admin, unit, "/data/a", bytesOf("a"));
          const save = files.writeFile(admin, unit, "/data/a", bytesOf("b"));
          yield* host.failWrites(directory, "EDQUOT");
          yield* refuses(save, { _tag: "FilesOverDiskLimit", volumeId: volume.id });
          yield* TestFiles.setUsage(directory, {
            bytesUsed: MiB,
            inodesUsed: inodeCapOf(volume.capBytes),
          });
          yield* refuses(save, { _tag: "FilesOverDiskLimit", resource: "inodes" });
          yield* host.failWrites(directory, "EIO");
          yield* refuses(save, { _tag: "HostFsError" });
        }),
      ),
  );

  it.effect("lets one of two saves land that fit alone but not together", () =>
    onNode(({ admin, directory, unit, volume }) =>
      Effect.gen(function* () {
        const files = yield* UnitFiles;
        const host = yield* FakeHostControl;
        const used = volume.capBytes - 100;
        yield* TestFiles.setUsage(directory, { bytesUsed: used, inodesUsed: 5 });
        for (const name of ["a", "b"]) {
          yield* host.interceptOnce(
            "writeFileAt",
            `${directory}/${name}`,
            Effect.andThen(
              Effect.repeat(Effect.yieldNow, { times: 10 }),
              host.setUsage(directory, { bytesUsed: used + 60, inodesUsed: 6 }),
            ),
          );
        }
        const [first, second] = yield* Effect.all(
          [
            Effect.exit(files.writeFile(admin, unit, "/data/a", new Uint8Array(60))),
            Effect.exit(files.writeFile(admin, unit, "/data/b", new Uint8Array(60))),
          ],
          { concurrency: "unbounded" },
        );
        assert.sameMembers([first._tag, second._tag], ["Success", "Failure"]);
      }),
    ),
  );

  it.effect("decides a queued change again once its turn comes", () =>
    onNode(({ admin, directory, org, unit, volume }) =>
      Effect.gen(function* () {
        const files = yield* UnitFiles;
        const writes = yield* VolumeWrites;
        const tokens = yield* Tokens;
        const token = yield* TestAccess.agent(
          admin,
          (["files.read", "files.write"] as const).map((permission) => ({
            scope: Access.orgScope(org),
            permission,
          })),
        );
        yield* files.mkdir(admin, unit, "/data/a");
        const mountAt = (target: string) =>
          TestFiles.tamper((sql) => sql`UPDATE mount SET target = ${target}`).pipe(
            Effect.asVoid,
            Effect.orDie,
          );
        /** How each change ends when `meanwhile` happens as it waits for the volume. */
        const queued = Effect.fnUntraced(function* (
          principal: typeof admin,
          meanwhile: Effect.Effect<void, never, CommitCoordinator>,
        ) {
          const ended: Array<string> = [];
          const changes: ReadonlyArray<TestFiles.Call> = [
            files.writeFile(principal, unit, "/data/a/late", bytesOf("x")),
            files.mkdir(principal, unit, "/data/a/late"),
            files.createUpload(principal, unit, "/data/a/late", 1),
          ];
          for (const change of changes) {
            yield* mountAt("/data");
            const held = yield* Deferred.make<void>();
            const holder = yield* Effect.forkChild(
              writes.serialize(volume.id, Deferred.await(held)),
            );
            yield* Effect.yieldNow;
            const pending = yield* Effect.forkChild(refusal(change));
            yield* Effect.yieldNow;
            yield* meanwhile;
            yield* Deferred.succeed(held, undefined);
            yield* Fiber.join(holder);
            const refused = yield* Fiber.join(pending);
            ended.push(refused);
          }
          yield* gives(TestFiles.textAt(`${directory}/a/late`), undefined);
          yield* gives(TestFiles.textAt(`${directory}/late`), undefined);
          return new Set(ended);
        });
        const moved = new Set(["FilesPathRefused"]);
        yield* gives(queued(admin, mountAt("/elsewhere")), moved);
        yield* gives(queued(admin, mountAt("/data/a")), moved);
        const revoked = yield* queued(token, Effect.ignore(tokens.revoke(admin, token.id)));
        assert.deepStrictEqual(revoked, new Set(["Unauthenticated"]));
      }),
    ),
  );

  it.effect("saves nothing where a folder turns into a link at the last moment", () =>
    onNode(({ admin, directory, unit }) =>
      Effect.gen(function* () {
        const files = yield* UnitFiles;
        const host = yield* FakeHostControl;
        yield* files.mkdir(admin, unit, "/data/dir");
        yield* host.interceptOnce(
          "writeFileAt",
          `${directory}/dir/f`,
          Effect.andThen(
            host.removeEntry(`${directory}/dir`),
            host.addSymlink(`${directory}/dir`, "/etc"),
          ),
        );
        const save = files.writeFile(admin, unit, "/data/dir/f", bytesOf("x"));
        yield* gives(refusal(save), "FilesPathRefused");
        yield* gives(TestFiles.textAt("/etc/f"), undefined);
      }),
    ),
  );

  it.effect("refuses every change while an operation holds the volume", () =>
    onNode(({ admin, unit, volume, workers }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const upload = yield* files.createUpload(admin, unit, "/data/up.bin", 3);
        yield* files.appendChunk(admin, upload.id, 0, bytesOf("abc"));
        const seen = yield* Ref.make<ReadonlyArray<string>>([]);
        const extract = files.extractArchive(admin, unit, "/data/pack.zip", "/data", true);
        const changes: ReadonlyArray<TestFiles.Call> = [
          files.writeFile(admin, unit, "/data/a.txt", bytesOf("a")),
          files.mkdir(admin, unit, "/data/world"),
          files.completeUpload(admin, upload.id),
          files.remove(admin, unit, "/data/a"),
        ];
        yield* Ref.set(workers, (command) =>
          Effect.gen(function* () {
            const refused = yield* Effect.forEach(changes, (change) => refusal(change), {
              concurrency: 1,
            });
            yield* Ref.set(seen, refused);
            return yield* DONE(command);
          }).pipe(Effect.orDie),
        );
        yield* extract;
        yield* gives(
          Ref.get(seen),
          changes.map(() => "OperationBusy"),
        );
        yield* files.completeUpload(admin, upload.id);
        // Also between two steps of an operation, when no worker runs.
        yield* TestFiles.holdVolume(volume.id);
        yield* gives(refusal(files.mkdir(admin, unit, "/data/world")), "OperationBusy");
      }),
    ),
  );

  it.effect("runs a rename in an offline worker that has only the volume", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        yield* files.rename(scene.admin, scene.unit, "/data/a", "/data/b");
        const [rename] = yield* jobs;
        const { mounts, network, process, user } = rename?.resolved ?? {};
        assert.deepStrictEqual(
          [user, network?.mode, process?.entrypoint, process?.cmd],
          [
            { uid: containerUid(1000), gid: containerGid(1000) },
            "none",
            [...AllocoWorker.WORKER_ENTRYPOINT],
            ["rename", '{"exclude":[],"from":"a","to":"b","volume":"/v"}'],
          ],
        );
        assert.deepStrictEqual(
          mounts?.map(({ readOnly, target }) => [target, readOnly]),
          [["/v", false]],
        );
      }),
    ),
  );

  const noRoom = { status: "disk_full", detail: "full" } as const;
  it.effect.each([
    {
      job: "rename",
      ends: says({ status: "refused", exists: true }, 2),
      as: { _tag: "Conflict", detail: "/data/b already exists." },
    },
    {
      job: "rename",
      ends: says({ status: "refused", missing: true }, 2),
      as: { _tag: "FilesNotFound", path: "/data/a" },
    },
    {
      job: "rename",
      ends: says({ status: "refused", detail: "a is a mount" }, 2),
      as: { _tag: "FilesPathRefused", path: "/data/a", reason: "a is a mount" },
    },
    {
      job: "rename",
      ends: () => Effect.succeed({ exitCode: 1, logs: "crashed reading '/v/a', not /var/v/a\n" }),
      as: { _tag: "FilesHelperFailed", detail: "crashed reading '/data/a', not /var/v/a" },
    },
    {
      job: "rename",
      ends: () => Effect.succeed({ exitCode: 137, logs: "" }),
      as: { _tag: "FilesHelperFailed", detail: "exit 137" },
    },
    {
      job: "extract",
      ends: says({ status: "refused", exists: true, entries: 3 }, 2),
      as: { _tag: "FilesExist", path: "/data/into", entries: 3 },
    },
    {
      job: "extract",
      ends: says({ status: "refused", detail: "x leaves the folder" }, 2),
      as: { _tag: "FilesPathRefused", path: "/data/a", reason: "x leaves the folder" },
    },
    {
      job: "extract",
      ends: says({ ...noRoom, footprint: { bytes: 99 * MiB, inodes: 2 } }, 3),
      as: { _tag: "FilesOverDiskLimit", incoming: 99 * MiB },
    },
    {
      job: "extract",
      ends: says({ ...noRoom, footprint: { bytes: 8, inodes: 999_999 } }, 3),
      as: { _tag: "FilesOverDiskLimit", resource: "inodes", incoming: 999_999 },
    },
    {
      job: "compress",
      ends: says(noRoom, 3),
      as: { _tag: "FilesOverDiskLimit", used: 0 },
    },
    {
      job: "extract",
      ends: says({ status: "failed", detail: "permission denied" }, 1),
      as: { _tag: "FilesHelperFailed", detail: "permission denied" },
    },
    {
      job: "extract",
      ends: () => Effect.succeed({ exitCode: 137, logs: "killed" }),
      as: {
        _tag: "FilesHelperFailed",
        detail:
          "killed. The archive may be only partly unpacked. Files it replaced may be gone. Extract the archive again, with replace on.",
      },
    },
    {
      job: "compress",
      ends: () => Effect.succeed({ exitCode: 137, logs: "killed" }),
      as: { _tag: "Conflict", code: "compression_unconfirmed" },
    },
  ] as const)("reports how a worker ended: $job, $as._tag", ({ as, ends, job }) =>
    onNode(({ admin, directory, unit, workers }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        yield* TestFiles.setUsage(directory, { bytesUsed: 0, inodesUsed: 5 });
        yield* Ref.set(workers, ends);
        const refused = yield* Effect.flip(
          job === "rename"
            ? files.rename(admin, unit, "/data/a", "/data/b")
            : job === "extract"
              ? files.extractArchive(admin, unit, "/data/a", "/data/into", true)
              : files.compressArchive(admin, unit, ["/data/a"], "/data/b.tar", true),
        );
        assert.deepInclude(refused, as);
        yield* gives(locksHeld, 0);
      }),
    ),
  );

  it.effect("hands an archive job the room left, and every managed path to leave alone", () =>
    onNode(({ admin, directory, unit, volume }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        yield* files.writeFile(admin, unit, "/data/old.TAR", bytesOf("old archive"));
        yield* TestFiles.setUsage(directory, { bytesUsed: MiB, inodesUsed: 5 });
        yield* TestFiles.tamper(
          (sql) => sql`
            INSERT INTO file_redaction (unit_id, volume_id, rel_path, redacted_content, created_at)
            VALUES (${unit}, ${volume.id}, 'cfg/secret', '', 0)
          `,
        );
        yield* files.rename(admin, unit, "/data/a", "/data/b");
        yield* files.remove(admin, unit, "/data/b");
        yield* files.createUpload(admin, unit, "/data/up.bin", 100);
        yield* files.createUpload(admin, unit, "/data/old.TAR", 50);
        yield* files.extractArchive(admin, unit, "/data/pack.zip", "/data", false);
        const sources = ["/data/world", "/data/plugins", "/data/world"];
        yield* files.compressArchive(admin, unit, sources, "/data/old.TAR", true);
        const [rename, remove, extract, compress] = yield* jobs;
        const exclude = ["cfg/secret"];
        const free = volume.capBytes - MiB;
        assert.deepInclude(rename?.input, { exclude });
        assert.deepInclude(remove?.input, { exclude });
        assert.deepInclude(extract?.input, {
          exclude,
          archive: "pack.zip",
          into: "",
          replace: false,
          shared: false,
          // Less what the uploads will add: 100 bytes in a new file, and 39 to the old one.
          room: {
            bytes: free - 139,
            inodes: inodeCapOf(volume.capBytes) - 6,
            blockBytes: 4096,
          },
        });
        assert.deepInclude(compress?.input, {
          exclude,
          sources: ["world", "plugins"],
          format: "tar",
          // What it replaces is given back, and the upload there would replace it in turn.
          maxBytes: free + 11 - 100,
        });
      }),
    ),
  );

  it.effect("compresses only what one folder contains, into a format it knows", () =>
    onNode(({ admin, unit }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const long = Array.from({ length: 400 }, (_, index) => `/data/${index}${"n".repeat(200)}`);
        const formats = "archives are packed as .tar.gz, .tar.xz, .tar.zst, .zip, .tar";
        const cases = [
          [[], "/data/x.tar", "select at least one file or folder to compress"],
          [["/data/a", "/data/b/c"], "/data/x.tar", "not in the same folder as the others"],
          [["/data/x.tar"], "/data/x.tar", "the archive would replace a file it contains"],
          [long, "/data/x.tar", "too many items to name in one job. Compress their folder"],
          [["/data/a"], "/data/x.rar", formats],
          [["/data/a"], "/data/x.tar.bz2", formats],
        ] as const;
        for (const [sources, archive, reason] of cases) {
          yield* refuses(files.compressArchive(admin, unit, sources, archive, true), {
            _tag: "FilesPathRefused",
            reason,
          });
        }
      }),
    ),
  );

  it.effect("sees an archive appear at its destination until no server may start", () =>
    onNode(({ admin, directory, unit, volume }) =>
      Effect.gen(function* () {
        const files = yield* UnitFiles;
        const host = yield* FakeHostControl;
        const starts = yield* VolumeStartLocks;
        yield* host.interceptOnce(
          "statPath",
          `${directory}/new.tar`,
          Effect.gen(function* () {
            const free = yield* starts.tryVolumes([volume.id], Effect.void);
            assert.isTrue(Option.isNone(free), "no server starts on the volume meanwhile");
            yield* host.addFile(`${directory}/new.tar`);
          }),
        );
        const compress = files.compressArchive(admin, unit, ["/data/a"], "/data/new.tar", false);
        yield* refuses(compress, { code: "already_exists" });
      }),
    ),
  );

  it.effect("starts no job beside a save that writes", () =>
    onNode(({ admin, directory, unit }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        const [writing, release] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        yield* host.interceptOnce(
          "writeFileAt",
          `${directory}/slow.bin`,
          Effect.andThen(Deferred.succeed(writing, undefined), Deferred.await(release)),
        );
        const save = yield* Effect.forkDetach(
          files.writeFile(admin, unit, "/data/slow.bin", bytesOf("fill")),
        );
        yield* Deferred.await(writing);
        const rename = yield* Effect.forkDetach(files.rename(admin, unit, "/data/a", "/data/b"));
        yield* Effect.repeat(Effect.yieldNow, { times: 200 });
        yield* gives(
          Effect.map(jobs, (ran) => ran.length),
          0,
        );
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(save);
        yield* Fiber.join(rename);
        yield* gives(
          Effect.map(jobs, (ran) => ran.length),
          1,
        );
      }),
    ),
  );

  it.effect("measures the volume only after the saves before it", () =>
    onNode(({ admin, directory, unit, volume }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        const [writing, release] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        yield* host.interceptOnce(
          "writeFileAt",
          `${directory}/grow.bin`,
          Deferred.succeed(writing, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(
              host.setUsage(directory, { bytesUsed: volume.capBytes - 10, inodesUsed: 5 }),
            ),
          ),
        );
        const save = yield* Effect.forkDetach(
          files.writeFile(admin, unit, "/data/grow.bin", bytesOf("fill")),
        );
        yield* Deferred.await(writing);
        const extract = yield* Effect.forkDetach(
          files.extractArchive(admin, unit, "/data/pack.zip", "/data", true),
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(save);
        yield* Fiber.join(extract);
        const [job] = yield* jobs;
        assert.deepNestedInclude(job?.input, { "room.bytes": 10 });
      }),
    ),
  );

  it.effect("answers a request repeated while it runs with the same operation", () =>
    onNode(({ admin, unit, workers }) =>
      Effect.gen(function* () {
        const files = yield* UnitFiles;
        const runner = yield* OperationRunner;
        const extract = (replace: boolean) =>
          files.extractArchive(admin, unit, "/data/pack.zip", "/data", replace);
        const repeats = yield* Ref.make<ReadonlyArray<string>>([]);
        yield* Ref.set(workers, (command) =>
          Effect.gen(function* () {
            yield* Ref.set(repeats, [yield* extract(true), yield* refusal(extract(false))]);
            return yield* DONE(command);
          }).pipe(Effect.orDie),
        );
        const first = yield* extract(true);
        yield* runner.awaitOperation(first);
        yield* gives(Ref.get(repeats), [first, "OperationBusy"]);
        const ran = yield* jobs;
        assert.lengthOf(ran, 1);
        yield* Ref.set(workers, DONE);
        const later = yield* extract(true);
        assert.notStrictEqual(later, first);
      }),
    ),
  );

  it.effect("ends a job past its deadline, letting go of its locks and the server alone", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const { state } = yield* serverRunning(scene);
        const entered = yield* Deferred.make<void>();
        yield* Ref.set(scene.workers, () =>
          Effect.andThen(Deferred.succeed(entered, undefined), Effect.never),
        );
        const job = yield* Effect.forkChild(
          files.extractArchive(scene.admin, scene.unit, "/data/pack.zip", "/data", true),
        );
        yield* Deferred.await(entered);
        yield* gives(state, "running");
        const other = files.extractArchive(scene.admin, scene.unit, "/data/b.zip", "/data", true);
        const busy = yield* Effect.flip(other);
        assert.deepInclude(busy, { _tag: "OperationBusy" });
        assert.include("locks" in busy ? busy.locks : [], Locks.unitLock(scene.unit));
        yield* TestClock.adjust("2 hours");
        const late = yield* Effect.flip(Fiber.join(job));
        assert.include(late.message, "deadline");
        yield* gives(state, "running");
        yield* gives(locksHeld, 0);
      }),
    ),
  );

  it.effect("runs beside a foreign container only if it does not write to the volume", () =>
    onNode(({ admin, directory, unit, workers }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const engine = yield* FakeEngineControl;
        const plant = (name: string, source: string, readOnly: boolean) =>
          engine.plantForeignContainer(
            name,
            {},
            { mounts: [{ type: "folder", source, target: "/host", readOnly }] },
          );
        yield* plant("node-exporter", "/", true);
        yield* files.rename(admin, unit, "/data/a", "/data/b");
        // One that starts beside the job may have written to what the job read.
        yield* Ref.set(workers, (command) =>
          Effect.andThen(Effect.orDie(plant("backup-agent", directory, false)), DONE(command)),
        );
        const refused = [
          yield* Effect.flip(files.rename(admin, unit, "/data/b", "/data/c")),
          yield* Effect.flip(files.rename(admin, unit, "/data/b", "/data/c")),
          yield* Effect.flip(files.extractArchive(admin, unit, "/data/p.zip", "/data", true)),
        ];
        for (const { message } of refused) assert.include(message, "backup-agent");
        const ran = yield* jobs;
        assert.lengthOf(ran, 2);
        yield* gives(locksHeld, 0);
      }),
    ),
  );
});
