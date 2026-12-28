import { Api } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";

import * as HistoryQueries from "#ops/HistoryQueries.ts";

import * as HandlerContext from "./HandlerContext.ts";
import { DEFAULT_PAGE_LIMIT } from "./OperationsHandlers.ts";

export const layer = HttpApiBuilder.group(
  Api,
  "history",
  Effect.fn("History.handlers")(function* (handlers) {
    const { page } = yield* HandlerContext.make;

    return handlers.handle("listHistory", ({ query }) =>
      page("entries", HistoryQueries.list, {
        scope: query.scope,
        category: query.category,
        search: query.search,
        person: query.person,
        before: query.before,
        limit: query.limit ?? DEFAULT_PAGE_LIMIT,
      }),
    );
  }),
);
