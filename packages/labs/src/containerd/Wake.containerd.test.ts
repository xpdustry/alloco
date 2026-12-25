import type { Ids, Runtime } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { Label } from "@alloco/runtime/engine/Labels.ts";
import { jsonText } from "@alloco/server/api/TestHttp.ts";
import { UnitReconciler } from "@alloco/server/units/UnitReconciler.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";

import type * as TestNode from "#TestNode.ts";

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

const containersOf = (unitId: Ids.UnitId) =>
  Effect.flatMap(Engine, (engine) => engine.listContainers({ [Label.unit]: unitId }));

const goesOn = Effect.fn("goesOn")(function* (
  api: Api,
  server: Lab.ProbeServer,
  before: Runtime.UnitRun,
) {
  yield* Lab.ask(server.unitId, "ping", `pong ${server.name}`);
  const unit = yield* stateIs(api, server.unitId, "running");
  assert.strictEqual(unit.runtime.runId, before.id, `${server.name}: the run alloco shows`);
  const runs = yield* Lab.runsOf(api, server.unitId);
  assert.deepStrictEqual(
    Arr.map(runs, ({ id, exitedAt }) => ({ id, exitedAt })),
    [{ id: before.id, exitedAt: null }],
    `${server.name}: the run it was in`,
  );
  const containers = yield* containersOf(server.unitId);
  assert.deepStrictEqual(
    Arr.map(containers, ({ id }) => String(id)),
    [server.container],
    `${server.name}: the container it was in`,
  );
});

/** A server wanted stopped is stopped, its container too, and no new run was opened. */
const staysStopped = Effect.fn("staysStopped")(function* (
  api: Api,
  server: { readonly unitId: Ids.UnitId; readonly name: string },
  runs: number,
) {
  const unit = yield* stateIs(api, server.unitId, "stopped");
  assert.strictEqual(unit.wantedState, "stopped");
  for (const { id } of yield* containersOf(server.unitId)) {
    const running = yield* Lab.runs(id);
    assert.isFalse(running, `${server.name}: its container does not run`);
  }
  const listed = yield* Lab.runsOf(api, server.unitId);
  assert.lengthOf(listed, runs, `${server.name}: no new run`);
  assert.isTrue(
    Arr.every(listed, (run) => run.exitedAt !== null),
    `${server.name}: every run closed`,
  );
});

const firstRun = Effect.fn("firstRun")(function* (api: Api, unitId: Ids.UnitId) {
  const [run] = yield* Lab.runsOf(api, unitId);
  if (run === undefined) return yield* Effect.die(`${unitId} has no run`);
  return run;
});

layer(Lab.platform, { excludeTestServices: true })("Lab: waking up", (it) => {
  it.effect("keeps every server in its run while containerd restarts", () =>
    Lab.live(() =>
      Effect.gen(function* () {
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

        // The stubborn server ignores SIGTERM for its 30 s grace.
        const stopping = yield* Effect.forkScoped(power(scene, stubborn.unitId, "stop"));
        yield* stateIs(scene, stubborn.unitId, "stopping");
        yield* Lab.restartContainerd;
        const answered = yield* Fiber.join(stopping).pipe(Effect.timeout("120 seconds"));
        yield* Effect.logInfo("the stop under way answered", answered);

        yield* goesOn(scene, up1, before.up1);
        yield* goesOn(scene, up2, before.up2);
        yield* staysStopped(scene, down, 1);
        yield* staysStopped(scene, stubborn, 1);
        const engine = yield* Engine;
        const servers = yield* engine.listContainers({
          [Label.kind]: "server",
          [Label.project]: scene.project.id,
        });
        assert.lengthOf(servers, 4, "one container per server, no duplicate");
        yield* Lab.noLockOrderViolations;
      }),
    ),
  );

  // Outside alloco: `ctr tasks pause`, or a host suspend and resume that leaves the container's
  // cgroup frozen.
  it.effect("brings back a server wanted running that was paused outside alloco", () =>
    Lab.live(() =>
      Effect.gen(function* () {
        const scene = yield* Lab.setUp("/etc/eula.txt");
        const up = yield* Lab.probeServer(scene, { name: "up" });
        yield* Lab.ask(up.unitId, "ping", "pong up");
        yield* Lab.pause(up.container);
        yield* Effect.flatMap(UnitReconciler, (reconciler) => reconciler.reconcileAll);
        yield* Lab.ask(up.unitId, "ping", "pong up");
      }),
    ),
  );
});
