import { Api } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";

import { HistoryQueries } from "#ops/HistoryQueries.ts";

import { asCaller } from "./Callers.ts";
import { DEFAULT_PAGE_LIMIT } from "./Operations.ts";
import { problems } from "./ProblemMap.ts";

export const layer = HttpApiBuilder.group(
  Api,
  "history",
  Effect.fn("History.handlers")(function* (handlers) {
    const history = yield* HistoryQueries;

    return handlers.handle("listHistory", ({ query }) =>
      asCaller((principal) =>
        problems(
          history.list(principal, {
            scope: query.scope,
            category: query.category,
            search: query.search,
            before: query.before,
            limit: query.limit ?? DEFAULT_PAGE_LIMIT,
          }),
        ).pipe(
          Effect.map(({ cursor, value }) => ({
            cursor,
            entries: value.items,
            nextBefore: value.nextBefore,
          })),
        ),
      ),
    );
  }),
);
