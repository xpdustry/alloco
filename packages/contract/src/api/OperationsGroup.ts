/** Endpoint group for durable operations, step logs, recovery and stopping. */
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import { OperationState } from "../Events.ts";
import * as Ids from "../Ids.ts";
import * as Runtime from "../Runtime.ts";
import { Authentication } from "./Authentication.ts";
import { OperationParams, Query, Refusals } from "./Endpoints.ts";

export class OperationsGroup extends HttpApiGroup.make("operations")
  .add(
    HttpApiEndpoint.get("listOperations", "/operations", {
      query: {
        scope: Schema.optional(Runtime.Place),
        state: Schema.optional(OperationState),
        before: Schema.optional(Ids.OperationId),
        limit: Schema.optional(Query.pageLimit),
      },
      success: Runtime.OperationList,
      error: Refusals,
    }),
    HttpApiEndpoint.get("getOperation", "/operations/:operationId", {
      params: OperationParams,
      success: Runtime.OperationSnapshot,
      error: Refusals,
    }),
    HttpApiEndpoint.get("readOperationLog", "/operations/:operationId/log", {
      params: OperationParams,
      query: { after: Schema.optional(Runtime.OperationOutputCursor) },
      success: Runtime.OperationLog,
      error: Refusals,
    }),
    HttpApiEndpoint.post("recoverOperation", "/operations/:operationId/recover", {
      params: OperationParams,
      payload: Runtime.OperationRecover,
      success: Runtime.Operation,
      error: Refusals,
    }),
    /** Answers before the operation has stopped: follow it to learn whether it did. */
    HttpApiEndpoint.post("cancelOperation", "/operations/:operationId/cancel", {
      params: OperationParams,
      success: Runtime.Operation,
      error: Refusals,
    }),
  )
  .middleware(Authentication) {}
