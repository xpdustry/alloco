import { FileMode, Ids } from "@alloco/contract";
import * as EventBus from "@alloco/core/events/EventBus.ts";
import * as Cgroups from "@alloco/runtime/engine/Cgroups.ts";
import { envLines } from "@alloco/runtime/engine/ContainerPolicy.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import * as FakeHost from "@alloco/runtime/host/FakeHost.ts";
import { FakeHostControl } from "@alloco/runtime/host/FakeHost.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import { hostGid, hostUid } from "@alloco/runtime/host/Ownership.ts";
import * as ProjectQuota from "@alloco/runtime/host/ProjectQuota.ts";
import { QuotaGuard } from "@alloco/runtime/host/QuotaGuard.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import * as UnitConfig from "#catalog/UnitConfig.ts";
import { Variables } from "#catalog/Variables.ts";
import { holdUnit } from "#ops/Holds.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestOps from "#ops/TestOps.ts";
import { KeyPatches } from "#storage/KeyPatches.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import { Volumes } from "#storage/Volumes.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";
import { MetricsLoop } from "#system/MetricsLoop.ts";
import { NodeProbe } from "#system/NodeProbe.ts";

import { EngineWatcher } from "./EngineWatcher.ts";
import { DISK_LIMIT_CAUSE, RECOVERING_CAUSE } from "./reconciler/Causes.ts";
import * as ReconcileRows from "./reconciler/ReconcileRows.ts";
import { expectValue } from "./TestLifecycle.ts";
import {
  restartsAfter,
  budgetOf,
  check,
  expectRuntime,
  containerOf,
  desire,
  emitAt,
  exactRuns,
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
  toMinuteBoundary,
  unitIs,
  volume,
  write,
  zone,
} from "./TestLifecycleHarness.ts";
import * as UnitContainersLayer from "./UnitContainers.ts";
import { UnitContainers } from "./UnitContainers.ts";
import { UnitReconciler } from "./UnitReconciler.ts";

layer(TestStore.platform, { buildPerTest: true })("lifecycle", (it) => {
  it.effect(
    "restarts what ran through a reboot under lowered budgets, and refuses a fresh start over them",
    () =>
      Effect.gen(function* () {
        const { boot, arrive } = yield* onMachine();
        const { first, second, admin } = yield* Effect.gen(function* () {
          const scene = yield* arrive;
          const control = yield* FakeEngineControl;
          const first = yield* server(scene, "first");
          const second = yield* server(scene, "second");
          yield* startNow(first.id);
          yield* startNow(second.id);
          yield* write(
            WriteSql.use(
              (sql) =>
                sql`UPDATE organisation SET budget_cpu_millis = 1500, budget_memory_bytes = ${1536 * MiB} WHERE id = ${scene.org}`,
            ),
          );
          yield* control.reboot;
          return { first: first.id, second: second.id, admin: scene.admin };
        }).pipe(boot);
        yield* Effect.gen(function* () {
          const watcher = yield* EngineWatcher;
          yield* watcher.onEngineBack;
          yield* recorded;
          // A lowered budget never evicts what ran: both start again.
          for (const unitId of [first, second]) {
            assert.strictEqual((yield* runtimeOf(unitId)).state, "running");
            yield* expectValue(runsOf(unitId), [
              [1, "engine restart"],
              [2, null],
            ]);
            assert.strictEqual((yield* budgetOf(unitId)).length, 1);
          }
          yield* expectValue(startsOf, 4);
          yield* stopNow(admin, second);
          yield* expectValue(budgetOf(second), []);
          const refused = yield* Effect.flip(startNow(second));
          assert.strictEqual(refused._tag, "BudgetExceeded");
          yield* expectRuntime(second, { state: "stopped", run: null });
          yield* stopNow(admin, first);
          yield* expectValue(TestOps.budgetHolds, []);
        }).pipe(boot);
      }),
  );

  it.effect(
    "waits for the engine to finish recovering when it lost its volume records, then starts",
    () =>
      Effect.gen(function* () {
        const { outside, boot, arrive } = yield* onMachine();
        const paper = yield* Effect.gen(function* () {
          const scene = yield* arrive;
          const paper = yield* server(scene, "paper");
          const data = yield* volume(scene, "paper-data");
          yield* mount(paper.id, data.id, "/data");
          yield* startNow(paper.id);
          yield* recorded;
          const container = yield* containerOf(paper.id);
          return { id: paper.id, container, volume: data.id, directory: data.directory };
        }).pipe(boot);
        // A move to a new engine: the files stay, the engine's records do not.
        yield* Effect.gen(function* () {
          const engine = yield* Engine;
          const control = yield* FakeEngineControl;
          yield* control.reboot;
          yield* engine.removeContainer(paper.container, { force: true });
          const [found] = yield* engine.listVolumes({ [Label.volume]: paper.volume });
          if (found === undefined) return assert.fail("the volume has no engine volume");
          yield* engine.removeVolume(found.name);
          yield* (yield* FakeHostControl).addFile(`${paper.directory}/world.dat`);
        }).pipe(Effect.provide(outside));
        yield* Effect.gen(function* () {
          const starts = yield* startsOf;
          yield* (yield* UnitReconciler).boot;
          yield* unitIs(paper.id, (unit) => unit.state === "waiting" || unit.state === "stopped");
          yield* recorded;
          yield* expectRuntime(paper.id, { state: "waiting", cause: RECOVERING_CAUSE });
          yield* expectValue(startsOf, starts);
          yield* (yield* EngineWatcher).onEngineBack;
          yield* unitIs(paper.id, (unit) => unit.state === "running");
          yield* check(historyOf(paper.id), (verbs) =>
            assert.notInclude(verbs, "unit.start.failed"),
          );
        }).pipe(boot);
      }),
  );

  it.effect(
    "adopts a start SIGKILLed before its journal in a new process, past its delayed old events",
    () =>
      Effect.gen(function* () {
        const { directory, hooks, logged, outside, boot, arrive } = yield* onMachine();
        const copy = yield* TestStore.dataDir;
        const killed = yield* Effect.gen(function* () {
          const scene = yield* arrive;
          const paper = yield* runningServer(scene, "paper");
          const container = yield* containerOf(paper.id);
          const first = yield* (yield* Engine).inspectContainer(container);
          const oldStart = yield* Clock.currentTimeNanos;
          yield* TestClock.adjust(10);
          const oldDie = yield* Clock.currentTimeNanos;
          yield* stopNow(scene.admin, paper.id);
          yield* recorded;
          const reached = yield* Deferred.make<void>();
          yield* Ref.set(
            hooks.afterStart,
            Option.some(Effect.andThen(Deferred.succeed(reached, undefined), Effect.never)),
          );
          yield* TestClock.adjust(10);
          yield* startNow(paper.id).pipe(Effect.forkScoped);
          yield* Deferred.await(reached);
          yield* killedInto(directory, copy);
          return {
            unitId: paper.id,
            container,
            labels: first.labels,
            oldStart,
            oldDie,
            admin: scene.admin,
          };
        }).pipe(boot);
        yield* Ref.set(hooks.afterStart, Option.none());
        yield* Effect.gen(function* () {
          const supervisor = yield* UnitReconciler;
          // Killed between an engine start and recording its run: the start's intent is all there.
          yield* expectValue(exactRuns(killed.unitId), [[1, 0, "planned stop", 143, 0]]);
          yield* supervisor.boot;
          // Boot 1 opened one events stream; this process's consumer opens the next.
          yield* (yield* FakeEngineControl).eventsOpened(2);
          yield* recorded;
          const delayed = (action: string, timeNano: bigint, attributes = {}) =>
            emitAt(killed.container, action, timeNano, { ...killed.labels, ...attributes });
          yield* delayed("die", killed.oldDie, { exitCode: "143" });
          yield* delayed("start", killed.oldStart);
          assert.deepInclude((yield* runtimeOf(killed.unitId)).run, { generation: 2 });
          yield* (yield* EngineWatcher).onEngineBack;
          yield* delayed("start", killed.oldStart);
          yield* delayed("die", killed.oldDie, { exitCode: "143" });
          yield* recorded;
          const runtime = yield* runtimeOf(killed.unitId);
          assert.deepInclude(runtime.run, { generation: 2 });
          assert.isFalse(runtime.starting);
          yield* expectValue(exactRuns(killed.unitId), [
            [1, 0, "planned stop", 143, 0],
            [2, 1, null, null, 0],
          ]);
          yield* expectValue(startsOf, 2);
          yield* check(budgetOf(killed.unitId), (actual) => assert.strictEqual(actual.length, 1));
          yield* check(historyOf(killed.unitId), (actual) =>
            assert.notInclude(actual, "unit.started.external"),
          );
          yield* stopNow(killed.admin, killed.unitId);
          yield* expectValue(budgetOf(killed.unitId), []);
        }).pipe(TestStore.boot(zone(copy, hooks, logged, { outside })));
      }),
  );

  it.effect("records a crash no pass has seen before an operation starts the server again", () =>
    onNode(function* (scene) {
      const paper = yield* runningServer(scene, "paper");
      const operation = yield* holdByOperation(paper.id);
      yield* Ref.set(scene.hooks.beforeEvent, (event) =>
        event.action === "die" ? Effect.never : Effect.void,
      );
      const container = yield* containerOf(paper.id);
      yield* (yield* FakeEngineControl).exit(container, { exitCode: 1 });
      yield* (yield* UnitReconciler).startFor(paper.id, { operationId: operation });
      yield* expectValue(exactRuns(paper.id), [
        [1, 0, "crash", 1, 0],
        [2, 1, null, null, 0],
      ]);
    }),
  );

  it.effect("keeps that a server ran out of memory while alloco stopped it", () =>
    onNode(function* (scene) {
      const paper = yield* runningServer(scene, "paper");
      const container = yield* containerOf(paper.id);
      const control = yield* FakeEngineControl;
      yield* control.ignoreStopSignal(container);
      const stopping = yield* Effect.forkScoped(stopNow(scene.admin, paper.id));
      yield* unitIs(paper.id, (unit) => unit.state === "stopping");
      yield* control.exit(container, { exitCode: 137, oomKilled: true });
      yield* Fiber.join(stopping);
      yield* expectValue(exactRuns(paper.id), [[1, 0, "planned stop", 137, 1]]);
      assert.strictEqual((yield* runtimeOf(paper.id)).state, "stopped");
    }),
  );

  it.effect("admits only one simultaneous start into a one-server organisation budget", () =>
    onNode(function* (scene) {
      const first = yield* server(scene, "first");
      const second = yield* server(scene, "second");
      yield* write(
        WriteSql.use(
          (sql) =>
            sql`UPDATE organisation SET budget_cpu_millis = 1000, budget_memory_bytes = ${1024 * MiB} WHERE id = ${scene.org}`,
        ),
      );
      const ready = yield* Deferred.make<void>();
      const launch = (id: Ids.UnitId) =>
        Deferred.await(ready).pipe(Effect.andThen(startNow(id)), Effect.result);
      const one = yield* Effect.forkChild(launch(first.id));
      const two = yield* Effect.forkChild(launch(second.id));
      yield* Deferred.succeed(ready, undefined);
      const results = yield* Effect.all([Fiber.join(one), Fiber.join(two)], { concurrency: 1 });
      assert.deepStrictEqual(results.map((result) => result._tag).sort(), ["Failure", "Success"]);
      for (const result of results)
        if (result._tag === "Failure") assert.strictEqual(result.failure._tag, "BudgetExceeded");
      const held = yield* TestOps.budgetHolds;
      assert.deepStrictEqual(
        Arr.map(held, ([, cpu, memory]) => [cpu, memory]),
        [[1000, 1024]],
      );
      yield* stopNow(scene.admin, first.id);
      yield* stopNow(scene.admin, second.id);
      yield* expectValue(budgetOf(first.id), []);
      yield* expectValue(budgetOf(second.id), []);
      yield* expectValue(startsOf, 1);
    }),
  );

  it.effect("recovers a stop interrupted after its durable intent without restarting it", () =>
    onNode(function* (scene) {
      const paper = yield* runningServer(scene, "paper");
      const container = yield* containerOf(paper.id);
      yield* (yield* FakeEngineControl).ignoreStopSignal(container);
      const interrupted = yield* stopNow(scene.admin, paper.id).pipe(Effect.forkChild);
      yield* unitIs(paper.id, (unit) => unit.state === "stopping");
      // Interrupted mid-stop, as a crash of alloco leaves it: what finishes it is the intent.
      interrupted.interruptUnsafe();
      const back = yield* (yield* EngineWatcher).onEngineBack.pipe(Effect.forkChild);
      yield* TestClock.adjust(120_000);
      yield* Fiber.join(back);
      yield* recorded;
      yield* expectValue(runsOf(paper.id), [[1, "planned stop"]]);
      yield* expectValue(budgetOf(paper.id), []);
      yield* expectValue(
        TestAccess.select`SELECT count(*) FROM stop_intent WHERE ended_at IS NULL`,
        [[0]],
      );
      yield* expectRuntime(paper.id, { run: null, state: "stopped", wanted: "stopped" });
      yield* expectValue(startsOf, 1);
    }),
  );

  it.effect("does not stop a new run for a stop asked for before it", () =>
    onNode(function* (scene) {
      const paper = yield* runningServer(scene, "paper");
      const containerId = yield* containerOf(paper.id);
      yield* stopNow(scene.admin, paper.id);
      yield* TestStore.write(
        ReconcileRows.recordStopIntent(paper.id, { containerId, reason: "Restarting.", at: 0 }),
      );
      yield* startNow(paper.id);
      yield* (yield* UnitReconciler).reconcile(paper.id);
      yield* expectValue(runsOf(paper.id), [
        [1, "planned stop"],
        [2, null],
      ]);
    }),
  );

  it.effect(
    "admits, creates from the desired spec and starts: bridge address, sorted mounts, files, keys",
    () =>
      onNode(function* (scene) {
        const paper = yield* server(scene, "paper");
        const world = yield* volume(scene, "world");
        const plugins = yield* volume(scene, "plugins");
        yield* mount(paper.id, plugins.id, "/plugins");
        yield* mount(paper.id, world.id, "/data");
        const host = yield* FakeHostControl;
        yield* host.addFile(
          `${world.directory}/server.properties`,
          new TextEncoder().encode("motd=old\n"),
        );
        const files = yield* ManagedFiles;
        yield* files.create(scene.admin, paper.id, { target: "/data/ops.json", content: "[]" });
        const patches = yield* KeyPatches;
        yield* patches.set(scene.admin, paper.id, {
          target: "/data/server.properties",
          format: "properties",
          entries: [{ key: "motd", value: "{{ALLOCO_SERVER}} server" }],
        });
        const variables = yield* Variables;
        yield* variables.edit(scene.admin, { kind: "unit", id: paper.id }, [
          { op: "set", key: "EULA", kind: "value", value: "true" },
          { op: "set", key: "RCON_PASSWORD", kind: "secret", value: "hunter2" },
        ]);
        const portId = yield* Ids.make("prt");
        yield* write(
          WriteSql.use((sql) =>
            Effect.andThen(
              sql`INSERT INTO unit_port (id, unit_id, container_port, protocol, created_at) VALUES (${portId}, ${paper.id}, 25565, 'tcp', 0)`,
              sql`INSERT INTO port_claim (host_port, protocol, port_id, created_at) VALUES (25565, 'tcp', ${portId}, 0)`,
            ),
          ),
        );

        yield* startNow(paper.id);

        const control = yield* FakeEngineControl;
        const [created] = yield* control.created;
        assert.isDefined(created);
        const resolved = created.resolved;
        assert.strictEqual(resolved.image, IMAGE);
        assert.deepStrictEqual(resolved.user, { uid: 1000, gid: 1000 });
        // The engine mounts every volume with NoCopy: @alloco/runtime/engine/Policy.test.ts.
        assert.deepStrictEqual(
          Arr.map(resolved.mounts, (entry) => [entry.target, entry.kind]),
          [
            ["/data", "volume"],
            ["/plugins", "volume"],
          ],
        );
        // Inside a volume, a managed file is the volume's: written there, owned by its owner.
        const ops = yield* host.entry(`${world.directory}/ops.json`);
        assert.deepInclude(ops, { type: "file", mode: FileMode.fromStat(0o644) });
        assert.deepInclude(ops, { uid: hostUid(1000), gid: hostGid(1000) });
        assert.deepInclude(resolved.network, { ipv4Address: paper.bridgeIp });
        // How the engine groups published ports: @alloco/runtime/engine/Policy.test.ts.
        assert.deepStrictEqual(resolved.ports, [
          { containerPort: 25565, protocol: "tcp", hostIp: "0.0.0.0", hostPort: 25565 },
        ]);
        assert.includeMembers(
          [...envLines(resolved.process)],
          ["EULA=true", "RCON_PASSWORD=hunter2"],
        );
        assert.strictEqual(resolved.limits.memoryBytes, 1024 * MiB);
        const engine = yield* Engine;
        const networks = yield* engine.listNetworks();
        assert.deepStrictEqual(
          Arr.map(networks, (network) => ({ subnets: network.subnets, ipv6: network.ipv6 })),
          [{ subnets: [scene.project.subnet], ipv6: false }],
        );

        const properties = yield* host.entry(`${world.directory}/server.properties`);
        assert.strictEqual(
          new TextDecoder().decode(properties?.type === "file" ? properties.content : undefined),
          "motd=paper server\n",
        );
        yield* expectValue(budgetOf(paper.id), [[1000, 1024]]);
        yield* expectValue(runsOf(paper.id), [[1, null]]);
        const unit = yield* runtimeOf(paper.id);
        assert.strictEqual(unit.state, "running");
        assert.deepInclude(unit.run, { generation: 1 });
        const logged = yield* scene.logged;
        assert.include(logged, "unit.keys.applied");
        yield* expectValue(historyOf(paper.id), ["unit.start"]);
      }),
  );

  it.effect(
    "writes in-volume files and keys before the container starts, over hand edits at every start",
    () =>
      onNode(function* (scene) {
        const paper = yield* server(scene, "paper");
        const world = yield* volume(scene, "world");
        yield* mount(paper.id, world.id, "/data");
        const host = yield* FakeHostControl;
        const encode = (text: string) => new TextEncoder().encode(text);
        yield* host.addFile(`${world.directory}/server.properties`, encode("motd=old\n"));
        yield* (yield* ManagedFiles).create(scene.admin, paper.id, {
          target: "/data/ops.json",
          content: "[]",
        });
        yield* (yield* KeyPatches).set(scene.admin, paper.id, {
          target: "/data/server.properties",
          format: "properties",
          entries: [{ key: "motd", value: "managed" }],
        });
        const contents = Effect.fn("contents")(function* () {
          const read = (name: string) =>
            Effect.map(host.entry(`${world.directory}/${name}`), (entry) =>
              entry?.type === "file" ? new TextDecoder().decode(entry.content) : null,
            );
          return [yield* read("ops.json"), yield* read("server.properties")];
        });
        const heldStart = Effect.fn("heldStart")(function* () {
          const held = yield* Deferred.make<void>();
          yield* Ref.set(scene.hooks.start, Option.some(held));
          const start = yield* startNow(paper.id).pipe(Effect.forkChild);
          // The gate empties once `startContainer` reaches it.
          yield* Effect.yieldNow.pipe(
            Effect.andThen(Ref.get(scene.hooks.start)),
            Effect.repeat({ until: Option.isNone }),
          );
          const seen = yield* contents();
          const container = yield* containerOf(paper.id);
          yield* expectValue(isRunning(container), false);
          yield* Deferred.succeed(held, undefined);
          yield* Fiber.join(start);
          return seen;
        });

        yield* expectValue(heldStart(), ["[]", "motd=managed\n"]);
        yield* stopNow(scene.admin, paper.id);
        yield* host.addFile(`${world.directory}/ops.json`, encode('["hand"]'));
        yield* host.addFile(`${world.directory}/server.properties`, encode("motd=hand\n"));
        yield* expectValue(heldStart(), ["[]", "motd=managed\n"]);
      }),
  );

  it.effect(
    "creates a dual-stack project network and publishes IPv4 and IPv6 TCP/UDP ports on an IPv6 node",
    () =>
      onNode(function* (scene) {
        const host = yield* FakeHostControl;
        yield* host.setProbe({
          ipv6: { addresses: ["2001:41d0:620:7100:100::24"], defaultRoute: true },
        });
        yield* (yield* NodeProbe).runSystem;
        const paper = yield* server(scene, "dual-stack");
        const tcpPortId = yield* Ids.make("prt");
        const udpPortId = yield* Ids.make("prt");
        yield* write(
          WriteSql.use((sql) =>
            Effect.all(
              [
                sql`INSERT INTO unit_port (id, unit_id, container_port, protocol, created_at) VALUES (${tcpPortId}, ${paper.id}, 25565, 'tcp', 0)`,
                sql`INSERT INTO port_claim (host_port, protocol, port_id, created_at) VALUES (25565, 'tcp', ${tcpPortId}, 0)`,
                sql`INSERT INTO unit_port (id, unit_id, container_port, protocol, created_at) VALUES (${udpPortId}, ${paper.id}, 19132, 'udp', 0)`,
                sql`INSERT INTO port_claim (host_port, protocol, port_id, created_at) VALUES (19132, 'udp', ${udpPortId}, 0)`,
              ],
              { concurrency: 1, discard: true },
            ),
          ),
        );
        yield* startNow(paper.id);

        const engine = yield* Engine;
        const networks = yield* engine.listNetworks();
        assert.deepStrictEqual(
          Arr.map(networks, (network) => ({ subnets: network.subnets, ipv6: network.ipv6 })),
          [{ subnets: [scene.project.subnet, "fd0a:42:0:1::/64"], ipv6: true }],
        );
        const [created] = yield* (yield* FakeEngineControl).created;
        // Each container port's bindings in order, whatever order the ports come in.
        assert.deepStrictEqual(
          Arr.groupBy(
            created?.resolved.ports ?? [],
            (port) => `${port.containerPort}/${port.protocol}`,
          ),
          {
            "25565/tcp": [
              { containerPort: 25565, protocol: "tcp", hostIp: "0.0.0.0", hostPort: 25565 },
              { containerPort: 25565, protocol: "tcp", hostIp: "::", hostPort: 25565 },
            ],
            "19132/udp": [
              { containerPort: 19132, protocol: "udp", hostIp: "0.0.0.0", hostPort: 19132 },
              { containerPort: 19132, protocol: "udp", hostIp: "::", hostPort: 19132 },
            ],
          },
        );
      }),
  );

  it.effect(
    "refuses Start over the budget, and over a soft disk limit naming volume and sizes",
    () =>
      onNode(function* (scene) {
        const supervisor = yield* UnitReconciler;
        const big = yield* server(scene, "big", {
          limits: { cpuMillis: 9000, memoryMiB: 1024, pidsLimit: 64 },
        });
        const refused = yield* Effect.flip(supervisor.start(scene.admin, big.id));
        assert.deepInclude(refused, { _tag: "BudgetExceeded", resource: "cpu" });
        yield* expectValue(budgetOf(big.id), []);

        const full = yield* server(scene, "full");
        const data = yield* volume(scene, "data", 64 * MiB);
        yield* mount(full.id, data.id, "/data");
        const host = yield* FakeHostControl;
        yield* host.setUsage(data.directory, { bytesUsed: 70 * MiB, inodesUsed: 10 });
        const over = yield* Effect.flip(supervisor.start(scene.admin, full.id));
        assert.deepStrictEqual(over._tag === "DiskLimitExceeded" ? over.volumes : over, [
          {
            volumeId: data.id,
            name: "data",
            bytesUsed: 70 * MiB,
            capBytes: 64 * MiB,
            inodesUsed: 10,
            inodesCap: ProjectQuota.inodeCapOf(64 * MiB),
          },
        ]);
        assert.include(over.message, "data holds 73400320 of 67108864 bytes");
        const unit = yield* supervisor.view(full.id);
        assert.isTrue(Option.isNone(unit) || Option.getOrThrow(unit).wanted === "stopped");

        const inodeCap = ProjectQuota.inodeCapOf(64 * MiB);
        yield* host.setUsage(data.directory, { bytesUsed: 4096, inodesUsed: inodeCap + 5 });
        yield* (yield* Host).invalidateDiskUsageCache(data.directory);
        const overInodes = yield* Effect.flip(supervisor.start(scene.admin, full.id));
        assert.strictEqual(overInodes._tag, "DiskLimitExceeded");
        assert.include(overInodes.message, `data holds ${inodeCap + 5} of ${inodeCap} entries`);
      }),
  );

  it.effect(
    "pauses a held writer only once a pass under way ended, and no later pass unpauses it (B17)",
    () =>
      onNode(function* (scene) {
        const supervisor = yield* UnitReconciler;
        const engine = yield* Engine;
        const paper = yield* runningServer(scene, "paper");
        const container = yield* containerOf(paper.id);
        const paused = Effect.map(
          engine.inspectContainer(container),
          (found) => found.state.paused,
        );
        const inspecting = yield* Deferred.make<void>();
        const letInspect = yield* Deferred.make<void>();
        yield* Ref.set(
          scene.hooks.inspect,
          Option.some({
            id: container,
            result: Effect.gen(function* () {
              yield* Ref.set(scene.hooks.inspect, Option.none());
              yield* Deferred.succeed(inspecting, undefined);
              yield* Deferred.await(letInspect);
              return yield* engine.inspectContainer(container);
            }),
          }),
        );
        // A pass reads SQLite before any hold is recorded, then waits in its inspect.
        const pass = yield* Effect.forkChild(supervisor.reconcile(paper.id));
        yield* Deferred.await(inspecting);
        const operation = yield* holdByOperation(paper.id);
        const pausing = yield* Effect.forkChild(
          supervisor.pauseFor(yield* holdUnit(yield* ReadDb, operation)(paper.id)),
        );
        for (let i = 0; i < 50; i++) yield* Effect.yieldNow;
        yield* expectValue(paused, false, "the pause waits for the pass");
        yield* Deferred.succeed(letInspect, undefined);
        yield* Fiber.join(pass);
        yield* Fiber.join(pausing);
        yield* expectValue(paused, true);
        // Every pass after the pause reads the hold and leaves the writer frozen.
        yield* recorded;
        yield* supervisor.reconcile(paper.id);
        yield* expectValue(paused, true, "no pass unpauses a held writer");
        // Another operation trying to pause a unit held by someone else is refused as busy.
        const stranger = yield* Ids.make("op");
        const refused = yield* Effect.flip(holdUnit(yield* ReadDb, stranger)(paper.id));
        assert.strictEqual(refused._tag, "OperationBusy");
        yield* supervisor.unpauseFor(paper.id);
        yield* expectValue(paused, false);
      }),
  );

  it.effect(
    "starts a unit again as soon as its operation lets go, not on a later sweep (B18)",
    () =>
      onNode(function* (scene) {
        const supervisor = yield* UnitReconciler;
        const watcher = yield* EngineWatcher;
        const operationRunner = yield* OperationRunner;
        const paper = yield* runningServer(scene, "paper");
        const operation = yield* holdByOperation(paper.id);
        yield* supervisor.stopFor(yield* holdUnit(yield* ReadDb, operation)(paper.id), {
          reason: "Restoring.",
        });
        yield* recorded;
        yield* expectRuntime(paper.id, { state: "stopped", wanted: "running", run: null });
        yield* watcher.start;
        // The watcher's own engine-back pass ran while the unit was still held.
        yield* watcher.onEngineBack;
        yield* expectRuntime(paper.id, { state: "stopped" });
        const ended = yield* operationRunner.recover(scene.admin, operation, "abandon");
        assert.strictEqual(ended.state, "cancelled");
        // The clock never moves: the release itself wakes the unit's pass, which starts it.
        yield* unitIs(paper.id, (unit) => unit.state === "running" && unit.run !== null);
      }),
  );

  it.effect(
    "refuses to start on an unprepared volume before the engine could make one itself",
    () =>
      onNode(function* (scene) {
        const control = yield* FakeEngineControl;
        const paper = yield* server(scene, "paper");
        const world = yield* volume(scene, "world", 64 * MiB, { prepared: false });
        yield* mount(paper.id, world.id, "/data");
        const refused = yield* Effect.flip(startNow(paper.id));
        assert.strictEqual(refused._tag, "Conflict");
        assert.include(refused.message, `${world.id} is not prepared yet`);
        yield* unitIs(paper.id, (unit) => unit.state === "stopped");
        assert.include((yield* runtimeOf(paper.id)).cause, "is not prepared yet");
        yield* expectValue(control.created, []);
      }),
  );

  it.effect("refuses a start this node cannot enforce: a cgroup controller is missing", () =>
    onNode(function* (scene) {
      const host = yield* FakeHostControl;
      yield* host.setProbe({
        cgroup: { version: "2", cpu: true, memory: true, pids: false, io: true },
      });
      yield* (yield* NodeProbe).runSystem;
      const paper = yield* server(scene, "paper");
      const refused = yield* Effect.flip(startNow(paper.id));
      assert.strictEqual(refused._tag, "Conflict");
      assert.include(refused.message, "no pids cgroup controller");
    }),
  );

  it.effect("fails a start the host's disk quota cannot measure, recording why (B23)", () =>
    onNode(function* (scene) {
      const paper = yield* server(scene, "paper");
      const world = yield* volume(scene, "world");
      yield* mount(paper.id, world.id, "/data");
      // A hard quota whose project the filesystem has no record of: Q_GETQUOTA says ESRCH.
      yield* write(
        WriteSql.use(
          (sql) => sql`
              UPDATE volume_allocation
              SET preparation_json = json_set(preparation_json, '$.quota', 'hard'),
                quota_project_id = 4242
              WHERE volume_id = ${world.id} AND released_at IS NULL
            `,
        ),
      );
      yield* (yield* QuotaGuard).settle(true);
      const refused = yield* Effect.flip(startNow(paper.id));
      assert.deepInclude(refused, { _tag: "Conflict", code: "unit_not_startable" });
      assert.include(refused.message, "ESRCH");
      yield* unitIs(paper.id, (unit) => unit.state === "stopped");
      assert.include((yield* runtimeOf(paper.id)).cause, "disk quota (ESRCH)");
      yield* check(historyOf(paper.id), (actual) => assert.include(actual, "unit.start.failed"));
      yield* expectValue(startsOf, 0);
    }),
  );

  it.effect.each(["stop", "pause"] as const)(
    "never lets an operation %s a server it journaled but did not lock",
    (how) =>
      onNode(function* (scene) {
        const supervisor = yield* UnitReconciler;
        const paper = yield* runningServer(scene, "paper");
        const stranger = yield* Ids.make("op");
        const writers = `[{"writer":"${paper.id}","quiesced":"${how === "stop" ? "stopped" : "paused"}","resumeTo":"running"}]`;
        // Its journal holds the server, as an older recipe step's did; no lock does.
        yield* write(
          WriteSql.use((sql) =>
            Effect.andThen(
              sql`
                INSERT INTO operation (id, kind, actor, state, scope, input_json, created_at)
                VALUES (${stranger}, 'volume.backup', 'system', 'running', 'node',
                  '{"input":null}', 0)
              `,
              sql`
                INSERT INTO operation_step (operation_id, idx, tag, state, writer_states_json)
                VALUES (${stranger}, 0, 'lifecycle.backup.copy', 'running', ${writers})
              `,
            ),
          ),
        );
        const quieted = yield* Effect.flip(
          Effect.flatMap(holdUnit(yield* ReadDb, stranger)(paper.id), (hold) =>
            how === "stop"
              ? supervisor.stopFor(hold, { reason: "Stopped for a restore." })
              : supervisor.pauseFor(hold),
          ),
        );
        assert.strictEqual(quieted._tag, "OperationBusy");
        assert.strictEqual((yield* runtimeOf(paper.id)).state, "running");
      }),
  );

  it.effect("refuses a person's stop of a writer an unfinished step journaled, lock or not", () =>
    onNode(function* (scene) {
      const supervisor = yield* UnitReconciler;
      const paper = yield* runningServer(scene, "paper");
      const operation = yield* Ids.make("op");
      const writers = `[{"writer":"${paper.id}","quiesced":"stopped","resumeTo":"running"}]`;
      yield* write(
        WriteSql.use((sql) =>
          Effect.andThen(
            sql`
              INSERT INTO operation (id, kind, actor, state, scope, input_json, created_at)
              VALUES (${operation}, 'unit.update', 'system', 'running', ${`unit:${paper.id}`},
                '{"input":null}', 0)
            `,
            sql`
              INSERT INTO operation_step (operation_id, idx, tag, state, writer_states_json)
              VALUES (${operation}, 0, 'recipe.step', 'running', ${writers})
            `,
          ),
        ),
      );
      // A step that stopped a writer and has not put it back holds it, whatever it locked.
      const stopped = yield* supervisor.stop(scene.admin, paper.id).pipe(
        Effect.as("stopped"),
        Effect.catch((error) => Effect.succeed(error._tag)),
      );
      assert.strictEqual(stopped, "OperationBusy");
    }),
  );

  it.effect("refuses a start while another operation holds a volume it mounts, not its own", () =>
    onNode(function* (scene) {
      const paper = yield* server(scene, "paper");
      const world = yield* volume(scene, "world");
      yield* mount(paper.id, world.id, "/data");
      const operation = yield* Ids.make("op");
      yield* write(
        WriteSql.use((sql) =>
          Effect.andThen(
            sql`
              INSERT INTO operation (id, kind, actor, state, scope, input_json, created_at)
              VALUES (${operation}, 'files', 'system', 'running', 'node', '{"input":null}', 0)
            `,
            sql`INSERT INTO operation_lock (resource_key, operation_id, acquired_at) VALUES (${`vol:${world.id}`}, ${operation}, 0)`,
          ),
        ),
      );

      const refused = yield* Effect.flip(startNow(paper.id));
      assert.strictEqual(refused._tag, "Conflict");
      assert.include(refused.message, `busy with operation ${operation}`);
      yield* expectValue(startsOf, 0);

      yield* (yield* UnitReconciler).startFor(paper.id, { operationId: operation });
      yield* expectValue(startsOf, 1);
    }),
  );

  it.effect("starts a waiting server anyway when a person says so, for that one start", () =>
    onNode(function* (scene) {
      const reconciler = yield* UnitReconciler;
      const db = yield* server(scene, "db");
      const web = yield* server(scene, "web", { startsAfter: [db.id] });
      yield* expectValue(
        TestAccess.refusal(reconciler.cancelWait(scene.admin, web.id)),
        "Conflict",
        "only a waiting start goes ahead anyway",
      );

      yield* reconciler.start(scene.admin, web.id);
      yield* unitIs(web.id, (unit) => unit.state === "waiting");
      yield* reconciler.cancelWait(scene.admin, web.id);
      yield* unitIs(web.id, (unit) => unit.state === "running");
      const who = yield* TestAccess.select`
          SELECT actor FROM history_entry WHERE unit_id = ${web.id} AND verb = 'unit.start.now'
        `;
      assert.lengthOf(who, 1);
      assert.notStrictEqual(who[0]?.[0], "system", "History names who asked");
      yield* check(historyOf(web.id), (actual) =>
        assert.notInclude(actual, "unit.start.waitTimedOut"),
      );

      // Its next start waits again.
      yield* reconciler.stop(scene.admin, web.id);
      yield* reconciler.start(scene.admin, web.id);
      yield* unitIs(web.id, (unit) => unit.state === "waiting");
      yield* startNow(db.id);
      yield* unitIs(web.id, (unit) => unit.state === "running");
    }),
  );

  it.effect(
    "applies what was saved since on a crash restart, after its back-off: a fresh container, History says so",
    () =>
      onNode(function* (scene) {
        const control = yield* FakeEngineControl;
        const host = yield* FakeHostControl;
        const files = yield* ManagedFiles;
        const paper = yield* server(scene, "paper");
        const world = yield* volume(scene, "world");
        yield* mount(paper.id, world.id, "/data");
        const ops = yield* files.create(scene.admin, paper.id, {
          target: "/etc/ops.json",
          content: "[]",
        });
        const opsSource = `${MANAGED}/${paper.id}/${ops.id}`;
        yield* startNow(paper.id);
        const container = yield* containerOf(paper.id);

        yield* files.create(scene.admin, paper.id, {
          target: "/etc/whitelist.json",
          content: "[]",
        });
        yield* files.delete(scene.admin, paper.id, ops.id);
        yield* desire(paper.id, { ...SPEC, cmd: ["java", "-Xmx1G", "-jar", "paper.jar"] });
        const kept = yield* host.entry(opsSource);
        assert.strictEqual(kept?.type, "file", "the running container still binds it");

        yield* control.exit(container, { exitCode: 1 });
        yield* restartsAfter(paper.id, 1000);
        const replaced = yield* containerOf(paper.id);
        assert.notStrictEqual(replaced, container);
        assert.strictEqual((yield* runtimeOf(paper.id)).state, "running");
        const created = yield* control.created;
        const made = created.at(-1)?.resolved;
        assert.deepStrictEqual(
          Arr.map(made?.mounts ?? [], (one) => one.target),
          ["/data", "/etc/whitelist.json"],
        );
        assert.include(made?.process.cmd ?? [], "-Xmx1G");
        const pruned = yield* host.entry(opsSource);
        assert.isUndefined(pruned);
        yield* check(historyOf(paper.id), (actual) =>
          assert.include(actual, "unit.restarted.applied"),
        );
        yield* expectValue(
          TestAccess.select`SELECT applied_spec_id = desired_spec_id FROM unit WHERE id = ${paper.id}`,
          [[1]],
        );
      }),
  );

  it.effect("removes every managed-file source once the unit's container is discarded", () =>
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
      yield* files.delete(scene.admin, paper.id, ops.id);
      const retained = yield* host.entry(`${MANAGED}/${paper.id}/${ops.id}`);
      assert.strictEqual(retained?.type, "file", "its container still binds it");
      yield* stopNow(scene.admin, paper.id);

      const built = yield* Layer.build(UnitContainersLayer.layer);
      const containers = Context.get(built, UnitContainers);
      yield* containers.discard(paper.id);
      // A recovery retry finds both halves done and changes nothing.
      yield* containers.discard(paper.id);
      const left = yield* host.entry(`${MANAGED}/${paper.id}`);
      assert.isUndefined(left);
    }),
  );

  it.effect("serializes starts sharing a volume through the engine's start", () =>
    onNode(function* (scene) {
      const shared = yield* volume(scene, "shared");
      const first = yield* server(scene, "first");
      const second = yield* server(scene, "second");
      yield* mount(first.id, shared.id, "/data");
      yield* mount(second.id, shared.id, "/data");

      const held = yield* Deferred.make<void>();
      yield* Ref.set(scene.hooks.start, Option.some(held));
      const one = yield* Effect.forkChild(startNow(first.id));
      yield* unitIs(first.id, (unit) => unit.starting);
      const two = yield* Effect.forkChild(startNow(second.id));
      // Its container made, its start waits on the volume's start lock.
      const control = yield* FakeEngineControl;
      yield* Effect.repeat(control.created, { until: (made) => made.length === 2 });
      yield* Effect.yieldNow.pipe(Effect.repeat({ times: 200 }));
      assert.isFalse((yield* runtimeOf(second.id)).starting, "it waits for the volume");
      yield* expectValue(startsOf, 0);
      yield* Deferred.succeed(held, undefined);
      yield* Fiber.join(one);
      yield* Fiber.join(two);
      yield* expectValue(startsOf, 2);
    }),
  );

  it.effect(
    "samples every 2 s into the ring and the unit.metrics stream, rolls minutes up and prunes 7 days",
    () =>
      Effect.flatMap(toMinuteBoundary, (minute) =>
        onNode(function* (scene) {
          yield* (yield* NodeProbe).runSystem;
          const paper = yield* runningServer(scene, "paper");
          const container = yield* containerOf(paper.id);
          const host = yield* FakeHostControl;
          const control = yield* FakeEngineControl;
          const path = Cgroups.containerPath(container);
          const at = (usageUsec: number, readBytes: number) =>
            host.setCgroup(path, {
              ...FakeHost.freshCgroup,
              cpu: {
                usageUsec,
              },
              memory: { ...FakeHost.freshCgroup.memory, current: 300 * MiB },
              io: { readBytes, writeBytes: 0 },
            });
          yield* control.setStats(container, {
            networks: { rxBytes: 10, txBytes: 20 },
            cpuUsageNanos: 0,
            memoryBytes: 0,
            pids: 1,
          });
          const bus = yield* EventBus.EventBus;
          const live = yield* bus.subscribe({});
          const metrics = yield* MetricsLoop;

          yield* at(0, 0);
          yield* metrics.tickOnce;
          yield* TestClock.adjust(2000);
          yield* at(1_000_000, 4096);
          yield* metrics.tickOnce;

          const signals = yield* Queue.clear(live);
          const samples = Arr.flatMap(signals, (signal) =>
            signal._tag === "metrics" ? [signal.event] : [],
          );
          assert.strictEqual(samples.length, 2);
          assert.deepInclude(samples[1], {
            type: "unit.metrics",
            scope: `unit:${paper.id}`,
            resourceId: paper.id,
          });
          assert.deepInclude(samples[1]?.data, {
            cpuCores: 0.5,
            memoryBytes: 300 * MiB,
            rxBytesTotal: 10,
            readBytesTotal: 4096,
            intervalMs: 2000,
          });

          const old = 0;
          yield* write(
            WriteSql.use(
              (sql) => sql`
            INSERT INTO metric_rollup (unit_id, bucket, cpu_nanos, memory_bytes_max, rx_bytes, tx_bytes, read_bytes, written_bytes)
            VALUES (${paper.id}, ${old}, 1, 1, 1, 1, 1, 1)
          `,
            ),
          );
          yield* TestClock.adjust(60_000);
          yield* metrics.flushRollups;
          const rollups =
            yield* TestAccess.select`SELECT bucket, cpu_nanos, memory_bytes_max, read_bytes FROM metric_rollup`;
          assert.deepStrictEqual(rollups, [[minute, 1_000_000_000, 300 * MiB, 4096]]);

          const read = yield* metrics.readMetrics(scene.admin, paper.id);
          assert.strictEqual(read.value.samples.length, 2);
          assert.strictEqual(read.value.rollups.length, 1);
        }),
      ),
  );

  it.effect("counts from the last reading of each source after one that failed", () =>
    Effect.flatMap(toMinuteBoundary, () =>
      onNode(function* (scene) {
        const paper = yield* runningServer(scene, "paper");
        const container = yield* containerOf(paper.id);
        const host = yield* FakeHostControl;
        const control = yield* FakeEngineControl;
        const metrics = yield* MetricsLoop;
        /** A source left out does not answer. */
        const tick = Effect.fnUntraced(function* (read: {
          readonly cpu?: number;
          readonly rx?: number;
          readonly disk?: number;
        }) {
          const { cpu, rx, disk } = read;
          yield* host.setCgroup(Cgroups.containerPath(container), {
            ...FakeHost.freshCgroup,
            cpu: cpu === undefined ? null : { usageUsec: cpu },
            io: disk === undefined ? null : { readBytes: disk, writeBytes: disk },
          });
          yield* control.setStats(container, {
            networks: { rxBytes: rx ?? 0, txBytes: rx ?? 0 },
            cpuUsageNanos: 0,
            memoryBytes: 0,
            pids: 1,
          });
          if (rx === undefined) {
            yield* control.failNext("traffic");
          }
          yield* metrics.tickOnce;
          yield* TestClock.adjust(2000);
        });
        // The disk first answers late, with all the run ever used.
        yield* tick({ cpu: 9_000_000, rx: 5000 });
        yield* tick({ disk: 7000 });
        yield* tick({ cpu: 9_400_000, rx: 5010, disk: 7020 });

        const { value: live } = yield* metrics.readMetrics(scene.admin, paper.id);
        // No sample is shown without a source, and the next one spans the time it was away.
        assert.deepStrictEqual(
          live.samples.map((each) => [
            each.intervalMs,
            each.cpuCores,
            each.rxBytesTotal,
            each.readBytesTotal,
          ]),
          [
            [2000, 0, 5000, 0],
            [4000, 0.1, 5010, 20],
          ],
        );
        yield* TestClock.adjust(60_000);
        yield* metrics.flushRollups;
        const { value: stored } = yield* metrics.readMetrics(scene.admin, paper.id);
        assert.deepStrictEqual(
          stored.rollups.map((each) => [each.cpuNanos, each.rxBytes, each.writtenBytes]),
          [[400_000_000, 10, 20]],
        );
        const exported = (yield* Metric.snapshot).flatMap((each) =>
          each.type === "Counter" && each.attributes?.["server"] === "paper"
            ? [[each.id, Number(each.state.count)] as const]
            : [],
        );
        assert.deepInclude(Object.fromEntries(exported), {
          alloco_server_cpu_seconds_total: 0.4,
          alloco_server_network_receive_bytes_total: 10,
          alloco_server_disk_written_bytes_total: 20,
        });
      }),
    ).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
  );

  it.effect("shows the rest while a source stays away, and its true rate once it is back", () =>
    onNode(function* (scene) {
      const paper = yield* runningServer(scene, "paper");
      const container = yield* containerOf(paper.id);
      const host = yield* FakeHostControl;
      const metrics = yield* MetricsLoop;
      const tick = Effect.fnUntraced(function* (second: number, hasDisk: boolean) {
        const read = 1000 * second;
        yield* host.setCgroup(Cgroups.containerPath(container), {
          ...FakeHost.freshCgroup,
          cpu: { usageUsec: 100_000 * second },
          io: hasDisk ? { readBytes: read, writeBytes: read } : null,
        });
        yield* metrics.tickOnce;
        yield* TestClock.adjust(2000);
      });
      for (let second = 0; second <= 24; second += 2) {
        yield* tick(second, second === 0 || second === 24);
      }
      const { value } = yield* metrics.readMetrics(scene.admin, paper.id);
      assert.deepStrictEqual(
        value.samples.map(({ intervalMs, cpuCores, readBytesTotal }) => [
          intervalMs,
          cpuCores,
          readBytesTotal,
        ]),
        [
          [2000, 0, 0],
          [10_000, 0.1, 0],
          [10_000, 0.1, 0],
          [4000, 0.1, 4000],
        ],
        "1000 bytes a second, not 24000 in the last four",
      );
    }),
  );

  it.effect("warns once that a running server has no cgroup, and again once it had one", () =>
    onNode(function* (scene) {
      const paper = yield* runningServer(scene, "paper");
      const path = Cgroups.containerPath(yield* containerOf(paper.id));
      const host = yield* FakeHostControl;
      const { tickOnce } = yield* MetricsLoop;
      const warnings = Effect.map(scene.logged, (logged) =>
        Arr.countBy(logged, (event) => event === "unit.cgroup.missing"),
      );
      yield* host.setCgroup(path, undefined);
      yield* tickOnce;
      yield* tickOnce;
      yield* expectValue(warnings, 1);
      yield* host.setCgroup(path, FakeHost.freshCgroup);
      yield* tickOnce;
      yield* host.setCgroup(path, undefined);
      yield* tickOnce;
      yield* expectValue(warnings, 2);
    }),
  );

  it.effect(
    "re-applies memory limits when something on the host re-enabled swap, and records them",
    () =>
      onNode(function* (scene) {
        const control = yield* FakeEngineControl;
        const paper = yield* runningServer(scene, "paper");
        const container = yield* containerOf(paper.id);
        // Saved limits the engine never took, as a limits step it refused leaves them.
        yield* write(
          WriteSql.use(
            (sql) => sql`
              UPDATE unit SET limits_json = json_set(limits_json, '$.memoryMiB', 2048)
              WHERE id = ${paper.id}
            `,
          ),
        );
        const behind = (yield* ReadDb).read(UnitConfig.limitsBehind(paper.id));
        yield* expectValue(behind, true);
        const host = yield* FakeHostControl;
        const path = Cgroups.containerPath(container);
        yield* host.setCgroup(path, {
          ...FakeHost.freshCgroup,
          memory: { ...FakeHost.freshCgroup.memory, swapMax: null },
        });
        const metrics = yield* MetricsLoop;
        yield* metrics.tickOnce;
        yield* check(control.calls, (actual) => assert.notInclude(actual, "update container"));

        yield* host.setCgroup(path, FakeHost.freshCgroup);
        yield* metrics.tickOnce;
        yield* check(control.calls, (actual) => assert.notInclude(actual, "update container"));

        yield* host.updateCgroup(path, (found) => ({
          ...found,
          memory: { ...found.memory, swapMax: "max" },
        }));
        const live = yield* (yield* EventBus.EventBus).subscribe({});
        yield* metrics.tickOnce;
        yield* Effect.repeat(scene.logged, {
          times: 200,
          until: (actual) => actual.includes("unit.swap.rezeroed"),
        });
        yield* check(control.calls, (actual) => assert.include(actual, "update container"));
        const limits = yield* control.limitsOf(container);
        assert.strictEqual(limits.swapBytes, 0);
        assert.strictEqual(limits.memoryBytes, 2048 * MiB);
        yield* expectValue(behind, false);
        // The server's page said its limits had not applied: whoever shows it hears they now have.
        const told = Arr.flatMap(yield* Queue.clear(live), (signal) =>
          signal._tag === "event" && signal.event.resourceId === paper.id
            ? [signal.event.type]
            : [],
        );
        assert.deepStrictEqual(told, ["resource.changed"]);
        yield* check(scene.logged, (actual) => assert.include(actual, "unit.swap.rezeroed"));
      }),
  );

  it.effect(
    "stops a server found over its soft disk limit, saying so, and keeps refusing its start",
    () =>
      onNode(function* (scene) {
        const paper = yield* server(scene, "paper");
        const data = yield* volume(scene, "data", 64 * MiB);
        yield* mount(paper.id, data.id, "/data");
        yield* startNow(paper.id);
        const container = yield* containerOf(paper.id);
        const host = yield* FakeHostControl;
        yield* host.setCgroup(Cgroups.containerPath(container), FakeHost.freshCgroup);
        yield* host.setUsage(data.directory, { bytesUsed: 65 * MiB, inodesUsed: 3 });
        yield* (yield* Host).invalidateDiskUsageCache(data.directory);
        yield* (yield* MetricsLoop).tickOnce;

        const unit = yield* runtimeOf(paper.id);
        assert.deepInclude(unit, {
          state: "stopped",
          cause: DISK_LIMIT_CAUSE,
          wanted: "running",
        });
        yield* check(historyOf(paper.id), (actual) =>
          assert.include(actual, "unit.stopped.diskLimit"),
        );
        const refused = yield* Effect.flip(startNow(paper.id));
        assert.strictEqual(refused._tag, "DiskLimitExceeded");

        const inodeCap = ProjectQuota.inodeCapOf(64 * MiB);
        yield* host.setUsage(data.directory, { bytesUsed: 4096, inodesUsed: 3 });
        yield* (yield* Host).invalidateDiskUsageCache(data.directory);
        yield* startNow(paper.id);
        const restarted = yield* containerOf(paper.id);
        yield* host.setCgroup(Cgroups.containerPath(restarted), FakeHost.freshCgroup);
        yield* host.setUsage(data.directory, { bytesUsed: 4096, inodesUsed: inodeCap + 1 });
        yield* (yield* Host).invalidateDiskUsageCache(data.directory);
        yield* (yield* MetricsLoop).tickOnce;

        const stoppedInodes = yield* runtimeOf(paper.id);
        assert.deepInclude(stoppedInodes, {
          state: "stopped",
          cause: DISK_LIMIT_CAUSE,
          wanted: "running",
        });
        const refusedInodes = yield* Effect.flip(startNow(paper.id));
        assert.strictEqual(refusedInodes._tag, "DiskLimitExceeded");
        assert.include(refusedInodes.message, `data holds ${inodeCap + 1} of ${inodeCap} entries`);
      }),
  );

  it.effect("does not put older limits back when a swap repair overlaps a limits change", () =>
    onNode(function* (scene) {
      const control = yield* FakeEngineControl;
      const containers = yield* UnitContainers;
      const paper = yield* runningServer(scene, "paper");
      const container = yield* containerOf(paper.id);
      yield* (yield* FakeHostControl).setCgroup(Cgroups.containerPath(container), {
        ...FakeHost.freshCgroup,
        memory: { ...FakeHost.freshCgroup.memory, swapMax: "max" },
      });
      const repair = yield* control.pauseNext("update container");
      const tick = yield* Effect.forkChild((yield* MetricsLoop).tickOnce);
      yield* Deferred.await(repair.reached);
      yield* write(
        WriteSql.use(
          (sql) => sql`
            UPDATE unit SET limits_json = json_set(limits_json, '$.memoryMiB', 2048)
            WHERE id = ${paper.id}
          `,
        ),
      );
      const change = yield* Effect.forkChild(containers.applyLimits(paper.id));
      yield* Effect.repeat(Effect.yieldNow, { times: 50 });
      yield* Deferred.succeed(repair.release, undefined);
      yield* Fiber.join(tick);
      yield* Fiber.join(change);
      const { memoryBytes } = yield* control.limitsOf(container);
      assert.strictEqual(memoryBytes, 2048 * MiB);
      yield* expectValue((yield* ReadDb).read(UnitConfig.limitsBehind(paper.id)), false);
    }),
  );

  it.effect("stops a server over the cap of a volume whose mount was removed since", () =>
    onNode(function* (scene) {
      const supervisor = yield* UnitReconciler;
      const paper = yield* server(scene, "paper");
      const data = yield* volume(scene, "data", 64 * MiB);
      yield* mount(paper.id, data.id, "/data");
      yield* startNow(paper.id);
      yield* (yield* FakeHostControl).setUsage(data.directory, {
        bytesUsed: 65 * MiB,
        inodesUsed: 3,
      });
      yield* (yield* Host).invalidateDiskUsageCache(data.directory);
      const over = yield* (yield* Volumes).overCapVolumes(paper.id);
      yield* write(WriteSql.use((sql) => sql`DELETE FROM mount WHERE unit_id = ${paper.id}`));
      const run = (yield* runtimeOf(paper.id)).run;
      assert.isNotNull(run);
      yield* supervisor.stopForDiskLimit(paper.id, run.runId, over);
      assert.strictEqual((yield* runtimeOf(paper.id)).state, "stopped");
    }),
  );

  it.effect("stops no server for a measurement its cap or its run has outlived", () =>
    onNode(function* (scene) {
      const host = yield* FakeHostControl;
      const supervisor = yield* UnitReconciler;
      const volumes = yield* Volumes;
      const paper = yield* server(scene, "paper");
      const data = yield* volume(scene, "data", 64 * MiB);
      yield* mount(paper.id, data.id, "/data");
      yield* startNow(paper.id);
      const runNow = Effect.map(supervisor.view(paper.id), (view) =>
        Option.getOrThrow(Option.flatMapNullishOr(view, ({ run }) => run)),
      );
      const { runId } = yield* runNow;
      yield* host.setUsage(data.directory, { bytesUsed: 65 * MiB, inodesUsed: 3 });
      yield* (yield* Host).invalidateDiskUsageCache(data.directory);
      const over = yield* volumes.overCapVolumes(paper.id);
      assert.strictEqual(over.length, 1);

      const setCap = (bytes: number) =>
        write(
          WriteSql.use((sql) => sql`UPDATE volume SET cap_bytes = ${bytes} WHERE id = ${data.id}`),
        );
      yield* setCap(96 * MiB);
      yield* supervisor.stopForDiskLimit(paper.id, runId, over);
      assert.strictEqual((yield* runtimeOf(paper.id)).state, "running", "its cap was raised");

      yield* stopNow(scene.admin, paper.id);
      yield* startNow(paper.id);
      yield* setCap(64 * MiB);
      yield* supervisor.stopForDiskLimit(paper.id, runId, over);
      assert.strictEqual((yield* runtimeOf(paper.id)).state, "running", "another run was measured");
      yield* supervisor.stopForDiskLimit(paper.id, (yield* runNow).runId, over);
      assert.strictEqual((yield* runtimeOf(paper.id)).state, "stopped");
    }),
  );
});
