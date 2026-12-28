import { Ids, Ownership } from "@alloco/contract";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import { Engine } from "#engine/Engine.ts";
import { EngineOffline } from "#engine/EngineErrors.ts";
import { ContainerId } from "#engine/EngineTypes.ts";
import * as Fake from "#engine/FakeEngine.ts";

import * as Worker from "./WorkerRunner.ts";
import type { WorkerRequest } from "./WorkerSpecs.ts";

const offline = EngineOffline.make({ operation: "test", cause: "lost reply" });

/** Run the actual runner, keeping only the checkpoint and the engine across a restart. */
const trace = Effect.fnUntraced(function* (
  kind: "file-helper" | "permissions" | "backup-copy",
  cut: "reply" | "lost" | "restart" | "reboot" | "deadline" | "blocked" | "before" | "unsent",
  unavailable: boolean,
) {
  const request: WorkerRequest = {
    operationId: Ids.OperationId.make("op_01jz0000000000000000000000"),
    stepIdx: 1,
    kind,
    image: "worker",
    command: ["work"],
    deadlineMs: 1000,
    user:
      kind === "backup-copy"
        ? undefined
        : { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
    mounts: [{ type: "folder", source: "/data", target: "/v" }],
  };
  const engine = yield* Engine;
  const control = yield* Fake.FakeEngineControl;
  yield* control.addImage(request.image);
  let starts = 0;
  let checkpoint: Worker.WorkerResume = { phase: "fresh" };
  let unsent = cut === "unsent";
  let failRead = unavailable;
  let failStop = unavailable;
  let failLogs = unavailable;
  const history: Array<string> = [];
  const instrumented = Engine.of({
    ...engine,
    logs: (id) => {
      if (!failLogs) return engine.logs(id);
      failLogs = false;
      return Stream.fail(offline);
    },
    startContainer: Effect.fnUntraced(function* (id) {
      if (unsent) {
        unsent = false;
        return yield* offline;
      }
      yield* engine.startContainer(id);
      history.push("dispatch");
      starts++;
      if (cut === "deadline") return;
      yield* control.exit(id, { exitCode: 0 });
      if (starts > 1 || cut === "reply" || cut === "before" || cut === "unsent") return;
      if (cut === "lost") return yield* offline;
      return yield* Effect.interrupt;
    }),
    inspectContainer: Effect.fnUntraced(function* (id) {
      if (failRead && starts > 0) {
        failRead = false;
        return yield* offline;
      }
      const found = yield* engine.inspectContainer(id);
      if (cut !== "reboot" || starts !== 1) return found;
      return {
        ...found,
        state: { ...found.state, status: "exited", finishedAt: null, exitCode: 255 },
      };
    }),
    stopContainer: Effect.fnUntraced(function* (id, options) {
      if (failStop && cut === "deadline") {
        failStop = false;
        yield* control.exit(id, { exitCode: 0 });
        return yield* offline;
      }
      yield* engine.stopContainer(id, options);
    }),
  });
  const boot = Effect.gen(function* () {
    const runner = yield* Worker.WorkerRunner;
    if (kind === "backup-copy" && checkpoint.phase === "fresh") {
      const containerId = yield* runner.create(request);
      checkpoint = { phase: "created", containerId };
      return yield* runner.start(containerId);
    }
    return yield* runner.resume(request, checkpoint, {
      onCreated: (containerId) =>
        Effect.sync(() => {
          checkpoint = { phase: "created", containerId };
        }),
      beforeStart: Effect.fnUntraced(function* (containerId, deadlineAt) {
        if (cut === "blocked") yield* Effect.sleep("2 seconds");
        history.push("record");
        checkpoint = { phase: "started", containerId, deadlineAt };
        if (cut === "before" && history.length === 1) return yield* Effect.interrupt;
      }),
    });
  }).pipe(Effect.provide(Worker.layer), Effect.provideService(Engine, instrumented));
  if (cut === "before" || cut === "restart" || cut === "reboot") {
    const interrupted = yield* Effect.exit(boot);
    assert.strictEqual(interrupted._tag, "Failure");
    yield* TestClock.adjust("1 minute");
  }
  const running = yield* Effect.forkChild(Effect.result(boot));
  yield* TestClock.adjust("3 seconds");
  const result = yield* Fiber.join(running);
  assert.strictEqual(
    history[0],
    kind === "backup-copy" ? "dispatch" : "record",
    history.join(" -> "),
  );
  const refuse = cut === "reboot" && kind !== "permissions";
  assert.strictEqual(
    result._tag === "Failure" ? result.failure._tag : "success",
    refuse
      ? "WorkerVanished"
      : cut === "deadline" || cut === "blocked"
        ? "WorkerTimedOut"
        : "success",
    `${kind} ${cut} unavailable=${unavailable}`,
  );
  assert.strictEqual(starts, cut === "blocked" ? 0 : cut === "reboot" && !refuse ? 2 : 1);
});

it.effect("exhausts worker start replies, restarts, reboots and unreadable deadline checks", () =>
  Effect.gen(function* () {
    for (const kind of ["file-helper", "permissions"] as const) {
      for (const cut of [
        "unsent",
        "before",
        "reply",
        "lost",
        "restart",
        "reboot",
        "deadline",
        "blocked",
      ] as const) {
        for (const unavailable of [false, true]) {
          yield* trace(kind, cut, unavailable).pipe(
            Effect.provide(Fake.layer({ installation: "test" })),
          );
        }
      }
    }
  }),
);

it.effect("never repeats a lost copy after its writers have thawed", () =>
  trace("backup-copy", "reboot", false).pipe(Effect.provide(Fake.layer({ installation: "test" }))),
);

it.effect("bounds a stuck shim during shutdown and harvest but waits for containerd", () =>
  Effect.gen(function* () {
    const engine = yield* Engine;
    const id = ContainerId.make("worker");
    const stuck = EngineOffline.make({ operation: "inspect", cause: "shim", containerId: id });
    let failure = offline;
    const unavailable = Engine.of({
      ...engine,
      inspectContainer: () => Effect.failSync(() => failure),
      stopContainer: () => Effect.failSync(() => failure),
    });
    const runner = yield* Worker.WorkerRunner.pipe(
      Effect.provide(Worker.layer),
      Effect.provideService(Engine, unavailable),
    );
    const request = {
      operationId: Ids.OperationId.make("op_01jz0000000000000000000000"),
      stepIdx: 1,
      kind: "file-helper",
      image: "worker",
      command: ["work"],
      user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
      mounts: [{ type: "folder", source: "/data", target: "/v" }],
    } satisfies WorkerRequest;
    const shutdown = runner.resume(request, {
      phase: "started",
      containerId: id,
      deadlineAt: 1000,
    });
    const settled = yield* Effect.forkChild(
      Effect.all([Effect.flip(shutdown), Effect.flip(runner.harvest(id))], { concurrency: 2 }),
    );
    yield* TestClock.adjust("35 seconds");
    assert.isUndefined(settled.pollUnsafe());
    failure = stuck;
    yield* TestClock.adjust("35 seconds");
    assert.isDefined(settled.pollUnsafe());
    const [stop, read] = yield* Fiber.join(settled);
    assert.deepStrictEqual([stop._tag, read._tag], ["WorkerUnstoppable", "WorkerUnstoppable"]);
  }).pipe(Effect.provide(Fake.layer({ installation: "test" }))),
);
