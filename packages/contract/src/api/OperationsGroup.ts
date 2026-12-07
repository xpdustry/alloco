/** Endpoint group for durable operations, step logs, and recovery. */
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import { OperationState } from "../Events.ts";
import * as Ids from "../Ids.ts";
import * as Runtime from "../Runtime.ts";
import { Authentication } from "./Authentication.ts";
import { Approved, OperationParams, Query, Refusals, changed } from "./Endpoints.ts";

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
      headers: Approved,
      payload: Runtime.OperationRecover,
      success: changed(Runtime.Operation),
      error: Refusals,
    }),
  )
  .middleware(Authentication) {}
