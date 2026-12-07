import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";

import { api, read, useAction, type Schemas } from "./client.ts";
import { keys, roots } from "./keys.ts";

type Recovery = Schemas["OperationRecover"]["decision"];

export const operationsQuery = (scope: string, state?: Schemas["OperationState"]) =>
  infiniteQueryOptions({
    queryKey: [...keys.operations(scope), state ?? "all"],
    initialPageParam: "",
    queryFn: ({ signal, pageParam }) =>
      read(
        api.GET("/v1/operations", {
          params: {
            query: {
              scope,
              limit: "25",
              ...(state === undefined ? {} : { state }),
              ...(pageParam === "" ? {} : { before: pageParam }),
            },
          },
          signal,
        }),
      ),
    getNextPageParam: (page) => page.nextBefore ?? undefined,
  });

export const operationQuery = (operation: string) =>
  queryOptions({
    queryKey: keys.operation(operation),
    queryFn: ({ signal }) =>
      read(
        api.GET("/v1/operations/{operationId}", {
          params: { path: { operationId: operation } },
          signal,
        }),
      ),
  });

export const operationLogQuery = (operation: string) =>
  queryOptions({
    queryKey: keys.operationLog(operation),
    queryFn: ({ signal }) =>
      read(
        api.GET("/v1/operations/{operationId}/log", {
          params: { path: { operationId: operation } },
          signal,
        }),
      ),
  });

export const useRecoverOperation = (operation: string) =>
  useAction(
    (decision: Recovery) =>
      read(
        api.POST("/v1/operations/{operationId}/recover", {
          params: { path: { operationId: operation } },
          body: { decision },
        }),
      ),
    {
      inline: true,
      // Unit setup state derives from this operation; refresh unit queries after Retry or Abandon.
      invalidates: () => [
        keys.operation(operation),
        keys.operationLog(operation),
        roots.operations,
        roots.units,
      ],
    },
  );

export const historyQuery = (scope: string) =>
  infiniteQueryOptions({
    queryKey: keys.history(scope),
    initialPageParam: "",
    queryFn: ({ signal, pageParam }) =>
      read(
        api.GET("/v1/history", {
          params: {
            query:
              pageParam === "" ? { scope, limit: "30" } : { scope, before: pageParam, limit: "30" },
          },
          signal,
        }),
      ),
    getNextPageParam: (page) => page.nextBefore ?? undefined,
  });
