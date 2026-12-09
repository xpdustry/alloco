import { Access, type Events, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import { SqlClient, type SqlError } from "effect/sql";

import * as AccessLayer from "#access/AccessLayer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as TestAccess from "#access/TestAccess.ts";
import * as EventBus from "#events/EventBus.ts";
import * as VolumeStartLocksLayer from "#locks/VolumeStartLocks.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import * as KeyRing from "#store/KeyRing.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as TestStore from "#store/TestStore.ts";
import * as TestWorker from "#worker/TestWorker.ts";
import * as WorkerRunner from "#worker/WorkerRunner.ts";

import * as Alerts from "./Alerts.ts";
import * as BudgetUsage from "./BudgetUsage.ts";
import * as Journal from "./Journal.ts";
import * as Locks from "./Locks.ts";
import * as OperationQueriesLayer from "./OperationQueries.ts";
import { OperationRunner, type Submission } from "./OperationRunner.ts";
import * as OperationRunnerLayer from "./OperationRunner.ts";
import type * as Steps from "./Steps.ts";
import type * as TestCrash from "./TestCrash.ts";

const MiB = 1024 * 1024;

/** Test worker layer backed by `FakeEngine` where every started worker immediately exits 0. */
export const workers = Layer.unwrap(
  Effect.map(Queue.unbounded<WorkerRunner.WorkerResult["containerId"]>(), (starts) =>
    Layer.effectDiscard(
      Queue.take(starts).pipe(Effect.flatMap(TestWorker.finish), Effect.forever, Effect.forkScoped),
    ).pipe(Layer.provideMerge(TestWorker.layer(starts))),
  ),
);

export const scriptedWorkers = TestWorker.scripted;

export const workersOn = WorkerRunner.layer;

export const operationRunner = <E, R>(registry: Effect.Effect<Steps.StepRegistry, E, R>) =>
  Layer.unwrap(Effect.map(registry, OperationRunnerLayer.layer));

export const budgetHolds = ReadDb.use((readDb) => readDb.read(BudgetUsage.holds())).pipe(
  Effect.map(Arr.map((hold) => [hold.unitId, hold.cpuMillis, hold.memoryMiB] as const)),
);

export const heldCpu = (unit: Ids.UnitId) =>
  ReadDb.use((readDb) => readDb.read(BudgetUsage.holds())).pipe(
    Effect.map((all) => all.find((hold) => hold.unitId === unit)?.cpuMillis),
  );

const runtime = (
  directory: string,
  onEvents: (events: ReadonlyArray<Events.SequencedEvent>) => Effect.Effect<void>,
  stepRegistry: Steps.StepRegistry,
  crash: TestCrash.Crash | undefined,
) =>
  Layer.mergeAll(OperationRunnerLayer.layer(stepRegistry), OperationQueriesLayer.layer).pipe(
    Layer.provideMerge(AccessLayer.layer({ passwordHash: TestAccess.CHEAP_PASSWORD_HASH })),
    Layer.provideMerge(KeyRing.layer({ path: TestStore.keyFile(directory) })),
    Layer.provideMerge(
      crash === undefined
        ? Layer.empty
        : Layer.effect(
            CommitCoordinator,
            Effect.map(CommitCoordinator, (commits) => crash.wrap("commit", commits)),
          ),
    ),
    Layer.provideMerge(TestStore.database(directory, TestStore.recording(onEvents))),
    Layer.provideMerge(EventBus.layer()),
    Layer.provideMerge(VolumeStartLocksLayer.layer),
  );

/** One data directory booted as many times as a test restarts alloco; the engine stays up between. */
const node = Effect.fn("TestOps.node")(function* () {
  const directory = yield* TestStore.dataDir;
  const changes = yield* Ref.make<ReadonlyArray<string>>([]);
  const starts = yield* Queue.unbounded<WorkerRunner.WorkerResult["containerId"]>();
  const record = (batch: ReadonlyArray<Events.SequencedEvent>) =>
    Ref.update(changes, (all) => [
      ...all,
      ...Arr.flatMap(batch, ({ draft }) =>
        draft.type === "operation.changed"
          ? [
              `${draft.data.state}:${Arr.join(
                Arr.map(draft.data.steps, (step) => step.state),
                ",",
              )}`,
            ]
          : [],
      ),
    ]);
  /** One boot of alloco; with `crash`, every commit it makes is counted, and it may die at one. */
  const boot =
    (stepRegistry: Steps.StepRegistry, crash?: TestCrash.Crash) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(TestStore.boot(runtime(directory, record, stepRegistry, crash)));
  return { boot, changes: Ref.get(changes), started: Queue.take(starts), starts };
});

export type Node = Effect.Success<ReturnType<typeof node>>;

/** Runs `test` on a fresh node whose engine stays up across every boot the test makes. */
export const onNode = Effect.fn("TestOps.onNode")(function* <A, E, R>(
  test: (node: Node) => Effect.Effect<A, E, R>,
  survives?: Parameters<typeof TestWorker.layer>[1],
) {
  const fresh = yield* node();
  const engine = yield* Layer.build(TestWorker.layer(fresh.starts, survives));
  return yield* Effect.provideContext(
    Effect.andThen(TestWorker.engineVolume("alloco.test.vol"), test(fresh)),
    engine,
  );
});

export const registry = (
  steps: Readonly<Record<string, Steps.StepHandler>>,
  resumeWriters?: Steps.StepRegistry["resumeWriters"],
): Steps.StepRegistry => (resumeWriters === undefined ? { steps } : { steps, resumeWriters });

export const write = Effect.fn("TestOps.write")(function* (
  statement: Effect.Effect<unknown, SqlError.SqlError, SqlClient.SqlClient>,
) {
  const commits = yield* CommitCoordinator;
  yield* commits.commit(Effect.as(statement, { result: undefined }));
});

/** Raises a warning about `subject` on `scope`, as a pass or a step would, and names the alert. */
export const alerted = Effect.fn("TestOps.alerted")(function* (
  scope: Alerts.Raised["scope"],
  subject: string,
  at = 0,
  kind: Alerts.Raised["kind"] = "dependency_ready_timeout",
) {
  const commits = yield* CommitCoordinator;
  return yield* commits.commit(
    Effect.map(
      Alerts.raise({
        kind,
        severity: "warning",
        scope,
        subject,
        summary: "Started without waiting any longer.",
        detail: { dependencies: 1 },
        at,
      }),
      (event) => ({ result: Ids.AlertId.make(event.resourceId ?? ""), events: [event] }),
    ),
  );
});

export const scene = Effect.fn("TestOps.scene")(function* () {
  const { admin, org } = yield* TestAccess.bootstrapped;
  const games = yield* TestAccess.project(org, "games");
  const paper = yield* TestAccess.unit(games, "paper");
  const lobby = yield* TestAccess.unit(games, "lobby");
  const volume = yield* TestAccess.volume(games, "world", [paper]);
  yield* write(
    SqlClient.SqlClient.use(
      (sql) => sql`
      UPDATE organisation SET budget_cpu_millis = 8000, budget_memory_bytes = ${8192 * MiB}
      WHERE id = ${org}
    `,
    ),
  );
  return { admin, org, games, paper, lobby, volume };
});

export const submission = (
  unit: Ids.UnitId,
  tags: ReadonlyArray<string>,
  extra: Partial<Submission> = {},
): Submission => ({
  kind: "test",
  scope: Access.unitScope(unit),
  steps: Arr.map(tags, (tag) => ({ tag, input: { tag } })),
  locks: [Locks.unitLock(unit)],
  ...extra,
});

export const submit = Effect.fn("TestOps.submit")(function* (
  principal: Principal,
  unit: Ids.UnitId,
  tags: ReadonlyArray<string>,
  extra?: Partial<Submission>,
) {
  const operationRunner = yield* OperationRunner;
  return yield* operationRunner.submit(
    principal,
    "power.restart",
    { unit },
    submission(unit, tags, extra),
  );
});

export const operation = (id: Ids.OperationId) =>
  Effect.flatMap(ReadDb, (readDb) =>
    readDb.read(
      Effect.flatMap(Journal.readOperation(id), (found) =>
        Effect.fromOption(found).pipe(Effect.orDie),
      ),
    ),
  );

export const stepStates = (record: Journal.OperationRecord) =>
  Arr.map(record.steps, (step) => step.state);

export const held = Effect.flatMap(ReadDb, (readDb) => readDb.read(Locks.heldKeys));
