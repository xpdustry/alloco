/**
 * Monitors engine availability and drives recovery passes.
 *
 * Runs a full engine-back pass whenever the engine reconnects or the events stream drops (node probes,
 * full unit reconciliation, operation recovery, storage/build cleanup), and lightweight periodic
 * reconciliation sweeps in between (and an immediate pass for a unit whose operation locks change).
 */
import type { Ids } from "@alloco/contract";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberHandle from "effect/FiberHandle";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { BuildDisks } from "#builds/BuildDisks.ts";
import * as BuildObjects from "#builds/BuildObjects.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import { unitsWithDueRedactions } from "#storage/ManagedFileRedactions.ts";
import { ManagedFiles } from "#storage/ManagedFiles.ts";
import { Volumes } from "#storage/VolumeService.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { PROBE_EVERY_MS } from "#system/NodeHealth.ts";
import { NodeProbe } from "#system/NodeProbe.ts";

import { EnginePhase, type Phase } from "./EnginePhase.ts";
import * as LostVolumes from "./LostVolumes.ts";
import { UnitReconciler } from "./UnitReconciler.ts";

interface Shape {
  readonly status: Effect.Effect<Phase>;
  /**
   * Runs a full engine-back pass. Serialized with `reconcile`; concurrent triggers coalesce into
   * one follow-up pass (promoted to full if any trigger requested it).
   */
  readonly onEngineBack: Effect.Effect<void>;
  /** Runs a lightweight reconciler sweep and resolves once a pass finishes after this call. */
  readonly reconcile: Effect.Effect<void>;
  readonly passes: Effect.Effect<number>;
  readonly directoryOf: (volume: Ids.VolumeId) => ReturnType<typeof LostVolumes.describeDirectory>;
  /** Accepts the directory with this `identity` as the volume, then starts what waited for it. */
  readonly acceptDirectory: (
    volume: Ids.VolumeId,
    identity: string,
  ) => Effect.Effect<void, Effect.Error<ReturnType<typeof LostVolumes.acceptVolume>>>;
  /**
   * Starts periodic engine pings, event-stream drop recovery (with exponential backoff) and
   * periodic reconciliations for the lifetime of the scope.
   */
  readonly start: Effect.Effect<void, never, Scope.Scope>;
}

export class EngineWatcher extends Context.Service<EngineWatcher, Shape>()(
  "alloco/units/EngineWatcher",
) {}

const POLL_EVERY = Duration.seconds(5);
const RECONCILE_EVERY = Duration.seconds(30);
/** Backoff when the events stream keeps dropping right after it recovers. */
const EVENTS_BACKOFF_MS = { base: 1000, max: 60_000 } as const;
/** How long the events stream stays open before its backoff resets. */
const EVENTS_HEALTHY_MS = 60_000;
/**
 * Cadence while the last report has a degraded check. A boot during an update or restart finds
 * the gateway not yet serving and the restart not yet done: that should not stand for 15 minutes.
 */
const HEALTH_DEGRADED_EVERY_MS = 60_000;

const make = Effect.fn("EngineWatcher.make")(function* () {
  const engine = yield* Engine;
  const host = yield* Host;
  const probe = yield* NodeProbe;
  const operationRunner = yield* OperationRunner;
  const volumes = yield* Volumes;
  const managedFiles = yield* ManagedFiles;
  const reconciler = yield* UnitReconciler;
  const readDb = yield* ReadDb;
  const buildDisks = yield* BuildDisks;
  const commits = yield* CommitCoordinator;
  const logger = yield* Logger;
  const phase = yield* EnginePhase;
  const passes = yield* Ref.make(0);
  const healthAt = yield* Ref.make<number | null>(null);
  const healthEvery = yield* Ref.make(PROBE_EVERY_MS);
  const healthMarkedDown = yield* Ref.make(false);
  const capsUnapplied = yield* Ref.make(false);

  const step = <A, E extends { readonly _tag: string }>(
    name: string,
    effect: Effect.Effect<A, E>,
  ) =>
    effect.pipe(
      Effect.asVoid,
      Effect.catch((error) =>
        logger.emit("engine.back.stepFailed", { step: name, reason: error._tag }, "warn"),
      ),
    );

  const redactDropped = Effect.gen(function* () {
    const due = yield* readDb.read(unitsWithDueRedactions);
    yield* Effect.forEach(
      due,
      (unitId) =>
        managedFiles
          .redactDropped(unitId, null)
          .pipe(
            Effect.catch((error) =>
              logger.emit("files.removal.failed", { unitId, reason: error._tag }, "warn"),
            ),
          ),
      { concurrency: 1, discard: true },
    );
  });

  const monoMillis = Effect.map(Clock.monotonicTimeNanos, (nanos) => Number(nanos / 1_000_000n));

  const verify = Effect.fnUntraced(function* (full: boolean) {
    const answers = yield* engine.ping.pipe(Effect.andThen(engine.info), Effect.isSuccess);
    if (!answers || full) yield* phase.tell(answers ? "answered" : "lost");
    return answers;
  });

  const reasonOf = (cause: Cause.Cause<{ readonly message: string }>) =>
    Option.match(Cause.findErrorOption(cause), {
      onNone: () => "an unexpected error",
      onSome: (error) => error.message,
    });

  /** Volumes the last recovery could not look at. Only these are tried again before the next one. */
  const unanswered = yield* Ref.make<Effect.Success<ReturnType<typeof LostVolumes.adopt>>>(
    new Set(),
  );
  const lookingAgain = yield* FiberHandle.make<void, never>();
  const afterAccept = yield* FiberHandle.make<void, never>();
  const lookAgain = Effect.gen(function* () {
    const before = yield* Ref.get(unanswered);
    const left = yield* LostVolumes.adopt(engine, host, readDb, before);
    yield* Ref.set(unanswered, left);
    if (left.size === before.size) return;
    // The next pass reports what was found, and checks its disk limit.
    yield* Ref.set(healthAt, null);
    yield* Ref.set(capsUnapplied, true);
  });

  const acceptDirectory: Shape["acceptDirectory"] = Effect.fn("EngineWatcher.acceptDirectory")(
    function* (volume, identity) {
      yield* LostVolumes.acceptVolume(engine, host, readDb, volume, identity);
      yield* Ref.set(healthAt, null);
      yield* Ref.set(capsUnapplied, true);
      yield* Background.runOnly(afterAccept)(reconcile);
    },
  );

  // Only a finished adoption makes the engine ready. Otherwise it is offline, and the tick retries.
  const recover = Effect.gen(function* () {
    const began = yield* monoMillis;
    yield* FiberHandle.clear(lookingAgain);
    yield* LostVolumes.adopt(engine, host, readDb).pipe(
      Effect.tap((left) => Ref.set(unanswered, left)),
      Effect.onExit((exit) =>
        Exit.isSuccess(exit)
          ? Effect.gen(function* () {
              yield* step("recoveryHealth", probe.recoveryFailure(Option.none()));
              const before = yield* phase.current;
              const now = yield* phase.tell("recovered");
              if (before === now) return;
              const ended = yield* monoMillis;
              yield* logger.emit("engine.recovered", { durationMs: ended - began });
            })
          : phase.tell("lost"),
      ),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.andThen(
              Effect.logWarning("engine.recovery.failed", cause),
              step("recoveryHealth", probe.recoveryFailure(Option.some(reasonOf(cause)))),
            ),
      ),
    );
  });

  const nodeHealth = Effect.tap(probe.runSystem, (report) =>
    Ref.set(
      healthEvery,
      report.checks.some((check) => check.status === "degraded")
        ? HEALTH_DEGRADED_EVERY_MS
        : PROBE_EVERY_MS,
    ),
  );

  // Walks every volume, so it runs beside the passes: servers do not wait for it.
  const checkingCaps = yield* FiberHandle.make<void, never>();
  const checkCaps = Effect.gen(function* () {
    // Taken as it starts: what is set while it runs is about volumes it may not have looked at.
    const hadUnapplied = yield* Ref.getAndSet(capsUnapplied, false);
    const escaped = yield* LostVolumes.findEscaped(engine, host, readDb, volumes.reapplyQuota).pipe(
      Effect.onError(() => Ref.set(capsUnapplied, true)),
    );
    if (yield* Ref.get(capsUnapplied)) yield* Ref.set(healthAt, null);
    if (escaped.some((row) => row.unapplied === true)) yield* Ref.set(capsUnapplied, true);
    yield* probe.reportEscaped(escaped);
    if (escaped.length > 0 || hadUnapplied) yield* nodeHealth;
  });

  const pass = Effect.fn("EngineWatcher.pass")(function* (asked: boolean) {
    const full = asked || (yield* phase.current) !== "ready";
    if (!(yield* verify(full))) return;
    if (full) {
      yield* Ref.update(passes, (n) => n + 1);
      yield* recover;
      if ((yield* phase.current) !== "ready") return;
    }
    yield* step("boot", full ? reconciler.engineBack : reconciler.boot);
    const monoNow = yield* monoMillis;
    const lastHealth = yield* Ref.get(healthAt);
    const ranHealth =
      full || lastHealth === null || monoNow - lastHealth >= (yield* Ref.get(healthEvery));
    if (ranHealth) {
      yield* Ref.set(healthAt, monoNow);
      yield* step("nodeHealth", nodeHealth);
      yield* Ref.set(healthMarkedDown, false);
    }
    if (full) {
      yield* reconciler.reconcileAll;
      if ((yield* phase.current) === "ready") yield* step("operations", operationRunner.resumeAll);
    } else {
      // Beside the passes: a disk that still hangs holds up no server on another.
      if ((yield* Ref.get(unanswered)).size > 0) {
        yield* Background.runOnly(lookingAgain, { onlyIfMissing: true })(
          step("unansweredVolumes", lookAgain),
        );
      }
      yield* reconciler.sweep;
    }
    // Cap edits whose kernel call failed converge on the next pass, not the next engine restart.
    yield* step("quotas", volumes.reconcilePendingQuotas);
    yield* step("builds", BuildObjects.sweep(engine, readDb, buildDisks));
    if (ranHealth) {
      yield* step("buildImages", BuildObjects.markLostImages(engine, readDb, commits));
    }
    yield* step("volumeDeletes", volumes.finishDeletes);
    yield* step("fileRedactions", redactDropped);
    if (full || (ranHealth && (yield* Ref.get(capsUnapplied)))) {
      yield* Background.runOnly(checkingCaps, { onlyIfMissing: true })(
        step("volumeCaps", checkCaps),
      );
    }
  });

  const mutex = yield* Lease.mutex(LockOrder.Locks.engineRecovery);
  const due = yield* Ref.make<"none" | "light" | "full">("none");
  const trigger = (full: boolean) =>
    Effect.andThen(
      Ref.update(due, (current) => (full || current === "full" ? "full" : "light")),
      mutex.use(() =>
        Effect.flatMap(Ref.getAndSet(due, "none"), (kind) =>
          kind === "none" ? Effect.void : pass(kind === "full"),
        ),
      ),
    );
  const onEngineBack = trigger(true);
  const reconcile = trigger(false);

  // Run engine-back passes off the ping loop so subsequent ticks still detect engine outages.
  const recovering = yield* FiberHandle.make<void, never>();

  const tick = Effect.gen(function* () {
    const up = yield* engine.ping.pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (!up) {
      yield* phase.tell("lost");
      if (!(yield* Ref.getAndSet(healthMarkedDown, true))) {
        yield* step("nodeHealthDown", Effect.flatMap(Clock.currentTimeMillis, probe.engineDown));
      }
      return;
    }
    if ((yield* phase.current) === "offline") {
      yield* Background.runOnly(recovering, { onlyIfMissing: true })(onEngineBack);
    }
  });

  const eventsLost = Effect.andThen(phase.tell("lost"), onEngineBack);

  const start: Shape["start"] = Effect.gen(function* () {
    const activity = yield* reconciler.activity;
    const ends = yield* Ref.make(0);
    const subscribedAt = yield* Effect.flatMap(Clock.currentTimeMillis, Ref.make);
    const onEnded = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (now - (yield* Ref.get(subscribedAt)) >= EVENTS_HEALTHY_MS) yield* Ref.set(ends, 0);
      const before = yield* Ref.getAndUpdate(ends, (n) => n + 1);
      if (before > 0) {
        const delayMs = Math.min(
          EVENTS_BACKOFF_MS.base * 2 ** Math.min(before - 1, 30),
          EVENTS_BACKOFF_MS.max,
        );
        yield* logger.emit("engine.events.backoff", { ends: before + 1, delayMs }, "warn");
        yield* Effect.sleep(Duration.millis(delayMs));
      }
      yield* eventsLost;
      yield* Effect.flatMap(Clock.currentTimeMillis, (at) => Ref.set(subscribedAt, at));
    });
    // Wake units immediately when operations acquire or release their locks.
    yield* operationRunner.holdChanges.pipe(Loops.each(reconciler.wake), Background.forkScoped);
    yield* Stream.fromSubscription(activity).pipe(
      Loops.each((entry) => {
        if (entry._tag === "eventsEnded") return onEnded;
        return entry._tag === "observed" ? Ref.set(ends, 0) : Effect.void;
      }),
      Background.forkScoped,
    );
    yield* tick.pipe(
      Loops.repeat({ schedule: Schedule.spaced(POLL_EVERY) }),
      Background.forkScoped,
    );
    yield* Effect.sleep(RECONCILE_EVERY).pipe(
      Effect.andThen(
        Effect.flatMap(phase.current, (now) => (now === "ready" ? reconcile : Effect.void)),
      ),
      Loops.forever,
      Background.forkScoped,
    );
  });

  return EngineWatcher.of({
    status: phase.current,
    onEngineBack,
    reconcile,
    passes: Ref.get(passes),
    directoryOf: (volume) => LostVolumes.describeDirectory(engine, host, readDb, volume),
    acceptDirectory,
    start,
  });
});

export const layer = Layer.effect(EngineWatcher, make());
