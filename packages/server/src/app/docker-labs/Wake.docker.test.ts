/**
 * Waking up after the machine went away under the node. After the Docker daemon restarts, and
 * after the whole machine reboots, every server wanted running runs again exactly once in one
 * container, every server wanted stopped stays stopped, a stop that was under way when Docker
 * went away ends with the server stopped, and the runs say what ended them.
 *
 * The reboot pair runs only under a driver that sets `ALLOCO_LAB_WAKE_PHASE` (1, then 2) and
 * `ALLOCO_LAB_WAKE_DIR` (kept across the reboot): phase 1 starts the servers and leaves them to
 * the engine, the driver reboots the machine (or suspends and resumes it), and phase 2 boots a
 * node on what phase 1 left. A run the machine's sleep did not end must still be the one shown.
 */
import { Ids, Runtime } from "@alloco/contract";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import type { TestContext } from "vitest";

import { harnessOf, jsonText, ROUTER_OPTIONS, signIn } from "#api/TestHttp.ts";
import { Engine } from "#engine/Engine.ts";
import { Label } from "#engine/Labels.ts";
import * as EngineTime from "#lifecycle/EngineTime.ts";
import { UnitReconciler } from "#lifecycle/UnitReconciler.ts";
import * as TestStore from "#store/TestStore.ts";

import * as Assembly from "../Assembly.ts";
import type * as TestNode from "../TestNode.ts";
import * as Lab from "./Lab.ts";

class NotYet extends Schema.TaggedError<NotYet>()("NotYet", { detail: Schema.String }) {}

type Api = Pick<TestNode.Node, "send" | "cookie">;

const power = Effect.fn("power")(function* (
  api: Api,
  unitId: Ids.UnitId,
  action: "start" | "stop",
) {
  const sent = yield* api.send(`/v1/units/${unitId}/actions/${action}`, {
    method: "POST",
    cookie: api.cookie,
  });
  const body = yield* jsonText(sent.json);
  return { status: sent.status, body };
});

const stateIs = (api: Api, unitId: Ids.UnitId, state: string) =>
  Lab.eventually(
    Effect.gen(function* () {
      const unit = yield* Lab.unitNow(api, unitId);
      if (unit.observedState !== state) {
        return yield* NotYet.make({ detail: `${unit.name} is ${unit.observedState}` });
      }
      return unit;
    }),
    { within: "180 seconds", every: "500 millis" },
  );

/** Every container under the unit's label, whatever alloco thinks: `id running startedAt`. */
const containersOf = (unitId: Ids.UnitId) =>
  Effect.map(
    Lab.docker([
      "ps",
      "--all",
      "--quiet",
      "--no-trunc",
      "--filter",
      `label=${Label.unit}=${unitId}`,
    ]),
    (listed) => Arr.filter(Str.split(listed, "\n"), Str.isNonEmpty),
  );

const runningOf = (container: string) =>
  Effect.map(
    Lab.docker(["inspect", "--format", "{{.State.Running}} {{.State.StartedAt}}", container]),
    (said) => {
      const [running, startedAt = ""] = Str.split(said, " ");
      return { running: running === "true", startedAt };
    },
  );

/** Runs, oldest first, as `[cause, still open]`. */
const runShape = (runs: ReadonlyArray<Runtime.UnitRun>) =>
  Arr.map(runs, (run) => [run.cause, run.exitedAt === null] as const);

/**
 * A server wanted running is running again in its one container, in a second run whose first
 * ended as `cause`, and answers on its console.
 */
const runsAgain = Effect.fn("runsAgain")(function* (
  api: Api,
  server: { readonly unitId: Ids.UnitId; readonly name: string },
  before: Runtime.UnitRun,
  causes: ReadonlyArray<Runtime.RunCause>,
) {
  // Until alloco reads the engine again it may still show the run that ended: wait for another.
  const unit = yield* Lab.eventually(
    Effect.gen(function* () {
      const found = yield* Lab.unitNow(api, server.unitId);
      if (found.observedState !== "running" || found.runtime.runId === before.id) {
        return yield* NotYet.make({ detail: `${found.observedState} in ${found.runtime.runId}` });
      }
      return found;
    }),
    { within: "180 seconds", every: "500 millis" },
  );
  const containers = yield* containersOf(server.unitId);
  assert.lengthOf(containers, 1, `${server.name}: one container`);
  const [container = ""] = containers;
  const now = yield* runningOf(container);
  assert.isTrue(now.running, `${server.name}: Docker runs it`);
  const runs = yield* Lab.eventually(
    Effect.gen(function* () {
      const listed = yield* Lab.runsOf(api, server.unitId);
      if (listed.length < 2 || listed[0]?.exitedAt === null) {
        return yield* NotYet.make({ detail: `${server.name}: ${String(runShape(listed))}` });
      }
      return listed;
    }),
  );
  yield* Effect.logInfo(`${server.name} runs`, runShape(runs));
  assert.lengthOf(runs, 2, `${server.name}: started again exactly once`);
  const [first, second] = runs;
  assert.strictEqual(first?.id, before.id);
  assert.include(causes, first?.cause, `${server.name}: what ended its first run`);
  assert.strictEqual(second?.exitedAt, null);
  assert.strictEqual(unit.runtime.runId, second?.id, `${server.name}: the run alloco shows`);
  yield* Lab.ask(server.unitId, "ping", `pong ${server.name}`);
});

/** A server wanted stopped is stopped, its container too, and no new run was opened. */
const staysStopped = Effect.fn("staysStopped")(function* (
  api: Api,
  server: { readonly unitId: Ids.UnitId; readonly name: string },
  runs: number,
) {
  const unit = yield* stateIs(api, server.unitId, "stopped");
  assert.strictEqual(unit.wantedState, "stopped");
  const containers = yield* containersOf(server.unitId);
  for (const container of containers) {
    const now = yield* runningOf(container);
    assert.isFalse(now.running, `${server.name}: Docker does not run it`);
  }
  const listed = yield* Lab.runsOf(api, server.unitId);
  assert.lengthOf(listed, runs, `${server.name}: no new run`);
  assert.isTrue(
    Arr.every(listed, (run) => run.exitedAt !== null),
    `${server.name}: every run closed`,
  );
});

/** When the daemon last started, as alloco's engine reads it, in epoch nanoseconds. */
const daemonStart = Effect.flatMap(Engine, (engine) =>
  Effect.map(engine.info, (info) => EngineTime.nanos(info.daemonStartedAt) ?? 0n),
);

const firstRun = Effect.fn("firstRun")(function* (api: Api, unitId: Ids.UnitId) {
  const [run] = yield* Lab.runsOf(api, unitId);
  if (run === undefined) return yield* Effect.die(`${unitId} has no run`);
  return run;
});

const wakePhase = Config.option(Config.String("ALLOCO_LAB_WAKE_PHASE"));

/** Where the reboot driver keeps the node across the reboot. */
const kept = Effect.map(Config.String("ALLOCO_LAB_WAKE_DIR"), (dir) => ({
  dir,
  root: `${dir}/node`,
  store: `${dir}/store`,
}));

/** Only under the reboot driver, in this phase: anywhere else the test is skipped, not passed. */
const inPhase = (ctx: TestContext, phase: string) =>
  Effect.flatMap(wakePhase, (set) =>
    Option.contains(set, phase) ? Effect.void : Effect.sync(() => ctx.skip()),
  );

/** Phase 1's word to phase 2: the servers, and the run each was in. */
const Left = Schema.fromJsonString(
  Schema.Struct({
    up: Ids.UnitId,
    upRun: Ids.RunId,
    upStartedAt: Schema.String,
    daemonStartedAt: Schema.String,
    down: Ids.UnitId,
    downRuns: Schema.Int,
  }),
);
const encodeLeft = Schema.encodeEffect(Left);
const decodeLeft = Schema.decodeUnknownEffect(Left);

layer(TestStore.platform, { excludeTestServices: true })("Lab: waking up", (it) => {
  it.effect("starts every wanted server again once after the Docker daemon restarts", (ctx) =>
    Lab.live(() =>
      Effect.gen(function* () {
        const restart = yield* Lab.dockerdRestart;
        if (Option.isNone(restart)) {
          return yield* Effect.sync(() =>
            ctx.skip(
              "needs ALLOCO_LAB_DOCKERD_CONTROL or systemd's docker unit to restart dockerd",
            ),
          );
        }
        const scene = yield* Lab.setUp("/etc/eula.txt");
        const up1 = yield* Lab.probeServer(scene, { name: "up1" });
        const up2 = yield* Lab.probeServer(scene, { name: "up2" });
        const down = yield* Lab.probeServer(scene, { name: "down" });
        const stubborn = yield* Lab.probeServer(scene, { name: "stubborn", mode: "stubborn" });
        const stoppedDown = yield* power(scene, down.unitId, "stop");
        assert.isBelow(stoppedDown.status, 300, stoppedDown.body);
        yield* stateIs(scene, down.unitId, "stopped");
        const before = {
          up1: yield* firstRun(scene, up1.unitId),
          up2: yield* firstRun(scene, up2.unitId),
        };

        // Read before the restart: alloco starts the server again as soon as the daemon is back.
        const daemonBefore = yield* daemonStart;
        const inspected = (container: string, field: string) =>
          Effect.map(Lab.docker(["inspect", "--format", field, container]), Str.trim);
        const startedAt = yield* inspected(up1.container, "{{.State.StartedAt}}");

        // A stop under way: the stubborn server ignores SIGTERM for its 30 s grace.
        const stopping = yield* Effect.forkScoped(power(scene, stubborn.unitId, "stop"));
        yield* stateIs(scene, stubborn.unitId, "stopping");
        yield* Lab.host(restart.value.command, restart.value.args);
        const daemonAfter = yield* daemonStart;
        // `FinishedAt` keeps the last run's end while the container runs again.
        const finishedAt = yield* inspected(up1.container, "{{.State.FinishedAt}}");
        yield* Effect.logInfo("daemon start and the run it ended", {
          before: String(daemonBefore),
          after: String(daemonAfter),
          startedAt,
          finishedAt,
        });
        assert.isTrue(daemonAfter > daemonBefore, "the restart moved the daemon's start");
        assert.isTrue(daemonAfter > (EngineTime.nanos(startedAt) ?? 0n), "the run began before it");
        assert.isTrue(
          (EngineTime.nanos(finishedAt) ?? 0n) <= daemonAfter + 30_000_000_000n,
          "the run ended by the time the daemon came back",
        );
        const answered = yield* Fiber.join(stopping).pipe(Effect.timeout("120 seconds"));
        yield* Effect.logInfo("the stop under way answered", answered);

        yield* runsAgain(scene, up1, before.up1, ["engine_restart"]);
        yield* runsAgain(scene, up2, before.up2, ["engine_restart"]);
        yield* staysStopped(scene, down, 1);
        yield* staysStopped(scene, stubborn, 1);
        const stopped = yield* Lab.unitNow(scene, stubborn.unitId);
        if (answered.status < 300) {
          assert.strictEqual(stopped.observedState, "stopped", "a stop that said done is done");
        }
        const servers = yield* Lab.docker([
          "ps",
          "--all",
          "--quiet",
          "--filter",
          `label=${Label.kind}=server`,
          "--filter",
          `label=${Label.project}=${scene.project.id}`,
        ]);
        assert.lengthOf(
          Arr.filter(Str.split(servers, "\n"), Str.isNonEmpty),
          4,
          "one container per server, no duplicate",
        );
        yield* Lab.noLockOrderViolations;
      }),
    ),
  );

  // A server frozen outside alloco (`docker pause`, or a host suspend and resume that leaves the
  // container's cgroup frozen) answers again.
  it.effect("brings back a server wanted running that was paused outside alloco", () =>
    Lab.live(() =>
      Effect.gen(function* () {
        const scene = yield* Lab.setUp("/etc/eula.txt");
        const up = yield* Lab.probeServer(scene, { name: "up" });
        yield* Lab.ask(up.unitId, "ping", "pong up");
        yield* Lab.docker(["pause", up.container]);
        yield* Effect.flatMap(UnitReconciler, (reconciler) => reconciler.reconcileAll);
        yield* Lab.ask(up.unitId, "ping", "pong up");
      }),
    ),
  );

  it.effect("phase 1: starts one server, stops another, and leaves them to the reboot", (ctx) =>
    Effect.gen(function* () {
      yield* inPhase(ctx, "1");
      const at = yield* kept;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(at.root, { recursive: true });
      yield* fs.makeDirectory(at.store, { recursive: true, mode: 0o700 });
      yield* Lab.live(
        () =>
          Effect.gen(function* () {
            const scene = yield* Lab.setUp("/etc/eula.txt");
            const up = yield* Lab.probeServer(scene, { name: "up" });
            const down = yield* Lab.probeServer(scene, { name: "down" });
            const stopped = yield* power(scene, down.unitId, "stop");
            assert.isBelow(stopped.status, 300, stopped.body);
            yield* stateIs(scene, down.unitId, "stopped");
            const upRun = yield* firstRun(scene, up.unitId);
            const engineRun = yield* runningOf(up.container);
            const daemonStartedAt = yield* daemonStart;
            const left = yield* encodeLeft({
              up: up.unitId,
              upRun: upRun.id,
              upStartedAt: engineRun.startedAt,
              daemonStartedAt: String(daemonStartedAt),
              down: down.unitId,
              downRuns: 1,
            });
            yield* fs.writeFileString(`${at.dir}/left.json`, left);
          }),
        { root: at.root, store: at.store, keep: true },
      );
    }),
  );

  it.effect("phase 2: after the wake, runs the wanted server once and leaves the other", (ctx) =>
    Effect.gen(function* () {
      yield* inPhase(ctx, "2");
      const at = yield* kept;
      const fs = yield* FileSystem.FileSystem;
      const left = yield* Effect.flatMap(fs.readFileString(`${at.dir}/left.json`), decodeLeft);
      yield* Lab.live(
        () =>
          Effect.gen(function* () {
            const [container = ""] = yield* containersOf(left.up);
            const engineRun = yield* runningOf(container);
            const daemonNow = yield* daemonStart;
            const daemonBefore = BigInt(left.daemonStartedAt);
            if (engineRun.running && engineRun.startedAt === left.upStartedAt) {
              assert.strictEqual(daemonNow, daemonBefore, "a sleep does not restart the daemon");
            } else {
              assert.isTrue(daemonNow > daemonBefore, "the reboot started the daemon again");
              assert.isTrue(
                daemonNow > (EngineTime.nanos(left.upStartedAt) ?? 0n),
                "the daemon started after the run it ended",
              );
            }
            const { send } = yield* harnessOf(Assembly.buildRouter(ROUTER_OPTIONS), Layer.empty);
            const cookie = yield* signIn(send);
            const api: Api = { send, cookie };
            yield* staysStopped(api, { unitId: left.down, name: "down" }, left.downRuns);
            // An exited container keeps its last start time: only a running one is the same run.
            if (engineRun.running && engineRun.startedAt === left.upStartedAt) {
              // The machine slept: the run went on, and it is still the one alloco shows.
              const unit = yield* stateIs(api, left.up, "running");
              assert.strictEqual(unit.runtime.runId, left.upRun);
              const runs = yield* Lab.runsOf(api, left.up);
              assert.deepStrictEqual(runShape(runs), [[null, true]], "still its first run");
              const containers = yield* containersOf(left.up);
              assert.lengthOf(containers, 1, "one container");
              yield* Lab.ask(left.up, "ping", "pong up");
              return yield* Lab.noLockOrderViolations;
            }
            // From the first answer on, alloco never shows a run the reboot ended as running.
            const stale = yield* Ref.make<ReadonlyArray<string>>([]);
            const sample = Effect.gen(function* () {
              const unit = yield* Lab.unitNow(api, left.up);
              if (unit.observedState === "running" && unit.runtime.runId === left.upRun) {
                yield* Ref.update(stale, Arr.append(`running in ${left.upRun}`));
              }
            });
            yield* sample.pipe(Effect.ignore, (each) => Lab.watch(each), Effect.forkScoped);
            const before = yield* firstRun(api, left.up);
            yield* runsAgain(api, { unitId: left.up, name: "up" }, before, [
              "engine_restart",
              "unknown",
            ]);
            const shown = yield* Ref.get(stale);
            assert.deepStrictEqual(shown, [], "a run the reboot ended was shown running");
            yield* Lab.noLockOrderViolations;
          }),
        { root: at.root, store: at.store },
      );
    }),
  );
});
