import { HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import { EngineOffline } from "../Errors.ts";
import { OperationState } from "../Events.ts";
import * as Ids from "../Ids.ts";
import * as Runtime from "../Runtime.ts";
import { Authentication } from "./Authentication.ts";
import { OperationParams, Query, get, post } from "./Endpoints.ts";

export class OperationsGroup extends HttpApiGroup.make("operations")
  .add(
    get("listOperations", "/operations", {
      query: {
        scope: Schema.optional(Runtime.Place),
        state: Schema.optional(OperationState),
        before: Schema.optional(Ids.OperationId),
        limit: Schema.optional(Query.pageLimit),
      },
      success: Runtime.OperationList,
    }),
    get("getOperation", "/operations/:operationId", {
      params: OperationParams,
      success: Runtime.OperationSnapshot,
    }),
    get("readOperationLog", "/operations/:operationId/log", {
      params: OperationParams,
      query: { after: Schema.optional(Runtime.OperationOutputCursor) },
      success: Runtime.OperationLog,
    }),
    post("recoverOperation", "/operations/:operationId/recover", {
      params: OperationParams,
      payload: Runtime.OperationRecover,
      success: Runtime.Operation,
      error: EngineOffline,
    }),
    post("cancelOperation", "/operations/:operationId/cancel", {
      params: OperationParams,
      success: Runtime.Operation,
    }),
  )
  .middleware(Authentication) {}
