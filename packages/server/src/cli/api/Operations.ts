import { Backups, Events, History, Ids, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import { Command, Flag } from "effect/cli";
import * as Effect from "effect/Effect";

import * as Args from "./Args.ts";
import * as Calls from "./Calls.ts";
import * as Render from "./Render.ts";

export const showAccepted = Render.answer(Backups.OperationAccepted, (accepted) => [
  `started ${accepted.operationId}; track with: alloco operation get ${accepted.operationId}`,
]);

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
    ["request", Render.orDash(operation.requestId)],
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
const showRecovered = Render.answer(Runtime.Operation, operationLines);

const showLog = Render.answer(Runtime.OperationLog, (log) => [
  ...Arr.flatMap(log.entries, (entry) => [
    `== step ${entry.step} ${entry.tag} (attempt ${entry.attempts}, ${entry.outcome}${entry.exitCode === null ? "" : ` ${entry.exitCode}`})`,
    ...(entry.output === "" ? [] : [entry.output.trimEnd()]),
  ]),
  ...(log.outputCursor === null ? [] : [`(continue with --after ${log.outputCursor})`]),
]);

const operationList = Command.make(
  "list",
  {
    scope: Args.place.pipe(Flag.optional),
    state: Args.flag("state", Events.OperationState, "Filter by operation state").pipe(
      Flag.optional,
    ),
    before: Args.flag("before", Ids.OperationId, "Pagination cursor (op_...)").pipe(Flag.optional),
    limit: Args.limit,
  },
  ({ scope, state, before, limit }) =>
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
).pipe(Command.withDescription("List visible operations, newest first"));

const operationGet = Command.make("get", { operation: Args.operation }, ({ operation }) =>
  Calls.read(
    (api) => api.operations.getOperation({ params: { operationId: operation } }),
    showOperation,
  ),
).pipe(Command.withDescription("Show an operation and its steps"));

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
    approval: Calls.approval,
  },
  ({ operation, decision, approval }) =>
    Calls.send(approval, (api, headers) =>
      api.operations.recoverOperation({
        params: { operationId: operation },
        headers,
        payload: { decision },
      }),
    ).pipe(Effect.flatMap(showRecovered)),
).pipe(Command.withDescription("Retry or abandon an operation needing attention"));

export const operation = Command.make("operation").pipe(
  Command.withDescription("Inspect and recover durable operations"),
  Command.withSubcommands([operationList, operationGet, operationLog, operationRecover]),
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
    scope: Args.place,
    before: Args.flag("before", Ids.HistoryEntryId, "Pagination cursor (his_...)").pipe(
      Flag.optional,
    ),
    limit: Args.limit,
  },
  ({ scope, before, limit }) =>
    Calls.read(
      (api) =>
        api.history.listHistory({
          query: {
            scope,
            ...Args.some("before", before),
            ...Args.some("limit", limit),
          },
        }),
      showHistory,
    ),
).pipe(Command.withDescription("List audit entries for a scope, newest first"));

export const history = Command.make("history").pipe(
  Command.withDescription("View the audit log"),
  Command.withSubcommands([historyList]),
);
