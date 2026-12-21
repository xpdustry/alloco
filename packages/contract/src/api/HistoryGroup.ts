/** Endpoint group for paginated audit history (`GET /v1/history`). */
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import * as Schema from "effect/Schema";

import * as History from "../History.ts";
import * as Ids from "../Ids.ts";
import { Place } from "../Runtime.ts";
import { Authentication } from "./Authentication.ts";
import { Query, Refusals } from "./Endpoints.ts";

export class HistoryGroup extends HttpApiGroup.make("history")
  .add(
    HttpApiEndpoint.get("listHistory", "/history", {
      query: {
        scope: Place,
        category: Schema.optional(History.HistoryCategory),
        search: Schema.optional(History.HistorySearch),
        person: Schema.optional(History.HistoryPerson),
        before: Schema.optional(Ids.HistoryEntryId),
        limit: Schema.optional(Query.pageLimit),
      },
      success: History.HistoryPage,
      error: Refusals,
    }),
  )
  .middleware(Authentication) {}
