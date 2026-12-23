/**
 * Owns every unit's container. Everything else goes through it to start or stop a unit: people's
 * power actions (via the authorizer), operations acting on units they hold, and the disk
 * watchdog. It also maintains the read model (`UnitView`) that the API, console and metrics use.
 *
 * Reconciliation is level-triggered and per unit. A pass reads the unit's SQLite rows and the
 * current `docker inspect`, asks `Decisions.decide` what to record and which single action to
 * take, commits the record, then acts. Docker events never decide anything: they wake the unit's
 * pass and are kept as evidence of how a run ended. Every pass and every action on a unit holds
 * that unit's lock.
 */
import { Events, Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberHandle from "effect/FiberHandle";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { SqlClient, type SqlError } from "effect/sql";
import * as Stream from "effect/Stream";
import * as Str from "effect/String";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { Authorizer, type ReadFailure, type RunFailure } from "#access/Authorizer.ts";
import type { Forbidden } from "#access/Errors.ts";
import * as PrincipalLoader from "#access/PrincipalLoader.ts";
import * as AppliedContainers from "#catalog/AppliedContainers.ts";
import { edges } from "#catalog/UnitRows.ts";
import { ConsoleBroker } from "#console/ConsoleBroker.ts";
import { Engine } from "#engine/Engine.ts";
import { type EngineFailure, EngineOffline } from "#engine/Errors.ts";
import { Label } from "#engine/Labels.ts";
import {
  type ContainerInspect,
  type ContainerSummary,
  ContainerId,
  type EngineEvent,
} from "#engine/Objects.ts";
import { inspectUnitContainer, straysOf } from "#engine/UnitContainer.ts";
import * as Background from "#fibers/Background.ts";
import * as Loops from "#fibers/Loops.ts";
import type { HostFsError, SymlinkRefused } from "#host/Errors.ts";
import { inodeCapOf } from "#host/ProjectQuota.ts";
import * as Lease from "#locks/Lease.ts";
import * as LockOrder from "#locks/LockOrder.ts";
import { Logger } from "#observability/Logger.ts";
import * as Metrics from "#observability/Metrics.ts";
import * as Alerts from "#ops/Alerts.ts";
import * as BudgetUsage from "#ops/BudgetUsage.ts";
import type { BudgetExceeded } from "#ops/Errors.ts";
import { OperationBusy } from "#ops/Errors.ts";
import * as Holds from "#ops/Holds.ts";
import * as Locks from "#ops/Locks.ts";
import type { TemplateError } from "#storage/Errors.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import { type CommitFailure, CommitCoordinator } from "#store/Commit.ts";
import {
  Conflict,
  type Invalid,
  type NotFound,
  type SecretDecryptError,
  type SecretNotFound,
  type StoreFailure,
} from "#store/Errors.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";

import * as EngineTime from "./EngineTime.ts";
import type { DiskLimitExceeded } from "./Errors.ts";
import * as GracefulStop from "./GracefulStop.ts";
import { DISK_LIMIT_CAUSE, NOT_ENOUGH_BUDGET } from "./reconciler/Causes.ts";
import * as Decisions from "./reconciler/Decisions.ts";
import * as ReconcileRows from "./reconciler/ReconcileRows.ts";
import * as StartQueue from "./reconciler/StartQueue.ts";
import * as StartUnit from "./reconciler/StartUnit.ts";
import * as Supervision from "./reconciler/Supervision.ts";
import * as StartOrder from "./StartOrder.ts";
import * as UnitProbes from "./UnitProbes.ts";

/** The unit's current run, identified by Docker's `StartedAt` from `docker inspect`. */
export interface UnitRun {
  readonly runId: Ids.RunId;
  readonly containerId: string;
  readonly generation: number;
  readonly engineStartedAt: bigint;
}

/** A unit as alloco last recorded it. */
export interface UnitView {
  readonly unitId: Ids.UnitId;
  readonly wanted: "running" | "stopped";
  readonly state: Events.UnitState;
  /** A human-readable reason for `state`; `null` while it runs as asked. */
  readonly cause: string | null;
  /** When alloco recorded `state`, in epoch milliseconds. */
  readonly since: number;
  /** The container with the unit's name, as alloco last recorded it. */
  readonly containerId: string | null;
  readonly run: UnitRun | null;
  /** When the run passed its readiness check, in epoch milliseconds; `null` until it does. */
  readonly readyAt: number | null;
  /**
   * A start has attached the console but not recorded its run yet, so the start owns the console.
   */
  readonly starting: boolean;
}

/** What the reconciler did, in order. Only tests and labs wait on this; nothing decides from it. */
export type Activity =
  | {
      readonly _tag: "observed";
      readonly action: string;
      readonly containerId: string;
      readonly timeNano: bigint;
    }
  | { readonly _tag: "restartScheduled"; readonly unitId: Ids.UnitId; readonly delayMs: number }
  | { readonly _tag: "restarted"; readonly unitId: Ids.UnitId; readonly outcome: string }
  | { readonly _tag: "restartFailed"; readonly unitId: Ids.UnitId; readonly reason: string }
  | { readonly _tag: "driftStopped"; readonly unitId: Ids.UnitId; readonly containerId: string }
  | { readonly _tag: "oomEvidence"; readonly unitId: Ids.UnitId; readonly source: string }
  | { readonly _tag: "eventsEnded"; readonly reason: string };

type StartFailure =
  | Conflict
  | EngineFailure
  | StoreFailure
  | CommitFailure
  | HostFsError
  | SymlinkRefused
  | TemplateError
  | Invalid
  | SecretNotFound
  | SecretDecryptError
  | DiskLimitExceeded
  | BudgetExceeded
  | OperationBusy
  | SqlError.SqlError;

type LockedUnit<S> = Lease.Locked<typeof LockOrder.Locks.unit, Ids.UnitId, S>;

type PowerFailure = ReadFailure<Forbidden | NotFound> | RunFailure<StartFailure> | StartFailure;

interface Holder {
  readonly operationId: Ids.OperationId | null;
}

type StartOutcome =
  | { readonly _tag: "started"; readonly runId: Ids.RunId; readonly containerId: string }
  | { readonly _tag: "alreadyRunning" };

interface OverCap {
  readonly volumeId: Ids.VolumeId;
  readonly name: string;
  readonly bytesUsed: number;
  readonly inodesUsed: number;
  readonly capBytes: number;
}

/**
 * Containers with a unit's labels but not its name, from the latest list. alloco never treats
 * them as the unit's and never stops or removes them; it only reports them.
 */
interface Strays {
  /** When the engine last listed them; `null` before the first list. */
  readonly observedAt: number | null;
  readonly containers: ReadonlyArray<ContainerSummary>;
}

interface Shape {
  /**
   * Loads the SQLite state and starts watching the engine; later calls only re-watch if needed.
   * Every call wakes every unit it knows: the node's periodic pass relies on it.
   */
  readonly boot: Effect.Effect<void, StoreFailure>;
  /**
   * `power.start`: marks the unit wanted running and admits it; it starts in the background.
   * Returns the run it found running, `null` when its run opens later.
   */
  readonly start: (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
  ) => Effect.Effect<Ids.RunId | null, PowerFailure>;
  /** `power.stop`: marks the unit wanted stopped and returns once its container has stopped. */
  readonly stop: (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
  ) => Effect.Effect<void, PowerFailure>;
  /**
   * `power.restart`: stops and starts the unit, returning once the start has run with the run it
   * opened or adopted.
   */
  readonly restart: (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
  ) => Effect.Effect<Ids.RunId | null, PowerFailure>;
  /**
   * "Start anyway": lets a waiting start go ahead once, before its `Starts after` servers are
   * running. Refused unless the unit is waiting.
   */
  readonly cancelWait: (
    principal: PrincipalLoader.Principal,
    unitId: Ids.UnitId,
  ) => Effect.Effect<void, PowerFailure>;
  /** Starts a unit held by `by` (or by nobody) without waiting for its dependencies to run. */
  readonly startFor: (unitId: Ids.UnitId, by: Holder) => Effect.Effect<StartOutcome, StartFailure>;
  /**
   * Starts each of `unitIds` in `Starts after` order, like `startFor`. Returns the failure for each
   * unit that did not start, `null` for those that run.
   */
  readonly startAllFor: (
    unitIds: ReadonlyArray<Ids.UnitId>,
    by: Holder,
  ) => Effect.Effect<ReadonlyMap<Ids.UnitId, string | null>, StoreFailure>;
  /**
   * Stops a unit held by `by` (a game saves first) and returns once its container has stopped.
   * The wanted state is unchanged unless `wanted` is set, so once the operation releases the unit,
   * it runs again if it is wanted running.
   */
  readonly stopFor: (
    unitId: Ids.UnitId,
    by: Holder & { readonly reason: string; readonly wanted?: "stopped" },
  ) => Effect.Effect<void, StartFailure | OperationBusy>;
  /** Restarts a running unit held by `by`. */
  readonly restartFor: (unitId: Ids.UnitId, by: Holder) => Effect.Effect<void, StartFailure>;
  /**
   * Pauses the running container of a unit held by `by`, under the unit's lock. A pass in
   * progress finishes first, and later passes see the hold and leave the pause alone. Dies if the
   * hold is not recorded, because nothing else would stop a pass from unpausing it.
   */
  readonly pauseFor: (
    unitId: Ids.UnitId,
    by: { readonly operationId: Ids.OperationId },
  ) => Effect.Effect<void, EngineFailure | StoreFailure | OperationBusy>;
  /** Unpauses the unit's paused container, under the unit's lock. */
  readonly unpauseFor: (unitId: Ids.UnitId) => Effect.Effect<void, EngineFailure | StoreFailure>;
  /** The unit's project bridge network, created on first use. */
  readonly ensureNetwork: (
    unitId: Ids.UnitId,
  ) => Effect.Effect<void, Conflict | EngineFailure | StoreFailure>;
  /** Drops the in-memory state of a deleted unit. */
  readonly retired: (unitId: Ids.UnitId) => Effect.Effect<void>;
  /** Stops a unit over its soft disk limit with that reason, leaving it wanted running. */
  readonly stopForDiskLimit: (
    unitId: Ids.UnitId,
    overCap: ReadonlyArray<OverCap>,
  ) => Effect.Effect<void, StartFailure | OperationBusy>;
  /** A sample of the run's cgroup `oom_kill` count. */
  readonly oomSample: (sample: {
    readonly containerId: string;
    readonly generation: number;
    readonly oomKill: number;
  }) => Effect.Effect<void>;
  readonly view: (unitId: Ids.UnitId) => Effect.Effect<Option.Option<UnitView>>;
  readonly views: Effect.Effect<ReadonlyMap<Ids.UnitId, UnitView>>;
  /** The current views, then every change to them. */
  readonly changes: Stream.Stream<ReadonlyMap<Ids.UnitId, UnitView>>;
  /** Runs a pass for every unit now and returns once all have run. */
  readonly reconcileAll: Effect.Effect<void>;
  /** Runs a pass for the unit now and returns once it has run. */
  readonly reconcile: (unitId: Ids.UnitId) => Effect.Effect<void>;
  /**
   * Schedules a pass for the unit without waiting. Repeated wakes before it runs coalesce into one.
   */
  readonly wake: (unitId: Ids.UnitId) => Effect.Effect<void>;
  /**
   * The scheduled light check: refreshes the views, lists the engine's containers once for strays,
   * and wakes the servers the refresh found. The `boot` before it wakes every other one, so a
   * missed event or wake waits one pass at most.
   */
  readonly sweep: Effect.Effect<void>;
  /** Hands out the free start slots again: the node's limit on automatic starts changed. */
  readonly dispatch: Effect.Effect<void>;
  /**
   * Whether the starts this process's boot owes are still to come or under way: a unit that was
   * wanted running as the boot first read the store has had no pass succeed yet, waits for the
   * units it starts after or for a start slot, or holds a slot for a run that is not ready. No
   * other unit counts, and neither does a start owed later. `true` until that first read; once
   * every such unit is through it stays `false`.
   */
  readonly startsPending: Effect.Effect<boolean>;
  readonly strays: Effect.Effect<Strays>;
  readonly activity: Effect.Effect<PubSub.Subscription<Activity>, never, Scope.Scope>;
}

export class UnitReconciler extends Context.Service<UnitReconciler, Shape>()(
  "alloco/lifecycle/UnitReconciler",
) {}

export interface Options extends StartUnit.Options {
  readonly policy?: Partial<Supervision.Policy>;
  /** How a `tcp` or `http` readiness check asks the unit; the node's own sockets by default. */
  readonly probe?: UnitProbes.Probe | undefined;
}

const SYSTEM = "system";
/**
 * `docker inspect` blocks on the container lock while a start holds it; after this, the pass
 * retries.
 */
const INSPECT_TIMEOUT = Duration.seconds(5);
const EVENTS_OPEN_TIMEOUT = Duration.seconds(5);
/** A pass that failed (engine or store error) retries after 1 s, doubling up to 30 s. */
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30_000;
const STORE_REFUSING = "Can't save changes: storage is refusing writes.";
const isUnitId = Schema.is(Ids.UnitId);

const seenFields = (seen: Decisions.ObservedContainer | null) => ({
  containerId: seen?.containerId ?? null,
  running: seen?.running ?? false,
  startedAt: seen?.startedAt?.toString() ?? null,
});
/** Docker reports a health change as the action `health_status: <status>` (moby `daemon/health.go`). */
const HEALTH_STATUS = "health_status: ";

/**
 * Container events that may change what is running or explain how a run ended. Each wakes a pass.
 */
const WAKES: ReadonlySet<string> = new Set([
  "create",
  "start",
  "restart",
  "kill",
  "die",
  "stop",
  "oom",
  "pause",
  "unpause",
  "destroy",
  "rename",
]);
const isEventScope = Schema.is(Events.EventScope);
const StateRow = Schema.Struct({ observed_state: Schema.NullOr(Events.UnitState) });

const personScopeOf = (actor: string): Events.EventScope | null =>
  Str.startsWith("person:")(actor) && isEventScope(actor) ? actor : null;

const causeOf = (error: { readonly _tag: string; readonly message: string }) => {
  if (error._tag === "BudgetExceeded") return NOT_ENOUGH_BUDGET;
  if (error._tag === "DiskLimitExceeded") return DISK_LIMIT_CAUSE;
  return Str.isNonEmpty(error.message) ? error.message : "The start failed.";
};

/**
 * Unit states that already count against the budget. A crash restart or reboot recovery from these
 * states skips re-admission, so lowering a budget never evicts a server that is already running;
 * a start that waited for its dependencies or its turn in between remembers that it came from
 * one (`Supervision.Memory.admitted`). `starting` is excluded because a crash before
 * `admitOwnStart` leaves it unadmitted.
 */
const ADMITTED_STATES: ReadonlySet<Events.UnitState> = new Set(["running", "stopping"]);

/**
 * An automatic start begins to wait, for the units it starts after or for a start slot, from a
 * state that holds no budget. A waiting unit counts against its organisation's budget, so it is
 * admitted as it begins to: once the wait is over, nothing is left to refuse.
 */
const entersWait = (read: ReconcileRows.Read, plan: Decisions.Plan, memory: Supervision.Memory) =>
  (plan.row === "queued" || plan.row === "waitingOnDependencies") &&
  !memory.admitted &&
  !BudgetUsage.holdsBudget(read.rows.state);

const seenOf = (found: ContainerInspect): Decisions.ObservedContainer => ({
  containerId: found.id,
  running: found.state.running,
  paused: found.state.paused,
  startedAt: EngineTime.nanos(found.state.startedAt),
  finishedAt: found.state.running ? null : EngineTime.nanos(found.state.finishedAt),
  exitCode: found.state.running ? null : found.state.exitCode,
  oomKilled: found.state.oomKilled,
  health: found.state.health,
});

const runOf = (row: ReconcileRows.ViewRow): UnitRun | null =>
  row.run_id === null ||
  row.run_container_id === null ||
  row.run_generation === null ||
  row.run_engine_started_at === null
    ? null
    : {
        runId: row.run_id,
        containerId: row.run_container_id,
        generation: row.run_generation,
        engineStartedAt: BigInt(row.run_engine_started_at),
      };

const viewOf = (
  row: ReconcileRows.ViewRow,
  starting: boolean,
  refusing: string | undefined,
): UnitView => ({
  unitId: row.id,
  wanted: row.wanted_state,
  state: row.observed_state ?? "new",
  cause: refusing ?? row.observed_cause,
  since: row.observed_at ?? 0,
  containerId: row.run_container_id ?? row.applied_container_id,
  run: runOf(row),
  readyAt: row.run_id === null ? null : row.run_ready_at,
  starting,
});

/**
 * The supervision memory after a pass: the plan's memory plus anything the event intake and cgroup
 * samples added while the pass ran (which `decide` did not see).
 */
const merged = (
  seen: Supervision.Memory,
  planned: Supervision.Memory,
  now: Supervision.Memory,
): Supervision.Memory => {
  const kept = new Set(planned.events);
  const dropped = new Set(Arr.filter(seen.events, (event) => !kept.has(event)));
  return {
    ...planned,
    events: Arr.filter(now.events, (event) => !dropped.has(event)),
    oom: now.oom === seen.oom ? planned.oom : now.oom,
    ...slotOf(seen, planned, now),
  };
};

/**
 * The unit's place in the start queue after a pass. The queue changed it meanwhile if it granted
 * the unit a slot, which is then the unit's with the deadline it came with, or took an overdue
 * one back, which the pass must not hand out again.
 */
const slotOf = (
  seen: Supervision.Memory,
  planned: Supervision.Memory,
  now: Supervision.Memory,
): Pick<Supervision.Memory, "slot" | "readyWithinMs" | "readyBy"> => {
  if (planned.slot === "queued" && now.slot === "held") {
    return { slot: "held", readyWithinMs: null, readyBy: now.readyBy };
  }
  const takenBack = seen.slot === "held" && now.slot === "none" && planned.slot === "held";
  return {
    slot: takenBack ? "none" : planned.slot,
    readyWithinMs: planned.readyWithinMs,
    readyBy: planned.readyBy,
  };
};

const NOT_CAPTURED: Decisions.ProbeAnswer = {
  ok: false,
  detail: "The console of this run is not captured yet.",
};
/** How many console pages one readiness check reads; the next check carries on from there. */
const CONSOLE_PAGES = 4;
const CONSOLE_PAGE_LINES = 5000;

const describeOverCap = (volume: OverCap) => {
  const inodesCap = inodeCapOf(volume.capBytes);
  const bytesOver = volume.bytesUsed > volume.capBytes;
  const inodesOver = volume.inodesUsed > inodesCap;
  if (bytesOver && inodesOver) {
    return `${volume.name}: ${volume.bytesUsed} of ${volume.capBytes} bytes and ${volume.inodesUsed} of ${inodesCap} entries`;
  }
  if (inodesOver) return `${volume.name}: ${volume.inodesUsed} of ${inodesCap} entries`;
  return `${volume.name}: ${volume.bytesUsed} of ${volume.capBytes} bytes`;
};

const now = Clock.clockWith((clock) =>
  Effect.sync((): Decisions.Now => ({
    wall: clock.currentTimeMillisUnsafe(),
    mono: Number(clock.monotonicTimeNanosUnsafe() / 1_000_000n),
  })),
);

const make = Effect.fn("UnitReconciler.make")(function* (options: Options = {}) {
  const commits = yield* CommitCoordinator;
  const readDb = yield* ReadDb;
  const authorizer = yield* Authorizer;
  const engine = yield* Engine;
  const logger = yield* Logger;
  const broker = yield* Effect.serviceOption(ConsoleBroker);
  const graceful = yield* GracefulStop.make;
  const starter = yield* StartUnit.make(options);
  const policy: Supervision.Policy = { ...Supervision.POLICY, ...options.policy };
  const probe = options.probe ?? UnitProbes.live;
  const activity = yield* PubSub.unbounded<Activity>();
  const views = yield* SubscriptionRef.make<ReadonlyMap<Ids.UnitId, UnitView>>(new Map());
  const memories = new Map<Ids.UnitId, Supervision.Memory>();
  /** Units whose start has attached the console but not yet recorded the run. */
  const starting = new Set<Ids.UnitId>();
  /** The cause shown on a unit's view while the store refuses the pass's writes. */
  const refusing = new Map<Ids.UnitId, string>();
  /** Consecutive failed passes per unit, for backoff. */
  const failures = new Map<Ids.UnitId, number>();
  /** Who admitted the unit's latest start, so a failure is reported to them. */
  const startedBy = new Map<Ids.UnitId, string>();
  /** Pre-allocated run ID for an admitted manual start, consumed by its launch. */
  const admittedRuns = new Map<Ids.UnitId, Ids.RunId>();
  /** Events read since the unit's last pass, reported after the next pass runs. */
  const unseen = new Map<Ids.UnitId, Array<Activity>>();
  const wakes = new Map<Ids.UnitId, Queue.Queue<void>>();
  /** When each unit's next timer-driven pass is due, in monotonic milliseconds. */
  const timers = new Map<Ids.UnitId, number>();
  const engineNow = yield* Ref.make<Decisions.Engine>({
    daemonStartedAt: null,
    watchedSince: null,
  });
  const unitLocks = Lease.keyed(LockOrder.Locks.unit);
  const loops = yield* FiberMap.make<Ids.UnitId>();
  const consumer = yield* FiberHandle.make();
  /** The event consumer's stream ended and its fiber is exiting; the next watch replaces it. */
  const consumerEnded = yield* Ref.make(false);
  const booted = yield* Ref.make(false);
  const strays = yield* Ref.make<Strays>({ observedAt: null, containers: [] });
  const queue = yield* StartQueue.make({
    memories,
    wake: (unitId) => wake(unitId),
    mono: Effect.map(now, (clock) => clock.mono),
  });
  /**
   * The units this process's boot owes a start, each until a pass finds it through one or with
   * none to come; `null` until the boot first read the store.
   */
  let owed: Set<Ids.UnitId> | null = null;

  const tell = (entry: Activity) => Effect.asVoid(PubSub.publish(activity, entry));
  const memoryOf = (unitId: Ids.UnitId) => memories.get(unitId) ?? Supervision.EMPTY;
  const spanOf =
    (unitId: Ids.UnitId) => (run: { readonly containerId: string; readonly generation: number }) =>
      Option.match(broker, {
        onNone: () => null,
        onSome: (found) => found.runLines(unitId, run.containerId, run.generation) ?? null,
      });

  const putView = (unitId: Ids.UnitId, row: ReconcileRows.ViewRow | undefined) =>
    SubscriptionRef.update(views, (current) => {
      const next = new Map(current);
      if (row === undefined) next.delete(unitId);
      else next.set(unitId, viewOf(row, starting.has(unitId), refusing.get(unitId)));
      return next;
    });

  /** Re-reads the unit's view; if the store cannot be read, keeps the last one. */
  const refreshView = (unitId: Ids.UnitId) =>
    readDb.read(ReconcileRows.viewRows(unitId)).pipe(
      Effect.flatMap((rows) => putView(unitId, rows[0])),
      Effect.ignore,
    );

  const refreshAll = Effect.flatMap(readDb.read(ReconcileRows.viewRows()), (rows) =>
    SubscriptionRef.set(
      views,
      new Map(
        Arr.map(rows, (row) => [row.id, viewOf(row, starting.has(row.id), refusing.get(row.id))]),
      ),
    ),
  );

  const addUnseen = Effect.flatMap(readDb.read(ReconcileRows.viewRows()), (rows) =>
    SubscriptionRef.update(views, (known) => {
      const unseen = Arr.filter(rows, (row) => !known.has(row.id));
      if (unseen.length === 0) return known;
      const added = new Map(known);
      for (const row of unseen) {
        added.set(row.id, viewOf(row, starting.has(row.id), refusing.get(row.id)));
      }
      return added;
    }),
  );

  const wakeQueue = Effect.fnUntraced(function* (unitId: Ids.UnitId) {
    const existing = wakes.get(unitId);
    if (existing !== undefined) return existing;
    const made = yield* Queue.sliding<void>(1);
    const raced = wakes.get(unitId);
    if (raced !== undefined) return raced;
    wakes.set(unitId, made);
    return made;
  });

  const arm = (unitId: Ids.UnitId, at: number | null) =>
    Effect.sync(() => {
      if (at === null) timers.delete(unitId);
      else timers.set(unitId, at);
    });

  /** Takes the events that woke the unit so far; the returned effect reports them at most once. */
  const takeUnseen = (unitId: Ids.UnitId) => {
    const read = unseen.get(unitId) ?? [];
    unseen.delete(unitId);
    let told = false;
    return Effect.suspend(() => {
      if (told) return Effect.void;
      told = true;
      return Effect.forEach(read, tell, { concurrency: 1, discard: true });
    });
  };

  const forget = (unitId: Ids.UnitId) =>
    Effect.andThen(
      Effect.sync(() => {
        memories.delete(unitId);
        timers.delete(unitId);
        starting.delete(unitId);
        refusing.delete(unitId);
        failures.delete(unitId);
        startedBy.delete(unitId);
        admittedRuns.delete(unitId);
        wakes.delete(unitId);
        owed?.delete(unitId);
      }),
      Effect.andThen(putView(unitId, undefined), queue.passed(unitId)),
    );

  const managed = yield* ManagedFiles;
  const unitContainer = (unitId: Ids.UnitId) =>
    Effect.flatMap(readDb.read(AppliedContainers.of(unitId)), (recorded) =>
      inspectUnitContainer(engine, unitId, recorded),
    );

  const inspect = (unitId: Ids.UnitId) =>
    unitContainer(unitId).pipe(
      Effect.timeoutOrElse({
        duration: INSPECT_TIMEOUT,
        orElse: () =>
          Effect.fail(EngineOffline.make({ operation: "inspect container", cause: "timed out" })),
      }),
      Effect.map((found) =>
        Option.getOrNull(
          Option.map(found, (container) => ({
            ...seenOf(container),
            staleManagedBind: container.mounts.some(
              (mount) => mount.type === "bind" && !managed.ownsSource(unitId, mount.source),
            ),
          })),
        ),
      ),
    );

  /** The store refused the write: take no Docker action and show why on the view. */
  const refused = (unitId: Ids.UnitId) =>
    Effect.andThen(
      Effect.sync(() => refusing.set(unitId, STORE_REFUSING)),
      refreshView(unitId),
    );

  /** Commits `body` and its events, then refreshes the view; a store refusal shows on the view. */
  const recordFor = <E>(
    unitId: Ids.UnitId,
    body: Effect.Effect<ReadonlyArray<Events.EventDraft>, E, SqlClient.SqlClient>,
  ) =>
    commits.commit(Effect.map(body, (events) => ({ result: undefined, events }))).pipe(
      Effect.tapError(() => refused(unitId)),
      Effect.andThen(
        Effect.suspend(() => {
          refusing.delete(unitId);
          return refreshView(unitId);
        }),
      ),
    );

  const trace = (
    unitId: Ids.UnitId,
    read: ReconcileRows.Read,
    plan: Decisions.Plan,
    seen: Decisions.ObservedContainer | null,
  ) =>
    logger.emit("unit.reconcile", {
      unitId,
      ...Decisions.described(plan),
      runCause: plan.close?.cause ?? null,
      exitCode: plan.close?.exitCode ?? null,
      state: plan.state?.state ?? null,
      cause: plan.state?.cause ?? null,
      wanted: plan.wanted,
      configPending: read.rows.configPending,
      ...seenFields(seen),
    });

  const tellPlan = (unitId: Ids.UnitId, plan: Decisions.Plan, mono: number) => {
    const counted = plan.close?.cause === "crash" || plan.close?.cause === "after OOM";
    const due = plan.memory.due;
    return counted && plan.state?.state === "starting" && due !== null
      ? tell({ _tag: "restartScheduled", unitId, delayMs: Math.max(0, due - mono) })
      : Effect.void;
  };

  const stopContainer = Effect.fn("UnitReconciler.stopContainer")(function* <S>(
    unit: LockedUnit<S>,
    containerId: string,
  ) {
    const unitId = yield* unit.value;
    const id = ContainerId.make(containerId);
    yield* graceful.stop(unitId, id);
    const after = yield* engine
      .inspectContainer(id)
      .pipe(Effect.asSome, Effect.catchTags({ EngineNotFound: () => Effect.succeedNone }));
    if (Option.exists(after, (container) => container.state.running)) {
      yield* engine.killContainer(id).pipe(Effect.catchTags({ EngineConflict: () => Effect.void }));
    }
  });

  /** Admits a start that is not yet counted, against the organisation's budget. */
  const admitOwnStart = (unitId: Ids.UnitId) =>
    commits.commit(
      Effect.gen(function* () {
        const unit = yield* ReconcileRows.readUnit(unitId);
        if (Option.isNone(unit)) {
          return yield* Conflict.make({
            code: "unit_not_startable",
            detail: "The server no longer exists.",
          });
        }
        yield* BudgetUsage.admitUnit(unitId, unit.value.limits);
        return { result: undefined };
      }),
    );

  /**
   * Handles a start that ran nothing: records the unit stopped with the reason (kept in History
   * and sent to whoever asked), and backs off the next attempt.
   */
  const startFailed = Effect.fn("UnitReconciler.startFailed")(function* (
    unitId: Ids.UnitId,
    request: { readonly reuse: boolean; readonly operationId: Ids.OperationId | null },
    error: StartFailure,
  ) {
    const reason = causeOf(error);
    const clock = yield* now;
    memories.set(unitId, Supervision.startFailed(memoryOf(unitId), clock.mono, policy));
    admittedRuns.delete(unitId);
    const actor = startedBy.get(unitId) ?? SYSTEM;
    yield* recordFor(
      unitId,
      Effect.gen(function* () {
        const state = yield* ReconcileRows.changeState({
          unitId,
          state: "stopped",
          cause: reason,
          at: clock.wall,
        });
        const history = yield* ReconcileRows.appendHistory({
          unitId,
          actor: SYSTEM,
          verb: "unit.start.failed",
          detail: { reason },
          at: clock.wall,
          operationId: request.operationId,
        });
        const personal = personScopeOf(actor);
        const told: ReadonlyArray<Events.EventDraft> =
          personal === null
            ? []
            : [
                {
                  type: "unit.start.failed",
                  at: DateTime.makeUnsafe(clock.wall),
                  scope: personal,
                  resourceId: unitId,
                  revision: null,
                  data: { reason, actor },
                },
              ];
        return [...state, history, ...told];
      }),
    ).pipe(Effect.ignore);
    yield* logger.emit("unit.start.failed", { unitId, reason, error: error._tag }, "error");
    // The units that start after this one no longer wait for a start that is under way.
    yield* wakeWaiting;
    if (request.reuse) yield* tell({ _tag: "restartFailed", unitId, reason });
  });

  /**
   * Starts the container and records the run, or returns why it could not.
   */
  const startAction = Effect.fn("UnitReconciler.startAction")(function* <S>(
    unit: LockedUnit<S>,
    read: ReconcileRows.Read,
    request: {
      readonly reuse: boolean;
      /**
       * A crash restart that recreates the container to apply saved changes; History records this.
       */
      readonly applies?: boolean;
      /** The caller already admitted the start against the budget (`startNow`). */
      readonly admitted?: boolean;
      readonly operationId: Ids.OperationId | null;
    },
  ) {
    const unitId = yield* unit.value;
    const generation = read.rows.generation + 1;
    // The run is given the wait of the process its container runs: the saved one, unless reused.
    const { timeoutMs } = request.reuse ? read.rows.readiness : read.rows.savedReadiness;
    memories.set(unitId, Supervision.slotted(memoryOf(unitId), (yield* now).mono, timeoutMs));
    const setStarting = (on: boolean) =>
      Effect.andThen(
        Effect.sync(() => (on ? starting.add(unitId) : starting.delete(unitId))),
        refreshView(unitId),
      );
    const launched = yield* Effect.gen(function* () {
      yield* starter.preflight(unitId);
      const counted = ADMITTED_STATES.has(read.rows.state) || memoryOf(unitId).admitted;
      if (request.admitted !== true && !counted) yield* admitOwnStart(unitId);
      return yield* starter.start(unitId, {
        reuse: request.reuse,
        operationId: request.operationId,
        generation,
        starting: setStarting,
      });
    }).pipe(Effect.tapError((error) => startFailed(unitId, request, error)));
    if (launched._tag === "alreadyRunning") return { _tag: "alreadyRunning" } as const;
    const reserved = admittedRuns.get(unitId);
    admittedRuns.delete(unitId);
    const runId = reserved ?? (yield* Ids.make("run"));
    const clock = yield* now;
    const ready = (yield* readDb.read(ReconcileRows.readinessOf(unitId))).type === "running";
    const readyBy = memoryOf(unitId).readyBy ?? clock.mono + timeoutMs;
    yield* recordFor(
      unitId,
      Effect.gen(function* () {
        yield* ReconcileRows.openRun(
          {
            runId,
            unitId,
            containerId: launched.containerId,
            generation,
            engineStartedAt: launched.engineStartedAt,
            span: spanOf(unitId)({ containerId: launched.containerId, generation }),
            ready,
            readyBy: clock.wall + readyBy - clock.mono,
          },
          clock.wall,
        );
        const state = yield* ReconcileRows.writeState({
          unitId,
          state: "running",
          cause: null,
          at: clock.wall,
          runId,
        });
        // A run that is ready as it opens may be the last one a unit started without was missing.
        const settled = ready ? yield* Alerts.settleWaits(clock.wall) : [];
        const applied =
          request.applies === true
            ? [
                yield* ReconcileRows.appendHistory({
                  unitId,
                  actor: SYSTEM,
                  verb: "unit.restarted.applied",
                  detail: {},
                  at: clock.wall,
                }),
              ]
            : [];
        return [state, ...settled, ...applied];
      }),
    ).pipe(Effect.ensuring(setStarting(false)));
    const started = Supervision.seen(
      Supervision.ran(memoryOf(unitId)),
      launched.containerId,
      launched.engineStartedAt,
      clock.mono,
    );
    // A run that is ready as it starts needs its start slot no longer.
    const ran: Supervision.Memory = ready ? { ...started, slot: "none" } : started;
    memories.set(
      unitId,
      launched.oomBaseline === null
        ? ran
        : Supervision.oomSampled(ran, {
            containerId: launched.containerId,
            generation,
            oomKill: launched.oomBaseline,
          }),
    );
    yield* wakeWaiting;
    if (request.reuse || request.applies === true) {
      yield* tell({ _tag: "restarted", unitId, outcome: "started" });
    }
    return { _tag: "started", runId, containerId: launched.containerId } as const;
  });

  const act = Effect.fnUntraced(function* <S>(
    unit: LockedUnit<S>,
    read: ReconcileRows.Read,
    plan: Decisions.Plan,
  ) {
    const unitId = yield* unit.value;
    const action = plan.action;
    switch (action._tag) {
      case "none":
        return;
      case "unpause":
        return yield* Effect.andThen(
          engine.unpauseContainer(ContainerId.make(action.containerId)),
          wake(unitId),
        );
      case "stop":
        return yield* stopContainer(unit, action.containerId).pipe(
          Effect.andThen(
            plan.row === "stopIntent"
              ? Effect.void
              : tell({ _tag: "driftStopped", unitId, containerId: action.containerId }),
          ),
          Effect.andThen(wake(unitId)),
        );
      case "start":
        return yield* startAction(unit, read, {
          reuse: action.reuse,
          applies: action.applies,
          operationId: null,
        }).pipe(Effect.ignore, Effect.andThen(wake(unitId)));
      case "probe":
        return yield* probing(unitId, read);
    }
  });

  /** What the run's console shows of `doneLine`, read on from where the last check stopped. */
  const consoleAnswer = Effect.fn("UnitReconciler.consoleAnswer")(function* (
    unitId: Ids.UnitId,
    read: ReconcileRows.Read,
    run: Decisions.OpenRun,
    doneLine: string,
  ) {
    if (Option.isNone(broker)) return NOT_CAPTURED;
    const first =
      read.firstSeq ??
      broker.value.runLines(unitId, run.containerId, run.generation)?.firstSeq ??
      null;
    if (first === null) return NOT_CAPTURED;
    let cursor = memoryOf(unitId).probeSeq ?? first - 1;
    for (let page = 0; page < CONSOLE_PAGES; page += 1) {
      const found = yield* Effect.option(
        broker.value.readAfter(unitId, cursor, CONSOLE_PAGE_LINES),
      );
      if (Option.isNone(found)) return NOT_CAPTURED;
      const lines = found.value.lines;
      const printed = Arr.some(
        lines,
        (line) => line.stream !== "stdin" && Str.includes(doneLine)(line.text),
      );
      if (printed) return { ok: true, detail: `The console printed "${doneLine}".` };
      const last = Arr.last(lines);
      if (Option.isNone(last)) break;
      cursor = last.value.seq;
    }
    memories.set(unitId, { ...memoryOf(unitId), probeSeq: cursor });
    return { ok: false, detail: `The console has not printed "${doneLine}" yet.` };
  });

  const answerOf = (
    unitId: Ids.UnitId,
    read: ReconcileRows.Read,
    run: Decisions.OpenRun,
  ): Effect.Effect<Decisions.ProbeAnswer | null> => {
    const check = read.readiness;
    switch (check.type) {
      case "tcp":
      case "http":
        return probe(read.bridgeIp, check);
      case "console":
        return consoleAnswer(unitId, read, run, check.doneLine);
      case "running":
      case "docker":
        return Effect.succeed(null);
    }
  };

  /**
   * Asks the unready run once, and keeps the answer if it is news. A yes gives back the unit's
   * start slot and wakes the units that start after it.
   */
  const probing = Effect.fn("UnitReconciler.probing")(function* (
    unitId: Ids.UnitId,
    read: ReconcileRows.Read,
  ) {
    const run = read.rows.openRun;
    if (run === null) return;
    const answer = yield* answerOf(unitId, read, run);
    if (answer === null) return;
    const said = run.probe;
    if (!answer.ok && said !== null && !said.ok && said.detail === answer.detail) return;
    const clock = yield* now;
    yield* recordFor(
      unitId,
      ReconcileRows.recordReadiness(
        unitId,
        run.runId,
        { ready: answer.ok, probe: answer },
        clock.wall,
      ),
    );
    if (!answer.ok) return;
    memories.set(unitId, { ...memoryOf(unitId), slot: "none", probedAt: null, probeSeq: null });
    yield* wakeWaiting;
    yield* wake(unitId);
  });

  /**
   * The budget's refusal of this unit, if it does not fit, read inside the pass's transaction so
   * that no other start is admitted in between.
   */
  const overBudget = Effect.fn("UnitReconciler.overBudget")(function* (unitId: Ids.UnitId) {
    const unit = yield* ReconcileRows.readUnit(unitId);
    if (Option.isNone(unit)) return null;
    return yield* BudgetUsage.admitUnit(unitId, unit.value.limits).pipe(
      Effect.as(null),
      Effect.catchTags({ BudgetExceeded: (error) => Effect.succeed(error) }),
    );
  });

  /**
   * One pass: read, decide, record, then act (at most one Docker action, after the commit).
   *
   * A `woken` pass is one the unit's loop runs untraced: every server is woken every 30 s, so one
   * that finds nothing to do leaves no trace, or those would be most of what an idle node sends.
   * It starts its own trace once it has decided to do something.
   */
  const pass = <S>(unit: LockedUnit<S>, woken = false) =>
    Effect.flatMap(unit.value, (unitId) => {
      const tellSeen = takeUnseen(unitId);
      return passing(unit, tellSeen, woken).pipe(
        Metrics.timed(Metrics.reconcileDuration),
        Effect.ensuring(tellSeen),
      );
    });

  /** Runs `effect` in a trace of its own, out of the untraced pass the unit's loop runs. */
  const ownWakeTrace = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.withSpan("UnitReconciler.wakePass", { root: true }),
      Effect.withTracerEnabled(true),
    );

  const passing = Effect.fn("UnitReconciler.pass")(function* <S>(
    unit: LockedUnit<S>,
    tellSeen: Effect.Effect<void>,
    woken: boolean,
  ) {
    const unitId = yield* unit.value;
    const traced = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      woken ? ownWakeTrace(effect) : effect;
    const readAt = yield* now;
    const found = yield* readDb.read(ReconcileRows.read(unitId, memoryOf, readAt));
    if (Option.isNone(found)) {
      yield* traced(forget(unitId));
      return null;
    }
    const read = found.value;
    const seen = yield* inspect(unitId);
    const clock = yield* now;
    const memory = memoryOf(unitId);
    const engineSeen = yield* Ref.get(engineNow);
    const plan = Decisions.decide(read.rows, seen, engineSeen, memory, clock, policy);
    // No container has the name, or a different one than recorded: the record follows the name.
    const moved = (seen?.containerId ?? null) !== read.appliedContainerId;
    const quiet = Decisions.isQuiet(plan);
    const admits = entersWait(read, plan, memory);
    // A woken pass that would only find what the last one found starts no trace.
    const idle =
      quiet && !read.unconfirmed && !moved && plan.action._tag === "none" && !plan.healthy;
    const rest = Effect.gen(function* () {
      if (!quiet || read.unconfirmed || moved) {
        const runId = yield* Ids.make("run");
        const budget: { over: BudgetExceeded | null } = { over: null };
        yield* recordFor(
          unitId,
          Effect.gen(function* () {
            budget.over = admits ? yield* overBudget(unitId) : null;
            if (budget.over !== null) return [];
            return yield* ReconcileRows.record({
              read,
              plan,
              holder: seen?.containerId ?? null,
              at: clock.wall,
              runId,
              spanOf: spanOf(unitId),
            });
          }),
        );
        if (budget.over !== null) {
          yield* startFailed(unitId, { reuse: false, operationId: null }, budget.over);
          yield* tellSeen;
          return { ...plan, wakeAt: memoryOf(unitId).due };
        }
      }
      if (plan.healthy && (yield* readDb.read(ReconcileRows.haltAlerted(unitId)))) {
        yield* recordFor(unitId, ReconcileRows.resolveHalt(unitId, clock.wall));
      }
      // Only after the record commits: if it was refused, the next pass judges the same evidence
      // again.
      const planned = admits ? { ...plan.memory, admitted: true } : plan.memory;
      memories.set(unitId, merged(memory, planned, memoryOf(unitId)));
      // What a unit that starts after this one waits for may have changed.
      if (plan.state !== null || plan.close !== null || plan.ready || plan.readyLate) {
        yield* wakeWaiting;
      }
      // Report what woke the pass first, then what it decided.
      yield* tellSeen;
      if (!quiet) {
        yield* trace(unitId, read, plan, seen);
        yield* tellPlan(unitId, plan, clock.mono);
      }
      if (plan.action._tag !== "none") yield* Metrics.reconcileAction(plan.action._tag);
      yield* act(unit, read, plan);
      return plan;
    });
    return yield* idle ? rest : traced(rest);
  });

  /** A pass over the unit succeeded: the boot owes it no start once none is to come or under way. */
  const through = (unitId: Ids.UnitId, plan: Decisions.Plan) =>
    Effect.map(now, (clock) => {
      if (Decisions.awaitsStart(plan) || Supervision.holdsSlot(memoryOf(unitId), clock.mono))
        return;
      owed?.delete(unitId);
    });

  /** Runs one pass under the unit's lock; `false` once the unit is gone. Failed passes retry. */
  const runPass = (unitId: Ids.UnitId, woken = false) =>
    settled(unitId, Effect.asSome(unitLocks.withKey(unitId, (unit) => pass(unit, woken))), woken);

  /** Runs a pass unless one is running or a person's action holds the unit (it passes after). */
  const tryPass = (unitId: Ids.UnitId) =>
    settled(
      unitId,
      unitLocks.tryKey(unitId, (unit) => pass(unit)),
    );

  const settled = (
    unitId: Ids.UnitId,
    passed: Effect.Effect<
      Option.Option<Decisions.Plan | null>,
      Effect.Error<ReturnType<typeof pass>>
    >,
    woken = false,
  ): Effect.Effect<boolean> =>
    passed.pipe(
      Effect.tap((done) =>
        Option.match(done, {
          onNone: () => wake(unitId),
          onSome: (plan) =>
            Effect.andThen(
              Effect.sync(() => failures.delete(unitId)),
              arm(unitId, plan?.wakeAt ?? null),
            ).pipe(Effect.andThen(plan === null ? Effect.void : through(unitId, plan))),
        }),
      ),
      Effect.tap((done) => (Option.isSome(done) ? queue.passed(unitId) : Effect.void)),
      Effect.map((done) =>
        Option.match(done, { onNone: () => true, onSome: (plan) => plan !== null }),
      ),
      Effect.catch((error) => {
        const report = Effect.gen(function* () {
          const count = (failures.get(unitId) ?? 0) + 1;
          failures.set(unitId, count);
          const delayMs = Math.min(RETRY_BASE_MS * 2 ** (count - 1), RETRY_MAX_MS);
          yield* logger.emit(
            "unit.reconcile.failed",
            { unitId, reason: error._tag, delayMs },
            "warn",
          );
          yield* arm(unitId, (yield* now).mono + delayMs);
          yield* queue.passed(unitId);
          return true;
        });
        // A woken pass may have failed before it traced anything: its warning goes in a failed
        // trace of its own, so that it has one to be found in.
        return woken
          ? report.pipe(
              Effect.andThen(Effect.fail(error)),
              ownWakeTrace,
              Effect.orElseSucceed(() => true),
            )
          : report;
      }),
    );

  /**
   * Lives as long as its unit, so it has no span, and each woken pass that acts starts its own
   * trace: under one span, every pass the unit ever runs would join the trace of whoever first
   * woke it.
   */
  const loop = Effect.fnUntraced(function* (unitId: Ids.UnitId) {
    const queue = yield* wakeQueue(unitId);
    while (true) {
      const due = timers.get(unitId);
      const { mono } = yield* now;
      if (due === undefined) yield* Queue.take(queue);
      else if (due > mono) {
        yield* Effect.raceFirst(Queue.take(queue), Effect.sleep(Duration.millis(due - mono)));
      }
      const ran = yield* runPass(unitId, true).pipe(Effect.withTracerEnabled(false));
      if (!ran) return;
    }
  });

  const ensureLoop = (unitId: Ids.UnitId) =>
    Effect.asVoid(
      // Register before running, so a pass that wakes its own unit finds this loop instead of
      // forking another.
      Background.run(loops, unitId, { onlyIfMissing: true, startImmediately: false })(loop(unitId)),
    );

  /** Schedules a pass soon; repeated wakes before it runs coalesce into one. */
  const wake = (unitId: Ids.UnitId): Effect.Effect<void> =>
    Effect.andThen(
      Effect.flatMap(wakeQueue(unitId), (queue) => Queue.offer(queue, undefined)),
      ensureLoop(unitId),
    );

  /** Wakes units waiting on dependencies, since a unit that now runs may unblock them. */
  const wakeWaiting = Effect.flatMap(SubscriptionRef.get(views), (current) =>
    Effect.forEach(
      Arr.filter(Array.from(current.values()), (unit) => unit.state === "waiting"),
      (unit) => wake(unit.unitId),
      { concurrency: 1, discard: true },
    ),
  );

  /** Runs `effect` with the unit's loop stopped (interrupting any pass), then resumes the loop. */
  const quiesced = <A, E>(
    unitId: Ids.UnitId,
    effect: Lease.Use<typeof LockOrder.Locks.unit, Ids.UnitId, A, E>,
  ) =>
    Effect.andThen(FiberMap.remove(loops, unitId), unitLocks.withKey(unitId, effect)).pipe(
      Effect.ensuring(wake(unitId)),
    );

  const runningContainer = (unitId: Ids.UnitId) =>
    Effect.map(inspect(unitId), (seen) =>
      seen !== null && seen.running ? seen.containerId : null,
    );

  /** The unit's run as its view last recorded it; `null` unless the unit is running. */
  const runningRun = (unitId: Ids.UnitId) =>
    Effect.map(SubscriptionRef.get(views), (current) => {
      const view = current.get(unitId);
      return view?.state === "running" ? (view.run?.runId ?? null) : null;
    });

  const actorOf = (proof: { readonly actor: PrincipalLoader.Actor }) =>
    PrincipalLoader.actorKey(proof.actor);

  /** Records the start intent in the caller's transaction: wanted running, within budget. */
  const admit = Effect.fn("UnitReconciler.admit")(function* (
    unitId: Ids.UnitId,
    by: { readonly actor: string; readonly operationId: Ids.OperationId | null },
  ) {
    const found = yield* ReconcileRows.readUnit(unitId);
    if (Option.isNone(found)) {
      return yield* Conflict.make({
        code: "unit_not_startable",
        detail: "The server no longer exists.",
      });
    }
    const unit = found.value;
    if (yield* ReconcileRows.lockedByOther(unitId, by.operationId)) {
      return yield* OperationBusy.make({ locks: [Locks.unitLock(unitId)] });
    }
    if (unit.facts.desiredSpecId === null) {
      return yield* Conflict.make({
        code: "unit_not_startable",
        detail: "This server has no saved configuration to run.",
      });
    }
    const at = yield* Clock.currentTimeMillis;
    yield* ReconcileRows.setWanted(unitId, "running", at);
    yield* BudgetUsage.admitUnit(unitId, unit.limits);
    const current = yield* SqlClient.SqlClient.use(
      (sql) => sql`SELECT observed_state FROM unit WHERE id = ${unitId}`,
    ).pipe(Rows.one(StateRow));
    const state =
      current.observed_state === "running"
        ? []
        : yield* ReconcileRows.changeState({ unitId, state: "starting", cause: null, at });
    const reserved = admittedRuns.get(unitId);
    const pendingRunId =
      current.observed_state === "running"
        ? null
        : reserved !== undefined
          ? reserved
          : yield* Ids.make("run");
    const history = yield* ReconcileRows.appendHistory({
      unitId,
      actor: by.actor,
      verb: "unit.start",
      detail: {},
      at,
      operationId: by.operationId,
    });
    return {
      result: pendingRunId,
      events: [...state, history],
      hotUpdates: [
        Effect.sync(() => {
          memories.set(unitId, Supervision.admitted(memoryOf(unitId)));
          startedBy.set(unitId, by.actor);
          if (pendingRunId !== null) admittedRuns.set(unitId, pendingRunId);
          else admittedRuns.delete(unitId);
        }),
      ],
    };
  });

  /** Records the stop intent before any signal; refused while another operation holds the unit. */
  const prepareStop = Effect.fn("UnitReconciler.prepareStop")(function* (
    unitId: Ids.UnitId,
    stop: {
      readonly reason: string;
      readonly wanted: "running" | "stopped" | null;
      readonly actor: string;
      readonly operationId: Ids.OperationId | null;
      /** The running container; `null` if none. */
      readonly containerId: string | null;
    },
  ) {
    const found = yield* ReconcileRows.readUnit(unitId);
    if (Option.isNone(found)) {
      return yield* Conflict.make({
        code: "unit_not_startable",
        detail: "The server no longer exists.",
      });
    }
    if (yield* ReconcileRows.lockedByOther(unitId, stop.operationId)) {
      return yield* OperationBusy.make({ locks: [Locks.unitLock(unitId)] });
    }
    // Already stopped and already wanted as asked: a no-op stop records nothing.
    if (stop.containerId === null && (yield* ReconcileRows.stoppedAs(unitId, stop.wanted))) {
      return { result: undefined, events: [] };
    }
    const at = yield* Clock.currentTimeMillis;
    if (stop.containerId !== null) {
      yield* ReconcileRows.recordStopIntent(unitId, {
        containerId: stop.containerId,
        reason: stop.reason,
        at,
      });
    }
    if (stop.wanted !== null) yield* ReconcileRows.setWanted(unitId, stop.wanted, at);
    const state = yield* ReconcileRows.changeState({
      unitId,
      state: stop.containerId === null ? "stopped" : "stopping",
      cause: stop.reason,
      at,
    });
    const history = yield* ReconcileRows.appendHistory({
      unitId,
      actor: stop.actor,
      verb: "unit.stop",
      detail: { reason: stop.reason },
      at,
      operationId: stop.operationId,
    });
    // A unit no longer wanted running holds nobody back, whether or not its state changed.
    const settled = stop.wanted === null ? [] : yield* Alerts.settleWaits(at);
    return {
      result: undefined,
      events: [...state, ...settled, history],
      hotUpdates: [
        Effect.sync(() => {
          admittedRuns.delete(unitId);
        }),
      ],
    };
  });

  /** After the intent: stops the container, then a pass records it. */
  const settleStop = Effect.fn("UnitReconciler.settleStop")(function* <S>(
    unit: LockedUnit<S>,
    containerId: string | null,
  ) {
    const unitId = yield* unit.value;
    yield* refreshView(unitId);
    if (containerId !== null) yield* stopContainer(unit, containerId);
    const plan = yield* pass(unit);
    yield* arm(unitId, plan?.wakeAt ?? null);
    // A stop of a unit that was not running is recorded whole by its intent, so the pass has no
    // change to tell: the units that start after this one learn of it here.
    yield* wakeWaiting;
  });

  /** Admits the start for `by` and starts now, ignoring dependencies. */
  const startNow = Effect.fn("UnitReconciler.startNow")(function* <S>(
    unit: LockedUnit<S>,
    by: { readonly actor: string; readonly operationId: Ids.OperationId | null },
  ) {
    const unitId = yield* unit.value;
    yield* authorizer.runSystem("start", "power.start", { unit: unitId }, () => admit(unitId, by));
    yield* refreshView(unitId);
    const readAt = yield* now;
    const found = yield* readDb.read(ReconcileRows.read(unitId, memoryOf, readAt));
    if (Option.isNone(found)) {
      return yield* Conflict.make({
        code: "unit_not_startable",
        detail: "The server no longer exists.",
      });
    }
    const started = yield* startAction(unit, found.value, {
      reuse: false,
      admitted: true,
      operationId: by.operationId,
    });
    // Already running: let the pass adopt it as the unit's run.
    if (started._tag === "alreadyRunning") yield* pass(unit);
    return started;
  });

  const start: Shape["start"] = Effect.fn("UnitReconciler.start")(function* (principal, unitId) {
    // Check access first, so a refused caller learns nothing about the unit's volumes.
    yield* authorizer
      .admits(principal, [{ action: "power.start", targets: { unit: unitId } }])
      .pipe(Effect.catchTags({ Invalid: Effect.die }));
    // Interrupt any pass in progress (e.g. a crash restart stuck in `docker start`) for the
    // person's start.
    return yield* quiesced(unitId, () =>
      Effect.gen(function* () {
        yield* starter.preflight(unitId);
        const admitted = yield* authorizer.run(
          principal,
          "power.start",
          { unit: unitId },
          (proof) => admit(proof.targets.unit, { actor: actorOf(proof), operationId: null }),
        );
        yield* refreshView(unitId);
        // A start leaves a running unit's run alone; otherwise it names the run it admitted.
        return (yield* runningRun(unitId)) ?? admitted;
      }),
    );
  });

  /**
   * In the authorizer's transaction: records who asked in History; the next pass starts the unit.
   */
  const startAnyway = Effect.fn("UnitReconciler.startAnyway")(function* (
    unitId: Ids.UnitId,
    actor: string,
  ) {
    if (!(yield* ReconcileRows.waiting(unitId))) {
      return yield* Conflict.make({
        code: "unit_not_waiting",
        detail: "This server is not waiting for other servers to start.",
      });
    }
    const history = yield* ReconcileRows.appendHistory({
      unitId,
      actor,
      verb: "unit.start.now",
      detail: {},
      at: yield* Clock.currentTimeMillis,
    });
    return {
      result: undefined,
      events: [history],
      hotUpdates: [
        Effect.sync(() => memories.set(unitId, { ...memoryOf(unitId), startAnyway: actor })),
      ],
    };
  });

  // Admitted first: a refused caller must not interrupt the unit's pass.
  const cancelWait: Shape["cancelWait"] = (principal, unitId) =>
    Effect.andThen(
      authorizer
        .admits(principal, [{ action: "power.start", targets: { unit: unitId } }])
        .pipe(Effect.catchTags({ Invalid: Effect.die })),
      quiesced(unitId, () =>
        authorizer.run(principal, "power.start", { unit: unitId }, (proof) =>
          startAnyway(proof.targets.unit, actorOf(proof)),
        ),
      ),
    );

  const stop: Shape["stop"] = (principal, unitId) =>
    quiesced(unitId, (unit) =>
      Effect.gen(function* () {
        const containerId = yield* runningContainer(unitId);
        yield* authorizer.run(principal, "power.stop", { unit: unitId }, (proof) =>
          prepareStop(proof.targets.unit, {
            reason: "Stopped.",
            wanted: "stopped",
            actor: actorOf(proof),
            operationId: null,
            containerId,
          }),
        );
        yield* settleStop(unit, containerId);
      }),
    );

  const restart: Shape["restart"] = (principal, unitId) =>
    quiesced(unitId, (unit) =>
      Effect.gen(function* () {
        const containerId = yield* runningContainer(unitId);
        const actor = yield* authorizer.run(principal, "power.restart", { unit: unitId }, (proof) =>
          // Record wanted `running` before stopping, so a crash between the stop and the start
          // leaves the unit to be started again.
          Effect.map(
            prepareStop(proof.targets.unit, {
              reason: "Restarting.",
              wanted: "running",
              actor: actorOf(proof),
              operationId: null,
              containerId,
            }),
            (mutation) => ({ ...mutation, result: actorOf(proof) }),
          ),
        );
        yield* settleStop(unit, containerId);
        const started = yield* startNow(unit, { actor, operationId: null });
        return started._tag === "started" ? started.runId : yield* runningRun(unitId);
      }),
    );

  const startFor: Shape["startFor"] = (unitId, by) =>
    quiesced(unitId, (unit) => startNow(unit, { actor: SYSTEM, operationId: by.operationId }));

  const containerNow = (unitId: Ids.UnitId) =>
    unitContainer(unitId).pipe(Effect.map(Option.getOrNull));

  const pauseFor: Shape["pauseFor"] = (unitId, by) =>
    unitLocks.withKey(unitId, () =>
      Effect.gen(function* () {
        // An operation pauses only a unit it locked, as `stopFor` stops only those.
        const locker = yield* readDb.read(Holds.lockerOf(unitId));
        if (locker !== by.operationId) {
          if (locker !== null) {
            return yield* OperationBusy.make({
              locks: [Locks.unitLock(unitId)],
              operations: [locker],
            });
          }
          return yield* Effect.die(`${by.operationId} pauses ${unitId} without its lock`);
        }
        const found = yield* containerNow(unitId);
        if (found !== null && found.state.running && !found.state.paused) {
          yield* engine.pauseContainer(found.id);
        }
      }),
    );

  const unpauseFor: Shape["unpauseFor"] = (unitId) =>
    unitLocks.withKey(unitId, () =>
      Effect.gen(function* () {
        const found = yield* containerNow(unitId);
        if (found !== null && found.state.paused) yield* engine.unpauseContainer(found.id);
      }),
    );

  /** Stops a unit the budget cannot fit, keeps it wanted running, and retries later. */
  const notEnoughBudget = Effect.fn("UnitReconciler.notEnoughBudget")(function* (
    unitId: Ids.UnitId,
  ) {
    const clock = yield* now;
    memories.set(unitId, Supervision.startFailed(memoryOf(unitId), clock.mono, policy));
    yield* recordFor(
      unitId,
      Effect.gen(function* () {
        yield* ReconcileRows.setWanted(unitId, "running", clock.wall);
        return yield* ReconcileRows.changeState({
          unitId,
          state: "stopped",
          cause: NOT_ENOUGH_BUDGET,
          at: clock.wall,
        });
      }),
    ).pipe(Effect.ignore);
    yield* wake(unitId);
    return NOT_ENOUGH_BUDGET;
  });

  const startAllFor: Shape["startAllFor"] = Effect.fn("UnitReconciler.startAllFor")(
    function* (unitIds, by) {
      const all = yield* readDb.read(edges);
      const outcomes = new Map<Ids.UnitId, string | null>();
      for (const round of StartOrder.startRounds(unitIds, all)) {
        const results = yield* Effect.forEach(
          round,
          (unitId) =>
            startFor(unitId, by).pipe(
              Effect.as<string | null>(null),
              Effect.catchTags({ BudgetExceeded: () => notEnoughBudget(unitId) }),
              Effect.catch((error) => error.pipe(causeOf, Effect.succeed)),
            ),
          { concurrency: "unbounded" },
        );
        Arr.forEach(round, (unitId, index) => outcomes.set(unitId, results[index] ?? null));
      }
      return outcomes;
    },
  );

  const stopFor: Shape["stopFor"] = (unitId, by) =>
    quiesced(unitId, (unit) =>
      Effect.gen(function* () {
        // An operation stops only a unit it locked, and was so allowed to restart.
        if (by.operationId !== null) {
          const locker = yield* readDb.read(Holds.lockerOf(unitId));
          if (locker !== by.operationId) {
            return yield* Effect.die(`${by.operationId} stops ${unitId} without its lock`);
          }
        }
        const containerId = yield* runningContainer(unitId);
        yield* authorizer.runSystem("stop", "power.stop", { unit: unitId }, () =>
          prepareStop(unitId, {
            reason: by.reason,
            wanted: by.wanted ?? null,
            actor: SYSTEM,
            operationId: by.operationId,
            containerId,
          }),
        );
        yield* settleStop(unit, containerId);
      }),
    );

  const restartFor: Shape["restartFor"] = (unitId, by) =>
    Effect.andThen(
      stopFor(unitId, { ...by, reason: "Restarting." }),
      Effect.asVoid(startFor(unitId, by)),
    );

  const stopForDiskLimit: Shape["stopForDiskLimit"] = Effect.fn("UnitReconciler.stopForDiskLimit")(
    function* (unitId, overCap) {
      yield* stopFor(unitId, { operationId: null, reason: DISK_LIMIT_CAUSE });
      const at = yield* Clock.currentTimeMillis;
      const volumes = Arr.join(Arr.map(overCap, describeOverCap), "; ");
      yield* logger.emit("unit.stopped.diskLimit", { unitId, volumes }, "warn");
      yield* commits.commit(
        Effect.map(
          ReconcileRows.appendHistory({
            unitId,
            actor: SYSTEM,
            verb: "unit.stopped.diskLimit",
            detail: { volumes },
            at,
          }),
          (event) => ({ result: undefined, events: [event] }),
        ),
      );
    },
  );

  const retired: Shape["retired"] = (unitId) =>
    FiberMap.remove(loops, unitId).pipe(
      Effect.andThen(forget(unitId)),
      // A unit that started after this one waits for it no longer.
      Effect.andThen(wakeWaiting),
    );

  const oomSample: Shape["oomSample"] = Effect.fn("UnitReconciler.oomSample")(function* (sample) {
    const current = yield* SubscriptionRef.get(views);
    const unit = Arr.findFirst(
      Array.from(current.values()),
      (view) => view.run?.containerId === sample.containerId,
    );
    if (Option.isNone(unit)) return;
    const unitId = unit.value.unitId;
    const before = memoryOf(unitId);
    const after = Supervision.oomSampled(before, sample);
    memories.set(unitId, after);
    const fresh =
      !Supervision.oomCounted(before, sample.containerId, sample.generation) &&
      Supervision.oomCounted(after, sample.containerId, sample.generation);
    if (fresh) {
      yield* logger.emit("unit.oom", { unitId, source: "cgroup" }, "warn");
      yield* tell({ _tag: "oomEvidence", unitId, source: "cgroup" });
    }
  });

  /**
   * Records a container event as evidence and wakes the unit's pass; the event is reported after it
   * runs. Each event starts its own trace: under the event stream's span, which lives as long as the
   * stream does, every event would join one trace until the tracing backend rejects it as too large.
   */
  const handle = Effect.fn("UnitReconciler.handle", { root: true })(function* (event: EngineEvent) {
    const told: Activity = {
      _tag: "observed",
      action: event.action,
      containerId: event.id,
      timeNano: event.timeNano,
    };
    const named = event.attributes[Label.unit];
    const wakes = WAKES.has(event.action) || Str.startsWith(HEALTH_STATUS)(event.action);
    if (named === undefined || !isUnitId(named) || !wakes) return yield* tell(told);
    const evidence = Supervision.evidenceOf({
      containerId: event.id,
      action: event.action,
      timeNano: event.timeNano,
      attributes: event.attributes,
    });
    if (evidence !== null) memories.set(named, Supervision.noted(memoryOf(named), evidence));
    if (evidence?.action === "oom") {
      yield* logger.emit("unit.oom", { unitId: named, source: "event" }, "warn");
      yield* tell({ _tag: "oomEvidence", unitId: named, source: "event" });
    }
    unseen.set(named, [...(unseen.get(named) ?? []), told]);
    yield* wake(named);
  });

  const ended = (reason: string) =>
    Ref.set(consumerEnded, true).pipe(
      Effect.andThen(Ref.update(engineNow, (current) => ({ ...current, watchedSince: null }))),
      Effect.andThen(logger.emit("unit.events.ended", { reason }, "warn")),
      Effect.andThen(tell({ _tag: "eventsEnded", reason })),
    );

  /**
   * Computes the `since` timestamp for Docker's event stream from the oldest open run (clamped to
   * daemon startup), so Docker replays any manual stop or restart it still keeps from while alloco
   * was away.
   */
  const replayFrom = (daemonStartedAt: bigint | null) =>
    Effect.map(SubscriptionRef.get(views), (current) => {
      const starts = Arr.filterMap(Array.from(current.values()), (view) =>
        view.run === null ? Result.failVoid : Result.succeed(view.run.engineStartedAt),
      );
      if (starts.length === 0) return undefined;
      const oldest = starts.reduce((a, b) => (a < b ? a : b));
      return daemonStartedAt !== null && daemonStartedAt > oldest ? daemonStartedAt : oldest;
    });

  const consume = Effect.fn("UnitReconciler.consume")(
    function* (opened: Deferred.Deferred<void>) {
      const info = yield* Effect.option(engine.info);
      const daemonStartedAt = Option.getOrNull(
        Option.flatMap(info, (found) =>
          Option.fromNullishOr(EngineTime.nanos(found.daemonStartedAt)),
        ),
      );
      const since = yield* replayFrom(daemonStartedAt);
      const openedAt = yield* Clock.currentTimeNanos;
      // Time out: a daemon that accepts the request but never answers would block this consumer
      // forever.
      const events = yield* engine
        .events({
          type: ["container"],
          labels: { [Label.kind]: "server" },
          ...(since === undefined ? {} : { since }),
        })
        .pipe(
          Effect.timeoutOrElse({
            duration: EVENTS_OPEN_TIMEOUT,
            orElse: () =>
              Effect.fail(EngineOffline.make({ operation: "events", cause: "no answer" })),
          }),
        );
      yield* Ref.set(engineNow, { daemonStartedAt, watchedSince: since ?? openedAt });
      yield* Deferred.succeed(opened, undefined);
      // Wake every unit, since events may have been missed while disconnected.
      const current = yield* SubscriptionRef.get(views);
      yield* queue.gather(current.keys());
      yield* Effect.forEach(current.keys(), wake, { concurrency: 1, discard: true });
      yield* events.pipe(Loops.each(handle));
    },
    Effect.scoped,
    Effect.matchEffect({
      onSuccess: () => ended("closed"),
      onFailure: (error) => ended(error._tag),
    }),
  );

  /**
   * Starts watching engine events unless already watching; waits up to 5 s for the stream to open.
   */
  const watchEngine = Effect.gen(function* () {
    const dying = yield* Ref.getAndSet(consumerEnded, false);
    const opened = yield* Deferred.make<void>();
    // If a consumer is already running, `run` skips this one and returns a completed fiber.
    const fiber = yield* Background.runOnly(consumer, { onlyIfMissing: !dying })(consume(opened));
    yield* opened.pipe(
      Deferred.await,
      Effect.raceFirst(fiber.pipe(Fiber.await, Effect.asVoid)),
      Effect.timeoutOption(EVENTS_OPEN_TIMEOUT),
    );
  });

  const boot: Shape["boot"] = Effect.gen(function* () {
    if (!(yield* Ref.getAndSet(booted, true))) {
      yield* commits
        .commit(Effect.as(ReconcileRows.unconfirmRunning, { result: undefined }))
        .pipe(
          Effect.catch((error) =>
            logger.emit("unit.boot.unconfirmFailed", { reason: error._tag }, "warn"),
          ),
        );
      yield* refreshAll.pipe(Effect.tapError(() => Ref.set(booted, false)));
      const read = yield* SubscriptionRef.get(views);
      owed = new Set(
        Arr.map(
          Arr.filter(Array.from(read.values()), (unit) => unit.wanted === "running"),
          (unit) => unit.unitId,
        ),
      );
    } else {
      // Units made since are gathered too, not started first come, first served. The others
      // keep what memory learned of them.
      yield* addUnseen.pipe(Effect.ignore);
    }
    yield* watchEngine;
    const current = yield* SubscriptionRef.get(views);
    yield* queue.gather(current.keys());
    yield* Effect.forEach(current.keys(), wake, { concurrency: 1, discard: true });
  });

  const startsPending: Shape["startsPending"] = Effect.sync(() => owed === null || owed.size > 0);

  /**
   * Updates the strays from a fresh list; if listing fails, keeps the previous strays and
   * timestamp.
   */
  const noteStrays = Effect.fn("UnitReconciler.noteStrays")(function* (
    listed: ReadonlyArray<ContainerSummary>,
  ) {
    const recorded = yield* readDb.read(AppliedContainers.all);
    const found = straysOf(engine.installation, listed, recorded);
    const before = yield* Ref.get(strays);
    const at = yield* Clock.currentTimeMillis;
    yield* Ref.set(strays, { observedAt: at, containers: found });
    const known = new Set(Arr.map(before.containers, (container) => container.id));
    yield* Effect.forEach(
      Arr.filter(found, (container) => !known.has(container.id)),
      (container) =>
        logger.emit(
          "unit.container.stray",
          {
            unitId: container.labels[Label.unit] ?? null,
            containerId: container.id,
            name: container.name,
            state: container.state,
          },
          "warn",
        ),
      { concurrency: 1, discard: true },
    );
  });

  const listServers = engine.listContainers({ [Label.kind]: "server" }).pipe(
    Effect.tap(noteStrays),
    Effect.catch((error) =>
      Effect.as(logger.emit("unit.reconcile.listFailed", { reason: error._tag }, "warn"), null),
    ),
  );

  const reconcileAll: Shape["reconcileAll"] = Effect.gen(function* () {
    yield* refreshAll.pipe(Effect.ignore);
    yield* listServers;
    const current = yield* SubscriptionRef.get(views);
    yield* Effect.forEach(
      current.keys(),
      (unitId) => Effect.andThen(tryPass(unitId), ensureLoop(unitId)),
      { concurrency: 1, discard: true },
    );
  });

  const sweep: Shape["sweep"] = Effect.gen(function* () {
    const known = new Set((yield* SubscriptionRef.get(views)).keys());
    yield* refreshAll.pipe(Effect.ignore);
    yield* listServers;
    // The `boot` before this woke every server it knew: wake those the refresh found since.
    const current = yield* SubscriptionRef.get(views);
    yield* Effect.forEach(
      Arr.filter(Array.from(current.keys()), (unitId) => !known.has(unitId)),
      wake,
      { concurrency: 1, discard: true },
    );
  });

  return UnitReconciler.of({
    boot,
    start,
    stop,
    restart,
    cancelWait,
    startFor,
    startAllFor,
    stopFor,
    restartFor,
    pauseFor,
    unpauseFor,
    ensureNetwork: starter.ensureNetwork,
    retired,
    stopForDiskLimit,
    oomSample,
    view: (unitId) =>
      Effect.map(SubscriptionRef.get(views), (current) =>
        Option.fromNullishOr(current.get(unitId)),
      ),
    views: SubscriptionRef.get(views),
    changes: SubscriptionRef.changes(views),
    reconcileAll,
    reconcile: (unitId) => Effect.andThen(runPass(unitId), ensureLoop(unitId)),
    wake,
    sweep,
    dispatch: queue.grant,
    startsPending,
    strays: Ref.get(strays),
    activity: PubSub.subscribe(activity),
  });
});

export const layer = (options?: Options) => Layer.effect(UnitReconciler, make(options));
