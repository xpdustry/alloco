import { Gateway, Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { Query } from "effect/ui";

import { Problem, problemOf } from "../ui/problem.ts";
import { UnitNetworkClient } from "./unitNetworkApi.ts";

const PAGE_SIZE = 100;

/** The requests that the gateway answered for a server, newest first. An empty filter matches all. */
export class ListAccessLog extends Query.InfiniteService<ListAccessLog>()("panel/ListAccessLog", {
  args: {
    unitId: Ids.UnitId,
    host: Schema.String,
    status: Schema.String,
    method: Schema.String,
    path: Schema.String,
  },
  page: Gateway.AccessLogPage,
  items: ({ requests }) => requests,
  key: (request) => Gateway.accessLogLine(request),
  error: Problem,
  cursor: Gateway.AccessLogCursor,
  next: ({ next }) => Option.fromNullishOr(next),
  staleTime: "1 minute",
  refetchOnVisibility: false,
}) {
  static readonly layerLive = ListAccessLog.toLayer(
    Effect.map(
      UnitNetworkClient,
      ({ gateway }) =>
        ({ unitId, host, status, method, path }, cursor) =>
          gateway
            .readAccessLog({
              params: { unitId },
              query: {
                limit: PAGE_SIZE,
                ...(Str.isEmpty(host) ? {} : { host }),
                ...(Str.isEmpty(status) ? {} : { status }),
                ...(Str.isEmpty(method) ? {} : { method }),
                ...(Str.isEmpty(path) ? {} : { path }),
                ...Option.match(cursor, {
                  onNone: () => ({}),
                  onSome: (older) => ({ cursor: older }),
                }),
              },
            })
            .pipe(Effect.mapError(problemOf)),
    ),
  ).pipe(Layer.provide(UnitNetworkClient.layer));
}
