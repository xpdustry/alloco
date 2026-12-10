/**
 * Every writer alloco has into a volume, on a shared volume: what it creates must be the share
 * group's, with group write, so another server of the group (its own uid) can rewrite it.
 */
import { FileMode, type Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql";

import * as AccessLayer from "#access/AccessLayer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as TestAccess from "#access/TestAccess.ts";
import * as Registries from "#catalog/Registries.ts";
import * as CatalogVariables from "#catalog/Variables.ts";
import { FakeEngineControl } from "#engine/FakeEngine.ts";
import * as EventBus from "#events/EventBus.ts";
import * as FakeHost from "#host/FakeHost.ts";
import { FakeHostControl } from "#host/FakeHost.ts";
import { Host } from "#host/Host.ts";
import { hostGid, hostUid } from "#host/Ownership.ts";
import * as QuotaGuard from "#host/QuotaGuard.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestOps from "#ops/TestOps.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as KeyRing from "#store/KeyRing.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Secrets from "#store/Secrets.ts";
import * as TestStore from "#store/TestStore.ts";

import { reserveOf } from "./DiskRoom.ts";
import * as Files from "./Files.ts";
import * as FileSteps from "./files/WorkerSteps.ts";
import { KeyPatches } from "./KeyPatches.ts";
import { ManagedFiles } from "./ManagedFiles.ts";
import * as StorageLayer from "./StorageLayer.ts";
import * as VolumeMounts from "./VolumeMounts.ts";
import * as VolumeProvisioner from "./VolumeProvisioner.ts";
import * as VolumeRows from "./VolumeRows.ts";
import * as Volumes from "./Volumes.ts";
import { VolumeWrites } from "./VolumeWrites.ts";

const MiB = 1024 * 1024;
const VOLUMES = "/srv/alloco/volumes";
const WORKER = "alloco/alloco:1";
const SHARE = 2000;
/** The second server of the group: its own uid and group, the share group added. */
const OTHER = { uid: 2001, groups: [2001, SHARE] };
const BUILTINS = { server: "lobby", project: "games", domain: null, url: null, ports: {} };
const encoder = new TextEncoder();

const zone = (directory: string) =>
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
    Layer.provideMerge(QuotaGuard.settled(true)),
    Layer.provideMerge(StorageLayer.layer({ volumesDir: VOLUMES })),
    Layer.provideMerge(Registries.layer),
    Layer.provideMerge(QuotaGuard.layer),
    Layer.provideMerge(CatalogVariables.layer),
    Layer.provideMerge(AccessLayer.layer({ passwordHash: TestAccess.CHEAP_PASSWORD_HASH })),
    Layer.provideMerge(Secrets.layer),
    Layer.provideMerge(KeyRing.layer({ path: TestStore.keyFile(directory) })),
    Layer.provideMerge(TestStore.database(directory)),
    Layer.provideMerge(EventBus.layer()),
    Layer.provideMerge(
      TestOps.scriptedWorkers(() =>
        Effect.succeed({ exitCode: 0, logs: 'alloco-result {"status":"ok"}\n' }),
      ),
    ),
    Layer.provideMerge(FakeHost.layer),
  );

interface Scene {
  readonly admin: Principal;
  readonly volume: VolumeRows.VolumeRecord;
  readonly paper: Ids.UnitId;
  readonly lobby: Ids.UnitId;
  readonly directory: string;
}

/** A prepared 64 MiB volume of share group 2000: paper runs as its owner, lobby as uid 2001. */
const onShared = Effect.fn("onShared")(function* <A, E, R>(
  test: (scene: Scene) => Effect.Effect<A, E, R>,
) {
  const dataDir = yield* TestStore.dataDir;
  return yield* Effect.gen(function* () {
    const { admin, org } = yield* TestAccess.bootstrapped;
    const project = yield* TestAccess.project(org, "games");
    const paper = yield* TestAccess.unit(project, "paper");
    const lobby = yield* TestAccess.unit(project, "lobby");
    const commits = yield* CommitCoordinator;
    yield* commits.commit(
      SqlClient.SqlClient.use((sql) =>
        Effect.as(
          sql`UPDATE organisation SET budget_disk_bytes = ${1024 * MiB} WHERE id = ${org}`,
          { result: undefined },
        ),
      ),
    );
    const control = yield* FakeEngineControl;
    yield* control.addImage(WORKER);
    const volumes = yield* Volumes.Volumes;
    const created = yield* volumes.create(admin, project, {
      name: "shared",
      capBytes: 64 * MiB,
      ownerUid: 1000,
      ownerGid: 1000,
      shareGroupGid: SHARE,
    });
    const operationRunner = yield* OperationRunner;
    const preparing = yield* VolumeProvisioner.prepare(admin, created, { workerImage: WORKER });
    yield* operationRunner.awaitOperation(preparing);
    for (const [unitId, uid] of [
      [paper, 1000],
      [lobby, OTHER.uid],
    ] as const) {
      yield* commits.commit(
        Effect.map(
          VolumeMounts.attachMount({
            unitId,
            volumeId: created.id,
            target: "/data",
            readOnly: false,
            user: { uid, gid: uid },
            shareGroupGid: SHARE,
          }),
          (result) => ({ result }),
        ),
      );
    }
    const readDb = yield* ReadDb;
    const volume = yield* readDb.read(VolumeRows.fetchVolume(created.id));
    return yield* test({
      admin,
      volume,
      paper,
      lobby,
      directory: volume.allocation?.directory ?? "",
    });
  }).pipe(TestStore.boot(zone(dataDir)));
});

/** Whether `OTHER` may rewrite an entry as the kernel decides: by owner, else by group, else other. */
const rewritable = (entry: {
  readonly uid?: number | undefined;
  readonly gid?: number | undefined;
  readonly mode: number;
}) => {
  if (entry.uid === OTHER.uid) return (entry.mode & 0o200) !== 0;
  if (entry.gid !== undefined && OTHER.groups.includes(entry.gid))
    return (entry.mode & 0o020) !== 0;
  return (entry.mode & 0o002) !== 0;
};

const WorkerJob = Schema.Struct({ shared: Schema.optional(Schema.Boolean) });
const decodeJob = Schema.decodeUnknownEffect(Schema.fromJsonString(WorkerJob));

/** Each writer, run as an admin of paper's project, and the path it creates. */
const HOST_WRITERS: ReadonlyArray<{
  readonly writer: string;
  readonly path: string;
  readonly write: (
    scene: Scene,
  ) => Effect.Effect<void, never, Files.Files | ManagedFiles | KeyPatches | OperationRunner>;
}> = [
  {
    writer: "a Files save",
    path: "saved.txt",
    write: Effect.fn("save")(function* ({ admin, paper }) {
      const files = yield* Files.Files;
      yield* Effect.orDie(files.writeFile(admin, paper, "/data/saved.txt", encoder.encode("a")));
    }),
  },
  {
    writer: "a Files folder",
    path: "made",
    write: Effect.fn("mkdir")(function* ({ admin, paper }) {
      const files = yield* Files.Files;
      yield* Effect.orDie(files.mkdir(admin, paper, "/data/made"));
    }),
  },
  {
    writer: "an upload",
    path: "uploaded.bin",
    write: Effect.fn("upload")(function* ({ admin, paper }) {
      yield* Effect.orDie(
        Effect.gen(function* () {
          const files = yield* Files.Files;
          const upload = yield* files.createUpload(admin, paper, "/data/uploaded.bin", 4);
          yield* files.appendChunk(admin, upload.id, 0, encoder.encode("abcd"));
          const landing = yield* files.completeUpload(admin, upload.id);
          yield* Effect.flatMap(OperationRunner, (runner) => runner.awaitOperation(landing));
        }),
      );
    }),
  },
  {
    writer: "a managed file, and the folder it lands in",
    path: "config/app.conf",
    write: Effect.fn("managed")(function* ({ admin, paper }) {
      yield* Effect.orDie(
        Effect.gen(function* () {
          const managed = yield* ManagedFiles;
          yield* managed.create(admin, paper, { target: "/data/config/app.conf", content: "a" });
          yield* managed.writeIntoVolumes(paper, { builtins: BUILTINS });
        }),
      );
    }),
  },
  {
    writer: "a key patch's new file",
    path: "server.properties",
    write: Effect.fn("patch")(function* ({ admin, paper }) {
      yield* Effect.orDie(
        Effect.gen(function* () {
          const patches = yield* KeyPatches;
          yield* patches.set(admin, paper, {
            target: "/data/server.properties",
            format: "properties",
            entries: [{ key: "motd", value: "hi" }],
          });
          yield* patches.apply(paper, { builtins: BUILTINS });
        }),
      );
    }),
  },
];

layer(TestStore.platform, { buildPerTest: true })("shared volume writers", (it) => {
  it.effect.each(HOST_WRITERS)(
    "$writer leaves what another server of the share group can rewrite",
    ({ writer, path, write }) =>
      onShared((scene) =>
        Effect.gen(function* () {
          yield* write(scene);
          const host = yield* FakeHostControl;
          const segments = path.split("/");
          for (let depth = 1; depth <= segments.length; depth++) {
            const at = `${scene.directory}/${segments.slice(0, depth).join("/")}`;
            const entry = yield* host.entry(at);
            assert.isTrue(
              entry !== undefined && entry.type !== "symlink",
              `${writer} made nothing at ${at}`,
            );
            if (entry === undefined || entry.type === "symlink") return;
            assert.strictEqual(entry.gid, hostGid(SHARE), `${at} is not the share group's`);
            assert.isTrue(rewritable(entry), `uid ${OTHER.uid} cannot rewrite ${at}`);
          }
        }),
      ),
  );

  it.effect("a write over an existing file keeps its owner and mode, the group's write added", () =>
    onShared(({ admin, paper, directory }) =>
      Effect.gen(function* () {
        const host = yield* FakeHostControl;
        const files = yield* Files.Files;
        const patches = yield* KeyPatches;
        const theirs = { uid: hostUid(OTHER.uid), gid: hostGid(OTHER.uid) };
        yield* host.addFile(`${directory}/start.sh`, encoder.encode("#!/bin/sh"), {
          ...theirs,
          mode: FileMode.fromStat(0o755),
        });
        yield* host.addFile(`${directory}/up.sh`, encoder.encode("#!/bin/sh"), {
          ...theirs,
          mode: FileMode.fromStat(0o700),
        });
        yield* host.addFile(`${directory}/server.properties`, encoder.encode("motd=a\n"), {
          ...theirs,
          mode: FileMode.fromStat(0o640),
        });
        yield* files.writeFile(admin, paper, "/data/start.sh", encoder.encode("#!/bin/sh\nrun"));
        const upload = yield* files.createUpload(admin, paper, "/data/up.sh", 4);
        yield* files.appendChunk(admin, upload.id, 0, encoder.encode("abcd"));
        yield* files.completeUpload(admin, upload.id);
        yield* patches.set(admin, paper, {
          target: "/data/server.properties",
          format: "properties",
          entries: [{ key: "motd", value: "b" }],
        });
        yield* patches.apply(paper, { builtins: BUILTINS });
        for (const [path, mode] of [
          ["start.sh", 0o775],
          ["up.sh", 0o720],
          ["server.properties", 0o660],
        ] as const) {
          const entry = yield* host.entry(`${directory}/${path}`);
          assert.deepInclude(
            entry,
            { uid: theirs.uid, gid: hostGid(SHARE), mode: FileMode.fromStat(mode) },
            path,
          );
        }
      }),
    ),
  );

  it.effect("an extract and a hand-over write as the share group", () =>
    onShared(({ admin, paper }) =>
      Effect.gen(function* () {
        const files = yield* Files.Files;
        yield* files.writeFile(admin, paper, "/data/world.zip", encoder.encode("zip"));
        const extracting = yield* files.extractArchive(
          admin,
          paper,
          "/data/world.zip",
          "/data",
          true,
        );
        yield* Effect.flatMap(OperationRunner, (runner) => runner.awaitOperation(extracting));
        const control = yield* FakeEngineControl;
        const created = yield* control.created;
        const extract = Arr.findLast(created, ({ body }) => body.Cmd?.[0] === "extract");
        assert.isTrue(extract._tag === "Some", "no extract ran");
        if (extract._tag === "None") return;
        const job = yield* Effect.orDie(decodeJob(extract.value.body.Cmd?.[1] ?? ""));
        assert.strictEqual(job.shared, true);
        assert.include(extract.value.body.HostConfig.GroupAdd ?? [], String(SHARE));
        const handOver = Arr.findLast(created, ({ body }) => body.Cmd?.[0] === "chown");
        assert.strictEqual(
          handOver._tag === "Some" ? Arr.join(handOver.value.body.Cmd ?? [], " ") : "",
          `chown -R -h 1000:${SHARE} /v`,
        );
      }),
    ),
  );

  it.effect("a key patch waits for a Files save and stays within the volume's room", () =>
    onShared(({ admin, paper, volume, directory }) =>
      Effect.gen(function* () {
        const patches = yield* KeyPatches;
        const writes = yield* VolumeWrites;
        const host = yield* FakeHostControl;
        yield* patches.set(admin, paper, {
          target: "/data/server.properties",
          format: "properties",
          entries: [{ key: "motd", value: "hi" }],
        });
        // A Files save holds the volume's serial write: the patch neither reads nor writes meanwhile.
        const saving = yield* Deferred.make<void>();
        const saved = yield* Deferred.make<void>();
        const save = yield* Effect.forkChild(
          writes.serialize(
            volume.id,
            Deferred.succeed(saving, undefined).pipe(Effect.andThen(Deferred.await(saved))),
          ),
        );
        yield* Deferred.await(saving);
        const patching = yield* Effect.forkChild(patches.apply(paper, { builtins: BUILTINS }));
        yield* Effect.yieldNow;
        const during = yield* host.entry(`${directory}/server.properties`);
        assert.isUndefined(during, "the patch wrote while a save held the volume");
        yield* Deferred.succeed(saved, undefined);
        yield* Fiber.join(save);
        const applied = yield* Fiber.join(patching);
        assert.deepStrictEqual(applied.warnings, []);
        const after = yield* host.entry(`${directory}/server.properties`);
        assert.isDefined(after);

        // A full volume gets no new file: the patch warns instead.
        yield* host.removeEntry(`${directory}/server.properties`);
        yield* host.setUsage(directory, { bytesUsed: volume.capBytes, inodesUsed: 5 });
        yield* Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directory));
        const full = yield* patches.apply(paper, { builtins: BUILTINS });
        assert.lengthOf(full.warnings, 1);
        const refused = yield* host.entry(`${directory}/server.properties`);
        assert.isUndefined(refused, "the patch wrote past the volume's cap");
      }),
    ),
  );

  it.effect("an upload is refused when the node's disk has no room for its parts", () =>
    onShared(({ admin, paper }) =>
      Effect.gen(function* () {
        const host = yield* FakeHostControl;
        const files = yield* Files.Files;
        yield* host.setStorage(
          VOLUMES,
          Option.some({
            availableBytes: 12 * MiB + reserveOf(200 * 1024 * MiB),
            totalBytes: 200 * 1024 * MiB,
            blockBytes: 4096,
            availableFiles: 1_000_000,
            totalFiles: 1_000_000,
          }),
        );
        yield* files.createUpload(admin, paper, "/data/first.bin", 8 * MiB);
        // The first upload's parts are owed to the disk until they arrive.
        const refused = yield* Effect.flip(
          files.createUpload(admin, paper, "/data/second.bin", 8 * MiB),
        );
        assert.include(refused, { _tag: "Conflict", code: "node_disk_full" });
        assert.strictEqual(
          refused.message,
          "Not enough disk space for this upload: it needs 8 MiB, and only 4 MiB is usable (8 GiB free, 8 GiB reserved for the host, 8 MiB held by other operations). Free up space on the node and try again.",
        );
      }),
    ),
  );
});
