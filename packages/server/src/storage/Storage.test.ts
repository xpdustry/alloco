import { FileMode, type Events, Ids } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as EffectLogger from "effect/Logger";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import { SqlClient } from "effect/sql";
import * as Str from "effect/String";

import * as AccessLayer from "#access/AccessLayer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as TestAccess from "#access/TestAccess.ts";
import * as Registries from "#catalog/Registries.ts";
import { Variables } from "#catalog/Variables.ts";
import * as CatalogVariables from "#catalog/Variables.ts";
import { canonicalJson } from "#engine/CanonicalJson.ts";
import { Engine } from "#engine/Engine.ts";
import { FakeEngineControl } from "#engine/FakeEngine.ts";
import { Label } from "#engine/Labels.ts";
import type { Resolved } from "#engine/Policy.ts";
import * as EventBus from "#events/EventBus.ts";
import { FakeHostControl } from "#host/FakeHost.ts";
import * as FakeHost from "#host/FakeHost.ts";
import { Host } from "#host/Host.ts";
import { containerGid, containerUid, hostGid, hostUid } from "#host/Ownership.ts";
import * as ProjectQuota from "#host/ProjectQuota.ts";
import * as QuotaGuard from "#host/QuotaGuard.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestOps from "#ops/TestOps.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as KeyRing from "#store/KeyRing.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Secrets from "#store/Secrets.ts";
import * as TestStore from "#store/TestStore.ts";
import * as AllocoWorker from "#worker/AllocoWorker.ts";
import * as TestWorker from "#worker/TestWorker.ts";

import { KeyPatches } from "./KeyPatches.ts";
import { ManagedFiles, managedPathsIn } from "./ManagedFiles.ts";
import * as StorageLayer from "./StorageLayer.ts";
import * as VolumeMounts from "./VolumeMounts.ts";
import * as VolumeProvisioner from "./VolumeProvisioner.ts";
import * as VolumeQuota from "./VolumeQuota.ts";
import * as VolumeRows from "./VolumeRows.ts";
import * as Volumes from "./Volumes.ts";

const MiB = 1024 * 1024;
const VOLUMES = "/srv/alloco/volumes";
const MANAGED = "/srv/alloco/managed";
const WORKER = "alloco/alloco:1";
const IMAGE = "postgres@sha256:abc";

/** A seed worker ends as the test set it to, or saying it seeded; every other worker exits 0. */
const seedWorker = (seeds: Ref.Ref<TestWorker.Outcome | undefined>) =>
  Effect.fn("seedWorker")(function* (resolved: Resolved) {
    if (resolved.process.cmd?.[0] !== "seed") return { exitCode: 0, logs: "" };
    const outcome = yield* Ref.get(seeds);
    if (outcome !== undefined) return outcome;
    return { exitCode: 0, logs: yield* TestWorker.resultLine({ status: "ok", seeded: true }) };
  });

const zone = (
  directory: string,
  onEvents: (events: ReadonlyArray<Events.SequencedEvent>) => Effect.Effect<void>,
  storage: StorageLayer.Options,
  seeds: Ref.Ref<TestWorker.Outcome | undefined>,
) =>
  TestOps.operationRunner(
    Effect.map(VolumeProvisioner.VolumeProvisioner, (provisioner) => ({
      steps: provisioner.steps,
    })),
  ).pipe(
    // No NodeProbe here: the seccomp guard probe passed.
    Layer.provideMerge(QuotaGuard.settled(true)),
    Layer.provideMerge(
      StorageLayer.layer({ volumesDir: VOLUMES, managedDir: MANAGED, ...storage }),
    ),
    Layer.provideMerge(Registries.layer),
    Layer.provideMerge(QuotaGuard.layer),
    Layer.provideMerge(CatalogVariables.layer),
    Layer.provideMerge(AccessLayer.layer({ passwordHash: TestAccess.CHEAP_PASSWORD_HASH })),
    Layer.provideMerge(Secrets.layer),
    Layer.provideMerge(KeyRing.layer({ path: TestStore.keyFile(directory) })),
    Layer.provideMerge(TestStore.database(directory, TestStore.recording(onEvents))),
    Layer.provideMerge(EventBus.layer()),
    Layer.provideMerge(seeds.pipe(seedWorker, TestOps.scriptedWorkers)),
    Layer.provideMerge(FakeHost.layer),
  );

/** A fresh node, bootstrapped, with a project, two units and room for 1 GiB of volumes. */
const onNode = Effect.fn("onNode")(function* <A, E, R>(
  test: (scene: {
    readonly admin: Principal;
    readonly org: Ids.OrgId;
    readonly project: Ids.ProjectId;
    readonly paper: Ids.UnitId;
    readonly lobby: Ids.UnitId;
    /** A unit whose recorded spec runs `IMAGE`: what seeds come from. */
    readonly app: Ids.UnitId;
    readonly events: Effect.Effect<ReadonlyArray<string>>;
    /** How the next seed workers end: saying they seeded, unless set. */
    readonly seeds: Ref.Ref<TestWorker.Outcome | undefined>;
  }) => Effect.Effect<A, E, R>,
  storage: StorageLayer.Options = {},
) {
  const directory = yield* TestStore.dataDir;
  const events = yield* Ref.make<ReadonlyArray<string>>([]);
  const seeds = yield* Ref.make<TestWorker.Outcome | undefined>(undefined);
  const record = (batch: ReadonlyArray<Events.SequencedEvent>) =>
    Ref.update(events, (all) => [
      ...all,
      ...Arr.map(batch, ({ draft }) => `${draft.type}:${draft.resourceId}`),
    ]);
  return yield* Effect.gen(function* () {
    const { admin, org } = yield* TestAccess.bootstrapped;
    const project = yield* TestAccess.project(org, "games");
    const paper = yield* TestAccess.unit(project, "paper");
    const lobby = yield* TestAccess.unit(project, "lobby");
    const app = yield* TestAccess.unit(project, "app");
    const spec = yield* Ids.make("spc");
    yield* TestStore.write(
      SqlClient.SqlClient.use((sql) =>
        Effect.all(
          [
            sql`UPDATE organisation SET budget_disk_bytes = ${1024 * MiB} WHERE id = ${org}`,
            sql`
            INSERT INTO effective_spec
              (id, unit_id, image_ref, image_digest, spec_json, hash, created_at)
            VALUES (${spec}, ${app}, ${IMAGE}, ${IMAGE}, ${`{"image":"${IMAGE}"}`}, 'app', 0)
          `,
            sql`UPDATE unit SET desired_spec_id = ${spec} WHERE id = ${app}`,
          ],
          { concurrency: 1 },
        ),
      ),
    );
    const control = yield* FakeEngineControl;
    yield* control.addImage(WORKER);
    yield* control.addImage(IMAGE, {
      volumes: ["/var/lib/postgresql/data", "/big", "/many", "/linked", "/none", "/data/"],
    });
    return yield* test({
      admin,
      org,
      project,
      paper,
      lobby,
      app,
      events: Ref.get(events),
      seeds,
    });
  }).pipe(TestStore.boot(zone(directory, record, storage, seeds)));
});

const OWNER = { ownerUid: 1000, ownerGid: 1000 };

const createVolume = Effect.fn("createVolume")(function* (
  admin: Principal,
  project: Ids.ProjectId,
  name: string,
  extra: Partial<Volumes.VolumeCreate> = {},
) {
  const volumes = yield* Volumes.Volumes;
  return yield* volumes.create(admin, project, { name, capBytes: 64 * MiB, ...OWNER, ...extra });
});

/** Prepares a volume through a real operation and waits for it to finish. */
const prepare = Effect.fn("prepare")(function* (
  admin: Principal,
  volume: VolumeRows.VolumeRecord,
  seed?: VolumeProvisioner.SeedSource,
) {
  const operationRunner = yield* OperationRunner;
  const id = yield* VolumeProvisioner.prepare(admin, volume, {
    workerImage: WORKER,
    seed,
  });
  return yield* operationRunner.awaitOperation(id);
});

const fetch = (volume: Ids.VolumeId) =>
  Effect.flatMap(ReadDb, (readDb) => readDb.read(VolumeRows.fetchVolume(volume)));

const directoryOf = (volume: VolumeRows.VolumeRecord) => volume.allocation?.directory ?? "";

const mount = (request: VolumeMounts.MountRequest) =>
  Effect.flatMap(CommitCoordinator, (commits) =>
    commits.commit(Effect.map(VolumeMounts.attachMount(request), (result) => ({ result }))),
  );

const workerCommands = Effect.flatMap(FakeEngineControl, (control) =>
  Effect.map(control.created, (created) =>
    Arr.map(
      Arr.filter(created, (made) => made.resolved.labels[Label.kind] === "helper"),
      ({ resolved }) =>
        `${resolved.user.uid}:${resolved.user.gid} [${Arr.join(resolved.capabilities, ",")}] +${Arr.join(Arr.map(resolved.groups, String), ",")} ${Arr.join(resolved.process.cmd ?? [], " ")}`,
    ),
  ),
);

const encoder = new TextEncoder();
const text = (content: Uint8Array | undefined) => new TextDecoder().decode(content);

const BUILTINS = {
  organisation: "acme",
  project: "games",
  server: "paper",
  domain: null,
  ports: [],
};

layer(TestStore.platform, { buildPerTest: true })("storage", (it) => {
  it.effect("gives a deleted volume's disk budget back", () =>
    onNode(({ admin, project }) =>
      Effect.gen(function* () {
        const volumes = yield* Volumes.Volumes;
        const retired = yield* createVolume(admin, project, "retired", { capBytes: 1024 * MiB });
        yield* volumes.delete(admin, retired.id, { deleteBackups: false });
        const replacement = yield* createVolume(admin, project, "replacement", {
          capBytes: 1024 * MiB,
        });
        assert.strictEqual(replacement.capBytes, 1024 * MiB);
      }),
    ),
  );

  it.effect("creates volumes under the disk budget, each with its own quota project", () =>
    onNode(({ admin, project, events }) =>
      Effect.gen(function* () {
        const volumes = yield* Volumes.Volumes;
        const world = yield* createVolume(admin, project, "world", { capBytes: 512 * MiB });
        assert.strictEqual(world.allocation?.quotaProjectId, VolumeQuota.FIRST_QUOTA_PROJECT);
        // A random part: a rolled-back node never hands a new volume a directory it made before.
        assert.match(
          directoryOf(world),
          new RegExp(`^${VOLUMES}/${world.id}\\.${world.allocation?.id ?? ""}\\.[0-9a-z]{8}$`, "u"),
        );
        const db = yield* createVolume(admin, project, "db", { capBytes: 256 * MiB });
        assert.strictEqual(db.allocation?.quotaProjectId, VolumeQuota.FIRST_QUOTA_PROJECT + 1);

        const over = yield* Effect.flip(
          createVolume(admin, project, "logs", { capBytes: 512 * MiB }),
        );
        assert.deepInclude(over, {
          _tag: "VolumeBudgetExceeded",
          requestedBytes: 512 * MiB,
          availableBytes: 256 * MiB,
        });
        const taken = yield* TestAccess.refusal(createVolume(admin, project, "world"));
        assert.strictEqual(taken, "Conflict");
        const bad = yield* TestAccess.refusal(createVolume(admin, project, "bad", { capBytes: 0 }));
        assert.strictEqual(bad, "Invalid");
        const badOwner = yield* TestAccess.refusal(
          volumes.create(admin, project, {
            name: "bad-owner",
            capBytes: 64 * MiB,
            ownerUid: 0xffff_ffff,
            ownerGid: 1000,
          }),
        );
        assert.strictEqual(badOwner, "Invalid");
        const badShare = yield* TestAccess.refusal(
          createVolume(admin, project, "bad-share", { shareGroupGid: 0xffff_ffff }),
        );
        assert.strictEqual(badShare, "Invalid");

        const listed = yield* volumes.list(admin, project);
        assert.deepStrictEqual(
          Arr.map(listed.value, (volume) => volume.name),
          ["db", "world"],
        );
        const seen = yield* events;
        assert.include(seen, `resource.changed:${world.id}`);
      }),
    ),
  );

  it.effect("tells of a volume once its preparation decides its quota", () =>
    onNode(({ admin, project, events }) =>
      Effect.gen(function* () {
        const volume = yield* createVolume(admin, project, "world");
        const before = yield* events;
        yield* prepare(admin, volume);
        const after = yield* events;
        const prepared = yield* fetch(volume.id);
        assert.strictEqual(prepared.allocation?.preparation.quota, "hard");
        // The volume's own view shows the quota: a panel reads it again only for an event.
        assert.include(after.slice(before.length), `resource.changed:${volume.id}`);
      }),
    ),
  );

  it.effect(
    "prepares once: directory, quota, bind volume, seed, hand over and shared permissions",
    () =>
      onNode(({ admin, project, app }) =>
        Effect.gen(function* () {
          const engine = yield* Engine;
          const control = yield* FakeEngineControl;
          const host = yield* FakeHostControl;
          const volume = yield* createVolume(admin, project, "pgdata", { shareGroupGid: 2000 });
          const dir = directoryOf(volume);
          const seed: VolumeProvisioner.SeedSource = {
            unitId: app,
            path: "/var/lib/postgresql/data",
          };
          const done = yield* prepare(admin, volume, seed);
          assert.strictEqual(done.state, "done");

          const prepared = yield* fetch(volume.id);
          assert.deepStrictEqual(prepared.allocation?.preparation, {
            directory: true,
            quota: "hard",
            appliedCapBytes: 64 * MiB,
            appliedCapRevision: 1,
            engineVolume: `alloco.test.${volume.id}`,
            seed: "done",
            handOver: true,
            permissions: "done",
          });
          const observed1 = yield* host.entry(dir);
          assert.deepInclude(observed1, {
            type: "directory",
            uid: hostUid(1000),
            gid: hostGid(1000),
            mode: FileMode.fromStat(0o750),
          });
          const observed2 = yield* host.quotaOf(dir);
          assert.deepStrictEqual(observed2, {
            projectId: VolumeQuota.FIRST_QUOTA_PROJECT,
            bytesCap: 64 * MiB,
            inodesCap: ProjectQuota.inodeCapOf(64 * MiB),
          });
          const bound = yield* engine.inspectVolume(`alloco.test.${volume.id}`);
          assert.deepStrictEqual(bound.options, { type: "none", o: "bind", device: dir });
          assert.strictEqual(bound.labels[Label.volume], volume.id);
          assert.strictEqual(bound.labels[Label.organisation], volume.organisationId);

          const commands = yield* workerCommands;
          assert.strictEqual(commands.length, 3);
          assert.strictEqual(
            commands[0],
            `0:0 [CHOWN,DAC_OVERRIDE] + seed ${canonicalJson({
              image: "/image",
              path: "/var/lib/postgresql/data",
              volume: "/v",
              optional: false,
              room: {
                bytes: 64 * MiB - 4096,
                inodes: ProjectQuota.inodeCapOf(64 * MiB) - 1,
                blockBytes: 4096,
              },
              owner: { uid: 1000, gid: 2000 },
            })}`,
          );
          const created = yield* control.created;
          const seeder = Arr.findFirst(
            created,
            (made) => made.resolved.process.cmd?.[0] === "seed",
          );
          assert.deepStrictEqual<unknown>(
            Option.getOrUndefined(Option.map(seeder, (made) => made.resolved.mounts)),
            [
              // Docker mounts every volume with NoCopy: engine/Hardening.test.ts.
              {
                kind: "volume",
                source: `alloco.test.${volume.id}`,
                target: "/v",
                readOnly: false,
              },
              { kind: "image", source: IMAGE, target: "/image", readOnly: true },
            ],
          );
          assert.strictEqual(commands[1], `0:0 [CHOWN,DAC_READ_SEARCH] + chown -R -h 1000:2000 /v`);
          assert.match(
            commands[2] ?? "",
            /^1000:1000 \[\] \+2000 sh -eu -c .*setfacl -R -P -m g:2000:rwX,m::rwX \/v/su,
          );
          assert.notInclude(commands[2] ?? "", "777");

          const again = yield* prepare(admin, prepared);
          assert.strictEqual(again.state, "done");
          const observed3 = yield* workerCommands;
          assert.strictEqual(observed3.length, 3);
        }),
      ),
  );

  it.effect(
    "falls back to soft limits without project quotas and reports volumes over their cap",
    () =>
      onNode(({ admin, project, paper }) =>
        Effect.gen(function* () {
          const volumes = yield* Volumes.Volumes;
          const host = yield* FakeHostControl;
          yield* host.setQuotaUnavailable("ext4 without prjquota");
          const volume = yield* createVolume(admin, project, "world");
          yield* prepare(admin, volume);
          const prepared = yield* fetch(volume.id);
          assert.strictEqual(prepared.allocation?.preparation.quota, "soft");
          assert.strictEqual(prepared.allocation?.preparation.permissions, "skipped");
          yield* mount({
            unitId: paper,
            volumeId: volume.id,
            target: "/data",
            readOnly: false,
            user: { uid: 1000, gid: 1000 },
            shareGroupGid: null,
          });

          yield* host.setUsage(directoryOf(prepared), { bytesUsed: 80 * MiB, inodesUsed: 10 });
          const usage = yield* volumes.measureUsage(volume.id);
          assert.deepInclude(usage, { source: "walk", bytesUsed: 80 * MiB, capBytes: 64 * MiB });
          const observed4 = yield* volumes.isOverCap(volume.id);
          assert.isTrue(observed4);
          const over = yield* volumes.overCapVolumes(paper);
          assert.deepStrictEqual(
            Arr.map(over, (found) => found.name),
            ["world"],
          );

          const below = yield* volumes
            .updateCap(admin, volume.id, { capBytes: 70 * MiB, revision: 1 })
            .pipe(Effect.flip);
          assert.deepInclude(below, {
            _tag: "Conflict",
            code: "cap_below_usage",
            detail: `The volume uses ${80 * MiB} bytes. Choose a cap of at least that size.`,
          });
          const raised = yield* volumes.updateCap(admin, volume.id, {
            capBytes: 96 * MiB,
            revision: 1,
          });
          assert.strictEqual(raised.capBytes, 96 * MiB);
          assert.strictEqual(raised.revision, 2);
          const observed5 = yield* volumes.isOverCap(volume.id);
          assert.isFalse(observed5);

          yield* host.setUsage(directoryOf(prepared), {
            bytesUsed: 4096,
            inodesUsed: ProjectQuota.inodeCapOf(raised.capBytes) + 1,
          });
          yield* (yield* Host).invalidateDiskUsageCache(directoryOf(prepared));
          const overInodes = yield* volumes.isOverCap(volume.id);
          assert.isTrue(overInodes);
          const overInodeVolumes = yield* volumes.overCapVolumes(paper);
          assert.deepStrictEqual(
            Arr.map(overInodeVolumes, (found) => found.name),
            ["world"],
          );

          const belowInodes = yield* volumes
            .updateCap(admin, volume.id, { capBytes: 16 * MiB, revision: raised.revision })
            .pipe(Effect.flip);
          assert.deepInclude(belowInodes, {
            _tag: "Conflict",
            code: "cap_below_usage",
            detail: `The volume has ${ProjectQuota.inodeCapOf(raised.capBytes) + 1} entries. A ${16 * MiB} byte cap allows ${ProjectQuota.inodeCapOf(16 * MiB)}. Increase the cap or remove files.`,
          });
          assert.include(belowInodes.message, "entries");
        }),
      ),
  );

  it.effect(
    "measures a fresh allocation as empty, and fails once a prepared directory vanishes",
    () =>
      onNode(({ admin, project }) =>
        Effect.gen(function* () {
          const volumes = yield* Volumes.Volumes;
          const host = yield* FakeHostControl;
          yield* host.setQuotaUnavailable("soft");
          const fresh = yield* createVolume(admin, project, "fresh");
          const empty = yield* volumes.measureUsage(fresh.id);
          assert.deepInclude(empty, { bytesUsed: 0, inodesUsed: 0, source: "walk" });
          const resized = yield* volumes.updateCap(admin, fresh.id, {
            capBytes: 96 * MiB,
            revision: 1,
          });
          assert.strictEqual(resized.capBytes, 96 * MiB);

          yield* prepare(admin, fresh);
          yield* host.removeEntry(directoryOf(fresh));
          yield* Effect.flatMap(Host, (live) => live.invalidateDiskUsageCache(directoryOf(fresh)));
          const vanished = yield* Effect.flip(volumes.measureUsage(fresh.id));
          assert.include(vanished, { _tag: "HostFsError", operation: "walk", detail: "ENOENT" });
        }),
      ),
  );

  it.effect("applies a raised cap to the hard quota and refuses one past the budget", () =>
    onNode(({ admin, project }) =>
      Effect.gen(function* () {
        const volumes = yield* Volumes.Volumes;
        const host = yield* FakeHostControl;
        const volume = yield* createVolume(admin, project, "world");
        yield* prepare(admin, volume);
        yield* host.setUsage(directoryOf(volume), { bytesUsed: 10 * MiB, inodesUsed: 3 });
        const usage = yield* volumes.measureUsage(volume.id);
        assert.strictEqual(usage.source, "quota");
        yield* volumes.updateCap(admin, volume.id, { capBytes: 128 * MiB, revision: 1 });
        const observed6 = yield* host.quotaOf(directoryOf(volume));
        assert.strictEqual(observed6?.bytesCap, 128 * MiB);
        const stale = yield* TestAccess.refusal(
          volumes.updateCap(admin, volume.id, { capBytes: 96 * MiB, revision: 1 }),
        );
        assert.strictEqual(stale, "Conflict");
        const over = yield* TestAccess.refusal(
          volumes.updateCap(admin, volume.id, { capBytes: 2048 * MiB, revision: 2 }),
        );
        assert.strictEqual(over, "VolumeBudgetExceeded");
      }),
    ),
  );

  it.effect("seeds only a path the image declares a VOLUME, never its home directories", () =>
    onNode(({ admin, project, app }) =>
      Effect.gen(function* () {
        const home = yield* createVolume(admin, project, "home");
        const skipped = yield* prepare(admin, home, { unitId: app, path: "/home/app/" });
        assert.strictEqual(skipped.state, "done");
        assert.strictEqual((yield* fetch(home.id)).allocation?.preparation.seed, "skipped");
        const commands = yield* workerCommands;
        assert.deepStrictEqual(
          Arr.filter(commands, (command) => command.includes(" seed ")),
          [],
          "nothing copied up: no .bashrc or .profile from /etc/skel",
        );

        const data = yield* createVolume(admin, project, "data");
        const seeded = yield* prepare(admin, data, {
          unitId: app,
          path: "/var/lib/postgresql/data/",
        });
        assert.strictEqual(seeded.state, "done");
        assert.strictEqual((yield* fetch(data.id)).allocation?.preparation.seed, "done");
      }),
    ),
  );

  it.effect.each([
    { declared: ["/data"], seed: "done" },
    { declared: [], seed: "skipped" },
  ] as const)(
    "pulls a pinned image the node does not hold yet to decide a seed (VOLUME $declared)",
    ({ declared, seed }) =>
      onNode(({ admin, project }) =>
        Effect.gen(function* () {
          const cold = "registry.example/cold@sha256:def";
          const unit = yield* TestAccess.unit(project, "cold");
          const spec = yield* Ids.make("spc");
          yield* TestStore.write(
            SqlClient.SqlClient.use((sql) =>
              Effect.andThen(
                sql`
                INSERT INTO effective_spec
                  (id, unit_id, image_ref, image_digest, spec_json, hash, created_at)
                VALUES (${spec}, ${unit}, ${cold}, ${cold}, ${`{"image":"${cold}"}`}, 'cold', 0)
              `,
                sql`UPDATE unit SET desired_spec_id = ${spec} WHERE id = ${unit}`,
              ),
            ),
          );
          const control = yield* FakeEngineControl;
          yield* control.missingImage(cold, { volumes: declared });
          const data = yield* createVolume(admin, project, "data");
          const prepared = yield* prepare(admin, data, { unitId: unit, path: "/data" });
          assert.strictEqual(prepared.state, "done");
          assert.strictEqual((yield* fetch(data.id)).allocation?.preparation.seed, seed);
        }),
      ),
  );

  it.effect("reads a seed's refusal or overflow from its worker, and hands nothing over", () =>
    onNode(({ admin, project, app, seeds }) =>
      Effect.gen(function* () {
        const small = yield* createVolume(admin, project, "small", { capBytes: 1024 * 1024 });
        const full = yield* TestWorker.resultLine({
          status: "disk_full",
          detail: "the entries take at least 1048576 bytes in 4096-byte blocks",
          footprint: { entries: 2, bytes: 1048576, inodes: 2, contents: 2048 },
        });
        yield* Ref.set(seeds, { exitCode: AllocoWorker.EXIT_DISK_FULL, logs: full });
        const big = yield* prepare(admin, small, { unitId: app, path: "/big" });
        assert.strictEqual(big.state, "failed");
        assert.strictEqual(big.error, "The image's files exceed the volume cap");

        const crowded = yield* createVolume(admin, project, "crowded", { capBytes: 1024 * 1024 });
        const inodes = yield* TestWorker.resultLine({
          status: "disk_full",
          detail: "the entries take at least 1024 inodes",
          footprint: { entries: 1024, bytes: 4096, inodes: 1024, contents: 0 },
        });
        yield* Ref.set(seeds, { exitCode: AllocoWorker.EXIT_DISK_FULL, logs: inodes });
        const many = yield* prepare(admin, crowded, { unitId: app, path: "/many" });
        assert.strictEqual(many.error, "The image's files exceed the volume's file count cap");

        const other = yield* createVolume(admin, project, "other");
        const refused = yield* TestWorker.resultLine({
          status: "refused",
          detail: "the seed path is not a directory in the image",
        });
        yield* Ref.set(seeds, { exitCode: AllocoWorker.EXIT_REFUSED, logs: refused });
        const linked = yield* prepare(admin, other, { unitId: app, path: "/linked" });
        assert.strictEqual(
          linked.error,
          "seeding /linked: the seed path is not a directory in the image",
        );
        const commands = yield* workerCommands;
        assert.deepStrictEqual(
          Arr.map(commands, (command) => command.split(" ")[3]),
          ["seed", "seed", "seed"],
        );

        yield* Ref.set(seeds, undefined);
        const optional = yield* createVolume(admin, project, "optional");
        const absent = yield* TestWorker.resultLine({ status: "ok", seeded: false });
        yield* Ref.set(seeds, { exitCode: 0, logs: absent });
        const skipped = yield* prepare(admin, optional, {
          unitId: app,
          path: "/none",
          optional: true,
        });
        assert.strictEqual(skipped.state, "done");
        const prepared = yield* fetch(optional.id);
        assert.strictEqual(prepared.allocation?.preparation.seed, "skipped");
      }),
    ),
  );

  it.effect(
    "never hands over what a failed seed left, when the next image has nothing to seed",
    () =>
      onNode(({ admin, project, app, seeds }) =>
        Effect.gen(function* () {
          const volume = yield* createVolume(admin, project, "half");
          yield* Ref.set(seeds, { exitCode: 1, logs: "killed half way" });
          const first = yield* prepare(admin, volume, {
            unitId: app,
            path: "/data",
            optional: true,
          });
          assert.strictEqual(first.state, "failed");
          assert.strictEqual((yield* fetch(volume.id)).allocation?.preparation.seed, "started");

          const nothing = yield* TestWorker.resultLine({ status: "ok", seeded: false });
          yield* Ref.set(seeds, { exitCode: 0, logs: nothing });
          const again = yield* prepare(admin, volume, {
            unitId: app,
            path: "/data",
            optional: true,
          });
          assert.strictEqual(again.state, "failed");
          assert.include(again.error, "an earlier seed left part of the image's files");
          const after = (yield* fetch(volume.id)).allocation?.preparation;
          assert.strictEqual(after?.seed, "started");
          assert.notStrictEqual(after?.handOver, true);
        }),
      ),
  );

  it.effect(
    "mounts only matching owners, lists writers, and deletes only unreferenced volumes",
    () =>
      onNode(({ admin, project, paper, lobby }) =>
        Effect.gen(function* () {
          const volumes = yield* Volumes.Volumes;
          const engine = yield* Engine;
          const host = yield* FakeHostControl;
          const shared = yield* createVolume(admin, project, "shared", { shareGroupGid: 2000 });
          yield* prepare(admin, shared);
          const user = { uid: 1000, gid: 1000 };
          yield* mount({
            unitId: paper,
            volumeId: shared.id,
            target: "/data",
            readOnly: false,
            user,
            shareGroupGid: null,
          });
          const conflict = yield* Effect.flip(
            mount({
              unitId: lobby,
              volumeId: shared.id,
              target: "/srv",
              readOnly: true,
              user: { uid: 1001, gid: 1001 },
              shareGroupGid: null,
            }),
          );
          assert.strictEqual(
            conflict.message,
            "The volume belongs to 1000:1000. The server runs as 1001:1001. Use 1000:1000 or declare the same share group in both recipes.",
          );
          yield* mount({
            unitId: lobby,
            volumeId: shared.id,
            target: "/srv",
            readOnly: true,
            user: { uid: 1001, gid: 1001 },
            shareGroupGid: 2000,
          });

          const readDb = yield* ReadDb;
          const writers = yield* readDb.read(VolumeRows.writersOf(shared.id));
          const affected = yield* readDb.read(VolumeRows.affectedMountersOf(shared.id));
          assert.deepStrictEqual(
            Arr.map(writers, (writer) => writer.unitName),
            ["paper"],
          );
          assert.deepStrictEqual(
            Arr.map(affected, (mounter) => mounter.unitName),
            ["lobby", "paper"],
          );

          const inUse = yield* volumes
            .delete(admin, shared.id, { deleteBackups: false })
            .pipe(Effect.flip);
          assert.strictEqual(
            inUse.message,
            "The volume is still mounted by lobby, paper. Unmount it first.",
          );
          const observed9 = yield* host.entry(directoryOf(shared));
          assert.isDefined(observed9);

          yield* TestStore.write(
            SqlClient.SqlClient.use((sql) => sql`DELETE FROM mount WHERE volume_id = ${shared.id}`),
          );
          yield* volumes.delete(admin, shared.id, { deleteBackups: false });
          const observed10 = yield* host.entry(directoryOf(shared));
          assert.isUndefined(observed10);
          const gone = yield* Effect.flip(engine.inspectVolume(`alloco.test.${shared.id}`));
          assert.strictEqual(gone._tag, "EngineNotFound");
          const missing = yield* TestAccess.refusal(volumes.get(admin, shared.id));
          assert.strictEqual(missing, "NotFound");
          const reused = yield* createVolume(admin, project, "shared");
          assert.strictEqual(reused.allocation?.quotaProjectId, VolumeQuota.FIRST_QUOTA_PROJECT);
        }),
      ),
  );

  it.effect("refuses an exclusive volume to a unit with its owner's uid but another gid", () =>
    onNode(({ admin, project, lobby }) =>
      Effect.gen(function* () {
        const volumes = yield* Volumes.Volumes;
        const volume = yield* volumes.create(admin, project, {
          name: "gid-guard",
          capBytes: 64 * MiB,
          ownerUid: 1000,
          ownerGid: 1000,
        });
        const outcome = yield* Effect.result(
          mount({
            unitId: lobby,
            volumeId: volume.id,
            target: "/data",
            readOnly: true,
            user: { uid: 1000, gid: 2000 },
            shareGroupGid: null,
          }),
        );
        assert.strictEqual(
          outcome._tag === "Failure" ? outcome.failure._tag : "Mounted",
          "VolumeOwnershipConflict",
        );
      }),
    ),
  );

  it.effect("gives a volume without an owner to its first mounter, and to nobody else", () =>
    onNode(({ admin, project, paper, lobby }) =>
      Effect.gen(function* () {
        const volumes = yield* Volumes.Volumes;
        const half = yield* TestAccess.refusal(
          volumes.create(admin, project, { name: "half", capBytes: 64 * MiB, ownerUid: 1000 }),
        );
        assert.strictEqual(half, "Invalid");
        const fresh = yield* volumes.create(admin, project, { name: "fresh", capBytes: 64 * MiB });
        assert.isNull(fresh.owner);

        // Never mounted, it has no owner to prepare it for.
        const unprepared = yield* prepare(admin, fresh);
        assert.strictEqual(unprepared.state, "failed");
        assert.include(unprepared.error ?? "", "has no owner until a server mounts it");

        const app = { uid: 1001, gid: 1001 };
        const adopted = yield* mount({
          unitId: paper,
          volumeId: fresh.id,
          target: "/data",
          readOnly: false,
          user: app,
          shareGroupGid: null,
        });
        assert.deepStrictEqual(adopted.owner, app);
        assert.strictEqual(adopted.revision, fresh.revision + 1);

        const other = yield* Effect.flip(
          mount({
            unitId: lobby,
            volumeId: fresh.id,
            target: "/srv",
            readOnly: true,
            user: { uid: 2000, gid: 2000 },
            shareGroupGid: null,
          }),
        );
        assert.strictEqual(other._tag, "VolumeOwnershipConflict");
        assert.include(other.message, "belongs to 1001:1001");

        const commits = yield* CommitCoordinator;
        const foreign = yield* Effect.flip(
          commits.commit(
            Effect.as(VolumeMounts.refuseForeignMounts(paper, { uid: 2000, gid: 2000 }), {
              result: undefined,
            }),
          ),
        );
        assert.strictEqual(foreign._tag, "VolumeOwnershipConflict");
        yield* commits.commit(
          Effect.as(VolumeMounts.refuseForeignMounts(paper, app), { result: undefined }),
        );
      }),
    ),
  );

  it.effect(
    "renders managed files outside every volume 0644, secret-bearing ones 0400 to the unit's uid",
    () =>
      onNode(({ admin, project, paper }) =>
        Effect.gen(function* () {
          const files = yield* ManagedFiles;
          const patches = yield* KeyPatches;
          const variables = yield* Variables;
          const host = yield* FakeHostControl;
          const volume = yield* createVolume(admin, project, "world");
          yield* prepare(admin, volume);
          const user = { uid: 1000, gid: 1000 };
          yield* mount({
            unitId: paper,
            volumeId: volume.id,
            target: "/data",
            readOnly: false,
            user,
            shareGroupGid: null,
          });
          yield* variables.edit(admin, { kind: "unit", id: paper }, [
            { op: "set", key: "RCON_PASSWORD", kind: "secret", value: "hunter2" },
            { op: "set", key: "MOTD", kind: "value", value: "hello" },
          ]);
          const plain = yield* files.create(admin, paper, {
            target: "/etc/paper/ops.json",
            content: "[]",
          });
          const secret = yield* files.create(admin, paper, {
            target: "/etc/paper/rcon.properties",
            content: "rcon.password={{RCON_PASSWORD}}\nmotd={{ MOTD }} on {{ALLOCO_PORT_GAME}}\n",
          });
          assert.isFalse(secret.large);
          const tooLarge = yield* TestAccess.refusal(
            files.create(admin, paper, {
              target: "/data/big",
              content: Str.repeat(4 * MiB + 1)("x"),
            }),
          );
          assert.strictEqual(tooLarge, "Invalid");
          const syntax = yield* TestAccess.refusal(
            files.create(admin, paper, { target: "/data/t", content: "{{a.b}}" }),
          );
          assert.strictEqual(syntax, "TemplateError");
          yield* patches.set(admin, paper, {
            target: "/data/server.properties",
            format: "properties",
            entries: [{ key: "pvp", value: false }],
          });
          const collision = yield* TestAccess.refusal(
            files.create(admin, paper, { target: "/data/server.properties", content: "" }),
          );
          assert.strictEqual(collision, "Conflict");

          const inputs = {
            builtins: {
              organisation: "acme",
              project: "games",
              server: "paper",
              domain: null,
              ports: [
                { name: "game", containerPort: 25_565, protocol: "tcp" as const, hostPort: 25_565 },
              ],
            },
          };
          const verify = yield* TestAccess.refusal(files.verifySources(paper));
          assert.strictEqual(verify, "NotFound");
          // A secret never lands on a disk: refused where the managed folder is not in memory.
          yield* host.setInMemory(MANAGED, false);
          const onDisk = yield* files
            .materialize(paper, inputs, {
              uid: containerUid(user.uid),
              gid: containerGid(user.gid),
            })
            .pipe(Effect.flip);
          assert.deepInclude(onDisk, { _tag: "Conflict", code: "unit_not_startable" });
          assert.include(
            onDisk._tag === "Conflict" ? onDisk.detail : "",
            `/etc/paper/rcon.properties holds a secret, and this node keeps managed files on a disk at ${MANAGED}.`,
          );
          const unwritten = yield* host.entry(`${MANAGED}/${paper}`);
          assert.isUndefined(unwritten, "nothing is written, not even the plain file");
          yield* host.setInMemory(MANAGED, true);
          const mounts = yield* files.materialize(paper, inputs, {
            uid: containerUid(user.uid),
            gid: containerGid(user.gid),
            usernsRemapOffset: 100_000,
          });
          assert.deepStrictEqual(
            Arr.map(mounts, (one) => [one.mount.target, one.containsSecret]),
            [
              ["/etc/paper/ops.json", false],
              ["/etc/paper/rcon.properties", true],
            ],
          );
          yield* files.verifySources(paper);
          const observed14 = yield* host.entry(`${MANAGED}/${paper}/${secret.id}`);
          assert.deepInclude(observed14, {
            mode: FileMode.fromStat(0o400),
            uid: hostUid(101_000),
            gid: hostGid(101_000),
          });
          const observed15 = yield* host.entry(`${MANAGED}/${paper}/${plain.id}`);
          assert.deepInclude(observed15, {
            mode: FileMode.fromStat(0o644),
            uid: hostUid(0),
          });
          const observed16 = yield* host.entry(`${MANAGED}/${paper}`);
          assert.deepInclude(observed16, { mode: FileMode.fromStat(0o700), uid: hostUid(0) });
          assert.isFalse(plain.executable);
          const plainScript = yield* files.update(admin, paper, plain.id, { executable: true });
          assert.isTrue(plainScript.executable);
          yield* files.update(admin, paper, secret.id, { executable: true });
          yield* files.materialize(paper, inputs, {
            uid: containerUid(user.uid),
            gid: containerGid(user.gid),
            usernsRemapOffset: 100_000,
          });
          const executablePlain = yield* host.entry(`${MANAGED}/${paper}/${plain.id}`);
          assert.deepInclude(executablePlain, {
            mode: FileMode.fromStat(0o755),
            uid: hostUid(0),
            gid: hostGid(0),
          });
          const executableSecret = yield* host.entry(`${MANAGED}/${paper}/${secret.id}`);
          assert.deepInclude(executableSecret, {
            mode: FileMode.fromStat(0o500),
            uid: hostUid(101_000),
            gid: hostGid(101_000),
          });
          const written = yield* host.entry(`${MANAGED}/${paper}/${secret.id}`);
          assert.strictEqual(
            text(written?.type === "file" ? written.content : undefined),
            "rcon.password=hunter2\nmotd=hello on 25565\n",
          );

          // Outside every volume, nothing lands in one.
          const dir = directoryOf(volume);
          const outside = yield* host.entry(`${dir}/paper`);
          assert.isUndefined(outside);
          yield* files.delete(admin, paper, secret.id);
          const observed17 = yield* host.entry(`${MANAGED}/${paper}/${secret.id}`);
          assert.isUndefined(observed17);
        }),
      ),
  );

  it.effect(
    "writes managed files inside a volume as its owner before a start, and only there",
    () =>
      onNode(({ admin, project, paper }) =>
        Effect.gen(function* () {
          const files = yield* ManagedFiles;
          const variables = yield* Variables;
          const host = yield* FakeHostControl;
          const volume = yield* createVolume(admin, project, "world");
          yield* prepare(admin, volume);
          const dir = directoryOf(volume);
          const user = { uid: 1000, gid: 1000 };
          yield* mount({
            unitId: paper,
            volumeId: volume.id,
            target: "/data",
            readOnly: false,
            user,
            shareGroupGid: null,
          });
          yield* variables.edit(admin, { kind: "unit", id: paper }, [
            { op: "set", key: "RCON_PASSWORD", kind: "secret", value: "hunter2" },
          ]);
          const plain = yield* files.create(admin, paper, {
            target: "/data/ops.json",
            content: "[]",
          });
          yield* files.create(admin, paper, {
            target: "/data/config/rcon.properties",
            content: "rcon.password={{RCON_PASSWORD}}\n",
          });
          const inputs = { builtins: BUILTINS };
          // None is bind-mounted: the container is made without them.
          const mounts = yield* files.materialize(paper, inputs, {
            uid: containerUid(user.uid),
            gid: containerGid(user.gid),
          });
          assert.deepStrictEqual(mounts, []);
          yield* files.writeIntoVolumes(paper, inputs);
          const folder = yield* host.entry(`${dir}/config`);
          assert.deepInclude(folder, {
            type: "directory",
            uid: hostUid(1000),
            gid: hostGid(1000),
            mode: FileMode.fromStat(0o755),
          });
          const ops = yield* host.entry(`${dir}/ops.json`);
          assert.deepInclude(ops, {
            uid: hostUid(1000),
            gid: hostGid(1000),
            mode: FileMode.fromStat(0o644),
          });
          const secret = yield* host.entry(`${dir}/config/rcon.properties`);
          assert.deepInclude(secret, {
            uid: hostUid(1000),
            gid: hostGid(1000),
            mode: FileMode.fromStat(0o400),
          });
          assert.strictEqual(
            text(secret?.type === "file" ? secret.content : undefined),
            "rcon.password=hunter2\n",
          );
          const unbound = yield* host.entry(`${MANAGED}/${paper}`);
          assert.isUndefined(unbound);
          // What the volume's backups leave out: exactly these two.
          const excluded = yield* (yield* ReadDb).read(managedPathsIn(volume.id));
          assert.deepStrictEqual(excluded, ["config/rcon.properties", "ops.json"]);

          // A hand edit is written over at the next start.
          yield* host.addFile(`${dir}/ops.json`, encoder.encode("[1]"), {
            uid: hostUid(1000),
            gid: hostGid(1000),
          });
          yield* files.writeIntoVolumes(paper, inputs);
          const again = yield* host.entry(`${dir}/ops.json`);
          assert.strictEqual(text(again?.type === "file" ? again.content : undefined), "[]");

          // Removed from configuration, a plain file stays as it lies: alloco only stops writing it.
          yield* files.delete(admin, paper, plain.id);
          const kept = yield* host.entry(`${dir}/ops.json`);
          assert.strictEqual(text(kept?.type === "file" ? kept.content : undefined), "[]");
          const after = yield* (yield* ReadDb).read(managedPathsIn(volume.id));
          assert.deepStrictEqual(after, ["config/rcon.properties"]);
        }),
      ),
  );

  it.effect(
    "refuses a managed file over a symlink, a folder, the mount point, a read-only mount or alloco's names",
    () =>
      onNode(({ admin, project, paper }) =>
        Effect.gen(function* () {
          const files = yield* ManagedFiles;
          const host = yield* FakeHostControl;
          const [world, maps] = yield* Effect.all(
            [createVolume(admin, project, "world"), createVolume(admin, project, "maps")],
            { concurrency: 1 },
          );
          yield* prepare(admin, world);
          yield* prepare(admin, maps);
          const dir = directoryOf(world);
          const user = { uid: 1000, gid: 1000 };
          yield* mount({
            unitId: paper,
            volumeId: world.id,
            target: "/data",
            readOnly: false,
            user,
            shareGroupGid: null,
          });
          yield* mount({
            unitId: paper,
            volumeId: maps.id,
            target: "/maps",
            readOnly: true,
            user,
            shareGroupGid: null,
          });
          yield* host.addSymlink(`${dir}/link.json`, "/etc/passwd");
          yield* host.addSymlink(`${dir}/out`, "/etc");
          yield* host.addDirectory(`${dir}/folder.json`);
          yield* host.addFile(`${dir}/file`, encoder.encode("x"), {
            uid: hostUid(1000),
            gid: hostGid(1000),
          });
          const commits = yield* CommitCoordinator;
          const refusal = Effect.fn("refusal")(function* (target: string, landsAt = target) {
            const made = yield* files.create(admin, paper, { target, content: "{}" });
            if (landsAt !== target) {
              // A save refuses this target: only a place appearing under the file reaches it.
              yield* commits.commit(
                SqlClient.SqlClient.use((sql) =>
                  Effect.as(
                    sql`UPDATE managed_file SET target = ${landsAt} WHERE id = ${made.id}`,
                    { result: undefined },
                  ),
                ),
              );
            }
            const refused = yield* Effect.flip(
              files.writeIntoVolumes(paper, { builtins: BUILTINS }),
            );
            yield* files.delete(admin, paper, made.id);
            return refused._tag === "FilesPathRefused" ? refused.message : refused._tag;
          });
          assert.deepStrictEqual(
            [
              yield* refusal("/data/link.json"),
              yield* refusal("/data/out/hosts"),
              yield* refusal("/data/folder.json"),
              yield* refusal("/data/file/inner.json"),
              yield* refusal("/maps/a.json"),
              yield* refusal("/data"),
              yield* refusal("/data/plain.json", "/data/.alloco-1.tmp"),
            ],
            [
              "/data/link.json: it passes through a symbolic link",
              "/data/out/hosts: it passes through a symbolic link",
              "/data/folder.json: a directory is in the way",
              "/data/file/inner.json: a parent path is a file, not a folder. Choose another path.",
              "/maps/a.json: the server mounts this volume read-only",
              "/data: the volume's own mount point",
              "/data/.alloco-1.tmp: this name is reserved for alloco. Choose another path.",
            ],
          );
          // Nothing was followed: the symlinks still point where they did, and nothing landed.
          const link = yield* host.entry(`${dir}/link.json`);
          const folder = yield* host.entry(`${dir}/folder.json`);
          assert.deepInclude(link, { type: "symlink" });
          assert.deepInclude(folder, { type: "directory" });
        }),
      ),
  );

  it.effect(
    "patches managed keys before start, warns on what it cannot set, and settles drift",
    () =>
      onNode(({ admin, project, paper }) =>
        Effect.gen(function* () {
          const patches = yield* KeyPatches;
          const files = yield* ManagedFiles;
          const variables = yield* Variables;
          const host = yield* FakeHostControl;
          const volume = yield* createVolume(admin, project, "world");
          yield* prepare(admin, volume);
          const dir = directoryOf(volume);
          yield* mount({
            unitId: paper,
            volumeId: volume.id,
            target: "/data",
            readOnly: false,
            user: { uid: 1000, gid: 1000 },
            shareGroupGid: null,
          });
          yield* variables.edit(admin, { kind: "unit", id: paper }, [
            { op: "set", key: "RCON_PASSWORD", kind: "secret", value: "hunter2" },
          ]);
          yield* host.addFile(
            `${dir}/server.properties`,
            encoder.encode("# kept\nmotd=old\npvp=true\n"),
            { uid: hostUid(1000), gid: hostGid(1000) },
          );
          yield* host.addDirectory(`${dir}/config`);

          const secret = yield* patches
            .set(admin, paper, {
              target: "/data/server.properties",
              format: "properties",
              entries: [{ key: "rcon.password", value: "{{RCON_PASSWORD}}" }],
            })
            .pipe(Effect.flip);
          assert.include(secret.message, "{{RCON_PASSWORD}} is a secret");
          yield* files.create(admin, paper, { target: "/data/ops.json", content: "[]" });
          const collision = yield* TestAccess.refusal(
            patches.set(admin, paper, {
              target: "/data/ops.json",
              format: "json",
              entries: [{ key: "a", value: 1 }],
            }),
          );
          assert.strictEqual(collision, "Conflict");

          yield* patches.set(admin, paper, {
            target: "/data/server.properties",
            format: "properties",
            entries: [
              { key: "motd", value: "{{ALLOCO_SERVER}} server{{OPTIONAL_SUFFIX}}" },
              { key: "server-port", value: 25_566 },
            ],
          });
          yield* patches.set(admin, paper, {
            target: "/data/config/paper.yml",
            format: "yaml",
            entries: [{ key: "settings.view-distance", value: 8 }],
          });
          yield* patches.set(admin, paper, {
            target: "/data/outside/x.json",
            format: "json",
            entries: [{ key: "a", value: 1 }],
          });
          yield* patches.set(admin, paper, {
            target: "/etc/hosts.json",
            format: "json",
            entries: [{ key: "a", value: 1 }],
          });

          const inputs = {
            optional: new Set(["OPTIONAL_SUFFIX"]),
            builtins: {
              organisation: "acme",
              project: "games",
              server: "paper",
              domain: null,
              ports: [],
            },
          };
          const report = yield* patches.apply(paper, inputs);
          assert.deepStrictEqual(report.files, [
            {
              target: "/data/config/paper.yml",
              applied: ["settings.view-distance"],
              written: true,
            },
            { target: "/data/outside/x.json", applied: [], written: false },
            { target: "/data/server.properties", applied: ["motd", "server-port"], written: true },
            { target: "/etc/hosts.json", applied: [], written: false },
          ]);
          assert.deepStrictEqual(
            Arr.map(report.warnings, (warning) => warning.target),
            ["/data/outside/x.json", "/etc/hosts.json"],
          );
          const properties = yield* host.entry(`${dir}/server.properties`);
          assert.strictEqual(
            text(properties?.type === "file" ? properties.content : undefined),
            "# kept\nmotd=paper server\npvp=true\nserver-port=25566\n",
          );
          assert.deepInclude(properties, { uid: hostUid(1000), gid: hostGid(1000) });
          const yaml = yield* host.entry(`${dir}/config/paper.yml`);
          assert.strictEqual(
            text(yaml?.type === "file" ? yaml.content : undefined),
            "settings:\n  view-distance: 8\n",
          );
          assert.deepInclude(yaml, { uid: hostUid(1000), mode: FileMode.fromStat(0o644) });
          const unchanged = yield* patches.apply(paper, inputs);
          assert.isFalse(Arr.some(unchanged.files, (file) => file.written));

          yield* host.addFile(
            `${dir}/server.properties`,
            encoder.encode("# kept\nmotd=hand edited\npvp=true\nserver-port=25566\n"),
            { uid: hostUid(1000), gid: hostGid(1000) },
          );
          // A hand edit is overwritten by the next apply: alloco's keys win at every start.
          const again = yield* patches.apply(paper, inputs);
          assert.isTrue(
            Arr.some(
              again.files,
              (file) => file.target === "/data/server.properties" && file.written,
            ),
          );
          const restored = yield* host.entry(`${dir}/server.properties`);
          assert.strictEqual(
            text(restored?.type === "file" ? restored.content : undefined),
            "# kept\nmotd=paper server\npvp=true\nserver-port=25566\n",
          );
        }),
      ),
  );

  it.effect("keeps sweeping caps past a volume whose kernel call fails, logging it once", () =>
    onNode(({ admin, project }) =>
      Effect.gen(function* () {
        const volumes = yield* Volumes.Volumes;
        const host = yield* FakeHostControl;
        const commits = yield* CommitCoordinator;
        const made = yield* Effect.forEach(
          ["first", "middle", "last"],
          (name) => createVolume(admin, project, name),
          { concurrency: 1 },
        );
        yield* Effect.forEach(made, (volume) => prepare(admin, volume), { concurrency: 1 });
        const prepared = yield* Effect.forEach(made, (volume) => fetch(volume.id), {
          concurrency: 1,
        });
        const ids = Arr.map(prepared, (volume) => volume.id);
        const dirs = Arr.map(prepared, directoryOf);
        const middle = ids.slice(1, 2);
        const [, middleDir = ""] = dirs;
        // Caps committed while the kernel call never ran, as after a crash.
        yield* commits.commit(
          SqlClient.SqlClient.use((sql) =>
            Effect.as(sql`UPDATE volume SET cap_bytes = ${96 * MiB}, revision = revision + 1`, {
              result: undefined,
            }),
          ),
        );
        yield* host.failQuota(middleDir, "EPERM");
        const lines: Array<{ readonly message: unknown; readonly annotations: unknown }> = [];
        const capture = EffectLogger.make(({ message, fiber }) => {
          lines.push({ message, annotations: fiber.getRef(References.CurrentLogAnnotations) });
        });
        const sweep = volumes.reconcilePendingQuotas.pipe(
          Effect.provideService(EffectLogger.CurrentLoggers, new Set([capture])),
        );
        const kernelCaps = Effect.forEach(
          dirs,
          (dir) => Effect.map(host.quotaOf(dir), (quota) => quota?.bytesCap),
          { concurrency: 1 },
        );

        // Whatever order the sweep takes them in, it goes on past the one that fails.
        const swept = yield* sweep;
        assert.sameMembers([...swept], ids);
        const partly = yield* kernelCaps;
        assert.deepStrictEqual(partly, [96 * MiB, 64 * MiB, 96 * MiB]);
        const retried = yield* sweep;
        assert.deepStrictEqual(retried, middle);
        const failed = Arr.filter(lines, (line) =>
          Arr.isArray(line.message)
            ? line.message.includes("volume.quota.failed")
            : line.message === "volume.quota.failed",
        );
        assert.lengthOf(failed, 1, "a lasting failure logs once");
        assert.deepInclude(failed[0]?.annotations, { volumeId: middle[0], errno: "EPERM" });

        yield* host.failQuota(middleDir, undefined);
        const repaired = yield* sweep;
        assert.deepStrictEqual(repaired, middle);
        const caps = yield* kernelCaps;
        assert.deepStrictEqual(caps, [96 * MiB, 96 * MiB, 96 * MiB]);
        const settled = yield* sweep;
        assert.deepStrictEqual(settled, []);
      }),
    ),
  );

  it.effect(
    "reconciles the kernel quota with the committed cap: replay, startup and concurrent caps",
    () =>
      onNode(({ admin, project }) =>
        Effect.gen(function* () {
          const volumes = yield* Volumes.Volumes;
          const host = yield* FakeHostControl;
          const commits = yield* CommitCoordinator;
          const volume = yield* createVolume(admin, project, "world");
          yield* prepare(admin, volume);
          const dir = directoryOf(volume);
          const kernelCap = Effect.map(host.quotaOf(dir), (quota) => quota?.bytesCap);
          const applied = Effect.map(
            fetch(volume.id),
            (found) => found.allocation?.preparation.appliedCapBytes,
          );
          /** What the kernel holds, and what the allocation says it holds. */
          const caps = Effect.all([kernelCap, applied], { concurrency: 1 });
          /** A cap asked over the volume as it is read now. */
          const capTo = (capBytes: number) =>
            Effect.flatMap(fetch(volume.id), (read) =>
              volumes.updateCap(admin, volume.id, { capBytes, revision: read.revision }),
            );

          // The kernel refuses: the cap is committed, the quota stays, and a retry repairs it.
          yield* host.failQuota(dir, "EIO");
          const raise = { capBytes: 96 * MiB, revision: (yield* fetch(volume.id)).revision };
          const failed = yield* Effect.flip(volumes.updateCap(admin, volume.id, raise));
          assert.strictEqual(failed._tag, "QuotaError");
          const committed = yield* fetch(volume.id);
          assert.strictEqual(committed.capBytes, 96 * MiB);
          const caps1 = yield* caps;
          assert.deepStrictEqual(caps1, [64 * MiB, 64 * MiB]);
          yield* host.failQuota(dir, undefined);
          yield* volumes.updateCap(admin, volume.id, raise);
          const caps2 = yield* caps;
          assert.deepStrictEqual(caps2, [96 * MiB, 96 * MiB]);

          // A crash between commit and kernel call: startup recovery finds and finishes it.
          yield* host.failQuota(dir, "EIO");
          yield* Effect.flip(capTo(112 * MiB));
          yield* host.failQuota(dir, undefined);
          const recovered = yield* volumes.reconcilePendingQuotas;
          assert.deepStrictEqual(recovered, [volume.id]);
          const recoveredCap = yield* kernelCap;
          assert.strictEqual(recoveredCap, 112 * MiB);
          const nothing = yield* volumes.reconcilePendingQuotas;
          assert.deepStrictEqual(nothing, []);

          // A newer cap commits while the kernel takes the older one: the newer one wins.
          yield* host.interceptOnce(
            "setVolumeQuota",
            dir,
            Effect.orDie(
              commits.commit(
                SqlClient.SqlClient.use((sql) =>
                  Effect.as(
                    sql`
                    UPDATE volume SET cap_bytes = ${128 * MiB}, revision = revision + 1
                    WHERE id = ${volume.id}
                  `,
                    { result: undefined },
                  ),
                ),
              ),
            ),
          );
          yield* capTo(120 * MiB);
          const caps3 = yield* caps;
          assert.deepStrictEqual(caps3, [128 * MiB, 128 * MiB]);

          // Bouncing cap back to the last recorded value after an unrecorded kernel change still reconciles.
          yield* commits.commit(
            SqlClient.SqlClient.use((sql) =>
              Effect.as(
                sql`
                UPDATE volume SET cap_bytes = ${64 * MiB}, revision = revision + 1
                WHERE id = ${volume.id}
              `,
                { result: undefined },
              ),
            ),
          );
          yield* volumes.reconcileQuota(volume.id);
          // Simulate kernel at 96 MiB while allocation still records 64 MiB @ previous revision,
          // then desired cap commits back to 64 MiB (next revision).
          const realHost = yield* Host;
          yield* realHost.setVolumeQuota(dir, {
            projectId: VolumeQuota.FIRST_QUOTA_PROJECT,
            bytesCap: 96 * MiB,
            inodesCap: ProjectQuota.inodeCapOf(96 * MiB),
          });
          yield* commits.commit(
            SqlClient.SqlClient.use((sql) =>
              Effect.as(
                sql`
                UPDATE volume SET cap_bytes = ${64 * MiB}, revision = revision + 1
                WHERE id = ${volume.id}
              `,
                { result: undefined },
              ),
            ),
          );
          const bounced = yield* volumes.reconcilePendingQuotas;
          assert.deepStrictEqual(bounced, [volume.id]);
          const bouncedKernel = yield* kernelCap;
          assert.strictEqual(bouncedKernel, 64 * MiB);

          // Racing updates converge on whichever committed last; one read before another's
          // commit is refused as stale.
          const raced = yield* Effect.all(
            Arr.map([100, 140, 90], (mib) => Effect.exit(capTo(mib * MiB))),
            { concurrency: "unbounded" },
          );
          assert.isTrue(Arr.some(raced, (exit) => exit._tag === "Success"));
          const settled = yield* fetch(volume.id);
          const caps4 = yield* caps;
          assert.deepStrictEqual(caps4, [settled.capBytes, settled.capBytes]);
        }),
      ),
  );

  it.effect("writes managed files into a shared volume for its share group", () =>
    onNode(({ admin, project, paper }) =>
      Effect.gen(function* () {
        const files = yield* ManagedFiles;
        const variables = yield* Variables;
        const host = yield* FakeHostControl;
        const shared = yield* createVolume(admin, project, "shared", { shareGroupGid: 2000 });
        yield* prepare(admin, shared);
        const dir = directoryOf(shared);
        yield* mount({
          unitId: paper,
          volumeId: shared.id,
          target: "/data",
          readOnly: false,
          user: { uid: 2001, gid: 2001 },
          shareGroupGid: 2000,
        });
        yield* variables.edit(admin, { kind: "unit", id: paper }, [
          { op: "set", key: "TOKEN", kind: "secret", value: "s3cret" },
        ]);
        yield* files.create(admin, paper, { target: "/data/.alloco/motd", content: "hi" });
        yield* files.create(admin, paper, {
          target: "/data/.alloco/token",
          content: "{{TOKEN}}",
        });
        yield* files.writeIntoVolumes(paper, { builtins: BUILTINS });
        const folder = yield* host.entry(`${dir}/.alloco`);
        assert.deepInclude(folder, { type: "directory", gid: hostGid(2000) });
        assert.strictEqual(folder?.type === "directory" ? folder.mode : 0, 0o2775);
        const plain = yield* host.entry(`${dir}/.alloco/motd`);
        assert.deepInclude(plain, { gid: hostGid(2000), mode: FileMode.fromStat(0o664) });
        const secret = yield* host.entry(`${dir}/.alloco/token`);
        assert.deepInclude(secret, { gid: hostGid(2000), mode: FileMode.fromStat(0o440) });
      }),
    ),
  );

  it.effect(
    "never patches a file on a read-only mount, and keeps a key changed mid-drift-check",
    () =>
      onNode(({ admin, project, paper, lobby }) =>
        Effect.gen(function* () {
          const patches = yield* KeyPatches;
          const host = yield* FakeHostControl;
          const volume = yield* createVolume(admin, project, "world");
          yield* prepare(admin, volume);
          const dir = directoryOf(volume);
          const user = { uid: 1000, gid: 1000 };
          yield* mount({
            unitId: paper,
            volumeId: volume.id,
            target: "/data",
            readOnly: false,
            user,
            shareGroupGid: null,
          });
          yield* mount({
            unitId: lobby,
            volumeId: volume.id,
            target: "/srv",
            readOnly: true,
            user,
            shareGroupGid: null,
          });
          yield* host.addFile(`${dir}/server.properties`, encoder.encode("motd=hand\npvp=true\n"), {
            uid: hostUid(user.uid),
            gid: hostGid(user.gid),
          });
          const inputs = {
            builtins: {
              organisation: "acme",
              project: "games",
              server: "lobby",
              domain: null,
              ports: [],
            },
          };

          yield* patches.set(admin, lobby, {
            target: "/srv/server.properties",
            format: "properties",
            entries: [{ key: "pvp", value: false }],
          });
          const readOnly = yield* patches.apply(lobby, inputs);
          assert.deepStrictEqual(readOnly, {
            files: [{ target: "/srv/server.properties", applied: [], written: false }],
            warnings: [
              {
                target: "/srv/server.properties",
                key: null,
                reason: "the target is on a read-only mount",
              },
            ],
          });
          const untouched = yield* host.entry(`${dir}/server.properties`);
          assert.strictEqual(
            text(untouched?.type === "file" ? untouched.content : undefined),
            "motd=hand\npvp=true\n",
          );
        }),
      ),
  );

  it.effect("owns host files through the userns-remap offset, while workers keep plain ids", () =>
    onNode(
      ({ admin, project, paper, app }) =>
        Effect.gen(function* () {
          const host = yield* FakeHostControl;
          const patches = yield* KeyPatches;
          const commits = yield* CommitCoordinator;
          const volume = yield* createVolume(admin, project, "pgdata");
          const dir = directoryOf(volume);
          const done = yield* prepare(admin, volume, { unitId: app, path: "/data" });
          assert.strictEqual(done.state, "done");
          const observedDir = yield* host.entry(dir);
          assert.deepInclude(observedDir, {
            type: "directory",
            uid: hostUid(101_000),
            gid: hostGid(101_000),
            mode: FileMode.fromStat(0o750),
          });
          const commands = yield* workerCommands;
          assert.match(
            commands[0] ?? "",
            /^0:0 \[CHOWN,DAC_OVERRIDE\] \+ seed .*"owner":\{"gid":1000,"uid":1000\}/u,
          );
          assert.strictEqual(commands[1], "0:0 [CHOWN,DAC_READ_SEARCH] + chown -R -h 1000:1000 /v");

          // Newly created key-patch files also receive host uid/gid shifted by usernsRemapOffset.
          yield* commits.commit(
            Effect.as(
              VolumeMounts.attachMount({
                unitId: paper,
                volumeId: volume.id,
                target: "/data",
                readOnly: false,
                user: { uid: 1000, gid: 1000 },
                shareGroupGid: null,
              }),
              { result: undefined },
            ),
          );
          yield* patches.set(admin, paper, {
            target: "/data/new.properties",
            format: "properties",
            entries: [{ key: "motd", value: "remapped" }],
          });
          const applied = yield* patches.apply(paper, {
            builtins: {
              organisation: "acme",
              project: "games",
              server: "paper",
              domain: null,
              ports: [],
            },
          });
          assert.deepStrictEqual(applied.warnings, []);
          const createdPatch = yield* host.entry(`${dir}/new.properties`);
          assert.deepInclude(createdPatch, {
            type: "file",
            uid: hostUid(101_000),
            gid: hostGid(101_000),
            mode: FileMode.fromStat(0o644),
          });
        }),
      { usernsRemapOffset: 100_000 },
    ),
  );

  it.effect("refuses a volume mounted inside another's path, either way round", () =>
    onNode(({ admin, project, paper, lobby }) =>
      Effect.gen(function* () {
        const [world, region, other] = yield* Effect.all(
          [
            createVolume(admin, project, "world"),
            createVolume(admin, project, "region"),
            createVolume(admin, project, "other"),
          ],
          { concurrency: 1 },
        );
        const user = { uid: 1000, gid: 1000 };
        const at = (unitId: Ids.UnitId, volumeId: Ids.VolumeId, target: string) =>
          mount({ unitId, volumeId, target, readOnly: false, user, shareGroupGid: null });
        const refused = Effect.fn("refused")(function* (
          unitId: Ids.UnitId,
          volumeId: Ids.VolumeId,
          target: string,
        ) {
          const error = yield* Effect.flip(at(unitId, volumeId, target));
          return error.message;
        });
        yield* at(paper, world.id, "/data");
        const inside = yield* refused(paper, region.id, "/data/world/region");
        const same = yield* refused(paper, region.id, "/data");
        const unnormal = yield* refused(paper, region.id, "/data/../etc");
        assert.deepStrictEqual(
          [inside, same, unnormal],
          [
            "/data/world/region: overlaps the mount at /data",
            "/data: this server already mounts this volume or uses this path",
            "/data/../etc: use an absolute, normalized mount path",
          ],
        );
        yield* at(lobby, region.id, "/srv/maps/region");
        const around = yield* refused(lobby, other.id, "/srv");
        assert.strictEqual(around, "/srv: overlaps the mount at /srv/maps/region");
        // Side by side is fine, and so is the same path on another server.
        yield* at(paper, region.id, "/data-region");
        yield* at(lobby, other.id, "/data");
        const recorded = yield* TestAccess.select`
          SELECT unit_id, target FROM mount ORDER BY unit_id, target
        `;
        assert.strictEqual(recorded.length, 4);
      }),
    ),
  );
});
