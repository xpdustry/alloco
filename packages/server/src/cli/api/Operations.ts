import { Backups, Events, History, Ids, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";

import * as Args from "./Args.ts";
import * as Calls from "./Calls.ts";
import * as Client from "./Client.ts";
import * as Render from "./Render.ts";

const showStarted = Render.answer(Backups.OperationAccepted, ({ operationId }) => [
  `started ${operationId}; wait for it with: alloco operation wait ${operationId}`,
]);
const showDone = Render.answer(Backups.OperationAccepted, ({ operationId }) => [
  `${operationId} done`,
]);

export const showAccepted = (accepted: Backups.OperationAccepted) =>
  Effect.flatMap(Calls.waiting, (waited) => (waited ? showDone : showStarted)(accepted));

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
    ["actor", operation.actor],
    ["error", Render.orDash(operation.error)],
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
];

const showOperation = Render.answer(Runtime.OperationSnapshot, (snapshot) =>
  operationLines(snapshot.operation),
);
const showFinal = Render.answer(Runtime.Operation, operationLines);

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
    "List visible operations, newest first (--node lists the node's own, with Node read)",
  ),
);

const operationGet = Command.make("get", { operation: Args.operation }, ({ operation }) =>
  Calls.read(
    (api) => api.operations.getOperation({ params: { operationId: operation } }),
    showOperation,
  ),
).pipe(Command.withDescription("Show an operation and its steps"));

const operationWait = Command.make("wait", { operation: Args.operation }, ({ operation }) =>
  Effect.gen(function* () {
    const api = yield* Client.connect;
    const last = yield* Calls.operationEnd(api, operation);
    const finished = yield* Calls.ended(last);
    return yield* showFinal(finished);
  }),
).pipe(
  Command.withDescription(
    "Wait for an operation to end (--timeout to give up waiting). Exits 0 when done, 7 or its problem's code when not, 8 on timeout",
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
      "Recovery action: retry or abandon",
    ),
  },
  ({ operation, decision }) =>
    Calls.send(
      (api) =>
        api.operations.recoverOperation({
          params: { operationId: operation },
          payload: { decision },
        }),
      {
        until: decision === "abandon" ? "stopped" : "done",
        reread: (_api, _recovered, finished) => Effect.succeed(finished),
      },
    ).pipe(Effect.flatMap(showFinal)),
).pipe(Command.withDescription("Retry or abandon an operation needing attention"));

export const operation = Command.make("operation").pipe(
  Command.withDescription("Inspect and recover durable operations"),
  Command.withSubcommands([
    operationList,
    operationGet,
    operationWait,
    operationLog,
    operationRecover,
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
    before: Args.flag("before", Ids.HistoryEntryId, "Pagination cursor (his_...)").pipe(
      Flag.optional,
    ),
    limit: Args.limit,
  },
  ({ before, limit, category, search, ...given }) =>
    Effect.flatMap(Args.placeOf(given), (scope) =>
      Calls.read(
        (api) =>
          api.history.listHistory({
            query: {
              scope,
              ...Args.some("category", category),
              ...Args.some("search", search),
              ...Args.some("before", before),
              ...Args.some("limit", limit),
            },
          }),
        showHistory,
      ),
    ),
).pipe(
  Command.withDescription(
    "List activity entries of an organisation, project, unit or the node, newest first (the node's own need Node read)",
  ),
);

export const history = Command.make("history").pipe(
  Command.withDescription("View the activity log"),
  Command.withSubcommands([historyList]),
);
