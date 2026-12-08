import { Access, FileMode, Ids, Ownership } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";
import * as TestClock from "effect/testing/TestClock";

import * as AccessLayer from "#access/AccessLayer.ts";
import type { RunOptions } from "#access/Authorizer.ts";
import { ApprovalRequired } from "#access/Errors.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { Tokens } from "#access/Tokens.ts";
import { Engine } from "#engine/Engine.ts";
import { FakeEngineControl } from "#engine/FakeEngine.ts";
import { Label, objectName } from "#engine/Labels.ts";
import * as EventBus from "#events/EventBus.ts";
import * as FakeHost from "#host/FakeHost.ts";
import { FakeHostControl } from "#host/FakeHost.ts";
import { Host } from "#host/Host.ts";
import { hostGid, hostUid } from "#host/Ownership.ts";
import * as ProjectQuota from "#host/ProjectQuota.ts";
import * as QuotaGuard from "#host/QuotaGuard.ts";
import * as LockOrder from "#locks/LockOrder.ts";
import * as Locks from "#ops/Locks.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestOps from "#ops/TestOps.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { Failpoints } from "#store/Failpoints.ts";
import * as KeyRing from "#store/KeyRing.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Secrets from "#store/Secrets.ts";
import * as TestStore from "#store/TestStore.ts";
import * as AllocoWorker from "#worker/AllocoWorker.ts";
import * as TestWorker from "#worker/TestWorker.ts";

import { reserveOf } from "./DiskRoom.ts";
import * as Files from "./Files.ts";
import { UPLOAD_CHUNK_BYTES } from "./files/UploadChunks.ts";
import * as FileSteps from "./files/WorkerSteps.ts";
import * as StorageLayer from "./StorageLayer.ts";
import * as TestFiles from "./TestFiles.ts";
import * as VolumeMounts from "./VolumeMounts.ts";
import * as VolumeProvisioner from "./VolumeProvisioner.ts";
import * as VolumeRows from "./VolumeRows.ts";
import * as Volumes from "./Volumes.ts";

const isApprovalRequired = Schema.is(ApprovalRequired);

const MiB = 1024 * 1024;
const VOLUMES = "/srv/alloco/volumes";
const WORKER = "alloco/alloco:1";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** What a helper prints and exits with, decided from its command. */
type Behaviour = (command: ReadonlyArray<string>) => {
  readonly exitCode: number;
  readonly logs: string;
};

type BeforeWorker = (command: ReadonlyArray<string>) => Effect.Effect<void>;

/** A server's mount of `volume`'s engine volume, as its container would hold it. */
const mountOf = (volume: Ids.VolumeId, target = "/data") => ({
  type: "volume" as const,
  name: objectName("test", volume),
  target,
});

/** Every worker succeeds, saying so on its result line as the contained worker does. */
const quiet: Behaviour = () => ({ exitCode: 0, logs: 'alloco-result {"status":"ok"}\n' });
const noopHook: BeforeWorker = () => Effect.void;

const scriptedWorkers = (behaviour: Ref.Ref<Behaviour>, beforeWorker: Ref.Ref<BeforeWorker>) =>
  TestOps.scriptedWorkers((body) =>
    Effect.gen(function* () {
      const command = body.Cmd ?? [];
      const hook = yield* Ref.get(beforeWorker);
      yield* hook(command);
      const decide = yield* Ref.get(behaviour);
      return decide(command);
    }),
  );

const zone = (
  directory: string,
  behaviour: Ref.Ref<Behaviour>,
  beforeWorker: Ref.Ref<BeforeWorker>,
) =>
  Files.layer({ volumesDir: VOLUMES, workerImage: WORKER }).pipe(
    Layer.provideMerge(
      TestOps.operationRunner(
        Effect.gen(function* () {
          const provisioner = yield* VolumeProvisioner.VolumeProvisioner;
          const helpers = yield* FileSteps.steps;
          return { steps: { ...provisioner.steps, ...helpers } };
        }),
      ),
    ),
    // No NodeProbe here: the seccomp guard probe passed.
    Layer.provideMerge(QuotaGuard.settled(true)),
    Layer.provideMerge(StorageLayer.layer({ volumesDir: VOLUMES })),
    Layer.provideMerge(QuotaGuard.layer),
    Layer.provideMerge(AccessLayer.layer({ passwordHash: TestAccess.CHEAP_PASSWORD_HASH })),
    Layer.provideMerge(Secrets.layer),
    Layer.provideMerge(KeyRing.layer({ path: TestStore.keyFile(directory) })),
    Layer.provideMerge(TestStore.database(directory)),
    Layer.provideMerge(EventBus.layer()),
    Layer.provideMerge(scriptedWorkers(behaviour, beforeWorker)),
    Layer.provideMerge(FakeHost.layer),
  );

interface Scene {
  readonly admin: Principal;
  readonly org: Ids.OrgId;
  readonly unit: Ids.UnitId;
  readonly volume: VolumeRows.VolumeRecord;
  readonly directory: string;
  readonly behaviour: Ref.Ref<Behaviour>;
  readonly beforeWorker: Ref.Ref<BeforeWorker>;
}

/** A node with one server mounting a prepared 64 MiB volume at `/data`. */
const onNode = Effect.fn("onNode")(function* <A, E, R>(
  test: (scene: Scene) => Effect.Effect<A, E, R>,
  options: { readonly softQuota?: boolean } = {},
) {
  const directory = yield* TestStore.dataDir;
  const behaviour = yield* Ref.make(quiet);
  const beforeWorker = yield* Ref.make(noopHook);
  return yield* Effect.gen(function* () {
    const { admin, org } = yield* TestAccess.bootstrapped;
    const project = yield* TestAccess.project(org, "games");
    const unit = yield* TestAccess.unit(project, "paper");
    const commits = yield* CommitCoordinator;
    yield* commits.commit(
      SqlClient.SqlClient.use((sql) =>
        Effect.as(
          sql`UPDATE organisation SET budget_disk_bytes = ${1024 * MiB} WHERE id = ${org}`,
          {
            result: undefined,
          },
        ),
      ),
    );
    const control = yield* FakeEngineControl;
    yield* control.addImage(WORKER);
    const host = yield* FakeHostControl;
    if (options.softQuota === true) yield* host.setQuotaUnavailable("no project quotas");
    const volumes = yield* Volumes.Volumes;
    const created = yield* volumes.create(admin, project, {
      name: "world",
      capBytes: 64 * MiB,
      ownerUid: 1000,
      ownerGid: 1000,
    });
    const operationRunner = yield* OperationRunner;
    const prepared = yield* VolumeProvisioner.prepare(admin, created, {
      workerImage: WORKER,
    });
    yield* operationRunner.awaitOperation(prepared);
    yield* commits.commit(
      Effect.map(
        VolumeMounts.attachMount({
          unitId: unit,
          volumeId: created.id,
          target: "/data",
          readOnly: false,
          user: { uid: 1000, gid: 1000 },
          shareGroupGid: null,
        }),
        (result) => ({ result }),
      ),
    );
    const readDb = yield* ReadDb;
    const volume = yield* readDb.read(VolumeRows.fetchVolume(created.id));
    const dir = volume.allocation?.directory ?? "";
    return yield* test({ admin, org, unit, volume, directory: dir, behaviour, beforeWorker });
  }).pipe(TestStore.boot(zone(directory, behaviour, beforeWorker)));
});

/** The archive workers created so far, oldest first. */
const archiveBodies = Effect.flatMap(FakeEngineControl, (control) =>
  Effect.map(control.created, (created) =>
    Arr.filter(created, ({ body }) => body.Cmd?.[0] === "extract" || body.Cmd?.[0] === "compress"),
  ),
);

const ArchiveJob = Schema.Struct({
  volume: Schema.String,
  archive: Schema.String,
  into: Schema.optional(Schema.String),
  staging: Schema.optional(Schema.String),
  source: Schema.optional(Schema.String),
  format: Schema.optional(Schema.String),
  shared: Schema.optional(Schema.Boolean),
  maxBytes: Schema.optional(Schema.Int),
  room: Schema.optional(
    Schema.Struct({
      bytes: Schema.Int,
      inodes: Schema.NullOr(Schema.Int),
      blockBytes: Schema.Int,
    }),
  ),
});
const decodeArchiveJob = Schema.decodeUnknownEffect(Schema.fromJsonString(ArchiveJob));

/** What each archive worker was asked to do. */
const archiveJobs = Effect.flatMap(archiveBodies, (bodies) =>
  Effect.forEach(
    bodies,
    ({ body }) =>
      Effect.map(Effect.orDie(decodeArchiveJob(body.Cmd?.[1] ?? "")), (input) => ({
        job: body.Cmd?.[0],
        input,
      })),
    { concurrency: 1 },
  ),
);

const helperBodies = Effect.flatMap(FakeEngineControl, (control) =>
  Effect.map(control.created, (created) =>
    Arr.filter(created, ({ body }) => body.Cmd?.[0] === "rename" || body.Cmd?.[0] === "remove"),
  ),
);

layer(TestStore.platform, { buildPerTest: true })("Files", (it) => {
  it.effect("refuses a write below a read-only mount, not only at its root", () =>
    onNode(({ admin, unit }) =>
      Effect.gen(function* () {
        const commits = yield* CommitCoordinator;
        yield* commits.commit(
          SqlClient.SqlClient.use((sql) =>
            Effect.as(sql`UPDATE mount SET read_only = 1 WHERE unit_id = ${unit}`, {
              result: undefined,
            }),
          ),
        );
        const files = yield* TestFiles.settling;
        const outcome = yield* Effect.result(
          files.writeFile(admin, unit, "/data/a.txt", encoder.encode("a")),
        );
        assert.strictEqual(
          outcome._tag === "Failure" ? outcome.failure._tag : "Written",
          "FilesPathRefused",
        );
      }),
    ),
  );

  it.effect("saves and reads a file as the volume's owner, atomically in place", () =>
    onNode(({ admin, unit, directory }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        yield* files.writeFile(admin, unit, "/data/server.properties", encoder.encode("motd=hi"));
        const read = yield* files.readFile(admin, unit, "/data/server.properties");
        assert.strictEqual(decoder.decode(read.content), "motd=hi");
        const host = yield* FakeHostControl;
        const entry = yield* host.entry(`${directory}/server.properties`);
        assert.deepInclude(entry, {
          type: "file",
          uid: hostUid(1000),
          gid: hostGid(1000),
          mode: FileMode.fromStat(0o644),
        });
        yield* files.mkdir(admin, unit, "/data/world/region");
        const made = yield* host.entry(`${directory}/world/region`);
        assert.deepInclude(made, { type: "directory", uid: hostUid(1000) });
        const missing = yield* TestAccess.refusal(files.readFile(admin, unit, "/data/nope"));
        assert.strictEqual(missing, "FilesNotFound");
      }),
    ),
  );

  it.effect("creates a new file only where nothing is, leaving an existing one whole", () =>
    onNode(({ admin, unit }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const createOnly = { createOnly: true } as const;
        yield* files.writeFile(admin, unit, "/data/new.txt", new Uint8Array(), {}, createOnly);
        const made = yield* files.readFile(admin, unit, "/data/new.txt");
        assert.strictEqual(made.content.length, 0);

        yield* files.writeFile(admin, unit, "/data/ops.json", encoder.encode('["ada"]'));
        const clash = yield* Effect.flip(
          files.writeFile(admin, unit, "/data/ops.json", new Uint8Array(), {}, createOnly),
        );
        assert.deepInclude(clash, { _tag: "Conflict", code: "already_exists" });
        yield* files.mkdir(admin, unit, "/data/world");
        const folder = yield* TestAccess.refusal(
          files.writeFile(admin, unit, "/data/world", new Uint8Array(), {}, createOnly),
        );
        assert.strictEqual(folder, "Conflict");
        const kept = yield* files.readFile(admin, unit, "/data/ops.json");
        assert.strictEqual(decoder.decode(kept.content), '["ada"]');
      }),
    ),
  );

  it.effect("refuses traversal, paths outside volumes, and symlinks on the way", () =>
    onNode(({ admin, unit, directory }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        yield* host.addSymlink(`${directory}/link`, "/etc");
        const body = encoder.encode("x");
        const refusals = yield* Effect.forEach(
          [
            "/data/../etc/passwd",
            "/etc/passwd",
            "data/relative",
            "/data/a//b",
            "/data/link/passwd",
          ],
          (path) => TestAccess.refusal(files.writeFile(admin, unit, path, body)),
          { concurrency: 1 },
        );
        assert.deepStrictEqual(refusals, [
          "FilesPathRefused",
          "FilesPathRefused",
          "FilesPathRefused",
          "FilesPathRefused",
          "FilesPathRefused",
        ]);
        const root = yield* TestAccess.refusal(files.writeFile(admin, unit, "/data", body));
        assert.strictEqual(root, "FilesPathRefused");
        const through = yield* TestAccess.refusal(files.readFile(admin, unit, "/data/link/passwd"));
        assert.strictEqual(through, "FilesPathRefused");
        const nul = yield* Effect.all(
          [
            Effect.flip(files.writeFile(admin, unit, "/data/a\0b", body)),
            Effect.flip(files.readFile(admin, unit, "/data/a\0b")),
            Effect.flip(files.mkdir(admin, unit, "/data/a\0b")),
          ],
          { concurrency: 1 },
        );
        for (const refused of nul) {
          assert.deepInclude(refused, {
            _tag: "FilesPathRefused",
            path: "/data/a\\0b",
            reason: "paths cannot contain a NUL byte",
          });
        }
        yield* files.mkdir(admin, unit, "/data/world");
        const folder = yield* Effect.flip(files.readFile(admin, unit, "/data/world"));
        assert.deepInclude(folder, {
          _tag: "FilesPathRefused",
          path: "/data/world",
          reason: "not a regular file",
        });
      }),
    ),
  );

  it.effect("reports the kernel quota refusing a save or a new folder as the volume's cap", () =>
    onNode(({ admin, unit, volume, directory }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        yield* host.setUsage(directory, { bytesUsed: volume.capBytes, inodesUsed: 5 });
        yield* Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directory));
        yield* host.failWrites(directory, "EDQUOT");
        const folder = yield* Effect.flip(files.mkdir(admin, unit, "/data/world"));
        assert.deepInclude(folder, {
          _tag: "FilesOverDiskLimit",
          bytesUsed: volume.capBytes,
          capBytes: volume.capBytes,
        });
        yield* host.setUsage(directory, { bytesUsed: 0, inodesUsed: 5 });
        yield* Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directory));
        const upload = yield* files.createUpload(admin, unit, "/data/up.bin", 4);
        yield* files.appendChunk(admin, upload.id, 0, encoder.encode("abcd"));
        const assembled = yield* Effect.flip(files.completeUpload(admin, upload.id));
        assert.strictEqual(TestFiles.endedWith(assembled), "disk_limit_exceeded");
        yield* host.failWrites(directory, "EIO");
        const broken = yield* Effect.flip(files.mkdir(admin, unit, "/data/world"));
        assert.strictEqual(broken._tag, "HostFsError");
        yield* host.failWrites(directory, undefined);
        yield* files.mkdir(admin, unit, "/data/world");
      }),
    ),
  );

  it.effect("refuses every write into a volume its walk could not measure, saying why", () =>
    onNode(
      ({ admin, unit, volume, directory }) =>
        Effect.gen(function* () {
          const files = yield* TestFiles.settling;
          const host = yield* FakeHostControl;
          yield* host.setUsage(directory, {
            bytesUsed: 4096,
            inodesUsed: 5,
            unmeasured: { reason: "depth", path: "world/a/a/a/a" },
          });
          yield* Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directory));
          const saved = yield* Effect.flip(
            files.writeFile(admin, unit, "/data/small.bin", new Uint8Array(5)),
          );
          assert.deepInclude(saved, { _tag: "FilesOverDiskLimit", volumeId: volume.id });
          assert.strictEqual(
            saved.message,
            "Can't measure this volume: world/a/a/… exceeds 128 levels of folders. Move its contents to a shallower folder or remove them.",
          );
          const upload = yield* TestAccess.refusal(
            files.createUpload(admin, unit, "/data/up.bin", 1),
          );
          assert.strictEqual(upload, "FilesOverDiskLimit");
          const packed = yield* Effect.flip(
            files.compressArchive(admin, unit, "/data/small.bin", "/data/small.tar.gz", true),
          );
          assert.strictEqual(packed._tag, "FilesOverDiskLimit");
          const small = yield* host.entry(`${directory}/small.bin`);
          assert.isUndefined(small);
        }),
      { softQuota: true },
    ),
  );

  it.effect(
    "refuses an upload the node's disk has no room to stage, and counts an unfinished one once",
    () =>
      onNode(({ admin, unit }) =>
        Effect.gen(function* () {
          const files = yield* TestFiles.settling;
          const host = yield* FakeHostControl;
          const total = 200 * 1024 * MiB;
          const free = (bytes: number) =>
            Option.some({
              availableBytes: bytes + reserveOf(total),
              totalBytes: total,
              blockBytes: 4096,
              availableFiles: 10_000,
              totalFiles: 13_000_000,
            });
          yield* host.setStorage(VOLUMES, free(1 * MiB));
          const refused = yield* Effect.flip(
            files.createUpload(admin, unit, "/data/big.bin", 8 * MiB),
          );
          assert.include(refused, { _tag: "Conflict", code: "node_disk_full" });
          // 10 MiB free: one 8 MiB upload fits; a second has no room though no byte arrived yet.
          yield* host.setStorage(VOLUMES, free(10 * MiB));
          yield* files.createUpload(admin, unit, "/data/a.bin", 8 * MiB);
          const second = yield* Effect.flip(
            files.createUpload(admin, unit, "/data/b.bin", 8 * MiB),
          );
          assert.include(second, { _tag: "Conflict", code: "node_disk_full" });
          // Counted once, not twice: 2 MiB still fits beside the 8 owed.
          yield* files.createUpload(admin, unit, "/data/c.bin", 2 * MiB);
        }),
      ),
  );

  it.effect("refuses a save past the cap before writing on a node without quotas", () =>
    onNode(
      ({ admin, unit, volume, directory }) =>
        Effect.gen(function* () {
          const files = yield* TestFiles.settling;
          const host = yield* FakeHostControl;
          yield* host.setUsage(directory, { bytesUsed: volume.capBytes - 10, inodesUsed: 5 });
          yield* Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directory));
          const refused = yield* TestAccess.refusal(
            files.writeFile(admin, unit, "/data/big.bin", new Uint8Array(100)),
          );
          assert.strictEqual(refused, "FilesOverDiskLimit");
          const big = yield* host.entry(`${directory}/big.bin`);
          assert.isUndefined(big);
          yield* files.writeFile(admin, unit, "/data/small.bin", new Uint8Array(5));
          const upload = yield* TestAccess.refusal(
            files.createUpload(admin, unit, "/data/up.bin", 100),
          );
          assert.strictEqual(upload, "FilesOverDiskLimit");
        }),
      { softQuota: true },
    ),
  );

  it.effect(
    "enforces inode caps on soft-quota write, mkdir, upload and compress while allowing overwrites",
    () =>
      onNode(
        ({ admin, unit, volume, directory, behaviour }) =>
          Effect.gen(function* () {
            const files = yield* TestFiles.settling;
            const host = yield* FakeHostControl;
            const inodesCap = ProjectQuota.inodeCapOf(volume.capBytes);
            yield* files.writeFile(admin, unit, "/data/existing.txt", encoder.encode("v1"));
            yield* files.mkdir(admin, unit, "/data/existing_dir");
            yield* files.writeFile(admin, unit, "/data/existing.tar.gz", encoder.encode("old"));
            yield* host.setUsage(directory, { bytesUsed: 32 * 1024, inodesUsed: inodesCap });
            yield* Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directory));

            const expectInodeLimit = <A>(
              effect: Effect.Effect<
                A,
                | Effect.Error<ReturnType<Files.Files["Service"]["writeFile"]>>
                | TestFiles.OperationEnded
              >,
            ) =>
              Effect.map(Effect.flip(effect), (error) => {
                assert.deepInclude(error, {
                  _tag: "FilesOverDiskLimit",
                  resource: "inodes",
                  inodesUsed: inodesCap,
                  inodesCap,
                });
              });

            yield* expectInodeLimit(
              files.writeFile(admin, unit, "/data/new.txt", encoder.encode("x")),
            );
            yield* expectInodeLimit(files.mkdir(admin, unit, "/data/new_dir"));
            yield* expectInodeLimit(files.createUpload(admin, unit, "/data/new_up.txt", 4));
            yield* expectInodeLimit(
              files.compressArchive(
                admin,
                unit,
                "/data/existing.txt",
                "/data/new_pack.tar.gz",
                true,
              ),
            );

            // Overwriting an existing regular file or idempotent mkdir creates no new inode.
            yield* files.writeFile(admin, unit, "/data/existing.txt", encoder.encode("v2"));
            yield* files.mkdir(admin, unit, "/data/existing_dir");
            const overwriteUpload = yield* files.createUpload(admin, unit, "/data/existing.txt", 2);
            yield* files.appendChunk(admin, overwriteUpload.id, 0, encoder.encode("v3"));
            yield* files.completeUpload(admin, overwriteUpload.id);
            const okLine = yield* TestWorker.resultLine({ status: "ok", bytes: 10 });
            yield* Ref.set(behaviour, () => ({ exitCode: 0, logs: okLine }));
            yield* files.compressArchive(
              admin,
              unit,
              "/data/existing.txt",
              "/data/existing.tar.gz",
              true,
            );

            // An upload created with one inode left still checks inodes at chunk and completion.
            yield* host.setUsage(directory, { bytesUsed: 32 * 1024, inodesUsed: inodesCap - 1 });
            yield* Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directory));
            const pending = yield* files.createUpload(admin, unit, "/data/pending.txt", 3);
            const crowded = yield* Effect.flip(
              files.writeFile(admin, unit, "/data/other.txt", encoder.encode("x")),
            );
            assert.deepInclude(crowded, { _tag: "FilesOverDiskLimit", resource: "inodes" });
            yield* files.appendChunk(admin, pending.id, 0, encoder.encode("abc"));
            yield* host.setUsage(directory, { bytesUsed: 32 * 1024, inodesUsed: inodesCap });
            yield* Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directory));
            const completing = yield* Effect.flip(files.completeUpload(admin, pending.id));
            assert.deepInclude(completing, { _tag: "OperationEnded" });
            const problem = TestFiles.isOperationEnded(completing) ? completing.problem : null;
            assert.deepInclude(problem, { code: "disk_limit_exceeded" });
            assert.deepInclude(
              problem !== null && "capacity" in problem ? problem.capacity?.[0] : undefined,
              { resource: "inodes", available: 0, limit: inodesCap },
            );
            yield* files.abortUpload(admin, pending.id);

            // Nested mkdir accounts for every missing component.
            yield* host.setUsage(directory, { bytesUsed: 32 * 1024, inodesUsed: inodesCap - 1 });
            yield* Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directory));
            const nested = yield* Effect.flip(files.mkdir(admin, unit, "/data/a/b"));
            assert.deepInclude(nested, {
              _tag: "FilesOverDiskLimit",
              resource: "inodes",
              incomingInodes: 2,
            });
          }),
        { softQuota: true },
      ),
  );

  it.effect(
    "reports inode exhaustion when hard-quota compress hits EDQUOT without a footprint",
    () =>
      onNode(({ admin, unit, volume, directory, behaviour }) =>
        Effect.gen(function* () {
          const files = yield* TestFiles.settling;
          const host = yield* FakeHostControl;
          const inodesCap = ProjectQuota.inodeCapOf(volume.capBytes);
          yield* files.writeFile(admin, unit, "/data/existing.tar.gz", encoder.encode("old"));
          yield* host.setUsage(directory, { bytesUsed: 32 * 1024, inodesUsed: inodesCap });
          yield* Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directory));
          const edquot = yield* TestWorker.resultLine({
            status: "disk_full",
            detail: "existing.tar.gz: disk quota exceeded",
          });
          yield* Ref.set(behaviour, () => ({ exitCode: 3, logs: edquot }));
          const refused = yield* Effect.flip(
            files.compressArchive(
              admin,
              unit,
              "/data/existing.tar.gz",
              "/data/existing.tar.gz",
              true,
            ),
          );
          assert.deepInclude(refused, {
            _tag: "FilesOverDiskLimit",
            resource: "inodes",
            inodesUsed: inodesCap,
            incomingInodes: 1,
            inodesCap,
          });
        }),
      ),
  );

  it.effect("refuses to finish an upload whose path now lands in another volume", () =>
    onNode(({ admin, unit, volume }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const upload = yield* files.createUpload(admin, unit, "/data/up.bin", 4);
        yield* files.appendChunk(admin, upload.id, 0, encoder.encode("abcd"));
        const volumes = yield* Volumes.Volumes;
        const other = yield* volumes.create(admin, volume.projectId, {
          name: "replacement",
          capBytes: 64 * MiB,
          ownerUid: 1000,
          ownerGid: 1000,
        });
        const operationRunner = yield* OperationRunner;
        const prepared = yield* VolumeProvisioner.prepare(admin, other, { workerImage: WORKER });
        yield* operationRunner.awaitOperation(prepared);
        const commits = yield* CommitCoordinator;
        yield* commits.commit(
          SqlClient.SqlClient.use((sql) =>
            Effect.as(
              sql`UPDATE mount SET volume_id = ${other.id} WHERE volume_id = ${volume.id}`,
              { result: undefined },
            ),
          ),
        );
        const refused = yield* Effect.flip(files.completeUpload(admin, upload.id));
        assert.deepInclude(refused, {
          _tag: "FilesPathRefused",
          reason: "the path now lands in another volume",
        });
      }),
    ),
  );

  it.effect("resumes an upload chunk by chunk, checking every offset", () =>
    onNode(({ admin, unit, directory }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const total = UPLOAD_CHUNK_BYTES + 5;
        const upload = yield* files.createUpload(admin, unit, "/data/world.zip", total);
        const short = yield* TestAccess.refusal(
          files.appendChunk(admin, upload.id, 0, new Uint8Array(10)),
        );
        const first = new Uint8Array(UPLOAD_CHUNK_BYTES).fill(1);
        const after = yield* files.appendChunk(admin, upload.id, 0, first);
        const replayed = yield* TestAccess.refusal(files.appendChunk(admin, upload.id, 0, first));
        const early = yield* TestAccess.refusal(files.completeUpload(admin, upload.id));
        yield* files.appendChunk(admin, upload.id, after.offset, new Uint8Array(5).fill(2));
        yield* files.completeUpload(admin, upload.id);
        assert.deepStrictEqual(
          [short, replayed, early],
          ["UploadRejected", "UploadRejected", "UploadRejected"],
        );
        const host = yield* FakeHostControl;
        const landed = yield* host.entry(`${directory}/world.zip`);
        assert.strictEqual(landed?.type === "file" ? landed.content.length : -1, total);
        const gone = yield* TestAccess.refusal(files.completeUpload(admin, upload.id));
        assert.strictEqual(gone, "NotFound");
        const staged = yield* host.entry(`${VOLUMES}/.uploads/${upload.id}`);
        assert.isUndefined(staged);
      }),
    ),
  );

  it.effect("refuses direct writes while an operation holds the volume's lock", () =>
    onNode(({ admin, unit, volume, directory }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const upload = yield* files.createUpload(admin, unit, "/data/up.bin", 3);
        yield* files.appendChunk(admin, upload.id, 0, encoder.encode("abc"));
        const commits = yield* CommitCoordinator;
        const operation = yield* Ids.make("op");
        const lockedBy = SqlClient.SqlClient.use((sql) =>
          Effect.as(
            Effect.andThen(
              sql`
                INSERT INTO operation (id, kind, actor, state, scope, created_at)
                VALUES (${operation}, 'backup.volume', 'system', 'running', 'node', 0)
              `,
              sql`
                INSERT INTO operation_lock (resource_key, operation_id, acquired_at)
                VALUES (${Locks.volumeLock(volume.id)}, ${operation}, 0)
              `,
            ),
            { result: undefined },
          ),
        );
        yield* commits.commit(lockedBy);
        const refusals = yield* Effect.all(
          [
            TestAccess.refusal(files.writeFile(admin, unit, "/data/a.txt", encoder.encode("a"))),
            TestAccess.refusal(files.mkdir(admin, unit, "/data/world")),
            TestAccess.refusal(files.completeUpload(admin, upload.id)),
          ],
          { concurrency: 1 },
        );
        assert.deepStrictEqual(refusals, ["OperationBusy", "OperationBusy", "OperationBusy"]);
        const host = yield* FakeHostControl;
        const untouched = yield* Effect.all(
          [
            host.entry(`${directory}/a.txt`),
            host.entry(`${directory}/world`),
            host.entry(`${directory}/up.bin`),
          ],
          { concurrency: 1 },
        );
        assert.deepStrictEqual(untouched, [undefined, undefined, undefined]);
        yield* commits.commit(
          SqlClient.SqlClient.use((sql) =>
            Effect.as(sql`DELETE FROM operation_lock WHERE operation_id = ${operation}`, {
              result: undefined,
            }),
          ),
        );
        yield* files.completeUpload(admin, upload.id);
        const landed = yield* host.entry(`${directory}/up.bin`);
        assert.strictEqual(landed?.type === "file" ? decoder.decode(landed.content) : "", "abc");
      }),
    ),
  );

  it.effect("lands only the accepted chunk when two race for one offset", () =>
    onNode(({ admin, unit, directory }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        const upload = yield* files.createUpload(admin, unit, "/data/race.bin", 5);
        const append = (content: string) =>
          Effect.exit(files.appendChunk(admin, upload.id, 0, encoder.encode(content)));
        const rival =
          yield* Deferred.make<Fiber.Fiber<Effect.Success<ReturnType<typeof append>>>>();
        // The rival chunk arrives while the first is about to land: given the chance, it lands
        // and is accepted first, and the first then overwrites its part before being rejected.
        const arrives: Effect.Effect<void> = Effect.flatMap(
          append("22222").pipe(LockOrder.detached, Effect.forkDetach),
          (fiber) =>
            Effect.andThen(
              Deferred.succeed(rival, fiber),
              fiber.pipe(
                Fiber.await,
                Effect.timeoutOption("200 millis"),
                TestClock.withLive,
                Effect.asVoid,
              ),
            ),
        );
        yield* host.interceptOnce(
          "writeFileAt",
          `${VOLUMES}/.uploads/${upload.id}/part-0`,
          arrives,
        );
        const first = yield* append("11111");
        const second = yield* Effect.flatMap(Deferred.await(rival), Fiber.join);
        const won = Exit.isSuccess(first) ? "11111" : "22222";
        assert.strictEqual(Exit.isSuccess(first) === Exit.isSuccess(second), false);
        yield* files.completeUpload(admin, upload.id);
        const landed = yield* host.entry(`${directory}/race.bin`);
        assert.strictEqual(landed?.type === "file" ? decoder.decode(landed.content) : "", won);
      }),
    ),
  );

  it.effect("refuses to complete over a missing or resized part, keeping the old file", () =>
    onNode(({ admin, unit, directory }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        yield* files.writeFile(admin, unit, "/data/world.zip", encoder.encode("old"));
        const total = UPLOAD_CHUNK_BYTES + 5;
        const upload = yield* files.createUpload(admin, unit, "/data/world.zip", total);
        const first = new Uint8Array(UPLOAD_CHUNK_BYTES).fill(1);
        const after = yield* files.appendChunk(admin, upload.id, 0, first);
        yield* files.appendChunk(admin, upload.id, after.offset, new Uint8Array(5).fill(2));
        const part = (index: number) => `${VOLUMES}/.uploads/${upload.id}/part-${index}`;
        yield* host.removeEntry(part(1));
        const missing = yield* Effect.flip(files.completeUpload(admin, upload.id));
        assert.include(missing.message, "part 1 is missing");
        yield* host.addFile(part(1), new Uint8Array(3));
        const resized = yield* Effect.flip(files.completeUpload(admin, upload.id));
        assert.include(resized.message, "Upload part 1 has 3 bytes. Expected 5.");
        yield* host.removeEntry(part(0));
        yield* host.addFile(part(0), new Uint8Array(UPLOAD_CHUNK_BYTES + 1));
        const grown = yield* Effect.flip(files.completeUpload(admin, upload.id));
        assert.include(["upload_rejected", "failed: "], TestFiles.endedWith(grown).slice(0, 15));
        const kept = yield* host.entry(`${directory}/world.zip`);
        assert.strictEqual(kept?.type === "file" ? decoder.decode(kept.content) : "", "old");
      }),
    ),
  );

  it.effect.each([
    ["without quotas", true],
    ["with quotas", false],
  ] as const)(
    "hands an archive job the room the volume has left, and reads a full one as over its cap %s",
    ([, softQuota]) =>
      onNode(
        ({ admin, unit, volume, directory, behaviour }) =>
          Effect.gen(function* () {
            const files = yield* TestFiles.settling;
            const host = yield* FakeHostControl;
            yield* host.setUsage(directory, { bytesUsed: volume.capBytes - 10, inodesUsed: 5 });
            yield* Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directory));
            const full = yield* TestWorker.resultLine({
              status: "disk_full",
              detail: "the entries take at least 8192 bytes",
              footprint: { entries: 2, bytes: 8192, inodes: 2, contents: 20 },
            });
            yield* Ref.set(behaviour, () => ({ exitCode: 3, logs: full }));
            const extract = yield* Effect.flip(
              files.extractArchive(admin, unit, "/data/huge.zip", "/data", true),
            );
            const compress = yield* Effect.flip(
              files.compressArchive(admin, unit, "/data/world", "/data/world.tar.gz", true),
            );
            for (const refusal of [extract, compress]) {
              assert.deepInclude(refusal, {
                _tag: "FilesOverDiskLimit",
                bytesUsed: volume.capBytes - 10,
                incomingBytes: 8192,
                capBytes: volume.capBytes,
              });
            }
            const [unpack, pack] = yield* archiveJobs;
            const room = { bytes: 10, blockBytes: 4096 };
            assert.deepInclude(unpack?.input, {
              volume: "/v",
              archive: "huge.zip",
              into: "",
              shared: false,
            });
            assert.deepInclude(unpack?.input.room, room);
            assert.strictEqual(
              unpack?.input.room?.inodes,
              ProjectQuota.inodeCapOf(volume.capBytes) - 5,
            );
            assert.match(unpack?.input.staging ?? "", /^\.alloco-extract-op_/u);
            assert.deepInclude(pack?.input, {
              volume: "/v",
              source: "world",
              archive: "world.tar.gz",
              format: "tar.gz",
              maxBytes: 10,
            });
            const bodies = yield* archiveBodies;
            assert.deepStrictEqual(
              Arr.map(bodies, ({ body }) => [
                body.Entrypoint,
                body.HostConfig.Mounts?.[0]?.ReadOnly,
                body.User,
              ]),
              Arr.makeBy(2, () => [[...AllocoWorker.WORKER_ENTRYPOINT], false, "1000:1000"]),
            );
          }),
        { softQuota },
      ),
  );

  it.effect(
    "holds the volume lock across an archive's measurement and its worker, draining direct writes",
    () =>
      onNode(
        ({ admin, unit, volume, directory, beforeWorker }) =>
          Effect.gen(function* () {
            const files = yield* TestFiles.settling;
            const host = yield* FakeHostControl;
            const rivalRefusals = yield* Ref.make<ReadonlyArray<string>>([]);
            yield* Ref.set(beforeWorker, (command) =>
              command[0] === "extract"
                ? Effect.gen(function* () {
                    const write = yield* Effect.match(
                      files.writeFile(admin, unit, "/data/rival.txt", encoder.encode("nope")),
                      { onFailure: (error) => error._tag, onSuccess: () => "ok" },
                    );
                    const remove = yield* Effect.match(files.remove(admin, unit, "/data/a"), {
                      onFailure: (error) => error._tag,
                      onSuccess: () => "ok",
                    });
                    yield* Ref.set(rivalRefusals, [write, remove]);
                  })
                : Effect.void,
            );
            yield* files.extractArchive(admin, unit, "/data/pack.zip", "/data", true);
            const refusals = yield* Ref.get(rivalRefusals);
            assert.deepStrictEqual(refusals, ["OperationBusy", "OperationBusy"]);

            // An in-flight direct write finishes before the locked archive measures usage.
            yield* Ref.set(beforeWorker, noopHook);
            const writing = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            yield* host.interceptOnce(
              "writeFileAt",
              `${directory}/grow.bin`,
              Effect.andThen(Deferred.succeed(writing, undefined), Deferred.await(release)).pipe(
                Effect.andThen(
                  host.setUsage(directory, { bytesUsed: volume.capBytes - 10, inodesUsed: 5 }),
                ),
              ),
            );
            const direct = yield* Effect.forkDetach(
              files.writeFile(admin, unit, "/data/grow.bin", encoder.encode("fill")),
            );
            yield* Deferred.await(writing);
            const extractFiber = yield* files
              .extractArchive(admin, unit, "/data/pack.zip", "/data", true)
              .pipe(Effect.forkDetach);
            yield* Effect.yieldNow;
            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(direct);
            yield* Fiber.join(extractFiber);
            const jobs = yield* archiveJobs;
            assert.strictEqual(jobs.length, 2);
            assert.strictEqual(jobs[1]?.input.room?.bytes, 10);
          }),
        { softQuota: true },
      ),
  );

  it.effect("answers an archive repeated while it runs with its operation, starting none", () =>
    onNode(({ admin, unit, beforeWorker }) =>
      Effect.gen(function* () {
        const files = yield* Files.Files;
        const operationRunner = yield* OperationRunner;
        const extract = files.extractArchive(admin, unit, "/data/pack.zip", "/data", true);
        const repeats = yield* Ref.make<ReadonlyArray<string>>([]);
        yield* Ref.set(beforeWorker, () =>
          Effect.gen(function* () {
            const again = yield* Effect.orDie(extract);
            const other = yield* Effect.match(
              files.extractArchive(admin, unit, "/data/pack.zip", "/data", false),
              { onFailure: (error) => error._tag, onSuccess: () => "started" },
            );
            yield* Ref.set(repeats, [again, other]);
          }),
        );
        const first = yield* extract;
        yield* Effect.orDie(operationRunner.awaitOperation(first));
        const repeated = yield* Ref.get(repeats);
        assert.deepStrictEqual(repeated, [first, "OperationBusy"]);
        assert.strictEqual((yield* archiveJobs).length, 1);

        // Once it ended, the same request is a new operation.
        yield* Ref.set(beforeWorker, noopHook);
        const later = yield* extract;
        assert.notStrictEqual(later, first);
      }),
    ),
  );

  it.effect("ends an archive job past its deadline as the caller's answer, its locks let go", () =>
    onNode(({ admin, unit, volume, beforeWorker }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const engine = yield* Engine;
        const commits = yield* CommitCoordinator;
        const server = yield* engine.createContainer({
          name: objectName("test", unit),
          kind: "server",
          labels: { [Label.unit]: unit },
          image: WORKER,
          user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
          resources: { cpuMillis: 1000, memoryBytes: 512 * MiB },
          network: { mode: "none" },
          mounts: [mountOf(volume.id)],
        });
        yield* engine.startContainer(server);
        yield* commits.commit(
          SqlClient.SqlClient.use((sql) =>
            Effect.as(sql`UPDATE unit SET applied_container_id = ${server} WHERE id = ${unit}`, {
              result: undefined,
            }),
          ),
        );
        const entered = yield* Deferred.make<void>();
        yield* Ref.set(beforeWorker, (command) =>
          command[0] === "extract"
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.void,
        );
        const job = yield* Effect.forkChild(
          files.extractArchive(admin, unit, "/data/pack.zip", "/data", true),
        );
        yield* Deferred.await(entered);
        yield* TestClock.adjust("2 hours");
        const ended = yield* Fiber.join(job).pipe(Effect.flip);
        assert.include(ended.message, "deadline");
        const after = yield* engine.inspectContainer(server);
        assert.isTrue(after.state.running && !after.state.paused);
        const held = yield* (yield* ReadDb).read(
          SqlClient.SqlClient.use((sql) => sql`SELECT count(*) AS n FROM operation_lock`.values),
        );
        assert.deepStrictEqual(held, [[0]]);
      }),
    ),
  );

  it.effect(
    "runs Files jobs beside a container that only reads the volume, as a monitor does",
    () =>
      onNode(({ admin, unit }) =>
        Effect.gen(function* () {
          const files = yield* TestFiles.settling;
          const control = yield* FakeEngineControl;
          yield* control.plantForeignContainer(
            "node-exporter",
            {},
            {
              mounts: [{ type: "folder", source: "/", target: "/host", readOnly: true }],
            },
          );
          yield* files.extractArchive(admin, unit, "/data/pack.zip", "/data", true);
          const archives = yield* archiveBodies;
          assert.lengthOf(archives, 1);
        }),
      ),
  );

  it.effect("runs no Files job while a container alloco does not own mounts the volume", () =>
    onNode(({ admin, unit, directory }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const control = yield* FakeEngineControl;
        yield* control.plantForeignContainer(
          "backup-agent",
          {},
          {
            mounts: [{ type: "folder", source: directory, target: "/srv", readOnly: false }],
          },
        );
        yield* Effect.flip(files.extractArchive(admin, unit, "/data/pack.zip", "/data", true));
        yield* Effect.flip(files.rename(admin, unit, "/data/a", "/data/b"));
        // The caller hears only that it has no result; the operation says why, and lets go.
        const ended = yield* (yield* ReadDb).read(
          SqlClient.SqlClient.use(
            (sql) => sql`SELECT state, error FROM operation ORDER BY created_at, id`.values,
          ),
        );
        const blocked = Arr.filter(ended, (row) => String(row[1]).includes("backup-agent"));
        assert.deepStrictEqual(
          Arr.map(blocked, (row) => row[0]),
          ["failed", "failed"],
        );
        const held = yield* (yield* ReadDb).read(
          SqlClient.SqlClient.use((sql) => sql`SELECT count(*) AS n FROM operation_lock`.values),
        );
        assert.deepStrictEqual(held, [[0]]);
        const archives = yield* archiveBodies;
        assert.deepStrictEqual(archives, []);
      }),
    ),
  );

  it.effect("runs archive jobs beside the volume's running servers, never pausing them", () =>
    onNode(({ admin, unit, volume, behaviour, beforeWorker }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const engine = yield* Engine;
        const commits = yield* CommitCoordinator;
        const server = yield* engine.createContainer({
          name: objectName("test", unit),
          kind: "server",
          labels: { [Label.unit]: unit },
          image: WORKER,
          user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
          resources: { cpuMillis: 1000, memoryBytes: 512 * MiB },
          network: { mode: "none" },
          mounts: [mountOf(volume.id)],
        });
        yield* engine.startContainer(server);
        yield* commits.commit(
          SqlClient.SqlClient.use((sql) =>
            Effect.as(sql`UPDATE unit SET applied_container_id = ${server} WHERE id = ${unit}`, {
              result: undefined,
            }),
          ),
        );
        const seen = yield* Ref.make<ReadonlyArray<string>>([]);
        yield* Ref.set(beforeWorker, (command) =>
          Effect.flatMap(engine.inspectContainer(server), (found) =>
            Ref.update(
              seen,
              Arr.append(`${command[0]}:${found.state.paused ? "paused" : "running"}`),
            ),
          ).pipe(Effect.orDie),
        );
        yield* files.extractArchive(admin, unit, "/data/pack.zip", "/data", true);
        yield* Ref.set(behaviour, () => ({ exitCode: 137, logs: "killed\n" }));
        const killed = yield* Effect.flip(
          files.compressArchive(admin, unit, "/data/world", "/data/world.zip", true),
        );
        assert.deepInclude(killed, { _tag: "FilesHelperFailed", exitCode: 137 });
        const states = yield* Ref.get(seen);
        assert.deepStrictEqual(states, ["extract:running", "compress:running"]);
        const after = yield* engine.inspectContainer(server);
        assert.isTrue(after.state.running && !after.state.paused);

        // A server paused by its owner stays paused: alloco never touches it.
        yield* engine.pauseContainer(server);
        yield* Ref.set(behaviour, quiet);
        yield* files.extractArchive(admin, unit, "/data/pack.zip", "/data", true);
        assert.isTrue((yield* engine.inspectContainer(server)).state.paused);
      }),
    ),
  );

  it.effect(
    "locks writer units during archive jobs so concurrent jobs on another volume of the same unit cannot collide",
    () =>
      onNode(({ admin, unit, volume, beforeWorker }) =>
        Effect.gen(function* () {
          const files = yield* TestFiles.settling;
          const engine = yield* Engine;
          const commits = yield* CommitCoordinator;
          const volumes = yield* Volumes.Volumes;
          const operationRunner = yield* OperationRunner;
          const extra = yield* volumes.create(admin, volume.projectId, {
            name: "extra",
            capBytes: 64 * MiB,
            ownerUid: 1000,
            ownerGid: 1000,
          });
          const preparedExtra = yield* VolumeProvisioner.prepare(admin, extra, {
            workerImage: WORKER,
          });
          yield* operationRunner.awaitOperation(preparedExtra);
          yield* commits.commit(
            Effect.map(
              VolumeMounts.attachMount({
                unitId: unit,
                volumeId: extra.id,
                target: "/extra",
                readOnly: false,
                user: { uid: 1000, gid: 1000 },
                shareGroupGid: null,
              }),
              (result) => ({ result }),
            ),
          );
          const server = yield* engine.createContainer({
            name: objectName("test", unit),
            kind: "server",
            labels: { [Label.unit]: unit },
            image: WORKER,
            user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
            resources: { cpuMillis: 1000, memoryBytes: 512 * MiB },
            network: { mode: "none" },
            mounts: [mountOf(volume.id), mountOf(extra.id, "/extra")],
          });
          yield* engine.startContainer(server);
          yield* commits.commit(
            SqlClient.SqlClient.use((sql) =>
              Effect.as(sql`UPDATE unit SET applied_container_id = ${server} WHERE id = ${unit}`, {
                result: undefined,
              }),
            ),
          );
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          yield* Ref.set(beforeWorker, (command) =>
            command[0] === "extract"
              ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void,
          );
          const first = yield* Effect.forkChild(
            files.extractArchive(admin, unit, "/data/pack.zip", "/data", true),
          );
          yield* Deferred.await(entered);
          assert.isFalse((yield* engine.inspectContainer(server)).state.paused);
          const busy = yield* Effect.flip(
            files.extractArchive(admin, unit, "/extra/pack.zip", "/extra", true),
          );
          assert.deepInclude(busy, { _tag: "OperationBusy", locks: [Locks.unitLock(unit)] });
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(first);
          const after = yield* engine.inspectContainer(server);
          assert.isTrue(after.state.running && !after.state.paused);
        }),
      ),
  );

  it.effect("packs in the format the archive's name asks for, over what it replaces", () =>
    onNode(
      ({ admin, unit, volume, directory, behaviour }) =>
        Effect.gen(function* () {
          const files = yield* TestFiles.settling;
          const host = yield* FakeHostControl;
          const used = 1024 * 1024;
          yield* host.setUsage(directory, { bytesUsed: used, inodesUsed: 5 });
          yield* Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directory));
          yield* files.writeFile(admin, unit, "/data/world.TAR", encoder.encode("old archive"));
          yield* files.compressArchive(admin, unit, "/data/world", "/data/world.TAR", true);
          const [pack] = yield* archiveJobs;
          assert.deepInclude(pack?.input, { format: "tar", maxBytes: volume.capBytes - used + 11 });

          for (const name of ["world.rar", "world.tar.bz2"]) {
            const unsupported = yield* Effect.flip(
              files.compressArchive(admin, unit, "/data/world", `/data/${name}`, true),
            );
            assert.deepInclude(unsupported, {
              _tag: "FilesPathRefused",
              path: `/data/${name}`,
              reason: "archives are packed as .tar.gz, .tar.xz, .tar.zst, .zip, .tar",
            });
          }

          const said = yield* TestWorker.resultLine({
            status: "refused",
            detail: "world cannot be read",
          });
          yield* Ref.set(behaviour, () => ({ exitCode: 2, logs: said }));
          const refused = yield* Effect.flip(
            files.compressArchive(admin, unit, "/data/world", "/data/world.zip", true),
          );
          assert.deepInclude(refused, {
            _tag: "FilesPathRefused",
            path: "/data/world",
            reason: "world cannot be read",
          });
          yield* Ref.set(behaviour, () => ({ exitCode: 137, logs: "killed\n" }));
          const killed = yield* Effect.flip(
            files.compressArchive(admin, unit, "/data/world", "/data/world.zip", true),
          );
          assert.deepInclude(killed, { _tag: "FilesHelperFailed", exitCode: 137 });

          // A symlink at the archive's path is refused before any worker runs.
          const before = (yield* archiveJobs).length;
          yield* host.addSymlink(`${directory}/link.tar`, "/etc/passwd");
          const symlinked = yield* Effect.flip(
            files.compressArchive(admin, unit, "/data/world", "/data/link.tar", true),
          );
          assert.strictEqual(symlinked._tag, "FilesPathRefused");
          assert.include(symlinked.message, "/data/link.tar");
          assert.notInclude(symlinked.message, directory);
          assert.strictEqual((yield* archiveJobs).length, before);
        }),
      { softQuota: true },
    ),
  );

  it.effect.each([
    ["without quotas", true],
    ["with quotas", false],
  ] as const)("reserves staging room for every live upload of a volume %s", ([, softQuota]) =>
    onNode(
      ({ admin, unit, volume, directory }) =>
        Effect.gen(function* () {
          const files = yield* TestFiles.settling;
          const host = yield* FakeHostControl;
          yield* host.setUsage(directory, { bytesUsed: volume.capBytes - 10, inodesUsed: 5 });
          yield* Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directory));
          const results = yield* Effect.forEach(
            ["/data/a.bin", "/data/b.bin", "/data/c.bin"],
            (path) =>
              Effect.match(files.createUpload(admin, unit, path, 5), {
                onFailure: (error) => error._tag,
                onSuccess: () => "ok",
              }),
            { concurrency: "unbounded" },
          );
          assert.deepStrictEqual(Arr.sort(results, Str.Order), ["FilesOverDiskLimit", "ok", "ok"]);
        }),
      { softQuota },
    ),
  );

  it.effect("keeps room pending uploads reserved from saves and other uploads, not their own", () =>
    onNode(
      ({ admin, unit, volume, directory }) =>
        Effect.gen(function* () {
          const files = yield* TestFiles.settling;
          const host = yield* FakeHostControl;
          const usedAt = (bytesUsed: number) =>
            Effect.andThen(
              host.setUsage(directory, { bytesUsed, inodesUsed: 5 }),
              Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directory)),
            );
          const outcome = <A, E extends { readonly _tag: string }, R>(
            effect: Effect.Effect<A, E, R>,
          ) => Effect.match(effect, { onFailure: TestFiles.endedWith, onSuccess: () => "ok" });
          yield* usedAt(volume.capBytes - 100);
          const big = yield* files.createUpload(admin, unit, "/data/big.bin", 60);
          const small = yield* files.createUpload(admin, unit, "/data/small.bin", 40);

          const crowded = yield* outcome(
            files.writeFile(admin, unit, "/data/save.bin", new Uint8Array(1)),
          );
          assert.strictEqual(crowded, "FilesOverDiskLimit");
          const saved = yield* host.entry(`${directory}/save.bin`);
          assert.isUndefined(saved);

          yield* files.appendChunk(admin, big.id, 0, new Uint8Array(60));
          yield* files.appendChunk(admin, small.id, 0, new Uint8Array(40));
          // The unit itself writes 20 bytes: the big upload no longer fits beside the small one.
          yield* usedAt(volume.capBytes - 80);
          const squeezed = yield* outcome(files.completeUpload(admin, big.id));
          assert.strictEqual(squeezed, "disk_limit_exceeded");

          // Alone, the small one fills the volume exactly: its own reservation counts once.
          yield* files.abortUpload(admin, big.id);
          yield* usedAt(volume.capBytes - 40);
          yield* files.completeUpload(admin, small.id);
          const landed = yield* host.entry(`${directory}/small.bin`);
          assert.strictEqual(landed?.type === "file" ? landed.content.length : -1, 40);
        }),
      { softQuota: true },
    ),
  );

  it.effect("serializes upload reservation creation against concurrent saves", () =>
    onNode(
      ({ admin, unit, volume, directory }) =>
        Effect.gen(function* () {
          const files = yield* TestFiles.settling;
          const host = yield* FakeHostControl;
          const used = volume.capBytes - 100;
          yield* host.setUsage(directory, { bytesUsed: used, inodesUsed: 5 });
          yield* Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directory));
          const writing = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          yield* host.interceptOnce(
            "writeFileAt",
            `${directory}/save.bin`,
            Effect.andThen(Deferred.succeed(writing, undefined), Deferred.await(release)).pipe(
              Effect.andThen(host.setUsage(directory, { bytesUsed: used + 60, inodesUsed: 6 })),
            ),
          );
          const save = yield* Effect.forkDetach(
            files.writeFile(admin, unit, "/data/save.bin", new Uint8Array(60)),
          );
          yield* Deferred.await(writing);
          const reserve = yield* Effect.forkDetach(
            Effect.match(files.createUpload(admin, unit, "/data/up.bin", 60), {
              onFailure: (error) => error._tag,
              onSuccess: () => "ok",
            }),
          );
          yield* Effect.repeat(Effect.yieldNow, { times: 10 });
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(save);
          const reserved = yield* Fiber.join(reserve);
          assert.strictEqual(reserved, "FilesOverDiskLimit");
          const rows = yield* TestAccess.select`SELECT id FROM upload`;
          assert.deepStrictEqual(rows, []);
        }),
      { softQuota: true },
    ),
  );

  it.effect(
    "retires an upload's reservation before releasing the serial write lock to another completion",
    () =>
      onNode(
        ({ admin, unit, volume, directory }) =>
          Effect.gen(function* () {
            const files = yield* TestFiles.settling;
            const host = yield* FakeHostControl;
            const used = volume.capBytes - 100;
            yield* host.setUsage(directory, { bytesUsed: used, inodesUsed: 5 });
            yield* Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directory));
            const first = yield* files.createUpload(admin, unit, "/data/first.bin", 60);
            const second = yield* files.createUpload(admin, unit, "/data/second.bin", 40);
            yield* files.appendChunk(admin, first.id, 0, new Uint8Array(60).fill(1));
            yield* files.appendChunk(admin, second.id, 0, new Uint8Array(40).fill(2));

            const rival = yield* Deferred.make<Fiber.Fiber<string>>();
            yield* host.interceptOnce(
              "readFile",
              `${VOLUMES}/.uploads/${first.id}/part-0`,
              Effect.gen(function* () {
                // First's bytes land on disk while second queues on the same volume's serial lock.
                yield* host.setUsage(directory, { bytesUsed: used + 60, inodesUsed: 6 });
                const fiber = yield* Effect.forkDetach(
                  Effect.match(files.completeUpload(admin, second.id), {
                    onFailure: (error) => error._tag,
                    onSuccess: () => "ok",
                  }).pipe(LockOrder.detached),
                );
                yield* Deferred.succeed(rival, fiber);
                yield* Effect.repeat(Effect.yieldNow, { times: 10 });
              }),
            );
            yield* files.completeUpload(admin, first.id);
            const secondOutcome = yield* Effect.flatMap(Deferred.await(rival), Fiber.join);
            assert.strictEqual(secondOutcome, "ok");
            const landedFirst = yield* host.entry(`${directory}/first.bin`);
            const landedSecond = yield* host.entry(`${directory}/second.bin`);
            assert.strictEqual(landedFirst?.type === "file" ? landedFirst.content.length : -1, 60);
            assert.strictEqual(
              landedSecond?.type === "file" ? landedSecond.content.length : -1,
              40,
            );
          }),
        { softQuota: true },
      ),
  );

  it.effect("prunes uploads idle for 24 hours", () =>
    onNode(({ admin, unit }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const idle = yield* files.createUpload(admin, unit, "/data/idle.bin", 10);
        yield* TestClock.adjust("23 hours");
        const kept = yield* files.pruneExpiredUploads;
        const fresh = yield* files.createUpload(admin, unit, "/data/fresh.bin", 10);
        yield* TestClock.adjust("2 hours");
        const pruned = yield* files.pruneExpiredUploads;
        assert.deepStrictEqual([kept, pruned], [[], [idle.id]]);
        const late = yield* TestAccess.refusal(
          files.appendChunk(admin, idle.id, 0, new Uint8Array(10)),
        );
        assert.strictEqual(late, "NotFound");
        yield* files.appendChunk(admin, fresh.id, 0, new Uint8Array(10));
      }),
    ),
  );

  it.effect("lists through the host's pinned descriptors, never through an operation", () =>
    onNode(({ admin, unit, directory }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        yield* host.addDirectory(`${directory}/world`);
        yield* host.addDirectory(`${directory}/world/region`);
        yield* host.addFile(`${directory}/world/level.dat`, new Uint8Array(12));
        yield* host.addFile(`${directory}/world/two\nlines.txt`, new Uint8Array(3));
        yield* host.addSymlink(`${directory}/world/escape`, "/etc");
        const listing = yield* files.listDir(admin, unit, "/data/world");
        assert.deepStrictEqual(
          Arr.map(listing.entries, (entry) => [entry.name, entry.type, entry.size]),
          [
            ["escape", "symlink", 4],
            ["level.dat", "file", 12],
            ["region", "directory", 0],
            ["two\nlines.txt", "file", 3],
          ],
        );
        assert.strictEqual(listing.truncated, false);
        assert.strictEqual(listing.entries[1]?.mode, FileMode.fromStat(0o644));

        yield* host.addDirectory(`${directory}/crowd`);
        yield* Effect.forEach(
          Arr.range(0, 1000),
          (index) => host.addFile(`${directory}/crowd/f${String(index).padStart(4, "0")}`),
          { concurrency: 1, discard: true },
        );
        const crowd = yield* files.listDir(admin, unit, "/data/crowd");
        assert.deepStrictEqual([crowd.entries.length, crowd.truncated], [1000, true]);
        assert.strictEqual(crowd.entries[0]?.name, "f0000");

        const root = yield* files.listDir(admin, unit, "/data");
        assert.isTrue(Arr.some(root.entries, (entry) => entry.name === "world"));
        const refusals = yield* Effect.forEach(
          ["/data/nope", "/data/world/level.dat", "/data/world/escape"],
          (path) => TestAccess.refusal(files.listDir(admin, unit, path)),
          { concurrency: 1 },
        );
        assert.deepStrictEqual(refusals, ["FilesNotFound", "FilesPathRefused", "FilesPathRefused"]);
        const operations = yield* TestAccess.select`SELECT id FROM operation`;
        const before = operations.length;
        yield* files.listDir(admin, unit, "/data/world");
        const after = yield* TestAccess.select`SELECT id FROM operation`;
        assert.strictEqual(after.length, before);
        const bodies = yield* helperBodies;
        assert.deepStrictEqual(bodies, []);
      }),
    ),
  );

  it.effect("renames through a contained, offline file helper", () =>
    onNode(({ admin, unit, behaviour }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        yield* Ref.set(behaviour, () => ({
          exitCode: 2,
          logs: 'alloco-result {"status":"refused","exists":true,"detail":"b already exists"}\n',
        }));
        const taken = yield* Effect.flip(files.rename(admin, unit, "/data/a", "/data/b"));
        assert.deepInclude(taken, { _tag: "Conflict", code: "already_exists" });
        assert.strictEqual(taken.message, "/data/b already exists.");
        yield* Ref.set(behaviour, () => ({
          exitCode: 2,
          logs: 'alloco-result {"status":"refused","missing":true,"detail":"a does not exist"}\n',
        }));
        const missing = yield* Effect.flip(files.rename(admin, unit, "/data/a", "/data/b"));
        assert.deepInclude(missing, { _tag: "FilesNotFound", path: "/data/a" });
        yield* Ref.set(behaviour, () => ({
          exitCode: 1,
          logs: "node: crashed reading /v/a\n",
        }));
        const failed = yield* Effect.flip(files.rename(admin, unit, "/data/a", "/data/b"));
        assert.deepInclude(failed, {
          _tag: "FilesHelperFailed",
          detail: "node: crashed reading /data/a",
        });
        const [rename] = yield* helperBodies;
        assert.deepInclude(rename?.body, { User: "1000:1000" });
        assert.strictEqual(rename?.body.HostConfig.NetworkMode, "none");
        assert.deepStrictEqual(rename?.body.Entrypoint, [...AllocoWorker.WORKER_ENTRYPOINT]);
        assert.deepStrictEqual(rename?.body.Cmd, [
          "rename",
          '{"exclude":[],"from":"a","to":"b","volume":"/v"}',
        ]);
        assert.deepStrictEqual(
          Arr.map(rename?.body.HostConfig.Mounts ?? [], (mount) => [mount.Target, mount.ReadOnly]),
          [["/v", false]],
        );
      }),
    ),
  );

  it.effect("lets one of two saves that fit alone but not together land without quotas", () =>
    onNode(
      ({ admin, unit, volume, directory }) =>
        Effect.gen(function* () {
          const files = yield* TestFiles.settling;
          const host = yield* FakeHostControl;
          const used = volume.capBytes - 100;
          yield* host.setUsage(directory, { bytesUsed: used, inodesUsed: 5 });
          yield* Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directory));
          // Each save lands what it measured only after yielding: unserialized, both would pass.
          const landsAfterYielding = (path: string) =>
            host.interceptOnce(
              "writeFileAt",
              `${directory}/${path}`,
              Effect.andThen(
                Effect.repeat(Effect.yieldNow, { times: 10 }),
                host.setUsage(directory, { bytesUsed: used + 60, inodesUsed: 6 }),
              ),
            );
          yield* landsAfterYielding("a.bin");
          yield* landsAfterYielding("b.bin");
          const results = yield* Effect.all(
            Arr.map(["/data/a.bin", "/data/b.bin"], (path) =>
              Effect.match(files.writeFile(admin, unit, path, new Uint8Array(60)), {
                onFailure: (error) => error._tag,
                onSuccess: () => "ok",
              }),
            ),
            { concurrency: "unbounded" },
          );
          assert.deepStrictEqual(Arr.sort(results, Str.Order), ["FilesOverDiskLimit", "ok"]);
        }),
      { softQuota: true },
    ),
  );

  it.effect("serializes saves into a hard-quota volume too, so two cannot share its room", () =>
    onNode(({ admin, unit, volume, directory }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        assert.strictEqual(volume.allocation?.preparation.quota, "hard");
        const used = volume.capBytes - 100;
        yield* host.setUsage(directory, { bytesUsed: used, inodesUsed: 5 });
        yield* Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directory));
        // alloco writes as root, which the kernel's quota may let past the cap: the check holds.
        const landsAfterYielding = (path: string) =>
          host.interceptOnce(
            "writeFileAt",
            `${directory}/${path}`,
            Effect.andThen(
              Effect.repeat(Effect.yieldNow, { times: 10 }),
              host.setUsage(directory, { bytesUsed: used + 60, inodesUsed: 6 }),
            ),
          );
        yield* landsAfterYielding("a.bin");
        yield* landsAfterYielding("b.bin");
        const results = yield* Effect.all(
          Arr.map(["/data/a.bin", "/data/b.bin"], (path) =>
            Effect.match(files.writeFile(admin, unit, path, new Uint8Array(60)), {
              onFailure: (error) => error._tag,
              onSuccess: () => "ok",
            }),
          ),
          { concurrency: "unbounded" },
        );
        assert.deepStrictEqual(Arr.sort(results, Str.Order), ["FilesOverDiskLimit", "ok"]);
      }),
    ),
  );

  it.effect("lets a session allowance cover the path it was asked for and no other", () =>
    onNode(({ admin, org, unit }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const tokens = yield* Tokens;
        const agent = yield* TestAccess.agent(admin, [
          { scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID },
        ]);
        const save = (path: string, content: string) =>
          files.writeFile(agent, unit, path, encoder.encode(content));
        const asked = yield* Effect.flip(save("/data/motd.txt", "motd-1"));
        if (!isApprovalRequired(asked)) return yield* Effect.die("expected an approval request");
        const { value: requests } = yield* tokens.requests(admin);
        yield* tokens.decide(admin, asked.requestId, "allow_session");
        yield* save("/data/motd.txt", "motd-1");
        yield* save("/data/motd.txt", "motd-2");
        const elsewhere = yield* TestAccess.refusal(save("/data/server.properties", "props-1"));
        const deleting = yield* TestAccess.refusal(files.remove(agent, unit, "/data/motd.txt"));
        const uploading = yield* TestAccess.refusal(
          files.createUpload(agent, unit, "/data/motd.txt", 10),
        );

        assert.deepStrictEqual(
          Arr.map(requests, (request) => request.constraints),
          [{ op: "write", path: "/data/motd.txt" }],
          "the owner sees the operation and path they allow",
        );
        assert.strictEqual(elsewhere, "ApprovalRequired", "another path asks again");
        assert.strictEqual(deleting, "ApprovalRequired", "a delete cannot reuse a save allowance");
        assert.strictEqual(
          uploading,
          "ApprovalRequired",
          "an upload cannot reuse a save allowance",
        );
      }),
    ),
  );

  it.effect("rechecks a queued write under the volume lock after its token is revoked", () =>
    onNode(({ admin, org, unit, directory }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const tokens = yield* Tokens;
        const host = yield* FakeHostControl;
        const agent = yield* TestAccess.agent(admin, [
          { scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID },
        ]);
        const asked = yield* Effect.flip(
          files.writeFile(agent, unit, "/data/queued.txt", encoder.encode("v1")),
        );
        if (!isApprovalRequired(asked)) return yield* Effect.die("expected an approval request");
        yield* tokens.decide(admin, asked.requestId, "allow_session");

        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* host.interceptOnce(
          "writeFileAt",
          `${directory}/blocker.txt`,
          Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(release)),
        );
        const blocker = yield* Effect.forkChild(
          files.writeFile(admin, unit, "/data/blocker.txt", encoder.encode("hold")),
        );
        yield* Deferred.await(entered);

        const queued = yield* files
          .writeFile(agent, unit, "/data/queued.txt", encoder.encode("after-revoke"))
          .pipe(TestAccess.refusal, Effect.forkChild);
        yield* Effect.yieldNow;
        yield* tokens.revoke(admin, agent.id);
        yield* Deferred.succeed(release, undefined);

        yield* Fiber.join(blocker);
        const result = yield* Fiber.join(queued);
        const landed = yield* host.entry(`${directory}/queued.txt`);
        assert.strictEqual(result, "Unauthenticated");
        assert.isUndefined(landed);
      }),
    ),
  );

  it.effect("lands a change that did not land the first time on its retry", () =>
    onNode(
      ({ admin, unit, volume, directory }) =>
        Effect.gen(function* () {
          const files = yield* TestFiles.settling;
          const host = yield* FakeHostControl;
          yield* host.setUsage(directory, { bytesUsed: volume.capBytes - 10, inodesUsed: 5 });
          yield* Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directory));
          const full = yield* TestAccess.refusal(
            files.writeFile(admin, unit, "/data/big.bin", new Uint8Array(100)),
          );
          assert.strictEqual(full, "FilesOverDiskLimit");
          yield* host.setUsage(directory, { bytesUsed: 0, inodesUsed: 5 });
          yield* Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directory));
          yield* files.writeFile(admin, unit, "/data/big.bin", new Uint8Array(100));
          const landed = yield* host.entry(`${directory}/big.bin`);
          assert.strictEqual(landed?.type === "file" ? landed.content.length : -1, 100);
        }),
      { softQuota: true },
    ),
  );

  it.effect("runs an approved change once, for exactly the bytes and paths approved", () =>
    onNode(({ admin, org, unit, directory }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const tokens = yield* Tokens;
        const host = yield* FakeHostControl;
        const agent = yield* TestAccess.agent(admin, [
          { scope: Access.orgScope(org), roleId: Access.VIEWER_ROLE_ID },
        ]);
        const approve = Effect.fn("approve")(function* <A, E, R>(call: Effect.Effect<A, E, R>) {
          const asked = yield* Effect.flip(call);
          if (!isApprovalRequired(asked)) return yield* Effect.die("expected an approval request");
          yield* tokens.decide(admin, asked.requestId, "allow_once");
          return { approval: asked.requestId };
        });
        const save = (content: string, options?: RunOptions) =>
          files.writeFile(agent, unit, "/data/agent.txt", encoder.encode(content), options);
        const saving = yield* approve(save("approved"));
        const swapped = yield* TestAccess.refusal(save("swapped", saving));
        assert.strictEqual(swapped, "Forbidden");
        yield* save("approved", saving);
        const landed = yield* host.entry(`${directory}/agent.txt`);
        assert.strictEqual(
          landed?.type === "file" ? decoder.decode(landed.content) : "",
          "approved",
        );
        const spent = yield* TestAccess.refusal(save("approved", saving));
        assert.strictEqual(spent, "Forbidden");
        const fresh = yield* TestAccess.refusal(save("approved"));
        assert.strictEqual(fresh, "ApprovalRequired");

        const before = yield* TestAccess.select`SELECT id FROM operation`;
        const rename = (to: string, options?: RunOptions) =>
          files.rename(agent, unit, "/data/agent.txt", to, options);
        const renaming = yield* approve(rename("/data/renamed.txt"));
        const elsewhere = yield* TestAccess.refusal(rename("/data/elsewhere.txt", renaming));
        assert.strictEqual(elsewhere, "Forbidden");
        yield* rename("/data/renamed.txt", renaming);
        const removing = yield* approve(files.remove(agent, unit, "/data/renamed.txt"));
        yield* files.remove(agent, unit, "/data/renamed.txt", removing);
        const after = yield* TestAccess.select`SELECT id FROM operation`;
        assert.strictEqual(after.length - before.length, 2);
      }),
    ),
  );

  it.effect("keeps stuck uploads until parts are gone and prunes day-old orphans around them", () =>
    onNode(({ admin, unit }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        const upload = yield* files.createUpload(admin, unit, "/data/stuck.bin", 10);
        const staging = `${VOLUMES}/.uploads/${upload.id}`;
        const swapped = Effect.andThen(host.removeEntry(staging), host.addSymlink(staging, "/etc"));
        yield* host.interceptOnce("removeTree", staging, swapped);
        const refused = yield* TestAccess.refusal(files.abortUpload(admin, upload.id));
        assert.strictEqual(refused, "SymlinkRefused");
        const orphan = yield* Ids.make("upl");
        const stuckOrphan = yield* Ids.make("upl");
        yield* host.addDirectory(`${VOLUMES}/.uploads/${orphan}`);
        yield* host.addDirectory(`${VOLUMES}/.uploads/${stuckOrphan}`);
        const stuckOrphanPath = `${VOLUMES}/.uploads/${stuckOrphan}`;
        yield* host.interceptOnce(
          "removeTree",
          stuckOrphanPath,
          Effect.andThen(
            host.removeEntry(stuckOrphanPath),
            host.addSymlink(stuckOrphanPath, "/etc"),
          ),
        );
        yield* TestClock.adjust("23 hours");
        const earlyPruned = yield* files.pruneExpiredUploads;
        assert.deepStrictEqual(earlyPruned, []);
        const live = yield* files.createUpload(admin, unit, "/data/live.bin", 10);
        yield* TestClock.adjust("2 hours");
        // Day-old unrecorded orphan goes; stuck recorded upload, stuck orphan, and live upload stay.
        const firstPruned = yield* files.pruneExpiredUploads;
        assert.deepStrictEqual(firstPruned, [orphan]);
        const remaining = yield* TestAccess.select`SELECT id FROM upload ORDER BY id`;
        assert.deepStrictEqual(
          remaining,
          [upload.id, live.id].toSorted().map((id) => [id]),
        );
        const stuckEntry = yield* host.entry(stuckOrphanPath);
        assert.strictEqual(stuckEntry?.type, "symlink");
        yield* host.removeEntry(staging);
        const secondPruned = yield* files.pruneExpiredUploads;
        assert.deepStrictEqual(secondPruned, [upload.id]);
        const afterUnstuck = yield* TestAccess.select`SELECT id FROM upload`;
        assert.deepStrictEqual(afterUnstuck, [[live.id]]);
      }),
    ),
  );

  it.effect("never replays success to a duplicate whose first attempt failed on the host", () =>
    onNode(({ admin, unit, directory }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        yield* files.mkdir(admin, unit, "/data/dir");
        // The parent turns into a symlink just as the first save lands: nothing may land after.
        yield* host.interceptOnce(
          "writeFileAt",
          `${directory}/dir/f.txt`,
          Effect.andThen(
            host.removeEntry(`${directory}/dir`),
            host.addSymlink(`${directory}/dir`, "/etc"),
          ),
        );
        const save = Effect.match(
          files.writeFile(admin, unit, "/data/dir/f.txt", encoder.encode("x")),
          { onFailure: (error) => error._tag, onSuccess: () => "ok" },
        );
        const results = yield* Effect.all([save, save], { concurrency: "unbounded" });
        assert.deepStrictEqual(results, ["FilesPathRefused", "FilesPathRefused"]);
        const landed = yield* host.entry(`${directory}/dir/f.txt`);
        assert.isUndefined(landed);
      }),
    ),
  );

  it.effect("leaves an upload a chunk refreshed while pruning waited on it", () =>
    onNode(({ admin, unit }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        const upload = yield* files.createUpload(admin, unit, "/data/slow.bin", 5);
        const part = `${VOLUMES}/.uploads/${upload.id}/part-0`;
        yield* TestClock.adjust("23 hours");
        const pruning = yield* Deferred.make<Fiber.Fiber<ReadonlyArray<Ids.UploadId>>>();
        // The chunk is landing as the upload expires; a prune starts and waits on the upload.
        yield* host.interceptOnce(
          "writeFileAt",
          part,
          Effect.gen(function* () {
            yield* TestClock.adjust("2 hours");
            const fiber = yield* files.pruneExpiredUploads.pipe(
              Effect.orDie,
              LockOrder.detached,
              Effect.forkDetach,
            );
            yield* Deferred.succeed(pruning, fiber);
            yield* Effect.repeat(Effect.yieldNow, { times: 10 });
          }),
        );
        const after = yield* files.appendChunk(admin, upload.id, 0, encoder.encode("12345"));
        assert.strictEqual(after.offset, 5);
        const pruned = yield* Effect.flatMap(Deferred.await(pruning), Fiber.join);
        assert.deepStrictEqual(pruned, []);
        const kept = yield* host.entry(part);
        assert.strictEqual(kept?.type, "file");
        const rows = yield* TestAccess.select`SELECT id FROM upload`;
        assert.deepStrictEqual(rows, [[upload.id]]);
      }),
    ),
  );

  it.effect("keeps an upload from abort and expiry while it lands", () =>
    onNode(({ admin, unit, directory }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        const upload = yield* files.createUpload(admin, unit, "/data/late.bin", 3);
        yield* files.appendChunk(admin, upload.id, 0, encoder.encode("abc"));
        const staging = `${VOLUMES}/.uploads/${upload.id}`;
        const meanwhile = yield* Deferred.make<readonly [string, ReadonlyArray<Ids.UploadId>]>();
        // A client aborts the upload as its landing reads the first part, which then expires.
        yield* host.interceptOnce(
          "readFile",
          `${staging}/part-0`,
          Effect.gen(function* () {
            const aborted = yield* Effect.match(files.abortUpload(admin, upload.id), {
              onFailure: (error) => error._tag,
              onSuccess: () => "ok",
            });
            yield* TestClock.adjust("25 hours");
            const pruned = yield* Effect.orDie(files.pruneExpiredUploads);
            yield* Deferred.succeed(meanwhile, [aborted, pruned] as const);
          }).pipe(LockOrder.detached),
        );
        yield* files.completeUpload(admin, upload.id);
        const outcomes = yield* Deferred.await(meanwhile);
        assert.deepStrictEqual(outcomes, ["OperationBusy", []]);
        const landed = yield* host.entry(`${directory}/late.bin`);
        assert.strictEqual(landed?.type === "file" ? decoder.decode(landed.content) : "", "abc");
        const parts = yield* host.entry(staging);
        assert.isUndefined(parts);
        const rows = yield* TestAccess.select`SELECT id FROM upload`;
        assert.deepStrictEqual(rows, []);
      }),
    ),
  );

  it.effect("leaves a refused upload for another try, then lets it go", () =>
    onNode(({ admin, unit, directory }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        const upload = yield* files.createUpload(admin, unit, "/data/race.txt", 3, undefined, {
          createOnly: true,
        });
        yield* files.appendChunk(admin, upload.id, 0, encoder.encode("new"));
        yield* files.writeFile(admin, unit, "/data/race.txt", encoder.encode("old"));
        const refused = yield* Effect.flip(files.completeUpload(admin, upload.id));
        assert.strictEqual(TestFiles.endedWith(refused), "already_exists");
        yield* host.removeEntry(`${directory}/race.txt`);
        yield* files.completeUpload(admin, upload.id);
        const landed = yield* host.entry(`${directory}/race.txt`);
        assert.strictEqual(landed?.type === "file" ? decoder.decode(landed.content) : "", "new");
      }),
    ),
  );

  it.effect("finishes a completion whose last commit failed once its parts were gone", () =>
    onNode(({ admin, unit, directory }) =>
      Effect.gen(function* () {
        const files = yield* TestFiles.settling;
        const host = yield* FakeHostControl;
        const failpoints = yield* Failpoints;
        const upload = yield* files.createUpload(admin, unit, "/data/landed.bin", 3);
        yield* files.appendChunk(admin, upload.id, 0, encoder.encode("abc"));
        const staging = `${VOLUMES}/.uploads/${upload.id}`;
        yield* host.interceptOnce("removeTree", staging, failpoints.arm("beforeCommit", 1));
        const failed = yield* Effect.flip(files.completeUpload(admin, upload.id));
        assert.deepInclude(failed, { _tag: "OperationEnded", state: "failed", problem: null });
        const gone = yield* host.entry(staging);
        assert.isUndefined(gone);
        const marked =
          yield* TestAccess.select`SELECT completed_at IS NOT NULL FROM upload WHERE id = ${upload.id}`;
        assert.deepStrictEqual(marked, [[1]]);
        yield* files.completeUpload(admin, upload.id);
        const landed = yield* host.entry(`${directory}/landed.bin`);
        assert.strictEqual(landed?.type === "file" ? decoder.decode(landed.content) : "", "abc");
        const rows = yield* TestAccess.select`SELECT id FROM upload`;
        assert.deepStrictEqual(rows, []);
      }),
    ),
  );
});
