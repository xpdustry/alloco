import { FileMode, Ids } from "@alloco/contract";
import * as EventBus from "@alloco/core/events/EventBus.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { EngineConflict, EngineError } from "@alloco/runtime/engine/EngineErrors.ts";
import type { EngineShape } from "@alloco/runtime/engine/EngineTypes.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label, objectName } from "@alloco/runtime/engine/Labels.ts";
import { unitContainerName } from "@alloco/runtime/engine/UnitContainer.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { hostGid, hostUid } from "@alloco/runtime/host/Ownership.ts";
import { QuotaGuard } from "@alloco/runtime/host/QuotaGuard.ts";
import { bridgePrefixOf } from "@alloco/runtime/net/NetworkInterfaceNames.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Record from "effect/Record";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";

import { Authenticator } from "#access/Authenticator.ts";
import * as TestAccess from "#access/TestAccess.ts";
import * as FakeBuildKit from "#builds/FakeBuildKit.ts";
import { Units } from "#catalog/Units.ts";
import { Variables } from "#catalog/Variables.ts";
import * as RecipeParser from "#recipes/format/Parser.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import * as Volumes from "#storage/Volumes.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { FailpointsControl } from "#store/FailpointsControl.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";
import { NodeSelf } from "#system/NodeContainer.ts";
import * as NodeHealth from "#system/NodeHealth.ts";
import { NodeProbe } from "#system/NodeProbe.ts";
import { parseSeccompGuardOutput, SECCOMP_GUARD_OK_LINE } from "#system/SeccompGuard.ts";
import { stepsOf } from "#system/TestHealth.ts";

import { EngineAvailability } from "./EngineAvailability.ts";
import { EngineWatcher } from "./EngineWatcher.ts";
import * as LostVolumes from "./LostVolumes.ts";
import { NOT_ENOUGH_BUDGET } from "./reconciler/Causes.ts";
import { expectValue } from "./TestLifecycle.ts";
import {
  budgetOf,
  cell,
  check,
  expectRuntime,
  containerOf,
  desire,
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
  runsOf,
  runtimeOf,
  runningServer,
  server,
  SPEC,
  startNow,
  startsOf,
  stopNow,
  unitIs,
  volume,
  write,
  zone,
} from "./TestLifecycleHarness.ts";
import * as UnitContainersLayer from "./UnitContainers.ts";
import { UnitContainers } from "./UnitContainers.ts";
import { UnitReconciler } from "./UnitReconciler.ts";
import { specOfRecipe } from "./UnitSpecs.ts";

/** A name `unit`'s server had under other slugs, as after a rename. */
const renamedFrom = (installation: string, unit: string) =>
  unitContainerName(installation, unit, { organisation: "old", project: "old", unit: "old" });

layer(TestStore.platform, { buildPerTest: true })("lifecycle probe and metrics", (it) => {
  it.effect("reports a prepared volume whose engine volume is lost, and never makes it again", () =>
    onNode(function* (scene) {
      yield* volume(scene, "kept");
      const lost = yield* volume(scene, "lost");
      const engine = yield* Engine;
      const probe = yield* NodeProbe;
      const passing = (yield* probe.runSystem).checks.find((check) => check.id === "lost-volumes");
      assert.strictEqual(passing?.status, "pass");
      yield* engine.removeVolume(objectName(engine.installation, lost.id));
      const report = yield* probe.runSystem;
      const found = report.checks.find((check) => check.id === "lost-volumes");
      assert.strictEqual(found?.status, "degraded");
      assert.strictEqual(found?.found, "Alloco cannot find the files of lost.");
      assert.deepInclude(found?.fix ?? [], { name: "lost", path: lost.directory });
      const again = yield* Effect.flip(
        engine.inspectVolume(objectName(engine.installation, lost.id)),
      );
      assert.strictEqual(again._tag, "EngineNotFound");
    }),
  );

  it.effect("records every other volume again when one cannot be inspected or is not its own", () =>
    onNode(function* (scene) {
      const broken = yield* volume(scene, "broken");
      const foreign = yield* volume(scene, "foreign");
      const fine = yield* volume(scene, "fine");
      const blank = yield* volume(scene, "blank");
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
      // A new disk, mounted where its files were.
      yield* engine.removeVolume(engineVolume(blank));
      yield* control.addDirectory(`${blank.directory}/lost+found`);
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
        [broken.id, foreign.id, blank.id],
      );
      const found = yield* LostVolumes.findLost(stale, readDb);
      assert.sameMembers(
        Arr.map(found.lost, ({ id }) => id),
        [foreign.id, blank.id],
      );
      assert.deepStrictEqual(
        Arr.map(found.unread, ({ id }) => id),
        [broken.id],
        "a volume that cannot be inspected is not called lost, and hides no other",
      );
    }),
  );

  it.effect(
    "fails the seccomp guard on any broken protection, and keeps the verdict without one",
    () =>
      Effect.sync(() => {
        const outcome = (exitCode: number, logs: string) =>
          parseSeccompGuardOutput(exitCode, logs).outcome;
        assert.strictEqual(outcome(0, `${SECCOMP_GUARD_OK_LINE}\n`), "passed");
        assert.strictEqual(outcome(1, `${SECCOMP_GUARD_OK_LINE}\n`), "inconclusive");
        assert.strictEqual(outcome(0, "no marker"), "inconclusive");
        const broken = [
          ["fionread=ok", "fionread=1"],
          ["fsgetxattr=ok", "fsgetxattr=1"],
          ["fssetxattr=1", "fssetxattr=ok"],
          ["setflags=1", "setflags=25"],
          ["setflags32=1", "setflags32=25"],
          ["uid=1000", "uid=0"],
          ["caps=0000000000000000", "caps=0000000000000001"],
          ["nnp=1", "nnp=0"],
          ["seccomp=2", "seccomp=0"],
        ] as const;
        for (const [good, bad] of broken) {
          const line = SECCOMP_GUARD_OK_LINE.replace(good, bad);
          assert.strictEqual(outcome(0, `${line}\n`), "failed", bad);
        }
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
      yield* (yield* EngineAvailability).tell("lost");
      yield* (yield* FakeEngineControl).failNext("inspect volume", 1, "offline");
      const recovery = Effect.map(NodeHealth.read(scene.admin), ({ value }) =>
        value.checks.filter(({ id }) => id === "engine-recovery").map(({ status }) => status),
      );
      yield* watcher.onEngineBack;
      yield* expectValue(watcher.status, "offline");
      yield* expectValue(recovered, 0);
      yield* expectValue(recovery, ["degraded"]);
      yield* watcher.start;
      yield* TestClock.adjust("5 seconds");
      yield* check(watcher.status, (status) => assert.strictEqual(status, "ready"));
      yield* expectValue(LostVolumes.findLost(engine, readDb), { lost: [], unread: [] });
      yield* expectValue(recovered, 1);
      yield* expectValue(recovery, []);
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

      // Files the kernel does not count escape the cap, whatever project they name.
      yield* control.setUsage(intact.directory, { bytesUsed: 0, inodesUsed: 1 });
      const withUncounted = yield* LostVolumes.findEscaped(engine, host, readDb, reapplyQuota);
      const uncounted = withUncounted.find(({ id }) => id === intact.id);
      assert.include(uncounted?.reason ?? "", "Only 1 of its");
      yield* control.setUsage(intact.directory, { bytesUsed: 0, inodesUsed: 10 });

      // New files in a folder that does not pass its project on would escape the cap.
      yield* control.setProjectOf(`${intact.directory}/world`, {
        projectId: (yield* host.getVolumeProject(intact.directory)).projectId,
        inherit: false,
      });
      const withLooseFolder = yield* LostVolumes.findEscaped(engine, host, readDb, reapplyQuota);
      const loose = withLooseFolder.find(({ id }) => id === intact.id);
      assert.include(loose?.reason ?? "", "New files in");
      yield* control.setProjectOf(
        `${intact.directory}/world`,
        yield* host.getVolumeProject(intact.directory),
      );

      // Two names of one file are one file.
      const linked: typeof host = {
        ...host,
        walkTree: (root, visit, options) =>
          host.walkTree(
            root,
            (path, entry) => {
              const link = { ...entry, nlink: 2, inode: "7" };
              if (entry.type === "file") visit(path, link);
              return visit(path, entry.type === "file" ? link : entry);
            },
            options,
          ),
      };
      yield* control.setUsage(intact.directory, { bytesUsed: 0, inodesUsed: 3 });
      const withLinks = yield* LostVolumes.findEscaped(engine, linked, readDb, reapplyQuota);
      assert.notInclude(
        Arr.map(withLinks, ({ id }) => id),
        intact.id,
      );
      yield* control.setUsage(intact.directory, { bytesUsed: 0, inodesUsed: 10 });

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
      assert.include(reported?.found ?? "", "copied");
      assert.include(stepsOf(reported), `${nested.directory}/world`);
      assert.notInclude(reported?.found ?? "", "intact");
      assert.notInclude(reported?.found ?? "", "deleted");
      assert.include(stepsOf(reported), "\nchattr -R -p ");
    }),
  );

  it.effect("checks again on its own a volume whose cap it could not check", () =>
    onNode(function* (scene) {
      yield* volume(scene, "data");
      const control = yield* FakeEngineControl;
      const watcher = yield* EngineWatcher;
      const probe = yield* NodeProbe;
      yield* (yield* QuotaGuard).settle(true);
      yield* write(
        WriteSql.use(
          (sql) =>
            sql`UPDATE volume_allocation SET preparation_json = json_set(preparation_json, '$.quota', 'hard')`,
        ),
      );
      const caps = Effect.map(
        probe.runSystem,
        ({ checks }) => checks.find(({ id }) => id === "volume-caps")?.status,
      );
      yield* control.failNext("inspect volume", 6, "server");
      yield* watcher.onEngineBack;
      yield* Effect.repeat(caps, { until: (status) => status === "degraded" });
      yield* watcher.start;
      yield* TestClock.adjust("10 minutes");
      yield* Effect.repeat(Effect.yieldNow, { times: 200 });
      yield* expectValue(caps, "pass");
    }),
  );

  it.effect("gives the kernel on its own a cap whose change never reached it", () =>
    onNode(function* (scene) {
      const data = yield* volume(scene, "data");
      yield* (yield* QuotaGuard).settle(true);
      yield* (yield* EngineWatcher).start;
      yield* TestClock.adjust("10 minutes");
      yield* Effect.repeat(Effect.yieldNow, { times: 200 });
      const capBytes = 96 * MiB;
      yield* write(
        WriteSql.use(
          (sql) =>
            sql`UPDATE volume SET cap_bytes = ${capBytes}, revision = revision + 1 WHERE id = ${data.id}`,
        ),
      );
      yield* write(
        WriteSql.use(
          (sql) =>
            sql`UPDATE volume_allocation SET preparation_json = json_set(preparation_json, '$.quota', 'hard')`,
        ),
      );
      yield* TestClock.adjust("1 minute");
      yield* Effect.repeat(Effect.yieldNow, { times: 200 });
      const quota = yield* (yield* FakeHostControl).quotaOf(data.directory);
      assert.strictEqual(quota?.bytesCap, capBytes);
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
          "address-pool": "pass",
          "managed-files-memory": "pass",
          "orphaned-objects": "pass",
          "stray-servers": "pass",
          lsm: "pass",
          "project-quotas": "degraded",
          builder: "degraded",
          "gateway-ports": "pass",
          "host-firewall": "pass",
          "storage-headroom": "pass",
          "lost-volumes": "pass",
        });
        assert.deepStrictEqual(
          Arr.map(Arr.take(report.checks, 2), (check) => check.status),
          ["degraded", "degraded"],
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

  it.effect("reports copies of servers, warning once, and what no row accounts for", () =>
    onNode(function* (scene) {
      const engine = yield* Engine;
      const control = yield* FakeEngineControl;
      const { runSystem } = yield* NodeProbe;
      const checkOf = (id: string) =>
        Effect.map(runSystem, ({ checks }) => checks.find((check) => check.id === id));
      const warnings = Effect.map(scene.logged, (logged) =>
        Arr.countBy(logged, (event) => event === "unit.container.stray"),
      );
      const paper = yield* runningServer(scene, "paper");
      const server = yield* containerOf(paper.id);
      yield* volume(scene, "data");
      const before = yield* checkOf("stray-servers");
      assert.strictEqual(before?.status, "pass");

      const own = { [Label.installation]: engine.installation };
      const copy = yield* control.plantForeignContainer("paper-copy", {
        ...own,
        [Label.kind]: "server",
        [Label.unit]: paper.id,
        [Label.unitName]: "paper",
      });
      const stray = yield* checkOf("stray-servers");
      assert.strictEqual(stray?.status, "degraded");
      assert.include(stray?.found, "paper-copy, a copy of paper (running)");
      assert.include(stepsOf(stray), `Keep container ${server}`);
      assert.include(stepsOf(stray), `container rm ${copy}`);
      const known = yield* checkOf("orphaned-objects");
      assert.strictEqual(known?.status, "pass", "the copy has its server's row");
      yield* expectValue(warnings, 1);

      const worker = yield* control.plantForeignContainer("old-worker", {
        ...own,
        [Label.kind]: "helper",
        [Label.operation]: "op_gone",
      });
      const name = objectName(engine.installation, "vol_gone");
      yield* engine.createVolume({
        name,
        kind: "volume",
        device: "/srv/old",
        labels: { [Label.volume]: "vol_gone" },
      });
      const orphaned = yield* checkOf("orphaned-objects");
      assert.strictEqual(orphaned?.status, "report");
      assert.include(orphaned?.found, `container old-worker, volume ${name}`);
      assert.notInclude(stepsOf(orphaned), "ctr", "it runs, so someone may use it");
      yield* control.exit(worker, { exitCode: 0 });
      const ended = yield* checkOf("orphaned-objects");
      assert.include(stepsOf(ended), `ctr -n alloco container rm ${worker}`);
      yield* engine.inspectContainer(worker);
      yield* engine.inspectVolume(name);
    }),
  );

  it.effect("gives no command to remove a container that may be the server", () =>
    onNode(function* (scene) {
      const { installation } = yield* Engine;
      const control = yield* FakeEngineControl;
      const { runSystem } = yield* NodeProbe;
      const strays = Effect.map(runSystem, ({ checks }) =>
        checks.find(({ id }) => id === "stray-servers"),
      );
      const paper = yield* runningServer(scene, "paper");
      const server = yield* containerOf(paper.id);
      const copy = yield* control.plantForeignContainer(renamedFrom(installation, paper.id), {
        [Label.installation]: installation,
        [Label.kind]: "server",
        [Label.unit]: paper.id,
      });
      // The server is down, and only its copy runs.
      yield* control.exitUnseen(server);
      const down = yield* strays;
      assert.include(stepsOf(down), copy);
      assert.notInclude(stepsOf(down), "ctr");

      // As a restored database: it recorded a container that is gone.
      yield* write(
        WriteSql.use(
          (sql) => sql`UPDATE unit SET applied_container_id = 'gone' WHERE id = ${paper.id}`,
        ),
      );
      const either = yield* strays;
      assert.strictEqual(either?.status, "degraded");
      assert.include(stepsOf(either), `(${server}) is exited`);
      assert.include(stepsOf(either), `(${copy}) is running`);
      assert.notInclude(stepsOf(either), "ctr");
    }),
  );

  it.effect("reports a host that loses secrets, addresses, disk graphs or Alloco itself", () =>
    onNode(function* () {
      const host = yield* FakeHostControl;
      const { installation } = yield* Engine;
      const { runSystem } = yield* NodeProbe;
      const checked = (restartPolicy: string, watched: boolean) =>
        runSystem.pipe(
          Effect.provideService(NodeSelf, {
            container: Effect.succeedSome({ id: "c1", name: "alloco", restartPolicy, watched }),
            storageDir: Effect.succeedNone,
            lastUpdate: Effect.succeedNone,
          }),
          Effect.map(({ checks }) => new Map(checks.map((check) => [check.id, check]))),
        );
      const own = { device: `${bridgePrefixOf(installation)}1`, destination: "10.42.1.0/24" };
      const eth = { device: "eth0", destination: "0.0.0.0/0" };
      yield* host.setProbe({ routes: [eth, own] });
      const sound = yield* checked("always", true);
      const ids = ["address-pool", "cgroup-io", "managed-files-memory", "node-restart-policy"];
      assert.deepStrictEqual(
        ids.map((id) => sound.get(id)?.status),
        ["pass", "pass", "pass", "pass"],
      );

      yield* host.setProbe({
        routes: [eth, own, { device: "wg0", destination: "10.42.0.0/15" }],
        cgroup: { version: "2", cpu: true, memory: true, pids: true, io: false },
      });
      yield* host.setInMemory(MANAGED, false);
      const broken = yield* checked("no", false);
      assert.deepStrictEqual(
        ids.map((id) => broken.get(id)?.status),
        ["degraded", "report", "degraded", "degraded"],
      );
      const pool = broken.get("address-pool");
      assert.include(pool?.found, "10.42.0.0/16 overlaps 10.42.0.0/15 on wg0");
      assert.include(stepsOf(pool), "--address-pool 10.44.0.0/16");
      assert.include(stepsOf(broken.get("node-restart-policy")), "alloco node start alloco");
      const unwatched = yield* checked("always", false);
      assert.include(unwatched.get("node-restart-policy")?.found, "does not watch");
    }),
  );

  it.effect(
    "notices an engine restart between two pings: the exit it missed is restarted, events flow again",
    () =>
      onNode(function* (scene) {
        const watcher = yield* EngineWatcher;
        const supervisor = yield* UnitReconciler;
        const eventsEnded = yield* supervisor.eventsEnded;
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
        yield* PubSub.take(eventsEnded);
        yield* unitIs(paper.id, (unit) => unit.state === "starting");
        yield* TestClock.adjust("1 second");
        yield* unitIs(paper.id, (unit) => unit.run?.generation === 2);
        yield* watcher.onEngineBack;
        const passes = yield* watcher.passes;
        assert.isAbove(passes, before);
        assert.strictEqual((yield* runtimeOf(paper.id)).state, "running");

        yield* control.exit(container, { exitCode: 1 });
        yield* unitIs(paper.id, (unit) => unit.run === null);
        yield* recorded;
        yield* expectValue(runsOf(paper.id), [
          [1, "crash"],
          [2, "crash"],
        ]);
      }),
  );

  it.effect("waits longer each time before it looks at an engine whose events keep ending", () =>
    onNode(function* (scene) {
      const watcher = yield* EngineWatcher;
      const control = yield* FakeEngineControl;
      yield* watcher.start;
      yield* watcher.onEngineBack;
      const ends = Effect.gen(function* () {
        yield* control.restartEngine();
        yield* Effect.repeat(Effect.yieldNow, { times: 1000 });
      });
      yield* ends;
      yield* watcher.onEngineBack;
      const before = yield* watcher.passes;
      yield* ends;
      yield* expectValue(watcher.passes, before);
      const logged = yield* scene.logged;
      assert.isTrue(logged.includes("engine.events.backoff"));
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

  it.effect("tells the stream once a pass confirms a server the node last saw running", () =>
    onNode(function* (scene) {
      const supervisor = yield* UnitReconciler;
      const paper = yield* runningServer(scene, "paper");
      // As a boot leaves it: running before the restart, unknown until the engine is inspected.
      yield* write(
        WriteSql.use((sql) => sql`UPDATE unit SET observed_unconfirmed = 1 WHERE id = ${paper.id}`),
      );
      const live = yield* (yield* EventBus.EventBus).subscribe({});
      yield* supervisor.reconcile(paper.id);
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

  it.effect("creates no container while the engine recovers", () =>
    onNode(function* (scene) {
      const paper = yield* server(scene, "paper");
      yield* (yield* EngineAvailability).tell("full");
      const refused = yield* Effect.flip(startNow(paper.id));
      assert.strictEqual(refused._tag, "EngineOffline");
      yield* expectValue(Effect.map((yield* FakeEngineControl).created, Arr.length), 0);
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

  it.effect(
    "reads the container again when it starts between a start's inspect and its removal, never killing it",
    () =>
      onNode(function* (scene) {
        const control = yield* FakeEngineControl;
        const engine = yield* Engine;
        const paper = yield* runningServer(scene, "paper");
        const container = yield* containerOf(paper.id);
        yield* stopNow(scene.admin, paper.id);
        yield* recorded;
        // Made from another spec, it is replaced on the next start rather than kept.
        yield* desire(paper.id, { ...SPEC, cmd: ["java", "-Xmx1G", "-jar", "paper.jar"] });
        const shown = yield* engine.inspectContainer(container);
        let byHand = false;
        yield* Ref.set(
          scene.hooks.inspect,
          Option.some({
            id: container,
            result: Effect.gen(function* () {
              // Someone starts it by hand, and the start reads it stopped until it tries to remove it.
              const calls = yield* control.calls;
              if (calls.includes("remove container")) {
                yield* Ref.set(scene.hooks.inspect, Option.none());
                return yield* engine.inspectContainer(container);
              }
              if (!byHand) yield* engine.startContainer(container);
              byHand = true;
              return shown;
            }).pipe(Effect.orDie),
          }),
        );

        yield* startNow(paper.id);
        yield* expectValue(containerOf(paper.id), container);
        yield* expectValue(isRunning(container), true);
        const calls = yield* control.calls;
        assert.include(calls, "remove container", "the removal was tried, and refused");
        assert.notInclude(calls, "kill container");
        yield* unitIs(paper.id, (unit) => unit.state === "running");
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
    "refuses Stop, Restart and Start while another operation holds the unit, before any intent",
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

        // Nor a start of one that the operation keeps stopped.
        const lobby = yield* server(scene, "lobby");
        yield* holdByOperation(lobby.id);
        yield* expectValue(
          TestAccess.refusal(supervisor.start(scene.admin, lobby.id)),
          "OperationBusy",
        );
        yield* expectValue(startsOf, 1);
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
        // Its configuration changed since, so the container still waits for a restart.
        yield* desire(paper.id, { ...SPEC, cmd: ["another"] });

        yield* startNow(paper.id);
        yield* expectValue(containerOf(paper.id), stray);
        yield* expectValue(isRunning(stray), true);
        const calls = yield* control.calls;
        assert.notInclude(calls, "kill container");
        yield* unitIs(
          paper.id,
          (unit) => unit.state === "running" && unit.run?.containerId === stray,
        );
        yield* expectValue(
          TestAccess.select`
            SELECT applied_container_id, applied_spec_id FROM unit WHERE id = ${paper.id}
          `,
          [[stray, null]],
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
});

layer(TestStore.platform, { buildPerTest: true })("lifecycle reconciliation", (it) => {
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
        }).pipe(TestStore.boot(zone(copy, hooks, logged, { outside })));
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
      yield* desire(paper.id, specOfRecipe(parsed.success));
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

  it.effect("refuses a crash restart whose managed-file source went missing", () =>
    onNode(function* (scene) {
      const host = yield* FakeHostControl;
      const files = yield* ManagedFiles;
      const paper = yield* server(scene, "paper");
      const world = yield* volume(scene, "world");
      yield* mount(paper.id, world.id, "/data");
      const ops = yield* files.create(scene.admin, paper.id, {
        target: "/etc/ops.json",
        content: "[]",
      });
      yield* startNow(paper.id);
      const id = yield* containerOf(paper.id);
      yield* host.removeEntry(`${MANAGED}/${paper.id}/${ops.id}`);
      yield* (yield* FakeEngineControl).exit(id, { exitCode: 1 });
      yield* unitIs(paper.id, (unit) => unit.run === null && unit.state === "starting");
      yield* TestClock.adjust("1 second");
      yield* unitIs(paper.id, (unit) => unit.cause?.includes("is missing") === true);
      yield* expectValue(isRunning(id), false);
    }),
  );
});
