import { Access, Ids, OperationSteps, Ownership } from "@alloco/contract";
import { VolumeStartLocks } from "@alloco/core/locks/VolumeStartLocks.ts";
import { ContainerId } from "@alloco/runtime/engine/EngineTypes.ts";
import * as TestWorker from "@alloco/runtime/worker/TestWorker.ts";
import { WorkerUnstoppable } from "@alloco/runtime/worker/WorkerErrors.ts";
import * as WorkerRunner from "@alloco/runtime/worker/WorkerRunner.ts";
import { assert, layer } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as TestAccess from "#access/TestAccess.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { FailpointsControl } from "#store/FailpointsControl.ts";
import * as TestStore from "#store/TestStore.ts";
import { WriteSql } from "#store/WriteSql.ts";

import * as BudgetUsage from "./BudgetUsage.ts";
import * as Holds from "./Holds.ts";
import * as Journal from "./Journal.ts";
import * as Locks from "./Locks.ts";
import { BudgetExceeded, StepFailed, StepRefused } from "./OperationErrors.ts";
import * as OperationQueries from "./OperationQueries.ts";
import * as StepDefinitions from "./StepDefinitions.ts";
import { TestOperationRunner as OperationRunner } from "./TestOperationRunner.ts";
import {
  held,
  type Node,
  onNode,
  operation,
  registry,
  scene,
  stepStates,
  submission,
  submit,
} from "./TestOps.ts";

const MiB = 1024 * 1024;
const PAPER = Ids.UnitId.make("unt_000000000000000000000paper");
const WATER = Ids.UnitId.make("unt_000000000000000000000water");
const PAUSED: Journal.WriterState = { writer: PAPER, quiesced: "paused", resumeTo: "running" };
const STOPPED: Journal.WriterState = { writer: WATER, quiesced: "stopped", resumeTo: "running" };

const COPY: StepDefinitions.StepWorkerRequest = {
  kind: "file-helper",
  image: "alloco/alloco:1",
  command: ["true"],
  user: { uid: Ownership.containerUid(1000), gid: Ownership.containerGid(1000) },
  volume: TestWorker.VOLUME,
  mounts: [{ type: "volume", name: "alloco.test.vol", target: "/v" }],
  alsoSecret: [Redacted.make("hunter2")],
};
const addWorkerImage = TestWorker.addImage(COPY.image);

const isOver = Schema.is(BudgetExceeded);

const done: StepDefinitions.StepHandler = { run: () => Effect.void };
const fails = (reason: string): StepDefinitions.StepHandler => ({
  run: () => StepFailed.make({ reason }),
});

/** Runs a worker and loses it: the step stops short, and nobody knows whether it still writes. */
const losesWorker =
  (node: Node): StepDefinitions.StepHandler["run"] =>
  (context) =>
    Effect.raceFirst(
      context.runWorker(COPY),
      Effect.flatMap(node.started, (containerId) => WorkerUnstoppable.make({ containerId })),
    );

const expect = <A, E, R>(effect: Effect.Effect<A, E, R>, expected: A, message?: string) =>
  Effect.map(effect, (actual) => assert.deepStrictEqual(actual, expected, message));

/** One boot of `node` with these steps, and the runner it has. */
const on = <A, E, R>(
  node: Node,
  steps: Readonly<Record<string, StepDefinitions.StepHandler>>,
  test: (runner: OperationRunner["Service"]) => Effect.Effect<A, E, R>,
  resumeWriters?: StepDefinitions.StepRegistry["resumeWriters"],
) => node.boot(registry(steps, resumeWriters))(Effect.flatMap(OperationRunner, test));

/** Submits an operation about `paper` that runs `tags`, and waits until nobody drives it. */
const ran = Effect.fnUntraced(function* (...tags: ReadonlyArray<string>) {
  const runner = yield* OperationRunner;
  const { admin, paper, lobby } = yield* scene();
  const id = yield* submit(admin, paper, tags);
  return { id, admin, paper, lobby, ended: yield* runner.awaitOperation(id) };
});

layer(TestStore.platform, { buildPerTest: true })("ops", (it) => {
  it.effect("runs the steps in order, publishes each change, and lets go of the locks", () =>
    onNode((node) => {
      const inputs: Array<string> = [];
      const step = (name: string) =>
        StepDefinitions.define(
          StepDefinitions.spec(name, Schema.Struct({ tag: Schema.String }), Schema.Never),
          { run: (_context, { tag }) => Effect.sync(() => void inputs.push(tag)) },
        );
      return on(node, { first: step("first"), second: step("second") }, () =>
        Effect.gen(function* () {
          const { admin, paper, ended } = yield* ran("first", "second");
          assert.strictEqual(ended.state, "done");
          assert.deepStrictEqual(inputs, ["first", "second"]);
          yield* expect(held, []);
          yield* expect(node.changes, [
            "running:waiting,waiting",
            "running:running,waiting",
            "running:done,waiting",
            "running:done,running",
            "running:done,done",
            "done:done,done",
          ]);
          yield* submit(admin, paper, ["first"], { autoRun: false });
          yield* expect(TestAccess.refusal(submit(admin, paper, ["first"])), "OperationBusy");
        }),
      );
    }),
  );

  it.effect("writes nothing of a submission that is refused inside its transaction", () =>
    onNode((node) =>
      on(node, { step: done }, () =>
        Effect.gen(function* () {
          const { admin, paper } = yield* scene();
          const refused = submit(admin, paper, ["step"], {
            beforeInsert: () => Effect.die("stale"),
          });
          assert.isTrue((yield* Effect.exit(refused))._tag === "Failure");
          yield* expect(held, []);
          yield* expect(TestAccess.select`SELECT id FROM operation`, []);
        }),
      ),
    ),
  );

  it.effect("drives an operation whose submitter is interrupted while it commits", () =>
    onNode((node) =>
      on(node, { step: done }, (runner) =>
        Effect.gen(function* () {
          const { admin, paper } = yield* scene();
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
          assert.strictEqual((yield* runner.awaitOperation(id)).state, "done");
        }),
      ),
    ),
  );

  it.effect("takes locks all or nothing, and hands them over in one commit", () =>
    onNode((node) =>
      on(node, { step: done }, () =>
        Effect.gen(function* () {
          const { admin, paper, lobby, volume } = yield* scene();
          const { commit } = yield* CommitCoordinator;
          const shared = Locks.volumeLock(volume);
          const own = [Locks.unitLock(paper), shared];
          const next = [Locks.unitLock(lobby), shared];
          const first = yield* submit(admin, paper, ["step"], { locks: own, autoRun: false });
          const second = yield* submit(admin, lobby, ["step"], { locks: [], autoRun: false });
          const take = Effect.as(Locks.acquire(second, next, 1), { result: undefined });

          const busy = yield* Effect.flip(commit(take));
          assert.deepInclude(busy, { _tag: "OperationBusy", locks: [shared], operations: [first] });
          yield* expect(held, own);
          const handOver = Effect.andThen(Holds.release(first, 1), take);
          yield* Effect.exit(commit(Effect.andThen(handOver, Effect.die("refused after"))));
          yield* expect(held, own);
          yield* commit(handOver);
          yield* expect(held, next);
        }),
      ),
    ),
  );

  it.effect("takes a volume's lock only outside a start's check and container start", () =>
    onNode((node) =>
      on(node, { step: done }, () =>
        Effect.gen(function* () {
          const { admin, paper, volume } = yield* scene();
          const startLocks = yield* VolumeStartLocks;
          const inside = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const starting = yield* startLocks
            .withVolumes(
              [volume],
              Effect.andThen(Deferred.succeed(inside, undefined), Deferred.await(release)),
            )
            .pipe(Effect.forkChild);
          yield* Deferred.await(inside);
          const submitted = yield* submit(admin, paper, ["step"], {
            locks: [Locks.volumeLock(volume)],
            autoRun: false,
          }).pipe(Effect.forkChild({ startImmediately: true }));
          // SQLite answers at once: were it not waiting, the submit would commit in these turns.
          yield* Effect.yieldNow.pipe(Effect.repeat({ times: 200 }));
          yield* expect(held, []);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(starting);
          yield* Fiber.join(submitted);
          yield* expect(held, [Locks.volumeLock(volume)]);
        }),
      ),
    ),
  );

  it.effect("admits a unit beside the ones that run or that an operation holds, each once", () =>
    onNode((node) =>
      on(node, { step: done }, () =>
        Effect.gen(function* () {
          const { admin, org, paper, lobby } = yield* scene();
          const { commit } = yield* CommitCoordinator;
          const limits = (cpuMillis: number) => ({ cpuMillis, memoryMiB: 4096, pidsLimit: 512 });
          const setState = (unit: Ids.UnitId, state: string) =>
            TestStore.write(
              WriteSql.use(
                (sql) => sql`
                  UPDATE unit SET observed_state = ${state},
                    limits_json = json_set(limits_json, '$.cpuMillis', 6000, '$.memoryMiB', 4096)
                  WHERE id = ${unit}
                `,
              ),
            );
          const admits = <E>(admitted: Effect.Effect<void, E, Effect.Services<typeof work>>) =>
            commit(Effect.as(admitted, { result: null })).pipe(
              Effect.catchIf(isOver, ({ resource, available }) =>
                Effect.succeed({ resource, available }),
              ),
            );
          const work = BudgetUsage.admitWork(org, { cpuMillis: 0, memoryBytes: 4097 * MiB });
          // 8000m and 8 GiB in all.
          const short = { resource: "cpu", available: 2000 } as const;
          yield* setState(paper, "running");
          yield* submit(admin, paper, ["step"], { autoRun: false });
          yield* expect(admits(BudgetUsage.admitUnit(lobby, limits(2001))), short);
          yield* expect(admits(BudgetUsage.admitUnit(lobby, limits(2000))), null);
          yield* setState(paper, "stopped");
          yield* expect(admits(BudgetUsage.admitUnit(lobby, limits(2001))), short, "still held");
          yield* expect(admits(work), { resource: "memory", available: 4096 * MiB });

          yield* setState(lobby, "running");
          yield* expect(admits(BudgetUsage.admitGrowth(lobby, limits(5000), limits(6000))), null);
          yield* expect(
            admits(BudgetUsage.admitGrowth(lobby, limits(6001), limits(6000))),
            short,
            "over its budget it may shrink, not grow",
          );
        }),
      ),
    ),
  );

  it.effect("ends a failure before anything destructive by itself, with what its worker said", () =>
    onNode((node) => {
      const cleaned: Array<string> = [];
      const restored: Array<Ids.UnitId> = [];
      const steps: Record<string, StepDefinitions.StepHandler> = {
        quiesce: { run: (context) => context.recordWriterStates([PAUSED]) },
        copy: {
          run: (context) => context.runWorker(COPY),
          cleanup: ({ reason }) => Effect.sync(() => void cleaned.push(reason)),
        },
        replace: { destructive: true, run: () => Effect.die("never") },
      };
      return on(
        node,
        steps,
        (runner) =>
          Effect.gen(function* () {
            yield* addWorkerImage;
            const { admin, paper } = yield* scene();
            const id = yield* submit(admin, paper, ["quiesce", "copy", "replace"]);
            const worker = yield* node.started;
            yield* TestWorker.print(worker, "refused password=hunter2\n");
            yield* TestWorker.exit(worker, 1);
            const failed = yield* runner.awaitOperation(id);
            assert.strictEqual(failed.state, "failed");
            assert.match(failed.error ?? "", /exit code 1/u);
            assert.deepStrictEqual(stepStates(failed), ["done", "failed", "cancelled"]);
            assert.deepStrictEqual([cleaned, restored], [["abandon"], [PAPER]]);
            yield* expect(held, []);
            yield* expect(TestWorker.live, []);
            const { value } = yield* OperationQueries.log(admin, id, undefined);
            assert.deepStrictEqual(
              value.entries.map(({ output }) => output),
              ["refused password=[alloco_secret]\n"],
            );
            const journal =
              yield* TestAccess.select`SELECT 1 FROM operation_step WHERE checkpoint_json LIKE '%hunter2%'`;
            assert.isEmpty(journal);
            yield* expect(
              TestAccess.refusal(runner.recover(admin, id, "retry")),
              "OperationNotRecoverable",
            );
            const changes = yield* node.changes;
            assert.isFalse(changes.some((change) => change.startsWith("needs_attention")));
          }),
        ({ writers }) => Effect.sync(() => void restored.push(...writers.map((w) => w.writer))),
      );
    }),
  );

  it.effect("waits for a person once a destructive step started, and goes on from there", () =>
    onNode((node) => {
      let replaced = 0;
      const steps: Record<string, StepDefinitions.StepHandler> = {
        replace: { destructive: true, run: () => Effect.sync(() => void (replaced += 1)) },
        start: {
          run: ({ attempt }) =>
            attempt === 1 ? StepFailed.make({ reason: "not yet" }) : Effect.void,
        },
      };
      return on(node, steps, (runner) =>
        Effect.gen(function* () {
          const { id, admin, paper, ended } = yield* ran("replace", "start");
          assert.deepInclude(ended, { state: "needs_attention", error: "not yet" });
          assert.deepStrictEqual(stepStates(ended), ["done", "needs_attention"]);
          yield* expect(held, [Locks.unitLock(paper)]);
          yield* runner.recover(admin, id, "retry");
          assert.strictEqual((yield* runner.awaitOperation(id)).state, "done");
          assert.strictEqual(replaced, 1, "a done step does not run again");
          yield* expect(held, []);
        }),
      );
    }),
  );

  it.effect("leaves a refusal whose cleanup fails to an abandon or the next resume", () =>
    onNode((node) => {
      let offline = true;
      const steps: Record<string, StepDefinitions.StepHandler> = {
        copy: {
          destructive: true,
          run: () => StepRefused.make({ reason: "it can never pass" }),
          cleanup: () => (offline ? StepFailed.make({ reason: "offline" }) : Effect.void),
        },
      };
      return on(node, steps, (runner) =>
        Effect.gen(function* () {
          const { id, admin, paper, ended } = yield* ran("copy");
          assert.strictEqual(ended.state, "needs_attention");
          assert.strictEqual(
            ended.error,
            "it can never pass\nabandon cleanup failed for step copy",
          );
          yield* expect(
            TestAccess.refusal(runner.recover(admin, id, "retry")),
            "OperationNotRecoverable",
          );
          const abandoned = yield* runner.recover(admin, id, "abandon");
          assert.strictEqual(abandoned.state, "needs_attention", "still offline");
          yield* expect(held, [Locks.unitLock(paper)]);
          offline = false;
          yield* expect(runner.resumeAll, [id]);
          const failed = yield* runner.awaitOperation(id);
          assert.deepInclude(failed, { state: "failed", error: "it can never pass" });
          yield* expect(held, []);
        }),
      );
    }),
  );

  it.effect("picks a started worker back up after a restart instead of starting another", () =>
    onNode((node) =>
      Effect.gen(function* () {
        yield* addWorkerImage;
        const steps = { copy: { run: (context) => context.runWorker(COPY) } } satisfies Record<
          string,
          StepDefinitions.StepHandler
        >;
        const { id, worker } = yield* on(node, steps, (runner) =>
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const id = yield* submit(admin, paper, ["copy"]);
            const worker = yield* node.started;
            yield* expect(runner.resumeAll, [], "it is driven already");
            return { id, worker };
          }),
        );
        yield* TestWorker.exit(worker, 0);
        yield* on(node, steps, (runner) =>
          Effect.gen(function* () {
            yield* expect(runner.resumeAll, [id]);
            assert.strictEqual((yield* runner.awaitOperation(id)).state, "done");
          }),
        );
        yield* expect(TestWorker.created, [worker]);
        yield* expect(TestWorker.live, []);
      }),
    ),
  );

  it.effect("goes on with the worker that an attempt made but could not record", () =>
    onNode((node) =>
      Effect.gen(function* () {
        yield* addWorkerImage;
        const made = yield* Deferred.make<string>();
        const again: Array<string> = [];
        const makes = (
          workers: WorkerRunner.WorkerRunner["Service"],
        ): StepDefinitions.StepHandler => ({
          run: ({ operationId, stepIdx }) =>
            workers.create({ ...COPY, operationId, stepIdx }).pipe(
              Effect.flatMap((worker) => Deferred.succeed(made, worker)),
              Effect.andThen(Effect.never),
            ),
        });
        const steps: Record<string, StepDefinitions.StepHandler> = {};
        const id = yield* on(node, steps, () =>
          Effect.gen(function* () {
            const runner = yield* WorkerRunner.WorkerRunner;
            steps["copy"] = makes(runner);
            const { admin, paper } = yield* scene();
            const id = yield* submit(admin, paper, ["copy"]);
            yield* Deferred.await(made);
            return id;
          }),
        );
        const worker = yield* Deferred.await(made);
        const resumes: StepDefinitions.StepHandler = {
          run: (context) =>
            context.createWorker(COPY).pipe(
              Effect.map((found) => void again.push(found)),
              Effect.andThen(context.runWorker(COPY)),
            ),
        };
        yield* on(node, { copy: resumes }, (runner) =>
          Effect.gen(function* () {
            yield* expect(runner.resumeAll, [id]);
            yield* expect(node.started, ContainerId.make(worker));
            yield* TestWorker.exit(ContainerId.make(worker), 0);
            assert.strictEqual((yield* runner.awaitOperation(id)).state, "done");
          }),
        );
        assert.deepStrictEqual(again, [worker]);
      }),
    ),
  );

  it.effect("removes the worker an attempt left before the step runs again", () =>
    onNode((node) => {
      const steps: Record<string, StepDefinitions.StepHandler> = {
        copy: {
          destructive: true,
          run: (context) =>
            context.attempt === 1
              ? StepFailed.make({ reason: "lost" })
              : Effect.asVoid(context.runWorker(COPY)),
        },
      };
      return on(node, steps, (runner) =>
        Effect.gen(function* () {
          yield* addWorkerImage;
          const { id, admin } = yield* ran("copy");
          const workers = yield* WorkerRunner.WorkerRunner;
          const left = yield* workers.create({ ...COPY, operationId: id, stepIdx: 0 });
          yield* workers.start(left);
          yield* expect(node.started, left);
          yield* TestWorker.exit(left, 1);
          yield* runner.recover(admin, id, "retry");
          const fresh = yield* node.started;
          assert.notStrictEqual(fresh, left);
          yield* TestWorker.exit(fresh, 0);
          assert.strictEqual((yield* runner.awaitOperation(id)).state, "done");
          yield* expect(TestWorker.live, []);
        }),
      );
    }),
  );

  it.effect("holds everything, and retries nothing, while a worker could still write", () => {
    let stuck = false;
    return onNode(
      (node) => {
        const cleaned: Array<string> = [];
        const steps: Record<string, StepDefinitions.StepHandler> = {
          copy: {
            run: losesWorker(node),
            cleanup: ({ reason }) => Effect.sync(() => void cleaned.push(reason)),
          },
        };
        return on(node, steps, (runner) =>
          Effect.gen(function* () {
            yield* addWorkerImage;
            const { id, admin, paper, ended } = yield* ran("copy");
            assert.strictEqual(ended.state, "needs_attention");
            stuck = true;
            for (const decision of ["retry", "abandon"] as const) {
              const deciding = yield* Effect.forkChild(runner.recover(admin, id, decision));
              yield* TestClock.adjust("1 minute");
              yield* Fiber.join(deciding);
              const refused = yield* runner.awaitOperation(id);
              assert.strictEqual(refused.state, "needs_attention", decision);
              assert.include(refused.error ?? "", `${decision} could not stop worker`);
              yield* expect(held, [Locks.unitLock(paper)]);
            }
            stuck = false;
            yield* TestWorker.disconnect;
            const away = yield* runner.recover(admin, id, "abandon");
            assert.strictEqual(away.state, "needs_attention", "the engine is away");
            yield* TestWorker.reconnect;
            const abandoned = yield* runner.recover(admin, id, "abandon");
            assert.strictEqual(abandoned.state, "cancelled");
            assert.deepStrictEqual(cleaned, ["attention", "attention", "abandon"]);
            yield* expect(TestWorker.live, []);
            yield* expect(held, []);
          }),
        );
      },
      () => stuck,
    );
  });

  it.effect("thaws paused servers, and starts stopped ones once every worker is gone", () =>
    onNode((node) =>
      Effect.gen(function* () {
        yield* addWorkerImage;
        const restored: Array<Ids.UnitId> = [];
        const hook: StepDefinitions.StepRegistry["resumeWriters"] = ({ writers }) =>
          Effect.sync(() => void restored.push(...writers.map((writer) => writer.writer)));
        const steps: Record<string, StepDefinitions.StepHandler> = {
          stop: { run: (context) => context.recordWriterStates([PAUSED, STOPPED]) },
          copy: { run: losesWorker(node) },
        };
        const { id } = yield* on(node, steps, () => ran("stop", "copy"), hook);
        // The next build lacks the step that stopped them, and still puts them back.
        yield* on(
          node,
          { copy: steps["copy"] ?? done },
          (runner) =>
            Effect.gen(function* () {
              yield* runner.resumeAll;
              yield* runner.resumeAll;
              assert.deepStrictEqual(restored, [PAPER]);
              const waiting = yield* operation(id);
              assert.deepStrictEqual(waiting.steps[0]?.writers, [STOPPED]);
              const [worker] = yield* TestWorker.created;
              if (worker !== undefined) yield* TestWorker.vanish(worker);
              yield* runner.resumeAll;
              assert.deepStrictEqual(restored, [PAPER, WATER]);
            }),
          hook,
        );
      }),
    ),
  );

  it.effect("stops on a step or a checkpoint that this build does not know", () =>
    onNode((node) =>
      Effect.gen(function* () {
        const copied = (state: Schema.Codec<unknown, unknown>, run: Effect.Effect<void>) =>
          StepDefinitions.define(StepDefinitions.spec("copied", Schema.Unknown, state), {
            destructive: true,
            run: (_context, _input, checkpoint) =>
              checkpoint.read.pipe(Effect.andThen(checkpoint.write("half")), Effect.andThen(run)),
          });
        const reached = yield* Deferred.make<void>();
        const old = copied(
          Schema.String,
          Effect.andThen(Deferred.succeed(reached, undefined), Effect.never),
        );
        const { id, admin } = yield* on(node, { copied: old }, () =>
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const id = yield* submit(admin, paper, ["copied"]);
            yield* Deferred.await(reached);
            return { id, admin };
          }),
        );
        const stopsWith = (
          steps: Record<string, StepDefinitions.StepHandler>,
          decide: (runner: OperationRunner["Service"]) => Effect.Effect<unknown>,
          error: string,
        ) =>
          on(node, steps, (runner) =>
            Effect.gen(function* () {
              yield* decide(runner);
              const stopped = yield* runner.awaitOperation(id);
              assert.strictEqual(stopped.state, "needs_attention");
              assert.include(stopped.error ?? "", error);
              assert.strictEqual((yield* held).length, 1);
            }),
          );
        const newer = { copied: copied(Schema.Int, Effect.die("never")) };
        yield* stopsWith(
          newer,
          (runner) => Effect.orDie(runner.resumeAll),
          "Cannot read saved step progress",
        );
        yield* stopsWith(
          {},
          (runner) => Effect.orDie(runner.recover(admin, id, "retry")),
          "no handler for step copied",
        );
      }),
    ),
  );

  it.effect("fails a step that dies or throws, instead of leaving it running", () =>
    onNode((node) => {
      const steps: Record<string, StepDefinitions.StepHandler> = {
        dies: { run: () => Effect.die("boom") },
        throws: {
          run: () => {
            throw new Error("boom");
          },
          cleanup: () => {
            throw new Error("while cleaning up");
          },
        },
      };
      return on(node, steps, (runner) =>
        Effect.gen(function* () {
          const { admin, lobby, ended } = yield* ran("dies");
          assert.deepInclude(ended, { state: "failed", error: "step dies died: boom" });
          const throwing = yield* submit(admin, lobby, ["throws"]);
          const stuck = yield* runner.awaitOperation(throwing);
          assert.strictEqual(stuck.state, "needs_attention");
          assert.include(stuck.error ?? "", "step throws died: boom");
          yield* expect(held, [Locks.unitLock(lobby)]);
        }),
      );
    }),
  );

  it.effect("lets shutdown win over a step that dies on its way out", () =>
    onNode((node) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const dying: StepDefinitions.StepHandler = {
          run: () =>
            Effect.andThen(Deferred.succeed(entered, undefined), Effect.never).pipe(
              Effect.onInterrupt(() => Effect.die("on the way out")),
            ),
        };
        const id = yield* on(node, { step: dying }, () =>
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const id = yield* submit(admin, paper, ["step"]);
            yield* Deferred.await(entered);
            return id;
          }),
        );
        yield* on(node, { step: done }, (runner) =>
          Effect.gen(function* () {
            const left = yield* operation(id);
            assert.deepInclude(left, { state: "running", error: null });
            yield* expect(runner.resumeAll, [id]);
            assert.strictEqual((yield* runner.awaitOperation(id)).state, "done");
          }),
        );
      }),
    ),
  );

  it.effect("asks for the submitter's rights again to retry or abandon, and files who did", () =>
    onNode((node) =>
      on(node, { broken: { ...fails("password=hunter2"), destructive: true } }, (runner) =>
        Effect.gen(function* () {
          const { admin, games, paper } = yield* scene();
          const inGames = Access.projectScope(games);
          const { principal: operator, person } = yield* TestAccess.join(
            admin,
            "otto",
            inGames,
            Access.OPERATOR_ROLE_ID,
          );
          const viewing = yield* TestAccess.agent(admin, [
            { scope: inGames, roleId: Access.VIEWER_ROLE_ID },
          ]);
          const deletion = yield* runner.submit(
            admin,
            "unit.delete",
            { unit: paper },
            submission(paper, ["broken"], { locks: [] }),
          );
          const restart = yield* submit(admin, paper, ["broken"], { locks: [] });
          const added = yield* submit(admin, paper, ["broken"], {
            locks: [],
            requiredChecks: [{ action: "unit.delete", targets: { unit: paper } }],
          });
          for (const id of [deletion, restart, added]) yield* runner.awaitOperation(id);
          for (const [who, id] of [
            [operator, deletion],
            [operator, added],
            [viewing, restart],
          ] as const) {
            yield* expect(TestAccess.refusal(runner.recover(who, id, "abandon")), "Forbidden");
          }
          yield* runner.recover(operator, restart, "abandon");
          const filed = yield* TestAccess.select`
            SELECT actor, operation_id, unit_id, detail_json FROM history_entry
            WHERE verb = 'operation.recovered'
          `;
          assert.deepStrictEqual(filed, [
            [
              `person:${person.id}`,
              restart,
              paper,
              '{"decision":"abandon","step":0,"tag":"broken"}',
            ],
          ]);
        }),
      ),
    ),
  );

  it.effect("holds a step's commits back while the disk is full", () =>
    onNode((node) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const slow: StepDefinitions.StepHandler = {
          run: () => Effect.andThen(Deferred.succeed(entered, undefined), Effect.sleep("1 second")),
        };
        yield* on(node, { slow }, (runner) =>
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const failpoints = yield* FailpointsControl;
            const id = yield* submit(admin, paper, ["slow"]);
            yield* Deferred.await(entered);
            yield* failpoints.arm("sqliteFull", 2);
            const finishing = yield* Effect.forkChild(runner.awaitOperation(id));
            yield* TestClock.adjust("1599 millis");
            yield* expect(Effect.map(operation(id), stepStates), ["running"]);
            yield* TestClock.adjust("1 millis");
            assert.strictEqual((yield* Fiber.join(finishing)).state, "done");
          }),
        );
      }),
    ),
  );

  it.effect("runs a retry that lands during the failed step's cleanup", () =>
    onNode((node) =>
      Effect.gen(function* () {
        const cleaning = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const racy: StepDefinitions.StepHandler = {
          destructive: true,
          run: ({ attempt }) =>
            attempt === 1 ? StepFailed.make({ reason: "transient" }) : Effect.void,
          cleanup: () =>
            Effect.andThen(Deferred.succeed(cleaning, undefined), Deferred.await(finish)),
        };
        yield* on(node, { racy }, (runner) =>
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const id = yield* submit(admin, paper, ["racy"]);
            yield* Deferred.await(cleaning);
            yield* runner.recover(admin, id, "retry");
            yield* Deferred.succeed(finish, undefined);
            assert.strictEqual((yield* runner.awaitOperation(id)).state, "done");
          }),
        );
      }),
    ),
  );

  it.effect("leaves an operation whose driver fails to a person, and drives the others", () =>
    onNode((node) =>
      on(node, { step: done }, (runner) =>
        Effect.gen(function* () {
          const { admin, paper, lobby } = yield* scene();
          const failpoints = yield* FailpointsControl;
          const first = yield* submit(admin, paper, ["step"], { autoRun: false });
          yield* TestClock.adjust("1 millis");
          const second = yield* submit(admin, lobby, ["step"], { autoRun: false });
          yield* failpoints.arm("beforeCommit");
          yield* expect(runner.resumeAll, [first, second]);
          const stopped = yield* runner.awaitOperation(first);
          assert.strictEqual(stopped.state, "needs_attention");
          assert.include(stopped.error ?? "", "the operation's driver failed");
          assert.strictEqual((yield* runner.awaitOperation(second)).state, "done");
          yield* expect(held, [Locks.unitLock(paper)]);
          yield* runner.recover(admin, first, "retry");
          assert.strictEqual((yield* runner.awaitOperation(first)).state, "done");
        }),
      ),
    ),
  );

  it.effect("leaves an abandon whose driver fails to a person too", () =>
    onNode((node) => {
      let breakNextCommit: Effect.Effect<void> = Effect.void;
      const steps: Record<string, StepDefinitions.StepHandler> = {
        broken: {
          ...fails("offline"),
          destructive: true,
          cleanup: () => Effect.suspend(() => breakNextCommit),
        },
      };
      return on(node, steps, (runner) =>
        Effect.gen(function* () {
          const { id, admin, paper } = yield* ran("broken");
          breakNextCommit = (yield* FailpointsControl).arm("beforeCommit");
          const stopped = yield* runner.recover(admin, id, "abandon");
          assert.strictEqual(stopped.state, "needs_attention");
          assert.include(stopped.error ?? "", "the operation's driver failed");
          yield* expect(held, [Locks.unitLock(paper)]);
          breakNextCommit = Effect.void;
          assert.strictEqual((yield* runner.recover(admin, id, "abandon")).state, "cancelled");
          yield* expect(held, []);
        }),
      );
    }),
  );

  it.effect("rolls back a safety copy that would let go of the restore's locks", () =>
    onNode((node) => {
      const copy = OperationSteps.BACKUP.copy;
      const early: StepDefinitions.StepHandler = {
        destructive: true,
        run: (_context, state) =>
          state.commit(
            Effect.succeed({
              result: undefined,
              checkpoint: { phase: "copied" },
              releasesLocks: true,
            }),
          ),
      };
      return on(node, { [copy]: early }, (runner) =>
        Effect.gen(function* () {
          const { admin, paper } = yield* scene();
          const id = yield* submit(admin, paper, [copy], { kind: "volume.restore" });
          const blocked = yield* runner.awaitOperation(id);
          assert.strictEqual(blocked.state, "needs_attention");
          assert.isUndefined(blocked.steps[0]?.checkpoint.state);
          yield* expect(held, [Locks.unitLock(paper)]);
        }),
      );
    }),
  );

  it.effect("lets a retry wait for the servers a resume still brings back", () =>
    onNode((node) =>
      Effect.gen(function* () {
        const seen: Array<string> = [];
        const cleaning = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const steps: Record<string, StepDefinitions.StepHandler> = {
          copy: {
            destructive: true,
            run: (context) =>
              context.attempt === 1
                ? Effect.andThen(
                    context.recordWriterStates([PAUSED]),
                    StepFailed.make({ reason: "offline" }),
                  )
                : Effect.sync(() => void seen.push("ran again")),
            cleanup: ({ reason }) =>
              reason === "resume"
                ? Deferred.succeed(cleaning, undefined).pipe(
                    Effect.andThen(Deferred.await(finish)),
                    Effect.andThen(Effect.sync(() => void seen.push("resumed"))),
                  )
                : StepFailed.make({ reason: "offline" }),
          },
        };
        const { id, admin } = yield* on(node, steps, () => ran("copy"));
        yield* on(node, steps, (runner) =>
          Effect.gen(function* () {
            const resuming = yield* Effect.forkChild(runner.resumeAll);
            yield* Deferred.await(cleaning);
            yield* runner.recover(admin, id, "retry");
            yield* Effect.repeat(Effect.yieldNow, { times: 200 });
            assert.deepStrictEqual(seen, []);
            yield* Deferred.succeed(finish, undefined);
            yield* Fiber.join(resuming);
            assert.strictEqual((yield* runner.awaitOperation(id)).state, "done");
          }),
        );
        assert.deepStrictEqual(seen, ["resumed", "ran again"]);
      }),
    ),
  );

  it.effect("resumes the others when one cannot be read", () =>
    onNode((node) =>
      on(node, { step: done }, (runner) =>
        Effect.gen(function* () {
          const { admin, paper, lobby } = yield* scene();
          const broken = yield* submit(admin, paper, ["step"], { autoRun: false });
          yield* TestClock.adjust("1 millis");
          const other = yield* submit(admin, lobby, ["step"], { autoRun: false });
          yield* TestStore.write(
            WriteSql.use((sql) => sql`UPDATE operation SET input_json = '[]' WHERE id = ${broken}`),
          );
          yield* expect(runner.resumeAll, [other]);
          assert.strictEqual((yield* runner.awaitOperation(other)).state, "done");
        }),
      ),
    ),
  );

  it.effect("leaves what alloco started by itself to those who run the node", () =>
    onNode((node) =>
      on(node, { broken: { ...fails("offline"), destructive: true } }, (runner) =>
        Effect.gen(function* () {
          const { admin, org, paper } = yield* scene();
          const { principal: owner } = yield* TestAccess.join(
            admin,
            "otto",
            Access.orgScope(org),
            Access.OWNER_ROLE_ID,
          );
          const id = yield* runner.submitSystem(
            "a test",
            "credential.used",
            {},
            submission(paper, ["broken"]),
          );
          yield* runner.awaitOperation(id);
          yield* expect(TestAccess.refusal(runner.recover(owner, id, "abandon")), "Forbidden");
          assert.strictEqual((yield* runner.recover(admin, id, "abandon")).state, "cancelled");
        }),
      ),
    ),
  );

  it.effect("names the safety backups of a server's change that failed", () =>
    onNode((node) => {
      const store = OperationSteps.BACKUP.store;
      return on(node, { [store]: done, change: fails("it does not start") }, (runner) =>
        Effect.gen(function* () {
          const { admin, paper } = yield* scene();
          const backupId = yield* Ids.make("bak");
          const id = yield* submit(admin, paper, [], {
            kind: "unit.recipe",
            steps: [
              { tag: store, input: { kind: "safety", backupId } },
              { tag: "change", input: null },
            ],
          });
          const failed = yield* runner.awaitOperation(id);
          assert.strictEqual(failed.error, `it does not start\nSafety backups: ${backupId}.`);
        }),
      );
    }),
  );

  it.effect("tries a full disk again at least every 30 seconds", () =>
    onNode((node) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const slow: StepDefinitions.StepHandler = {
          run: () => Effect.andThen(Deferred.succeed(entered, undefined), Effect.sleep("1 second")),
        };
        yield* on(node, { slow }, (runner) =>
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const id = yield* submit(admin, paper, ["slow"]);
            yield* Deferred.await(entered);
            yield* (yield* FailpointsControl).arm("sqliteFull", 11);
            const finishing = yield* Effect.forkChild(runner.awaitOperation(id));
            // Eight waits from 200 ms up to 25.6 s, then three of 30 s.
            yield* TestClock.adjust("1 second");
            yield* TestClock.adjust("51 seconds");
            yield* TestClock.adjust("90 seconds");
            assert.strictEqual((yield* Fiber.join(finishing)).state, "done");
          }),
        );
      }),
    ),
  );

  it.effect("lets go of no server that nothing can bring back", () =>
    onNode((node) => {
      const steps: Record<string, StepDefinitions.StepHandler> = {
        quiesce: {
          run: (context) =>
            Effect.andThen(
              context.recordWriterStates([PAUSED]),
              StepFailed.make({ reason: "offline" }),
            ),
        },
      };
      return on(node, steps, () =>
        Effect.gen(function* () {
          const { paper, ended } = yield* ran("quiesce");
          assert.strictEqual(ended.state, "needs_attention");
          assert.deepStrictEqual(ended.steps[0]?.writers, [PAUSED]);
          yield* expect(held, [Locks.unitLock(paper)]);
        }),
      );
    }),
  );

  it.effect("counts a done step that this build does not know as destructive", () =>
    onNode((node) =>
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>();
        const old: Record<string, StepDefinitions.StepHandler> = {
          replace: { ...done, destructive: true },
          start: {
            run: () => Effect.andThen(Deferred.succeed(reached, undefined), Effect.never),
          },
        };
        const { id, paper } = yield* on(node, old, () =>
          Effect.gen(function* () {
            const { admin, paper } = yield* scene();
            const id = yield* submit(admin, paper, ["replace", "start"]);
            yield* Deferred.await(reached);
            return { id, paper };
          }),
        );
        yield* on(node, { start: fails("offline") }, (runner) =>
          Effect.gen(function* () {
            yield* expect(runner.resumeAll, [id]);
            assert.strictEqual((yield* runner.awaitOperation(id)).state, "needs_attention");
            yield* expect(held, [Locks.unitLock(paper)]);
          }),
        );
      }),
    ),
  );
});
