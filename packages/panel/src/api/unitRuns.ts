import { Ids, Runtime } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Query, UiHttpApi } from "effect/ui";

import { Problem, problemOf } from "../ui/problem.ts";
import { followsUnit, live } from "./follows.ts";
import { ServerApi, ServerClient } from "./ServerApi.ts";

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
  reactivityKeys: ({ unitId }) => followsUnit("unit").reactivityKeys({ params: { unitId } }),
}) {
  static readonly layerLive = ListUnitRuns.toLayer(
    Effect.map(
      ServerClient,
      ({ runtime }) =>
        ({ unitId }, before) =>
          runtime
            .listUnitRuns({
              params: { unitId },
              query: { limit: PAGE, ...(Option.isSome(before) ? { before: before.value } : {}) },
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
