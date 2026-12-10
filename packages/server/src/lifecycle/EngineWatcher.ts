/**
 * Monitors Docker daemon availability and drives recovery passes.
 *
 * Runs a full engine-back pass whenever Docker reconnects or the events stream drops (node probes,
 * full unit reconciliation, operation recovery, storage/build cleanup), and lightweight periodic
 * reconciliation sweeps in between (including immediate sweeps on host wake or operation lock changes).
 * Rejects rootless daemons without mutating state.
 */
import { CpuSet } from "@alloco/contract/pure";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { BuildDisks } from "#builds/BuildDisks.ts";
import * as BuildObjects from "#builds/BuildObjects.ts";
import { HostCores } from "#catalog/NodeCores.ts";
import { Engine } from "#engine/Engine.ts";
import { EngineOffline } from "#engine/Errors.ts";
import * as LockOrder from "#locks/LockOrder.ts";
import { Logger } from "#observability/Logger.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import { ManagedFiles, unitsWithDueRedactions } from "#storage/ManagedFiles.ts";
import { Volumes } from "#storage/Volumes.ts";
import { ReadDb } from "#store/ReadDb.ts";

import { NodeProbe } from "./NodeProbe.ts";
import { UnitReconciler } from "./UnitReconciler.ts";

type EngineStatus = "offline" | "rootless" | "ready";

interface Shape {
  readonly status: Effect.Effect<EngineStatus>;
  /** Fails with `EngineOffline` unless the engine is currently reachable and rootful. */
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
   * Starts periodic engine pings, event-stream drop recovery (with exponential backoff), periodic
   * reconciliations, and wake detection for the lifetime of the scope.
   */
  readonly start: Effect.Effect<void, never, Scope.Scope>;
}

export class EngineWatcher extends Context.Service<EngineWatcher, Shape>()(
  "alloco/lifecycle/EngineWatcher",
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

/** Wall-vs-monotonic clock drift threshold indicating the host suspended between ticks. */
const WAKE_SLACK_MS = 15_000;
/** Node probe cadence while the engine is online (must stay below `STALE_AFTER_MS`). */
const HEALTH_EVERY_MS = 15 * 60_000;

const make = Effect.fn("EngineWatcher.make")(function* (options: Options = {}) {
  const engine = yield* Engine;
  const probe = yield* NodeProbe;
  const operationRunner = yield* OperationRunner;
  const volumes = yield* Volumes;
  const managedFiles = yield* ManagedFiles;
  const reconciler = yield* UnitReconciler;
  const readDb = yield* ReadDb;
  const buildDisks = yield* BuildDisks;
  const logger = yield* Logger;
  const hostCores = yield* HostCores;
  const coresSeen = yield* Ref.make<string | null>(null);
  const status = yield* Ref.make<EngineStatus>("offline");
  const passes = yield* Ref.make(0);
  const reconciles = yield* Ref.make(0);
  const healthAt = yield* Ref.make<number | null>(null);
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

  /** Docker counts CPUs its own way; a count unlike the usable cores is worth one line, once. */
  const noteCores = Effect.fn("EngineWatcher.noteCores")(function* (engineCpus: number) {
    const { cores: usable, fresh } = yield* hostCores.usable;
    if (!fresh) return;
    const seen = `${engineCpus}/${CpuSet.format(usable)}`;
    if (engineCpus === 0 || engineCpus === usable.length) return;
    if ((yield* Ref.getAndSet(coresSeen, seen)) === seen) return;
    yield* logger.emit(
      "node.cores.differ",
      { engineCpus, usable: CpuSet.format(usable), count: usable.length },
      "info",
    );
  });

  const verify = Effect.gen(function* () {
    const info = yield* engine.ping.pipe(Effect.andThen(engine.info), Effect.option);
    if (Option.isNone(info)) {
      yield* Ref.set(status, "offline");
      return false;
    }
    if (info.value.rootless) {
      yield* Ref.set(status, "rootless");
      yield* logger.emit("engine.rootless", { serverVersion: info.value.serverVersion }, "warn");
      return false;
    }
    yield* Ref.set(status, "ready");
    yield* noteCores(info.value.ncpu);
    return true;
  });

  const pass = Effect.fn("EngineWatcher.pass")(function* (full: boolean) {
    if (!(yield* verify)) return;
    if (full) {
      yield* Ref.update(passes, (n) => n + 1);
    }
    yield* step("boot", reconciler.boot);
    const monoNow = yield* monoMillis;
    const lastHealth = yield* Ref.get(healthAt);
    if (full || lastHealth === null || monoNow - lastHealth >= HEALTH_EVERY_MS) {
      yield* Ref.set(healthAt, monoNow);
      yield* step("nodeHealth", probe.runSystem);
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
  });

  const mutex = yield* LockOrder.mutex(LockOrder.Locks.engineRecovery);
  const due = yield* Ref.make<"none" | "light" | "full">("none");
  const trigger = (full: boolean) =>
    Effect.andThen(
      Ref.update(due, (current) => (full || current === "full" ? "full" : "light")),
      mutex.withPermit(
        Effect.flatMap(Ref.getAndSet(due, "none"), (kind) =>
          kind === "none" ? Effect.void : pass(kind === "full"),
        ),
      ),
    );
  const onEngineBack = trigger(true);
  const reconcile = trigger(false);

  // Run engine-back passes off the ping loop so subsequent ticks still detect engine outages.
  const recovering = yield* FiberHandle.make<void, never>();

  const lastTick = yield* Ref.make<{ readonly wall: number; readonly mono: number } | null>(null);

  /** Detects host suspend/resume by comparing wall-clock advance against the frozen monotonic clock. */
  const woke = Effect.gen(function* () {
    const wall = yield* Clock.currentTimeMillis;
    const mono = yield* monoMillis;
    const last = yield* Ref.getAndSet(lastTick, { wall, mono });
    return last !== null && wall - last.wall - (mono - last.mono) > WAKE_SLACK_MS;
  });

  const tick = Effect.gen(function* () {
    const slept = yield* woke;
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
      yield* FiberHandle.run(recovering, onEngineBack.pipe(LockOrder.detached), {
        onlyIfMissing: true,
      });
    } else if (slept) {
      yield* logger.emit("engine.reconcile.woke", {}, "debug");
      yield* FiberHandle.run(recovering, reconcile.pipe(LockOrder.detached), {
        onlyIfMissing: true,
      });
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
    yield* operationRunner.holdChanges.pipe(Stream.runForEach(reconciler.wake), Effect.forkScoped);
    yield* Stream.fromSubscription(activity).pipe(
      Stream.runForEach((entry) => {
        if (entry._tag === "eventsEnded") return onEnded;
        return entry._tag === "observed" ? Ref.set(ends, 0) : Effect.void;
      }),
      Effect.forkScoped,
    );
    yield* tick.pipe(
      Effect.repeat(Schedule.spaced(Duration.millis(pollIntervalMs))),
      Effect.forkScoped,
    );
    yield* Effect.sleep(Duration.millis(reconcileEveryMs)).pipe(
      Effect.andThen(
        Effect.flatMap(Ref.get(status), (now) => (now === "ready" ? reconcile : Effect.void)),
      ),
      Effect.forever,
      Effect.forkScoped,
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
