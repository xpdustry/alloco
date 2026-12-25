import { History, Ids, Runtime } from "@alloco/contract";
import { Toolkit } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { PlaceParams, READS, type V1, call, limitUpTo, placeOf, tool } from "./ToolHelpers.ts";

export const definitions = [
  tool("alloco_history_list", READS, {
    description:
      "Read activity (audit log), newest first. Supply exactly one of `orgId`, `projectId`, `unitId` or `node: true`. Pass `nextBefore` as `before` for older entries.",
    parameters: Schema.Struct({
      ...PlaceParams,
      category: Schema.optionalKey(History.HistoryCategory),
      search: Schema.optionalKey(History.HistorySearch),
      person: Schema.optionalKey(History.HistoryPerson),
      before: Schema.optionalKey(
        Ids.HistoryEntryId.annotate({
          description: "Pagination cursor from nextBefore (aud_...).",
        }),
      ),
      limit: limitUpTo(Runtime.MAX_PAGE_LIMIT, "entries"),
    }),
    success: History.HistoryPage,
  }),
] as const;

const toolkit = Toolkit.make(...definitions);

export const handlers = (api: V1) =>
  toolkit.of({
    alloco_history_list: ({ orgId, projectId, unitId, node, ...query }) =>
      Effect.flatMap(placeOf({ orgId, projectId, unitId, node }, true), (place) =>
        Option.match(Option.fromUndefinedOr(place.scope), {
          onNone: () => Effect.die("placeOf requires a place"),
          onSome: (scope) => call(api.history.listHistory({ query: { ...query, scope } })),
        }),
      ),
  });
