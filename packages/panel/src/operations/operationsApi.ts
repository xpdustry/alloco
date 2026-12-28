import { Events, Ids, OperationsGroup, Runtime, Undeclared } from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpApi, HttpApiClient, HttpApiMiddleware } from "effect/http-api";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { Command, Query, UiHttpApi } from "effect/ui";

import { GetNotifications } from "../alerts/alertsApi.ts";
import { lasting } from "../api/Mutations.ts";
import { GetOperation } from "../api/sharedQueries.ts";
import { live, tracked } from "../api/tracked.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { PAGE_SIZE, trackedPages } from "./trackedPages.ts";

class OperationsApi extends HttpApi.make("alloco")
  .add(OperationsGroup)
  .prefix("/v1")
  .middleware(HttpApiMiddleware.ProblemDetails)
  .middleware(Undeclared)
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .annotate(HttpApi.QueryParseOptions, { onExcessProperty: "error" }) {}

class OperationsClient extends Context.Service<
  OperationsClient,
  HttpApiClient.ForApi<typeof OperationsApi>
>()("panel/OperationsClient") {
  static readonly layer = Layer.effect(OperationsClient, HttpApiClient.make(OperationsApi));
}

const contract = { api: OperationsApi, client: OperationsClient, group: "operations" } as const;

export class ListOperations extends Query.InfiniteService<ListOperations>()(
  "panel/ListOperations",
  {
    args: {
      scope: Schema.NullOr(Runtime.Place),
      state: Schema.NullOr(Events.OperationState),
    },
    page: Runtime.OperationList,
    items: (page) => page.operations,
    key: (operation) => operation.id,
    error: Problem,
    cursor: Ids.OperationId,
    next: (page) => Option.fromNullishOr(page.nextBefore),
    ...live,
  },
) {
  static readonly layerLive = trackedPages(
    ListOperations,
    ["operation"],
    Effect.map(
      OperationsClient,
      (client) =>
        ({ scope, state }, before) =>
          client.operations
            .listOperations({
              query: {
                limit: PAGE_SIZE,
                ...(scope === null ? {} : { scope }),
                ...(state === null ? {} : { state }),
                ...(before === undefined ? {} : { before }),
              },
            })
            .pipe(Effect.mapError(problemOf)),
    ),
  );
}

export class ReadOperationLog extends UiHttpApi.QueryService<ReadOperationLog>()(
  "panel/ReadOperationLog",
  { ...contract, endpoint: "readOperationLog", ...live },
) {
  static readonly layerLive = tracked(ReadOperationLog, {
    shape: "one",
    topics: ["operation"],
    ids: (_, { params }) => [params.operationId],
    cursor: ({ cursor }) => cursor,
  }).pipe(Layer.provide(ReadOperationLog.layer));
}

const OperationRef = { operationId: Ids.OperationId };

export class RecoverOperation extends Command.Service<RecoverOperation>()(
  "panel/RecoverOperation",
  {
    args: { ...OperationRef, decision: Runtime.OperationRecover.fields.decision },
    success: Runtime.Operation,
    error: Problem,
  },
) {
  static readonly layer = RecoverOperation.toLayer(
    Effect.map(
      OperationsClient,
      (client) =>
        ({ operationId, decision }) =>
          client.operations
            .recoverOperation({ params: { operationId }, payload: { decision } })
            .pipe(Effect.mapError(problemOf)),
    ),
  );
  static readonly layerLasting = lasting(RecoverOperation, ({ decision }) => ({
    refused:
      decision === "retry" ? "Could not retry the operation" : "Could not abandon the operation",
    invalidates: [ListOperations, GetOperation, GetNotifications],
  })).pipe(Layer.provide(RecoverOperation.layer));
}

/** The node refuses until the worker that packs the archive has started. */
const isStarting = (error: unknown) =>
  Predicate.hasProperty(error, "code") && error.code === "operation_not_stoppable";

export class CancelOperation extends Command.Service<CancelOperation>()("panel/CancelOperation", {
  args: OperationRef,
  success: Runtime.Operation,
  error: Problem,
}) {
  static readonly layer = CancelOperation.toLayer(
    Effect.map(
      OperationsClient,
      (client) =>
        ({ operationId }) =>
          client.operations.cancelOperation({ params: { operationId } }).pipe(
            Effect.retry({
              while: isStarting,
              schedule: Schedule.spaced("500 millis"),
              times: 6,
            }),
            Effect.mapError(problemOf),
          ),
    ),
  );
  static readonly layerLasting = lasting(CancelOperation, () => ({
    refused: "Could not stop the operation",
    invalidates: [ListOperations, GetOperation],
  })).pipe(Layer.provide(CancelOperation.layer));
}

export const operationsLayer = Layer.mergeAll(
  ListOperations.layerLive,
  GetOperation.layerLive,
  ReadOperationLog.layerLive,
  RecoverOperation.layerLasting,
  CancelOperation.layerLasting,
).pipe(Layer.provide(OperationsClient.layer));
