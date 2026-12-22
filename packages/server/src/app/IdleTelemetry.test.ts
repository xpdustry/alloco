/**
 * What an idle node costs to watch. With servers running and nobody asking it anything, every
 * background loop still starts a trace of its own per pass, and most passes read the database.
 * `PASSES` lists how many traces each loop may start in ten idle minutes, so a loop that begins
 * to wake on something frequent (a metrics sample, a timer set too short) fails here instead of
 * filling a collector. `LABELS` does the same for metrics: a new label is a new row, on purpose.
 */
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import { Engine } from "#engine/Engine.ts";
import { FakeEngineControl } from "#engine/FakeEngine.ts";
import { ContainerId } from "#engine/Objects.ts";
import * as FakeHost from "#host/FakeHost.ts";
import * as ContainerSpec from "#lifecycle/ContainerSpec.ts";
import { UnitReconciler } from "#lifecycle/UnitReconciler.ts";
import * as TestStore from "#store/TestStore.ts";

import { booted, created, IMAGE, setUp } from "./TestNode.ts";

const SERVERS = ["lobby", "survival", "creative"];
const IDLE_MINUTES = 10;
const EVERY_30_S = IDLE_MINUTES * 2;
const EVERY_MINUTE = IDLE_MINUTES;

/**
 * Traces a loop may start in ten idle minutes, by the name of its root span, give or take the
 * one pass that lands on either end.
 */
const PASSES: Readonly<Record<string, number>> = {
  // The watcher has every server reconciled every 30 s, but a pass that finds nothing to do starts
  // no trace. A run counts as healthy once, which is something to do.
  "UnitReconciler.wakePass": SERVERS.length,
  "EngineWatcher.pass": EVERY_30_S,
  "DiscordDelivery.pass": EVERY_30_S,
  "alloco.db": EVERY_30_S,
  "BackupScheduler.tickOnce": EVERY_MINUTE,
  "Backups.settle": EVERY_MINUTE,
  "CommitCoordinator.run": EVERY_MINUTE,
  "Domains.checkAllIn": EVERY_MINUTE,
  "UpdateRecord.read": EVERY_MINUTE,
  "LocalStore.list": 2,
  "SystemBackups.readManifest": 2,
  "VolumeWatch.pass": 2,
  "TokenExpiry.pass": 1,
};
/** Every span of those traces together: what a collector takes in. */
const SPANS = 620;

const HTTP = ["method", "route", "status_class"];
/** A server's series: one per metric while it runs, named as its owner named it. */
const SERVER = ["organisation", "project", "server"];
/** The labels each metric may carry. None names a container, a person, a path or a message. */
const LABELS: Readonly<Record<string, ReadonlyArray<string>>> = {
  alloco_commit_duration_ms: [],
  alloco_commit_failures_total: ["kind"],
  alloco_commit_wait_ms: [],
  alloco_http_request_duration_ms: HTTP,
  alloco_http_requests_total: HTTP,
  alloco_operation_duration_ms: ["kind"],
  alloco_operations_total: ["kind", "state"],
  alloco_reconcile_actions_total: ["action"],
  alloco_reconcile_duration_ms: [],
  alloco_server_cpu_limit_cores: SERVER,
  alloco_server_cpu_seconds_total: SERVER,
  alloco_server_disk_read_bytes_total: SERVER,
  alloco_server_disk_written_bytes_total: SERVER,
  alloco_server_memory_bytes: SERVER,
  alloco_server_memory_limit_bytes: SERVER,
  alloco_server_network_receive_bytes_total: SERVER,
  alloco_server_network_transmit_bytes_total: SERVER,
  alloco_traces_split_total: ["parent", "reason"],
};

const server = (name: string) => ({
  name,
  kind: "app",
  process: { image: IMAGE, user: { uid: 1000, gid: 1000 }, cmd: ["serve"] },
  start: true,
});

layer(TestStore.platform, { buildPerTest: true })("idle telemetry", (it) => {
  it.effect("starts no more traces on an idle node than its loops are budgeted", () => {
    const roots = new Map<string, number>();
    let counting = false;
    let spans = 0;
    /** The name of each trace's root, and the trace of each engine call a pass made. */
    const rootOf = new Map<string, string>();
    const unpauses: Array<string> = [];
    const wakePasses: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        if (Option.isNone(options.parent)) rootOf.set(span.traceId, options.name);
        if (options.name === "FakeEngine.unpauseContainer") unpauses.push(span.traceId);
        if (options.name === "UnitReconciler.wakePass") wakePasses.push(span);
        if (counting) {
          spans += 1;
          if (Option.isNone(options.parent)) {
            roots.set(options.name, (roots.get(options.name) ?? 0) + 1);
          }
        }
        return span;
      },
    });
    return booted(
      Effect.gen(function* () {
        const node = yield* setUp();
        yield* Effect.forEach(SERVERS, (name) => created(node, server(name)), {
          concurrency: 1,
          discard: true,
        });
        // A cgroup to read, so each sample reaches the event bus as it does on a real host.
        const host = yield* FakeHost.FakeHostControl;
        const engine = yield* FakeEngineControl;
        const containers = yield* engine.created;
        yield* Effect.forEach(
          containers,
          ({ id }) =>
            host.setCgroup(
              ContainerSpec.cgroupPathOf("/sys/fs/cgroup", "cgroupfs", id),
              FakeHost.freshCgroup,
            ),
          { concurrency: 1, discard: true },
        );
        // Past what starting them set off.
        yield* TestClock.adjust("2 minutes");
        counting = true;
        yield* TestClock.adjust(`${IDLE_MINUTES} minutes`);
        counting = false;

        const over = Object.fromEntries(
          Array.from(roots).filter(([name, count]) => count > (PASSES[name] ?? -1) + 1),
        );
        assert.deepStrictEqual(over, {}, "a loop passes more often than budgeted, or has no row");
        assert.isAtMost(spans, SPANS);
        // A tracer that hears nothing would pass every budget above.
        assert.isAtLeast(roots.get("DiscordDelivery.pass") ?? 0, EVERY_30_S - 1);
        // A pass that acts is still traced: one that unpauses a server paused behind its back.
        const views = yield* (yield* UnitReconciler).views;
        const paused = Array.from(views.values()).find((unit) => unit.run !== null)?.run;
        if (paused === undefined || paused === null) return assert.fail("no server runs");
        yield* (yield* Engine).pauseContainer(ContainerId.make(paused.containerId));
        yield* TestClock.adjust("1 second");
        assert.deepStrictEqual(
          unpauses.map((trace) => rootOf.get(trace)),
          ["UnitReconciler.wakePass"],
        );
        // And one that fails, wherever it fails, so its warning has a trace to be found in.
        yield* engine.failNext("inspect container", SERVERS.length, "server");
        yield* TestClock.adjust("30 seconds");
        assert.isTrue(
          wakePasses.some(
            (span) => span.status._tag === "Ended" && Exit.isFailure(span.status.exit),
          ),
          "a failed pass leaves a failed trace",
        );

        const labels = new Map<string, Set<string>>();
        const series = new Map<string, number>();
        for (const metric of yield* Metric.snapshot) {
          const keys = labels.get(metric.id) ?? new Set<string>();
          for (const key of Object.keys(metric.attributes ?? {})) keys.add(key);
          labels.set(metric.id, keys);
          series.set(metric.id, (series.get(metric.id) ?? 0) + 1);
        }
        const unlisted = Array.from(labels, ([id, keys]) => ({
          id,
          known: LABELS[id] !== undefined,
          extra: Array.from(keys).filter((key) => LABELS[id]?.includes(key) !== true),
        })).filter(({ known, extra }) => !known || extra.length > 0);
        assert.deepStrictEqual(unlisted, [], "a metric or a label with no row");
        const perServer = Array.from(series).filter(([id]) => id.startsWith("alloco_server_"));
        assert.isNotEmpty(perServer, "the sampler reported the servers");
        assert.deepStrictEqual(
          perServer.filter(([, count]) => count !== SERVERS.length),
          [],
          "one series per running server and metric",
        );
      }),
      // As often as a real node samples: what wakes on a sample shows up as passes.
      { sampleIntervalMs: 2000 },
    ).pipe(Effect.withTracer(tracer), Effect.provideService(Metric.MetricRegistry, new Map()));
  });
});
