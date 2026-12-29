import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";

import {
  EngineConflict,
  EngineError,
  type EngineFailure,
  EngineNotFound,
  EngineOffline,
} from "../EngineErrors.ts";
import { Leases, Tasks as Api, TaskStatus } from "./ContainerdMessages.ts";
import { withLease } from "./Leases.ts";
import * as Tasks from "./Tasks.ts";
import * as TestConnection from "./TestConnection.ts";

const { on } = TestConnection;
const operation = "wait";
const closed = EngineError.make({ operation, detail: "ttrpc: closed" });
const missing = EngineNotFound.make({ operation, kind: "container", id: "c" });
const offline = EngineOffline.make({ operation, cause: "restart" });

const waiting = (error: EngineFailure, process: { status: number; exit_status?: number }) =>
  Tasks.make(
    TestConnection.make([
      on(Api.Wait, () => Effect.fail(error)),
      on(Api.Get, () => Effect.succeed({ process })),
    ]).connection,
  ).exit(operation, "c");

it.effect("never takes a failed wait for an exit", () =>
  Effect.gen(function* () {
    const running = yield* Effect.flip(waiting(closed, { status: TaskStatus.running }));
    assert.strictEqual(running.message, "wait: ttrpc: closed");
    const stopped = yield* waiting(closed, { status: TaskStatus.stopped, exit_status: 3 });
    assert.strictEqual(stopped, 3);
    const gone = yield* waiting(missing, { status: TaskStatus.running });
    assert.strictEqual(gone, 255);
  }),
);

it.effect("takes a start whose reply was lost for done only if its own process runs", () =>
  Effect.gen(function* () {
    const { connection } = TestConnection.make([
      on(Api.Start, () => Effect.fail(closed)),
      on(Api.Get, () => Effect.succeed({ process: { status: TaskStatus.running, pid: 7 } })),
    ]);
    const { start } = Tasks.make(connection);
    yield* start("start", "c", 7);
    const other = yield* Effect.flip(start("start", "c", 8));
    assert.strictEqual(other, closed);
  }),
);

it.effect("waits again when containerd comes back", () =>
  Effect.gen(function* () {
    const { connection, calls } = TestConnection.make([
      on(Api.Wait, () =>
        calls.length === 1 ? Effect.fail(offline) : Effect.succeed({ exit_status: 4 }),
      ),
    ]);
    const code = yield* Effect.forkChild(Tasks.make(connection).exit(operation, "c"));
    yield* TestClock.adjust("250 millis");
    const exitCode = yield* Fiber.join(code);
    assert.strictEqual(exitCode, 4);
    assert.deepStrictEqual(calls, ["Wait", "Wait"]);
  }),
);

it.effect("deletes a command it could not kill, and waits for one it did", () =>
  Effect.gen(function* () {
    const refused = EngineConflict.make({ operation: "kill", detail: "not running" });
    for (const [kill, expected] of [
      [Effect.fail(refused), "Kill,DeleteProcess"],
      [Effect.succeed({}), "Kill,Wait,DeleteProcess"],
    ] as const) {
      const { connection, calls } = TestConnection.make([
        on(Api.Kill, () => kill),
        on(Api.Wait, () => Effect.succeed({ exit_status: 137 })),
        on(Api.DeleteProcess, () => Effect.succeed({})),
      ]);
      yield* Tasks.make(connection).discard(operation, "c", "e");
      assert.strictEqual(calls.join(), expected);
    }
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
    const fiber = yield* Effect.forkChild(Tasks.retryingRaces(starting));
    yield* TestClock.adjust("2 seconds");
    yield* Fiber.join(fiber);
    assert.strictEqual(tries, answers.length + 1);
  }),
);

it.effect("never takes a created task away from another starter", () =>
  Effect.gen(function* () {
    const { connection, calls } = TestConnection.make([on(Api.Delete, () => Effect.succeed({}))]);
    const { replace } = Tasks.make(connection);
    const taken = yield* Effect.flip(replace("start", "c", { status: TaskStatus.created }));
    assert.strictEqual(taken._tag, "EngineConflict");
    assert.deepStrictEqual(calls, []);
    yield* replace("start", "c", { status: TaskStatus.stopped });
    assert.deepStrictEqual(calls, ["Delete"]);
  }),
);

it.effect("keeps what was made when its lease cannot be deleted", () =>
  Effect.gen(function* () {
    const { connection, calls } = TestConnection.make([
      on(Leases.Create, () => Effect.succeed({})),
      on(Leases.Delete, () => Effect.fail(offline)),
    ]);
    const making = yield* Effect.forkChild(
      withLease(connection, "create", () => Effect.succeed("made")),
    );
    yield* TestClock.adjust("1 second");
    const made = yield* Fiber.join(making);
    assert.strictEqual(made, "made");
    assert.deepStrictEqual(calls, ["Create", "Delete", "Delete", "Delete"]);
  }),
);
