import {
  Catalog,
  Console,
  Exec,
  Gateway,
  Ids,
  Printable,
  RunLogQueries,
  Runtime,
} from "@alloco/contract";
import { Tool, Toolkit } from "effect/ai";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { boundedDomain } from "./ConfigTools.ts";
import {
  ACCESS_LOG_PAGE,
  CHANGES,
  EXEC_MS,
  MAX_LOG_LINES,
  MAX_TEXT_CHARS,
  METRIC_POINTS,
  READS,
  RawParams,
  RunId,
  UnitParams,
  type V1,
  call,
  change,
  changed,
  fitting,
  ifReadable,
  limitUpTo,
  plain,
  tool,
} from "./ToolHelpers.ts";

const UnitDetail = Schema.Struct({
  unit: Catalog.Unit,
  ports: Catalog.UnitPort.pipe(Schema.Array, Schema.NullOr),
  domains: Gateway.Domain.pipe(Schema.Array, Schema.NullOr),
});

export const definitions = [
  tool("alloco_unit_get", READS, {
    description:
      "Read a server's state, limits, process, mounts, ports and domains. Hidden fields are null. A missing or hidden server returns 404. For HTTP domains check `verification` and `lastCheck` for DNS answers and warnings. For a `waiting` server, `unit.runtime.cause` says `Waiting for its dependencies.` or `Waiting for its turn to start.` Check the servers in `unit.startsAfter` to see which are ready. Check `unit.config.process.readiness` for the startup check and `unit.runtime.readinessProbe` for the last result, if any. Once the check passes, `unit.runtime.ready` stays true for that run and `unit.runtime.readyAt` records when it passed. `unit.runtime.readyLate` is true when the run is not ready after its timeout: read its logs. alloco stops probing once the run is ready.",
    parameters: Schema.Struct(UnitParams),
    success: UnitDetail,
  }),
  tool("alloco_unit_power", CHANGES, {
    description: `Start, stop or restart a server, or cancel its wait for dependencies. Manual starts bypass the automatic start queue. Check readiness and the reason for a wait or failure with alloco_unit_get. Check alloco_alerts_list for problems.`,
    parameters: Schema.Struct({ ...UnitParams, action: Runtime.PowerAction }),
    success: changed(Runtime.PowerActionResult),
  }),
  tool("alloco_console_send", CHANGES, {
    description: `Send a command line to a running unit's console. Returns the command echo's \`seq\`; pass it as \`after\` to alloco_console_output to read replies.`,
    parameters: Schema.Struct({
      ...UnitParams,
      command: Console.ConsoleCommand.fields.command.annotate({
        description: "Command line to write to stdin.",
      }),
    }),
    success: changed(Console.ConsoleCommandSent),
  }),
  tool("alloco_console_output", READS, {
    description: `Read a unit's console lines after \`after\` (oldest first). Read on with \`after\` set to the last line's \`seq\`; \`latestSeq\` is the newest line held, \`truncated\` that lines after the cursor were pruned. To look further back, pass \`before\` set to \`oldestSeq\`: it returns the newest lines before it, and fewer than \`limit\` with \`more\` false means nothing older is kept. At most ${MAX_TEXT_CHARS} characters per call: \`more\` says lines were left out to fit; read on from the last (or, with \`before\`, the oldest) line returned.`,
    parameters: Schema.Struct({
      ...UnitParams,
      after: Schema.optionalKey(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
          description: "Return lines after this seq.",
        }),
      ),
      before: Schema.optionalKey(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
          description: "Return the newest lines before this seq, to read further back.",
        }),
      ),
      limit: limitUpTo(MAX_LOG_LINES, "lines"),
      ...RawParams,
    }),
    success: Schema.Struct({
      ...Console.ConsoleOutput.fields,
      more: Schema.Boolean.annotate({ description: "Lines were left out to fit this call." }),
    }),
  }),
  tool("alloco_unit_exec", CHANGES, {
    description: `Run one command inside a running unit's container as the unit's user, e.g. to inspect files, processes or a database: \`cmd\` is the program and its arguments, run without a shell (wrap in \`["sh", "-c", "..."]\` for pipes), without a terminal and with no stdin. Returns \`exitCode\`, \`stdout\` and \`stderr\`, each cut to \`maxOutputBytes\` (\`*Truncated\` says so). Past \`timeoutMs\` alloco kills it, best effort, and \`timedOut\` is true; \`killed: false\` then means it may still be running. Refused \`unit_not_running\` unless the unit runs, \`exec_limit\` past 2 at once per unit or 8 per node, and in organisations that only run recipes; recorded in the unit's history without its arguments. Needs \`console.exec\` on the unit, one permission held whole by one role or token grant: the command can read its secrets and change its files.`,
    parameters: Schema.Struct({
      ...UnitParams,
      cmd: Exec.ExecRequest.fields.cmd,
      workdir: Exec.ExecRequest.fields.workdir,
      env: Exec.ExecRequest.fields.env,
      timeoutMs: Schema.optionalKey(
        Schema.Int.check(
          Schema.isBetween({ minimum: Exec.EXEC_BOUNDS.timeoutMs.min, maximum: EXEC_MS.max }),
        ).annotate({
          description: `Milliseconds the command may run (default ${EXEC_MS.default}, at most ${EXEC_MS.max}).`,
        }),
      ),
      maxOutputBytes: Schema.optionalKey(
        Schema.Int.check(
          Schema.isBetween({
            minimum: Exec.EXEC_BOUNDS.outputBytes.min,
            maximum: MAX_TEXT_CHARS / 2,
          }),
        ).annotate({
          description: `Most bytes kept of stdout, and of stderr (default and at most ${MAX_TEXT_CHARS / 2}).`,
        }),
      ),
      ...RawParams,
    }),
    success: changed(Exec.ExecResult),
  }),
  tool("alloco_unit_runs", READS, {
    description:
      "List a unit's container runs, newest first, with exit code and `cause` (crash, oom, planned_stop...). A crash followed by a newer run is a restart alloco made. Read a run's output with alloco_run_logs; pass `nextBefore` as `before` to paginate.",
    parameters: Schema.Struct({
      ...UnitParams,
      before: Schema.optionalKey(
        Ids.RunId.annotate({ description: "Pagination cursor from nextBefore (run_...)." }),
      ),
      limit: limitUpTo(Runtime.MAX_PAGE_LIMIT, "runs"),
    }),
    success: Runtime.UnitRunList,
  }),
  tool("alloco_run_logs", READS, {
    description: `Read the newest console lines of one run (oldest first), e.g. why a crashed run exited. Without \`runId\`, reads the latest run: the newest that kept any output, else the newest. The answer's \`runId\` says which run it read; for a server that has never run it is null, with no lines. \`truncated\`: earlier lines were cut; \`available\` false: the console no longer keeps them. At most ${MAX_TEXT_CHARS} characters per call.`,
    parameters: Schema.Struct({
      ...UnitParams,
      runId: Schema.optionalKey(
        RunId.annotate({
          description: "Run ID (run_...) from alloco_unit_runs; the latest run if omitted.",
        }),
      ),
      limit: limitUpTo(MAX_LOG_LINES, "lines"),
      ...RawParams,
    }),
    success: Schema.Struct({
      runId: Schema.NullOr(Ids.RunId),
      ...Runtime.RunLogs.fields,
      note: Schema.optionalKey(Schema.String),
    }),
  }),
  tool("alloco_access_log", READS, {
    description: `Read the HTTP requests the gateway routed to a unit's domains, newest first, one line each: \`time method host+path status duration bytes client-ip\`, credentials in query strings redacted, a line past ${Math.floor(MAX_TEXT_CHARS / ACCESS_LOG_PAGE.max)} characters clipped. Filter by \`since\`/\`until\`, \`status\` (\`404\` or \`5xx\`), \`method\`, \`host\` (a domain, or \`*.example.com\`) and \`path\` (a substring of path and query, ignoring case). Pass \`next\` as \`cursor\` to read older requests; a page may be short, even empty, and still have a \`next\`. The gateway keeps up to 150 MiB for the whole node, and drops a full 25 MiB file after a week. Needs \`console.read\` on the unit.`,
    parameters: Schema.Struct({
      ...UnitParams,
      since: Schema.optionalKey(
        Schema.DateTimeUtcFromString.annotate({
          description: "ISO-8601 UTC: answered at or after.",
        }),
      ),
      until: Schema.optionalKey(
        Schema.DateTimeUtcFromString.annotate({
          description: "ISO-8601 UTC: answered at or before.",
        }),
      ),
      status: Schema.optionalKey(Gateway.AccessLogStatus),
      host: Schema.optionalKey(Gateway.AccessLogHost),
      method: Schema.optionalKey(
        Schema.String.check(Schema.isPattern(/^[A-Za-z]{1,16}$/u)).annotate({
          description: "HTTP method, e.g. `POST`.",
        }),
      ),
      path: Schema.optionalKey(
        Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)).annotate({
          description: "Case-insensitive substring matched against the request path and query.",
        }),
      ),
      limit: limitUpTo(ACCESS_LOG_PAGE.max, `requests (default ${ACCESS_LOG_PAGE.default})`),
      cursor: Schema.optionalKey(Gateway.AccessLogCursor),
    }),
    success: Schema.Struct({
      requests: Schema.Array(Schema.String),
      next: Gateway.AccessLogPage.fields.next,
    }),
  }),
  tool("alloco_unit_metrics", READS, {
    description: `Read a unit's resource use since \`since\` (default: one hour ago): \`samples\` of the live hour (CPU cores, memory bytes, cumulative network and disk bytes) and per-minute \`rollups\` kept 7 days, oldest first. Only the newest \`points\` of each series are returned (default ${METRIC_POINTS.default}); \`omitted\` counts the older ones left out.`,
    parameters: Schema.Struct({
      ...UnitParams,
      since: Schema.optionalKey(
        Schema.DateTimeUtcFromString.annotate({ description: "ISO-8601 UTC start of the window." }),
      ),
      points: limitUpTo(METRIC_POINTS.max, "points per series"),
    }),
    success: Schema.Struct({
      ...Runtime.UnitMetrics.fields,
      omitted: Schema.Struct({ samples: Schema.Int, rollups: Schema.Int }),
    }),
  }),
] as const;

const toolkit = Toolkit.make(...definitions);
type Params<N extends keyof typeof toolkit.tools> = Tool.Parameters<(typeof toolkit.tools)[N]>;

const unitDetail = Effect.fn("Handlers.unitDetail")(function* (api: V1, unitId: Ids.UnitId) {
  const { unit } = yield* api.catalog.getUnit({ params: { unitId } });
  const ports = yield* ifReadable(api.catalog.listPorts({ params: { unitId } }));
  const domains = yield* ifReadable(api.gateway.listDomains({ params: { unitId } }));
  return {
    unit,
    ports: Option.getOrNull(Option.map(ports, (list) => list.ports)),
    domains: Option.getOrNull(Option.map(domains, (list) => Arr.map(list.domains, boundedDomain))),
  };
});

const metricsOf = Effect.fn("Handlers.metricsOf")(function* (
  api: V1,
  { unitId, since, points = METRIC_POINTS.default }: Params<"alloco_unit_metrics">,
) {
  const now = yield* DateTime.now;
  const from = since ?? DateTime.subtract(now, { hours: 1 });
  const { metrics } = yield* api.runtime.getUnitMetrics({
    params: { unitId },
    query: { since: from },
  });
  return {
    ...metrics,
    samples: Arr.takeRight(metrics.samples, points),
    rollups: Arr.takeRight(metrics.rollups, points),
    omitted: {
      samples: Math.max(metrics.samples.length - points, 0),
      rollups: Math.max(metrics.rollups.length - points, 0),
    },
  };
});

const runLogsOf = Effect.fn("Handlers.runLogsOf")(function* (
  api: V1,
  { unitId, runId, limit = 200, raw }: Params<"alloco_run_logs">,
) {
  const read =
    runId === undefined
      ? yield* RunLogQueries.latestRunLogs(api, unitId, limit)
      : {
          runId,
          ...(yield* api.runtime.readRunLogs({ params: { unitId, runId }, query: { limit } })),
        };
  const text = plain(raw);
  const logs = {
    ...read,
    lines: Arr.map(read.lines, (line) => ({ ...line, text: text(line.text) })),
  };
  const newest = Arr.reverse(logs.lines);
  const kept = fitting(Arr.map(newest, (line) => line.text));
  return kept === logs.lines.length
    ? logs
    : { ...logs, lines: Arr.reverse(Arr.take(newest, kept)), truncated: true };
});

const accessLogOf = Effect.fn("Handlers.accessLogOf")(function* (
  api: V1,
  { unitId, ...query }: Params<"alloco_access_log">,
) {
  const page = yield* api.gateway.readAccessLog({
    params: { unitId },
    query: { ...query, limit: query.limit ?? ACCESS_LOG_PAGE.default },
  });
  // A page of `ACCESS_LOG_PAGE.max` clipped lines fits the budget whole: `next` stays right.
  const room = Math.floor(MAX_TEXT_CHARS / ACCESS_LOG_PAGE.max);
  return {
    requests: Arr.map(page.requests, (request) => {
      const line = Printable.escape(Gateway.accessLogLine(request));
      return line.length <= room ? line : `${line.slice(0, room - 1)}…`;
    }),
    next: page.next,
  };
});

const consoleOf = Effect.fn("Handlers.consoleOf")(function* (
  api: V1,
  { unitId, raw, ...query }: Params<"alloco_console_output">,
) {
  const output = yield* api.console.readConsoleOutput({ params: { unitId }, query });
  const text = plain(raw);
  const read = Arr.map(output.lines, (line) => ({ ...line, text: text(line.text) }));
  if (query.before === undefined) {
    const kept = fitting(Arr.map(read, (l) => l.text));
    return { ...output, lines: Arr.take(read, kept), more: kept < read.length };
  }
  // Reading back, the lines next to the cursor stay: the next read goes on from the oldest kept.
  const newest = Arr.reverse(read);
  const kept = fitting(Arr.map(newest, (l) => l.text));
  const lines = Arr.reverse(Arr.take(newest, kept));
  return { ...output, lines, oldestSeq: lines[0]?.seq ?? null, more: kept < read.length };
});

const powerOf = (api: V1, action: Runtime.PowerAction) => {
  const endpoints = {
    start: api.runtime.startUnit,
    stop: api.runtime.stopUnit,
    restart: api.runtime.restartUnit,
    cancel_wait: api.runtime.cancelUnitWait,
  } satisfies Readonly<Record<Runtime.PowerAction, unknown>>;
  return endpoints[action];
};

export const handlers = (api: V1) =>
  toolkit.of({
    alloco_unit_get: ({ unitId }) => call(unitDetail(api, unitId)),
    alloco_unit_power: ({ unitId, action }) => change(powerOf(api, action)({ params: { unitId } })),
    alloco_console_send: ({ unitId, command }) =>
      change(api.console.sendConsoleCommand({ params: { unitId }, payload: { command } })),
    alloco_console_output: (params) => call(consoleOf(api, params)),
    alloco_unit_exec: ({ unitId, timeoutMs, maxOutputBytes, raw, ...payload }) =>
      change(
        Effect.map(
          api.console.execInUnit({
            params: { unitId },
            payload: {
              ...payload,
              timeoutMs: timeoutMs ?? EXEC_MS.default,
              maxOutputBytes: maxOutputBytes ?? MAX_TEXT_CHARS / 2,
            },
          }),
          (result) => ({
            ...result,
            stdout: plain(raw)(result.stdout),
            stderr: plain(raw)(result.stderr),
          }),
        ),
      ),
    alloco_unit_runs: ({ unitId, ...query }) =>
      call(api.runtime.listUnitRuns({ params: { unitId }, query })),
    alloco_run_logs: (params) => call(runLogsOf(api, params)),
    alloco_access_log: (params) => call(accessLogOf(api, params)),
    alloco_unit_metrics: (params) => call(metricsOf(api, params)),
  });
