import { FileMode, Ownership, Ids } from "@alloco/contract";
import * as EventBus from "@alloco/core/events/EventBus.ts";
import { ConsoleBroker } from "@alloco/runtime/console/ConsoleBroker.ts";
import * as Cgroups from "@alloco/runtime/engine/Cgroups.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { EngineConflict, EngineError } from "@alloco/runtime/engine/EngineErrors.ts";
import type { EngineShape } from "@alloco/runtime/engine/EngineTypes.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label, objectName } from "@alloco/runtime/engine/Labels.ts";
import { unitContainerName } from "@alloco/runtime/engine/UnitContainer.ts";
import { installationTag, straysOf } from "@alloco/runtime/engine/UnitContainer.ts";
import * as FakeHost from "@alloco/runtime/host/FakeHost.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { hostGid, hostUid } from "@alloco/runtime/host/Ownership.ts";
import { QuotaGuard } from "@alloco/runtime/host/QuotaGuard.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Queue from "effect/Queue";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Str from "effect/String";
import * as TestClock from "effect/testing/TestClock";
import { expectTypeOf } from "vitest";

import { Authenticator } from "#access/Authenticator.ts";
import { Organisations } from "#access/OrganisationService.ts";
import * as TestAccess from "#access/TestAccess.ts";
import * as BuildObjects from "#builds/BuildObjects.ts";
import * as FakeBuildKit from "#builds/FakeBuildKit.ts";
import { Units } from "#catalog/UnitService.ts";
import { Variables } from "#catalog/VariableService.ts";
import { CaddySync } from "#domains/CaddySync.ts";
import * as GatewayPorts from "#domains/GatewayPorts.ts";
import { holdUnit } from "#ops/Holds.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as RecipeParser from "#recipes/format/Parser.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import * as VolumeProvisioner from "#storage/VolumeProvisioner.ts";
import * as Volumes from "#storage/VolumeService.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { FailpointsControl } from "#store/FailpointsControl.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";
import { organisationBudgets } from "#system/BudgetChecks.ts";
import { gatewayPorts } from "#system/GatewayChecks.ts";
import { lsm, managedFiles, storageHeadroom, projectQuotas } from "#system/HostChecks.ts";
import { MetricsLoop } from "#system/MetricsLoop.ts";
import { asOf, NodeHealth, PROBE_EVERY_MS, STALE_AFTER_MS } from "#system/NodeHealth.ts";
import { NodeProbe } from "#system/NodeProbe.ts";
import { parseSeccompGuardOutput, seccomp, SECCOMP_GUARD_OK_LINE } from "#system/SeccompGuard.ts";

import { EnginePhase } from "./EnginePhase.ts";
import { EngineWatcher } from "./EngineWatcher.ts";
import * as LostVolumes from "./LostVolumes.ts";
import { NOT_ENOUGH_BUDGET } from "./reconciler/Causes.ts";
import type { UnitStarts } from "./reconciler/StartAdmission.ts";
import { backedUp, expectValue } from "./TestLifecycle.ts";
import {
  awaitActivity,
  awaitStarted,
  budgetOf,
  cell,
  check,
  expectRuntime,
  containerOf,
  desire,
  exactRuns,
  GiB,
  historyOf,
  holdByOperation,
  IMAGE,
  isRunning,
  killedInto,
  MANAGED,
  MiB,
  mount,
  onMachine,
  onNode,
  recorded,
  RING_HORIZON_MS,
  runsOf,
  runtimeOf,
  runningServer,
  server,
  SPEC,
  startNow,
  startsOf,
  stopNow,
  straysNow,
  toMinuteBoundary,
  unitIs,
  volume,
  write,
  zone,
} from "./TestLifecycleHarness.ts";
import * as UnitContainersLayer from "./UnitContainers.ts";
import { UnitContainers } from "./UnitContainers.ts";
import { UnitReconciler } from "./UnitReconciler.ts";
import { specOfRecipe } from "./UnitSpecs.ts";
import * as VolumeMounters from "./VolumeMounters.ts";

/** A name `unit`'s server had under other slugs, as after a rename. */
const renamedFrom = (installation: string, unit: string) =>
  unitContainerName(installation, unit, { organisation: "old", project: "old", unit: "old" });

layer(TestStore.platform, { buildPerTest: true })("lifecycle probe and metrics", (it) => {
  it.effect("reports engine objects the database does not know, and leaves them in place", () =>
    onNode(function* (scene) {
      yield* runningServer(scene, "paper");
      yield* volume(scene, "paper-data");
      const engine = yield* Engine;
      const lostUnit = yield* Ids.make("unt");
      const lostVolume = yield* Ids.make("vol");
      const containerName = objectName(engine.installation, lostUnit);
      const volumeName = objectName(engine.installation, lostVolume);
      yield* engine.createContainer({
        name: containerName,
        kind: "server",
        image: IMAGE,
        labels: { [Label.unit]: lostUnit },
        user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
        resources: { cpuMillis: 1000, memoryBytes: 1024 * MiB, pidsLimit: 256 },
        network: { mode: "none" },
      });
      yield* engine.createVolume({
        name: volumeName,
        kind: "volume",
        labels: { [Label.volume]: lostVolume },
      });
      // A Git build's BuildKit and fetch workers carry their operation.
      const lostBuildOp = yield* Ids.make("op");
      const lostFetchOp = yield* Ids.make("op");
      const builderName = objectName(engine.installation, lostBuildOp, "1");
      const fetchName = objectName(engine.installation, lostFetchOp, "0");
      const worker = {
        image: IMAGE,
        user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
        resources: { cpuMillis: 1000, memoryBytes: 256 * MiB, pidsLimit: 64 },
        network: { mode: "none" },
      } as const;
      yield* engine.createContainer({
        ...worker,
        name: builderName,
        kind: "builder",
        labels: { [Label.operation]: lostBuildOp, [Label.step]: "1" },
      });
      yield* engine.createContainer({
        ...worker,
        name: fetchName,
        kind: "builder",
        labels: { [Label.operation]: lostFetchOp, [Label.step]: "0" },
      });
      const containersBefore = yield* engine.listContainers();
      const volumesBefore = yield* engine.listVolumes();
      const lost = Arr.filter(containersBefore, ({ name }) =>
        Arr.contains([containerName, builderName, fetchName], name),
      );

      const report = yield* (yield* NodeProbe).runSystem;
      const found = Arr.findFirst(report.checks, (check) => check.id === "orphaned-objects");
      assert.isTrue(Option.isSome(found));
      if (Option.isSome(found)) {
        assert.strictEqual(found.value.status, "report");
        assert.strictEqual(
          found.value.found,
          `3 containers and 1 volume the database does not know: ${Arr.join(
            Arr.sort(
              [...Arr.map(lost, (container) => `${container.name} (${container.id})`), volumeName],
              Order.String,
            ),
            ", ",
          )}`,
        );
      }
      const containersAfter = yield* engine.listContainers();
      const volumesAfter = yield* engine.listVolumes();
      assert.deepStrictEqual(containersAfter, containersBefore);
      assert.deepStrictEqual(volumesAfter, volumesBefore);
    }),
  );

  it.effect("reports a prepared volume whose engine volume is lost, and never makes it again", () =>
    onNode(function* (scene) {
      const kept = yield* volume(scene, "kept");
      const lost = yield* volume(scene, "lost");
      const engine = yield* Engine;
      const probe = yield* NodeProbe;
      const passing = (yield* probe.runSystem).checks.find((check) => check.id === "lost-volumes");
      assert.strictEqual(passing?.status, "pass");
      yield* engine.removeVolume(objectName(engine.installation, lost.id));
      const report = yield* probe.runSystem;
      const found = report.checks.find((check) => check.id === "lost-volumes");
      assert.strictEqual(found?.status, "degraded");
      assert.include(found?.found ?? "", lost.id);
      assert.include(found?.found ?? "", lost.directory);
      assert.notInclude(found?.found ?? "", kept.id);
      const again = yield* Effect.flip(
        engine.inspectVolume(objectName(engine.installation, lost.id)),
      );
      assert.strictEqual(again._tag, "EngineNotFound");
    }),
  );

  it.effect(
    "calls a volume without files lost until it has some, and reports the caps it could not verify",
    () =>
      onNode(function* (scene) {
        const names = ["gone", "copied", "partly", "nested", "vast", "intact", "empty"] as const;
        const volumes = yield* Effect.forEach(names, (name) => volume(scene, name), {
          concurrency: 1,
        });
        const [gone, copied, partly, nested, vast, intact, empty] = volumes;
        assert.ok(gone && copied && partly && nested && vast && intact && empty);
        const unused = yield* volume(scene, "unused");
        yield* backedUp(gone.id);
        yield* backedUp(empty.id);
        const engine = yield* Engine;
        const host = yield* Host;
        const readDb = yield* ReadDb;
        const control = yield* FakeHostControl;
        yield* write(
          WriteSql.use(
            (sql) =>
              sql`UPDATE volume_allocation SET preparation_json = json_set(preparation_json, '$.quota', 'hard')`,
          ),
        );
        const engineVolume = ({ id }: { readonly id: string }) =>
          objectName(engine.installation, id);
        yield* Effect.forEach(
          [...volumes, unused],
          (each) => engine.removeVolume(engineVolume(each)),
          { concurrency: 1, discard: true },
        );
        yield* control.removeTree(gone.directory);
        for (const { directory } of [copied, partly, nested, vast, intact]) {
          yield* control.addFile(`${directory}/world.dat`);
        }
        const capped = yield* LostVolumes.findLost(engine, readDb);
        for (const {
          directory,
          cap_bytes: bytesCap,
          hard_quota_project: projectId,
        } of capped.lost) {
          if (projectId === null) continue;
          yield* host.setVolumeQuota(directory, { projectId, bytesCap, inodesCap: 1024 });
        }
        const unassigned = { projectId: 0, inherit: false };
        yield* control.setProjectOf(copied.directory, unassigned);
        yield* control.setUsage(partly.directory, { bytesUsed: 0, inodesUsed: 1 });
        yield* control.addDirectory(`${nested.directory}/plugins`);
        yield* control.setProjectOf(`${nested.directory}/plugins`, unassigned);
        yield* control.setUsage(nested.directory, { bytesUsed: 0, inodesUsed: 3 });
        yield* control.setUsage(vast.directory, {
          bytesUsed: 0,
          inodesUsed: 2,
          unmeasured: { reason: "entries", path: "" },
        });
        yield* control.setUsage(intact.directory, { bytesUsed: 0, inodesUsed: 2 });

        const vastProject = yield* host.getVolumeProject(vast.directory);
        yield* host.setVolumeQuota(vast.directory, {
          projectId: vastProject.projectId,
          bytesCap: 0,
          inodesCap: 0,
        });

        yield* LostVolumes.adopt(engine, host, readDb);
        // A mount point for its disk, or for files about to be copied back.
        yield* control.addDirectory(gone.directory);
        const { lost } = yield* LostVolumes.findLost(engine, readDb);
        assert.sameMembers(
          Arr.map(lost, ({ id }) => id),
          [gone.id, empty.id],
          "an empty volume that never had files is taken as it is",
        );
        yield* control.addDirectory(`${gone.directory}/lost+found`);
        yield* control.addFile(`${empty.directory}/start-empty`);
        yield* control.setUsage(empty.directory, { bytesUsed: 0, inodesUsed: 2 });
        yield* LostVolumes.adopt(engine, host, readDb);
        const left = yield* LostVolumes.findLost(engine, readDb);
        assert.deepStrictEqual(
          Arr.map(left.lost, ({ id }) => id),
          [gone.id],
        );
        const limits = yield* host.getVolumeQuotaUsage(vast.directory, vastProject.projectId);
        assert.isAbove(limits.bytesCap, 0, "a volume too large to check has its limit");
        const unreadable: EngineShape = {
          ...engine,
          inspectVolume: (name) =>
            name === engineVolume(intact)
              ? EngineError.make({ operation: "inspect volume", detail: "unreadable record" })
              : engine.inspectVolume(name),
        };
        const escaped = yield* LostVolumes.findEscaped(unreadable, host, readDb, () =>
          Effect.succeed(true),
        );
        assert.sameMembers(
          Arr.map(escaped, ({ id }) => id),
          [copied.id, partly.id, nested.id, vast.id, intact.id],
          "a volume whose record cannot be read hides no other",
        );
      }),
  );

  it.effect("records every other volume again when one cannot be inspected or is not its own", () =>
    onNode(function* (scene) {
      const broken = yield* volume(scene, "broken");
      const foreign = yield* volume(scene, "foreign");
      const fine = yield* volume(scene, "fine");
      const engine = yield* Engine;
      const host = yield* Host;
      const readDb = yield* ReadDb;
      const engineVolume = ({ id }: { readonly id: string }) => objectName(engine.installation, id);
      const control = yield* FakeHostControl;
      yield* Effect.forEach(
        [broken, foreign, fine],
        (each) =>
          Effect.andThen(
            engine.removeVolume(engineVolume(each)),
            control.addFile(`${each.directory}/world.dat`),
          ),
        {
          concurrency: 1,
          discard: true,
        },
      );
      const stale: EngineShape = {
        ...engine,
        inspectVolume: (name) =>
          name === engineVolume(broken)
            ? EngineError.make({ operation: "inspect volume", detail: "unreadable record" })
            : engine.inspectVolume(name),
        createVolume: (spec) =>
          spec.device === foreign.directory
            ? EngineConflict.make({
                operation: "create volume",
                detail: `The volume ${spec.name} belongs to a different installation.`,
              })
            : engine.createVolume(spec),
      };
      yield* LostVolumes.adopt(stale, host, readDb);
      const { lost } = yield* LostVolumes.findLost(engine, readDb);
      assert.sameMembers(
        Arr.map(lost, ({ id }) => id),
        [broken.id, foreign.id],
      );
      const found = yield* LostVolumes.findLost(stale, readDb);
      assert.deepStrictEqual(
        Arr.map([...found.lost, ...found.unread], ({ id }) => id),
        [foreign.id, broken.id],
        "a volume that cannot be inspected is not called lost, and hides no other",
      );
    }),
  );

  it.effect(
    "looks again at a volume whose disk hangs, and tries again when a record cannot be made at all",
    () =>
      onNode(function* (scene) {
        const hung = yield* volume(scene, "hung");
        const frozen = yield* volume(scene, "frozen");
        const fine = yield* volume(scene, "fine");
        yield* write(
          WriteSql.use(
            (sql) =>
              sql`UPDATE volume_allocation SET preparation_json = json_set(preparation_json, '$.quota', 'hard')`,
          ),
        );
        const engine = yield* Engine;
        const host = yield* Host;
        const readDb = yield* ReadDb;
        const engineVolume = ({ id }: { readonly id: string }) =>
          objectName(engine.installation, id);
        const control = yield* FakeHostControl;
        yield* Effect.forEach(
          [hung, frozen, fine],
          (each) =>
            Effect.andThen(
              engine.removeVolume(engineVolume(each)),
              control.addFile(`${each.directory}/world.dat`),
            ),
          { concurrency: 1, discard: true },
        );
        const stalled: EngineShape = {
          ...engine,
          inspectVolume: (name) =>
            name === engineVolume(hung) ? Effect.never : engine.inspectVolume(name),
        };
        const frozenHost: typeof host = {
          ...host,
          listDir: (directory, path, options) =>
            directory === frozen.directory ? Effect.never : host.listDir(directory, path, options),
          getVolumeProject: (directory) =>
            directory === frozen.directory ? Effect.never : host.getVolumeProject(directory),
        };
        const adopting = yield* Effect.forkChild(LostVolumes.adopt(stalled, frozenHost, readDb));
        yield* TestClock.adjust("5 minutes");
        const unanswered = yield* Fiber.join(adopting);
        assert.deepStrictEqual([...unanswered], [frozen.id]);
        const { lost } = yield* LostVolumes.findLost(engine, readDb);
        assert.sameMembers(
          Arr.map(lost, ({ id }) => id),
          [hung.id, frozen.id],
          "an engine that hangs on a volume has its record, which the fake does not",
        );
        yield* backedUp(frozen.id);
        const world = `${frozen.directory}/world.dat`;
        yield* control.removeTree(world);
        const stillEmpty = yield* LostVolumes.adopt(engine, host, readDb, unanswered);
        assert.strictEqual(stillEmpty.size, 0, "its disk answered, that it is empty");
        const refused = yield* LostVolumes.findLost(engine, readDb);
        assert.sameMembers(
          Arr.map(refused.lost, ({ id }) => id),
          [hung.id, frozen.id],
        );
        yield* control.addFile(world);
        yield* LostVolumes.adopt(engine, host, readDb, unanswered);
        const left = yield* LostVolumes.findLost(engine, readDb);
        assert.deepStrictEqual(
          Arr.map(left.lost, ({ id }) => id),
          [hung.id],
          "a volume not asked for is not looked at",
        );
        const checkingCaps = yield* Effect.forkChild(
          LostVolumes.findEscaped(engine, frozenHost, readDb, () => Effect.succeed(true)),
        );
        yield* TestClock.adjust("3 minutes");
        const silent = Arr.findFirst(yield* Fiber.join(checkingCaps), ({ id }) => id === frozen.id);
        assert.isTrue(Option.getOrThrow(silent).unapplied, "it is checked again");
        const checking = yield* Effect.forkChild(LostVolumes.findLost(stalled, readDb));
        yield* TestClock.adjust("2 minutes");
        const { unread } = yield* Fiber.join(checking);
        assert.deepStrictEqual(
          Arr.map(unread, ({ id }) => id),
          [hung.id],
        );
        yield* engine.removeVolume(engineVolume(fine));
        const full: EngineShape = {
          ...engine,
          createVolume: () =>
            EngineError.make({ operation: "create volume", detail: "no space left" }),
        };
        const failed = yield* Effect.flip(LostVolumes.adopt(full, host, readDb));
        assert.strictEqual(failed._tag, "EngineError", "the recovery is tried again");
        yield* (yield* FakeEngineControl).failNext("inspect volume", 1, "offline");
        const offline = yield* Effect.flip(LostVolumes.adopt(engine, host, readDb));
        assert.strictEqual(offline._tag, "EngineOffline");
      }),
  );

  it.effect("starts on another directory only once a person accepted the one they were shown", () =>
    onNode(function* (scene) {
      const paper = yield* server(scene, "paper");
      const data = yield* volume(scene, "paper-data");
      yield* mount(paper.id, data.id, "/data");
      const engine = yield* Engine;
      const control = yield* FakeEngineControl;
      const host = yield* FakeHostControl;
      const watcher = yield* EngineWatcher;
      yield* control.replaceDirectory(objectName(engine.installation, data.id));
      yield* host.addFile(`${data.directory}/world.dat`);
      yield* watcher.onEngineBack;
      const refused = yield* Effect.flip(startNow(paper.id));
      assert.include(refused.message, `alloco volume accept-directory ${data.id}`);
      const shown = yield* watcher.directoryOf(data.id);
      assert.deepInclude(shown, { state: "refused", files: 1 });
      yield* host.mountOver(data.directory);
      const identity = shown.identity ?? "";
      const stale = yield* Effect.flip(watcher.acceptDirectory(data.id, identity));
      assert.deepInclude(stale, { _tag: "Conflict", code: "stale_revision" });
      yield* Effect.flip(startNow(paper.id));
      const again = yield* watcher.directoryOf(data.id);
      yield* watcher.acceptDirectory(data.id, again.identity ?? "");
      yield* startNow(paper.id);
      const used = yield* watcher.directoryOf(data.id);
      assert.strictEqual(used.state, "accepted");
    }),
  );

  it.effect("starts a server once the disk that hung at recovery shows its files", () =>
    onNode(function* (scene) {
      const paper = yield* server(scene, "paper");
      const data = yield* volume(scene, "paper-data");
      yield* mount(paper.id, data.id, "/data");
      const engine = yield* Engine;
      const host = yield* FakeHostControl;
      const watcher = yield* EngineWatcher;
      yield* engine.removeVolume(objectName(engine.installation, data.id));
      yield* host.addFile(`${data.directory}/world.dat`);
      yield* host.interceptOnce("listDir", `${data.directory}/`, Effect.never);
      yield* write(
        WriteSql.use((sql) => sql`UPDATE unit SET wanted_state = 'running' WHERE id = ${paper.id}`),
      );
      const recovering = yield* Effect.forkChild(watcher.onEngineBack);
      yield* TestClock.adjust("30 seconds");
      yield* Fiber.join(recovering);
      const waiting = yield* LostVolumes.findLost(engine, yield* ReadDb);
      assert.strictEqual(waiting.lost.length, 1, "nobody saw its files yet");
      yield* watcher.start;
      yield* TestClock.adjust("30 seconds");
      yield* TestClock.adjust("5 minutes");
      yield* expectRuntime(paper.id, { state: "running" });
    }),
  );

  it.effect("checks the disk limit of a volume that returns while a check is running", () =>
    onNode(function* (scene) {
      const made = [yield* volume(scene, "one"), yield* volume(scene, "two")];
      // The check goes by ID: it has passed the one that returns when it waits for the other.
      const [back, slow] = Arr.sortWith(made, ({ id }) => id, Order.String);
      assert.ok(back && slow);
      yield* write(
        WriteSql.use(
          (sql) => sql`
            UPDATE volume_allocation SET preparation_json = json_set(preparation_json,
              '$.quota', 'hard', '$.appliedCapBytes', v.cap_bytes, '$.appliedCapRevision', v.revision)
            FROM volume v WHERE v.id = volume_id
          `,
        ),
      );
      const engine = yield* Engine;
      const readDb = yield* ReadDb;
      const host = yield* FakeHostControl;
      const watcher = yield* EngineWatcher;
      const probe = yield* NodeProbe;
      yield* engine.removeVolume(objectName(engine.installation, back.id));
      yield* host.addFile(`${back.directory}/world.dat`);
      yield* host.setProjectOf(back.directory, { projectId: 0, inherit: false });
      const waits = yield* Deferred.make<void>();
      const resumes = yield* Deferred.make<void>();
      yield* host.interceptOnce("listDir", `${back.directory}/`, Effect.never);
      yield* host.interceptOnce(
        "setVolumeQuota",
        slow.directory,
        Effect.andThen(Deferred.succeed(waits, undefined), Deferred.await(resumes)),
      );
      const recovering = yield* Effect.forkChild(watcher.onEngineBack);
      yield* TestClock.adjust("30 seconds");
      yield* Fiber.join(recovering);
      yield* Deferred.await(waits);
      yield* watcher.reconcile;
      yield* LostVolumes.findLost(engine, readDb).pipe(
        Effect.repeat({ until: ({ lost }) => lost.length === 0 }),
      );
      yield* Deferred.succeed(resumes, undefined);
      const found = yield* watcher.reconcile.pipe(
        Effect.andThen(probe.runSystem),
        Effect.map(({ checks }) => checks.find(({ id }) => id === "volume-caps")?.found ?? ""),
        Effect.repeat({ until: (text) => text.includes(back.id), times: 50 }),
      );
      assert.include(found, back.id);
    }),
  );

  it.effect("stays offline when its recovery fails, then recovers on the next tick", () =>
    onNode(function* (scene) {
      const lost = yield* volume(scene, "lost");
      const engine = yield* Engine;
      const readDb = yield* ReadDb;
      const watcher = yield* EngineWatcher;
      const recovered = Effect.map(
        scene.logged,
        (events) => events.filter((event) => event === "engine.recovered").length,
      );
      yield* engine.removeVolume(objectName(engine.installation, lost.id));
      yield* (yield* FakeHostControl).addFile(`${lost.directory}/world.dat`);
      yield* (yield* EnginePhase).tell("lost");
      yield* (yield* FakeEngineControl).failNext("inspect volume", 1, "offline");
      const health = yield* NodeHealth;
      const recovery = Effect.map(health.read(scene.admin), ({ value }) =>
        value.checks.filter(({ id }) => id === "engine-recovery").map(({ status }) => status),
      );
      yield* watcher.onEngineBack;
      yield* expectValue(watcher.status, "offline");
      yield* expectValue(recovered, 0);
      yield* expectValue(recovery, ["degraded"]);
      yield* watcher.start;
      yield* TestClock.adjust("5 seconds");
      yield* check(watcher.status, (status) => assert.strictEqual(status, "ready"));
      yield* expectValue(LostVolumes.findLost(engine, readDb), {
        lost: [],
        unread: [],
        untold: [],
        elsewhere: [],
      });
      yield* expectValue(recovered, 1);
      yield* expectValue(recovery, []);
    }),
  );

  it.effect("calls no volume lost while the engine recovers", () =>
    onNode(function* (scene) {
      const lost = yield* volume(scene, "lost");
      const engine = yield* Engine;
      yield* engine.removeVolume(objectName(engine.installation, lost.id));
      yield* (yield* EnginePhase).tell("answered");
      const report = yield* (yield* NodeProbe).runSystem;
      const check = report.checks.find(({ id }) => id === "lost-volumes");
      assert.strictEqual(check?.status, "report");
    }),
  );

  it.effect("drops lost volumes it found while the engine began to recover", () =>
    onNode(function* (scene) {
      const lost = yield* volume(scene, "lost");
      const engine = yield* Engine;
      yield* engine.removeVolume(objectName(engine.installation, lost.id));
      const { reached, release } = yield* (yield* FakeEngineControl).pauseNext("inspect volume");
      const checking = yield* Effect.forkChild((yield* NodeProbe).runSystem);
      yield* Deferred.await(reached);
      yield* (yield* EnginePhase).tell("answered");
      yield* Deferred.succeed(release, undefined);
      const report = yield* Fiber.join(checking);
      const check = report.checks.find(({ id }) => id === "lost-volumes");
      assert.strictEqual(check?.status, "report");
    }),
  );

  it.effect("creates no container while the engine recovers", () =>
    onNode(function* (scene) {
      const paper = yield* server(scene, "paper");
      yield* (yield* EnginePhase).tell("answered");
      const refused = yield* Effect.flip(startNow(paper.id));
      assert.strictEqual(refused._tag, "EngineOffline");
      yield* expectValue(Effect.map((yield* FakeEngineControl).created, Arr.length), 0);
    }),
  );

  it.effect("tells a missing AppArmor from one whose profiles cannot be loaded", () =>
    onNode(function* () {
      const host = yield* Host;
      const engine = yield* Engine;
      const found = yield* host.probeNode({
        volumesDir: "/srv/alloco/volumes",
        gatewayPorts: GatewayPorts.DEFAULT,
      });
      const info = yield* engine.info;
      const fixOf = (kind: "apparmor" | "none", applied: "apparmor" | "none") =>
        lsm({ ...found, lsm: { kind, detail: "" } }, { ...info, lsm: applied }).fix;
      assert.isNull(fixOf("apparmor", "apparmor"));
      assert.include(
        fixOf("apparmor", "none") ?? "",
        "mount -t securityfs securityfs /sys/kernel/security",
      );
      assert.include(fixOf("none", "none") ?? "", "Install and enable AppArmor");
    }),
  );

  it.effect("checks the hard caps of volumes the engine still knows after a file restore", () =>
    onNode(function* (scene) {
      const names = ["copied", "nested", "limitless", "intact", "deleted"] as const;
      const volumes = yield* Effect.forEach(names, (name) => volume(scene, name), {
        concurrency: 1,
      });
      const [copied, nested, limitless, intact, deleted] = volumes;
      assert.ok(copied && nested && limitless && intact && deleted);
      const engine = yield* Engine;
      const host = yield* Host;
      const readDb = yield* ReadDb;
      const control = yield* FakeHostControl;
      const watcher = yield* EngineWatcher;
      const probe = yield* NodeProbe;
      const { reapplyQuota } = yield* Volumes.Volumes;
      const quotaGuard = yield* QuotaGuard;
      yield* quotaGuard.settle(true);
      yield* write(
        WriteSql.use(
          (sql) =>
            sql`UPDATE volume_allocation SET preparation_json = json_set(preparation_json, '$.quota', 'hard')`,
        ),
      );
      yield* Effect.forEach(
        volumes,
        ({ id, directory }) =>
          Effect.gen(function* () {
            const enforced = yield* reapplyQuota(id);
            assert.isTrue(enforced, "the kernel enforces it");
            yield* control.addDirectory(`${directory}/world`);
            yield* control.setUsage(directory, { bytesUsed: 0, inodesUsed: 2 });
          }),
        { concurrency: 1, discard: true },
      );
      const unassigned = { projectId: 0, inherit: false };
      for (const { directory } of [copied, deleted]) {
        yield* control.setProjectOf(directory, unassigned);
      }
      yield* control.setProjectOf(`${nested.directory}/world`, unassigned);
      yield* control.addFile(`${intact.directory}/kept.dat`);
      yield* control.setUsage(intact.directory, { bytesUsed: 0, inodesUsed: 3 });
      const project = yield* host.getVolumeProject(limitless.directory);
      yield* host.setVolumeQuota(limitless.directory, {
        projectId: project.projectId,
        bytesCap: 0,
        inodesCap: 0,
      });

      const escaped = yield* LostVolumes.findEscaped(engine, host, readDb, reapplyQuota);
      assert.sameMembers(
        Arr.map(escaped, ({ id }) => id),
        [copied.id, nested.id, deleted.id],
      );

      // A regular file outside the project is caught even when inode counts are inflated by symlinks.
      yield* control.addFile(`${intact.directory}/escaped.dat`);
      yield* control.setProjectOf(`${intact.directory}/escaped.dat`, unassigned);
      yield* control.setUsage(intact.directory, { bytesUsed: 0, inodesUsed: 10 });
      const withEscapedFile = yield* LostVolumes.findEscaped(engine, host, readDb, reapplyQuota);
      assert.include(
        Arr.map(withEscapedFile, ({ id }) => id),
        intact.id,
      );
      yield* control.setProjectOf(`${intact.directory}/escaped.dat`, {
        projectId: (yield* host.getVolumeProject(intact.directory)).projectId,
        inherit: false,
      });

      // Skipped quota application reports the volume as unverified rather than passing.
      const unapplied = yield* LostVolumes.findEscaped(engine, host, readDb, () =>
        Effect.succeed(false),
      );
      const intactUnapplied = unapplied.find(({ id }) => id === intact.id);
      assert.isTrue(intactUnapplied?.unapplied);
      const limits = yield* host.getVolumeQuotaUsage(limitless.directory, project.projectId);
      assert.isAbove(limits.bytesCap, 0, "limits a new disk lost are set again");
      const kept = yield* host.getVolumeProject(copied.directory);
      assert.deepStrictEqual(kept, unassigned, "assigning only the root would hide the escape");

      yield* write(
        WriteSql.use((sql) => sql`UPDATE volume SET deleted_at = 1 WHERE id = ${deleted.id}`),
      );
      yield* watcher.onEngineBack;
      const reported = yield* probe.runSystem.pipe(
        Effect.map(({ checks }) => checks.find(({ id }) => id === "volume-caps")),
        Effect.repeat({ until: (check) => check !== undefined }),
      );
      assert.strictEqual(reported?.status, "degraded");
      assert.include(reported?.found ?? "", copied.id);
      assert.include(reported?.found ?? "", `${nested.directory}/world`);
      assert.notInclude(reported?.found ?? "", intact.id);
      assert.notInclude(reported?.found ?? "", deleted.id);
      assert.include(reported?.fix ?? "", "Stop their servers.");
    }),
  );

  it.effect(
    "persists Node › Health with degraded, reported and passing checks, and announces it",
    () =>
      onNode(function* () {
        const host = yield* FakeHostControl;
        yield* host.setProbe({
          projectQuota: {
            supported: false,
            fsType: "btrfs",
            detail: "btrfs at /srv/alloco/volumes is not mounted with project quotas",
          },
          // A VPN routes all of 10/8; the project's own bridge is no clash.
          routes: [
            { device: "eth0", destination: "0.0.0.0/0" },
            { device: "wg0", destination: "10.0.0.0/8" },
            { device: "br-0123456789ab", destination: "10.42.1.0/24" },
            { device: "docker0", destination: "172.17.0.0/16" },
          ],
        });
        yield* (yield* FakeBuildKit.FakeBuildKitControl).setProbe({
          usable: false,
          detail: "rootlesskit could not map its subordinate IDs",
        });
        const bus = yield* EventBus.EventBus;
        const live = yield* bus.subscribe({});
        const report = yield* (yield* NodeProbe).runSystem;
        const status = Record.fromEntries(
          Arr.map(report.checks, (check) => [check.id, check.status] as const),
        );
        assert.deepStrictEqual(status, {
          "cgroup-v2": "pass",
          "cgroup-io": "pass",
          lsm: "pass",
          seccomp: "pass",
          "project-quotas": "degraded",
          builder: "degraded",
          "gateway-ports": "pass",
          "gateway-overlay": "pass",
          "host-firewall": "pass",
          "address-pool": "degraded",
          "storage-headroom": "pass",
          "organisation-budgets": "pass",
          "orphaned-objects": "pass",
          "image-space": "pass",
          "stray-servers": "pass",
          "lost-volumes": "pass",
          "managed-files-memory": "pass",
        });
        assert.deepStrictEqual(
          Arr.map(Arr.take(report.checks, 3), (check) => check.status),
          ["degraded", "degraded", "degraded"],
        );
        const pool = Arr.findFirst(report.checks, (check) => check.id === "address-pool");
        assert.strictEqual(
          Option.getOrUndefined(pool)?.found,
          "10.42.0.0/16 overlaps 10.0.0.0/8 on wg0",
        );
        const stored = yield* cell(TestAccess.select`SELECT health_checks_json FROM installation`);
        assert.include(String(stored), "project-quotas");
        const [signal] = yield* Queue.clear(live);
        assert.deepInclude(signal?._tag === "event" ? signal.event : signal, {
          type: "resource.changed",
          data: { kind: "node_health" },
        });
      }),
  );

  it.effect("passes a host whose networks leave the pool alone", () =>
    onNode(function* () {
      const report = yield* (yield* NodeProbe).runSystem;
      const byId = Record.fromEntries(
        Arr.map(report.checks, (check) => [check.id, check] as const),
      );
      assert.deepInclude(byId["address-pool"], {
        status: "pass",
        found: "10.42.0.0/16, which no other network on this host uses",
      });
    }),
  );

  it.effect("tells alloco's builds network apart from another on the same subnet", () =>
    onNode(function* () {
      const host = yield* FakeHostControl;
      const builds = BuildObjects.bridgeName((yield* Engine).installation);
      const probe = yield* NodeProbe;
      const poolCheck = probe.runSystem.pipe(
        Effect.map(({ checks }) => checks.find(({ id }) => id === "address-pool")),
      );
      yield* host.setProbe({ routes: [{ device: builds, destination: "10.42.255.0/24" }] });
      assert.strictEqual((yield* poolCheck)?.status, "pass");
      yield* host.setProbe({
        routes: [{ device: "br-0123456789ab", destination: "10.42.255.0/24" }],
      });
      assert.deepInclude(yield* poolCheck, {
        status: "degraded",
        found: "10.42.0.0/16 overlaps 10.42.255.0/24 on br-0123456789ab",
      });
    }),
  );

  it.effect("announces Node › Health when a reader would see a change, or once per probe", () =>
    onNode(function* () {
      const host = yield* FakeHostControl;
      const probe = yield* NodeProbe;
      const live = yield* (yield* EventBus.EventBus).subscribe({});
      const announced = Effect.map(
        Queue.clear(live),
        (signals) =>
          Arr.filter(
            signals,
            (signal) =>
              signal._tag === "event" &&
              signal.event.type === "resource.changed" &&
              signal.event.data.kind === "node_health",
          ).length,
      );
      const vpn = { device: "wg0", destination: "10.0.0.0/8" };
      yield* host.setProbe({ routes: [vpn] });
      yield* probe.runSystem;
      assert.strictEqual(yield* announced, 1);
      yield* TestClock.adjust("1 minute");
      const ranAt = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
      yield* probe.runSystem;
      assert.strictEqual(yield* announced, 0);
      const stored = yield* cell(TestAccess.select`SELECT health_checks_json FROM installation`);
      assert.include(String(stored), ranAt);
      yield* host.setProbe({ routes: [] });
      yield* probe.runSystem;
      assert.strictEqual(yield* announced, 1);
      yield* TestClock.adjust(PROBE_EVERY_MS - 1);
      yield* probe.runSystem;
      assert.strictEqual(yield* announced, 0);
      yield* TestClock.adjust(1);
      yield* probe.runSystem;
      assert.strictEqual(yield* announced, 1);
    }),
  );

  it("words Seccomp and Project quotas for a probe that has not answered yet", () => {
    const silent = parseSeccompGuardOutput(137, "");
    const xfs = { projectQuota: { supported: true, fsType: "xfs", detail: "xfs with pquota" } };
    const ext4 = {
      projectQuota: { supported: false, fsType: "ext4", detail: "ext4 without prjquota" },
    };
    // A quota filesystem before any answer: new volumes fail preparation, they do not go soft.
    const unanswered = seccomp(silent, Option.none(), true);
    assert.deepInclude(unanswered, {
      status: "degraded",
      effect: "Preparing a new volume or a Git build's disk fails until the probe answers.",
    });
    assert.match(unanswered.found, /did not answer: .*; no earlier probe answered$/u);
    assert.deepInclude(projectQuotas(xfs, Option.none()), {
      status: "degraded",
      found: "xfs with pquota (waiting on the seccomp guard)",
      effect: "Preparing a new volume or a Git build's disk fails until the seccomp guard answers.",
    });
    // A kept verdict is one a probe gave.
    assert.include(
      seccomp(silent, Option.some(true), true).found,
      "kept the last verdict: hard quotas on",
    );
    assert.include(
      projectQuotas(xfs, Option.some(false)).effect,
      "Disk limits fall back to soft limits",
    );
    // No project quotas: quotas are off because of the filesystem, not a verdict the probe gave.
    const unsupported = seccomp(silent, Option.some(false), false);
    assert.notInclude(unsupported.found, "kept the last verdict");
    assert.include(
      unsupported.found,
      "hard quotas are off: the volumes filesystem has no project quotas",
    );
    assert.include(
      projectQuotas(ext4, Option.some(false)).effect,
      "Disk limits fall back to soft limits",
    );
  });

  it.effect("checks the configured managed directory on the node", () =>
    onNode(function* () {
      const host = yield* FakeHostControl;
      const probe = yield* NodeProbe;
      yield* host.setInMemory("/", true);
      yield* host.setInMemory(MANAGED, false);
      const report = yield* probe.runSystem;
      const check = report.checks.find((entry) => entry.id === "managed-files-memory");
      assert.strictEqual(check?.status, "degraded");
      assert.include(check?.found ?? "", MANAGED);
    }),
  );

  it("reports the managed directory filesystem and suggests tmpfs for disk-backed paths", () => {
    const at = "/run/alloco-managed";
    assert.deepInclude(managedFiles(at, Result.succeed(true)), {
      id: "managed-files-memory",
      status: "pass",
      found: "/run/alloco-managed is in memory",
      fix: null,
    });
    const disk = managedFiles("/srv/alloco/managed", Result.succeed(false));
    assert.strictEqual(disk.status, "degraded");
    assert.include(disk.effect, "cannot start");
    assert.include(disk.fix ?? "", "tmpfs");
    const unread = managedFiles(at, Result.fail({ message: "ENOENT" }));
    assert.deepInclude(unread, { status: "report", found: `${at} could not be read: ENOENT` });
  });

  it("rates a filesystem under the host reserve degraded, a low one reported, a roomy one passing", () => {
    const of = (availableBytes: number, totalBytes = 100 * GiB) =>
      storageHeadroom({
        storageHeadroom: {
          availableBytes,
          totalBytes,
          blockBytes: 4096,
          availableFiles: 1,
          totalFiles: 1,
          device: "/",
        },
      }).status;
    // The reserve is 5% of 100 GiB: the line `alloco recover doctor` draws too.
    assert.deepStrictEqual(
      [of(0), of(5 * GiB - 1), of(5 * GiB), of(50 * GiB)],
      ["degraded", "degraded", "report", "pass"],
    );
    // On a 2 GiB disk 10% is under the 256 MiB reserve: a disk under the reserve is never roomy.
    assert.strictEqual(of(230 * 1024 ** 2, 2 * GiB), "degraded");
  });

  it.effect("passes ports 80 and 443 held by alloco's own serving gateway, not anyone's", () =>
    onNode(function* () {
      const host = yield* FakeHostControl;
      const probe = yield* NodeProbe;
      const gateway = yield* CaddySync;
      yield* host.setProbe({ portsFree: { http: false, https: false } });
      const status = yield* gateway.reconcileNow;
      assert.isNotNull(status.appliedRevision);
      const report = yield* probe.runSystem;
      const own = Arr.findFirst(report.checks, (check) => check.id === "gateway-ports");
      assert.deepInclude(Option.getOrUndefined(own), {
        status: "pass",
        found: "80 and 443 bound by alloco's gateway",
      });
      const taken = { portsFree: { http: false, https: true } };
      assert.deepInclude(gatewayPorts(taken, GatewayPorts.DEFAULT, false), {
        status: "degraded",
        found: "80 in use, and alloco's gateway is not serving",
      });
      const moved = GatewayPorts.GatewayPorts.make({ httpPort: 8080, httpsPort: 8443 });
      assert.deepInclude(gatewayPorts(taken, moved, false), {
        title: "Another program uses the gateway's ports",
        found: "8080 in use, and alloco's gateway is not serving",
      });
      const free = { portsFree: { http: true, https: true } };
      assert.deepInclude(gatewayPorts(free, GatewayPorts.DEFAULT, false), { status: "pass" });
    }),
  );

  it.effect(
    "reports when organisation budgets exceed physical host capacity, and passes when they fit",
    () =>
      Effect.sync(() => {
        const none = { cpu: 0, memory: 0, disk: 0 };
        const host = {
          cpuMillis: 4000,
          memoryBytes: 7941 * MiB + 500_000,
          diskBytes: 204_800 * MiB,
        };
        const within = organisationBudgets(
          { cpuMillis: 2000, memoryBytes: 2048 * MiB, diskBytes: 102_400 * MiB, unlimited: none },
          host,
        );
        assert.deepInclude(within, {
          id: "organisation-budgets",
          status: "pass",
          found:
            "Organisation budgets (2 of 4 cores, 2 GiB of 7.8 GiB memory, 100 GiB of 200 GiB disk) fit within host capacity",
          fix: null,
        });

        const cpuOver = organisationBudgets(
          { cpuMillis: 6000, memoryBytes: 2048 * MiB, diskBytes: 102_400 * MiB, unlimited: none },
          host,
        );
        assert.deepInclude(cpuOver, {
          status: "report",
          found: "CPU budgets add up to 6 cores, 2 more than the host has",
        });
        assert.isNotNull(cpuOver.fix);

        const memoryOver = organisationBudgets(
          { cpuMillis: 4000, memoryBytes: 12_288 * MiB, diskBytes: 102_400 * MiB, unlimited: none },
          host,
        );
        assert.deepInclude(memoryOver, {
          status: "report",
          found: "Memory budgets add up to 12 GiB, 4.2 GiB more than the host has",
        });

        const diskOver = organisationBudgets(
          { cpuMillis: 4000, memoryBytes: 4096 * MiB, diskBytes: 256_000 * MiB, unlimited: none },
          host,
        );
        assert.deepInclude(diskOver, {
          status: "report",
          found: "Disk budgets add up to 250 GiB, 50 GiB more than the host has",
        });

        const bothCpuAndMemoryOver = organisationBudgets(
          { cpuMillis: 6000, memoryBytes: 12_288 * MiB, diskBytes: 102_400 * MiB, unlimited: none },
          host,
        );
        assert.deepInclude(bothCpuAndMemoryOver, {
          status: "report",
          found:
            "CPU budgets add up to 6 cores, 2 more than the host has. Memory budgets add up to 12 GiB, 4.2 GiB more than the host has",
        });

        const allOver = organisationBudgets(
          { cpuMillis: 6000, memoryBytes: 12_288 * MiB, diskBytes: 256_000 * MiB, unlimited: none },
          host,
        );
        assert.deepInclude(allOver, {
          status: "report",
          found:
            "CPU budgets add up to 6 cores, 2 more than the host has. Memory budgets add up to 12 GiB, 4.2 GiB more than the host has. Disk budgets add up to 250 GiB, 50 GiB more than the host has",
        });

        const unknown = organisationBudgets(
          { cpuMillis: 2000, memoryBytes: 2048 * MiB, diskBytes: 102_400 * MiB, unlimited: none },
          { cpuMillis: 0, memoryBytes: 0, diskBytes: 0 },
        );
        assert.strictEqual(unknown.status, "report");

        // One unlimited organisation beside a capped one: the capped sum still fits, and the
        // unlimited axes are named rather than silently left out of the sum.
        const open = organisationBudgets(
          {
            cpuMillis: 2000,
            memoryBytes: 2048 * MiB,
            diskBytes: 102_400 * MiB,
            unlimited: { cpu: 1, memory: 1, disk: 0 },
          },
          host,
        );
        assert.deepInclude(open, {
          status: "pass",
          found:
            "Organisation budgets (2 of 4 cores plus 1 unlimited, 2 GiB of 7.8 GiB memory plus 1 unlimited, 100 GiB of 200 GiB disk) fit within host capacity",
          effect:
            "Capped organisations together cannot reserve more than the host physically has; unlimited ones are bounded only by their servers' own limits.",
        });
        const openOver = organisationBudgets(
          {
            cpuMillis: 6000,
            memoryBytes: 2048 * MiB,
            diskBytes: 102_400 * MiB,
            unlimited: { cpu: 1, memory: 1, disk: 1 },
          },
          host,
        );
        assert.deepInclude(openOver, {
          status: "report",
          found: "CPU budgets add up to 6 cores, 2 more than the host has",
        });
      }),
  );

  it.effect(
    "warns in Node › Health when live organisation budgets overcommit the host without blocking starts",
    () =>
      onNode(function* (scene) {
        const probe = yield* NodeProbe;
        const orgs = yield* Organisations;
        const engineControl = yield* FakeEngineControl;
        const budgetCheck = Effect.map(probe.runSystem, (report) =>
          Option.getOrThrow(
            Arr.findFirst(report.checks, (check) => check.id === "organisation-budgets"),
          ),
        );

        // Single bootstrapped org (8000m, 16384 MiB, 102400 MiB) fits on 8 vCPU / 16 GiB / 200 GiB.
        assert.strictEqual((yield* budgetCheck).status, "pass");

        // A second org pushes combined CPU and memory past host capacity without blocking starts.
        const second = yield* orgs.create(scene.admin, {
          name: "overflow",
          budget: { cpuMillis: 4000, memoryMiB: 4096, diskMiB: 102_400 },
        });
        const over = yield* budgetCheck;
        assert.deepInclude(over, {
          status: "report",
          found:
            "CPU budgets add up to 12 cores, 4 more than the host has. Memory budgets add up to 20 GiB, 4 GiB more than the host has",
        });

        const paper = yield* runningServer(scene, "paper");
        assert.strictEqual((yield* runtimeOf(paper.id)).state, "running");

        // Inflating disk budget past the volumes filesystem is also reported.
        yield* TestAccess.setBudget(scene.admin, second.id, {
          cpuMillis: 0,
          memoryMiB: 0,
          diskMiB: 153_600,
        });
        const diskOver = yield* budgetCheck;
        assert.deepInclude(diskOver, {
          status: "report",
          found: "Disk budgets add up to 250 GiB, 50 GiB more than the host has",
        });

        // Deleting the second org removes its budgets from the sum.
        yield* orgs.delete(scene.admin, second.id);
        assert.strictEqual((yield* budgetCheck).status, "pass");

        // An unlimited organisation beside the capped one is named, never summed as over.
        const open = yield* orgs.create(scene.admin, {
          name: "open",
          budget: { cpuMillis: null, memoryMiB: null, diskMiB: null },
        });
        const named = yield* budgetCheck;
        assert.strictEqual(named.status, "pass");
        assert.include(named.found, "8 of 8 cores plus 1 unlimited");
        yield* orgs.delete(scene.admin, open.id);

        // Shrinking host capacity below the remaining org triggers the warning too.
        yield* engineControl.setCapacity({ ncpu: 4, memTotalBytes: 8 * 1024 * MiB });
        const shrunk = yield* budgetCheck;
        assert.deepInclude(shrunk, {
          status: "report",
          found:
            "CPU budgets add up to 8 cores, 4 more than the host has. Memory budgets add up to 16 GiB, 8 GiB more than the host has",
        });
      }),
  );

  it.effect("removes the probe containers a killed earlier process left behind", () =>
    onNode(function* () {
      const engine = yield* Engine;
      const control = yield* FakeEngineControl;
      const probe = yield* NodeProbe;
      const owned = { [Label.installation]: engine.installation, [Label.kind]: "helper" };
      const leftover = yield* control.plantForeignContainer(
        objectName(engine.installation, "seccomp-probe", "1", "2", "3"),
        owned,
      );
      const unrelated = yield* control.plantForeignContainer(
        objectName(engine.installation, "other-helper"),
        owned,
      );

      yield* probe.runSystem;

      const gone = yield* Effect.flip(engine.inspectContainer(leftover));
      assert.strictEqual(gone._tag, "EngineNotFound");
      const kept = yield* engine.inspectContainer(unrelated);
      assert.strictEqual(kept.id, unrelated);
      const probes = yield* engine.listContainers({ [Label.kind]: "helper" });
      assert.notInclude(
        probes.map((found) => found.id),
        leftover,
      );
    }),
  );

  it.effect(
    "waits for the seccomp guard probe before hard project quotas, and parses every probe failure",
    () =>
      onNode(function* (scene) {
        const outcome = (exitCode: number, logs: string) =>
          parseSeccompGuardOutput(exitCode, logs).outcome;
        assert.strictEqual(outcome(0, `${SECCOMP_GUARD_OK_LINE}\n`), "passed");
        // Nothing judged: the last verdict stays.
        assert.strictEqual(outcome(1, `${SECCOMP_GUARD_OK_LINE}\n`), "inconclusive");
        assert.strictEqual(outcome(0, "no marker"), "inconclusive");
        assert.strictEqual(outcome(137, ""), "inconclusive");
        for (const bad of [
          SECCOMP_GUARD_OK_LINE.replace("fionread=ok", "fionread=1"),
          SECCOMP_GUARD_OK_LINE.replace("fsgetxattr=ok", "fsgetxattr=1"),
          SECCOMP_GUARD_OK_LINE.replace("fssetxattr=1", "fssetxattr=ok"),
          SECCOMP_GUARD_OK_LINE.replace("setflags=1", "setflags=25"),
          SECCOMP_GUARD_OK_LINE.replace("setflags32=1", "setflags32=25"),
          SECCOMP_GUARD_OK_LINE.replace("uid=1000", "uid=0"),
          SECCOMP_GUARD_OK_LINE.replace("caps=0000000000000000", "caps=0000000000000001"),
          SECCOMP_GUARD_OK_LINE.replace("nnp=1", "nnp=0"),
          SECCOMP_GUARD_OK_LINE.replace("seccomp=2", "seccomp=0"),
        ]) {
          assert.strictEqual(outcome(0, `${bad}\n`), "failed", bad);
          assert.strictEqual(outcome(1, `${bad}\n`), "failed", bad);
        }

        const probe = yield* NodeProbe;
        const quotaGuard = yield* QuotaGuard;
        const volumes = yield* Volumes.Volumes;
        const operationRunner = yield* OperationRunner;
        const prepared = Effect.fn("prepared")(function* (name: string) {
          const created = yield* volumes.create(scene.admin, scene.project.id, {
            name,
            capBytes: 64 * MiB,
            ownerUid: Ownership.containerUid(1000),
            ownerGid: Ownership.containerGid(1000),
          });
          const opId = yield* operationRunner.submit(
            scene.admin,
            "volume.create",
            { project: scene.project.id },
            {
              kind: "volume.prepare",
              scope: `project:${scene.project.id}`,
              steps: [
                {
                  tag: VolumeProvisioner.PREPARATION_STEPS.allocate,
                  input: { volumeId: created.id, workerImage: "alloco/alloco:1" },
                },
              ],
              locks: [],
              input: { volumeId: created.id },
            },
          );
          const finished = yield* operationRunner.awaitOperation(opId);
          assert.strictEqual(finished.state, "done");
          const reloaded = yield* volumes.get(scene.admin, created.id);
          return reloaded.value.allocation?.preparation.quota;
        });

        // No probe has answered yet: the guard says no, and the first allocation probes first.
        const unprobed = yield* quotaGuard.hardQuotasAllowed;
        const first = yield* prepared("hard-after-its-own-probe");
        const probed = yield* quotaGuard.hardQuotasAllowed;
        assert.deepStrictEqual([unprobed, first, probed], [false, "hard", true]);

        // A volumes filesystem without project quotas turns them off whatever seccomp says.
        const host = yield* FakeHostControl;
        yield* host.setProbe({
          projectQuota: { supported: false, fsType: "ext4", detail: "ext4 without prjquota" },
        });
        const unsupported = yield* probe.runSystem;
        const unsupportedById = Record.fromEntries(
          Arr.map(unsupported.checks, (check) => [check.id, check] as const),
        );
        assert.strictEqual(unsupportedById["seccomp"]?.status, "pass");
        assert.strictEqual(unsupportedById["project-quotas"]?.status, "degraded");
        const unsupportedAllowed = yield* quotaGuard.hardQuotasAllowed;
        const unsupportedQuota = yield* prepared("soft-without-prjquota");
        assert.isFalse(unsupportedAllowed);
        assert.strictEqual(unsupportedQuota, "soft");
      }),
  );

  it.effect("applies a cap the kernel refused on the next light pass", () =>
    onNode(function* (scene) {
      const volumes = yield* Volumes.Volumes;
      const operationRunner = yield* OperationRunner;
      const host = yield* FakeHostControl;
      const watcher = yield* EngineWatcher;
      yield* watcher.onEngineBack;
      const created = yield* volumes.create(scene.admin, scene.project.id, {
        name: "world",
        capBytes: 64 * MiB,
        ownerUid: Ownership.containerUid(1000),
        ownerGid: Ownership.containerGid(1000),
      });
      const opId = yield* operationRunner.submit(
        scene.admin,
        "volume.create",
        { project: scene.project.id },
        {
          kind: "volume.prepare",
          scope: `project:${scene.project.id}`,
          steps: [
            {
              tag: VolumeProvisioner.PREPARATION_STEPS.allocate,
              input: { volumeId: created.id, workerImage: "alloco/alloco:1" },
            },
          ],
          locks: [],
          input: { volumeId: created.id },
        },
      );
      assert.strictEqual((yield* operationRunner.awaitOperation(opId)).state, "done");
      const read = yield* volumes.get(scene.admin, created.id);
      const dir = read.value.allocation?.directory ?? "";
      assert.strictEqual(read.value.allocation?.preparation.quota, "hard");

      yield* host.failQuota(dir, "EIO");
      const raise = { capBytes: 96 * MiB, revision: read.value.revision };
      yield* Effect.flip(volumes.updateCap(scene.admin, created.id, raise));
      yield* host.failQuota(dir, undefined);
      assert.strictEqual((yield* host.quotaOf(dir))?.bytesCap, 64 * MiB);

      yield* watcher.reconcile;
      assert.strictEqual((yield* host.quotaOf(dir))?.bytesCap, 96 * MiB);
    }),
  );

  it.effect(
    "notices an engine restart between two pings: the exit it missed is restarted, events flow again",
    () =>
      onNode(function* (scene) {
        const watcher = yield* EngineWatcher;
        const supervisor = yield* UnitReconciler;
        const activity = yield* supervisor.activity;
        const control = yield* FakeEngineControl;
        const paper = yield* runningServer(scene, "paper");
        const container = yield* containerOf(paper.id);
        yield* watcher.start;
        // Joins the pass the first ping began, so nothing else races the restart below.
        yield* watcher.onEngineBack;
        const before = yield* watcher.passes;

        yield* control.restartEngine(
          Effect.andThen(control.exit(container, { exitCode: 1 }), TestClock.adjust(1)),
        );
        yield* expectValue(
          awaitActivity(activity, (entry) => entry._tag === "eventsEnded"),
          { _tag: "eventsEnded", reason: "closed" },
        );
        yield* unitIs(paper.id, (unit) => unit.run?.generation === 2);
        yield* watcher.onEngineBack;
        const passes = yield* watcher.passes;
        assert.isAbove(passes, before);
        assert.strictEqual((yield* runtimeOf(paper.id)).state, "running");

        yield* control.exit(container, { exitCode: 1 });
        yield* awaitActivity(
          activity,
          (entry) => entry._tag === "observed" && entry.action === "die",
        );
        yield* recorded;
        yield* expectValue(runsOf(paper.id), [
          [1, "unknown"],
          [2, "crash"],
        ]);
      }),
  );

  it.effect("backs off when the events stream keeps ending while the engine still answers", () =>
    onNode(function* (scene) {
      const watcher = yield* EngineWatcher;
      const supervisor = yield* UnitReconciler;
      const activity = yield* supervisor.activity;
      const control = yield* FakeEngineControl;
      const ended = awaitActivity(activity, (entry) => entry._tag === "eventsEnded");
      yield* watcher.start;
      yield* watcher.onEngineBack;
      const before = yield* watcher.passes;

      yield* Ref.set(scene.hooks.deadEvents, true);
      yield* control.restartEngine();
      // The first end recovers at once; the stream it reopens ends again.
      yield* ended;
      yield* ended;
      yield* expectValue(watcher.passes, before + 1);
      yield* TestClock.adjust("999 millis");
      yield* expectValue(watcher.passes, before + 1);
      yield* TestClock.adjust("1 millis");
      yield* ended;
      yield* expectValue(watcher.passes, before + 2);
      yield* TestClock.adjust("1999 millis");
      yield* expectValue(watcher.passes, before + 2);
      yield* check(scene.logged, (actual) => assert.include(actual, "engine.events.backoff"));

      // Events flow again; one delivered event proves the stream healthy and resets the wait.
      yield* Ref.set(scene.hooks.deadEvents, false);
      yield* TestClock.adjust("1 millis");
      // Joins the pass the backoff let through, and runs one after it: the stream is open.
      yield* watcher.onEngineBack;
      yield* runningServer(scene, "paper");
      yield* awaitActivity(
        activity,
        (entry) => entry._tag === "observed" && entry.action === "start",
      );
      const healthy = yield* watcher.passes;
      yield* Ref.set(scene.hooks.deadEvents, true);
      yield* control.restartEngine();
      yield* ended;
      yield* ended;
      yield* expectValue(watcher.passes, healthy + 1);
    }),
  );

  it.effect("coalesces engine-back triggers during a pass into one trailing pass", () =>
    onNode(function* (scene) {
      const watcher = yield* EngineWatcher;
      const held = yield* Deferred.make<void>();
      yield* Ref.set(scene.hooks.info, Option.some(held));
      const fork = Effect.forkChild({ startImmediately: true });
      const first = yield* fork(watcher.onEngineBack);
      const more = yield* Effect.forEach([1, 2, 3], () => fork(watcher.onEngineBack), {
        concurrency: 1,
      });
      yield* Deferred.succeed(held, undefined);
      yield* Fiber.join(first);
      yield* Effect.forEach(more, Fiber.join, { concurrency: 1, discard: true });
      yield* expectValue(watcher.passes, 2);
      yield* expectValue(watcher.status, "ready");
    }),
  );

  it.effect("keeps a pending engine-back pass full when a light trigger follows it", () =>
    onNode(function* (scene) {
      const watcher = yield* EngineWatcher;
      const held = yield* Deferred.make<void>();
      yield* Ref.set(scene.hooks.info, Option.some(held));
      const fork = Effect.forkChild({ startImmediately: true });
      // A light pass runs; the engine comes back, then the 30 s timer fires, before it ends.
      const running = yield* fork(watcher.reconcile);
      const back = yield* fork(watcher.onEngineBack);
      const timer = yield* fork(watcher.reconcile);
      yield* Deferred.succeed(held, undefined);
      yield* Effect.forEach([running, back, timer], Fiber.join, { concurrency: 1, discard: true });
      yield* expectValue(watcher.passes, 1, "the engine-back pass ran in full");
    }),
  );

  it.effect(
    "on engine-back reconciles, starts in Starts after order, and admits what did not run",
    () =>
      onNode(function* (scene) {
        const supervisor = yield* UnitReconciler;
        const watcher = yield* EngineWatcher;
        const control = yield* FakeEngineControl;
        const db = yield* server(scene, "db");
        const web = yield* server(scene, "web", { startsAfter: [db.id] });
        const locked = yield* server(scene, "locked");
        const huge = yield* server(scene, "huge", {
          limits: { cpuMillis: 9000, memoryMiB: 1024, pidsLimit: 64 },
        });

        const operation = yield* Ids.make("op");
        const lockKey = `unit:${locked.id}`;
        const envelope = `{"input":null}`;
        yield* write(
          WriteSql.use((sql) =>
            Effect.all(
              [
                sql`UPDATE unit SET wanted_state = 'running' WHERE id IN (${db.id}, ${web.id}, ${locked.id}, ${huge.id})`,
                sql`
                INSERT INTO operation (id, kind, actor, state, scope, input_json, created_at)
                VALUES (${operation}, 'update', 'system', 'needs_attention',
                  ${`unit:${locked.id}`}, ${envelope}, 0)
              `,
                sql`INSERT INTO operation_lock (resource_key, operation_id, acquired_at) VALUES (${lockKey}, ${operation}, 0)`,
              ],
              { concurrency: 1, discard: true },
            ),
          ),
        );
        const before = (yield* control.calls).length;

        yield* watcher.onEngineBack;
        yield* recorded;

        const calls = yield* control.calls;
        const starts = Arr.filter(Arr.drop(calls, before), (call) => call === "start container");
        assert.strictEqual(starts.length, 2);
        const order = yield* TestAccess.select`
            SELECT u.name FROM run r JOIN unit u ON u.id = r.unit_id
            WHERE r.cause IS NULL ORDER BY r.started_at, r.rowid
          `;
        assert.deepStrictEqual(
          Arr.map(order, ([name]) => name),
          ["db", "web"],
        );
        yield* expectRuntime(huge.id, {
          state: "stopped",
          cause: NOT_ENOUGH_BUDGET,
          wanted: "running",
        });
        const lockedNow = yield* supervisor.view(locked.id);
        assert.isNull(Option.getOrThrow(lockedNow).run);
        // Held by its operation, it counts though it does not run; huge never did.
        yield* expectValue(budgetOf(locked.id), [[1000, 1024]]);
        yield* expectValue(budgetOf(huge.id), []);
        yield* expectValue(watcher.status, "ready");
      }),
  );

  it.effect("hydrates once: a later bootOnce keeps what memory learned since", () =>
    onNode(function* (scene) {
      const supervisor = yield* UnitReconciler;
      const paper = yield* runningServer(scene, "paper");
      yield* write(
        WriteSql.use(
          (sql) => sql`UPDATE unit SET observed_state = 'stopped' WHERE id = ${paper.id}`,
        ),
      );
      yield* supervisor.boot;
      assert.strictEqual((yield* runtimeOf(paper.id)).state, "running");
    }),
  );

  it.effect("tells the stream once a pass confirms a server the node last saw running", () =>
    onNode(function* (scene) {
      const supervisor = yield* UnitReconciler;
      const paper = yield* runningServer(scene, "paper");
      // As a boot leaves it: running before the restart, unknown until the engine is inspected.
      yield* write(
        WriteSql.use((sql) => sql`UPDATE unit SET observed_unconfirmed = 1 WHERE id = ${paper.id}`),
      );
      const live = yield* (yield* EventBus.EventBus).subscribe({});
      yield* supervisor.reconcileAll;
      yield* expectValue(
        TestAccess.select`SELECT observed_unconfirmed FROM unit WHERE id = ${paper.id}`,
        [[0]],
      );
      const told = Arr.flatMap(yield* Queue.clear(live), (signal) =>
        signal._tag === "event" &&
        signal.event.type === "unit.state" &&
        signal.event.resourceId === paper.id
          ? [signal.event.data]
          : [],
      );
      assert.deepStrictEqual(told, [{ state: "running", cause: null }]);
    }),
  );

  it.effect(
    "cancels and joins a start blocked in the engine before Stop returns: nothing runs, nothing stays reserved",
    () =>
      onNode(function* (scene) {
        const supervisor = yield* UnitReconciler;
        const paper = yield* server(scene, "paper");
        const held = yield* Deferred.make<void>();
        yield* Ref.set(scene.hooks.start, Option.some(held));
        yield* supervisor.start(scene.admin, paper.id);
        yield* unitIs(paper.id, (unit) => unit.starting);
        const container = yield* containerOf(paper.id);

        yield* supervisor.stop(scene.admin, paper.id);
        yield* Deferred.succeed(held, undefined);
        yield* expectValue(isRunning(container), false);
        yield* expectValue(startsOf, 0);
        yield* expectRuntime(paper.id, {
          wanted: "stopped",
          state: "stopped",
          starting: false,
          run: null,
        });
        yield* expectValue(budgetOf(paper.id), []);
        yield* expectValue(
          cell(TestAccess.select`SELECT wanted_state FROM unit WHERE id = ${paper.id}`),
          "stopped",
        );
      }),
  );

  it.effect("says nothing for a stop that changes nothing, as a resumed restore's", () =>
    onNode(function* (scene) {
      const reconciler = yield* UnitReconciler;
      const paper = yield* runningServer(scene, "paper");
      // The restore holds the server's lock while it stops it, and lets go once done.
      const operation = yield* holdByOperation(paper.id);
      const hold = yield* holdUnit(yield* ReadDb, operation)(paper.id);
      const options = { reason: "Stopped for a restore." };
      const copied = { unitId: hold.unitId, operationId: hold.operationId };
      // @ts-expect-error -- copying the IDs loses proof of lock ownership.
      expectTypeOf(reconciler.pauseFor).toBeCallableWith(copied);
      // @ts-expect-error -- a unit ID cannot authorize a stop.
      expectTypeOf(reconciler.stopFor).toBeCallableWith(paper.id, options);
      // @ts-expect-error -- restart also needs a verified hold.
      expectTypeOf(reconciler.restartFor).toBeCallableWith(copied);
      yield* reconciler.stopFor(hold, options);
      yield* reconciler.stopFor(hold, options);
      yield* write(
        WriteSql.use((sql) => sql`DELETE FROM operation_lock WHERE operation_id = ${operation}`),
      );
      const stale = yield* Effect.flip(reconciler.stopFor(hold, options));
      assert.strictEqual(stale._tag, "OperationBusy");
      yield* reconciler.stop(scene.admin, paper.id);
      yield* reconciler.stop(scene.admin, paper.id);
      yield* expectValue(historyOf(paper.id), ["unit.start", "unit.stop", "unit.stop"]);
      // The person's first Stop changed what is wanted: it says so; the second does not.
      const unit = yield* runtimeOf(paper.id);
      assert.deepInclude(unit, { state: "stopped", cause: "Stopped.", wanted: "stopped" });
    }),
  );

  it.effect(
    "refuses Stop and Restart while another operation holds the unit, before any intent",
    () =>
      onNode(function* (scene) {
        const supervisor = yield* UnitReconciler;
        const paper = yield* runningServer(scene, "paper");
        const container = yield* containerOf(paper.id);
        yield* holdByOperation(paper.id);

        yield* expectValue(
          TestAccess.refusal(supervisor.stop(scene.admin, paper.id)),
          "OperationBusy",
        );
        yield* expectValue(
          TestAccess.refusal(supervisor.restart(scene.admin, paper.id)),
          "OperationBusy",
        );
        yield* expectValue(TestAccess.select`SELECT count(*) FROM stop_intent`, [[0]]);
        yield* expectValue(isRunning(container), true);
        assert.strictEqual((yield* runtimeOf(paper.id)).state, "running");
      }),
  );

  it.effect(
    "adopts a running container left under the unit's name instead of killing it, on the next start",
    () =>
      onNode(function* (scene) {
        const failpoints = yield* FailpointsControl;
        const control = yield* FakeEngineControl;
        const engine = yield* Engine;
        const paper = yield* runningServer(scene, "paper");
        yield* stopNow(scene.admin, paper.id);
        const recorded = yield* containerOf(paper.id);
        // The recorded container is gone, and another runs under the unit's name that SQLite
        // never recorded: a create whose commit failed, then started by hand.
        yield* engine.removeContainer(recorded);
        yield* Ref.set(scene.hooks.afterCreate, Option.some(failpoints.armHere("beforeCommit")));
        yield* expectValue(TestAccess.refusal(startNow(paper.id)), "FailpointTriggered");
        const created = yield* control.created;
        const stray = Option.getOrThrow(Arr.last(created)).id;
        yield* engine.startContainer(stray);

        const started = yield* startNow(paper.id);
        assert.strictEqual(started._tag, "alreadyRunning");
        yield* expectValue(containerOf(paper.id), stray);
        yield* expectValue(isRunning(stray), true);
        const calls = yield* control.calls;
        assert.notInclude(calls, "kill container");
        yield* unitIs(
          paper.id,
          (unit) => unit.state === "running" && unit.run?.containerId === stray,
        );
        yield* expectValue(
          TestAccess.select`SELECT applied_container_id FROM unit WHERE id = ${paper.id}`,
          [[stray]],
        );
        yield* check(historyOf(paper.id), (actual) =>
          assert.deepStrictEqual(Arr.takeRight(actual, 3), [
            "unit.start",
            "unit.start.failed",
            "unit.start",
          ]),
        );
      }),
  );

  it.effect(
    "leaves a unit whose start is under way to that start: a full pass neither inspects nor records it",
    () =>
      onNode(function* (scene) {
        const supervisor = yield* UnitReconciler;
        const control = yield* FakeEngineControl;
        const paper = yield* runningServer(scene, "paper");
        yield* stopNow(scene.admin, paper.id);
        const held = yield* Deferred.make<void>();
        yield* Ref.set(scene.hooks.start, Option.some(held));
        const starting = yield* startNow(paper.id).pipe(Effect.forkChild);
        // Held at an engine start: the start holds the unit, its container still stopped.
        yield* unitIs(paper.id, (unit) => unit.starting);
        const before = (yield* control.calls).length;
        yield* supervisor.reconcileAll;
        // The pass the old supervisor raced here cannot run: it waits on the unit's lock.
        const calls = yield* control.calls;
        const during = Arr.drop(calls, before);
        assert.notInclude(during, "inspect container");
        yield* Deferred.succeed(held, undefined);
        assert.strictEqual((yield* Fiber.join(starting))._tag, "started");
        yield* recorded;
        assert.strictEqual((yield* runtimeOf(paper.id)).run?.generation, 2);
        yield* expectValue(exactRuns(paper.id), [
          [1, 0, "planned stop", 143, 0],
          [2, 1, null, null, 0],
        ]);
        yield* stopNow(scene.admin, paper.id);
        yield* expectValue(budgetOf(paper.id), []);
      }),
  );

  it.effect(
    "reads the container again when it starts between a start's inspect and its removal, never killing it",
    () =>
      onNode(function* (scene) {
        const control = yield* FakeEngineControl;
        const engine = yield* Engine;
        const activity = yield* (yield* UnitReconciler).activity;
        const paper = yield* runningServer(scene, "paper");
        const container = yield* containerOf(paper.id);
        yield* stopNow(scene.admin, paper.id);
        yield* awaitActivity(
          activity,
          (entry) =>
            entry._tag === "observed" && entry.action === "stop" && entry.containerId === container,
        );
        // Made from another spec, it is replaced on the next start rather than kept.
        yield* desire(paper.id, { ...SPEC, cmd: ["java", "-Xmx1G", "-jar", "paper.jar"] });
        const shown = yield* engine.inspectContainer(container);
        yield* Ref.set(
          scene.hooks.inspect,
          Option.some({
            id: container,
            result: Effect.gen(function* () {
              // As the start reads it stopped, someone starts it by hand.
              yield* Ref.set(scene.hooks.inspect, Option.none());
              yield* engine.startContainer(container);
              return shown;
            }).pipe(Effect.orDie),
          }),
        );

        const started = yield* startNow(paper.id);
        assert.strictEqual(started._tag, "alreadyRunning");
        yield* expectValue(containerOf(paper.id), container);
        yield* expectValue(isRunning(container), true);
        const calls = yield* control.calls;
        assert.include(calls, "remove container", "the removal was tried, and refused");
        assert.notInclude(calls, "kill container");
        yield* unitIs(paper.id, (unit) => unit.state === "running");
      }),
  );

  it.effect(
    "binds a running server a VM snapshot made again under a new id on engine back, never stopping it",
    () =>
      onNode(function* (scene) {
        const control = yield* FakeEngineControl;
        const paper = yield* runningServer(scene, "paper");
        const before = yield* containerOf(paper.id);
        const recreated = yield* Ref.make(before);
        yield* control.restartEngine(
          Effect.flatMap(control.recreate(before), (id) => Ref.set(recreated, id)),
        );
        const after = yield* Ref.get(recreated);
        assert.notStrictEqual(after, before);

        yield* (yield* EngineWatcher).onEngineBack;
        // The old container ended without a `die` event, which a pass waits for.
        yield* TestClock.adjust("5 seconds");
        yield* unitIs(paper.id, (unit) => unit.run?.generation === 2);
        yield* recorded;
        yield* expectValue(containerOf(paper.id), after);
        yield* expectValue(isRunning(after), true);
        yield* expectRuntime(paper.id, { state: "running", wanted: "running" });
        assert.strictEqual((yield* runtimeOf(paper.id)).run?.containerId, after);
        const calls = yield* control.calls;
        assert.notInclude(calls, "stop container");
        assert.notInclude(calls, "kill container");
        assert.strictEqual((yield* budgetOf(paper.id)).length, 1);
        yield* expectValue(runsOf(paper.id), [
          [1, "unknown"],
          [2, null],
        ]);
        // Nothing wedges on the old id: a start finds it running, a stop stops the new one.
        assert.strictEqual((yield* startNow(paper.id))._tag, "alreadyRunning");
        yield* stopNow(scene.admin, paper.id);
        yield* expectValue(isRunning(after), false);
        yield* expectValue(budgetOf(paper.id), []);
      }),
  );

  it.effect("binds a server made again under a new id as its container starts", () =>
    onNode(function* (scene) {
      const control = yield* FakeEngineControl;
      const engine = yield* Engine;
      const activity = yield* (yield* UnitReconciler).activity;
      const paper = yield* runningServer(scene, "paper");
      yield* stopNow(scene.admin, paper.id);
      const before = yield* containerOf(paper.id);
      const after = yield* control.recreate(before);
      // Its start event names the unit: wanted stopped, it is bound, then stopped as drift.
      yield* engine.startContainer(after);
      yield* awaitActivity(
        activity,
        (entry) => entry._tag === "driftStopped" && entry.containerId === after,
      );
      yield* expectValue(isRunning(after), false);
      yield* expectValue(
        TestAccess.select`SELECT applied_container_id FROM unit WHERE id = ${paper.id}`,
        [[after]],
      );
    }),
  );

  it.effect("reads a server's writers on the container holding its name, whatever its id", () =>
    onNode(function* (scene) {
      const control = yield* FakeEngineControl;
      const paper = yield* runningServer(scene, "paper");
      const before = yield* containerOf(paper.id);
      const after = yield* control.recreate(before);
      const { runtimeOf: writersOf } = yield* VolumeMounters.make;
      yield* check(writersOf(paper.id), (runtime) =>
        assert.deepInclude(runtime, { container: after, state: "running" }),
      );
    }),
  );

  it.effect("records a start that failed in the background in History, with its reason", () =>
    onNode(function* (scene) {
      const control = yield* FakeEngineControl;
      const supervisor = yield* UnitReconciler;
      const live = yield* (yield* EventBus.EventBus).subscribe({});
      const paper = yield* server(scene, "paper");
      yield* control.failNext("create container");
      yield* supervisor.start(scene.admin, paper.id);
      yield* unitIs(paper.id, (unit) => unit.state === "stopped");
      const { cause } = yield* runtimeOf(paper.id);
      assert.isNotNull(cause);
      yield* expectValue(historyOf(paper.id), ["unit.start", "unit.start.failed"]);
      const failed =
        yield* TestAccess.select`SELECT actor, json_extract(detail_json, '$.reason') FROM history_entry WHERE unit_id = ${paper.id} AND verb = 'unit.start.failed'`;
      assert.deepStrictEqual(failed, [["system", cause]]);
      // The stream tells whoever asked for the start, in the same commit.
      const asker = yield* cell(
        TestAccess.select`SELECT actor FROM history_entry WHERE unit_id = ${paper.id} AND verb = 'unit.start'`,
      );
      assert.match(String(asker), /^person:/u);
      const signals = yield* Queue.clear(live);
      const told = Arr.flatMap(signals, (signal) =>
        signal._tag === "event" && signal.event.type === "unit.start.failed" ? [signal.event] : [],
      );
      assert.strictEqual(told.length, 1);
      assert.deepInclude(told[0], { scope: String(asker), resourceId: paper.id });
      assert.deepStrictEqual(told[0]?.data, { reason: cause, actor: asker });
    }),
  );

  it.effect("removes every container the unit's labels name when the unit is discarded", () =>
    onNode(function* (scene) {
      const failpoints = yield* FailpointsControl;
      const control = yield* FakeEngineControl;
      const engine = yield* Engine;
      const paper = yield* runningServer(scene, "paper");
      yield* stopNow(scene.admin, paper.id);
      const recorded = yield* containerOf(paper.id);
      yield* engine.removeContainer(recorded);
      yield* Ref.set(scene.hooks.afterCreate, Option.some(failpoints.armHere("beforeCommit")));
      yield* expectValue(TestAccess.refusal(startNow(paper.id)), "FailpointTriggered");
      const created = yield* control.created;
      const stray = Option.getOrThrow(Arr.last(created)).id;
      yield* engine.startContainer(stray);

      const built = yield* Layer.build(UnitContainersLayer.layer);
      const containers = Context.get(built, UnitContainers);
      yield* containers.discard(paper.id);
      yield* expectValue(engine.listContainers({ [Label.unit]: paper.id }), []);
    }),
  );

  it.effect(
    "takes over the container a failed create left behind on the next start, and replaces a stale one",
    () =>
      onNode(function* (scene) {
        const failpoints = yield* FailpointsControl;
        const control = yield* FakeEngineControl;
        const engine = yield* Engine;
        const paper = yield* server(scene, "paper");
        const failNextCommit = Ref.set(
          scene.hooks.afterCreate,
          Option.some(failpoints.arm("beforeCommit")),
        );
        yield* failNextCommit;
        yield* expectValue(TestAccess.refusal(startNow(paper.id)), "FailpointTriggered");
        const [leftover] = yield* control.created;
        assert.isDefined(leftover);

        const adopted = yield* startNow(paper.id);
        assert.deepInclude(adopted, { _tag: "started", containerId: leftover.id });
        assert.strictEqual((yield* control.created).length, 1);
        yield* stopNow(scene.admin, paper.id);
        // The stop's buffered rows land now, not on the commit the failpoint is armed for.
        yield* recorded;

        yield* desire(paper.id, { ...SPEC, cmd: ["java", "-Xmx2G", "-jar", "paper.jar"] });
        yield* failNextCommit;
        yield* expectValue(TestAccess.refusal(startNow(paper.id)), "FailpointTriggered");
        yield* desire(paper.id, { ...SPEC, cmd: ["java", "-Xmx3G", "-jar", "paper.jar"] });
        const replaced = yield* startNow(paper.id);
        assert.strictEqual(replaced._tag, "started");
        const created = yield* control.created;
        assert.strictEqual(created.length, 3);
        const left = yield* engine.listContainers({ [Label.unit]: paper.id });
        assert.deepStrictEqual(
          Arr.map(left, (container) => container.id),
          [created[2]?.id],
        );
      }),
  );

  it.effect("keeps a crash restart's reservation through an engine-back pass in its backoff", () =>
    onNode(function* (scene) {
      const supervisor = yield* UnitReconciler;
      const activity = yield* supervisor.activity;
      const paper = yield* runningServer(scene, "paper");
      const reserved = yield* budgetOf(paper.id);
      assert.strictEqual(reserved.length, 1);
      const container = yield* containerOf(paper.id);
      yield* (yield* FakeEngineControl).exit(container, { exitCode: 7 });
      yield* awaitActivity(activity, (entry) => entry._tag === "restartScheduled");
      yield* (yield* EngineWatcher).onEngineBack;
      yield* expectValue(budgetOf(paper.id), reserved);
      yield* TestClock.adjust(1000);
      yield* awaitActivity(activity, (entry) => entry._tag === "restarted");
      assert.deepInclude((yield* runtimeOf(paper.id)).run, { generation: 2 });
      yield* expectValue(budgetOf(paper.id), reserved);
      yield* stopNow(scene.admin, paper.id);
      yield* expectValue(budgetOf(paper.id), []);
    }),
  );

  it.effect(
    "keeps an operation's admitted start reservation through an engine-back pass before the engine runs it",
    () =>
      onNode(function* (scene) {
        const paper = yield* server(scene, "paper");
        const operation = yield* holdByOperation(paper.id);
        const held = yield* Deferred.make<void>();
        yield* Ref.set(scene.hooks.start, Option.some(held));
        const reconciler = yield* UnitReconciler;
        type Request = Parameters<UnitStarts["startAction"]>[2];
        // @ts-expect-error -- a boolean cannot stand in for admission against the budget.
        expectTypeOf<true>().toExtend<Request["admission"]>();
        const starting = yield* Effect.forkChild(
          reconciler.startFor(paper.id, { operationId: operation }),
        );
        yield* unitIs(paper.id, (unit) => unit.starting);
        const reserved = yield* budgetOf(paper.id);
        assert.strictEqual(reserved.length, 1);
        yield* (yield* EngineWatcher).onEngineBack;
        yield* expectValue(budgetOf(paper.id), reserved);
        yield* Deferred.succeed(held, undefined);
        const outcome = yield* Fiber.join(starting);
        assert.strictEqual(outcome._tag, "started");
        yield* expectValue(budgetOf(paper.id), reserved);
        yield* write(
          WriteSql.use((sql) => sql`DELETE FROM operation_lock WHERE operation_id = ${operation}`),
        );
        yield* stopNow(scene.admin, paper.id);
        yield* expectValue(budgetOf(paper.id), []);
      }),
  );

  it.effect(
    "frees a failed start's reservation when nothing runs, but never one an operation owns",
    () =>
      onNode(function* (scene) {
        const shared = yield* volume(scene, "shared");
        const blocked = yield* server(scene, "blocked");
        const owned = yield* server(scene, "owned");
        yield* mount(blocked.id, shared.id, "/srv");
        yield* mount(owned.id, shared.id, "/srv");
        // Managed files that cannot land: a folder of the server's sits at each path.
        const files = yield* ManagedFiles;
        const host = yield* FakeHostControl;
        yield* host.addDirectory(`${shared.directory}/ops.json`);
        yield* host.addDirectory(`${shared.directory}/owned.json`);
        yield* files.create(scene.admin, blocked.id, { target: "/srv/ops.json", content: "[]" });
        yield* files.create(scene.admin, owned.id, { target: "/srv/owned.json", content: "[]" });

        const refused = yield* Effect.flip(startNow(blocked.id));
        assert.strictEqual(refused._tag, "Conflict");
        assert.include(refused.message, "/srv/ops.json: a directory is in the way");
        yield* expectValue(budgetOf(blocked.id), []);
        yield* expectRuntime(blocked.id, { state: "stopped" });
        // Failed before an engine start: the container was made, and never ran.
        const made = yield* containerOf(blocked.id);
        assert.isFalse((yield* (yield* Engine).inspectContainer(made)).state.running);

        const operation = yield* holdByOperation(owned.id);
        yield* expectValue(
          TestAccess.refusal(
            (yield* UnitReconciler).startFor(owned.id, { operationId: operation }),
          ),
          "Conflict",
        );
        yield* check(budgetOf(owned.id), (actual) => assert.strictEqual(actual.length, 1));
      }),
  );

  it.effect(
    "writes secret managed files for the server's uid, keeping +x, and plain ones for root",
    () =>
      onNode(function* (scene) {
        const paper = yield* server(scene, "paper");
        const variables = yield* Variables;
        yield* variables.edit(scene.admin, { kind: "unit", id: paper.id }, [
          { op: "set", key: "RCON_PASSWORD", kind: "secret", value: "hunter2" },
        ]);
        const files = yield* ManagedFiles;
        const secret = yield* files.create(scene.admin, paper.id, {
          target: "/data/rcon.properties",
          content: "rcon.password={{RCON_PASSWORD}}\n",
        });
        const script = yield* files.create(scene.admin, paper.id, {
          target: "/data/start.sh",
          content: "#!/bin/sh\nexec java -jar server.jar\n",
          executable: true,
        });
        const secretScript = yield* files.create(scene.admin, paper.id, {
          target: "/data/rcon.sh",
          content: "#!/bin/sh\nrcon -p {{RCON_PASSWORD}} save-all\n",
          executable: true,
        });
        yield* startNow(paper.id);
        const host = yield* FakeHostControl;
        yield* check(host.entry(`${MANAGED}/${paper.id}/${secret.id}`), (actual) =>
          assert.deepInclude(actual, {
            mode: FileMode.fromStat(0o400),
            uid: hostUid(1000),
            gid: hostGid(1000),
          }),
        );
        yield* check(host.entry(`${MANAGED}/${paper.id}/${secretScript.id}`), (actual) =>
          assert.deepInclude(actual, {
            mode: FileMode.fromStat(0o500),
            uid: hostUid(1000),
            gid: hostGid(1000),
          }),
        );
        yield* check(host.entry(`${MANAGED}/${paper.id}/${script.id}`), (actual) =>
          assert.deepInclude(actual, {
            mode: FileMode.fromStat(0o755),
            uid: hostUid(0),
            gid: hostGid(0),
          }),
        );

        // Clearing executable re-materializes on stop/start even when reusing the container.
        const before = yield* containerOf(paper.id);
        yield* files.update(scene.admin, paper.id, script.id, { executable: false });
        yield* files.update(scene.admin, paper.id, secretScript.id, { executable: false });
        yield* stopNow(scene.admin, paper.id);
        yield* startNow(paper.id);
        yield* expectValue(containerOf(paper.id), before);
        yield* check(host.entry(`${MANAGED}/${paper.id}/${script.id}`), (actual) =>
          assert.deepInclude(actual, {
            mode: FileMode.fromStat(0o644),
            uid: hostUid(0),
            gid: hostGid(0),
          }),
        );
        yield* check(host.entry(`${MANAGED}/${paper.id}/${secretScript.id}`), (actual) =>
          assert.deepInclude(actual, {
            mode: FileMode.fromStat(0o400),
            uid: hostUid(1000),
            gid: hostGid(1000),
          }),
        );
      }),
  );

  it.effect("says the store writes again at the next minute's rollups, with none to write", () =>
    onNode(function* () {
      const failpoints = yield* FailpointsControl;
      const commits = yield* CommitCoordinator;
      const metrics = yield* MetricsLoop;
      yield* metrics.flushRollups;
      yield* failpoints.armHere("sqliteFull");
      yield* Effect.flip(commits.commit(Effect.succeed({ result: undefined })));
      assert.isTrue(Option.isSome(yield* commits.refusing));
      // The disk has room again, and readiness says so once a write succeeds.
      yield* metrics.flushRollups;
      assert.isTrue(Option.isNone(yield* commits.refusing));
    }),
  );

  it.effect("rolls up the traffic of every run in a minute: 100 then 50 bytes make 150", () =>
    Effect.flatMap(toMinuteBoundary, (minute) =>
      onNode(function* (scene) {
        const paper = yield* runningServer(scene, "paper");
        const container = yield* containerOf(paper.id);
        const host = yield* FakeHostControl;
        yield* host.setCgroup(Cgroups.containerPath(container), FakeHost.freshCgroup);
        const control = yield* FakeEngineControl;
        const received = (rxBytes: number) =>
          control.setStats(container, {
            networks: { rxBytes, txBytes: 0 },
            cpuUsageNanos: 0,
            memoryBytes: 0,
            pids: 1,
          });
        const metrics = yield* MetricsLoop;
        yield* received(0);
        yield* metrics.tickOnce;
        yield* TestClock.adjust(2000);
        yield* received(100);
        yield* metrics.tickOnce;
        yield* stopNow(scene.admin, paper.id);
        yield* startNow(paper.id);
        yield* TestClock.adjust(2000);
        yield* received(50);
        yield* metrics.tickOnce;

        yield* TestClock.adjust(60_000);
        yield* metrics.flushRollups;
        const rollups =
          yield* TestAccess.select`SELECT bucket, rx_bytes FROM metric_rollup WHERE unit_id = ${paper.id}`;
        assert.deepStrictEqual(rollups, [[minute, 150]]);
      }),
    ),
  );

  it.effect("expires a stopped server's samples past the ring's hour, like a running one's", () =>
    onNode(function* (scene) {
      const paper = yield* runningServer(scene, "paper");
      const container = yield* containerOf(paper.id);
      const host = yield* FakeHostControl;
      yield* host.setCgroup(Cgroups.containerPath(container), FakeHost.freshCgroup);
      const metrics = yield* MetricsLoop;
      yield* metrics.tickOnce;
      yield* stopNow(scene.admin, paper.id);
      const kept = yield* metrics.readMetrics(scene.admin, paper.id);
      assert.strictEqual(kept.value.samples.length, 1);

      yield* TestClock.adjust(RING_HORIZON_MS + 1);
      yield* metrics.tickOnce;
      const expired = yield* metrics.readMetrics(scene.admin, paper.id);
      assert.deepStrictEqual(expired.value.samples, []);
    }),
  );

  it.effect("frees the latest coalesced reservation when a repeated Start fails safety", () =>
    onNode(function* (scene) {
      const supervisor = yield* UnitReconciler;
      const shared = yield* volume(scene, "shared");
      const db = yield* server(scene, "db");
      const nester = yield* server(scene, "nester", { startsAfter: [db.id] });
      yield* mount(nester.id, shared.id, "/srv");
      yield* (yield* FakeHostControl).addDirectory(`${shared.directory}/ops.json`);
      yield* (yield* ManagedFiles).create(scene.admin, nester.id, {
        target: "/srv/ops.json",
        content: "[]",
      });

      yield* supervisor.start(scene.admin, nester.id);
      yield* unitIs(nester.id, (unit) => unit.state === "waiting");
      yield* supervisor.start(scene.admin, nester.id);
      yield* startNow(db.id);
      yield* unitIs(nester.id, (unit) => unit.state === "stopped");
      yield* expectValue(budgetOf(nester.id), []);
      yield* expectRuntime(nester.id, { state: "stopped" });
    }),
  );

  it.effect("survives concurrent first starts racing to create their project network", () =>
    onNode(function* (scene) {
      const first = yield* server(scene, "first");
      const second = yield* server(scene, "second");
      const gate = yield* Deferred.make<void>();
      yield* Ref.set(scene.hooks.createNetwork, Option.some(gate));
      const fiberA = yield* Effect.forkChild(startNow(first.id));
      yield* Effect.yieldNow;
      const outcomeB = yield* startNow(second.id);
      assert.strictEqual(outcomeB._tag, "started");
      yield* Deferred.succeed(gate, undefined);
      const outcomeA = yield* Fiber.join(fiberA);
      assert.strictEqual(outcomeA._tag, "started");
    }),
  );

  it.effect("stops a recreated running replacement when Stop interrupts a waiting start", () =>
    onNode(function* (scene) {
      const control = yield* FakeEngineControl;
      const engine = yield* Engine;
      const supervisor = yield* UnitReconciler;
      const db = yield* server(scene, "db");
      const app = yield* server(scene, "app", { startsAfter: [db.id] });
      yield* startNow(db.id);
      yield* startNow(app.id);
      yield* stopNow(scene.admin, app.id);
      yield* stopNow(scene.admin, db.id);
      const oldId = yield* containerOf(app.id);

      yield* supervisor.start(scene.admin, app.id);
      yield* unitIs(app.id, (unit) => unit.state === "waiting");

      const replacement = yield* control.recreate(oldId);
      yield* engine.startContainer(replacement);
      yield* supervisor.stop(scene.admin, app.id);

      const inspected = yield* engine.inspectContainer(replacement);
      assert.isFalse(inspected.state.running);
      yield* expectValue(budgetOf(app.id), []);
      yield* expectRuntime(app.id, { state: "stopped" });
    }),
  );
});

layer(TestStore.platform, { buildPerTest: true })("lifecycle reconciliation", (it) => {
  it.effect(
    "settles and starts again a server whose death no event reported, the engine answering",
    () =>
      onNode(function* (scene) {
        const watcher = yield* EngineWatcher;
        const supervisor = yield* UnitReconciler;
        yield* watcher.start;
        yield* watcher.onEngineBack;
        const activity = yield* supervisor.activity;
        const paper = yield* runningServer(scene, "paper");
        const id = yield* containerOf(paper.id);
        yield* awaitStarted(activity, [id]);
        const passes = yield* watcher.passes;
        yield* (yield* FakeEngineControl).exitUnseen(id);
        yield* TestClock.adjust("90 seconds");
        yield* expectValue(watcher.status, "ready");
        yield* expectValue(watcher.passes, passes, "no engine-back pass was needed");
        yield* recorded;
        yield* check(exactRuns(paper.id), (actual) =>
          assert.deepStrictEqual(
            Arr.map(actual, ([generation, open, cause]) => [generation, open, cause]),
            [
              [1, 0, "unknown"],
              [2, 1, null],
            ],
          ),
        );
        yield* expectValue(isRunning(id), true);
        assert.strictEqual((yield* runtimeOf(paper.id)).state, "running");
      }),
  );

  it.effect("settles a run on its destroy when the engine dropped its die", () =>
    onNode(function* (scene) {
      const control = yield* FakeEngineControl;
      const activity = yield* (yield* UnitReconciler).activity;
      const paper = yield* runningServer(scene, "paper");
      const id = yield* containerOf(paper.id);
      yield* awaitStarted(activity, [id]);
      yield* control.exitUnseen(id);
      yield* (yield* Engine).removeContainer(id);
      yield* awaitActivity(
        activity,
        (entry) => entry._tag === "observed" && entry.action === "destroy",
      );
      // Its end unknown, it is wanted running: it starts again.
      yield* unitIs(paper.id, (unit) => unit.run?.generation === 2);
      yield* expectValue(runsOf(paper.id), [
        [1, "unknown"],
        [2, null],
      ]);
    }),
  );

  it.effect("replaces an events subscription the engine took but never answered", () =>
    onNode(function* (scene) {
      const watcher = yield* EngineWatcher;
      const control = yield* FakeEngineControl;
      const activity = yield* (yield* UnitReconciler).activity;
      const paper = yield* runningServer(scene, "paper");
      const id = yield* containerOf(paper.id);
      yield* awaitStarted(activity, [id]);
      yield* watcher.start;
      scene.hooks.hangEvents.on = true;
      yield* control.restartEngine();
      yield* TestClock.adjust("20 seconds");
      scene.hooks.hangEvents.on = false;
      yield* TestClock.adjust("2 minutes");
      yield* control.exit(id, { exitCode: 1 });
      // Only a live stream reports a `die`: the reconciliation would only read the exit.
      yield* awaitActivity(
        activity,
        (entry) => entry._tag === "observed" && entry.action === "die",
      );
    }),
  );

  it.effect("starts a wanted server again once the inspect the engine failed answers", () =>
    onNode(function* (scene) {
      const watcher = yield* EngineWatcher;
      const control = yield* FakeEngineControl;
      const paper = yield* runningServer(scene, "paper");
      const id = yield* containerOf(paper.id);
      yield* control.exitUnseen(id);
      yield* control.failNext("inspect container", 3, "server");
      yield* watcher.onEngineBack;
      yield* watcher.start;
      yield* TestClock.adjust("3 minutes");
      yield* expectValue(isRunning(id), true, "wanted running, started again");
      const unit = yield* runtimeOf(paper.id);
      assert.strictEqual(unit.state, "running");
      assert.strictEqual(unit.run?.generation, 2);
    }),
  );

  it.effect("finishes a stop the engine failed once, on the next reconciliation", () =>
    onNode(function* (scene) {
      const watcher = yield* EngineWatcher;
      yield* watcher.start;
      yield* watcher.onEngineBack;
      const paper = yield* runningServer(scene, "paper");
      const id = yield* containerOf(paper.id);
      yield* (yield* FakeEngineControl).failNext("stop container", 1, "server");
      const failed = yield* Effect.flip(stopNow(scene.admin, paper.id));
      assert.strictEqual(failed._tag, "EngineError");
      yield* expectValue(isRunning(id), true);
      yield* TestClock.adjust("1 minute");
      yield* expectValue(isRunning(id), false, "the durable stop intent was carried out");
      assert.strictEqual((yield* runtimeOf(paper.id)).state, "stopped");
      const open = yield* (yield* ReadDb).read(
        ReadSql.use((sql) => sql`SELECT unit_id FROM stop_intent WHERE ended_at IS NULL`.values),
      );
      assert.deepStrictEqual(open, [], "no stop left unfinished");
    }),
  );

  it.effect("notices the engine go away while an engine-back start waits on its dependencies", () =>
    onNode(function* (scene) {
      const watcher = yield* EngineWatcher;
      const control = yield* FakeEngineControl;
      const db = yield* server(scene, "db");
      const web = yield* server(scene, "web", { startsAfter: [db.id] });
      yield* write(
        WriteSql.use((sql) => sql`UPDATE unit SET wanted_state = 'running' WHERE id = ${web.id}`),
      );
      yield* (yield* EnginePhase).tell("lost");
      yield* watcher.start;
      yield* unitIs(web.id, (unit) => unit.state === "waiting");
      yield* control.disconnect;
      yield* TestClock.adjust("15 seconds");
      yield* expectValue(watcher.status, "offline");
    }),
  );

  it.effect("keeps a server renamed by hand as its server: the recorded container holds it", () =>
    onNode(function* (scene) {
      const paper = yield* runningServer(scene, "paper");
      const id = yield* containerOf(paper.id);
      yield* check(budgetOf(paper.id), (actual) => assert.lengthOf(actual, 1));
      Object.assign(scene.hooks.renamed, { id, name: "paper-by-hand" });
      yield* (yield* EngineWatcher).onEngineBack;
      yield* expectValue(isRunning(id), true);
      assert.strictEqual((yield* runtimeOf(paper.id)).state, "running");
      yield* check(budgetOf(paper.id), (actual) => assert.lengthOf(actual, 1));
      assert.strictEqual((yield* runtimeOf(paper.id)).run?.containerId, id);
      assert.deepStrictEqual((yield* straysNow).containers, []);
    }),
  );

  it.effect("names a new server readably, and keeps it through a stop and start", () =>
    onNode(function* (scene) {
      const engine = yield* Engine;
      const paper = yield* runningServer(scene, "Paper Ünïcode 🎮");
      const id = yield* containerOf(paper.id);
      const { name } = yield* engine.inspectContainer(id);
      assert.match(
        name,
        new RegExp(
          `^[a-z0-9-]*paper-unicode\\.${paper.id}\\.${installationTag(engine.installation)}$`,
          "u",
        ),
      );
      yield* stopNow(scene.admin, paper.id);
      yield* startNow(paper.id);
      assert.strictEqual(yield* containerOf(paper.id), id, "its spec, name aside, is unchanged");
    }),
  );

  it.effect("keeps a server created under the legacy name and spec until it is recreated", () =>
    onNode(function* (scene) {
      const engine = yield* Engine;
      const paper = yield* server(scene, "paper");
      const legacy = objectName(engine.installation, paper.id);
      // As an earlier alloco left it: its name, and a spec hash that no longer matches.
      const old = yield* engine.createContainer({
        name: legacy,
        kind: "server",
        image: IMAGE,
        labels: { [Label.unit]: paper.id },
        resources: { cpuMillis: 100, memoryBytes: 64 * MiB },
        user: SPEC.user,
        network: { mode: "none" },
      });
      yield* engine.startContainer(old);
      yield* write(
        WriteSql.use(
          (sql) => sql`UPDATE unit SET applied_container_id = ${old} WHERE id = ${paper.id}`,
        ),
      );
      yield* startNow(paper.id);
      assert.strictEqual(yield* containerOf(paper.id), old, "a running server is never recreated");
      yield* expectValue(isRunning(old), true);
      assert.deepStrictEqual((yield* straysNow).containers, []);

      yield* stopNow(scene.admin, paper.id);
      yield* startNow(paper.id);
      const fresh = yield* containerOf(paper.id);
      assert.notStrictEqual(fresh, old);
      assert.isTrue(
        Str.endsWith(`-paper.${paper.id}.${installationTag(engine.installation)}`)(
          (yield* engine.inspectContainer(fresh)).name,
        ),
      );
      const gone = yield* Effect.flip(engine.inspectContainer(old));
      assert.strictEqual(gone._tag, "EngineNotFound");
      yield* recorded;
      assert.deepStrictEqual((yield* straysNow).containers, []);
    }),
  );

  it.effect(
    "keeps the recorded server through stop, start, pause and unpause beside a copy named like it",
    () =>
      onNode(function* (scene) {
        const engine = yield* Engine;
        const supervisor = yield* UnitReconciler;
        const paper = yield* runningServer(scene, "paper");
        const id = yield* containerOf(paper.id);
        // Named as the previous alloco named it: the engine no longer refuses it beside the server.
        const copy = yield* engine.createContainer({
          name: objectName(engine.installation, paper.id),
          kind: "server",
          image: IMAGE,
          labels: { [Label.unit]: paper.id },
          resources: { cpuMillis: 100, memoryBytes: 64 * MiB },
          user: SPEC.user,
          network: { mode: "none" },
        });
        yield* engine.startContainer(copy);

        yield* stopNow(scene.admin, paper.id);
        yield* expectValue(isRunning(id), false);
        yield* startNow(paper.id);
        assert.strictEqual(yield* containerOf(paper.id), id);
        yield* expectValue(isRunning(id), true);

        const operation = yield* holdByOperation(paper.id);
        yield* supervisor.pauseFor(yield* holdUnit(yield* ReadDb, operation)(paper.id));
        assert.isTrue((yield* engine.inspectContainer(id)).state.paused);
        assert.isFalse((yield* engine.inspectContainer(copy)).state.paused);
        yield* supervisor.unpauseFor(paper.id);
        assert.isFalse((yield* engine.inspectContainer(id)).state.paused);

        yield* recorded;
        assert.strictEqual(yield* containerOf(paper.id), id);
        yield* expectValue(isRunning(copy), true, "alloco never stops what it does not run");
        assert.deepStrictEqual(
          Arr.map((yield* straysNow).containers, (container) => container.id),
          [copy],
        );
      }),
  );

  it.effect(
    "refuses recreation and delete without touching either container when a copy shares the unit",
    () =>
      onNode(function* (scene) {
        const engine = yield* Engine;
        const paper = yield* runningServer(scene, "paper");
        const id = yield* containerOf(paper.id);
        const copy = yield* engine.createContainer({
          name: renamedFrom(engine.installation, paper.id),
          kind: "server",
          image: IMAGE,
          labels: { [Label.unit]: paper.id },
          resources: { cpuMillis: 100, memoryBytes: 64 * MiB },
          user: SPEC.user,
          network: { mode: "none" },
        });
        yield* engine.startContainer(copy);
        yield* stopNow(scene.admin, paper.id);
        yield* desire(paper.id, { ...SPEC, cmd: ["java", "-Xmx1G"] });

        const startFailed = yield* Effect.flip(startNow(paper.id));
        assert.strictEqual(startFailed._tag, "EngineConflict");
        const afterStart = yield* engine.listContainers({
          [Label.unit]: paper.id,
          [Label.kind]: "server",
        });
        assert.deepStrictEqual(
          Arr.sort(
            Arr.map(afterStart, (container) => container.id),
            Order.String,
          ),
          Arr.sort([id, copy], Order.String),
        );
        const stillRecorded = yield* containerOf(paper.id);
        assert.strictEqual(stillRecorded, id);

        const built = yield* Layer.build(UnitContainersLayer.layer);
        const containers = Context.get(built, UnitContainers);
        const discardFailed = yield* Effect.flip(containers.discard(paper.id));
        assert.strictEqual(discardFailed._tag, "EngineConflict");
        const afterDiscard = yield* engine.listContainers({
          [Label.unit]: paper.id,
          [Label.kind]: "server",
        });
        assert.deepStrictEqual(
          Arr.sort(
            Arr.map(afterDiscard, (container) => container.id),
            Order.String,
          ),
          Arr.sort([id, copy], Order.String),
        );
      }),
  );

  it.effect("refuses to act on a server two containers are named for, with none recorded", () =>
    onNode(function* (scene) {
      const engine = yield* Engine;
      const control = yield* FakeEngineControl;
      const supervisor = yield* UnitReconciler;
      const paper = yield* runningServer(scene, "paper");
      const id = yield* containerOf(paper.id);
      const copy = yield* engine.createContainer({
        name: renamedFrom(engine.installation, paper.id),
        kind: "server",
        image: IMAGE,
        labels: { [Label.unit]: paper.id },
        resources: { cpuMillis: 100, memoryBytes: 64 * MiB },
        user: SPEC.user,
        network: { mode: "none" },
      });
      yield* engine.startContainer(copy);
      // As after a crash before the record: alloco cannot tell its server from the copy.
      yield* write(
        WriteSql.use(
          (sql) => sql`UPDATE unit SET applied_container_id = NULL WHERE id = ${paper.id}`,
        ),
      );
      const before = (yield* control.calls).length;

      const refused = yield* Effect.flip(supervisor.unpauseFor(paper.id));
      assert.strictEqual(refused._tag, "EngineConflict");
      yield* Effect.result(stopNow(scene.admin, paper.id));
      yield* Effect.result(startNow(paper.id));
      yield* Effect.result(recorded);

      const calls = Arr.drop(yield* control.calls, before);
      assert.deepStrictEqual(
        Arr.filter(calls, (call) =>
          ["stop container", "kill container", "remove container", "create container"].some(
            (verb) => call.startsWith(verb),
          ),
        ),
        [],
        "alloco never guesses",
      );
      yield* expectValue(isRunning(id), true);
      yield* expectValue(isRunning(copy), true);
      const report = yield* (yield* NodeProbe).runSystem;
      const stray = Option.getOrThrow(
        Arr.findFirst(report.checks, (found) => found.id === "stray-servers"),
      );
      assert.include(stray.found, renamedFrom(engine.installation, paper.id));
    }),
  );

  it.effect(
    "never touches a server container that maps to no server: a sweep passes it, Health names it",
    () =>
      onNode(function* (scene) {
        const engine = yield* Engine;
        const control = yield* FakeEngineControl;
        yield* runningServer(scene, "paper");
        // Left by a server deleted while alloco was down, under that server's own name.
        const ghost = yield* Ids.make("unt");
        const left = yield* engine.createContainer({
          name: objectName(engine.installation, ghost),
          kind: "server",
          image: IMAGE,
          labels: { [Label.unit]: ghost },
          resources: { cpuMillis: 100, memoryBytes: 64 * MiB },
          user: SPEC.user,
          network: { mode: "none" },
        });
        yield* engine.startContainer(left);
        const before = (yield* control.calls).length;

        yield* (yield* EngineWatcher).reconcile;
        yield* recorded;
        const calls = yield* control.calls;
        const touched = Arr.filter(Arr.drop(calls, before), (call) =>
          ["stop container", "kill container", "remove container", "start container"].includes(
            call,
          ),
        );
        assert.deepStrictEqual(touched, [], "alloco never acts on what maps to no server");
        yield* expectValue(isRunning(left), true);
        const report = yield* (yield* NodeProbe).runSystem;
        const orphans = Option.getOrThrow(
          Arr.findFirst(report.checks, (found) => found.id === "orphaned-objects"),
        );
        assert.include(orphans.found, objectName(engine.installation, ghost));
      }),
  );

  it.effect("reports a second container under a server's labels, and leaves it running", () =>
    onNode(function* (scene) {
      const engine = yield* Engine;
      const paper = yield* runningServer(scene, "paper");
      const id = yield* containerOf(paper.id);
      // A container with the server's labels under another name: the engine refuses only the name.
      const copy = yield* engine.createContainer({
        name: "paper-copy",
        kind: "server",
        image: IMAGE,
        labels: { [Label.unit]: paper.id },
        resources: { cpuMillis: 100, memoryBytes: 64 * MiB },
        user: SPEC.user,
        network: { mode: "none" },
      });
      yield* engine.startContainer(copy);
      const listedStrays = straysOf(
        engine.installation,
        yield* engine.listContainers({ [Label.kind]: "server" }),
        new Map([[paper.id, id]]),
      );
      assert.deepStrictEqual(
        Arr.map(listedStrays, (container) => container.id),
        [copy],
      );
      yield* (yield* EngineWatcher).reconcile;
      const strays = yield* straysNow;
      assert.deepStrictEqual(
        Arr.map(strays.containers, (container) => [container.id, container.name]),
        [[copy, "paper-copy"]],
      );
      assert.isNotNull(strays.observedAt);
      const report = yield* (yield* NodeProbe).runSystem;
      const stray = Option.getOrThrow(
        Arr.findFirst(report.checks, (found) => found.id === "stray-servers"),
      );
      assert.strictEqual(stray.status, "report");
      assert.include(stray.found, "paper-copy");
      const orphans = Arr.findFirst(report.checks, (found) => found.id === "orphaned-objects");
      assert.strictEqual(Option.getOrThrow(orphans).status, "pass");
      yield* expectValue(isRunning(copy), true, "alloco never stops what it does not own");
      yield* expectValue(isRunning(id), true);
      assert.strictEqual((yield* runtimeOf(paper.id)).run?.containerId, id);
    }),
  );

  it.effect("counts crashes on the monotonic clock, which a wall-clock step does not move", () =>
    TestClock.testClockWith((timer) => {
      let wallOffset = 0;
      const millis = () => timer.currentTimeMillisUnsafe() + wallOffset;
      const nanos = () => timer.currentTimeNanosUnsafe() + BigInt(wallOffset) * 1_000_000n;
      return onNode(function* (scene) {
        const supervisor = yield* UnitReconciler;
        const activity = yield* supervisor.activity;
        const control = yield* FakeEngineControl;
        const paper = yield* runningServer(scene, "paper");
        const id = yield* containerOf(paper.id);
        yield* awaitStarted(activity, [id]);
        const crash = Effect.andThen(
          control.exit(id, { exitCode: 1 }),
          awaitActivity(activity, (entry) => entry._tag === "observed" && entry.action === "die"),
        );
        for (const delay of [1000, 2000]) {
          yield* crash;
          yield* awaitActivity(activity, (entry) => entry._tag === "restartScheduled");
          yield* timer.adjust(delay);
          yield* awaitActivity(activity, (entry) => entry._tag === "restarted");
        }
        yield* awaitStarted(activity, [id]);
        wallOffset += 3 * 60 * 60 * 1000;
        yield* crash;
        assert.strictEqual((yield* runtimeOf(paper.id)).state, "halted");
      }).pipe(
        Effect.provideService(Clock.Clock, {
          currentTimeMillisUnsafe: millis,
          currentTimeMillis: Effect.sync(millis),
          currentTimeNanosUnsafe: nanos,
          currentTimeNanos: Effect.sync(nanos),
          monotonicTimeNanos: timer.monotonicTimeNanos,
          monotonicTimeNanosUnsafe: () => timer.monotonicTimeNanosUnsafe(),
          sleep: (duration) => timer.sleep(duration),
        }),
      );
    }),
  );

  it.effect("runs a stopped server whose Restart failed between its stop and its start", () =>
    onNode(function* (scene) {
      const watcher = yield* EngineWatcher;
      const paper = yield* runningServer(scene, "paper");
      yield* (yield* FakeEngineControl).failNext("start container", 1, "server");
      const failed = yield* Effect.flip((yield* UnitReconciler).restart(scene.admin, paper.id));
      assert.strictEqual(failed._tag, "EngineError");
      yield* expectValue(TestAccess.select`SELECT wanted_state FROM unit WHERE id = ${paper.id}`, [
        ["running"],
      ]);
      yield* watcher.start;
      yield* TestClock.adjust("1 minute");
      const after = yield* containerOf(paper.id);
      yield* expectValue(isRunning(after), true);
      yield* check(budgetOf(paper.id), (actual) => assert.lengthOf(actual, 1));
    }),
  );

  it.effect(
    "refuses a person's Stop while the store refuses writes, and says why a crash waits for it",
    () =>
      onNode(function* (scene) {
        const reconciler = yield* UnitReconciler;
        const failpoints = yield* FailpointsControl;
        const commits = yield* CommitCoordinator;
        const paper = yield* runningServer(scene, "paper");
        const id = yield* containerOf(paper.id);
        yield* failpoints.arm("sqliteFull", 1000);

        // Nothing is signalled before its stop is recorded: the server keeps running.
        const stop = yield* TestAccess.refusal(reconciler.stop(scene.admin, paper.id));
        assert.strictEqual(stop, "StoreFull");
        yield* expectValue(isRunning(id), true);
        const refusing = yield* commits.refusing;
        assert.deepStrictEqual(refusing, Option.some("the disk is full"));

        // A crash it cannot record is not restarted, and the view says why.
        const starts = yield* startsOf;
        yield* (yield* FakeEngineControl).exit(id, { exitCode: 1 });
        yield* unitIs(
          paper.id,
          (unit) => unit.cause === "Can't save changes: storage is refusing writes.",
        );
        yield* TestClock.adjust("5 seconds");
        yield* expectValue(startsOf, starts);

        // Writes again: the crash is recorded and restarted, and Stop works.
        yield* failpoints.disarm("sqliteFull");
        yield* TestClock.adjust("30 seconds");
        yield* unitIs(paper.id, (unit) => unit.run?.generation === 2);
        const writes = yield* commits.refusing;
        assert.isTrue(Option.isNone(writes));
        yield* expectValue(runsOf(paper.id), [
          [1, "crash"],
          [2, null],
        ]);
        yield* reconciler.stop(scene.admin, paper.id);
        yield* expectValue(budgetOf(paper.id), []);
      }),
  );

  it.effect(
    "keeps a server a person stopped outside alloco stopped, through an engine restart",
    () =>
      onNode(function* (scene) {
        const watcher = yield* EngineWatcher;
        const activity = yield* (yield* UnitReconciler).activity;
        yield* watcher.start;
        yield* watcher.onEngineBack;
        const paper = yield* runningServer(scene, "paper");
        const id = yield* containerOf(paper.id);
        yield* awaitStarted(activity, [id]);
        yield* TestClock.adjust("2 minutes");
        yield* (yield* Engine).stopContainer(id);
        yield* TestClock.adjust("5 minutes");
        yield* expectValue(isRunning(id), false);
        const stopped = yield* runtimeOf(paper.id);
        assert.deepInclude(stopped, {
          cause: "Stopped outside alloco.",
          wanted: "stopped",
        });
        yield* (yield* FakeEngineControl).restartEngine();
        yield* TestClock.adjust("1 minute");
        yield* expectValue(isRunning(id), false);
        assert.strictEqual((yield* runtimeOf(paper.id)).wanted, "stopped");
      }),
  );

  it.effect("pulls by its digest a pinned image the host lacks, then starts the server", () =>
    onNode(function* (scene) {
      const control = yield* FakeEngineControl;
      const paper = yield* server(scene, "paper");
      // As on a node restored onto a new host: the pinned image is not there.
      yield* control.missingImage(IMAGE);
      yield* control.failNext("pull image", 1, "server");
      const refused = yield* Effect.flip(startNow(paper.id));
      assert.include(refused.message, "pull image");
      assert.strictEqual((yield* runtimeOf(paper.id)).state, "stopped");

      yield* startNow(paper.id);
      const container = yield* containerOf(paper.id);
      const calls = yield* control.calls;
      const pulled = calls.lastIndexOf("pull image");
      assert.isAtLeast(pulled, 0);
      assert.isAbove(calls.lastIndexOf("create container"), pulled, "made once pulled");
      const found = yield* (yield* Engine).inspectContainer(container);
      assert.isTrue(found.state.running);
    }),
  );

  it.effect("tries a start that keeps failing again later and later, not on every pass", () =>
    onNode(function* (scene) {
      const watcher = yield* EngineWatcher;
      const control = yield* FakeEngineControl;
      const paper = yield* runningServer(scene, "paper");
      const id = yield* containerOf(paper.id);
      yield* control.exitUnseen(id);
      yield* control.failNext("start container", 1000, "server");
      yield* watcher.start;
      yield* TestClock.adjust("10 minutes");
      // Reconciliations every 30 s; retries after 30 s, 1, 2 and 4 minutes.
      const calls = yield* control.calls;
      const attempts = Arr.filter(calls, (call) => call === "start container");
      assert.isAtMost(attempts.length, 1 + 6);
      assert.isAtLeast(attempts.length, 1 + 3);
    }),
  );

  it.effect(
    "turns every Node › Health verdict unknown while the engine is away, and when stale",
    () =>
      onNode(function* (scene) {
        const watcher = yield* EngineWatcher;
        const health = yield* NodeHealth;
        const control = yield* FakeEngineControl;
        yield* watcher.start;
        yield* watcher.onEngineBack;
        // These are read live without the engine: they stay as they are.
        const LIVE = ["store-integrity", "offsite-database-backup", "master-key-backup"];
        const probed = Effect.map(health.read(scene.admin), (seen) =>
          Arr.filter(seen.value.checks, (check) => !LIVE.includes(check.id)),
        );
        const statuses = Effect.map(probed, (checks) =>
          Arr.dedupe(Arr.map(checks, (check) => check.status)),
        );
        yield* check(statuses, (actual) => assert.notInclude(actual, "unknown"));
        yield* control.disconnect;
        yield* TestClock.adjust("10 seconds");
        yield* expectValue(statuses, ["unknown"]);
        const [down] = yield* probed;
        assert.include(down?.found, "The engine stopped answering at");
        yield* control.reconnect;
        yield* TestClock.adjust("10 seconds");
        yield* check(statuses, (actual) => assert.notInclude(actual, "unknown"));
        const fresh = yield* probed;
        const ranAt = DateTime.toEpochMillis(Option.getOrThrow(Arr.head(fresh)).ranAt);
        assert.deepStrictEqual(asOf(fresh, ranAt + STALE_AFTER_MS), fresh);
        assert.deepStrictEqual(
          Arr.dedupe(Arr.map(asOf(fresh, ranAt + STALE_AFTER_MS + 1), (check) => check.status)),
          ["unknown"],
        );
        // While the engine answers, the checks run again before they go stale.
        yield* TestClock.adjust(STALE_AFTER_MS + 60_000);
        yield* check(statuses, (actual) => assert.notInclude(actual, "unknown"));
      }),
  );

  it.effect(
    "reports a server SQLite last saw running as unknown until the engine is read again",
    () =>
      Effect.gen(function* () {
        const { directory, hooks, logged, outside, boot, arrive } = yield* onMachine();
        const copy = yield* TestStore.dataDir;
        const unitId = yield* Effect.gen(function* () {
          const scene = yield* arrive;
          const paper = yield* runningServer(scene, "paper");
          yield* recorded;
          yield* killedInto(directory, copy);
          return paper.id;
        }).pipe(boot);
        yield* Effect.gen(function* () {
          const control = yield* FakeEngineControl;
          const supervisor = yield* UnitReconciler;
          const session = yield* (yield* Authenticator).login(
            TestAccess.ADMIN.username,
            TestAccess.ADMIN.password,
          );
          const units = yield* Units;
          const shown = Effect.map(units.get(session.principal, unitId), (seen) => [
            seen.value.observedState,
            seen.value.runtime.cause,
          ]);
          const stored = TestAccess.select`SELECT observed_state FROM unit WHERE id = ${unitId}`;
          yield* control.disconnect;
          yield* supervisor.boot;
          yield* expectValue(shown, [null, "Not read from the engine since alloco started."]);
          // What must assume it may still run reads it as it last was.
          yield* expectValue(stored, [["running"]]);
          assert.strictEqual((yield* runtimeOf(unitId)).state, "running");
          yield* control.reconnect;
          yield* (yield* EngineWatcher).onEngineBack;
          yield* recorded;
          yield* expectValue(shown, ["running", null]);
        }).pipe(TestStore.boot(zone(copy, hooks, logged, {}, outside)));
      }),
  );
});

layer(TestStore.platform, { buildPerTest: true })("lifecycle start and stop guards", (it) => {
  it.effect("gives a process that ignores SIGTERM its whole stop grace before SIGKILL", () =>
    onNode(function* (scene) {
      const parsed = RecipeParser.parse(`
slug: stubborn
name: Stubborn
runtime:
  image: registry.example/paper:1.21
  user: { uid: 1000, gid: 1000 }
  cmd: ["java", "-jar", "paper.jar"]
  workingDir: /data
  stopGraceSeconds: 8
volumes:
  - name: world
    target: /data
install: []
`);
      if (Result.isFailure(parsed)) return assert.fail(parsed.failure.message);
      const paper = yield* server(scene, "paper");
      yield* desire(paper.id, specOfRecipe(parsed.success.recipe));
      yield* startNow(paper.id);
      const id = yield* containerOf(paper.id);
      yield* (yield* FakeEngineControl).ignoreStopSignal(id);
      const stopping = yield* stopNow(scene.admin, paper.id).pipe(Effect.forkScoped);
      yield* TestClock.adjust("7 seconds");
      yield* expectValue(isRunning(id), true, "inside its 8 s grace");
      yield* TestClock.adjust("2 seconds");
      yield* Fiber.join(stopping);
      assert.deepStrictEqual(scene.hooks.stopTimeouts, [8]);
      const ended = yield* (yield* Engine).inspectContainer(id);
      assert.isFalse(ended.state.running);
      assert.strictEqual(ended.state.exitCode, 137);
    }),
  );

  it.effect("counts a server once across a restart's stop and start", () =>
    onNode(function* (scene) {
      const paper = yield* runningServer(scene, "paper");
      const before = yield* budgetOf(paper.id);
      assert.lengthOf(before, 1);
      yield* (yield* UnitReconciler).restart(scene.admin, paper.id);
      yield* expectValue(budgetOf(paper.id), before);
    }),
  );

  it.effect("lets go of the console it attached when the engine's start fails", () =>
    onNode(function* (scene) {
      const broker = yield* ConsoleBroker;
      const paper = yield* server(scene, "paper");
      yield* (yield* FakeEngineControl).failNext("start container", 1, "server");
      yield* Effect.flip(startNow(paper.id));
      yield* check(broker.active(paper.id), (active) => assert.isTrue(Option.isNone(active)));
    }),
  );

  it.effect("refuses a crash restart whose managed-file source went missing", () =>
    onNode(function* (scene) {
      const host = yield* FakeHostControl;
      const files = yield* ManagedFiles;
      const supervisor = yield* UnitReconciler;
      const activity = yield* supervisor.activity;
      const paper = yield* server(scene, "paper");
      const world = yield* volume(scene, "world");
      yield* mount(paper.id, world.id, "/data");
      const ops = yield* files.create(scene.admin, paper.id, {
        target: "/etc/ops.json",
        content: "[]",
      });
      yield* startNow(paper.id);
      const id = yield* containerOf(paper.id);
      yield* awaitStarted(activity, [id]);
      yield* host.removeEntry(`${MANAGED}/${paper.id}/${ops.id}`);
      yield* (yield* FakeEngineControl).exit(id, { exitCode: 1 });
      yield* awaitActivity(activity, (entry) => entry._tag === "restartScheduled");
      yield* TestClock.adjust("1 second");
      const failed = yield* awaitActivity(
        activity,
        (entry) => entry._tag === "restartFailed" || entry._tag === "restarted",
      );
      assert.strictEqual(failed._tag, "restartFailed");
      assert.include(failed._tag === "restartFailed" ? failed.reason : "", "is missing");
      yield* expectValue(isRunning(id), false);
    }),
  );

  it.effect("records the desired spec of a running container it adopts only if made from it", () =>
    onNode(function* (scene) {
      const failpoints = yield* FailpointsControl;
      const control = yield* FakeEngineControl;
      const engine = yield* Engine;
      for (const made of ["desired", "other"] as const) {
        const unit = yield* server(scene, `paper-${made}`);
        // Its first create commits nothing: no applied spec, a container under its name.
        yield* Ref.set(scene.hooks.afterCreate, Option.some(failpoints.arm("beforeCommit")));
        yield* Effect.flip(startNow(unit.id));
        const all = yield* control.created;
        const created = Option.getOrThrow(Arr.last(all));
        if (made === "other") yield* desire(unit.id, { ...SPEC, cmd: ["java", "-Xmx1G"] });
        yield* engine.startContainer(created.id);
        const started = yield* startNow(unit.id);
        assert.strictEqual(started._tag, "alreadyRunning");
        const specs = yield* TestAccess.select`
            SELECT applied_spec_id = desired_spec_id, applied_container_id FROM unit
            WHERE id = ${unit.id}
          `;
        assert.deepStrictEqual(specs, [[made === "desired" ? 1 : null, created.id]]);
      }
    }),
  );
});
