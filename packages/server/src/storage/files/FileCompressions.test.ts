import { Access, type Ids } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { FakeEngineControl } from "@alloco/runtime/engine/FakeEngine.ts";
import { PROGRESS_PREFIX } from "@alloco/runtime/worker/AllocoWorker.ts";
import * as TestWorker from "@alloco/runtime/worker/TestWorker.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import * as TestOps from "#ops/TestOps.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as TestStore from "#store/TestStore.ts";

import * as TestFiles from "../TestFiles.ts";
import { UnitFiles } from "../UnitFiles.ts";
import { FileCompressions } from "./FileCompressions.ts";

const locksHeld = ReadDb.use((readDb) =>
  readDb.read(ReadSql.use((sql) => sql`SELECT count(*) AS n FROM operation_lock`.values)),
).pipe(Effect.map((rows) => Number(rows[0]?.[0])));

/** A compression whose worker is at it, and does nothing more until the test says so. */
const compressing = Effect.fn("compressing")(function* <A, E, R>(
  test: (
    scene: TestFiles.Scene & { readonly running: Effect.Success<ReturnType<typeof started>> },
  ) => Effect.Effect<A, E, R>,
) {
  const entered = yield* Deferred.make<void>();
  const workers = TestOps.scriptedWorkers((resolved) =>
    resolved.process.cmd?.[0] === "compress"
      ? Effect.andThen(Deferred.succeed(entered, undefined), Effect.never)
      : Effect.succeed(TestFiles.QUIET),
  );
  return yield* TestFiles.onNode(
    (scene) =>
      Effect.gen(function* () {
        const files = yield* UnitFiles;
        const id = yield* files.compressArchive(
          scene.admin,
          scene.unit,
          ["/data/world"],
          "/data/world.zip",
          false,
        );
        yield* Deferred.await(entered);
        const running = yield* started(id, scene.unit);
        return yield* test({ ...scene, running });
      }),
    { workers },
  );
});

const started = Effect.fn("started")(function* (id: Ids.OperationId, unit: Ids.UnitId) {
  const control = yield* FakeEngineControl;
  const operationRunner = yield* OperationRunner;
  const created = yield* control.created;
  const container = Arr.last(created);
  if (Option.isNone(container)) return yield* Effect.die("no worker was created");
  const worker = container.value.id;
  const operation = { id, state: "running", scope: `unit:${unit}` } as const;
  const says = (text: string) =>
    control.writeOutput(worker, { stream: "stderr", chunk: new TextEncoder().encode(text) });
  return {
    worker,
    operation,
    says,
    results: (status: "ok" | "stopped") => Effect.flatMap(TestWorker.resultLine({ status }), says),
    end: Effect.map(operationRunner.awaitOperation(id), (record) => ({
      state: record.state,
      problem: record.steps[0]?.checkpoint.problem,
      error: record.error,
    })),
  };
});

const STOPPED = {
  code: "compression_stopped",
  detail: "Stopped. Nothing was created.",
};

layer(TestStore.platform, { buildPerTest: true })("FileCompressions", (it) => {
  it.effect("only signals the worker, and holds its locks until it has exited", () =>
    compressing(({ admin, running }) =>
      Effect.gen(function* () {
        const compressions = yield* FileCompressions;
        const control = yield* FakeEngineControl;
        const { length: before } = yield* control.calls;
        const { operation } = running;
        yield* compressions.stop(admin, operation);
        // Asked twice, it ends once.
        yield* compressions.stop(admin, operation);
        yield* control.signalled(running.worker);
        yield* TestClock.adjust("30 seconds");
        const called = yield* control.calls;
        const calls = Arr.drop(called, before);
        assert.notInclude(calls, "stop container");
        assert.notInclude(calls, "remove container");
        const { state } = yield* Effect.flatMap(Engine, (engine) =>
          engine.inspectContainer(running.worker),
        );
        assert.isTrue(state.running);
        const heldMeanwhile = yield* locksHeld;
        assert.isAbove(heldMeanwhile, 0);

        yield* running.results("stopped");
        yield* TestWorker.exit(running.worker, 1);
        const ended = yield* running.end;
        assert.strictEqual(ended.state, "failed");
        assert.deepInclude(ended.problem, STOPPED);
        const heldAfter = yield* locksHeld;
        assert.strictEqual(heldAfter, 0);
        const late = yield* Effect.flip(
          compressions.stop(admin, { ...operation, state: "failed" }),
        );
        assert.deepInclude(late, { code: "operation_not_stoppable" });
      }),
    ),
  );

  it.effect.each([
    { name: "a stop, once it said it was done", stops: true, says: "ok", ends: 0, state: "done" },
    {
      name: "a stop, though killed after it was done",
      stops: true,
      says: "ok",
      ends: 137,
      state: "done",
    },
    {
      name: "its deadline, once it was done",
      stops: false,
      says: "ok",
      ends: "deadline",
      state: "done",
    },
    {
      name: "its deadline",
      stops: false,
      says: "stopped",
      ends: "deadline",
      state: "files_command_failed",
    },
    {
      name: "a stop it died in",
      stops: true,
      says: null,
      ends: 137,
      state: "compression_unconfirmed",
    },
    {
      name: "a stop it vanished in",
      stops: true,
      says: null,
      ends: "vanished",
      state: "compression_unconfirmed",
    },
  ] as const)("ends as its worker says after $name: $state", ({ ends, says, state, stops }) =>
    compressing(({ admin, running }) =>
      Effect.gen(function* () {
        const compressions = yield* FileCompressions;
        if (stops) yield* compressions.stop(admin, running.operation);
        if (says !== null) yield* running.results(says);
        if (ends === "deadline") yield* TestClock.adjust("2 hours");
        else if (ends === "vanished") yield* TestWorker.vanish(running.worker);
        else yield* TestWorker.exit(running.worker, ends);
        const ended = yield* running.end;
        if (state === "done") return assert.strictEqual(ended.state, "done");
        assert.deepInclude(ended.problem, { code: state });
        if (ends === "deadline")
          assert.match(ended.error ?? "", /deadline\. Nothing was created\.$/u);
      }),
    ),
  );

  it.effect("tells how far the worker is, until it ends", () =>
    compressing(({ running }) =>
      Effect.gen(function* () {
        const compressions = yield* FileCompressions;
        const progress = compressions.progressOf(running.operation.id);
        // Split mid-line, as the engine may.
        yield* running.says(`${PROGRESS_PREFIX}{"done":1,"total":4}\n${PROGRESS_PREFIX}{"do`);
        yield* running.says(`ne":3,"total":4}\n`);
        yield* TestClock.adjust("1 second");
        const told = yield* progress;
        assert.deepStrictEqual(told, Option.some({ done: 3, total: 4 }));
        yield* running.results("ok");
        yield* TestWorker.exit(running.worker, 0);
        yield* running.end;
        const after = yield* progress;
        assert.deepStrictEqual(after, Option.none());
      }),
    ),
  );

  it.effect("is stopped only by who may write the server's files", () =>
    compressing(({ admin, org, running }) =>
      Effect.gen(function* () {
        const compressions = yield* FileCompressions;
        const { principal: viewer } = yield* TestAccess.join(
          admin,
          "vera",
          Access.orgScope(org),
          Access.VIEWER_ROLE_ID,
        );
        const refused = yield* Effect.flip(compressions.stop(viewer, running.operation));
        assert.strictEqual(refused._tag, "Forbidden");
        yield* running.results("ok");
        yield* TestWorker.exit(running.worker, 0);
        const ended = yield* running.end;
        assert.strictEqual(ended.state, "done");
      }),
    ),
  );
});
