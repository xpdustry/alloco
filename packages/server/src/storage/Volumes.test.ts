import { FileMode, Ids } from "@alloco/contract";
import { canonicalJson } from "@alloco/runtime/engine/CanonicalJson.ts";
import type { Resolved } from "@alloco/runtime/engine/ContainerPolicy.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { hostGid, hostUid } from "@alloco/runtime/host/Ownership.ts";
import { inodeCapOf } from "@alloco/runtime/host/ProjectQuota.ts";
import { QuotaGuard } from "@alloco/runtime/host/QuotaGuard.ts";
import * as AllocoWorker from "@alloco/runtime/worker/AllocoWorker.ts";
import * as TestWorker from "@alloco/runtime/worker/TestWorker.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as EffectLogger from "effect/Logger";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as TestAccess from "#access/TestAccess.ts";
import * as TestOps from "#ops/TestOps.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as TestStore from "#store/TestStore.ts";

import * as TestFiles from "./TestFiles.ts";
import * as VolumeMounts from "./VolumeMounts.ts";
import { FIRST_QUOTA_PROJECT, reserveQuotaProjectsBelow } from "./VolumeQuota.ts";
import type { VolumeRecord } from "./VolumeRows.ts";
import { Volumes } from "./Volumes.ts";

const { addVolume, fetchVolume, gives, MiB, mount, onNode, prepare, refuses, setUsage, tamper } =
  TestFiles;
const IMAGE = "registry.example/postgres@sha256:abc";

const directoryOf = (volume: VolumeRecord) => volume.allocation?.directory ?? "";
const preparationOf = (id: Ids.VolumeId) =>
  Effect.map(fetchVolume(id), (volume) => volume.allocation?.preparation);
const kernelCap = (directory: string) =>
  FakeHostControl.use((host) =>
    Effect.map(host.quotaOf(directory), (quota) => (quota?.bytesCap ?? 0) / MiB),
  );
const setCap = (id: Ids.VolumeId, mib: number) =>
  tamper(
    (sql) =>
      sql`UPDATE volume SET cap_bytes = ${mib * MiB}, revision = revision + 1 WHERE id = ${id}`,
  );

/** The commands of the workers so far, each with its user, capabilities and extra groups. */
const workers = FakeEngineControl.use((control) =>
  Effect.map(control.created, (created) =>
    created
      .map(({ resolved }) => resolved)
      .filter(({ labels }) => labels[Label.kind] === "helper")
      .map(
        ({ capabilities, groups, process, user }) =>
          `${user.uid}:${user.gid} [${capabilities.join(",")}] +${groups.join(",")} ${process.cmd?.join(" ")}`,
      ),
  ),
);

/** A server whose image declares `volumes`, and which the node does not have if `isMissing`. */
const seededUnit = Effect.fn("seededUnit")(function* (
  project: Ids.ProjectId,
  volumes: ReadonlyArray<string>,
  isMissing: boolean = false,
) {
  const unit = yield* TestAccess.unit(project, "postgres");
  const spec = yield* Ids.make("spc");
  yield* tamper((sql) =>
    Effect.andThen(
      sql`
        INSERT INTO effective_spec
          (id, unit_id, image_ref, image_digest, spec_json, hash, created_at)
        VALUES (${spec}, ${unit}, ${IMAGE}, ${IMAGE}, '{}', 'app', 0)
      `,
      sql`UPDATE unit SET desired_spec_id = ${spec} WHERE id = ${unit}`,
    ),
  );
  const control = yield* FakeEngineControl;
  yield* isMissing
    ? control.missingImage(IMAGE, { volumes })
    : control.addImage(IMAGE, { volumes });
  return unit;
});

/** Workers that succeed, but for a seed, which ends as `seeds` says. */
const seeding = (seeds: Ref.Ref<TestWorker.Outcome>) => ({
  workers: TestOps.scriptedWorkers((resolved: Resolved) =>
    resolved.process.cmd?.[0] === "seed" ? Ref.get(seeds) : Effect.succeed(TestFiles.QUIET),
  ),
});
const seedEnds = Effect.fn("seedEnds")(function* (exitCode: number, result: AllocoWorker.Result) {
  return { exitCode, logs: yield* TestWorker.resultLine(result) };
});

layer(TestStore.platform, { buildPerTest: true })("Volumes", (it) => {
  it.effect("are created within the disk budget, each in a directory and quota of its own", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const { admin, project, volume } = scene;
        const volumes = yield* Volumes;
        const db = yield* addVolume(scene, "db", { capBytes: 512 * MiB });
        assert.strictEqual(db.allocation?.quotaProjectId, FIRST_QUOTA_PROJECT + 1);
        // The random part keeps it apart from a directory made before the node was rolled back.
        assert.match(directoryOf(db), new RegExp(`/${db.id}\\.val_[0-9a-z]+\\.[0-9a-z]{8}$`, "u"));
        yield* refuses(addVolume(scene, "logs", { capBytes: 512 * MiB }), {
          _tag: "VolumeBudgetExceeded",
          requestedBytes: 512 * MiB,
          availableBytes: 448 * MiB,
        });
        yield* refuses(addVolume(scene, "db"), { _tag: "Conflict", code: "name_taken" });
        const listed = yield* volumes.list(admin, project);
        assert.deepStrictEqual(
          listed.value.map(({ name }) => name),
          ["db", volume.name],
        );
        yield* volumes.delete(admin, db.id, { deleteBackups: false });
        const again = yield* addVolume(scene, "db", { capBytes: 960 * MiB });
        assert.strictEqual(again.allocation?.quotaProjectId, FIRST_QUOTA_PROJECT + 1);
      }),
    ),
  );

  it.effect("are prepared once: directory, quota, image files, owner and shared rights", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const { admin, project } = scene;
        const app = yield* seededUnit(project, ["/data"]);
        const volume = yield* addVolume(scene, "pgdata", { shareGroupGid: 2000 });
        const directory = directoryOf(volume);
        const before = yield* workers;
        const seed = { unitId: app, path: "/data" };
        yield* prepare(admin, volume, seed);
        const engineVolume = `alloco.test.${volume.id}`;
        yield* gives(preparationOf(volume.id), {
          directory: true,
          quota: "hard",
          appliedCapBytes: 64 * MiB,
          appliedCapRevision: 1,
          engineVolume,
          seed: "done",
          handOver: true,
          permissions: "done",
        });
        const made = yield* TestFiles.entryAt(directory);
        assert.deepInclude(made, {
          type: "directory",
          uid: hostUid(1000),
          gid: hostGid(1000),
          mode: FileMode.fromStat(0o750),
        });
        yield* gives(kernelCap(directory), 64);
        const bound = yield* (yield* Engine).inspectVolume(engineVolume);
        assert.deepStrictEqual(bound.options, { type: "none", o: "bind", device: directory });
        assert.strictEqual(bound.labels[Label.volume], volume.id);

        const [seeder, owner, sharer, ...more] = (yield* workers).slice(before.length);
        assert.strictEqual(
          seeder,
          `0:0 [CHOWN,DAC_OVERRIDE] + seed ${canonicalJson({
            image: "/image",
            path: "/data",
            volume: "/v",
            optional: false,
            room: {
              bytes: 64 * MiB - 4096,
              inodes: inodeCapOf(64 * MiB) - 1,
              blockBytes: 4096,
            },
            owner: { uid: 1000, gid: 2000 },
          })}`,
        );
        assert.strictEqual(owner, "0:0 [CHOWN,DAC_READ_SEARCH] + chown -R -h 1000:2000 /v");
        assert.match(
          sharer ?? "",
          /^1000:1000 \[\] \+2000 sh -c .*setfacl -R -P .* share-permissions 2000$/su,
        );
        assert.deepStrictEqual(more, []);

        yield* prepare(admin, volume, seed);
        const after = yield* workers;
        assert.lengthOf(after, before.length + 3);
      }),
    ),
  );

  it.effect("are filled and changed only while nothing else writes to them", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const { admin, project } = scene;
        const engine = yield* FakeEngineControl;
        const plant = (volume: VolumeRecord) =>
          engine.plantForeignContainer(
            `agent-${volume.name}`,
            {},
            {
              mounts: [
                { type: "folder", source: directoryOf(volume), target: "/host", readOnly: false },
              ],
            },
          );
        const unitId = yield* seededUnit(project, ["/data"]);
        const seeded = yield* addVolume(scene, "seeded");
        yield* plant(seeded);
        const unseeded = yield* prepare(admin, seeded, { unitId, path: "/data" });
        assert.include(unseeded.error ?? "", "agent-seeded");
        const left = yield* preparationOf(seeded.id);
        assert.isUndefined(left?.seed, "nothing was copied");

        const handed = yield* addVolume(scene, "handed");
        yield* plant(handed);
        const unowned = yield* prepare(admin, handed);
        assert.include(unowned.error ?? "", "agent-handed");
        assert.isUndefined((yield* preparationOf(handed.id))?.handOver);

        const shared = yield* addVolume(scene, "shared");
        yield* prepare(admin, shared);
        yield* tamper(
          (sql) => sql`UPDATE volume SET share_group_gid = 2000 WHERE id = ${shared.id}`,
        );
        yield* tamper(
          (sql) => sql`
            UPDATE volume_allocation
            SET preparation_json = json_remove(preparation_json, '$.permissions')
            WHERE volume_id = ${shared.id}
          `,
        );
        yield* plant(shared);
        const before = yield* workers;
        const unshared = yield* prepare(admin, shared);
        assert.include(unshared.error ?? "", "agent-shared");
        yield* gives(workers, before);
      }),
    ),
  );

  it.effect("get a cap that changes while they are prepared", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const host = yield* FakeHostControl;
        const volume = yield* addVolume(scene, "grown");
        const directory = directoryOf(volume);
        const commits = yield* CommitCoordinator;
        const grow = setCap(volume.id, 96).pipe(
          Effect.provideService(CommitCoordinator, commits),
          Effect.orDie,
          Effect.asVoid,
        );
        yield* host.interceptOnce("setVolumeQuota", directory, grow);
        yield* prepare(scene.admin, volume);
        yield* gives(kernelCap(directory), 96);
      }),
    ),
  );

  it.effect("keep off the project IDs a restored node reserved, whatever it reserves later", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const floor = FIRST_QUOTA_PROJECT + 500;
        yield* TestStore.write(reserveQuotaProjectsBelow(floor));
        yield* TestStore.write(reserveQuotaProjectsBelow(floor - 100));
        const volume = yield* addVolume(scene, "after");
        assert.strictEqual(volume.allocation?.quotaProjectId, floor);
      }),
    ),
  );

  it.effect.each([
    { declared: ["/data"], path: "/data/", isMissing: false, seed: "done" },
    { declared: ["/data"], path: "/home/app", isMissing: false, seed: "skipped" },
    { declared: ["/data"], path: "/data", isMissing: true, seed: "done" },
    { declared: [], path: "/data", isMissing: true, seed: "skipped" },
  ] as const)(
    "take the image's files only at a VOLUME it declares, pulling it first if missing: $path of $declared, $isMissing",
    ({ declared, isMissing, path, seed }) =>
      onNode((scene) =>
        Effect.gen(function* () {
          const unitId = yield* seededUnit(scene.project, declared, isMissing);
          const volume = yield* addVolume(scene, "seeded");
          const { state } = yield* prepare(scene.admin, volume, { unitId, path });
          assert.strictEqual(state, "done");
          const preparation = yield* preparationOf(volume.id);
          assert.strictEqual(preparation?.seed, seed);
        }),
      ),
  );

  const SEEDS: ReadonlyArray<{
    readonly name: string;
    readonly exitCode: number;
    readonly result: AllocoWorker.Result;
    readonly error: string | null;
  }> = [
    {
      name: "too many bytes",
      exitCode: AllocoWorker.EXIT_DISK_FULL,
      result: { status: "disk_full", detail: "", footprint: { bytes: 64 * MiB, inodes: 2 } },
      error: "The image's files exceed the volume cap",
    },
    {
      name: "too many files",
      exitCode: AllocoWorker.EXIT_DISK_FULL,
      result: { status: "disk_full", detail: "", footprint: { bytes: 1, inodes: 10 ** 6 } },
      error: "The image's files exceed the volume's file count cap",
    },
    {
      name: "a path it refuses",
      exitCode: AllocoWorker.EXIT_REFUSED,
      result: { status: "refused", detail: "it is a link" },
      error: "seeding /data: it is a link",
    },
    {
      name: "no such path",
      exitCode: 0,
      result: { status: "ok", seeded: false },
      error: null,
    },
  ];
  it.effect.each(SEEDS)("hand nothing over after a seed failed: $name", (row) =>
    Effect.gen(function* () {
      const end = yield* seedEnds(row.exitCode, row.result);
      const seeds = yield* Ref.make(end);
      yield* onNode(
        (scene) =>
          Effect.gen(function* () {
            const unitId = yield* seededUnit(scene.project, ["/data"]);
            const volume = yield* addVolume(scene, "seeded");
            const ended = yield* prepare(scene.admin, volume, { unitId, path: "/data" });
            const preparation = yield* preparationOf(volume.id);
            assert.deepStrictEqual(
              [ended.error, preparation?.handOver],
              [row.error, row.error === null ? true : undefined],
            );
          }),
        seeding(seeds),
      );
    }),
  );

  it.effect("are not seeded by a worker that does not say so", () =>
    Effect.gen(function* () {
      const seeds = yield* Ref.make<TestWorker.Outcome>({ exitCode: 0, logs: "" });
      yield* onNode(
        (scene) =>
          Effect.gen(function* () {
            const unitId = yield* seededUnit(scene.project, ["/data"]);
            const volume = yield* addVolume(scene, "seeded");
            const ended = yield* prepare(scene.admin, volume, { unitId, path: "/data" });
            assert.include(ended.error ?? "", "ended without saying it seeded");
          }),
        seeding(seeds),
      );
    }),
  );

  it.effect("wait for the node to know whether the kernel keeps their cap", () =>
    Effect.gen(function* () {
      const guard = QuotaGuard.of({
        hardQuotasAllowed: Effect.succeed(false),
        verdict: Effect.succeedNone,
        firstVerdict: Effect.succeedNone,
        settle: () => Effect.void,
        probeWith: () => Effect.void,
      });
      yield* onNode(
        (scene) =>
          Effect.gen(function* () {
            const volume = yield* addVolume(scene, "early");
            const ended = yield* prepare(scene.admin, volume);
            assert.include(ended.error ?? "", "The disk limit could not be set yet");
          }),
        { quotaGuard: Layer.succeed(QuotaGuard, guard) },
      );
    }),
  );

  it.effect("never pass off what a killed seed left as the files of an image without any", () =>
    Effect.gen(function* () {
      const seeds = yield* Ref.make<TestWorker.Outcome>({ exitCode: 1, logs: "killed half way" });
      const nothing = yield* seedEnds(0, { status: "ok", seeded: false });
      yield* onNode(
        (scene) =>
          Effect.gen(function* () {
            const unitId = yield* seededUnit(scene.project, ["/data"]);
            const volume = yield* addVolume(scene, "half");
            const seed = { unitId, path: "/data", optional: true };
            yield* prepare(scene.admin, volume, seed);
            for (const end of [
              Ref.set(seeds, nothing),
              FakeEngineControl.use((control) => control.addImage(IMAGE, { volumes: [] })),
            ]) {
              yield* end;
              const { error } = yield* prepare(scene.admin, volume, seed);
              assert.include(error ?? "", "The volume holds only a part of the image's files");
              const preparation = yield* preparationOf(volume.id);
              assert.deepInclude(preparation, { seed: "started" });
              assert.notProperty(preparation, "handOver");
            }
          }),
        seeding(seeds),
      );
    }),
  );

  it.effect("belong to the first server that mounts them, and to nobody before", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const { admin, project, unit, volume } = scene;
        const volumes = yield* Volumes;
        const fresh = yield* volumes.create(admin, project, { name: "fresh", capBytes: MiB });
        assert.isNull(fresh.owner);
        const { error } = yield* prepare(admin, fresh);
        assert.include(error ?? "", "has no owner until a server mounts it");
        const lobby = yield* TestAccess.unit(project, "lobby");
        yield* mount(lobby, fresh.id, { user: { uid: 1001, gid: 1002 } });
        const adopted = yield* fetchVolume(fresh.id);
        assert.deepInclude<object>(adopted, { owner: { uid: 1001, gid: 1002 }, revision: 2 });

        const other = yield* TestAccess.unit(project, "other");
        for (const user of [
          { uid: 1000, gid: 1001 },
          { uid: 1001, gid: 1000 },
        ]) {
          const conflict = { _tag: "VolumeOwnershipConflict", owner: "1000:1000" };
          yield* refuses(mount(other, volume.id, { user }), conflict);
          yield* refuses(TestStore.write(VolumeMounts.settleOwnership(unit, user, 0)), conflict);
        }
        yield* TestStore.write(VolumeMounts.settleOwnership(unit, TestFiles.USER, 0));
        yield* mount(other, volume.id);
      }),
    ),
  );

  it.effect("are shared with another user only through one share group", () =>
    onNode(
      ({ project, volume }) =>
        Effect.gen(function* () {
          const lobby = yield* TestAccess.unit(project, "lobby");
          const user = { uid: 1001, gid: 1001 };
          yield* refuses(mount(lobby, volume.id, { user }), {
            message:
              "The volume belongs to 1000:1000. The server runs as 1001:1001. Use 1000:1000 or declare the same share group in both recipes.",
          });
          yield* mount(lobby, volume.id, { user, shareGroupGid: 2000, readOnly: true });
        }),
      { shareGroupGid: 2000 },
    ),
  );

  it.effect("are not mounted inside each other, nor twice in one server", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const { project, unit, volume } = scene;
        const maps = yield* addVolume(scene, "maps");
        for (const [target, reason] of [
          ["/data/world/region", "overlaps the mount at /data"],
          ["/data", "this server already mounts this volume or uses this path"],
          ["/data/../etc", "use an absolute, normalized mount path"],
        ] as const) {
          yield* refuses(mount(unit, maps.id, { target }), { _tag: "NestedMountInvalid", reason });
        }
        yield* refuses(mount(unit, volume.id, { target: "/twice" }), {
          reason: "this server already mounts this volume or uses this path",
        });
        const lobby = yield* TestAccess.unit(project, "lobby");
        yield* mount(lobby, maps.id, { target: "/srv/maps" });
        yield* refuses(mount(lobby, volume.id, { target: "/srv" }), {
          reason: "overlaps the mount at /srv/maps",
        });
        yield* mount(unit, maps.id, { target: "/data-maps" });
      }),
    ),
  );

  it.effect("are deleted with all they left once nothing mounts them", () =>
    onNode(({ admin, directory, unit, volume }) =>
      Effect.gen(function* () {
        const volumes = yield* Volumes;
        const engine = yield* Engine;
        const remove = volumes.delete(admin, volume.id, { deleteBackups: false });
        yield* refuses(remove, {
          detail: "The volume is still mounted by paper. Unmount it first.",
        });
        yield* tamper((sql) => sql`DELETE FROM mount WHERE unit_id = ${unit}`);
        // What cannot be removed now is removed by a later sweep.
        const host = yield* FakeHostControl;
        yield* host.interceptOnce("removeTree", directory, Effect.die("node stopped"));
        yield* Effect.exit(remove);
        yield* refuses(volumes.get(admin, volume.id), { _tag: "NotFound" });
        yield* gives(volumes.finishDeletes, [volume.id]);
        yield* gives(TestFiles.entryAt(directory), undefined);
        yield* refuses(engine.inspectVolume(`alloco.test.${volume.id}`), {
          _tag: "EngineNotFound",
        });
        yield* gives(volumes.finishDeletes, []);
      }),
    ),
  );

  it.effect.each(["running", "done", "deleting", "missing", "failed"])(
    "with a %s backup are deleted only when told to delete it too",
    (state) =>
      onNode((scene) =>
        Effect.gen(function* () {
          const volumes = yield* Volumes;
          const spare = yield* addVolume(scene, "spare");
          const id = yield* Ids.make("bak");
          const isStored = state === "done" || state === "missing";
          yield* tamper(
            (sql) => sql`
              INSERT INTO backup (id, project_id, volume_id, volume_name, destination_json, kind,
                format, object_key, state, size_bytes, sha256, created_at)
              VALUES (${id}, ${scene.project}, ${spare.id}, 'spare', '{"kind":"local"}', 'manual',
                'tar', 'one.tar', ${state}, ${isStored ? 1 : null}, ${isStored ? "aa" : null}, 0)
            `,
          );
          const remove = volumes.delete(scene.admin, spare.id, { deleteBackups: false });
          if (state === "failed") yield* gives(remove, []);
          else yield* refuses(remove, { _tag: "VolumeHasBackups", backups: 1 });
        }),
      ),
  );

  it.effect("are not deleted while an archive is uploaded into them, or they are backed up", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const volumes = yield* Volumes;
        const spare = yield* addVolume(scene, "spare");
        const id = yield* Ids.make("bak");
        yield* tamper(
          (sql) => sql`
            INSERT INTO backup (id, project_id, volume_id, volume_name, destination_json, kind,
              uploaded_by, object_key, state, created_at, expires_at)
            VALUES (${id}, ${scene.project}, ${spare.id}, 'spare', '{"kind":"local"}', 'uploaded',
              'person:per_a', 'one.tar', 'running', 0, 1)
          `,
        );
        yield* refuses(volumes.delete(scene.admin, spare.id, { deleteBackups: true }), {
          code: "volume_in_use",
          detail:
            "An archive is being uploaded into this volume. Wait for it, or cancel it, first.",
        });
        yield* tamper(
          (sql) => sql`UPDATE backup SET kind = 'manual', uploaded_by = NULL, expires_at = NULL`,
        );
        yield* refuses(volumes.delete(scene.admin, spare.id, { deleteBackups: true }), {
          code: "volume_in_use",
          detail: "A backup is running. Wait for it to finish before deleting the volume.",
        });
      }),
    ),
  );

  it.effect(
    "are not called whole while a restore holds them, nor counted if they are too deep",
    () =>
      onNode(({ admin, directory, volume: { id, revision } }) =>
        Effect.gen(function* () {
          const volumes = yield* Volumes;
          const operation = yield* TestFiles.holdVolume(id);
          yield* tamper(
            (sql) =>
              sql`UPDATE volume SET interrupted_write = json_object('operation', ${operation}) WHERE id = ${id}`,
          );
          yield* refuses(
            volumes.acceptFiles(admin, id, revision, () => Effect.void),
            { _tag: "OperationBusy" },
          );
          const host = yield* FakeHostControl;
          yield* host.addFile(`${directory}/level.dat`);
          const counted = Effect.map(volumes.get(admin, id, true), ({ value }) => value.incomplete);
          const shallow = yield* counted;
          assert.deepInclude(shallow, { files: 1 });
          const unmeasured = { reason: "depth", path: "d/d/d" } as const;
          yield* setUsage(directory, { bytesUsed: 5, inodesUsed: 5, unmeasured });
          const deep = yield* counted;
          assert.notProperty(deep, "files");
        }),
      ),
  );

  it.effect("are not deleted while an operation holds them", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const volumes = yield* Volumes;
        const spare = yield* addVolume(scene, "spare");
        yield* TestFiles.holdVolume(spare.id);
        yield* refuses(volumes.delete(scene.admin, spare.id, { deleteBackups: true }), {
          _tag: "OperationBusy",
        });
      }),
    ),
  );

  it.effect("count as over their cap past its bytes or its files, or when they are too deep", () =>
    onNode(
      ({ directory, unit, volume }) =>
        Effect.gen(function* () {
          const volumes = yield* Volumes;
          const inodes = inodeCapOf(volume.capBytes);
          const overAt = Effect.fn("overAt")(function* (usage: Parameters<typeof setUsage>[1]) {
            yield* setUsage(directory, usage);
            const over = yield* volumes.overCapVolumes(unit);
            return over.map(({ name }) => name);
          });
          assert.strictEqual(volume.allocation?.preparation.quota, "soft");
          yield* gives(overAt({ bytesUsed: volume.capBytes, inodesUsed: inodes }), []);
          yield* gives(overAt({ bytesUsed: volume.capBytes + 1, inodesUsed: 5 }), ["world"]);
          yield* gives(overAt({ bytesUsed: 5, inodesUsed: inodes + 1 }), ["world"]);
          const unmeasured = { reason: "depth", path: "d/d/d" } as const;
          yield* gives(overAt({ bytesUsed: 5, inodesUsed: 5, unmeasured }), ["world"]);
          // A server that only reads a volume does not fill it.
          yield* TestFiles.mountReadOnly(unit);
          yield* gives(overAt({ bytesUsed: volume.capBytes + 1, inodesUsed: 5 }), []);
        }),
      { softQuota: true },
    ),
  );

  it.effect("are held to a hard cap by alloco only once the kernel said it does not", () =>
    Effect.gen(function* () {
      const verdict = yield* Ref.make(Option.some(true));
      const guard = QuotaGuard.of({
        hardQuotasAllowed: Effect.map(Ref.get(verdict), Option.contains(true)),
        verdict: Ref.get(verdict),
        firstVerdict: Ref.get(verdict),
        settle: () => Effect.void,
        probeWith: () => Effect.void,
      });
      yield* onNode(
        ({ directory, unit, volume }) =>
          Effect.gen(function* () {
            const volumes = yield* Volumes;
            yield* setUsage(directory, { bytesUsed: 2 * volume.capBytes, inodesUsed: 2 });
            const over = Effect.map(volumes.overCapVolumes(unit), (found) => found.length);
            yield* gives(over, 0);
            yield* Ref.set(verdict, Option.none());
            yield* gives(over, 0);
            yield* Ref.set(verdict, Option.some(false));
            yield* gives(over, 1);
            // A cap the kernel would take, but not keep, is not given to it as if it did.
            yield* setCap(volume.id, 96);
            yield* volumes.reconcilePendingQuotas;
            yield* gives(kernelCap(directory), 64);
            yield* Ref.set(verdict, Option.some(true));
            yield* (yield* FakeHostControl).setQuotaUnavailable("no project quotas here");
            yield* gives(over, 1);
          }),
        { quotaGuard: Layer.succeed(QuotaGuard, guard) },
      );
    }),
  );

  it.effect("measure as empty until prepared, and as a fault once their directory is gone", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const volumes = yield* Volumes;
        const fresh = yield* addVolume(scene, "fresh");
        const empty = yield* volumes.measureUsage(fresh.id);
        assert.deepInclude(empty, { bytesUsed: 0, inodesUsed: 0 });
        const host = yield* FakeHostControl;
        yield* host.setQuotaUnavailable("soft");
        yield* host.removeEntry(scene.directory);
        yield* (yield* Host).invalidateDiskUsageCache(scene.directory);
        yield* refuses(volumes.measureUsage(scene.volume.id), {
          _tag: "HostFsError",
          operation: "walk",
        });
      }),
    ),
  );

  it.effect("take a new cap at once, never below what they hold or past the budget", () =>
    onNode(({ admin, directory, volume: { id } }) =>
      Effect.gen(function* () {
        const volumes = yield* Volumes;
        const update = (mib: number, revision: number) =>
          volumes.updateCap(admin, id, { capBytes: mib * MiB, revision });
        yield* setUsage(directory, { bytesUsed: 40 * MiB, inodesUsed: inodeCapOf(50 * MiB) });
        yield* refuses(update(32, 1), {
          code: "cap_below_usage",
          detail: `The volume uses ${40 * MiB} bytes. Choose a cap of at least that size.`,
        });
        yield* refuses(update(45, 1), {
          code: "cap_below_usage",
          detail: `The volume has ${inodeCapOf(50 * MiB)} entries. A ${45 * MiB} byte cap allows ${inodeCapOf(45 * MiB)}. Increase the cap or remove files.`,
        });
        yield* refuses(update(2048, 1), { _tag: "VolumeBudgetExceeded" });
        const raised = yield* update(128, 1);
        assert.deepInclude(raised, { capBytes: 128 * MiB, revision: 2 });
        yield* gives(kernelCap(directory), 128);
        yield* refuses(update(96, 1), { code: "stale_revision" });
        // The kernel stopped keeping caps: alloco asks once, and keeps the new cap itself.
        yield* (yield* FakeHostControl).setQuotaUnavailable("remounted without quotas");
        const kept = yield* update(160, 2);
        assert.strictEqual(kept.capBytes, 160 * MiB);
        yield* gives(kernelCap(directory), 128);
      }),
    ),
  );

  it.effect("give the kernel the last committed cap, whatever failed or came between", () =>
    onNode(({ admin, directory, volume: { id } }) =>
      Effect.gen(function* () {
        const volumes = yield* Volumes;
        const host = yield* FakeHostControl;
        const raise = (mib: number) =>
          Effect.flatMap(fetchVolume(id), ({ revision }) =>
            volumes.updateCap(admin, id, { capBytes: mib * MiB, revision }),
          );
        // The kernel refuses: asking again, or the next sweep, repairs it.
        yield* host.failQuota(directory, "EIO");
        yield* refuses(raise(96), { _tag: "QuotaError" });
        yield* host.failQuota(directory, undefined);
        yield* gives(kernelCap(directory), 64);
        yield* raise(96);
        yield* gives(kernelCap(directory), 96);
        yield* setCap(id, 112);
        yield* gives(volumes.reconcilePendingQuotas, [id]);
        yield* gives(kernelCap(directory), 112);
        yield* gives(volumes.reconcilePendingQuotas, []);
        const commits = yield* CommitCoordinator;
        const capped = setCap(id, 128).pipe(
          Effect.provideService(CommitCoordinator, commits),
          Effect.orDie,
          Effect.asVoid,
        );
        // A newer cap commits while the kernel takes the older one.
        yield* host.interceptOnce("setVolumeQuota", directory, capped);
        yield* raise(120);
        yield* gives(kernelCap(directory), 128);
        // The node stopped after the kernel took 96, and the cap is back at what was recorded.
        yield* (yield* Host).setVolumeQuota(directory, {
          projectId: FIRST_QUOTA_PROJECT,
          bytesCap: 96 * MiB,
          inodesCap: inodeCapOf(96 * MiB),
        });
        yield* setCap(id, 128);
        yield* gives(volumes.reconcilePendingQuotas, [id]);
        yield* gives(kernelCap(directory), 128);
        yield* Effect.forEach([100, 140, 90], (mib) => Effect.exit(raise(mib)), {
          concurrency: "unbounded",
        });
        const settled = yield* fetchVolume(id);
        yield* gives(kernelCap(directory), settled.capBytes / MiB);
        assert.strictEqual(settled.allocation?.preparation.appliedCapBytes, settled.capBytes);
      }),
    ),
  );

  it.effect("get their caps though the kernel refuses one of them, which is logged once", () =>
    onNode((scene) =>
      Effect.gen(function* () {
        const volumes = yield* Volumes;
        const maps = yield* addVolume(scene, "maps");
        yield* prepare(scene.admin, maps);
        yield* setCap(scene.volume.id, 96);
        yield* setCap(maps.id, 96);
        const host = yield* FakeHostControl;
        yield* host.failQuota(scene.directory, "EPERM");
        const lines: Array<unknown> = [];
        const capture = EffectLogger.make(({ message }) => lines.push(message));
        const sweep = volumes.reconcilePendingQuotas.pipe(
          Effect.provideService(EffectLogger.CurrentLoggers, new Set([capture])),
        );
        const swept = yield* sweep;
        assert.sameMembers(swept, [scene.volume.id, maps.id]);
        yield* gives(sweep, [scene.volume.id]);
        yield* gives(kernelCap(directoryOf(maps)), 96);
        assert.deepStrictEqual(lines, [["volume.quota.failed"]]);
        yield* host.failQuota(scene.directory, undefined);
        yield* gives(sweep, [scene.volume.id]);
        yield* gives(kernelCap(scene.directory), 96);
      }),
    ),
  );
});
