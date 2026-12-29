/**
 * OTLP metric instruments. Keep every attribute in a small fixed set (never IDs, users, requests,
 * or raw paths) to bound series cardinality. The one exception is servers: their series carry the
 * organisation, project and server names, one set per running server, removed once it stops.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";
import * as Struct from "effect/Struct";

const LATENCY_MS = Metric.boundariesFromIterable([
  1, 2.5, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10_000, 30_000,
]);

const LONG_MS = Metric.boundariesFromIterable([
  10, 50, 100, 500, 1000, 5000, 10_000, 30_000, 60_000, 90_000, 120_000, 180_000, 240_000, 300_000,
  900_000, 1_800_000, 3_600_000,
]);

const httpRequests = Metric.counter("alloco_http_requests_total", {
  description: "HTTP requests answered, by method, route template and status class.",
  incremental: true,
});

const httpRequestDuration = Metric.histogram("alloco_http_request_duration_ms", {
  description:
    "Time from a request's arrival to its response, by method, route template and status class.",
  boundaries: LATENCY_MS,
});

export const commitWait = Metric.histogram("alloco_commit_wait_ms", {
  description: "Time a commit waited for the one write transaction.",
  boundaries: LATENCY_MS,
});

export const commitDuration = Metric.histogram("alloco_commit_duration_ms", {
  description:
    "Time a commit held the writer: its transaction, retries after a busy database, and its hot updates.",
  boundaries: LATENCY_MS,
});

const commitFailures = Metric.counter("alloco_commit_failures_total", {
  description:
    "Commits the store failed: busy, full, a store error, a failpoint or a defect. Domain errors are not counted.",
  incremental: true,
});

export const reconcileDuration = Metric.histogram("alloco_reconcile_duration_ms", {
  description: "One reconcile pass over one unit: read, decide, record and act.",
  boundaries: LONG_MS,
});

const reconcileActions = Metric.counter("alloco_reconcile_actions_total", {
  description: "Engine actions reconcile passes took, by action.",
  incremental: true,
});

const operations = Metric.counter("alloco_operations_total", {
  description: "Operations that ended, by kind and how.",
  incremental: true,
});

const operationDuration = Metric.histogram("alloco_operation_duration_ms", {
  description: "Time from an operation's submission to its end, by kind.",
  boundaries: LONG_MS,
});

/** Server identity in OTLP. The virtual alloco project uses the reserved @system organisation. */
export interface Server {
  readonly organisation: string;
  readonly project: string;
  readonly server: string;
}

const total = (name: string, description: string) =>
  Metric.counter(`alloco_server_${name}`, { description, incremental: true });
const reading = (name: string, description: string) =>
  Metric.gauge(`alloco_server_${name}`, { description });

const serverMetrics = {
  cpuSeconds: total(
    "cpu_seconds_total",
    "CPU time a running server used, by organisation, project and server.",
  ),
  cpuLimitCores: reading("cpu_limit_cores", "The CPU limit of a running server, in cores."),
  memoryBytes: reading(
    "memory_bytes",
    "Memory a running server uses, page cache included, as its cgroup counts it.",
  ),
  memoryLimitBytes: reading("memory_limit_bytes", "The memory limit of a running server."),
  receivedBytes: total(
    "network_receive_bytes_total",
    "Bytes a running server received over the network.",
  ),
  transmittedBytes: total(
    "network_transmit_bytes_total",
    "Bytes a running server sent over the network.",
  ),
  readBytes: total("disk_read_bytes_total", "Bytes a running server read from disk."),
  writtenBytes: total("disk_written_bytes_total", "Bytes a running server wrote to disk."),
};

/** What a server used since its previous sample, and where it stands now: `null` if unknown. */
export type ServerSample = Readonly<Record<keyof typeof serverMetrics, number | null>>;

const update = <S>(metric: Metric.Metric<number, S>, server: Server, value: number | null) => {
  const series = Metric.withAttributes(metric, { ...server });
  return value === null ? Metric.remove(series) : Metric.update(series, value);
};

const updateServer = (server: Server, valueOf: (name: keyof ServerSample) => number | null) =>
  Effect.forEach(
    Struct.keys(serverMetrics),
    (name) => update<unknown>(serverMetrics[name], server, valueOf(name)),
    { concurrency: 1, discard: true },
  );

export const serverSampled = (server: Server, sample: ServerSample) =>
  updateServer(server, (name) => sample[name]);

/** Drops a server's series once it stops or is renamed, so no stale line outlives it. */
export const serverGone = (server: Server) => updateServer(server, () => null);

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

/** 499 means the client hung up, not that it asked wrongly, so it stays out of `4xx`. */
const statusClass = (status: number) =>
  status === 499 ? "client_closed" : `${Math.trunc(status / 100)}xx`;

export const httpRequest = (request: {
  readonly method: string;
  /** Route template or fixed name; never a raw client path. */
  readonly route: string;
  readonly status: number;
  readonly durationMs: number;
}) => {
  const attributes = {
    method: METHODS.has(request.method) ? request.method : "OTHER",
    route: request.route,
    status_class: statusClass(request.status),
  };
  return Effect.andThen(
    Metric.update(Metric.withAttributes(httpRequests, attributes), 1),
    Metric.update(Metric.withAttributes(httpRequestDuration, attributes), request.durationMs),
  );
};

export type CommitFailureKind = "busy" | "full" | "store_error" | "failpoint" | "defect";

export const commitFailed = (kind: CommitFailureKind) =>
  Metric.update(Metric.withAttributes(commitFailures, { kind }), 1);

export const reconcileAction = (action: string) =>
  Metric.update(Metric.withAttributes(reconcileActions, { action }), 1);

export type OperationEnd = "succeeded" | "failed" | "cancelled";

export const operationEnded = (operation: {
  readonly kind: string;
  readonly state: OperationEnd;
  readonly durationMs: number;
}) =>
  Effect.andThen(
    Metric.update(
      Metric.withAttributes(operations, { kind: operation.kind, state: operation.state }),
      1,
    ),
    Metric.update(
      Metric.withAttributes(operationDuration, { kind: operation.kind }),
      operation.durationMs,
    ),
  );

/** Records elapsed milliseconds since `start` (`Clock.currentTimeNanos`) in `histogram`. */
export const since = (histogram: Metric.Metric<number, unknown>, start: bigint) =>
  Effect.flatMap(Clock.currentTimeNanos, (now) =>
    Metric.update(histogram, Number(now - start) / 1_000_000),
  );

export const timed =
  (histogram: Metric.Metric<number, unknown>) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    Effect.flatMap(Clock.currentTimeNanos, (start) =>
      Effect.onExit(self, () => since(histogram, start)),
    );
