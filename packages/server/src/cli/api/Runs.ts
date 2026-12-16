import { Ids, Runtime } from "@alloco/contract";
import { Bytes } from "@alloco/contract/pure";
import * as Arr from "effect/Array";
import { Argument, Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Args from "./Args.ts";
import * as Calls from "./Calls.ts";
import * as Parents from "./Parents.ts";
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

const showRunLogs = Render.answer(Runtime.RunLogs, logLines);

const UnitLogs = Schema.Struct({ runId: Schema.NullOr(Ids.RunId), ...Runtime.RunLogs.fields });

const showUnitLogs = Render.answer(UnitLogs, (logs) =>
  logs.runId === null ? ["(this unit has not run yet)"] : logLines(logs),
);

const runList = Command.make(
  "list",
  {
    unit: Args.unitFlag,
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
).pipe(Command.withDescription("List a unit's container runs and how each ended, newest first"));

const runLogs = Command.make(
  "logs",
  {
    run: Args.argument("run", Ids.RunId, "Run ID (run_...)"),
    limit: Args.outputLimit("Newest lines to return"),
  },
  ({ run, limit }) =>
    Calls.read(
      (api) =>
        Effect.flatMap(Parents.unitOf(api, run), (unitId) =>
          api.runtime.readRunLogs({
            params: { unitId, runId: run },
            query: Args.some("limit", limit),
          }),
        ),
      showRunLogs,
    ),
).pipe(Command.withDescription("Print one run's console output, as the console still keeps it"));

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
    "Print a unit's console output from its newest run, or from RUN (same as `unit run logs`)",
  ),
);

export const runCommand = Command.make("run").pipe(
  Command.withDescription("Inspect a unit's past and current container runs"),
  Command.withSubcommands([runList, runLogs]),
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
