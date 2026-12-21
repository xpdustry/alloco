import { infiniteQueryOptions } from "@tanstack/react-query";

import { api, read, readQuery, useAction, type Schemas } from "./client.ts";
import { keys, roots } from "./keys.ts";
import { ProblemError } from "./problem.ts";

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
  readQuery(keys.operation(operation), (signal) =>
    api.GET("/v1/operations/{operationId}", {
      params: { path: { operationId: operation } },
      signal,
    }),
  );

export const operationLogQuery = (operation: string) =>
  readQuery(keys.operationLog(operation), (signal) =>
    api.GET("/v1/operations/{operationId}/log", {
      params: { path: { operationId: operation } },
      signal,
    }),
  );

const POLL_MS = 250;
/** How long a read of a running operation keeps retrying through node restarts and network blips. */
const POLL_PATIENCE_MS = 60_000;
const POLL_BACKOFF_CAP_MS = 5_000;

const STATUS = {
  "https://alloco.dev/problems/conflict": 409,
  "https://alloco.dev/problems/validation": 422,
  "https://alloco.dev/problems/not-found": 404,
} as const;

/** A failed operation as the error the same request would have thrown had it answered at once. */
export const failureOf = (operation: Schemas["Operation"]) =>
  operation.problem === null
    ? new Error(operation.error ?? `The operation ended ${operation.state.replaceAll("_", " ")}.`)
    : new ProblemError(operation.problem, STATUS[operation.problem.type]);

/** No answer, or a proxy that lost the node: worth reading again shortly. */
const transient = (error: unknown) =>
  error instanceof ProblemError && [0, 502, 503, 504].includes(error.status);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Reads `operationId`, retrying transient failures with capped backoff for a minute. */
const readOperation = async (operationId: string) => {
  const giveUpAt = Date.now() + POLL_PATIENCE_MS;
  for (let delay = POLL_MS; ; delay = Math.min(delay * 2, POLL_BACKOFF_CAP_MS)) {
    try {
      const { operation } = await read(
        api.GET("/v1/operations/{operationId}", { params: { path: { operationId } } }),
      );
      return operation;
    } catch (error) {
      if (!transient(error) || Date.now() + delay > giveUpAt) throw error;
      await sleep(delay);
    }
  }
};

/**
 * Resolves with `operationId` once it ended (done, failed, cancelled) or needs attention; throws
 * only when it cannot be read. Stops early, resolving `undefined`, when `wanted` turns false.
 */
export const operationEnd = async (
  operationId: string,
  wanted: () => boolean = () => true,
  onRead?: (operation: Schemas["Operation"]) => void,
): Promise<Schemas["Operation"] | undefined> => {
  while (wanted()) {
    const operation = await readOperation(operationId);
    onRead?.(operation);
    if (operation.finishedAt !== null || operation.state === "needs_attention") return operation;
    await sleep(POLL_MS);
  }
  return undefined;
};

/**
 * Resolves once `operationId` is done and throws as it failed; stops early, resolving `undefined`,
 * when `wanted` turns false.
 */
export const awaitOperation = async (
  operationId: string,
  wanted: () => boolean = () => true,
): Promise<Schemas["Operation"] | undefined> => {
  const operation = await operationEnd(operationId, wanted);
  if (operation !== undefined && operation.state !== "done") throw failureOf(operation);
  return operation;
};

/** Follows an accepted change to its end. */
export const followed = async <A extends Schemas["OperationAccepted"]>(
  answer: Promise<A>,
): Promise<A> => {
  const accepted = await answer;
  await awaitOperation(accepted.operationId);
  return accepted;
};

/**
 * Asks a compression to stop, again while the node answers it is not at it: it may be about to
 * start. Accepted, it may still finish first, so follow it to its end. Gives up once not `wanted`.
 */
export const cancelOperation = async (operationId: string, wanted: () => boolean) => {
  while (wanted()) {
    try {
      await read(
        api.POST("/v1/operations/{operationId}/cancel", { params: { path: { operationId } } }),
      );
      return;
    } catch (error) {
      if (!(error instanceof ProblemError) || error.code !== "operation_not_stoppable") throw error;
    }
    await sleep(POLL_MS);
  }
};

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

export const historyQuery = (
  scope: string,
  filters: {
    readonly category?: Schemas["HistoryCategory"];
    readonly search?: string;
    readonly person?: string;
  } = {},
) =>
  infiniteQueryOptions({
    queryKey: [...keys.history(scope), filters],
    initialPageParam: "",
    queryFn: ({ signal, pageParam }) =>
      read(
        api.GET("/v1/history", {
          params: {
            query: {
              scope,
              limit: "30",
              ...filters,
              ...(pageParam === "" ? {} : { before: pageParam }),
            },
          },
          signal,
        }),
      ),
    getNextPageParam: (page) => page.nextBefore ?? undefined,
  });
