import { Access, type Ids } from "@alloco/contract";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import type { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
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
import * as UnitFiles from "../UnitFiles.ts";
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
        const files = yield* UnitFiles.UnitFiles;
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

layer(TestStore.platform, { buildPerTest: true })("Compressions", (it) => {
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
        assert.strictEqual(late._tag, "Conflict");
      }),
    ),
  );

  it.effect.each([0, 137])("ends done when the archive was there first, exiting %i", (exitCode) =>
    compressing(({ admin, running }) =>
      Effect.gen(function* () {
        const compressions = yield* FileCompressions;
        yield* compressions.stop(admin, running.operation);
        yield* running.results("ok");
        yield* TestWorker.exit(running.worker, exitCode);
        const ended = yield* running.end;
        assert.strictEqual(ended.state, "done");
      }),
    ),
  );

  it.effect(
    "says a compression its deadline stopped ran out of time, not that it was cancelled",
    () =>
      compressing(({ running }) =>
        Effect.gen(function* () {
          yield* running.results("stopped");
          yield* TestClock.adjust("2 hours");
          const ended = yield* running.end;
          assert.strictEqual(ended.state, "failed");
          assert.deepInclude(ended.problem, { code: "files_command_failed" });
          assert.match(ended.error ?? "", /deadline\. Nothing was created\.$/u);
        }),
      ),
  );

  it.effect("ends done when the archive landed while its deadline stopped the worker", () =>
    compressing(({ running }) =>
      Effect.gen(function* () {
        yield* running.results("ok");
        yield* TestClock.adjust("2 hours");
        const ended = yield* running.end;
        assert.strictEqual(ended.state, "done");
      }),
    ),
  );

  it.effect.each([
    ["dies", (worker: ContainerId) => TestWorker.exit(worker, 137)],
    ["vanishes", (worker: ContainerId) => TestWorker.vanish(worker)],
  ] as const)("does not claim nothing was created when the worker %s", ([, ends]) =>
    compressing(({ admin, running }) =>
      Effect.gen(function* () {
        const compressions = yield* FileCompressions;
        yield* compressions.stop(admin, running.operation);
        yield* ends(running.worker);
        const ended = yield* running.end;
        assert.strictEqual(ended.state, "failed");
        assert.deepInclude(ended.problem, { code: "compression_unconfirmed" });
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
