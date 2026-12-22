import { Gateway, Ids, Runtime } from "@alloco/contract";
import { Bytes } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import { Argument, Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Args from "./Args.ts";
import * as Calls from "./Calls.ts";
import * as Render from "./Render.ts";

const exitText = (run: Runtime.UnitRun) =>
  run.exitedAt === null
    ? "running"
    : `${Render.orDash(run.cause)}${run.exitCode === null ? "" : ` (exit ${run.exitCode})`}`;

const showRuns = Render.answer(Runtime.UnitRunList, (list) => [
  ...Render.table(
    ["RUN", "STARTED", "EXITED", "ENDED BY", "LOGS"],
    Arr.map(list.runs, (run) => [
      run.id,
      Render.when(run.startedAt),
      Render.when(run.exitedAt),
      exitText(run),
      run.hasLogs ? "yes" : "-",
    ]),
  ),
  ...(list.nextBefore === null ? [] : [`(older: --before ${list.nextBefore})`]),
]);

const logLines = (logs: Runtime.RunLogs) => [
  ...(logs.available ? [] : ["(the console no longer keeps all of this run's output)"]),
  ...(logs.truncated ? ["(earlier lines of this run were cut)"] : []),
  ...Arr.map(logs.lines, (line) =>
    Render.program(`${line.stream === "stdin" ? "> " : ""}${line.text}`),
  ),
];

const UnitLogs = Schema.Struct({ runId: Schema.NullOr(Ids.RunId), ...Runtime.RunLogs.fields });

const showUnitLogs = Render.answer(UnitLogs, (logs) =>
  logs.runId === null ? ["(this unit has not run yet)"] : logLines(logs),
);

export const runsCommand = Command.make(
  "runs",
  {
    unit: Args.unit,
    before: Args.flag("before", Ids.RunId, "Pagination cursor (run_...)").pipe(Flag.optional),
    limit: Args.limit,
  },
  ({ unit, before, limit }) =>
    Calls.read(
      (api) =>
        api.runtime.listUnitRuns({
          params: { unitId: unit },
          query: { ...Args.some("before", before), ...Args.some("limit", limit) },
        }),
      showRuns,
    ),
).pipe(
  Command.withDescription(
    "List container runs and exit reasons, newest first. Read a run with alloco unit logs UNIT RUN",
  ),
);

/** `unit logs`: the place people look first. Without a run it reads the newest one that kept output. */
export const logsCommand = Command.make(
  "logs",
  {
    unit: Args.unit,
    run: Args.argument(
      "run",
      Ids.RunId,
      "Run ID (run_...); the newest run with output if omitted",
    ).pipe(Argument.optional),
    limit: Args.outputLimit("Newest lines to return"),
  },
  ({ unit, run, limit }) =>
    Calls.read(
      Effect.fnUntraced(function* (api) {
        if (Option.isSome(run)) {
          const logs = yield* api.runtime.readRunLogs({
            params: { unitId: unit, runId: run.value },
            query: Args.some("limit", limit),
          });
          return { runId: run.value, ...logs };
        }
        let fallback: {
          readonly runId: Ids.RunId;
          readonly lines: Runtime.RunLogs["lines"];
          readonly truncated: boolean;
          readonly available: boolean;
        } | null = null;
        let before: Ids.RunId | undefined = undefined;
        let newestWithoutLogs: Ids.RunId | null = null;
        for (;;) {
          const page: {
            readonly runs: ReadonlyArray<Runtime.UnitRun>;
            readonly nextBefore: Ids.RunId | null;
          } = yield* api.runtime.listUnitRuns({
            params: { unitId: unit },
            query: before === undefined ? {} : { before },
          });
          if (newestWithoutLogs === null && page.runs[0] !== undefined) {
            newestWithoutLogs = page.runs[0].id;
          }
          for (const candidate of Arr.filter(page.runs, (each) => each.hasLogs)) {
            const logs = yield* api.runtime.readRunLogs({
              params: { unitId: unit, runId: candidate.id },
              query: Args.some("limit", limit),
            });
            if (logs.lines.length > 0) return { runId: candidate.id, ...logs };
            fallback ??= { runId: candidate.id, ...logs };
          }
          if (page.nextBefore === null) break;
          before = page.nextBefore;
        }
        if (fallback !== null) return fallback;
        if (newestWithoutLogs === null) {
          return { runId: null, lines: [], truncated: false, available: true };
        }
        const logs = yield* api.runtime.readRunLogs({
          params: { unitId: unit, runId: newestWithoutLogs },
          query: Args.some("limit", limit),
        });
        return { runId: newestWithoutLogs, ...logs };
      }),
      showUnitLogs,
    ),
).pipe(
  Command.withDescription(
    "Print console output for RUN or the latest run with logs. Find run IDs with alloco unit runs UNIT",
  ),
);

const sampleLines = (sample: Runtime.MetricSample) =>
  Render.fields([
    ["sampled", Render.when(sample.sampledAt)],
    ["run", sample.runId],
    ["cpu", `${sample.cpuCores.toFixed(2)} cores`],
    ["memory", Bytes.format(sample.memoryBytes)],
    [
      "network",
      `${Bytes.format(sample.rxBytesTotal)} in, ${Bytes.format(sample.txBytesTotal)} out`,
    ],
    [
      "disk",
      `${Bytes.format(sample.readBytesTotal)} read, ${Bytes.format(sample.writtenBytesTotal)} written`,
    ],
  ]);

const showMetrics = Render.answer(Runtime.UnitMetricsSnapshot, ({ metrics }) => [
  ...Arr.match(metrics.samples, {
    onEmpty: () => ["(no live samples in the last hour)"],
    onNonEmpty: (samples) => sampleLines(Arr.lastNonEmpty(samples)),
  }),
  `(${metrics.samples.length} live samples, ${metrics.rollups.length} minute rollups; --json for all)`,
]);

export const metricsCommand = Command.make(
  "metrics",
  {
    unit: Args.unit,
    since: Flag.String("since").pipe(
      Flag.withMetavar("ISO"),
      Flag.withDescription("Only samples and rollups after this ISO-8601 UTC time"),
      Flag.mapEffect(Args.parse(Schema.DateTimeUtcFromString, "--since")),
      Flag.optional,
    ),
  },
  ({ unit, since }) =>
    Calls.read(
      (api) =>
        api.runtime.getUnitMetrics({ params: { unitId: unit }, query: Args.some("since", since) }),
      showMetrics,
    ),
).pipe(
  Command.withDescription(
    "Show a unit's latest CPU, memory, network, and disk sample (--json: the live hour and 7 days of minutes)",
  ),
);

const showAccessLog = Render.answer(Gateway.AccessLogPage, (page) => [
  // Plain lines are escaped whole: a client chose the URI, styles and all.
  ...Arr.map(page.requests, Gateway.accessLogLine),
  ...(page.requests.length === 0 ? ["(no requests)"] : []),
  ...(page.next === null ? [] : [`(older: --cursor ${page.next})`]),
]);

const timeFlag = (name: string, description: string) =>
  Flag.String(name).pipe(
    Flag.withMetavar("ISO"),
    Flag.withDescription(description),
    Flag.mapEffect(Args.parse(Schema.DateTimeUtcFromString, `--${name}`)),
    Flag.optional,
  );

/** `unit access-log`: what the gateway saw of a unit's web traffic, one request a line. */
export const accessLogCommand = Command.make(
  "access-log",
  {
    unit: Args.unit,
    since: timeFlag("since", "Only requests answered at or after this ISO-8601 UTC time"),
    until: timeFlag("until", "Only requests answered at or before this ISO-8601 UTC time"),
    status: Args.flag("status", Gateway.AccessLogStatus, "One status (404) or a class (5xx)").pipe(
      Flag.optional,
    ),
    host: Args.flag("host", Gateway.AccessLogHost, "Only requests to this domain").pipe(
      Flag.optional,
    ),
    method: Flag.String("method").pipe(
      Flag.withDescription("HTTP method, e.g. POST"),
      Flag.optional,
    ),
    path: Flag.String("path").pipe(
      Flag.withDescription("Only requests whose path or query holds this, ignoring case"),
      Flag.optional,
    ),
    limit: Flag.Int("limit").pipe(
      Flag.withDescription(`Newest requests to return (up to ${Gateway.MAX_ACCESS_LOG_LIMIT})`),
      Flag.mapEffect(
        Args.parse(
          Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Gateway.MAX_ACCESS_LOG_LIMIT })),
          "--limit",
        ),
      ),
      Flag.optional,
    ),
    cursor: Args.flag("cursor", Gateway.AccessLogCursor, "Read on from a page's (older: ...)").pipe(
      Flag.optional,
    ),
  },
  ({ unit, since, until, status, host, method, path, limit, cursor }) =>
    Calls.read(
      (api) =>
        api.gateway.readAccessLog({
          params: { unitId: unit },
          query: {
            ...Args.some("since", since),
            ...Args.some("until", until),
            ...Args.some("status", status),
            ...Args.some("host", host),
            ...Args.some("method", method),
            ...Args.some("path", path),
            ...Args.some("limit", limit),
            ...Args.some("cursor", cursor),
          },
        }),
      showAccessLog,
    ),
).pipe(
  Command.withDescription(
    "Show the HTTP requests the gateway routed to a unit's domains, newest first (needs console.read)",
  ),
);
