import { Ids, Runtime } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Query, UiHttpApi } from "effect/ui";

import { trackedPages } from "../operations/trackedPages.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { ServerApi, ServerClient } from "./ServerApi.ts";
import { live } from "./tracked.ts";

const PAGE = 10;

export class ListUnitRuns extends Query.InfiniteService<ListUnitRuns>()("panel/ListUnitRuns", {
  args: { unitId: Ids.UnitId },
  page: Runtime.UnitRunList,
  items: ({ runs }) => runs,
  key: ({ id }) => id,
  error: Problem,
  cursor: Ids.RunId,
  next: ({ nextBefore }) => Option.fromNullishOr(nextBefore),
  ...live,
}) {
  static readonly layerLive = trackedPages(
    ListUnitRuns,
    ["unit"],
    Effect.map(
      ServerClient,
      ({ runtime }) =>
        ({ unitId }, before) =>
          runtime
            .listUnitRuns({
              params: { unitId },
              query: { limit: PAGE, ...(before === undefined ? {} : { before }) },
            })
            .pipe(Effect.mapError(problemOf)),
    ),
  ).pipe(Layer.provide(ServerClient.layer));
}

export class ReadRunLogs extends UiHttpApi.QueryService<ReadRunLogs>()("panel/ReadRunLogs", {
  api: ServerApi,
  client: ServerClient,
  group: "runtime",
  endpoint: "readRunLogs",
  ...live,
}) {
  static readonly layerLive = ReadRunLogs.layer.pipe(Layer.provide(ServerClient.layer));
}
