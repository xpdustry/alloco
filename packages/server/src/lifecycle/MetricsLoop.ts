/**
 * 2-second metrics sampler for running units.
 *
 * Collects cgroup v2 and Docker counters into a 1-hour ring buffer, publishes `unit.metrics`, and
 * flushes 1-minute rollups to SQLite (7-day retention). Also feeds OOM samples to the reconciler,
 * re-zeros swap if `systemd` re-enables it, and stops units exceeding soft disk limits.
 */
import { Access, type Ids } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { SqlClient } from "effect/sql";

import { Authorizer, type ReadFailure, type Seen } from "#access/Authorizer.ts";
import type { Forbidden } from "#access/Errors.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import * as UnitConfig from "#catalog/UnitConfig.ts";
import { Engine } from "#engine/Engine.ts";
import { ContainerId, type ContainerStats } from "#engine/Objects.ts";
import { EventBus } from "#events/EventBus.ts";
import { Host } from "#host/Host.ts";
import type { CgroupMetrics } from "#host/Results.ts";
import { Logger } from "#observability/Logger.ts";
import { Volumes } from "#storage/Volumes.ts";
import { type CommitFailure, CommitCoordinator } from "#store/Commit.ts";
import type { NotFound } from "#store/Errors.ts";
import { ReadDb } from "#store/ReadDb.ts";
import * as Rows from "#store/Rows.ts";

import * as ContainerSpec from "./ContainerSpec.ts";
import { NodeProbe } from "./NodeProbe.ts";
import * as ReconcileRows from "./reconciler/ReconcileRows.ts";
import { UnitReconciler, type UnitRun, type UnitView } from "./UnitReconciler.ts";

interface Sample {
  readonly runId: Ids.RunId;
  readonly sampledAt: number;
  readonly intervalMs: number;
  readonly cpuCores: number;
  readonly memoryBytes: number;
  readonly rxBytesTotal: number;
  readonly txBytesTotal: number;
  readonly readBytesTotal: number;
  readonly writtenBytesTotal: number;
}

interface Counters {
  readonly rx: number;
  readonly tx: number;
  readonly read: number;
  readonly written: number;
}

interface Entry {
  readonly sample: Sample;
  /** Delta since the previous sample in the same run (summed into minute rollups). */
  readonly growth: Counters;
}

interface Rollup {
  readonly bucket: number;
  readonly cpuNanos: number;
  readonly memoryBytesMax: number;
  readonly rxBytes: number;
  readonly txBytes: number;
  readonly readBytes: number;
  readonly writtenBytes: number;
}

interface Metrics {
  readonly samples: ReadonlyArray<Sample>;
  readonly rollups: ReadonlyArray<Rollup>;
}

interface Shape {
  readonly tickOnce: Effect.Effect<void>;
  readonly flushRollups: Effect.Effect<void, CommitFailure>;
  readonly readMetrics: (
    principal: Principal,
    unitId: Ids.UnitId,
    options?: { readonly sinceMs?: number | undefined },
  ) => Effect.Effect<Seen<Metrics>, ReadFailure<Forbidden | NotFound>>;
  /** Starts sampling and rollup flushing loops for the lifetime of the scope. */
  readonly start: Effect.Effect<void, never, Scope.Scope>;
}

export class MetricsLoop extends Context.Service<MetricsLoop, Shape>()(
  "alloco/lifecycle/MetricsLoop",
) {}

export interface Options {
  readonly sampleIntervalMs?: number;
  readonly rollupIntervalMs?: number;
  readonly ringHorizonMs?: number;
  readonly rollupRetentionMs?: number;
  readonly cgroupRoot?: string;
}

const MINUTE_MS = 60_000;
const SAMPLE_TIMEOUT = Duration.seconds(10);
/** Bounded concurrency so a soft-limit graceful stop does not stall sampling other units. */
const SAMPLE_CONCURRENCY = 8;
const NANOS_PER_MILLI = 1_000_000;
const NANOS_PER_MICRO = 1000;

const RollupRow = Schema.Struct({
  bucket: Schema.Int,
  cpu_nanos: Schema.Int,
  memory_bytes_max: Schema.Int,
  rx_bytes: Schema.Int,
  tx_bytes: Schema.Int,
  read_bytes: Schema.Int,
  written_bytes: Schema.Int,
});

const bucketOf = (at: number) => Math.floor(at / MINUTE_MS) * MINUTE_MS;

const countersOf = (sample: Sample): Counters => ({
  rx: sample.rxBytesTotal,
  tx: sample.txBytesTotal,
  read: sample.readBytesTotal,
  written: sample.writtenBytesTotal,
});

/** Computes counter delta; a decrease indicates a reset so the full current value counts as growth. */
const grown = (now: number, before: number) => (now < before ? now : now - before);

const growthOf = (now: Counters, before: Counters | undefined): Counters =>
  before === undefined
    ? now
    : {
        rx: grown(now.rx, before.rx),
        tx: grown(now.tx, before.tx),
        read: grown(now.read, before.read),
        written: grown(now.written, before.written),
      };

const rollupOf = (bucket: number, entries: ReadonlyArray<Entry>): Rollup => {
  const sum = (pick: (growth: Counters) => number) =>
    Arr.reduce(entries, 0, (total, entry) => total + pick(entry.growth));
  return {
    bucket,
    cpuNanos: Math.round(
      Arr.reduce(
        entries,
        0,
        (total, { sample }) => total + sample.cpuCores * sample.intervalMs * NANOS_PER_MILLI,
      ),
    ),
    memoryBytesMax: Arr.reduce(entries, 0, (max, { sample }) => Math.max(max, sample.memoryBytes)),
    rxBytes: sum((growth) => growth.rx),
    txBytes: sum((growth) => growth.tx),
    readBytes: sum((growth) => growth.read),
    writtenBytes: sum((growth) => growth.written),
  };
};

const cpuNanosOf = (cgroup: Option.Option<CgroupMetrics>, stats: Option.Option<ContainerStats>) =>
  Option.match(
    Option.flatMap(cgroup, (found) => Option.fromNullishOr(found.cpu)),
    {
      onSome: (cpu) => cpu.usageUsec * NANOS_PER_MICRO,
      onNone: () =>
        Option.match(stats, { onNone: () => 0, onSome: (found) => found.cpuUsageNanos }),
    },
  );

interface Reading {
  readonly run: UnitRun;
  readonly at: number;
  readonly nanos: number;
  readonly previous: { readonly nanos: number; readonly at: number } | undefined;
  readonly fallbackIntervalMs: number;
  readonly cgroup: CgroupMetrics | undefined;
  readonly stats: ContainerStats | undefined;
}

const cpuCoresOf = (reading: Reading, elapsed: number) =>
  reading.previous === undefined || elapsed <= 0
    ? 0
    : Math.max(0, (reading.nanos - reading.previous.nanos) / (elapsed * NANOS_PER_MILLI));

const networkOf = (stats: ContainerStats | undefined) => ({
  rxBytesTotal: stats?.networks.rxBytes ?? 0,
  txBytesTotal: stats?.networks.txBytes ?? 0,
});

const ioOf = (cgroup: CgroupMetrics | undefined) => ({
  readBytesTotal: cgroup?.io?.readBytes ?? 0,
  writtenBytesTotal: cgroup?.io?.writeBytes ?? 0,
});

const sampleOf = (reading: Reading): Sample => {
  const { cgroup, stats } = reading;
  const elapsed = reading.previous === undefined ? 0 : reading.at - reading.previous.at;
  return {
    runId: reading.run.runId,
    sampledAt: reading.at,
    intervalMs: elapsed > 0 ? elapsed : reading.fallbackIntervalMs,
    cpuCores: cpuCoresOf(reading, elapsed),
    memoryBytes: cgroup?.memory.current ?? stats?.memoryBytes ?? 0,
    ...networkOf(stats),
    ...ioOf(cgroup),
  };
};

const make = Effect.fn("MetricsLoop.make")(function* (options: Options = {}) {
  const reconciler = yield* UnitReconciler;
  const host = yield* Host;
  const engine = yield* Engine;
  const bus = yield* EventBus;
  const probe = yield* NodeProbe;
  const volumes = yield* Volumes;
  const commits = yield* CommitCoordinator;
  const readDb = yield* ReadDb;
  const authorizer = yield* Authorizer;
  const logger = yield* Logger;
  const sampleIntervalMs = options.sampleIntervalMs ?? 2000;
  const rollupIntervalMs = options.rollupIntervalMs ?? MINUTE_MS;
  const ringHorizonMs = options.ringHorizonMs ?? 3_600_000;
  const rollupRetentionMs = options.rollupRetentionMs ?? 7 * 86_400_000;
  const cgroupRoot = options.cgroupRoot ?? "/sys/fs/cgroup";

  const ring = new Map<Ids.UnitId, ReadonlyArray<Entry>>();
  const cpuSeen = new Map<
    Ids.UnitId,
    { readonly runId: Ids.RunId; readonly nanos: number; readonly at: number }
  >();
  const countersSeen = new Map<
    Ids.UnitId,
    { readonly runId: Ids.RunId; readonly counters: Counters }
  >();
  const flushedThrough = new Map<Ids.UnitId, number>();

  const append = (unitId: Ids.UnitId, sample: Sample) => {
    const counters = countersOf(sample);
    const before = countersSeen.get(unitId);
    countersSeen.set(unitId, { runId: sample.runId, counters });
    const growth = growthOf(counters, before?.runId === sample.runId ? before.counters : undefined);
    ring.set(unitId, [...(ring.get(unitId) ?? []), { sample, growth }]);
  };

  const evict = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const views = yield* reconciler.views;
    for (const [unitId, entries] of ring) {
      const kept = Arr.filter(entries, (entry) => entry.sample.sampledAt > now - ringHorizonMs);
      const runs = (views.get(unitId)?.run ?? null) !== null;
      if (kept.length > 0 || runs) {
        ring.set(unitId, kept);
        continue;
      }
      ring.delete(unitId);
      cpuSeen.delete(unitId);
      countersSeen.delete(unitId);
      flushedThrough.delete(unitId);
    }
  });

  const publish = (unitId: Ids.UnitId, sample: Sample) =>
    bus.publishMetrics({
      type: "unit.metrics",
      scope: Access.unitScope(unitId),
      resourceId: unitId,
      data: { ...sample, sampledAt: DateTime.makeUnsafe(sample.sampledAt) },
    });

  /** Re-applies container limits when `systemctl daemon-reload` under systemd re-enables swap. */
  const rezeroSwap = Effect.fn("MetricsLoop.rezeroSwap")(function* (
    unit: UnitView,
    containerId: string,
    cgroup: CgroupMetrics,
    driver: string,
  ) {
    const swapMax = cgroup.memory.swapMax;
    // `"max"` means swap was re-enabled unbounded; `null` means the cgroup has no swap file.
    if (driver !== "systemd" || swapMax === null || swapMax === 0) return;
    const row = yield* readDb.read(ReconcileRows.readUnit(unit.unitId));
    if (Option.isNone(row)) return;
    const applied = row.value.limits;
    yield* engine.updateContainer(ContainerId.make(containerId), ContainerSpec.liveLimits(applied));
    // Mark saved limits applied since `updateContainer` just enforced them.
    yield* commits.commit(
      Effect.gen(function* () {
        const now = yield* ReconcileRows.readUnit(unit.unitId);
        const still = Option.exists(
          now,
          (found) =>
            found.facts.appliedContainerId === containerId &&
            found.limits.cpuMillis === applied.cpuMillis &&
            found.limits.memoryMiB === applied.memoryMiB &&
            found.limits.pidsLimit === applied.pidsLimit,
        );
        if (still) yield* UnitConfig.recordAppliedLimits(unit.unitId);
        return { result: undefined };
      }),
    );
    yield* logger.emit("unit.swap.rezeroed", { unitId: unit.unitId, swapMax }, "debug");
  });

  const checkDisk = Effect.fn("MetricsLoop.checkDisk")(function* (unitId: Ids.UnitId) {
    const over = yield* volumes.overCapVolumes(unitId);
    const soft = Arr.filter(over, (usage) => usage.source === "walk");
    if (soft.length > 0) yield* reconciler.stopForDiskLimit(unitId, soft);
  });

  const cgroupPaths = new Map<string, string>();
  const missingCgroups = new Set<string>();

  const cgroupOf = Effect.fn("MetricsLoop.cgroupOf")(function* (
    unit: UnitView,
    run: UnitRun,
    driver: string,
  ) {
    const known = cgroupPaths.get(run.containerId);
    const path =
      known ??
      (yield* ContainerSpec.resolveCgroupPath(
        { engine, host },
        cgroupRoot,
        driver,
        run.containerId,
      ));
    cgroupPaths.set(run.containerId, path);
    return yield* host.readCgroupMetrics(path).pipe(
      Effect.tap(() => Effect.sync(() => missingCgroups.delete(run.containerId))),
      Effect.asSome,
      Effect.catchTags({
        CgroupNotFound: () =>
          Effect.gen(function* () {
            cgroupPaths.delete(run.containerId);
            if (!missingCgroups.has(run.containerId)) {
              missingCgroups.add(run.containerId);
              yield* logger.emit("unit.cgroup.missing", { unitId: unit.unitId, path }, "warn");
            }
            return Option.none<CgroupMetrics>();
          }),
      }),
    );
  });

  const forgetGone = (running: ReadonlySet<string>) => {
    for (const containerId of cgroupPaths.keys()) {
      if (!running.has(containerId)) cgroupPaths.delete(containerId);
    }
    for (const containerId of missingCgroups) {
      if (!running.has(containerId)) missingCgroups.delete(containerId);
    }
  };

  const sampleMetrics = Effect.fn("MetricsLoop.sampleMetrics")(function* (
    unit: UnitView,
    run: UnitRun,
    driver: string | null,
  ) {
    const at = yield* Clock.currentTimeMillis;
    const cgroup =
      driver === null ? Option.none<CgroupMetrics>() : yield* cgroupOf(unit, run, driver);
    const stats = yield* Effect.option(engine.stats(ContainerId.make(run.containerId)));
    if (Option.isNone(cgroup) && Option.isNone(stats)) return;
    const previous = cpuSeen.get(unit.unitId);
    const nanos = cpuNanosOf(cgroup, stats);
    cpuSeen.set(unit.unitId, { runId: run.runId, nanos, at });
    const fromCgroup = Option.getOrUndefined(cgroup);
    const sample = sampleOf({
      run,
      at,
      nanos,
      previous: previous?.runId === run.runId ? previous : undefined,
      fallbackIntervalMs: sampleIntervalMs,
      cgroup: fromCgroup,
      stats: Option.getOrUndefined(stats),
    });
    append(unit.unitId, sample);
    yield* publish(unit.unitId, sample);
    const oomKill = fromCgroup?.memory.events?.oomKill;
    if (oomKill !== undefined) {
      yield* reconciler.oomSample({
        containerId: run.containerId,
        generation: run.generation,
        oomKill,
      });
    }
    if (fromCgroup !== undefined && driver !== null) {
      yield* rezeroSwap(unit, run.containerId, fromCgroup, driver).pipe(
        Effect.catch((error) =>
          logger.emit("unit.swap.failed", { unitId: unit.unitId, reason: error._tag }, "warn"),
        ),
      );
    }
  });

  const sampleUnit = (unit: UnitView, run: UnitRun, driver: string | null) =>
    sampleMetrics(unit, run, driver).pipe(
      Effect.timeoutOption(SAMPLE_TIMEOUT),
      Effect.flatMap((sampled) =>
        Option.isSome(sampled)
          ? Effect.void
          : logger.emit("unit.metrics.failed", { unitId: unit.unitId, reason: "timeout" }, "warn"),
      ),
      Effect.andThen(
        checkDisk(unit.unitId).pipe(
          Effect.catch((error) =>
            logger.emit(
              "unit.disk.checkFailed",
              { unitId: unit.unitId, reason: error._tag },
              "warn",
            ),
          ),
        ),
      ),
    );

  const tickOnce: Shape["tickOnce"] = Effect.gen(function* () {
    yield* evict;
    const views = yield* reconciler.views;
    const capabilities = yield* probe.capabilities;
    // Leave `driver` null until `NodeProbe` reports it to avoid guessing the wrong cgroup path on systemd.
    const driver = Option.match(capabilities, {
      onNone: () => null,
      onSome: (found) => found.cgroupDriver,
    });
    const running = Arr.flatMap(Array.from(views.values()), (unit) =>
      unit.run !== null && unit.state === "running" ? [[unit, unit.run] as const] : [],
    );
    forgetGone(new Set(Arr.map(running, ([, run]) => run.containerId)));
    yield* Effect.forEach(running, ([unit, run]) => sampleUnit(unit, run, driver), {
      concurrency: SAMPLE_CONCURRENCY,
      discard: true,
    });
  });

  const pendingRollups = (now: number) =>
    Arr.flatMap(Array.from(ring), ([unitId, entries]) => {
      const done = flushedThrough.get(unitId) ?? Number.NEGATIVE_INFINITY;
      const current = bucketOf(now);
      const buckets = Arr.dedupe(
        Arr.filter(
          Arr.map(entries, (entry) => bucketOf(entry.sample.sampledAt)),
          (bucket) => bucket > done && bucket < current,
        ),
      );
      return Arr.map(buckets, (bucket) => ({
        unitId,
        rollup: rollupOf(
          bucket,
          Arr.filter(entries, (entry) => bucketOf(entry.sample.sampledAt) === bucket),
        ),
      }));
    });

  const flushRollups: Shape["flushRollups"] = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const pending = pendingRollups(now);
    yield* commits.commit(
      SqlClient.SqlClient.use((sql) =>
        Effect.gen(function* () {
          yield* Effect.forEach(
            pending,
            ({ unitId, rollup }) => sql`
            INSERT INTO metric_rollups
              (unit_id, bucket, cpu_nanos, memory_bytes_max, rx_bytes, tx_bytes, read_bytes,
                written_bytes)
            VALUES (${unitId}, ${rollup.bucket}, ${rollup.cpuNanos}, ${rollup.memoryBytesMax},
              ${rollup.rxBytes}, ${rollup.txBytes}, ${rollup.readBytes}, ${rollup.writtenBytes})
            ON CONFLICT (unit_id, bucket) DO UPDATE SET
              cpu_nanos = excluded.cpu_nanos, memory_bytes_max = excluded.memory_bytes_max,
              rx_bytes = excluded.rx_bytes, tx_bytes = excluded.tx_bytes,
              read_bytes = excluded.read_bytes, written_bytes = excluded.written_bytes
          `,
            { concurrency: 1, discard: true },
          );
          yield* sql`DELETE FROM metric_rollups WHERE bucket < ${now - rollupRetentionMs}`;
          return { result: undefined };
        }),
      ),
    );
    for (const { unitId, rollup } of pending) {
      flushedThrough.set(unitId, Math.max(flushedThrough.get(unitId) ?? 0, rollup.bucket));
    }
  });

  const readMetrics: Shape["readMetrics"] = (principal, unitId, readOptions) =>
    Effect.andThen(
      evict,
      authorizer
        .read(principal, (viewer) =>
          SqlClient.SqlClient.use((sql) =>
            Effect.andThen(
              viewer.require("power.read", { unit: unitId }),
              sql`
            SELECT bucket, cpu_nanos, memory_bytes_max, rx_bytes, tx_bytes, read_bytes, written_bytes
            FROM metric_rollups WHERE unit_id = ${unitId} AND bucket >= ${readOptions?.sinceMs ?? 0}
            ORDER BY bucket
          `.pipe(Rows.all(RollupRow)),
            ),
          ),
        )
        .pipe(
          Effect.map(({ cursor, value }) => ({
            cursor,
            value: {
              samples: Arr.map(
                Arr.filter(
                  ring.get(unitId) ?? [],
                  (entry) => entry.sample.sampledAt >= (readOptions?.sinceMs ?? 0),
                ),
                (entry) => entry.sample,
              ),
              rollups: Arr.map(value, (row) => ({
                bucket: row.bucket,
                cpuNanos: row.cpu_nanos,
                memoryBytesMax: row.memory_bytes_max,
                rxBytes: row.rx_bytes,
                txBytes: row.tx_bytes,
                readBytes: row.read_bytes,
                writtenBytes: row.written_bytes,
              })),
            },
          })),
        ),
    );

  const start: Shape["start"] = Effect.asVoid(
    Effect.all(
      [
        Effect.forkScoped(
          Effect.repeat(tickOnce, Schedule.spaced(Duration.millis(sampleIntervalMs))),
        ),
        Effect.forkScoped(
          Effect.repeat(
            flushRollups.pipe(
              Effect.catch((error) =>
                logger.emit("unit.metrics.flushFailed", { reason: error._tag }, "warn"),
              ),
            ),
            Schedule.spaced(Duration.millis(rollupIntervalMs)),
          ),
        ),
      ],
      { concurrency: 1 },
    ),
  );

  return MetricsLoop.of({ tickOnce, flushRollups, readMetrics, start });
});

export const layer = (options?: Options) => Layer.effect(MetricsLoop, make(options));
