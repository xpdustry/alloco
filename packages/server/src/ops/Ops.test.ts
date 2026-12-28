import { Ownership, Access, Events, Ids, OperationSteps } from "@alloco/contract";
import * as EventBus from "@alloco/core/events/EventBus.ts";
import { VolumeStartLocks } from "@alloco/core/locks/VolumeStartLocks.ts";
import * as VolumeStartLocksLayer from "@alloco/core/locks/VolumeStartLocks.ts";
import * as TestWorker from "@alloco/runtime/worker/TestWorker.ts";
import { WorkerUnstoppable } from "@alloco/runtime/worker/WorkerErrors.ts";
import * as WorkerRunner from "@alloco/runtime/worker/WorkerRunner.ts";
import { assert, layer } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as EffectLogger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as TestClock from "effect/testing/TestClock";

import * as AccessLayer from "#access/AccessLayer.ts";
import { Roles } from "#access/RoleService.ts";
import * as TestAccess from "#access/TestAccess.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { FailpointsControl } from "#store/FailpointsControl.ts";
import * as KeyRing from "#store/KeyRing.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import { StoreBusy } from "#store/StoreErrors.ts";
import * as TestStore from "#store/TestStore.ts";
import { type Tx, WriteSql } from "#store/WriteSql.ts";

import * as BudgetUsage from "./BudgetUsage.ts";
import * as Holds from "./Holds.ts";
import * as Journal from "./Journal.ts";
import * as Locks from "./Locks.ts";
import { StepFailed, StepRefused } from "./OperationErrors.ts";
import { OperationQueries } from "./OperationQueries.ts";
import * as OperationQueriesLayer from "./OperationQueries.ts";
import * as StepDefinitions from "./StepDefinitions.ts";
import * as TestCrash from "./TestCrash.ts";
import { TestOperationRunner as OperationRunner } from "./TestOperationRunner.ts";
import * as OperationRunnerLayer from "./TestOperationRunner.ts";
import {
  held,
  onNode,
  operation,
  registry,
  scene,
  stepStates,
  submission,
  submit,
} from "./TestOps.ts";

const MiB = 1024 * 1024;
const WORKER = "alloco/alloco:1";

/** The one container the engine was asked to create. */
const onlyCreated = Effect.flatMap(TestWorker.created, (created) => {
  const [first] = created;
  return first !== undefined && created.length === 1
    ? Effect.succeed(first)
    : Effect.die(`expected one container, got ${created.length}`);
});

const done: StepDefinitions.StepHandler = { run: () => Effect.void };

/** Waits until a person's abandon of `id` is committed, and so claimed. */
const abandonDecided = (id: Ids.OperationId) =>
  TestAccess.select`
      SELECT 1 FROM history_entry
      WHERE operation_id = ${id} AND json_extract(detail_json, '$.decision') = 'abandon'
    `.pipe(
    Effect.tap(() => Effect.yieldNow),
    Effect.repeat({ until: (rows) => rows.length > 0, times: 200 }),
  );

const isLockKey = Schema.is(Locks.ResourceLockKey);
const isCursor = Schema.is(Events.Cursor);

const createdCount = Effect.map(TestWorker.created, (created) => created.length);

const stateOf = (record: Journal.OperationRecord) => record.state;

const liveContainers = TestWorker.live;

/** What `effect` produces, checked against `expected`. */
const expect = <A, E, R>(effect: Effect.Effect<A, E, R>, expected: A) =>
  Effect.map(effect, (actual) => assert.deepStrictEqual(actual, expected));

const PAPER = Ids.UnitId.make("unt_000000000000000000000paper");

const WRITER: Journal.WriterState = {
  writer: PAPER,
  quiesced: "paused",
  resumeTo: "running",
};

const COPY: StepDefinitions.StepWorkerRequest = {
  kind: "file-helper",
  image: WORKER,
  command: ["sh", "-eu", "-c", "true"],
  user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
  volume: TestWorker.VOLUME,
  mounts: [{ type: "volume", name: "alloco.test.vol", target: "/v" }],
};

const workerStep = (
  writers: ReadonlyArray<Journal.WriterState> = [],
): StepDefinitions.StepHandler => ({
  run: Effect.fn("copy")(function* (context) {
    if (writers.length > 0) yield* context.recordWriterStates(writers);
    yield* context.runWorker(COPY);
  }),
});

/** A resumeWriters hook that writes down every writer it is handed. */
const resumed = Effect.fn("resumed")(function* () {
  const seen = yield* Ref.make<ReadonlyArray<string>>([]);
  const hook: NonNullable<StepDefinitions.StepRegistry["resumeWriters"]> = (context) =>
    Ref.update(seen, (all) => [
      ...all,
      ...Arr.map(
        context.writers,
        (writer) => `${context.tag}:${writer.writer}->${writer.resumeTo}`,
      ),
    ]);
  return { hook, seen: Ref.get(seen) };
});

const addHelperImage = TestWorker.addImage(WORKER);

/**
 * Runs `test` on one boot whose `ReadDb` answers busy once, at the read `failReadAt` names,
 * counted from when it is called.
 */
const onFlakyReads = Effect.fn("onFlakyReads")(function* <A, E, R>(
  steps: StepDefinitions.StepRegistry,
  test: (failReadAt: (n: number) => Effect.Effect<void>) => Effect.Effect<A, E, R>,
) {
  const directory = yield* TestStore.dataDir;
  const starts = yield* Queue.unbounded<WorkerRunner.WorkerResult["containerId"]>();
  const engine = yield* Layer.build(TestWorker.layer(starts));
  const failAt = yield* Ref.make(0);
  const reads = yield* Ref.make(0);
  const database = TestStore.database(directory).pipe(
    Layer.flatMap((built) => {
      const inner = Context.get(built, ReadDb);
      const flaky = ReadDb.of({
        snapshotRead: inner.snapshotRead,
        read: Effect.fn("flakyRead")(function* (fn) {
          const target = yield* Ref.get(failAt);
          if (target > 0) {
            const n = yield* Ref.updateAndGet(reads, (count) => count + 1);
            if (n === target) {
              yield* Ref.set(failAt, 0);
              return yield* StoreBusy.make({ operation: "read" });
            }
          }
          return yield* inner.read(fn);
        }),
      });
      return Layer.succeedContext(built).pipe(Layer.merge(Layer.succeed(ReadDb, flaky)));
    }),
  );
  const app = Layer.mergeAll(OperationRunnerLayer.layer(steps), OperationQueriesLayer.layer).pipe(
    Layer.provideMerge(AccessLayer.layer({ passwordHash: TestAccess.CHEAP_PASSWORD_HASH })),
    Layer.provideMerge(KeyRing.layer({ path: TestStore.keyFile(directory) })),
    Layer.provideMerge(database),
    Layer.provideMerge(EventBus.layer()),
    Layer.provideMerge(VolumeStartLocksLayer.layer),
  );
  const failReadAt = (n: number) => Effect.andThen(Ref.set(reads, 0), Ref.set(failAt, n));
  return yield* test(failReadAt).pipe(TestStore.boot(app), Effect.provideContext(engine));
});

layer(TestStore.platform, { buildPerTest: true })("ops", (it) => {
  it.effect("cleans up for abandon only once a worker still running at attention is gone", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const calls: Array<{
          reason: StepDefinitions.CleanupReason;
          input: unknown;
          live: number;
        }> = [];
        const engineContext = yield* Effect.context<Effect.Services<typeof liveContainers>>();
        const handler: StepDefinitions.StepHandler = {
          destructive: true,
          // The worker's wait is lost while it runs on: the step stops short, its worker live.
          run: (context) =>
            Effect.raceFirst(
              context.runWorker(COPY),
              Effect.andThen(node0.started, StepFailed.make({ reason: "lost the worker" })),
            ),
          cleanup: Effect.fn("copy.cleanup")(function* (context, input) {
            const live = yield* Effect.orDie(Effect.provideContext(liveContainers, engineContext));
            calls.push({ reason: context.reason, input, live: live.length });
            if (calls.length === 1) {
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
            }
          }),
        };
        yield* addHelperImage;
        return yield* node0.boot(registry({ copy: handler }))(
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const operationRunner = yield* OperationRunner;
            const id = yield* submit(admin, paper, ["copy"]);
            yield* Deferred.await(entered);
            yield* TestWorker.disconnect;
            const abandoning = yield* operationRunner
              .recover(admin, id, "abandon")
              .pipe(Effect.forkChild);
            yield* abandonDecided(id);
            yield* expect(
              TestAccess.refusal(operationRunner.recover(admin, id, "retry")),
              "OperationNotRecoverable",
            );
            yield* Deferred.succeed(release, undefined);
            const refused = yield* Fiber.join(abandoning);
            assert.strictEqual(refused.state, "needs_attention");
            assert.include(refused.error ?? "", "abandon could not stop worker");
            yield* TestWorker.reconnect;
            yield* expect(Effect.map(liveContainers, Arr.length), 1);
            const abandoned = yield* operationRunner.recover(admin, id, "abandon");
            assert.strictEqual(abandoned.state, "cancelled");
            assert.deepStrictEqual(calls, [
              { reason: "attention", input: { tag: "copy" }, live: 1 },
              { reason: "abandon", input: { tag: "copy" }, live: 0 },
            ]);
          }),
        );
      }),
    ),
  );

  it.effect("thaws paused writers but keeps stopped servers down until every worker is gone", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        yield* addHelperImage;
        const writers = yield* resumed();
        const stopped = {
          ...WRITER,
          writer: Ids.UnitId.make("unt_000000000000000000000water"),
          quiesced: "stopped",
        } as const;
        const steps = registry(
          {
            stop: { run: (context) => context.recordWriterStates([WRITER, stopped]) },
            copy: {
              run: (context) =>
                Effect.raceFirst(
                  context.runWorker(COPY),
                  Effect.flatMap(node0.started, (containerId) =>
                    WorkerUnstoppable.make({ containerId }),
                  ),
                ),
            },
          },
          writers.hook,
        );
        const id = yield* node0.boot(steps)(
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const runner = yield* OperationRunner;
            const id = yield* submit(admin, paper, ["stop", "copy"]);
            const stuck = yield* runner.awaitOperation(id);
            assert.strictEqual(stuck.state, "needs_attention");
            return id;
          }),
        );
        yield* node0.boot(steps)(
          Effect.gen(function* () {
            const runner = yield* OperationRunner;
            yield* TestWorker.disconnect;
            yield* runner.resumeAll;
            yield* expect(writers.seen, [`stop:${PAPER}->running`]);
            yield* TestWorker.reconnect;
            yield* runner.resumeAll;
            yield* expect(writers.seen, [`stop:${PAPER}->running`]);
            const waiting = yield* runner.awaitOperation(id);
            assert.deepStrictEqual(waiting.steps[0]?.writers, [stopped]);
            const worker = yield* onlyCreated;
            yield* TestWorker.vanish(worker);
            yield* runner.resumeAll;
            yield* expect(writers.seen, [
              `stop:${PAPER}->running`,
              `stop:${stopped.writer}->running`,
            ]);
            assert.deepStrictEqual((yield* runner.awaitOperation(id)).steps[0]?.writers, []);
          }),
        );
      }),
    ),
  );

  it.effect("keeps progress and a note written while the same step commits", () =>
    onNode((node) => {
      const copy: StepDefinitions.StepHandler = {
        run: Effect.fnUntraced(function* (context, state) {
          const entered = yield* Deferred.make<void>();
          const resume = yield* Deferred.make<void>();
          const writing = yield* state
            .commit(
              Effect.gen(function* () {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(resume);
                return { checkpoint: "arriving", result: undefined };
              }),
            )
            .pipe(Effect.forkChild);
          yield* Deferred.await(entered);
          const noting = yield* context
            .note("reading")
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.succeed(resume, undefined);
          yield* Fiber.join(writing);
          yield* Fiber.join(noting);
        }),
      };
      return node.boot(registry({ copy }))(
        Effect.gen(function* () {
          const { admin, paper } = yield* scene();
          const runner = yield* OperationRunner;
          const id = yield* submit(admin, paper, ["copy"]);
          const ended = yield* runner.awaitOperation(id);
          assert.deepInclude(ended.steps[0]?.checkpoint ?? {}, {
            state: "arriving",
            note: "reading",
          });
        }),
      );
    }),
  );

  it.effect("rolls back a safety copy that tries to release restore locks", () =>
    onNode((node) => {
      const copy = OperationSteps.BACKUP.copy;
      return node.boot(
        registry({
          [copy]: {
            destructive: true,
            run: (_, state) =>
              state.commit(
                Effect.succeed({
                  checkpoint: { phase: "copied" },
                  releasesLocks: true,
                  result: undefined,
                }),
              ),
          },
        }),
      )(
        Effect.gen(function* () {
          const { admin, paper } = yield* scene();
          const runner = yield* OperationRunner;
          const id = yield* submit(admin, paper, [copy], { kind: "volume.restore" });
          const blocked = yield* runner.awaitOperation(id);
          assert.strictEqual(blocked.state, "needs_attention");
          assert.isUndefined(blocked.steps[0]?.checkpoint.state);
          yield* expect(held, [Locks.unitLock(paper)]);
        }),
      );
    }),
  );

  it.effect("refuses retry and abandon while an unconfirmed worker could still write", () => {
    let stuck = false;
    return onNode(
      (node0) =>
        Effect.gen(function* () {
          const calls: Array<StepDefinitions.CleanupReason> = [];
          const handler: StepDefinitions.StepHandler = {
            run: (context) =>
              Effect.raceFirst(
                context.runWorker(COPY),
                Effect.flatMap(node0.started, (containerId) =>
                  WorkerUnstoppable.make({ containerId }),
                ),
              ),
            cleanup: (context) => Effect.sync(() => calls.push(context.reason)),
          };
          yield* addHelperImage;
          return yield* node0.boot(registry({ copy: handler }))(
            Effect.gen(function* () {
              const { admin, paper } = yield* scene();
              const operationRunner = yield* OperationRunner;
              const id = yield* submit(admin, paper, ["copy"]);
              const attended = yield* operationRunner.awaitOperation(id);
              assert.strictEqual(attended.state, "needs_attention");
              stuck = true;
              yield* operationRunner.recover(admin, id, "retry");
              yield* TestClock.adjust("1 minute");
              const retried = yield* operationRunner.awaitOperation(id);
              assert.strictEqual(retried.state, "needs_attention");
              yield* expect(held, [Locks.unitLock(paper)]);
              yield* expect(Effect.map(liveContainers, Arr.length), 1);
              const abandoning = yield* operationRunner
                .recover(admin, id, "abandon")
                .pipe(Effect.forkChild);
              // The kill's bounded wait for an exit that never comes.
              yield* TestClock.adjust("1 minute");
              const refused = yield* Fiber.join(abandoning);
              assert.strictEqual(refused.state, "needs_attention");
              assert.deepStrictEqual(stepStates(refused), ["needs_attention"]);
              yield* expect(held, [Locks.unitLock(paper)]);
              stuck = false;
              const abandoned = yield* operationRunner.recover(admin, id, "abandon");
              assert.strictEqual(abandoned.state, "cancelled");
              assert.deepStrictEqual(calls, ["attention", "attention", "abandon"]);
            }),
          );
        }),
      () => stuck,
    );
  });

  it.effect("fails a refused step's operation outright: cleaned up, nothing held, no retry", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        const reasons: Array<StepDefinitions.CleanupReason> = [];
        let stored = false;
        return yield* node0.boot(
          registry({
            copy: {
              run: () => StepRefused.make({ reason: "the input can never pass" }),
              cleanup: (context) =>
                Effect.sync(() => {
                  reasons.push(context.reason);
                }),
            },
            store: {
              run: () =>
                Effect.sync(() => {
                  stored = true;
                }),
            },
          }),
        )(
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const operationRunner = yield* OperationRunner;
            const id = yield* submit(admin, paper, ["copy", "store"]);
            const failed = yield* operationRunner.awaitOperation(id);
            assert.strictEqual(failed.state, "failed");
            assert.strictEqual(failed.error, "the input can never pass");
            assert.deepStrictEqual(
              Arr.map(failed.steps, (step) => step.state),
              ["failed", "cancelled"],
            );
            assert.deepStrictEqual(reasons, ["abandon"]);
            assert.isFalse(stored);
            yield* expect(held, []);
            const retry = yield* Effect.flip(operationRunner.recover(admin, id, "retry"));
            assert.strictEqual(retry._tag, "OperationNotRecoverable");
            const again = yield* submit(admin, paper, ["store"]);
            const done = yield* operationRunner.awaitOperation(again);
            assert.strictEqual(done.state, "done");
          }),
        );
      }),
    ),
  );

  it.effect(
    "ends a failure before anything destructive by itself: cleaned up once, nothing held",
    () =>
      onNode((node0) =>
        Effect.gen(function* () {
          yield* addHelperImage;
          const writers = yield* resumed();
          const reasons: Array<string> = [];
          let replaced = false;
          const steps = registry(
            {
              quiesce: {
                run: (context) => context.recordWriterStates([WRITER]),
              },
              copy: {
                run: (context) => context.runWorker(COPY),
                cleanup: (context) =>
                  Effect.sync(() => {
                    reasons.push(`${context.tag}:${context.reason}`);
                  }),
              },
              replace: {
                destructive: true,
                run: () =>
                  Effect.sync(() => {
                    replaced = true;
                  }),
              },
            },
            writers.hook,
          );
          yield* node0.boot(steps)(
            Effect.gen(function* () {
              const { admin, paper } = yield* scene();
              const operationRunner = yield* OperationRunner;
              const id = yield* submit(admin, paper, ["quiesce", "copy", "replace"], {
                autoRun: false,
              });
              yield* operationRunner.resumeAll;
              const started = yield* node0.started;
              yield* TestWorker.print(started, "the upload was refused\n");
              yield* TestWorker.exit(started, 1);
              const failed = yield* operationRunner.awaitOperation(id);
              assert.strictEqual(failed.state, "failed");
              assert.match(failed.error ?? "", /exit code 1/u);
              assert.deepStrictEqual(stepStates(failed), ["done", "failed", "cancelled"]);
              assert.deepStrictEqual(reasons, ["copy:abandon"]);
              assert.isFalse(replaced);
              yield* expect(writers.seen, [`quiesce:${PAPER}->running`]);
              yield* expect(held, []);
              yield* expect(liveContainers, []);
              // What the worker printed stays the step's output once the operation ended.
              const queries = yield* OperationQueries;
              const output = yield* queries.log(admin, id, undefined);
              assert.deepStrictEqual(
                Arr.map(output.value.entries, (entry) => [entry.tag, entry.output]),
                [["copy", "the upload was refused\n"]],
              );
              yield* expect(
                TestAccess.refusal(operationRunner.recover(admin, id, "retry")),
                "OperationNotRecoverable",
              );
              // The panel never heard it wait on a person: it ran, then failed.
              const changes = yield* node0.changes;
              assert.isFalse(
                Arr.some(changes, (change) => change.startsWith("needs_attention")),
                Arr.join(changes, " "),
              );
              assert.deepStrictEqual(
                Arr.last(changes),
                Option.some("failed:done,failed,cancelled"),
              );
            }),
          );
        }),
      ),
  );

  it.effect("waits on a person for the same failure once a destructive step started", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        const reasons: Array<string> = [];
        let breaks = true;
        const failing = (destructive: boolean): StepDefinitions.StepHandler => ({
          destructive,
          run: () => (breaks ? StepFailed.make({ reason: "not yet" }) : Effect.void),
          cleanup: (context) =>
            Effect.sync(() => {
              reasons.push(`${context.tag}:${context.reason}`);
            }),
        });
        const steps = registry({
          replace: { destructive: true, run: () => Effect.void },
          copy: failing(false),
          wipe: failing(true),
        });
        yield* node0.boot(steps)(
          Effect.gen(function* () {
            const { admin, paper, lobby } = yield* scene();
            const operationRunner = yield* OperationRunner;
            // A destructive step done before the failing one, or the failing step itself.
            const after = yield* submit(admin, paper, ["replace", "copy"]);
            const during = yield* submit(admin, lobby, ["wipe"]);
            const waiting = yield* Effect.forEach([after, during], operationRunner.awaitOperation, {
              concurrency: 1,
            });
            assert.deepStrictEqual(Arr.map(waiting, stateOf), [
              "needs_attention",
              "needs_attention",
            ]);
            assert.deepStrictEqual(Arr.map(waiting, stepStates), [
              ["done", "needs_attention"],
              ["needs_attention"],
            ]);
            assert.deepStrictEqual(
              Arr.map(waiting, (record) => record.error),
              ["not yet", "not yet"],
            );
            yield* expect(held, [Locks.unitLock(paper), Locks.unitLock(lobby)].sort());
            assert.deepStrictEqual(reasons.toSorted(), ["copy:attention", "wipe:attention"]);
            breaks = false;
            yield* operationRunner.recover(admin, after, "retry");
            yield* operationRunner.recover(admin, during, "retry");
            const ended = yield* Effect.forEach([after, during], operationRunner.awaitOperation, {
              concurrency: 1,
            });
            assert.deepStrictEqual(Arr.map(ended, stateOf), ["done", "done"]);
            yield* expect(held, []);
          }),
        );
      }),
    ),
  );

  it.effect("finishes a failure's end on the next boot alone, at whichever commit it crashed", () =>
    Effect.gen(function* () {
      /** One node: the failure runs on a boot that dies at commit `dieAt`, then boots again. */
      const sweep = (dieAt: number | undefined) =>
        onNode((node0) =>
          Effect.gen(function* () {
            const writers = yield* resumed();
            let cleanups = 0;
            const steps = registry(
              {
                copy: {
                  run: (context) =>
                    Effect.andThen(
                      context.recordWriterStates([WRITER]),
                      StepFailed.make({ reason: "the upload failed" }),
                    ),
                  cleanup: (context) =>
                    Effect.andThen(
                      Effect.sync(() => {
                        cleanups += 1;
                      }),
                      writers.hook(context),
                    ),
                },
                store: done,
              },
              writers.hook,
            );
            const crash = TestCrash.make();
            const id = yield* node0.boot(
              steps,
              crash,
            )(
              Effect.gen(function* () {
                const { admin, paper } = yield* scene();
                const operationRunner = yield* OperationRunner;
                const id = yield* submit(admin, paper, ["copy", "store"], { autoRun: false });
                crash.arm(dieAt);
                yield* crash.attempt(
                  Effect.andThen(operationRunner.resumeAll, operationRunner.awaitOperation(id)),
                );
                return id;
              }),
            );
            const where = `crash at commit ${dieAt ?? "none"} of ${crash.calls()}`;
            yield* node0.boot(steps)(
              Effect.gen(function* () {
                const operationRunner = yield* OperationRunner;
                yield* operationRunner.resumeAll;
                const ended = yield* operationRunner.awaitOperation(id);
                assert.strictEqual(ended.state, "failed", where);
                assert.strictEqual(ended.error, "the upload failed", where);
                assert.deepStrictEqual(stepStates(ended), ["failed", "cancelled"], where);
                assert.deepStrictEqual(ended.steps[0]?.writers, [], where);
                yield* expect(held, []);
                // Nothing ended waits for a person or a later boot.
                yield* expect(operationRunner.resumeAll, []);
              }),
            );
            assert.isAtLeast(cleanups, 1, where);
            const seen = yield* writers.seen;
            assert.isTrue(
              Arr.every(seen, (one) => one === `copy:${PAPER}->running`),
              where,
            );
            return crash.calls();
          }),
        );
      const commits = yield* sweep(undefined);
      assert.isAtLeast(commits, 4, "running, writers, the failure, the cleanup and the end");
      yield* Effect.forEach(Arr.range(1, commits), sweep, { concurrency: 1, discard: true });
    }),
  );

  it.effect("keeps everything an ending failure holds while the driver fails, then ends it", () =>
    onFlakyReads(
      registry({ copy: { run: () => StepFailed.make({ reason: "copy fails" }) } }),
      (failReadAt) =>
        Effect.gen(function* () {
          const { admin, paper } = yield* scene();
          const operationRunner = yield* OperationRunner;
          const id = yield* submit(admin, paper, ["copy"], { autoRun: false });
          // Reads: #1 lists, #2 adopts, #3 and #4 drive to the step, #5 finds its end decided,
          // #6 is its cleanup's: the driver fails there, between the failure and the end.
          yield* failReadAt(6);
          yield* operationRunner.resumeAll;
          const stopped = yield* operationRunner.awaitOperation(id);
          assert.strictEqual(stopped.state, "needs_attention");
          assert.deepStrictEqual(stepStates(stopped), ["failed"]);
          assert.include(stopped.error ?? "", "copy fails\nthe operation's driver failed");
          yield* expect(held, [Locks.unitLock(paper)]);
          yield* expect(
            TestAccess.refusal(operationRunner.recover(admin, id, "retry")),
            "OperationNotRecoverable",
          );
          yield* expect(operationRunner.resumeAll, [id]);
          const failed = yield* operationRunner.awaitOperation(id);
          assert.strictEqual(failed.state, "failed");
          assert.strictEqual(failed.error, "copy fails");
          yield* expect(held, []);
        }),
    ),
  );

  it.effect(
    "runs again, on retry, every done step whose effect was undone, not only the first",
    () =>
      onNode((node0) =>
        Effect.gen(function* () {
          const world = new Set<string>();
          const runs: Array<string> = [];
          let breaks = true;
          const effectOf = (tag: string): StepDefinitions.StepHandler => ({
            run: () =>
              Effect.sync(() => {
                runs.push(tag);
                world.add(tag);
              }),
            postcondition: () =>
              world.has(tag) ? Effect.void : StepFailed.make({ reason: `${tag}'s effect is gone` }),
          });
          return yield* node0.boot(
            registry({
              first: effectOf("first"),
              second: effectOf("second"),
              third: {
                destructive: true,
                run: () => (breaks ? StepFailed.make({ reason: "not yet" }) : Effect.void),
              },
            }),
          )(
            Effect.gen(function* () {
              const { admin, paper } = yield* scene();
              const operationRunner = yield* OperationRunner;
              const id = yield* submit(admin, paper, ["first", "second", "third"]);
              const stopped = yield* operationRunner.awaitOperation(id);
              assert.strictEqual(stopped.state, "needs_attention");
              world.clear();
              breaks = false;
              yield* operationRunner.recover(admin, id, "retry");
              const ended = yield* operationRunner.awaitOperation(id);
              assert.strictEqual(ended.state, "done");
              assert.deepStrictEqual([...world].toSorted(), ["first", "second"]);
              assert.deepStrictEqual(runs, ["first", "second", "first", "second"]);
            }),
          );
        }),
      ),
  );

  it.effect("leaves a refusal whose cleanup fails before a person, who can only abandon it", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        let cleanups = 0;
        return yield* node0.boot(
          registry({
            copy: {
              run: () => StepRefused.make({ reason: "the input can never pass" }),
              cleanup: Effect.fn("copy.cleanup")(function* () {
                cleanups += 1;
                if (cleanups === 1) return yield* StepFailed.make({ reason: "cleanup broke" });
              }),
            },
          }),
        )(
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const operationRunner = yield* OperationRunner;
            const id = yield* submit(admin, paper, ["copy"]);
            const stuck = yield* operationRunner.awaitOperation(id);
            assert.strictEqual(stuck.state, "needs_attention");
            assert.include(stuck.error ?? "", "the input can never pass");
            assert.include(stuck.error ?? "", "cleanup failed");
            yield* expect(held, [Locks.unitLock(paper)]);
            const retry = yield* Effect.flip(operationRunner.recover(admin, id, "retry"));
            assert.strictEqual(retry._tag, "OperationNotRecoverable");
            const abandoned = yield* operationRunner.recover(admin, id, "abandon");
            assert.strictEqual(abandoned.state, "failed");
            assert.strictEqual(abandoned.error, "the input can never pass");
            assert.strictEqual(cleanups, 2);
            yield* expect(held, []);
          }),
        );
      }),
    ),
  );

  it.effect("finishes a refusal whose cleanup failed once the engine answers again", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        const offline = yield* Ref.make(true);
        return yield* node0.boot(
          registry({
            copy: {
              run: () => StepRefused.make({ reason: "the input can never pass" }),
              cleanup: () =>
                Effect.flatMap(Ref.get(offline), (down) =>
                  down ? StepFailed.make({ reason: "the engine is offline" }) : Effect.void,
                ),
            },
          }),
        )(
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const operationRunner = yield* OperationRunner;
            const id = yield* submit(admin, paper, ["copy"]);
            const stuck = yield* operationRunner.awaitOperation(id);
            assert.strictEqual(stuck.state, "needs_attention");
            yield* expect(held, [Locks.unitLock(paper)]);
            yield* expect(operationRunner.resumeAll, [id]);
            const again = yield* operationRunner.awaitOperation(id);
            assert.strictEqual(again.state, "needs_attention", "still offline: still held");
            yield* expect(held, [Locks.unitLock(paper)]);
            yield* Ref.set(offline, false);
            yield* expect(operationRunner.resumeAll, [id]);
            const failed = yield* operationRunner.awaitOperation(id);
            assert.strictEqual(failed.state, "failed");
            assert.strictEqual(failed.error, "the input can never pass");
            yield* expect(held, []);
            yield* expect(operationRunner.resumeAll, []);
          }),
        );
      }),
    ),
  );

  it.effect("finishes a refusal a crash stopped before its cleanup, on the next boot", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        const cleaning = yield* Deferred.make<void>();
        const crashing = registry({
          copy: {
            run: () => StepRefused.make({ reason: "the input can never pass" }),
            cleanup: () => Effect.andThen(Deferred.succeed(cleaning, undefined), Effect.never),
          },
        });
        const { id, paper } = yield* node0.boot(crashing)(
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const id = yield* submit(admin, paper, ["copy"]);
            yield* Deferred.await(cleaning);
            return { id, paper };
          }),
        );
        let cleanups = 0;
        yield* node0.boot(
          registry({
            copy: {
              run: () => StepRefused.make({ reason: "the input can never pass" }),
              cleanup: () =>
                Effect.sync(() => {
                  cleanups += 1;
                }),
            },
          }),
        )(
          Effect.gen(function* () {
            const stopped = yield* operation(id);
            assert.strictEqual(stopped.state, "running", "its end decided, not yet reached");
            assert.deepStrictEqual(stepStates(stopped), ["failed"]);
            yield* expect(held, [Locks.unitLock(paper)]);
            const operationRunner = yield* OperationRunner;
            yield* expect(operationRunner.resumeAll, [id]);
            const failed = yield* operationRunner.awaitOperation(id);
            assert.strictEqual(failed.state, "failed");
            assert.strictEqual(failed.error, "the input can never pass");
            assert.strictEqual(cleanups, 1);
            yield* expect(held, []);
          }),
        );
      }),
    ),
  );

  it.effect("resumes an abandon committed just before shutdown", () =>
    onNode((node) =>
      Effect.gen(function* () {
        const steps = registry({
          replace: { destructive: true, run: () => StepFailed.make({ reason: "interrupted" }) },
          start: done,
        });
        const { id, paper, admin } = yield* node.boot(steps)(
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const runner = yield* OperationRunner;
            const id = yield* submit(admin, paper, ["replace", "start"], {
              kind: "volume.restore",
            });
            yield* expect(Effect.map(runner.awaitOperation(id), stateOf), "needs_attention");
            const failpoints = yield* FailpointsControl;
            yield* failpoints.arm("afterCommit");
            const interrupted = yield* Effect.flip(runner.recover(admin, id, "abandon"));
            assert.strictEqual(interrupted._tag, "FailpointTriggered");
            return { id, paper, admin };
          }),
        );
        yield* node.boot(steps)(
          Effect.gen(function* () {
            const runner = yield* OperationRunner;
            yield* expect(abandonDecided(id), [[1]]);
            yield* expect(held, [Locks.unitLock(paper)]);
            const refused = yield* Effect.flip(runner.recover(admin, id, "retry"));
            assert.strictEqual(refused._tag, "OperationNotRecoverable");
            yield* expect(runner.resumeAll, [id]);
            const finished = yield* runner.awaitOperation(id);
            assert.strictEqual(finished.state, "cancelled");
            assert.deepStrictEqual(stepStates(finished), ["cancelled", "cancelled"]);
            yield* expect(held, []);
          }),
        );
      }),
    ),
  );

  it.effect("abandons again after an abandon cleanup fails, never running the later step", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        const reasons: Array<StepDefinitions.CleanupReason> = [];
        let stored = false;
        return yield* node0.boot(
          registry({
            copy: {
              destructive: true,
              run: () => StepFailed.make({ reason: "copied but not recorded" }),
              cleanup: Effect.fn("copy.cleanup")(function* (context) {
                reasons.push(context.reason);
                if (reasons.length === 2) {
                  return yield* StepFailed.make({ reason: "abandon cleanup interrupted" });
                }
              }),
            },
            store: {
              run: () =>
                Effect.sync(() => {
                  stored = true;
                }),
            },
          }),
        )(
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const operationRunner = yield* OperationRunner;
            const id = yield* submit(admin, paper, ["copy", "store"]);
            yield* operationRunner.awaitOperation(id);
            const failed = yield* operationRunner.recover(admin, id, "abandon");
            assert.strictEqual(failed.state, "needs_attention");
            assert.include(failed.error ?? "", "abandon cleanup failed");
            const finished = yield* operationRunner.recover(admin, id, "abandon");
            assert.strictEqual(finished.state, "cancelled");
            assert.isFalse(stored);
            assert.deepStrictEqual(reasons, ["attention", "abandon", "abandon"]);
          }),
        );
      }),
    ),
  );

  it.effect(
    "finishes on the next boot an abandon a shutdown interrupted, never rerunning the step",
    () =>
      onNode((node0) =>
        Effect.gen(function* () {
          const attempted = yield* Ref.make(0);
          const completedCleanup = yield* Ref.make(0);
          const tail = yield* Ref.make(0);
          const cleaning = yield* Deferred.make<void>();
          const blockCleanup = yield* Ref.make(false);
          const broken: StepDefinitions.StepHandler = {
            destructive: true,
            run: () =>
              Effect.andThen(
                Ref.update(attempted, (n) => n + 1),
                Effect.fail(StepFailed.make({ reason: "needs a decision" })),
              ),
            cleanup: () =>
              Effect.flatMap(Ref.get(blockCleanup), (block) =>
                block
                  ? Effect.andThen(Deferred.succeed(cleaning, undefined), Effect.never)
                  : Ref.update(completedCleanup, (n) => n + 1),
              ),
          };
          const steps = registry({ broken, after: { run: () => Ref.update(tail, (n) => n + 1) } });
          const { admin, id, paper } = yield* node0.boot(steps)(
            Effect.gen(function* () {
              const { admin, paper } = yield* scene();
              const operationRunner = yield* OperationRunner;
              const id = yield* submit(admin, paper, ["broken", "after"]);
              assert.strictEqual(
                (yield* operationRunner.awaitOperation(id)).state,
                "needs_attention",
              );
              yield* Ref.set(completedCleanup, 0);
              yield* Ref.set(blockCleanup, true);
              yield* operationRunner.recover(admin, id, "abandon").pipe(Effect.forkScoped);
              yield* Deferred.await(cleaning);
              const interrupted = yield* operation(id);
              assert.strictEqual(interrupted.state, "running");
              assert.deepStrictEqual(interrupted.phase, { _tag: "ending", failed: false });
              yield* expect(Ref.get(completedCleanup), 0);
              yield* expect(Ref.get(tail), 0);
              assert.strictEqual((yield* held).length, 1);
              return { admin, id, paper };
            }),
          );
          yield* Ref.set(blockCleanup, false);
          yield* node0.boot(steps)(
            Effect.gen(function* () {
              const operationRunner = yield* OperationRunner;
              yield* expect(
                TestAccess.refusal(operationRunner.recover(admin, id, "retry")),
                "OperationNotRecoverable",
              );
              yield* expect(held, [Locks.unitLock(paper)]);
              // The abandon was decided before the shutdown: the next boot finishes it alone.
              yield* expect(operationRunner.resumeAll, [id]);
              const finished = yield* operationRunner.awaitOperation(id);
              assert.strictEqual(finished.state, "cancelled");
              yield* expect(held, []);
              yield* expect(Ref.get(attempted), 1);
              yield* expect(Ref.get(completedCleanup), 1);
              yield* expect(Ref.get(tail), 0);
              yield* expect(
                TestAccess.refusal(operationRunner.recover(admin, id, "abandon")),
                "OperationNotRecoverable",
              );
            }),
          );
        }),
      ),
  );

  it.effect("locks servers and volumes all or nothing, and frees them with the operation", () =>
    onNode((node0) =>
      node0.boot(registry({}))(
        Effect.gen(function* () {
          const { paper, lobby, volume } = yield* scene();
          const commits = yield* CommitCoordinator;
          const ids = yield* Effect.all([Ids.make("op"), Ids.make("op")], { concurrency: 1 });
          const [first, second] = ids;
          yield* commits.commit(
            Effect.forEach(
              ids,
              (id) =>
                Journal.insertOperation({
                  id,
                  kind: "test",
                  actor: "system",
                  scope: "node",
                  input: {},
                  steps: [],
                  now: 0,
                }),
              { concurrency: 1, discard: true },
            ).pipe(Effect.as({ result: undefined })),
          );
          const take = (id: Ids.OperationId, keys: ReadonlyArray<Locks.ResourceLockKey>) =>
            commits.commit(Effect.as(Locks.acquire(id, keys, 0), { result: undefined }));

          const shared = Locks.volumeLock(volume);
          const owner = (yield* ReadDb).read(Locks.ownerOf(shared));
          const original = [Locks.unitLock(paper), shared];
          const next = [Locks.unitLock(lobby), shared];
          yield* take(first, original);
          yield* take(first, [Locks.unitLock(paper)]);
          const busy = yield* Effect.flip(take(second, [...next, Locks.unitLock(paper)]));
          assert.strictEqual(busy._tag, "OperationBusy");
          assert.deepStrictEqual(busy._tag === "OperationBusy" ? busy.locks : [], original);
          yield* expect(held, original);

          const transfer = Holds.release(first, 1).pipe(
            Effect.andThen(Locks.acquire(second, next, 1)),
            Effect.as({ result: undefined }),
          );
          const rollback = StepRefused.make({ reason: "refused after taking the locks" });
          yield* expect(
            Effect.flip(commits.commit(Effect.tap(transfer, () => Effect.fail(rollback)))),
            rollback,
          );
          yield* expect(held, original);
          yield* expect(owner, first);

          yield* commits.commit(transfer);
          yield* commits.commit(Effect.as(Holds.release(first, 2), { result: undefined }));
          yield* expect(held, next);
          yield* expect(owner, second);
          yield* take(first, [Locks.nodeBuildsLock]);
          const building = yield* Effect.flip(take(second, [Locks.nodeBuildsLock]));
          assert.deepStrictEqual(building._tag === "OperationBusy" ? building.locks : [], [
            Locks.nodeBuildsLock,
          ]);
          assert.isFalse(isLockKey("unit:vol_x"));
          assert.isFalse(isLockKey("node:backups"));
        }),
      ),
    ),
  );

  it.effect(
    "takes a volume's durable lock only outside a start's check-to-container-start window",
    () =>
      onNode((node0) =>
        node0.boot(registry({ test: done }))(
          Effect.gen(function* () {
            const { admin, paper, volume } = yield* scene();
            const startLocks = yield* VolumeStartLocks;
            const inside = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            // What a start does under the barrier: its busy check, then an engine start.
            const start = yield* startLocks
              .withVolumes(
                [volume],
                Effect.gen(function* () {
                  const checked = yield* held;
                  yield* Deferred.succeed(inside, undefined);
                  yield* Deferred.await(release);
                  const starting = yield* held;
                  return { checked, starting };
                }),
              )
              .pipe(Effect.forkChild);
            yield* Deferred.await(inside);
            const submitted = yield* submit(admin, paper, ["test"], {
              locks: [Locks.volumeLock(volume)],
              autoRun: false,
            }).pipe(Effect.forkChild({ startImmediately: true }));
            // The store is bun:sqlite, synchronous: these turns would see the submit committed
            // were it not waiting at the barrier.
            yield* Effect.yieldNow.pipe(Effect.repeat({ times: 200 }));
            const meanwhile = yield* held;
            yield* Deferred.succeed(release, undefined);
            const window = yield* Fiber.join(start);
            yield* Fiber.join(submitted);
            assert.deepStrictEqual(window, { checked: [], starting: [] });
            assert.deepStrictEqual(meanwhile, []);
            yield* expect(held, [Locks.volumeLock(volume)]);
            yield* expect(startLocks.held, []);
          }),
        ),
      ),
  );

  it.effect(
    "admits units against the catalog: each unit counted once, while it runs or is held",
    () =>
      onNode((node0) =>
        node0.boot(registry({}))(
          Effect.gen(function* () {
            const { org, paper, lobby } = yield* scene();
            const commits = yield* CommitCoordinator;
            const inTx = <A, E>(body: Effect.Effect<A, E, Tx>) =>
              commits.commit(Effect.map(body, (result) => ({ result })));
            const limits = (cpuMillis: number, memoryMiB: number) => ({
              cpuMillis,
              memoryMiB,
              pidsLimit: 512,
            });
            const setState = (unit: Ids.UnitId, state: string) =>
              TestStore.write(
                WriteSql.use(
                  (sql) => sql`UPDATE unit SET observed_state = ${state} WHERE id = ${unit}`,
                ),
              );
            yield* TestStore.write(
              WriteSql.use(
                (sql) => sql`
                  UPDATE unit SET limits_json = CASE id
                    WHEN ${paper} THEN json_object('cpuMillis', 6000, 'memoryMiB', 4096, 'pidsLimit', 512)
                    ELSE json_object('cpuMillis', 3000, 'memoryMiB', 512, 'pidsLimit', 512) END
                  WHERE id IN (${paper}, ${lobby})
                `,
              ),
            );
            const admitLobby = inTx(BudgetUsage.admitUnit(lobby, limits(3000, 512)));
            yield* setState(paper, "running");
            const held = yield* Ids.make("op");
            yield* inTx(
              Journal.insertOperation({
                id: held,
                kind: "test",
                actor: "system",
                scope: Locks.unitLock(paper),
                input: {},
                steps: [],
                now: 0,
              }),
            );
            yield* TestStore.write(
              WriteSql.use(
                (sql) =>
                  sql`INSERT INTO operation_lock (resource_key, operation_id, acquired_at) VALUES (${Locks.unitLock(paper)}, ${held}, 0)`,
              ),
            );
            // Running and held at once, paper counts once; lobby still fits in the remaining 2000m.
            const cpuExceeded = yield* Effect.flip(admitLobby);
            assert.deepInclude(cpuExceeded, {
              _tag: "BudgetExceeded",
              resource: "cpu",
              available: 2000,
            });
            yield* inTx(BudgetUsage.admitUnit(lobby, limits(2000, 512)));
            // Stopped but still held by an operation, paper keeps counting.
            yield* setState(paper, "stopped");
            yield* expect(
              Effect.map(Effect.flip(admitLobby), (error) => error._tag),
              "BudgetExceeded",
            );
            yield* setState(lobby, "running");
            const memExceeded = yield* Effect.flip(
              inTx(BudgetUsage.admitWork(org, { cpuMillis: 0, memoryBytes: 4096 * MiB })),
            );
            assert.deepInclude(memExceeded, {
              _tag: "BudgetExceeded",
              resource: "memory",
              available: 3584 * MiB,
            });
            // Over its budget, a running unit may still shrink, but not grow.
            yield* setState(paper, "running");
            yield* TestStore.write(
              WriteSql.use(
                (sql) => sql`UPDATE organisation SET budget_cpu_millis = 1000 WHERE id = ${org}`,
              ),
            );
            yield* inTx(BudgetUsage.admitGrowth(paper, limits(5000, 4096), limits(6000, 4096)));
            yield* expect(
              inTx(BudgetUsage.admitGrowth(paper, limits(7000, 4096), limits(6000, 4096))).pipe(
                Effect.flip,
                Effect.map((error) => error._tag),
              ),
              "BudgetExceeded",
            );
          }),
        ),
      ),
  );

  it.effect("checks before writing, inside the submit's transaction", () =>
    onNode((node0) =>
      node0.boot(registry({ step: done }))(
        Effect.gen(function* () {
          const { admin, paper } = yield* scene();
          const operationRunner = yield* OperationRunner;
          const restart = { unit: paper };
          const refused = yield* operationRunner
            .submit(admin, "power.restart", restart, {
              ...submission(paper, ["step"]),
              beforeInsert: () => Effect.fail(StepFailed.make({ reason: "stale" })),
            })
            .pipe(Effect.flip);
          assert.strictEqual(refused._tag, "StepFailed");
          yield* expect(held, []);
          const readDb = yield* ReadDb;
          const none = yield* readDb.read(Journal.listActive);
          assert.deepStrictEqual(none, []);

          const actors = yield* Ref.make<ReadonlyArray<string>>([]);
          const id = yield* operationRunner.submit(admin, "power.restart", restart, {
            ...submission(paper, ["step"]),
            beforeInsert: (actor) =>
              Effect.andThen(
                ReadSql.use((sql) => sql`SELECT id FROM operation`),
                Ref.update(actors, (all) => [...all, actor.kind]),
              ),
          });
          const finished = yield* operationRunner.awaitOperation(id);
          assert.strictEqual(finished.state, "done");
          yield* expect(Ref.get(actors), ["person"]);
        }),
      ),
    ),
  );

  it.effect("resumes unfinished operations in the order they were made, whatever their IDs", () =>
    onNode((node0) =>
      node0.boot(registry({ step: done }))(
        Effect.gen(function* () {
          // Short IDs from a scrambled counter: the earlier operation's ID sorts last.
          const [earlier, later] = ["op_zt9k7m", "op_0k7m4t"];
          yield* TestStore.write(
            WriteSql.use(
              (sql) => sql`
                INSERT INTO operation (id, kind, actor, state, scope, created_at)
                VALUES (${later}, 'x', 'system', 'running', 'node', 2),
                  (${earlier}, 'x', 'system', 'running', 'node', 1)
              `,
            ),
          );
          const readDb = yield* ReadDb;
          const active = yield* readDb.read(Journal.listActive);
          assert.deepStrictEqual(active, [earlier, later]);
          yield* TestStore.write(
            WriteSql.use((sql) => sql`DELETE FROM operation WHERE kind = 'x'`),
          );
        }),
      ),
    ),
  );

  it.effect("drives an operation whose submitter is interrupted while it commits", () =>
    onNode((node0) =>
      node0.boot(registry({ step: done }))(
        Effect.gen(function* () {
          const { admin, paper } = yield* scene();
          const operationRunner = yield* OperationRunner;
          const inserted = yield* Deferred.make<Ids.OperationId>();
          const gate = yield* Deferred.make<void>();
          const submitting = yield* Effect.forkChild(
            submit(admin, paper, ["step"], {
              afterInsert: (id) =>
                Deferred.succeed(inserted, id).pipe(
                  Effect.andThen(Deferred.await(gate)),
                  Effect.as([]),
                ),
            }),
          );
          const id = yield* Deferred.await(inserted);
          const interrupting = yield* Effect.forkChild(Fiber.interrupt(submitting));
          yield* Effect.yieldNow;
          yield* Deferred.succeed(gate, undefined);
          yield* Fiber.join(interrupting);
          const finished = yield* operationRunner.awaitOperation(id);
          assert.strictEqual(finished.state, "done");
          yield* expect(held, []);
        }),
      ),
    ),
  );

  it.effect("runs every step in order and publishes each change as it lands", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        const ran = yield* Ref.make<ReadonlyArray<string>>([]);
        const step = (name: string): StepDefinitions.StepHandler =>
          StepDefinitions.define(
            StepDefinitions.spec(name, Schema.Struct({ tag: Schema.String }), Schema.Never),
            {
              run: (_context, input) => Ref.update(ran, (all) => [...all, `${name}:${input.tag}`]),
            },
          );
        yield* node0.boot(registry({ first: step("one"), second: step("two") }))(
          Effect.gen(function* () {
            const { admin, org, games, paper } = yield* scene();
            const operationRunner = yield* OperationRunner;
            const id = yield* submit(admin, paper, ["first", "second"]);
            const finished = yield* operationRunner.awaitOperation(id);
            assert.strictEqual(finished.state, "done");
            assert.deepStrictEqual(stepStates(finished), ["done", "done"]);
            yield* expect(Ref.get(ran), ["one:first", "two:second"]);
            yield* expect(held, []);
            yield* expect(node0.changes, [
              "running:waiting,waiting",
              "running:running,waiting",
              "running:done,waiting",
              "running:done,running",
              "running:done,done",
              "done:done,done",
            ]);
            const queries = yield* OperationQueries;
            const seen = yield* queries.get(admin, id);
            assert.isTrue(isCursor(seen.cursor));
            assert.strictEqual(seen.value.kind, "test");
            assert.isTrue(Str.startsWith("person:")(seen.value.actor));
            // A role that runs servers but reads no configuration still reads their operations.
            const roles = yield* Roles;
            const switcher = yield* roles.create(admin, org, {
              name: "Switcher",
              permissions: ["power.control", "power.update"],
            });
            const member = yield* TestAccess.join(
              admin,
              "sami",
              Access.projectScope(games),
              switcher.id,
            );
            yield* expect(
              Effect.map(queries.get(member.principal, id), ({ value }) => value.id),
              id,
            );

            const busy = yield* Effect.flip(
              submit(admin, paper, ["first"], { autoRun: false }).pipe(
                Effect.andThen(submit(admin, paper, ["first"])),
              ),
            );
            assert.strictEqual(busy._tag, "OperationBusy");
          }),
        );
      }),
    ),
  );

  it.effect("picks a started worker back up after a restart and harvests it once it exits", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        yield* addHelperImage;
        const steps = registry({ copy: workerStep(), after: done });
        const id = yield* node0.boot(steps)(
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const id = yield* submit(admin, paper, ["copy", "after"]);
            yield* node0.started;
            return id;
          }),
        );
        const containerId = yield* onlyCreated;
        yield* TestWorker.exit(containerId, 0);
        yield* node0.boot(steps)(
          Effect.gen(function* () {
            const operationRunner = yield* OperationRunner;
            yield* expect(operationRunner.resumeAll, [id]);
            const finished = yield* operationRunner.awaitOperation(id);
            assert.strictEqual(finished.state, "done");
            assert.deepInclude(finished.steps[0]?.checkpoint.worker ?? {}, {
              phase: "exited",
              exitCode: 0,
            });
          }),
        );
        yield* expect(createdCount, 1);
        yield* expect(liveContainers, []);
      }),
    ),
  );

  it.effect("times a resumed worker out on the deadline it started with, never a new one", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        yield* addHelperImage;
        const writers = yield* resumed();
        const steps = registry({ copy: workerStep([WRITER]) }, writers.hook);
        const id = yield* node0.boot(steps)(
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const id = yield* submit(admin, paper, ["copy"]);
            yield* node0.started;
            return id;
          }),
        );
        yield* TestClock.adjust("300 seconds");
        yield* node0.boot(steps)(
          Effect.gen(function* () {
            const operationRunner = yield* OperationRunner;
            yield* operationRunner.resumeAll;
            const waiting = yield* Effect.forkChild(operationRunner.awaitOperation(id));
            yield* TestClock.adjust("299 seconds");
            assert.isUndefined(waiting.pollUnsafe());
            yield* TestClock.adjust("1 second");
            const stopped = yield* Fiber.join(waiting);
            assert.strictEqual(stopped.state, "failed");
            assert.strictEqual(stopped.error, "timed out after 600000 ms");
            assert.deepStrictEqual(stepStates(stopped), ["failed"]);
            assert.strictEqual(stopped.steps[0]?.deadlineAt, 600_000);
            assert.deepStrictEqual(stopped.steps[0]?.writers, []);
            yield* expect(held, []);
          }),
        );
        yield* expect(writers.seen, [`copy:${PAPER}->running`]);
        yield* expect(createdCount, 1);
        yield* expect(liveContainers, []);
      }),
    ),
  );

  it.effect("scrubs a worker's secrets from its logs, checkpoints and failures", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        yield* addHelperImage;
        const failures = yield* Ref.make<ReadonlyArray<string>>([]);
        const leaky: StepDefinitions.StepHandler = {
          run: (context) =>
            context
              .runWorker({ ...COPY, alsoSecret: [Redacted.make("hunter2"), Redacted.make("")] })
              .pipe(
                Effect.tapError((error) =>
                  Ref.update(failures, (all) => [
                    ...all,
                    "logs" in error ? `${error._tag}: ${error.logs}` : error._tag,
                  ]),
                ),
                Effect.asVoid,
              ),
        };
        const leak = (id: WorkerRunner.WorkerResult["containerId"]) =>
          TestWorker.print(id, "password=hunter2\n");
        yield* node0.boot(registry({ leaky }))(
          Effect.gen(function* () {
            const { admin, paper, lobby } = yield* scene();
            const operationRunner = yield* OperationRunner;
            const exits = yield* submit(admin, paper, ["leaky"]);
            const first = yield* node0.started;
            yield* leak(first);
            yield* TestWorker.exit(first, 1);
            const failed = yield* operationRunner.awaitOperation(exits);
            assert.strictEqual(failed.state, "failed");

            const hangs = yield* submit(admin, lobby, ["leaky"]);
            const second = yield* node0.started;
            yield* leak(second);
            const waiting = yield* Effect.forkChild(operationRunner.awaitOperation(hangs));
            yield* TestClock.adjust("601 seconds");
            const timedOut = yield* Fiber.join(waiting);
            assert.strictEqual(timedOut.error, "timed out after 600000 ms");

            const stored = yield* TestAccess.select`SELECT checkpoint_json FROM operation_step`;
            const journaled = Arr.join(Arr.map(Arr.flatten(stored), String), "\n");
            assert.notInclude(journaled, "hunter2");
            assert.include(journaled, "password=[alloco_secret]");
          }),
        );
        const seen = yield* Ref.get(failures);
        assert.deepStrictEqual(seen, [
          "WorkerFailed: password=[alloco_secret]\n",
          "WorkerTimedOut: password=[alloco_secret]\n",
        ]);
      }),
    ),
  );

  it.effect("never runs a started worker again once it vanished: the operation fails", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        yield* addHelperImage;
        const writers = yield* resumed();
        const steps = registry({ copy: workerStep([WRITER]), after: done }, writers.hook);
        const id = yield* node0.boot(steps)(
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const id = yield* submit(admin, paper, ["copy", "after"]);
            yield* node0.started;
            return id;
          }),
        );
        const containerId = yield* onlyCreated;
        yield* TestWorker.vanish(containerId);
        yield* node0.boot(steps)(
          Effect.gen(function* () {
            const operationRunner = yield* OperationRunner;
            yield* operationRunner.resumeAll;
            const stopped = yield* operationRunner.awaitOperation(id);
            assert.strictEqual(stopped.state, "failed");
            assert.match(stopped.error ?? "", /vanished before its result was read/u);
            assert.deepStrictEqual(stepStates(stopped), ["failed", "cancelled"]);
            yield* expect(held, []);
            yield* expect(operationRunner.resumeAll, []);
          }),
        );
        yield* expect(writers.seen, [`copy:${PAPER}->running`]);
        yield* expect(createdCount, 1);
      }),
    ),
  );

  it.effect("starts a worker recorded as created instead of creating another", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        yield* addHelperImage;
        const steps = registry({ copy: workerStep() });
        const id = yield* node0.boot(steps)(
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const id = yield* submit(admin, paper, ["copy"], { autoRun: false });
            const worker = yield* WorkerRunner.WorkerRunner;
            const containerId = yield* worker.create({
              operationId: id,
              stepIdx: 0,
              kind: "file-helper",
              image: WORKER,
              command: ["true"],
              user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
              volume: TestWorker.VOLUME,
              mounts: [{ type: "volume", name: "alloco.test.vol", target: "/v" }],
            });
            const record = yield* operation(id);
            const step = record.steps[0];
            if (step === undefined) return yield* Effect.die("no step");
            yield* TestStore.write(
              Journal.writeCheckpoint(id, 0, {
                ...step.checkpoint,
                worker: { phase: "created", containerId },
              }),
            );
            return id;
          }),
        );
        yield* node0.boot(steps)(
          Effect.gen(function* () {
            const operationRunner = yield* OperationRunner;
            yield* expect(operationRunner.resumeAll, [id]);
            const containerId = yield* node0.started;
            yield* TestWorker.exit(containerId, 0);
            const finished = yield* operationRunner.awaitOperation(id);
            assert.strictEqual(finished.state, "done");
          }),
        );
        yield* expect(createdCount, 1);
      }),
    ),
  );

  it.effect("abandons only once a worker recreated under a new id is stopped and removed", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        yield* addHelperImage;
        const steps = registry({ copy: workerStep() });
        yield* node0.boot(steps)(
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const operationRunner = yield* OperationRunner;
            const worker = yield* WorkerRunner.WorkerRunner;
            const id = yield* submit(admin, paper, ["copy"], { autoRun: false });
            const recorded = yield* worker.create({ ...COPY, operationId: id, stepIdx: 0 });
            const record = yield* operation(id);
            const step = record.steps[0];
            if (step === undefined) return yield* Effect.die("no step");
            yield* TestStore.write(
              Effect.andThen(
                Journal.writeCheckpoint(id, 0, {
                  ...step.checkpoint,
                  worker: { phase: "started", containerId: recorded, deadlineAt: 600_000 },
                }),
                Effect.andThen(
                  Journal.setStepState(id, 0, "needs_attention", 0),
                  Journal.enter(
                    record,
                    { next: { _tag: "attention" }, event: "Attention" },
                    0,
                    "paused",
                  ),
                ),
              ),
            );
            // The recorded worker is gone, and one on the same labels runs under a new id.
            yield* worker.remove(recorded);
            const recreated = yield* worker.create({ ...COPY, operationId: id, stepIdx: 0 });
            assert.notStrictEqual(recreated, recorded);
            yield* worker.start(recreated);
            yield* expect(node0.started, recreated);

            const abandoned = yield* operationRunner.recover(admin, id, "abandon");
            assert.strictEqual(abandoned.state, "cancelled");
            yield* expect(liveContainers, []);
            yield* expect(held, []);
          }),
        );
      }),
    ),
  );

  it.effect("removes a worker an earlier attempt left before retrying the step afresh", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        yield* addHelperImage;
        const attempts = yield* Ref.make(0);
        const retried: StepDefinitions.StepHandler = {
          destructive: true,
          run: (context) =>
            Effect.flatMap(
              Ref.updateAndGet(attempts, (n) => n + 1),
              (n): Effect.Effect<void, StepDefinitions.StepError> =>
                n === 1
                  ? Effect.fail(StepFailed.make({ reason: "crashed before harvesting" }))
                  : Effect.asVoid(context.runWorker(COPY)),
            ),
        };
        yield* node0.boot(registry({ retried }))(
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const operationRunner = yield* OperationRunner;
            const worker = yield* WorkerRunner.WorkerRunner;
            const id = yield* submit(admin, paper, ["retried"]);
            yield* expect(
              Effect.map(operationRunner.awaitOperation(id), stateOf),
              "needs_attention",
            );
            // The first attempt's worker is still there, exited with a failure, and unrecorded.
            const leftover = yield* worker.create({ ...COPY, operationId: id, stepIdx: 0 });
            yield* worker.start(leftover);
            yield* expect(node0.started, leftover);
            yield* TestWorker.exit(leftover, 1);

            yield* operationRunner.recover(admin, id, "retry");
            const fresh = yield* node0.started;
            assert.notStrictEqual(fresh, leftover);
            yield* TestWorker.exit(fresh, 0);
            const finished = yield* operationRunner.awaitOperation(id);
            assert.strictEqual(finished.state, "done");
            assert.deepInclude(finished.steps[0]?.checkpoint.worker ?? {}, {
              phase: "exited",
              containerId: fresh,
              exitCode: 0,
            });
            yield* expect(liveContainers, []);
          }),
        );
        yield* expect(createdCount, 2);
      }),
    ),
  );

  it.effect("stops on a step tag this build lacks, and still puts its writers back", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        const quiesced = yield* Deferred.make<void>();
        const freeze: StepDefinitions.StepHandler = {
          run: (context) =>
            context
              .recordWriterStates([WRITER])
              .pipe(
                Effect.andThen(Deferred.succeed(quiesced, undefined)),
                Effect.andThen(Effect.never),
              ),
        };
        const id = yield* node0.boot(registry({ freeze }))(
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const id = yield* submit(admin, paper, ["freeze"]);
            yield* Deferred.await(quiesced);
            return id;
          }),
        );
        const writers = yield* resumed();
        yield* node0.boot(registry({}, writers.hook))(
          Effect.gen(function* () {
            const operationRunner = yield* OperationRunner;
            yield* operationRunner.resumeAll;
            const stopped = yield* operationRunner.awaitOperation(id);
            assert.strictEqual(stopped.state, "needs_attention");
            assert.strictEqual(stopped.error, "no handler for step freeze");
            assert.deepStrictEqual(stopped.steps[0]?.writers, []);
          }),
        );
        yield* expect(writers.seen, [`freeze:${PAPER}->running`]);
      }),
    ),
  );

  it.effect("fails a step whose checkpoint an older build wrote, keeping its locks", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        const resumed = yield* Ref.make(false);
        const copied = StepDefinitions.define(
          StepDefinitions.spec(
            "copied",
            Schema.Struct({ tag: Schema.String }),
            Schema.Struct({ phase: Schema.Literals(["frozen", "copied"]) }),
          ),
          {
            destructive: true,
            run: (_context, _input, checkpoint) =>
              Effect.andThen(checkpoint.read, Ref.set(resumed, true)),
          },
        );
        const steps = registry({ copied });
        const { id, paper } = yield* node0.boot(steps)(
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const id = yield* submit(admin, paper, ["copied"], { autoRun: false });
            const record = yield* operation(id);
            const step = record.steps[0];
            if (step === undefined) return yield* Effect.die("no step");
            yield* TestStore.write(
              Journal.writeCheckpoint(id, 0, { ...step.checkpoint, state: { copied: 3 } }),
            );
            return { id, paper };
          }),
        );
        yield* node0.boot(steps)(
          Effect.gen(function* () {
            const operationRunner = yield* OperationRunner;
            yield* expect(operationRunner.resumeAll, [id]);
            const stopped = yield* operationRunner.awaitOperation(id);
            assert.strictEqual(stopped.state, "needs_attention");
            assert.deepStrictEqual(stepStates(stopped), ["needs_attention"]);
            assert.include(stopped.error ?? "", "Cannot read saved step progress");
            yield* expect(Ref.get(resumed), false);
            yield* expect(held, [Locks.unitLock(paper)]);
          }),
        );
      }),
    ),
  );

  it.effect("fails an operation whose step dies, never leaving it running", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        const crashing: StepDefinitions.StepHandler = { run: () => Effect.die("boom") };
        const lines: Array<{ readonly message: unknown; readonly annotations: unknown }> = [];
        const capture = EffectLogger.make(({ message, fiber }) => {
          lines.push({ message, annotations: fiber.getRef(References.CurrentLogAnnotations) });
        });
        yield* node0.boot(registry({ crashing }))(
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const operationRunner = yield* OperationRunner;
            const id = yield* submit(admin, paper, ["crashing"]);
            const stopped = yield* operationRunner.awaitOperation(id);
            assert.strictEqual(stopped.state, "failed");
            assert.deepStrictEqual(stepStates(stopped), ["failed"]);
            assert.strictEqual(stopped.error, "step crashing died: boom");
            // The defect's own line says which operation and step it belongs to.
            assert.deepStrictEqual(
              Arr.filter(lines, (line) => String(line.message).includes("step handler died")),
              [
                {
                  message: ["step handler died", "crashing"],
                  annotations: { operationId: id, stepIdx: "0" },
                },
              ],
            );
            yield* expect(held, []);
          }).pipe(Effect.provideService(EffectLogger.CurrentLoggers, new Set([capture]))),
        );
      }),
    ),
  );

  it.effect("logs an operation that fails under its id, kind and error", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        const lines: Array<{ readonly message: unknown; readonly annotations: unknown }> = [];
        const capture = EffectLogger.make(({ message, fiber }) => {
          lines.push({ message, annotations: fiber.getRef(References.CurrentLogAnnotations) });
        });
        const refused: StepDefinitions.StepHandler = {
          run: () => StepRefused.make({ reason: "the input can never pass" }),
        };
        yield* node0.boot(registry({ refused }))(
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const id = yield* submit(admin, paper, ["refused"]);
            const failed = yield* (yield* OperationRunner).awaitOperation(id);
            assert.strictEqual(failed.state, "failed");
            const logged = Arr.filter(lines, (line) =>
              Arr.isArray(line.message)
                ? line.message.includes("operation.failed")
                : line.message === "operation.failed",
            );
            assert.lengthOf(logged, 1);
            assert.deepInclude(logged[0]?.annotations, {
              operationId: id,
              kind: failed.kind,
              error: "the input can never pass",
            });
          }).pipe(Effect.provideService(EffectLogger.CurrentLoggers, new Set([capture]))),
        );
      }),
    ),
  );

  it.effect("lets shutdown win over a step that dies on its way out, resuming it next boot", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const attempts = yield* Ref.make(0);
        const dying: StepDefinitions.StepHandler = {
          run: () =>
            Effect.flatMap(
              Ref.updateAndGet(attempts, (n) => n + 1),
              (n) =>
                n > 1
                  ? Effect.void
                  : Effect.andThen(Deferred.succeed(entered, undefined), Effect.never).pipe(
                      Effect.onInterrupt(() => Effect.die("dying on the way out")),
                    ),
            ),
        };
        const steps = registry({ dying });
        const { id, paper } = yield* node0.boot(steps)(
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const id = yield* submit(admin, paper, ["dying"]);
            yield* Deferred.await(entered);
            return { id, paper };
          }),
        );
        yield* node0.boot(steps)(
          Effect.gen(function* () {
            const stopped = yield* operation(id);
            assert.strictEqual(stopped.state, "running");
            assert.isNull(stopped.error);
            yield* expect(held, [Locks.unitLock(paper)]);
            const operationRunner = yield* OperationRunner;
            yield* expect(operationRunner.resumeAll, [id]);
            yield* expect(Effect.map(operationRunner.awaitOperation(id), stateOf), "done");
            yield* expect(held, []);
          }),
        );
      }),
    ),
  );

  it.effect("fails a step that throws, and holds everything while its cleanup throws", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        const throwing: StepDefinitions.StepHandler = {
          run: () => {
            throw new Error("thrown while starting");
          },
        };
        const stuck: StepDefinitions.StepHandler = {
          run: () => Effect.fail(StepFailed.make({ reason: "stuck" })),
          cleanup: () => {
            throw new Error("thrown while cleaning up");
          },
        };
        yield* node0.boot(registry({ throwing, stuck }))(
          Effect.gen(function* () {
            const { admin, paper, lobby } = yield* scene();
            const operationRunner = yield* OperationRunner;
            const throwing = yield* submit(admin, paper, ["throwing"]);
            const thrown = yield* operationRunner.awaitOperation(throwing);
            assert.strictEqual(thrown.state, "failed");
            assert.strictEqual(thrown.error, "step throwing died: thrown while starting");

            const id = yield* submit(admin, lobby, ["stuck"]);
            const stopped = yield* operationRunner.awaitOperation(id);
            assert.strictEqual(stopped.state, "needs_attention");
            assert.strictEqual(stopped.error, "stuck\nabandon cleanup failed for step stuck");
            yield* expect(held, [Locks.unitLock(lobby)]);
            const abandoned = yield* operationRunner.recover(admin, id, "abandon");
            assert.strictEqual(abandoned.state, "needs_attention");
            yield* expect(held, [Locks.unitLock(lobby)]);
          }),
        );
      }),
    ),
  );

  it.effect("lets only someone holding the operation's rights retry or abandon it", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        const attempts = yield* Ref.make(0);
        const cleanups = yield* Ref.make<ReadonlyArray<string>>([]);
        const flaky: StepDefinitions.StepHandler = {
          destructive: true,
          run: () =>
            Effect.flatMap(
              Ref.updateAndGet(attempts, (n) => n + 1),
              (n) =>
                n === 1 ? Effect.fail(StepFailed.make({ reason: "first try fails" })) : Effect.void,
            ),
        };
        const stuck: StepDefinitions.StepHandler = {
          destructive: true,
          run: (context) =>
            Effect.andThen(
              context.recordWriterStates([WRITER]),
              Effect.fail(StepFailed.make({ reason: "stuck" })),
            ),
          cleanup: (context) =>
            Ref.update(cleanups, (all) => [...all, `${context.tag}:${context.writers.length}`]),
        };
        yield* node0.boot(registry({ flaky, stuck, after: done }))(
          Effect.gen(function* () {
            const { admin, org, games, paper } = yield* scene();
            const operationRunner = yield* OperationRunner;
            const viewer = yield* TestAccess.join(
              admin,
              "vera",
              Access.orgScope(org),
              Access.VIEWER_ROLE_ID,
            );
            const operator = yield* TestAccess.join(
              admin,
              "otto",
              Access.projectScope(games),
              Access.OPERATOR_ROLE_ID,
            );

            const first = yield* submit(admin, paper, ["flaky", "after"]);
            const waiting = yield* operationRunner.awaitOperation(first);
            assert.strictEqual(waiting.state, "needs_attention");
            assert.strictEqual(waiting.error, "first try fails");
            const denied = yield* TestAccess.refusal(
              operationRunner.recover(viewer.principal, first, "retry"),
            );
            assert.strictEqual(denied, "Forbidden");
            yield* operationRunner.recover(operator.principal, first, "retry");
            const retried = yield* operationRunner.awaitOperation(first);
            assert.strictEqual(retried.state, "done");
            yield* expect(Ref.get(attempts), 2);
            yield* expect(
              TestAccess.refusal(operationRunner.recover(admin, first, "retry")),
              "OperationNotRecoverable",
            );

            const third = yield* submit(admin, paper, ["stuck", "after"], { autoRun: false });
            yield* operationRunner.resumeAll;
            yield* expect(
              Effect.map(operationRunner.awaitOperation(third), stateOf),
              "needs_attention",
            );
            yield* expect(held, [Locks.unitLock(paper)]);
            const abandoned = yield* operationRunner.recover(admin, third, "abandon");
            assert.strictEqual(abandoned.state, "cancelled");
            assert.deepStrictEqual(stepStates(abandoned), ["cancelled", "cancelled"]);
            yield* expect(held, []);
            yield* expect(Ref.get(cleanups), ["stuck:1", "stuck:0"]);

            const recorded = yield* TestAccess.select`
                SELECT operation_id, json_extract(detail_json, '$.decision'), organisation_id,
                  project_id, unit_id
                FROM history_entry WHERE verb = 'operation.recovered' ORDER BY at, seq
              `;
            assert.deepStrictEqual(
              Arr.map(recorded, (row) => Arr.join(Arr.map(row, String), ":")),
              [
                `${first}:retry:${org}:${games}:${paper}`,
                `${third}:abandon:${org}:${games}:${paper}`,
              ],
            );
            const details = yield* TestAccess.select`
                SELECT detail_json FROM history_entry WHERE verb = 'operation.recovered'
                ORDER BY at, seq
              `;
            assert.deepStrictEqual(
              Arr.map(details, ([detail]) => String(detail)),
              [
                '{"decision":"retry","step":0,"tag":"flaky"}',
                '{"decision":"abandon","step":0,"tag":"stuck"}',
              ],
              "History keeps the decision, never the operation's error",
            );
          }),
        );
      }),
    ),
  );

  it.effect("holds step commits in backoff while the disk is full", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const slow: StepDefinitions.StepHandler = {
          run: () => Effect.andThen(Deferred.succeed(entered, undefined), Effect.sleep("1 second")),
        };
        yield* node0.boot(registry({ slow }))(
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const operationRunner = yield* OperationRunner;
            const failpoints = yield* FailpointsControl;
            const id = yield* submit(admin, paper, ["slow"]);
            yield* Deferred.await(entered);
            yield* failpoints.arm("sqliteFull", 3);
            const finishing = yield* Effect.forkChild(operationRunner.awaitOperation(id));

            yield* TestClock.adjust("1 second");
            for (const backoff of [200, 400, 800]) {
              yield* TestClock.adjust(backoff - 1);
              yield* expect(Effect.map(operation(id), stepStates), ["running"]);
              yield* TestClock.adjust(1);
            }
            const finished = yield* Fiber.join(finishing);
            assert.strictEqual(finished.state, "done");
          }),
        );
      }),
    ),
  );

  it.effect("preserves submit-time authorization on recovery, for a person or a token", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        const broken: StepDefinitions.StepHandler = {
          destructive: true,
          run: () => Effect.fail(StepFailed.make({ reason: "stopped for review" })),
        };
        yield* node0.boot(registry({ broken }))(
          Effect.gen(function* () {
            const { admin, games, paper } = yield* scene();
            const operationRunner = yield* OperationRunner;
            const operator = yield* TestAccess.join(
              admin,
              "otto",
              Access.projectScope(games),
              Access.OPERATOR_ROLE_ID,
            );
            const viewing = yield* TestAccess.agent(admin, [
              { scope: Access.projectScope(games), roleId: Access.VIEWER_ROLE_ID },
            ]);
            const owning = yield* TestAccess.agent(admin, [
              { scope: Access.projectScope(games), roleId: Access.OWNER_ROLE_ID },
            ]);

            // The admin's delete names no checks, yet an operator may not recover it.
            const deletion = yield* operationRunner.submit(
              admin,
              "unit.delete",
              { unit: paper },
              submission(paper, ["broken"]),
            );
            yield* expect(
              Effect.map(operationRunner.awaitOperation(deletion), stateOf),
              "needs_attention",
            );
            const denied = yield* TestAccess.refusal(
              operationRunner.recover(operator.principal, deletion, "retry"),
            );
            assert.strictEqual(denied, "Forbidden");

            // Checks added at submit are kept and asked again on recovery.
            const extraSubmit = yield* operationRunner.submit(
              admin,
              "power.restart",
              { unit: paper },
              submission(paper, ["broken"], {
                locks: [],
                requiredChecks: [{ action: "unit.delete", targets: { unit: paper } }],
              }),
            );
            yield* expect(
              Effect.map(operationRunner.awaitOperation(extraSubmit), stateOf),
              "needs_attention",
            );
            const deniedExtraSubmit = yield* TestAccess.refusal(
              operationRunner.recover(operator.principal, extraSubmit, "retry"),
            );
            assert.strictEqual(deniedExtraSubmit, "Forbidden");
            yield* operationRunner.recover(admin, extraSubmit, "abandon");

            const abandoned = yield* operationRunner.recover(admin, deletion, "abandon");
            assert.strictEqual(abandoned.state, "cancelled");

            // Checks the recovering caller adds are asked too.
            const restart = yield* submit(admin, paper, ["broken"], {
              requiredChecks: [{ action: "files.saveAndRestart", targets: { unit: paper } }],
            });
            yield* expect(
              Effect.map(operationRunner.awaitOperation(restart), stateOf),
              "needs_attention",
            );
            const deniedToken = yield* TestAccess.refusal(
              operationRunner.recover(viewing, restart, "abandon"),
            );
            assert.strictEqual(deniedToken, "Forbidden");
            const abandonedRestart = yield* operationRunner.recover(owning, restart, "abandon");
            assert.strictEqual(abandonedRestart.state, "cancelled");
          }),
        );
      }),
    ),
  );

  it.effect("keeps locks held during abandon until worker exit and cleanup succeed", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        yield* addHelperImage;
        const failCleanup = yield* Ref.make(true);
        const writers = yield* resumed();
        const holdStep: StepDefinitions.StepHandler = {
          run: Effect.fn("hold")(function* (context) {
            yield* context.recordWriterStates([WRITER]);
            yield* context.runWorker(COPY);
          }),
          cleanup: Effect.fn("holdCleanup")(function* (context) {
            const shouldFail = yield* Ref.get(failCleanup);
            if (shouldFail) return yield* StepFailed.make({ reason: "writer still locked" });
            yield* writers.hook(context);
          }),
        };
        const steps = registry({ hold: holdStep });
        const { admin, id, paper } = yield* node0.boot(steps)(
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const operationRunner = yield* OperationRunner;
            const id = yield* submit(admin, paper, ["hold"], { autoRun: false });
            yield* operationRunner.resumeAll;
            yield* node0.started;
            return { admin, id, paper };
          }),
        );

        // Left waiting on a person with its worker still live, then abandoned while the engine is away.
        yield* TestWorker.disconnect;
        yield* node0.boot(steps)(
          Effect.gen(function* () {
            const operationRunner = yield* OperationRunner;
            const record = yield* operation(id);
            yield* TestStore.write(
              Effect.andThen(
                Journal.setStepState(id, 0, "needs_attention", 0),
                Journal.enter(
                  record,
                  { next: { _tag: "attention" }, event: "Attention" },
                  0,
                  "paused",
                ),
              ),
            );
            const blockedOffline = yield* operationRunner.recover(admin, id, "abandon");
            assert.strictEqual(blockedOffline.state, "needs_attention");
            assert.include(blockedOffline.error ?? "", "abandon could not stop worker");
            yield* expect(held, [Locks.unitLock(paper)]);

            // The engine is back: the worker goes, but the cleanup still fails, so it is not cancelled.
            yield* TestWorker.reconnect;
            const blockedCleanup = yield* operationRunner.recover(admin, id, "abandon");
            assert.strictEqual(blockedCleanup.state, "needs_attention");
            assert.include(blockedCleanup.error ?? "", "abandon cleanup failed");
            yield* expect(liveContainers, []);
            yield* expect(held, [Locks.unitLock(paper)]);

            // Once cleanup succeeds, abandoning again ends it.
            yield* Ref.set(failCleanup, false);
            const cancelled = yield* operationRunner.recover(admin, id, "abandon");
            assert.strictEqual(cancelled.state, "cancelled");
            yield* expect(held, []);
          }),
        );
        yield* expect(writers.seen, [`hold:${PAPER}->running`]);

        // Writers stopped with no hook to resume them: an abandon leaves it waiting, writers kept.
        const unhooked: StepDefinitions.StepHandler = {
          run: (context) =>
            Effect.andThen(
              context.recordWriterStates([WRITER]),
              Effect.fail(StepFailed.make({ reason: "no hook" })),
            ),
        };
        yield* node0.boot(registry({ unhooked }))(
          Effect.gen(function* () {
            const operationRunner = yield* OperationRunner;
            const unhookedId = yield* submit(admin, paper, ["unhooked"]);
            yield* expect(
              Effect.map(operationRunner.awaitOperation(unhookedId), stateOf),
              "needs_attention",
            );
            const stillBlocked = yield* operationRunner.recover(admin, unhookedId, "abandon");
            assert.strictEqual(stillBlocked.state, "needs_attention");
            assert.deepStrictEqual(stillBlocked.steps[0]?.writers, [WRITER]);
            yield* expect(held, [Locks.unitLock(paper)]);
          }),
        );
      }),
    ),
  );

  it.effect("re-drives a retried operation even when recovery races with cleanup", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        const attempts = yield* Ref.make(0);
        const inCleanup = yield* Deferred.make<void>();
        const finishCleanup = yield* Deferred.make<void>();
        const racy: StepDefinitions.StepHandler = {
          destructive: true,
          run: () =>
            Effect.flatMap(
              Ref.updateAndGet(attempts, (n) => n + 1),
              (n) =>
                n === 1 ? Effect.fail(StepFailed.make({ reason: "transient" })) : Effect.void,
            ),
          cleanup: () =>
            Effect.andThen(Deferred.succeed(inCleanup, undefined), Deferred.await(finishCleanup)),
        };
        yield* node0.boot(registry({ racy }))(
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const operationRunner = yield* OperationRunner;
            const raceId = yield* submit(admin, paper, ["racy"]);
            yield* Deferred.await(inCleanup);
            yield* operationRunner.recover(admin, raceId, "retry");
            yield* Deferred.succeed(finishCleanup, undefined);
            const completed = yield* operationRunner.awaitOperation(raceId);
            assert.strictEqual(completed.state, "done");
            yield* expect(Ref.get(attempts), 2);
          }),
        );
      }),
    ),
  );

  it.effect("checks the done steps again when a retry lands during the failed step's cleanup", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        const inCleanup = yield* Deferred.make<void>();
        const finishCleanup = yield* Deferred.make<void>();
        const runs: Array<string> = [];
        let prepared = false;
        const steps = {
          prepare: {
            run: () =>
              Effect.sync(() => {
                runs.push("prepare");
                prepared = true;
              }),
            postcondition: () =>
              prepared ? Effect.void : StepFailed.make({ reason: "what it prepared is gone" }),
          },
          use: {
            destructive: true,
            run: () =>
              Effect.suspend(() => {
                runs.push(prepared ? "use" : "use without prepare");
                return runs.length === 2 ? StepFailed.make({ reason: "transient" }) : Effect.void;
              }),
            cleanup: () =>
              Effect.andThen(Deferred.succeed(inCleanup, undefined), Deferred.await(finishCleanup)),
          },
        } satisfies Record<string, StepDefinitions.StepHandler>;
        yield* node0.boot(registry(steps))(
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const operationRunner = yield* OperationRunner;
            const id = yield* submit(admin, paper, ["prepare", "use"]);
            yield* Deferred.await(inCleanup);
            prepared = false;
            yield* operationRunner.recover(admin, id, "retry");
            yield* Deferred.succeed(finishCleanup, undefined);
            const ended = yield* operationRunner.awaitOperation(id);
            assert.strictEqual(ended.state, "done");
            assert.deepStrictEqual(runs, ["prepare", "use", "prepare", "use"]);
          }),
        );
      }),
    ),
  );

  it.effect("serializes resumeAll writer cleanup ahead of a concurrent retry", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        const events = yield* Ref.make<ReadonlyArray<string>>([]);
        const inCleanup = yield* Deferred.make<void>();
        const finishCleanup = yield* Deferred.make<void>();
        const failInitialCleanup = yield* Ref.make(true);
        const racy: StepDefinitions.StepHandler = {
          destructive: true,
          run: Effect.fn("Ops.test.racyRun")(function* (context) {
            const first = yield* Ref.get(failInitialCleanup);
            yield* context.recordWriterStates([WRITER]);
            if (first) return yield* StepFailed.make({ reason: "transient" });
            yield* Ref.update(events, (seen) => [...seen, "attempt-2"]);
          }),
          cleanup: Effect.fn("Ops.test.racyCleanup")(function* ({ reason }) {
            if (reason === "attention" && (yield* Ref.get(failInitialCleanup))) {
              return yield* StepFailed.make({ reason: "cleanup down" });
            }
            yield* Ref.update(events, (seen) => [...seen, `cleanup:${reason}:start`]);
            yield* Deferred.succeed(inCleanup, undefined);
            yield* Deferred.await(finishCleanup);
            yield* Ref.update(events, (seen) => [...seen, `cleanup:${reason}:end`]);
          }),
        };
        const { admin, id } = yield* node0.boot(registry({ racy }))(
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const operationRunner = yield* OperationRunner;
            const id = yield* submit(admin, paper, ["racy"]);
            const stopped = yield* operationRunner.awaitOperation(id);
            assert.strictEqual(stopped.state, "needs_attention");
            assert.deepStrictEqual(stopped.steps[0]?.writers, [WRITER]);
            return { admin, id };
          }),
        );
        yield* Ref.set(failInitialCleanup, false);
        yield* node0.boot(registry({ racy }))(
          Effect.gen(function* () {
            const operationRunner = yield* OperationRunner;
            const resuming = yield* Effect.forkChild(operationRunner.resumeAll);
            yield* Deferred.await(inCleanup);
            yield* operationRunner.recover(admin, id, "retry");
            yield* Deferred.succeed(finishCleanup, undefined);
            yield* Fiber.join(resuming);
            const completed = yield* operationRunner.awaitOperation(id);
            assert.strictEqual(completed.state, "done");
            yield* expect(Ref.get(events), [
              "cleanup:resume:start",
              "cleanup:resume:end",
              "attempt-2",
            ]);
          }),
        );
      }),
    ),
  );

  it.effect("clears the abandon claim when the driver fails to read SQLite", () =>
    onFlakyReads(
      registry({
        stuck: { destructive: true, run: () => StepFailed.make({ reason: "needs a decision" }) },
      }),
      (failReadAt) =>
        Effect.gen(function* () {
          const { admin, paper } = yield* scene();
          const operationRunner = yield* OperationRunner;
          const id = yield* submit(admin, paper, ["stuck"]);
          assert.strictEqual((yield* operationRunner.awaitOperation(id)).state, "needs_attention");
          // Read #1 is recover()'s lookup; read #2 is drive()'s initial journal read after commit.
          yield* failReadAt(2);
          const interrupted = yield* operationRunner.recover(admin, id, "abandon");
          assert.strictEqual(interrupted.state, "needs_attention");
          assert.deepStrictEqual(interrupted.phase, { _tag: "attention" });
          const abandoned = yield* operationRunner.recover(admin, id, "abandon");
          assert.strictEqual(abandoned.state, "cancelled");
          yield* expect(held, []);
        }),
    ),
  );

  it.effect("can retry a backup if the driver failed to read the abandon request", () =>
    onFlakyReads(
      registry({
        copy: {
          run: ({ attempt }) =>
            attempt === 1 ? WorkerUnstoppable.make({ containerId: "copy-worker" }) : Effect.void,
        },
      }),
      (failReadAt) =>
        Effect.gen(function* () {
          const { admin, paper } = yield* scene();
          const runner = yield* OperationRunner;
          const id = yield* submit(admin, paper, ["copy"], { kind: "volume.backup" });
          yield* expect(Effect.map(runner.awaitOperation(id), stateOf), "needs_attention");
          yield* failReadAt(2);
          yield* runner.recover(admin, id, "abandon");
          yield* expect(held, [Locks.unitLock(paper)]);
          yield* runner.recover(admin, id, "retry");
          yield* expect(Effect.map(runner.awaitOperation(id), stateOf), "done");
          yield* expect(held, []);
        }),
    ),
  );

  it.effect("resumes every other operation when one cannot be read back", () =>
    onFlakyReads(registry({ copy: done }), (failReadAt) =>
      Effect.gen(function* () {
        const { admin, paper, lobby } = yield* scene();
        const operationRunner = yield* OperationRunner;
        const first = yield* submit(admin, paper, ["copy"], { autoRun: false });
        // Submitted later, so resumed later.
        yield* TestClock.adjust("1 millis");
        const second = yield* submit(admin, lobby, ["copy"], { autoRun: false });
        // Read #1 lists them; read #2 is the first one's adoption.
        yield* failReadAt(2);
        yield* expect(operationRunner.resumeAll, [second]);
        yield* expect(Effect.map(operationRunner.awaitOperation(second), stateOf), "done");
        yield* expect(operationRunner.resumeAll, [first]);
        yield* expect(Effect.map(operationRunner.awaitOperation(first), stateOf), "done");
        yield* expect(held, []);
      }),
    ),
  );

  it.effect("finishes on the next boot an abandon whose destructive cleanup already started", () =>
    onNode((node0) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const handler: StepDefinitions.StepHandler = {
          destructive: true,
          run: () => StepFailed.make({ reason: "needs operator" }),
          cleanup: ({ reason }) =>
            reason === "abandon"
              ? Effect.andThen(Deferred.succeed(entered, undefined), Effect.never)
              : Effect.void,
        };
        const { id, paper } = yield* node0.boot(registry({ copy: handler }))(
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const operationRunner = yield* OperationRunner;
            const id = yield* submit(admin, paper, ["copy"]);
            yield* operationRunner.awaitOperation(id);
            yield* Effect.forkChild(operationRunner.recover(admin, id, "abandon"));
            yield* Deferred.await(entered);
            yield* expect(Effect.map(operation(id), stepStates), ["cancelled"]);
            return { id, paper };
          }),
        );
        yield* node0.boot(registry({ copy: { ...handler, cleanup: () => Effect.void } }))(
          Effect.gen(function* () {
            const operationRunner = yield* OperationRunner;
            yield* operationRunner.resumeAll;
            yield* operationRunner.resumeAll;
            const recovered = yield* operationRunner.awaitOperation(id);
            const locks = yield* held;
            assert.notInclude(locks, Locks.unitLock(paper));
            assert.strictEqual(recovered.state, "cancelled");
          }),
        );
      }),
    ),
  );
});
