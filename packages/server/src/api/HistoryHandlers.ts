import { Api } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";

import { HistoryQueries } from "#ops/HistoryQueries.ts";

import { call } from "./HandlerContext.ts";
import { DEFAULT_PAGE_LIMIT } from "./OperationsHandlers.ts";

export const layer = HttpApiBuilder.group(
  Api,
  "history",
  Effect.fn("History.handlers")(function* (handlers) {
    const history = yield* HistoryQueries;

    return handlers.handle("listHistory", ({ query }) =>
      call(history.list, {
        scope: query.scope,
        category: query.category,
        search: query.search,
        person: query.person,
        before: query.before,
        limit: query.limit ?? DEFAULT_PAGE_LIMIT,
      }).pipe(
        Effect.map(({ cursor, value }) => ({
          cursor,
          entries: value.items,
          nextBefore: value.nextBefore,
        })),
      ),
    );
  }),
);
