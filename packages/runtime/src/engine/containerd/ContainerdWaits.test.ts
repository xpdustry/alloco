import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";

import { EngineConflict, EngineError, EngineNotFound, EngineOffline } from "../EngineErrors.ts";
import { Tasks, TaskStatus } from "./ContainerdMessages.ts";
import { abandoning, discard, exitOf, untilTaskIsFree } from "./ContainerdWaits.ts";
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
      TestConnection.on(Tasks.Delete, () => Effect.succeed({})),
    ]);
    yield* discard(created.connection, TASK, ASK);
    assert.deepStrictEqual(created.calls, ["Kill", "Delete"]);
    const running = TestConnection.make([
      TestConnection.on(Tasks.Kill, () => Effect.succeed({})),
      TestConnection.on(Tasks.Wait, () => Effect.succeed({ exit_status: 137 })),
      TestConnection.on(Tasks.DeleteProcess, () => Effect.succeed({})),
    ]);
    yield* discard(running.connection, { ...TASK, exec_id: "e" }, ASK);
    assert.deepStrictEqual(running.calls, ["Kill", "Wait", "DeleteProcess"]);
  }),
);

const taken = EngineError.make({
  operation: "start",
  detail: "mkdir /run/containerd/io.containerd.runtime.v2.task/alloco/c: file exists",
});

it.effect("starts again after a task that something else is creating, and leaves it alone", () =>
  Effect.gen(function* () {
    let tries = 0;
    let abandoned = 0;
    const creating = Effect.suspend(() => {
      tries += 1;
      return tries < 3 ? Effect.fail(taken) : Effect.succeed("started");
    });
    const starting = abandoning(
      creating,
      Effect.sync(() => {
        abandoned += 1;
      }),
    );
    const fiber = yield* Effect.forkChild(untilTaskIsFree(() => starting));
    yield* TestClock.adjust("1 second");
    const outcome = yield* Fiber.join(fiber);
    assert.deepStrictEqual([outcome, tries, abandoned], ["started", 3, 0]);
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

it.effect("abandons a task whose creation failed for another reason, once", () =>
  Effect.gen(function* () {
    let abandoned = 0;
    const starting = abandoning(
      Effect.fail(failed),
      Effect.sync(() => {
        abandoned += 1;
      }),
    );
    const error = yield* Effect.flip(untilTaskIsFree(() => starting));
    assert.deepStrictEqual([error, abandoned], [failed, 1]);
  }),
);

it.effect("leaves a created task to whoever made it for 5 seconds, then removes it", () =>
  Effect.gen(function* () {
    let removed = 0;
    const fiber = yield* Effect.forkChild(
      untilTaskIsFree((free) =>
        free(
          "start",
          "c",
          { status: TaskStatus.created },
          Effect.sync(() => {
            removed += 1;
          }),
        ),
      ),
    );
    yield* TestClock.adjust("4 seconds");
    assert.strictEqual(removed, 0);
    yield* TestClock.adjust("2 seconds");
    yield* Fiber.join(fiber);
    assert.strictEqual(removed, 1);
  }),
);
