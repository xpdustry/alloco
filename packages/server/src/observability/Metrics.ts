/**
 * OTLP metric instruments. Keep every attribute in a small fixed set (never IDs, users, requests,
 * or raw paths) to bound series cardinality. The one exception is servers: their series carry the
 * organisation, project and server names, one set per running server, removed once it stops.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";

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
  description: "Commits that rolled back, by why.",
  incremental: true,
});

export const reconcileDuration = Metric.histogram("alloco_reconcile_duration_ms", {
  description: "One reconcile pass over one unit: read, decide, record and act.",
  boundaries: LONG_MS,
});

const reconcileActions = Metric.counter("alloco_reconcile_actions_total", {
  description: "Docker actions reconcile passes took, by action.",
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

const serverCpu = Metric.counter("alloco_server_cpu_seconds_total", {
  description: "CPU time a running server used, by organisation, project and server.",
  incremental: true,
});

const serverCpuLimit = Metric.gauge("alloco_server_cpu_limit_cores", {
  description: "The CPU limit of a running server, in cores.",
});

const serverMemory = Metric.gauge("alloco_server_memory_bytes", {
  description: "Memory a running server uses, page cache included, as its cgroup counts it.",
});

const serverMemoryLimit = Metric.gauge("alloco_server_memory_limit_bytes", {
  description: "The memory limit of a running server.",
});

const serverReceived = Metric.counter("alloco_server_network_receive_bytes_total", {
  description: "Bytes a running server received over the network.",
  incremental: true,
});

const serverTransmitted = Metric.counter("alloco_server_network_transmit_bytes_total", {
  description: "Bytes a running server sent over the network.",
  incremental: true,
});

const serverRead = Metric.counter("alloco_server_disk_read_bytes_total", {
  description: "Bytes a running server read from disk.",
  incremental: true,
});

const serverWritten = Metric.counter("alloco_server_disk_written_bytes_total", {
  description: "Bytes a running server wrote to disk.",
  incremental: true,
});

const SERVER_METRICS: ReadonlyArray<Metric.Metric<number, unknown>> = [
  serverCpu,
  serverCpuLimit,
  serverMemory,
  serverMemoryLimit,
  serverReceived,
  serverTransmitted,
  serverRead,
  serverWritten,
];

/** The names a server's series go by, as people know it: the same as its logs'. */
export interface Server {
  readonly organisation: string;
  readonly project: string;
  readonly server: string;
}

/** What a server used since its previous sample, and where it stands now. */
export interface ServerSample {
  readonly cpuSeconds: number;
  readonly cpuLimitCores: number;
  readonly memoryBytes: number;
  readonly memoryLimitBytes: number;
  readonly receivedBytes: number;
  readonly transmittedBytes: number;
  readonly readBytes: number;
  readonly writtenBytes: number;
}

export const serverSampled = (server: Server, sample: ServerSample) => {
  const attributes = { ...server };
  const at = <S>(metric: Metric.Metric<number, S>, value: number) =>
    Metric.update(Metric.withAttributes(metric, attributes), value);
  return Effect.all(
    [
      at(serverCpu, sample.cpuSeconds),
      at(serverCpuLimit, sample.cpuLimitCores),
      at(serverMemory, sample.memoryBytes),
      at(serverMemoryLimit, sample.memoryLimitBytes),
      at(serverReceived, sample.receivedBytes),
      at(serverTransmitted, sample.transmittedBytes),
      at(serverRead, sample.readBytes),
      at(serverWritten, sample.writtenBytes),
    ],
    { concurrency: 1, discard: true },
  );
};

/** Drops a server's series once it stops or is renamed, so no stale line outlives it. */
export const serverGone = (server: Server) => {
  const attributes = { ...server };
  return Effect.forEach(
    SERVER_METRICS,
    (metric) => Metric.remove(Metric.withAttributes(metric, attributes)),
    { concurrency: 1, discard: true },
  );
};

export type Component = "alloco" | "gateway";

const componentCpu = Metric.counter("alloco_component_cpu_seconds_total", {
  description: "CPU time used by the node or its gateway.",
  incremental: true,
});

const componentMemory = Metric.gauge("alloco_component_memory_bytes", {
  description: "Memory used by the node or its gateway, including page cache.",
});

const componentRead = Metric.counter("alloco_component_disk_read_bytes_total", {
  description: "Bytes the node or its gateway read from disk.",
  incremental: true,
});

const componentWritten = Metric.counter("alloco_component_disk_written_bytes_total", {
  description: "Bytes the node or its gateway wrote to disk.",
  incremental: true,
});

/** Drop unavailable readings, including all four when the container disappears. */
export const componentSampled = (
  component: Component,
  sample: {
    readonly cpuSeconds: number | null;
    readonly memoryBytes: number | null;
    readonly readBytes: number | null;
    readonly writtenBytes: number | null;
  } | null,
) => {
  const at = <S>(metric: Metric.Metric<number, S>, value: number | null | undefined) => {
    const series = Metric.withAttributes(metric, { component });
    return value === null || value === undefined
      ? Metric.remove(series)
      : Metric.update(series, value);
  };
  return Effect.all(
    [
      at(componentCpu, sample?.cpuSeconds),
      at(componentMemory, sample?.memoryBytes),
      at(componentRead, sample?.readBytes),
      at(componentWritten, sample?.writtenBytes),
    ],
    { concurrency: 1, discard: true },
  );
};

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

const statusClass = (status: number) => `${Math.trunc(status / 100)}xx`;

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

export type CommitFailureKind =
  | "busy"
  | "full"
  | "store_error"
  | "failpoint"
  | "refused"
  | "defect";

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
