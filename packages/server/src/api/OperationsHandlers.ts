/** What happened on the node: operations, history and alerts. */
import { Api, OperationSteps } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as AlertQueries from "#ops/AlertQueries.ts";
import * as HistoryQueries from "#ops/HistoryQueries.ts";
import * as OperationQueries from "#ops/OperationQueries.ts";
import { OperationRunner } from "#ops/OperationRunner.ts";
import { FileCompressions, shownOutput } from "#storage/files/FileCompressions.ts";
import { UnitChanges } from "#units/UnitChanges.ts";

import { by, DEFAULT_PAGE_LIMIT, engineGate, flat, pageAs, valueOf } from "./HandlerContext.ts";

const operations = HttpApiBuilder.group(
  Api,
  "operations",
  Effect.fn("Operations.handlers")(function* (handlers) {
    const operationRunner = yield* OperationRunner;
    const compressions = yield* FileCompressions;
    const engine = yield* engineGate;
    const changes = yield* UnitChanges;

    return handlers.handleAll({
      listOperations: by((who, { query: { limit = DEFAULT_PAGE_LIMIT, ...query } }) =>
        OperationQueries.list(who, { ...query, limit }).pipe(pageAs("operations")),
      ),
      getOperation: by((who, { params }) =>
        Effect.zipWith(
          OperationQueries.get(who, params.operationId),
          compressions.progressOf(params.operationId),
          ({ cursor, value }, progress) => ({
            cursor,
            operation:
              Option.isNone(progress) || value.state !== "running"
                ? value
                : { ...value, progress: progress.value },
          }),
        ),
      ),
      readOperationLog: by((who, { params, query }) =>
        Effect.map(flat(OperationQueries.log(who, params.operationId, query.after)), (log) => ({
          ...log,
          entries: log.entries.map((entry) => ({ ...entry, output: shownOutput(entry.output) })),
        })),
      ),
      // Both read it first: one the caller cannot see is missing, whatever it may do elsewhere.
      recoverOperation: by((who, { params, payload: { decision } }) =>
        OperationQueries.get(who, params.operationId).pipe(
          Effect.andThen(
            operationRunner.recover(
              who,
              params.operationId,
              decision,
              decision === "retry" ? engine.ready : Effect.void,
            ),
          ),
          Effect.flatMap(({ id }) => valueOf(OperationQueries.get(who, id))),
        ),
      ),
      cancelOperation: by((who, { params }) =>
        Effect.gen(function* () {
          const operation = yield* valueOf(OperationQueries.get(who, params.operationId));
          if (operation.kind === OperationSteps.DEPLOY_KIND) {
            yield* changes.cancelDeploy(who, operation);
          } else {
            yield* compressions.stop(who, operation);
          }
          return operation;
        }),
      ),
    });
  }),
);

const history = HttpApiBuilder.group(Api, "history", (handlers) =>
  handlers.handleAll({
    listHistory: by((who, { query: { limit = DEFAULT_PAGE_LIMIT, ...query } }) =>
      HistoryQueries.list(who, { ...query, limit }).pipe(pageAs("entries")),
    ),
  }),
);

const alerts = HttpApiBuilder.group(Api, "alerts", (handlers) =>
  handlers.handleAll({
    getNotifications: by((who, { query }) => flat(AlertQueries.notifications(who, query.orgId))),
    listAlerts: by((who, { query: { limit = DEFAULT_PAGE_LIMIT, ...query } }) =>
      AlertQueries.list(who, { ...query, limit }).pipe(pageAs("alerts")),
    ),
    acknowledgeAlert: by((who, { params }) => AlertQueries.acknowledge(who, params.alertId)),
    resolveAlert: by((who, { params }) => AlertQueries.resolve(who, params.alertId)),
  }),
);

export const layer = Layer.mergeAll(operations, history, alerts);
