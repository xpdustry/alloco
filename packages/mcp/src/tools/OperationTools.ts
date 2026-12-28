import { Events, Ids, Runtime } from "@alloco/contract";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  AT_MOST_ONE_PLACE,
  CHANGES,
  MAX_TEXT_CHARS,
  OperationId,
  PlaceParams,
  READS,
  RawParams,
  awaitable,
  awaited,
  bundle,
  call,
  changed,
  defineTool,
  ifReadable,
  limitUpTo,
  placeOf,
  plain,
  proxyTool,
  tail,
} from "./ToolHelpers.ts";

const OperationDetail = Schema.Struct({
  operation: Runtime.Operation,
  log: Schema.NullOr(Runtime.OperationLog),
});

const operationLogOf = (raw: boolean | undefined) => (log: Runtime.OperationLog) => {
  const budget = Math.floor(MAX_TEXT_CHARS / Math.max(log.entries.length, 1));
  const text = plain(raw);
  return {
    ...log,
    entries: Arr.map(log.entries, (entry) => ({
      ...entry,
      output: tail(text(entry.output), budget),
    })),
  };
};

export const { definitions, handlers } = bundle([
  defineTool("alloco_operations_list", READS, {
    description: `List visible operations, newest first. Filter by state or scope, or both. ${AT_MOST_ONE_PLACE}. Pass \`nextBefore\` as \`before\` to paginate.`,
    parameters: Schema.Struct({
      ...PlaceParams,
      state: Schema.optionalKey(Events.OperationState),
      before: Schema.optionalKey(
        Ids.OperationId.annotate({ description: "Pagination cursor from nextBefore (op_...)." }),
      ),
      limit: limitUpTo(Runtime.MAX_PAGE_LIMIT, "entries"),
    }),
    success: Runtime.OperationList,
    handle: (api, { orgId, projectId, unitId, node, ...query }) =>
      Effect.flatMap(placeOf({ orgId, projectId, unitId, node }, false), (place) =>
        call(api.operations.listOperations({ query: { ...query, ...place } })),
      ),
  }),
  proxyTool("alloco_operation_get", READS, {
    description: `Get an operation, its steps, machine phase, next action, recovery choices, recent transitions and worker output after \`logAfter\` (all output by default; the tail of each step's output, ${MAX_TEXT_CHARS} characters in all). The log is null when unreadable. Use only decisions in \`operation.machine.recovery\`.`,
    parameters: Schema.Struct({
      operationId: OperationId,
      logAfter: Schema.optionalKey(
        Runtime.OperationOutputCursor.annotate({
          description: "Return step output after this <step>:<attempt> cursor.",
        }),
      ),
      ...RawParams,
    }),
    success: OperationDetail,
    request: (api, { operationId, logAfter, raw }) =>
      Effect.all(
        {
          operation: Effect.map(
            api.operations.getOperation({ params: { operationId } }),
            (snapshot) => snapshot.operation,
          ),
          log: Effect.map(
            ifReadable(
              api.operations.readOperationLog({
                params: { operationId },
                query: logAfter === undefined ? {} : { after: logAfter },
              }),
            ),
            (log) => Option.getOrNull(Option.map(log, operationLogOf(raw))),
          ),
        },
        { concurrency: 2 },
      ),
  }),
  defineTool("alloco_operation_recover", CHANGES, {
    description: `Use a decision from \`operation.machine.recovery\` returned by alloco_operation_get. \`retry\` reruns a failed step. \`abandon\` cancels remaining steps or resumes cleanup. Waits up to \`waitMs\` and returns the operation as it is then.`,
    parameters: awaitable({
      operationId: OperationId,
      decision: Runtime.OperationRecover.fields.decision,
    }),
    success: changed(Runtime.Operation),
    handle: (api, { operationId, decision, waitMs }) =>
      awaited(
        api,
        waitMs,
        api.operations.recoverOperation({ params: { operationId }, payload: { decision } }),
        {
          reread: (_recovered, operation) => Effect.succeed(operation),
          stops: decision === "abandon",
        },
      ),
  }),
  defineTool("alloco_operation_cancel", CHANGES, {
    description:
      "Stop a running compression. It ends `failed` with the problem code `compression_stopped` and nothing created, or `done` when its archive was there first. Refused for any other operation. Waits up to `waitMs` and returns the operation as it is then.",
    parameters: awaitable({ operationId: OperationId }),
    success: changed(Runtime.Operation),
    handle: (api, { operationId, waitMs }) =>
      awaited(api, waitMs, api.operations.cancelOperation({ params: { operationId } }), {
        reread: (_asked, operation) => Effect.succeed(operation),
        stops: true,
      }),
  }),
]);
