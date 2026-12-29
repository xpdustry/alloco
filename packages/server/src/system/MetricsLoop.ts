/**
 * What every running server uses, read from its cgroup every two seconds: an hour of samples in
 * memory, minutes in `metric_rollup` for a week, and OTLP counters. It also stops a server that
 * is over a disk limit no kernel quota enforces.
 */
import { Access, Catalog, Ids } from "@alloco/contract";
import { EventBus } from "@alloco/core/events/EventBus.ts";
import * as Background from "@alloco/core/fibers/Background.ts";
import * as Loops from "@alloco/core/fibers/Loops.ts";
import { Logger } from "@alloco/core/observability/Logger.ts";
import * as Metrics from "@alloco/core/observability/Metrics.ts";
import * as Cgroups from "@alloco/runtime/engine/Cgroups.ts";
import { Engine } from "@alloco/runtime/engine/Engine.ts";
import { ContainerId, type ContainerTraffic } from "@alloco/runtime/engine/EngineTypes.ts";
import { Host } from "@alloco/runtime/host/Host.ts";
import type { CgroupMetrics } from "@alloco/runtime/host/HostResults.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { Authorizer } from "#access/Authorizer.ts";
import type { Principal } from "#access/PrincipalLoader.ts";
import { CaddyContainer } from "#domains/CaddyContainer.ts";
import { Volumes } from "#storage/Volumes.ts";
import { CommitCoordinator } from "#store/Commit.ts";
import { ReadDb } from "#store/ReadDb.ts";
import { ReadSql } from "#store/ReadSql.ts";
import * as Rows from "#store/Rows.ts";
import { WriteSql } from "#store/WriteSql.ts";
import { UnitContainers } from "#units/UnitContainers.ts";
import { UnitReconciler, type UnitRun } from "#units/UnitReconciler.ts";

import { NodeCapabilities } from "./NodeCapabilities.ts";

export interface Options {
  readonly sampleIntervalMs?: number;
}

const MINUTE_MS = 60_000;
const SAMPLES_KEPT_MS = 60 * MINUTE_MS;
const ROLLUPS_KEPT_MS = 7 * 24 * 60 * MINUTE_MS;
/** How long the next sample waits for a source that stopped answering, before it goes without. */
const HOLD_MS = 10_000;
const SAMPLE_TIMEOUT = Duration.seconds(10);
/** Volume walks are cached for a minute anyway. */
const DISK_CHECK_EVERY_MS = 30_000;

/** What a container used since it started. */
interface Totals {
  readonly cpuNanos: number;
  readonly rxBytes: number;
  readonly txBytes: number;
  readonly readBytes: number;
  readonly writtenBytes: number;
}

const NOTHING: Totals = { cpuNanos: 0, rxBytes: 0, txBytes: 0, readBytes: 0, writtenBytes: 0 };

/** `undefined` is a source that did not answer, never 0: its next answer would count as new use. */
type Readings = { readonly [K in keyof Totals]: number | undefined };

const readingsOf = ({ cpu, io }: CgroupMetrics, traffic: ContainerTraffic | null): Readings => ({
  cpuNanos: cpu === null ? undefined : cpu.usageUsec * 1000,
  rxBytes: traffic?.rxBytes,
  txBytes: traffic?.txBytes,
  readBytes: io?.readBytes,
  writtenBytes: io?.writeBytes,
});

/** Each source's last reading, and the totals they add up to. */
interface Counted {
  readonly seen: {
    readonly [K in keyof Totals]: { readonly value: number; readonly at: number } | undefined;
  };
  readonly totals: Totals;
}

/**
 * Adds what was used since each source's last reading. A first reading may span days, so it is only
 * where to count from, unless the container started since the last sample. So is one that fell,
 * because its counter started over.
 */
const count = (
  before: Counted | undefined,
  now: Readings,
  at: number,
  { isNew = false }: { readonly isNew?: boolean } = {},
) => {
  const used = Record.map(NOTHING, (_, key) => {
    const from = before === undefined && isNew ? 0 : before?.seen[key]?.value;
    const to = now[key];
    return from === undefined || to === undefined ? 0 : Math.max(0, to - from);
  });
  const counted: Counted = {
    seen: Record.map(NOTHING, (_, key) => {
      const value = now[key];
      return value === undefined ? before?.seen[key] : { value, at };
    }),
    totals: Record.map(NOTHING, (_, key) =>
      before === undefined ? (now[key] ?? 0) : before.totals[key] + used[key],
    ),
  };
  return { used, counted };
};

/** The time between two readings of a source: 0 without both. */
const spanOf = (before: Counted, now: Counted, key: keyof Totals) => {
  const [from, to] = [before.seen[key]?.at, now.seen[key]?.at];
  return from === undefined || to === undefined ? 0 : to - from;
};

/** What to add to the graphs for the last `interval`: of a growth that took longer, its share. */
const growthIn = (interval: number, before: Counted, now: Counted): Totals =>
  Record.map(NOTHING, (_, key) => {
    const growth = now.totals[key] - before.totals[key];
    const span = spanOf(before, now, key);
    return span > interval ? Math.round((growth * interval) / span) : growth;
  });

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

const Rollup = Schema.Struct({
  bucket: Schema.Int,
  cpuNanos: Schema.Int,
  memoryBytesMax: Schema.Int,
  rxBytes: Schema.Int,
  txBytes: Schema.Int,
  readBytes: Schema.Int,
  writtenBytes: Schema.Int,
});
type Rollup = typeof Rollup.Type;

const bucketOf = (at: number) => Math.floor(at / MINUTE_MS) * MINUTE_MS;

const addTo = (sum: Rollup | undefined, bucket: number, used: Totals, memory: number): Rollup => ({
  bucket,
  memoryBytesMax: Math.max(sum?.memoryBytesMax ?? 0, memory),
  ...Record.map(NOTHING, (_, key) => (sum?.[key] ?? 0) + used[key]),
});

/** What the loop remembers of one server. */
interface Tracked {
  readonly samples: Array<Sample>;
  /** Minutes not in SQLite yet. */
  readonly rollups: Map<number, Rollup>;
  last?: {
    readonly runId: Ids.RunId;
    readonly counted: Counted;
    /** The newest sample, and what was counted then. */
    readonly shown: { readonly sample: Sample; readonly counted: Counted };
  };
  diskChecked?: { readonly runId: Ids.RunId; readonly at: number };
  exported?: Metrics.Server;
  /** The run already reported to be without a cgroup. */
  unmeasured?: Ids.RunId;
}

const NamedRow = Schema.Struct({
  id: Ids.UnitId,
  organisation: Schema.String,
  project: Schema.String,
  server: Schema.String,
  limits: Schema.fromJsonString(Catalog.UnitLimits),
});

/** Every server's names, and the limits its container runs under. */
const readNamed = ReadSql.use((sql) =>
  sql`
    SELECT u.id, o.name AS organisation, p.name AS project, u.name AS server,
      coalesce(u.applied_limits_json, u.limits_json) AS limits
    FROM unit u JOIN project p ON p.id = u.project_id JOIN organisation o ON o.id = p.organisation_id
    WHERE u.deleted_at IS NULL
  `.pipe(Rows.all(NamedRow)),
).pipe(
  Effect.map(
    (rows) =>
      new Map(
        rows.map(({ id, limits, organisation, project, server }) => [
          id,
          {
            limits,
            // Alloco's own series are under @system, which an organisation may also be called.
            server: {
              organisation: organisation.replace(/^@+system$/u, "@$&"),
              project,
              server,
            },
          },
        ]),
      ),
  ),
);
type Named = Effect.Success<typeof readNamed> extends Map<Ids.UnitId, infer A> ? A : never;

const make = Effect.fn("MetricsLoop.make")(function* ({ sampleIntervalMs = 2000 }: Options = {}) {
  const reconciler = yield* UnitReconciler;
  const host = yield* Host;
  const engine = yield* Engine;
  const bus = yield* EventBus;
  const node = yield* NodeCapabilities;
  const gateway = yield* Effect.serviceOption(CaddyContainer);
  const volumes = yield* Volumes;
  const containers = yield* UnitContainers;
  const commits = yield* CommitCoordinator;
  const readDb = yield* ReadDb;
  const authorizer = yield* Authorizer;
  const logger = yield* Logger;
  const units = new Map<Ids.UnitId, Tracked>();
  const repairs = yield* FiberMap.make<Ids.UnitId>();
  /** The sampling itself has no spans: what it leads to starts a trace of its own. */
  const traced = Effect.withTracerEnabled(true);

  /**
   * Re-applies a container's limits when something else on the host gave it swap. Beside the
   * sampling, which one slow engine call would otherwise hold up for every server.
   */
  const takeSwapBack = (unitId: Ids.UnitId, swapMax: number | "max") =>
    containers.applyLimits(unitId).pipe(
      Effect.andThen(logger.emit("unit.swap.rezeroed", { unitId, swapMax }, "debug")),
      Effect.withSpan("MetricsLoop.takeSwapBack"),
      traced,
      Effect.catch(({ _tag }) => logger.emit("unit.swap.failed", { unitId, reason: _tag }, "warn")),
      Background.run(repairs, unitId, { onlyIfMissing: true }),
    );

  const sample = Effect.fn("MetricsLoop.sample")(function* (
    unitId: Ids.UnitId,
    { runId, containerId }: UnitRun,
    { server, limits }: Named,
    unit: Tracked,
  ) {
    const cgroup = yield* host.readCgroupMetrics(Cgroups.containerPath(containerId));
    const traffic = yield* Effect.orElseSucceed(
      engine.traffic(ContainerId.make(containerId)),
      () => null,
    );
    const at = yield* Clock.currentTimeMillis;
    const last = unit.last?.runId === runId ? unit.last : undefined;
    const readings = readingsOf(cgroup, traffic);
    const isNew = unit.last !== undefined;
    const { used, counted } = count(last?.counted, readings, at, { isNew });
    const before = last?.shown;
    const memoryBytes = cgroup.memory.current ?? before?.sample.memoryBytes ?? 0;
    const bucket = bucketOf(at);
    unit.rollups.set(bucket, addTo(unit.rollups.get(bucket), bucket, used, memoryBytes));
    const interval = at - (before?.sample.sampledAt ?? at);
    const isMissing = Record.some(
      counted.seen,
      (seen, key) => seen !== undefined && readings[key] === undefined,
    );
    if (before !== undefined && isMissing && interval < HOLD_MS) {
      unit.last = { runId, counted, shown: before };
    } else {
      const grown = before === undefined ? NOTHING : growthIn(interval, before.counted, counted);
      const taken: Sample = {
        runId,
        sampledAt: at,
        intervalMs: interval > 0 ? interval : sampleIntervalMs,
        cpuCores:
          before !== undefined && interval > 0 && spanOf(before.counted, counted, "cpuNanos") > 0
            ? grown.cpuNanos / (interval * 1_000_000)
            : (before?.sample.cpuCores ?? 0),
        memoryBytes,
        rxBytesTotal: (before?.sample.rxBytesTotal ?? counted.totals.rxBytes) + grown.rxBytes,
        txBytesTotal: (before?.sample.txBytesTotal ?? counted.totals.txBytes) + grown.txBytes,
        readBytesTotal:
          (before?.sample.readBytesTotal ?? counted.totals.readBytes) + grown.readBytes,
        writtenBytesTotal:
          (before?.sample.writtenBytesTotal ?? counted.totals.writtenBytes) + grown.writtenBytes,
      };
      unit.last = { runId, counted, shown: { sample: taken, counted } };
      unit.samples.push(taken);
      yield* bus.publishMetrics({
        type: "unit.metrics",
        scope: Access.unitScope(unitId),
        resourceId: unitId,
        data: { ...taken, sampledAt: DateTime.makeUnsafe(at) },
      });
    }
    unit.exported = server;
    const { max, swapMax } = cgroup.memory;
    yield* Metrics.serverSampled(server, {
      cpuSeconds: used.cpuNanos / 1e9,
      cpuLimitCores: limits.cpuMillis / 1000,
      memoryBytes,
      memoryLimitBytes: typeof max === "number" ? max : limits.memoryMiB * 1024 * 1024,
      receivedBytes: used.rxBytes,
      transmittedBytes: used.txBytes,
      readBytes: used.readBytes,
      writtenBytes: used.writtenBytes,
    });
    if (swapMax !== null && swapMax !== 0) yield* takeSwapBack(unitId, swapMax);
  });

  const checkDisk = Effect.fn("MetricsLoop.checkDisk")(function* (
    unitId: Ids.UnitId,
    { runId }: UnitRun,
    unit: Tracked,
  ) {
    const at = yield* Clock.currentTimeMillis;
    const { diskChecked: last } = unit;
    if (last?.runId === runId && at - last.at < DISK_CHECK_EVERY_MS) return;
    const over = yield* volumes.overCapVolumes(unitId);
    if (over.length > 0) yield* traced(reconciler.stopForDiskLimit(unitId, runId, over));
    unit.diskChecked = { runId, at };
  });

  const watch = (unitId: Ids.UnitId, run: UnitRun, named: Named, unit: Tracked) => {
    const failed = (event: string) =>
      Effect.catch(({ _tag }: { readonly _tag: string }) =>
        logger.emit(event, { unitId, reason: _tag }, "warn"),
      );
    return Effect.all(
      [
        sample(unitId, run, named, unit).pipe(
          Effect.timeout(SAMPLE_TIMEOUT),
          Effect.andThen(Effect.sync(() => delete unit.unmeasured)),
          Effect.catchTags({
            CgroupNotFound: ({ path }) => {
              if (unit.unmeasured === run.runId) return Effect.void;
              unit.unmeasured = run.runId;
              return logger.emit("unit.cgroup.missing", { unitId, path }, "warn");
            },
          }),
          failed("unit.metrics.failed"),
        ),
        checkDisk(unitId, run, unit).pipe(failed("unit.disk.checkFailed")),
      ],
      { concurrency: "unbounded", discard: true },
    );
  };

  /** Alloco and its gateway. Both use the host's network, which cannot be told apart by container. */
  const components = new Map<string, { readonly key: string; readonly counted: Counted }>();
  const sampleComponent = Effect.fnUntraced(function* (
    name: "alloco" | "gateway",
    /** `key` changes when the counters of the same container start over. */
    instance: { path: string; key: string; cpuLimitCores: number | null } | null,
  ) {
    const server = { organisation: "@system", project: "alloco", server: name };
    const read =
      instance === null
        ? Option.none()
        : yield* Effect.option(host.readCgroupMetrics(instance.path));
    if (instance === null || Option.isNone(read)) {
      if (components.delete(name)) yield* Metrics.serverGone(server);
      return;
    }
    const { memory } = read.value;
    const at = yield* Clock.currentTimeMillis;
    const last = components.get(name);
    const { used, counted } = count(
      last?.key === instance.key ? last.counted : undefined,
      readingsOf(read.value, null),
      at,
    );
    components.set(name, { key: instance.key, counted });
    yield* Metrics.serverSampled(server, {
      cpuSeconds: used.cpuNanos / 1e9,
      cpuLimitCores: instance.cpuLimitCores,
      memoryBytes: memory.current,
      memoryLimitBytes: typeof memory.max === "number" ? memory.max : null,
      receivedBytes: null,
      transmittedBytes: null,
      readBytes: used.readBytes,
      writtenBytes: used.writtenBytes,
    });
  });

  const tickOnce = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const id = yield* node.nodeContainerId;
    yield* sampleComponent(
      "alloco",
      id === undefined ? null : { path: Cgroups.nodePath(id), key: id, cpuLimitCores: null },
    );
    const instance = Option.isSome(gateway) ? yield* gateway.value.instance : null;
    yield* sampleComponent(
      "gateway",
      instance && { ...instance, path: Cgroups.containerPath(instance.id) },
    );

    const running = [...(yield* reconciler.views).values()].flatMap(({ unitId, state, run }) =>
      run !== null && state === "running" ? [{ unitId, run }] : [],
    );
    const names = running.length === 0 ? new Map<never, never>() : yield* readDb.read(readNamed);
    const isRunning = new Set(running.map(({ unitId }) => unitId));
    for (const [unitId, unit] of units) {
      const { samples, rollups, exported } = unit;
      const kept = samples.findIndex(({ sampledAt }) => sampledAt > now - SAMPLES_KEPT_MS);
      samples.splice(0, kept === -1 ? samples.length : kept);
      const server = isRunning.has(unitId) ? names.get(unitId)?.server : undefined;
      // Before any sample: a name one server gave up may already be another's.
      if (exported !== undefined && !Equal.equals(exported, server)) {
        delete unit.exported;
        yield* Metrics.serverGone(exported);
      }
      if (server === undefined && samples.length === 0 && rollups.size === 0) units.delete(unitId);
    }
    yield* Effect.forEach(
      running,
      ({ unitId, run }) => {
        const named = names.get(unitId);
        if (named === undefined) return Effect.void;
        const unit = units.get(unitId) ?? { samples: [], rollups: new Map() };
        units.set(unitId, unit);
        return watch(unitId, run, named, unit);
      },
      { concurrency: 8, discard: true },
    );
  }).pipe(
    Effect.catch(({ _tag }) => logger.emit("unit.metrics.tickFailed", { reason: _tag }, "warn")),
    Effect.withTracerEnabled(false),
  );

  const flushRollups = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const finished = [...units].flatMap(([unitId, { rollups }]) =>
      [...rollups.values()]
        .filter(({ bucket }) => bucket < bucketOf(now))
        .map((rollup) => ({ unitId, rollup, rollups })),
    );
    // While the store refuses writes, this commit is what tells readiness that it writes again.
    const refusing = yield* commits.refusing;
    if (finished.length === 0 && Option.isNone(refusing)) return;
    yield* commits.commit(
      WriteSql.use((sql) =>
        Effect.gen(function* () {
          for (const { unitId, rollup } of finished) {
            yield* sql`
              INSERT OR REPLACE INTO metric_rollup (unit_id, bucket, cpu_nanos, memory_bytes_max,
                rx_bytes, tx_bytes, read_bytes, written_bytes)
              SELECT id, ${rollup.bucket}, ${rollup.cpuNanos}, ${rollup.memoryBytesMax},
                ${rollup.rxBytes}, ${rollup.txBytes}, ${rollup.readBytes}, ${rollup.writtenBytes}
              FROM unit WHERE id = ${unitId}
            `;
          }
          yield* sql`DELETE FROM metric_rollup WHERE bucket < ${now - ROLLUPS_KEPT_MS}`;
          return { result: undefined };
        }),
      ),
    );
    for (const { rollup, rollups } of finished) rollups.delete(rollup.bucket);
  });

  const readMetrics = Effect.fn("MetricsLoop.readMetrics")(function* (
    principal: Principal,
    unitId: Ids.UnitId,
    { sinceMs = 0 }: { readonly sinceMs?: number | undefined } = {},
  ) {
    const { cursor, value: rollups } = yield* authorizer.read(principal, (viewer) =>
      Effect.andThen(
        viewer.require("power.read", { unit: unitId }),
        ReadSql.use((sql) =>
          sql`
            SELECT bucket, cpu_nanos AS cpuNanos, memory_bytes_max AS memoryBytesMax,
              rx_bytes AS rxBytes, tx_bytes AS txBytes, read_bytes AS readBytes,
              written_bytes AS writtenBytes
            FROM metric_rollup WHERE unit_id = ${unitId} AND bucket >= ${sinceMs} ORDER BY bucket
          `.pipe(Rows.all(Rollup)),
        ),
      ),
    );
    const samples = units.get(unitId)?.samples.filter(({ sampledAt }) => sampledAt >= sinceMs);
    return { cursor, value: { samples: samples ?? [], rollups } };
  });

  const start = Effect.gen(function* () {
    yield* tickOnce.pipe(
      Loops.repeat({ schedule: Schedule.spaced(Duration.millis(sampleIntervalMs)) }),
      Background.forkScoped,
    );
    yield* flushRollups.pipe(
      Effect.catch(({ _tag }) => logger.emit("unit.metrics.flushFailed", { reason: _tag }, "warn")),
      Loops.repeat({ schedule: Schedule.spaced(Duration.millis(MINUTE_MS)) }),
      Background.forkScoped,
    );
  });

  return { tickOnce, flushRollups, readMetrics, start };
});

export class MetricsLoop extends Context.Service<MetricsLoop>()("alloco/system/MetricsLoop", {
  make,
}) {}

export const layer = (options?: Options) => Layer.effect(MetricsLoop, make(options));
