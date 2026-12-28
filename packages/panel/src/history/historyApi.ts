import { History, HistoryGroup, Ids, Runtime, SystemGroup } from "@alloco/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpApi, HttpApiClient } from "effect/http-api";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Query, UiHttpApi } from "effect/ui";

import { panelApi } from "../api/apiBundle.ts";
import { follows } from "../api/follows.ts";
import { Problem, problemOf } from "../ui/problem.ts";

class HistoryApi extends panelApi(HttpApi.make("alloco").add(HistoryGroup).add(SystemGroup)) {}

class HistoryClient extends Context.Service<
  HistoryClient,
  HttpApiClient.ForApi<typeof HistoryApi>
>()("panel/HistoryClient") {
  static readonly layer = Layer.effect(HistoryClient, HttpApiClient.make(HistoryApi));
}

const PAGE_SIZE = 25;

export class ListHistory extends Query.InfiniteService<ListHistory>()("panel/ListHistory", {
  args: {
    scope: Runtime.Place,
    category: Schema.NullOr(History.HistoryCategory),
    person: Schema.NullOr(Ids.PersonId),
    search: Schema.NullOr(History.HistorySearch),
  },
  page: History.HistoryPage,
  items: (page) => page.entries,
  key: (entry) => entry.id,
  error: Problem,
  cursor: Ids.HistoryEntryId,
  next: (page) => Option.fromNullishOr(page.nextBefore),
  ...follows("history"),
}) {
  static readonly layerLive = ListHistory.toLayer(
    Effect.map(
      HistoryClient,
      (client) =>
        ({ scope, category, person, search }, before) =>
          client.history
            .listHistory({
              query: {
                scope,
                limit: PAGE_SIZE,
                ...(category === null ? {} : { category }),
                ...(person === null ? {} : { person }),
                ...(search === null ? {} : { search }),
                ...(Option.isSome(before) ? { before: before.value } : {}),
              },
            })
            .pipe(Effect.mapError(problemOf)),
    ),
  );
}

export class ListHistoryPeople extends UiHttpApi.QueryService<ListHistoryPeople>()(
  "panel/ListHistoryPeople",
  {
    api: HistoryApi,
    client: HistoryClient,
    group: "system",
    endpoint: "listPeople",
    ...follows("access"),
  },
) {}

export const historyLayer = Layer.mergeAll(ListHistory.layerLive, ListHistoryPeople.layer).pipe(
  Layer.provide(HistoryClient.layer),
);
