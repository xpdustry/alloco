import { Bytes, Gateway, Ids, RunLogQueries, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Argument, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Args from "./CliArgs.ts";
import * as Render from "./CliRender.ts";
import * as Res from "./CliResource.ts";

const exitText = (run: Runtime.UnitRun) =>
  run.exitedAt === null
    ? "running"
    : `${Render.orDash(run.cause)}${run.exitCode === null ? "" : ` (exit ${run.exitCode})`}`;

const showRuns = Render.tableAnswer(
  Runtime.UnitRunList,
  ["RUN", "STARTED", "EXITED", "ENDED BY", "LOGS"],
  (list) => list.runs,
  (run) => [
    run.id,
    Render.when(run.startedAt),
    Render.when(run.exitedAt),
    exitText(run),
    run.hasLogs ? "yes" : "-",
  ],
  { footer: (list) => (list.nextBefore === null ? [] : [`(older: --before ${list.nextBefore})`]) },
);

const logLines = (logs: Runtime.RunLogs) => [
  ...(logs.available ? [] : ["(the console no longer keeps all of this run's output)"]),
  ...(logs.truncated ? ["(earlier lines of this run were cut)"] : []),
  ...Arr.map(logs.lines, (line) =>
    Render.program(`${line.stream === "stdin" ? "> " : ""}${line.text}`),
  ),
];

const UnitLogs = Schema.Struct({
  runId: Schema.NullOr(Ids.RunId),
  ...Runtime.RunLogs.fields,
  note: Schema.optionalKey(Schema.String),
});

const showUnitLogs = Render.answer(UnitLogs, (logs) =>
  logs.runId === null
    ? ["(this unit has not run yet)"]
    : [...(logs.note === undefined ? [] : [`(${logs.note})`]), ...logLines(logs)],
);

export const runsCommand = Res.readCmd(
  "runs",
  "List container runs and exit reasons, newest first. Read a run with alloco unit logs UNIT RUN",
  {
    unit: Args.unit,
    before: Args.optFlag("before", Ids.RunId, "Pagination cursor (run_...)"),
    limit: Args.limit,
  },
  (api, { unit, before, limit }) =>
    api.runtime.listUnitRuns({
      params: { unitId: unit },
      query: Args.pickSome({ before, limit }),
    }),
  showRuns,
);

export const logsCommand = Res.readCmd(
  "logs",
  "Print console output for RUN or the latest run with logs. Find run IDs with alloco unit runs UNIT",
  {
    unit: Args.unit,
    run: Args.argument(
      "run",
      Ids.RunId,
      "Run ID (run_...); the newest run with output if omitted",
    ).pipe(Argument.optional),
    limit: Args.outputLimit("Newest lines to return"),
  },
  Effect.fnUntraced(function* (api, { unit, run, limit }) {
    if (Option.isSome(run)) {
      const logs = yield* api.runtime.readRunLogs({
        params: { unitId: unit, runId: run.value },
        query: Args.some("limit", limit),
      });
      return { runId: run.value, ...logs };
    }
    return yield* RunLogQueries.latestRunLogs(api, unit, Option.getOrUndefined(limit));
  }),
  showUnitLogs,
);

const showMetrics = Render.answer(Runtime.UnitMetricsSnapshot, ({ metrics }) => [
  ...Arr.match(metrics.samples, {
    onEmpty: () => ["(no live samples in the last hour)"],
    onNonEmpty: (samples) => {
      const sample = Arr.lastNonEmpty(samples);
      return Render.fields([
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
    },
  }),
  `(${metrics.samples.length} live samples, ${metrics.rollups.length} minute rollups; --json for all)`,
]);

export const metricsCommand = Res.readCmd(
  "metrics",
  "Show a unit's latest CPU, memory, network, and disk sample (--json: the live hour and 7 days of minutes)",
  {
    unit: Args.unit,
    since: Args.timeFlag("since", "Only samples and rollups after this ISO-8601 UTC time"),
  },
  (api, { unit, since }) =>
    api.runtime.getUnitMetrics({ params: { unitId: unit }, query: Args.some("since", since) }),
  showMetrics,
);

const showAccessLog = Render.answer(Gateway.AccessLogPage, (page) => [
  ...Arr.map(page.requests, Gateway.accessLogLine),
  ...(page.requests.length === 0 ? ["(no requests)"] : []),
  ...(page.next === null ? [] : [`(older: --cursor ${page.next})`]),
]);

export const accessLogCommand = Res.readCmd(
  "access-log",
  "Show the HTTP requests the gateway routed to a unit's domains, newest first (needs console.read)",
  {
    unit: Args.unit,
    since: Args.timeFlag("since", "Only requests answered at or after this ISO-8601 UTC time"),
    until: Args.timeFlag("until", "Only requests answered at or before this ISO-8601 UTC time"),
    status: Args.optFlag("status", Gateway.AccessLogStatus, "One status (404) or a class (5xx)"),
    host: Args.optFlag("host", Gateway.AccessLogHost, "Only requests to this domain"),
    method: Flag.String("method").pipe(
      Flag.withDescription("HTTP method, e.g. POST"),
      Flag.optional,
    ),
    path: Flag.String("path").pipe(
      Flag.withDescription("Case-insensitive substring matched against request path and query"),
      Flag.optional,
    ),
    limit: Args.intRange(
      "limit",
      { minimum: 1, maximum: Gateway.MAX_ACCESS_LOG_LIMIT },
      `Newest requests to return (up to ${Gateway.MAX_ACCESS_LOG_LIMIT})`,
    ),
    cursor: Args.optFlag("cursor", Gateway.AccessLogCursor, "Read on from a page's (older: ...)"),
  },
  (api, { unit, ...query }) =>
    api.gateway.readAccessLog({ params: { unitId: unit }, query: Args.pickSome(query) }),
  showAccessLog,
);
