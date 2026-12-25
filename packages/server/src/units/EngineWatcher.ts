/**
 * Monitors engine availability and drives recovery passes.
 *
 * Runs a full engine-back pass whenever the engine reconnects or the events stream drops (node probes,
 * full unit reconciliation, operation recovery, storage/build cleanup), and lightweight periodic
 * reconciliation sweeps in between (and an immediate pass for a unit whose operation locks change).
 */
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import * as Lease from "@alloco/core/locks/Lease.ts";
import * as LockOrder from "@alloco/core/locks/LockOrder.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { EngineOffline } from "@alloco/runtime/engine/EngineErrors.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Layer from "effect/Layer";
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
import { ReadDb } from "#store/ReadDb.ts";
import { NodeProbe } from "#system/NodeProbe.ts";

import * as LostVolumes from "./LostVolumes.ts";
import { UnitReconciler } from "./UnitReconciler.ts";

type EngineStatus = "offline" | "ready";

interface Shape {
  readonly status: Effect.Effect<EngineStatus>;
  /** Fails with `EngineOffline` unless the engine is currently reachable. */
  readonly required: Effect.Effect<void, EngineOffline>;
  /**
   * Runs a full engine-back pass. Serialized with `reconcile`; concurrent triggers coalesce into
   * one follow-up pass (promoted to full if any trigger requested it).
   */
  readonly onEngineBack: Effect.Effect<void>;
  /** Runs a lightweight reconciler sweep and resolves once a pass finishes after this call. */
  readonly reconcile: Effect.Effect<void>;
  readonly passes: Effect.Effect<number>;
  readonly reconciles: Effect.Effect<number>;
  /**
   * Starts periodic engine pings, event-stream drop recovery (with exponential backoff) and
   * periodic reconciliations for the lifetime of the scope.
   */
  readonly start: Effect.Effect<void, never, Scope.Scope>;
}

export class EngineWatcher extends Context.Service<EngineWatcher, Shape>()(
  "alloco/units/EngineWatcher",
) {}

export interface Options {
  readonly pollIntervalMs?: number;
  /** Initial backoff when the events stream repeatedly drops right after recovery, preventing spin loops. */
  readonly eventsBackoffBaseMs?: number;
  readonly eventsBackoffMaxMs?: number;
  /** Duration or event delivery after which the events stream is considered healthy and resets backoff. */
  readonly eventsHealthyMs?: number;
  readonly reconcileEveryMs?: number;
}

/** Node probe cadence while the engine is online (must stay below `STALE_AFTER_MS`). */
const HEALTH_EVERY_MS = 15 * 60_000;
/**
 * Cadence while the last report has a degraded check. A boot during an update or restart finds
 * the gateway not yet serving and the restart not yet done: that should not stand for 15 minutes.
 */
const HEALTH_DEGRADED_EVERY_MS = 60_000;

const make = Effect.fn("EngineWatcher.make")(function* (options: Options = {}) {
  const engine = yield* Engine;
  const host = yield* Host;
  const probe = yield* NodeProbe;
  const operationRunner = yield* OperationRunner;
  const volumes = yield* Volumes;
  const managedFiles = yield* ManagedFiles;
  const reconciler = yield* UnitReconciler;
  const readDb = yield* ReadDb;
  const buildDisks = yield* BuildDisks;
  const logger = yield* Logger;
  const status = yield* Ref.make<EngineStatus>("offline");
  const passes = yield* Ref.make(0);
  const reconciles = yield* Ref.make(0);
  const healthAt = yield* Ref.make<number | null>(null);
  const healthEvery = yield* Ref.make(HEALTH_EVERY_MS);
  const healthMarkedDown = yield* Ref.make(false);
  const pollIntervalMs = options.pollIntervalMs ?? 5000;
  const backoffBaseMs = options.eventsBackoffBaseMs ?? 1000;
  const backoffMaxMs = options.eventsBackoffMaxMs ?? 60_000;
  const healthyMs = options.eventsHealthyMs ?? 60_000;
  const reconcileEveryMs = options.reconcileEveryMs ?? 30_000;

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

  const verify = Effect.gen(function* () {
    const answers = yield* engine.ping.pipe(Effect.andThen(engine.info), Effect.isSuccess);
    yield* Ref.set(status, answers ? "ready" : "offline");
    return answers;
  });

  const nodeHealth = Effect.tap(probe.runSystem, (report) =>
    Ref.set(
      healthEvery,
      report.checks.some((check) => check.status === "degraded")
        ? HEALTH_DEGRADED_EVERY_MS
        : HEALTH_EVERY_MS,
    ),
  );

  // Walks every volume, so it runs beside the passes: servers do not wait for it.
  const checkingCaps = yield* FiberHandle.make<void, never>();
  const capsUnapplied = yield* Ref.make(false);
  const checkCaps = Effect.gen(function* () {
    const escaped = yield* LostVolumes.findEscaped(engine, host, readDb, volumes.reapplyQuota);
    const hadUnapplied = yield* Ref.getAndSet(
      capsUnapplied,
      escaped.some((row) => row.unapplied === true),
    );
    yield* probe.reportEscaped(escaped);
    if (escaped.length > 0 || hadUnapplied) yield* nodeHealth;
  });

  const pass = Effect.fn("EngineWatcher.pass")(function* (full: boolean) {
    if (!(yield* verify)) return;
    if (full) {
      yield* Ref.update(passes, (n) => n + 1);
    }
    if (full) yield* step("volumes", LostVolumes.adopt(engine, host, readDb));
    yield* step("boot", reconciler.boot);
    const monoNow = yield* monoMillis;
    const lastHealth = yield* Ref.get(healthAt);
    const ranHealth =
      full || lastHealth === null || monoNow - lastHealth >= (yield* Ref.get(healthEvery));
    if (ranHealth) {
      yield* Ref.set(healthAt, monoNow);
      yield* step("nodeHealth", nodeHealth);
      yield* Ref.set(healthMarkedDown, false);
    }
    yield* Ref.update(reconciles, (n) => n + 1);
    if (full) {
      yield* reconciler.reconcileAll;
      yield* step("operations", operationRunner.resumeAll);
    } else {
      yield* reconciler.sweep;
    }
    // Cap edits whose kernel call failed converge on the next pass, not the next engine restart.
    yield* step("quotas", volumes.reconcilePendingQuotas);
    yield* step("builds", BuildObjects.sweep(engine, readDb, buildDisks));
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
      yield* Ref.set(status, "offline");
      if (!(yield* Ref.getAndSet(healthMarkedDown, true))) {
        yield* step("nodeHealthDown", Effect.flatMap(Clock.currentTimeMillis, probe.engineDown));
      }
      return;
    }
    if ((yield* Ref.get(status)) === "offline") {
      yield* Background.runOnly(recovering, { onlyIfMissing: true })(onEngineBack);
    }
  });

  const eventsLost = Effect.andThen(Ref.set(status, "offline"), onEngineBack);

  const start: Shape["start"] = Effect.gen(function* () {
    const activity = yield* reconciler.activity;
    const ends = yield* Ref.make(0);
    const subscribedAt = yield* Effect.flatMap(Clock.currentTimeMillis, Ref.make);
    const onEnded = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (now - (yield* Ref.get(subscribedAt)) >= healthyMs) yield* Ref.set(ends, 0);
      const before = yield* Ref.getAndUpdate(ends, (n) => n + 1);
      if (before > 0) {
        const delayMs = Math.min(backoffBaseMs * 2 ** Math.min(before - 1, 30), backoffMaxMs);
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
      Loops.repeat({ schedule: Schedule.spaced(Duration.millis(pollIntervalMs)) }),
      Background.forkScoped,
    );
    yield* Effect.sleep(Duration.millis(reconcileEveryMs)).pipe(
      Effect.andThen(
        Effect.flatMap(Ref.get(status), (now) => (now === "ready" ? reconcile : Effect.void)),
      ),
      Loops.forever,
      Background.forkScoped,
    );
  });

  return EngineWatcher.of({
    status: Ref.get(status),
    required: Effect.flatMap(Ref.get(status), (now) =>
      now === "ready"
        ? Effect.void
        : Effect.fail(EngineOffline.make({ operation: "an operation", cause: now })),
    ),
    onEngineBack,
    reconcile,
    passes: Ref.get(passes),
    reconciles: Ref.get(reconciles),
    start,
  });
});

export const layer = (options?: Options) => Layer.effect(EngineWatcher, make(options));
