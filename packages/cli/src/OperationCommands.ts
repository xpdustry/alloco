import { Events, History, Ids, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Command } from "effect/cli";
import * as Effect from "effect/Effect";

import * as Calls from "./ApiCalls.ts";
import * as Client from "./ApiClient.ts";
import * as Args from "./CliArgs.ts";
import * as Render from "./CliRender.ts";
import * as Res from "./CliResource.ts";

const showOperations = Render.tableAnswer(
  Runtime.OperationList,
  ["OPERATION", "KIND", "STATE", "SCOPE", "CREATED"],
  (l) => l.operations,
  (o) => [o.id, o.kind, o.state, o.scope, Render.when(o.createdAt)],
  { footer: (l) => (l.nextBefore === null ? [] : [`(older: --before ${l.nextBefore})`]) },
);

const operationLines = (op: Runtime.Operation) => [
  ...Render.fields([
    ["operation", op.id],
    ["kind", op.kind],
    ["state", op.state],
    ...(op.machine === undefined
      ? []
      : ([
          ["phase", op.machine.phase],
          ["next", op.machine.next],
          ["recovery", Render.orDash(Arr.join(op.machine.recovery, ", "))],
        ] as const)),
    ["actor", op.actor],
    ["error", Render.orDash(op.error?.replaceAll("\n", " "))],
    ["output", Render.orDash(op.outputCursor)],
  ]),
  ...Render.table(
    ["STEP", "TAG", "STATE", "ATTEMPTS", "FINISHED"],
    Arr.map(op.steps, (s) => [
      String(s.index),
      s.tag,
      s.state,
      String(s.attempts),
      Render.when(s.finishedAt),
    ]),
  ),
  ...(op.machine === undefined || op.machine.history.length === 0
    ? []
    : [
        ...(op.machine.truncated ? ["(earlier transitions omitted)"] : []),
        ...Render.table(
          ["TIME", "EVENT", "PHASE"],
          Arr.map(op.machine.history, (e) => [Render.when(e.at), e.event, e.phase]),
        ),
      ]),
];

const showOperation = Render.answer(Runtime.OperationSnapshot, (s) => operationLines(s.operation));
const showFinal = Render.answer(Runtime.Operation, operationLines);
const showRecovered = Calls.outcome(Runtime.Operation, (recovered, ended) =>
  ended === null
    ? [...operationLines(recovered), Calls.startedLine(recovered.id)]
    : operationLines(ended),
);

const showLog = Render.answer(Runtime.OperationLog, (log) => [
  ...Arr.flatMap(log.entries, (entry) => [
    `== step ${entry.step} ${entry.tag} (attempt ${entry.attempts}, ${entry.outcome}${entry.exitCode === null ? "" : ` ${entry.exitCode}`})`,
    ...(entry.output === "" ? [] : [Render.program(entry.output.trimEnd())]),
  ]),
  ...(log.outputCursor === null ? [] : [`(continue with --after ${log.outputCursor})`]),
]);

export const operation = Res.group("operation", "Inspect and recover durable operations", [
  Command.make(
    "list",
    {
      ...Args.placeFlags,
      state: Args.optFlag("state", Events.OperationState, "Filter by operation state"),
      before: Args.optFlag("before", Ids.OperationId, "Pagination cursor (op_...)"),
      limit: Args.limit,
    },
    ({ state, before, limit, ...given }) =>
      Effect.flatMap(Args.maybePlace(given), (scope) =>
        Calls.read(
          (api) =>
            api.operations.listOperations({
              query: Args.pickSome({ scope, state, before, limit }),
            }),
          showOperations,
        ),
      ),
  ).pipe(
    Command.withDescription(
      "List visible operations, newest first (--node lists the node's own, with node.read)",
    ),
  ),
  Res.readCmd(
    "get",
    "Show an operation, its steps, recovery choices and recent transitions",
    { operation: Args.operation },
    (api, { operation }) => api.operations.getOperation({ params: { operationId: operation } }),
    showOperation,
  ),
  Command.make("wait", { operation: Args.operation }, ({ operation }) =>
    Effect.gen(function* () {
      const api = yield* Client.connect;
      const last = yield* Calls.operationEnd(api, operation, {}, false);
      const finished = yield* Calls.ended(last);
      return yield* showFinal(finished);
    }),
  ).pipe(
    Command.withDescription(
      "Wait for an existing operation. Exits 0 on success, the CLI exit code for the failure (default 7), 3 if denied, 4 if missing and 8 on timeout or connection loss",
    ),
  ),
  Res.readCmd(
    "log",
    "Show step output for an operation",
    {
      operation: Args.operation,
      after: Args.optFlag(
        "after",
        Runtime.OperationOutputCursor,
        "Return output after this <step>:<attempt> cursor",
      ),
    },
    (api, { operation, after }) =>
      api.operations.readOperationLog({
        params: { operationId: operation },
        query: Args.some("after", after),
      }),
    showLog,
  ),
  Command.make(
    "recover",
    {
      operation: Args.operation,
      decision: Args.argument(
        "decision",
        Runtime.OperationRecover.fields.decision,
        "Recovery action listed by alloco operation get",
      ),
    },
    ({ operation, decision }) =>
      Calls.sendFollowed(
        (api) =>
          api.operations.recoverOperation({
            params: { operationId: operation },
            payload: { decision },
          }),
        { until: decision === "abandon" ? "stopped" : "done" },
      ).pipe(Effect.flatMap(showRecovered)),
  ).pipe(
    Command.withDescription(
      "Retry the failed step or abandon the remaining steps. A retry waits for success. Abandon waits for the operation to stop",
    ),
  ),
  Command.make("cancel", { operation: Args.operation }, ({ operation }) =>
    Calls.sendFollowed(
      (api) => api.operations.cancelOperation({ params: { operationId: operation } }),
      { until: "stopped" },
    ).pipe(Effect.flatMap(showRecovered)),
  ).pipe(Command.withDescription("Stop a running compression. One already finished is kept")),
]);

const showHistory = Render.tableAnswer(
  History.HistoryPage,
  ["AT", "ACTOR", "VERB", "UNIT"],
  (p) => p.entries,
  (e) => [Render.when(e.at), e.actor, e.verb, Render.orDash(e.unitId)],
  { footer: (p) => (p.nextBefore === null ? [] : [`(older: --before ${p.nextBefore})`]) },
);

export const history = Res.group("history", "View the activity log", [
  Command.make(
    "list",
    {
      ...Args.placeFlags,
      category: Args.optFlag("category", History.HistoryCategory, "Filter by activity type"),
      search: Args.optFlag(
        "search",
        History.HistorySearch,
        "Search activity by actor, name, event or detail",
      ),
      person: Args.optFlag(
        "person",
        Ids.PersonId,
        "Only what this person (per_...) or one of their API tokens did",
      ),
      before: Args.optFlag("before", Ids.HistoryEntryId, "Pagination cursor (aud_...)"),
      limit: Args.limit,
    },
    ({ before, limit, category, search, person, ...given }) =>
      Effect.flatMap(Args.placeOf(given), (scope) =>
        Calls.read(
          (api) =>
            api.history.listHistory({
              query: { scope, ...Args.pickSome({ category, search, person, before, limit }) },
            }),
          showHistory,
        ),
      ),
  ).pipe(
    Command.withDescription(
      "List activity entries of an organisation, project, unit or the node, newest first (the node's own need node.read)",
    ),
  ),
]);
