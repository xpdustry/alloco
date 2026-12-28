import { Events, History, Ids, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";

import * as Calls from "./ApiCalls.ts";
import * as Client from "./ApiClient.ts";
import * as Args from "./CliArgs.ts";
import * as Render from "./CliRender.ts";

const operationRow = (operation: Runtime.Operation) => [
  operation.id,
  operation.kind,
  operation.state,
  operation.scope,
  Render.when(operation.createdAt),
];

const showOperations = Render.answer(Runtime.OperationList, (list) => [
  ...Render.table(
    ["OPERATION", "KIND", "STATE", "SCOPE", "CREATED"],
    Arr.map(list.operations, operationRow),
  ),
  ...(list.nextBefore === null ? [] : [`(older: --before ${list.nextBefore})`]),
]);

const operationLines = (operation: Runtime.Operation) => [
  ...Render.fields([
    ["operation", operation.id],
    ["kind", operation.kind],
    ["state", operation.state],
    ...(operation.machine === undefined
      ? []
      : ([
          ["phase", operation.machine.phase],
          ["next", operation.machine.next],
          ["recovery", Render.orDash(Arr.join(operation.machine.recovery, ", "))],
        ] as const)),
    ["actor", operation.actor],
    ["error", Render.orDash(operation.error?.replaceAll("\n", " "))],
    ["output", Render.orDash(operation.outputCursor)],
  ]),
  ...Render.table(
    ["STEP", "TAG", "STATE", "ATTEMPTS", "FINISHED"],
    Arr.map(operation.steps, (step) => [
      String(step.index),
      step.tag,
      step.state,
      String(step.attempts),
      Render.when(step.finishedAt),
    ]),
  ),
  ...(operation.machine === undefined || operation.machine.history.length === 0
    ? []
    : [
        ...(operation.machine.truncated ? ["(earlier transitions omitted)"] : []),
        ...Render.table(
          ["TIME", "EVENT", "PHASE"],
          Arr.map(operation.machine.history, (entry) => [
            Render.when(entry.at),
            entry.event,
            entry.phase,
          ]),
        ),
      ]),
];

const showOperation = Render.answer(Runtime.OperationSnapshot, (snapshot) =>
  operationLines(snapshot.operation),
);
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

const operationList = Command.make(
  "list",
  {
    ...Args.placeFlags,
    state: Args.flag("state", Events.OperationState, "Filter by operation state").pipe(
      Flag.optional,
    ),
    before: Args.flag("before", Ids.OperationId, "Pagination cursor (op_...)").pipe(Flag.optional),
    limit: Args.limit,
  },
  ({ state, before, limit, ...given }) =>
    Effect.flatMap(Args.maybePlace(given), (scope) =>
      Calls.read(
        (api) =>
          api.operations.listOperations({
            query: {
              ...Args.some("scope", scope),
              ...Args.some("state", state),
              ...Args.some("before", before),
              ...Args.some("limit", limit),
            },
          }),
        showOperations,
      ),
    ),
).pipe(
  Command.withDescription(
    "List visible operations, newest first (--node lists the node's own, with node.read)",
  ),
);

const operationGet = Command.make("get", { operation: Args.operation }, ({ operation }) =>
  Calls.read(
    (api) => api.operations.getOperation({ params: { operationId: operation } }),
    showOperation,
  ),
).pipe(
  Command.withDescription("Show an operation, its steps, recovery choices and recent transitions"),
);

const operationWait = Command.make("wait", { operation: Args.operation }, ({ operation }) =>
  Effect.gen(function* () {
    const api = yield* Client.connect;
    // The read is this command's own: a refused one exits as refused, 3 or 4.
    const last = yield* Calls.operationEnd(api, operation, {}, false);
    const finished = yield* Calls.ended(last);
    return yield* showFinal(finished);
  }),
).pipe(
  Command.withDescription(
    "Wait for an existing operation. Exits 0 on success, the CLI exit code for the failure (default 7), 3 if denied, 4 if missing and 8 on timeout or connection loss",
  ),
);

const operationLog = Command.make(
  "log",
  {
    operation: Args.operation,
    after: Args.flag(
      "after",
      Runtime.OperationOutputCursor,
      "Return output after this <step>:<attempt> cursor",
    ).pipe(Flag.optional),
  },
  ({ operation, after }) =>
    Calls.read(
      (api) =>
        api.operations.readOperationLog({
          params: { operationId: operation },
          query: Args.some("after", after),
        }),
      showLog,
    ),
).pipe(Command.withDescription("Show step output for an operation"));

const operationRecover = Command.make(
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
);

const operationCancel = Command.make("cancel", { operation: Args.operation }, ({ operation }) =>
  Calls.sendFollowed(
    (api) => api.operations.cancelOperation({ params: { operationId: operation } }),
    { until: "stopped" },
  ).pipe(Effect.flatMap(showRecovered)),
).pipe(Command.withDescription("Stop a running compression. One already finished is kept"));

export const operation = Command.make("operation").pipe(
  Command.withDescription("Inspect and recover durable operations"),
  Command.withSubcommands([
    operationList,
    operationGet,
    operationWait,
    operationLog,
    operationRecover,
    operationCancel,
  ]),
);

const showHistory = Render.answer(History.HistoryPage, (page) => [
  ...Render.table(
    ["AT", "ACTOR", "VERB", "UNIT"],
    Arr.map(page.entries, (entry) => [
      Render.when(entry.at),
      entry.actor,
      entry.verb,
      Render.orDash(entry.unitId),
    ]),
  ),
  ...(page.nextBefore === null ? [] : [`(older: --before ${page.nextBefore})`]),
]);

const historyList = Command.make(
  "list",
  {
    ...Args.placeFlags,
    category: Args.flag("category", History.HistoryCategory, "Filter by activity type").pipe(
      Flag.optional,
    ),
    search: Args.flag(
      "search",
      History.HistorySearch,
      "Search activity by actor, name, event or detail",
    ).pipe(Flag.optional),
    person: Args.flag(
      "person",
      Ids.PersonId,
      "Only what this person (per_...) or one of their API tokens did",
    ).pipe(Flag.optional),
    before: Args.flag("before", Ids.HistoryEntryId, "Pagination cursor (aud_...)").pipe(
      Flag.optional,
    ),
    limit: Args.limit,
  },
  ({ before, limit, category, search, person, ...given }) =>
    Effect.flatMap(Args.placeOf(given), (scope) =>
      Calls.read(
        (api) =>
          api.history.listHistory({
            query: {
              scope,
              ...Args.some("category", category),
              ...Args.some("search", search),
              ...Args.some("person", person),
              ...Args.some("before", before),
              ...Args.some("limit", limit),
            },
          }),
        showHistory,
      ),
    ),
).pipe(
  Command.withDescription(
    "List activity entries of an organisation, project, unit or the node, newest first (the node's own need node.read)",
  ),
);

export const history = Command.make("history").pipe(
  Command.withDescription("View the activity log"),
  Command.withSubcommands([historyList]),
);
