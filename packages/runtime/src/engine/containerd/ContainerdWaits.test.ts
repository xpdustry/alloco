import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";

import { EngineConflict, EngineError, EngineNotFound, EngineOffline } from "../EngineErrors.ts";
import { Tasks, TaskStatus } from "./ContainerdMessages.ts";
import { discard, exitOf, untilTaskIsFree } from "./ContainerdWaits.ts";
import * as TestConnection from "./TestConnection.ts";

const ASK = { operation: "wait", target: { kind: "container", id: "c" } } as const;
const TASK = { container_id: "c" };
const failed = EngineError.make({ operation: "wait", detail: "ttrpc: closed" });
const missing = EngineNotFound.make({ operation: "wait", kind: "container", id: "c" });

it.effect("fails when a wait fails and the process still runs", () =>
  Effect.gen(function* () {
    const { connection } = TestConnection.make([
      TestConnection.on(Tasks.Wait, () => Effect.fail(failed)),
      TestConnection.on(Tasks.Get, () =>
        Effect.succeed({ process: { status: TaskStatus.running, pid: 9 } }),
      ),
    ]);
    const error = yield* Effect.flip(exitOf(connection, TASK, ASK));
    assert.strictEqual(error.message, "wait: ttrpc: closed");
  }),
);

it.effect("reads the exit code a failed wait did not return", () =>
  Effect.gen(function* () {
    const { connection } = TestConnection.make([
      TestConnection.on(Tasks.Wait, () => Effect.fail(failed)),
      TestConnection.on(Tasks.Get, () =>
        Effect.succeed({ process: { status: TaskStatus.stopped, exit_status: 3 } }),
      ),
    ]);
    const exitCode = yield* exitOf(connection, TASK, ASK);
    assert.strictEqual(exitCode, 3);
  }),
);

it.effect("reports 255 only for a process containerd no longer knows", () =>
  Effect.gen(function* () {
    const { connection } = TestConnection.make([
      TestConnection.on(Tasks.Wait, () => Effect.fail(missing)),
    ]);
    const exitCode = yield* exitOf(connection, TASK, ASK);
    assert.strictEqual(exitCode, 255);
  }),
);

it.effect("waits again when containerd comes back", () =>
  Effect.gen(function* () {
    let isOffline = true;
    const { connection, calls } = TestConnection.make([
      TestConnection.on(Tasks.Wait, () => {
        if (!isOffline) return Effect.succeed({ exit_status: 4 });
        isOffline = false;
        return EngineOffline.make({ operation: "wait", cause: "restart" });
      }),
    ]);
    const code = yield* Effect.forkChild(exitOf(connection, TASK, ASK));
    yield* TestClock.adjust("250 millis");
    const exitCode = yield* Fiber.join(code);
    assert.strictEqual(exitCode, 4);
    assert.deepStrictEqual(calls, ["Wait", "Wait"]);
  }),
);

it.effect("deletes a process it could not kill, and waits for one it did", () =>
  Effect.gen(function* () {
    const refused = EngineConflict.make({ operation: "kill", detail: "not running" });
    const created = TestConnection.make([
      TestConnection.on(Tasks.Kill, () => Effect.fail(refused)),
      TestConnection.on(Tasks.DeleteProcess, () => Effect.succeed({})),
    ]);
    yield* discard(created.connection, { ...TASK, exec_id: "e" }, ASK);
    assert.deepStrictEqual(created.calls, ["Kill", "DeleteProcess"]);
    const running = TestConnection.make([
      TestConnection.on(Tasks.Kill, () => Effect.succeed({})),
      TestConnection.on(Tasks.Wait, () => Effect.succeed({ exit_status: 137 })),
      TestConnection.on(Tasks.DeleteProcess, () => Effect.succeed({})),
    ]);
    yield* discard(running.connection, { ...TASK, exec_id: "e" }, ASK);
    assert.deepStrictEqual(running.calls, ["Kill", "Wait", "DeleteProcess"]);
  }),
);

it.effect("starts again after each way containerd loses a race", () =>
  Effect.gen(function* () {
    const bundle = "/run/containerd/io.containerd.runtime.v2.task/alloco/c";
    const answers = [
      `mkdir ${bundle}: file exists`,
      "task c: already exists",
      "failed to delete task: ttrpc: closed",
      "failed to start shim: start failed: io.containerd.runc.v2: failed to write socket-dir: symlink /run/containerd/s s: no such file or directory: exit status 1",
      `failed to start shim: start failed: open shim log pipe: error creating fifo ${bundle}/log: no such file or directory`,
    ];
    let tries = 0;
    const starting = Effect.suspend(() => {
      const detail = answers[tries];
      tries += 1;
      return detail === undefined ? Effect.void : EngineError.make({ operation: "start", detail });
    });
    const fiber = yield* Effect.forkChild(untilTaskIsFree(() => starting));
    yield* TestClock.adjust("2 seconds");
    yield* Fiber.join(fiber);
    assert.strictEqual(tries, answers.length + 1);
  }),
);

it.effect("never takes a created task away from another starter", () =>
  Effect.gen(function* () {
    let removed = false;
    const fiber = yield* Effect.forkChild(
      Effect.result(
        untilTaskIsFree((free) =>
          free(
            "start",
            "c",
            { status: TaskStatus.created },
            Effect.sync(() => {
              removed = true;
            }),
          ),
        ),
      ),
    );
    yield* TestClock.adjust("12 seconds");
    const result = yield* Fiber.join(fiber);
    assert.isFalse(removed);
    assert.strictEqual(result._tag === "Failure" && result.failure._tag, "EngineConflict");
  }),
);
