import type { AsyncResult } from "effect/reactivity";

import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { ListOperations } from "../operations/operationsApi.ts";
import { type Places, placeQueries } from "../operations/placeChoices.ts";
import { ListAlerts } from "./alertsApi.ts";
import { alertFault, operationFault } from "./faultSummary.ts";

type Read<Item> = AsyncResult.AsyncResult<{ readonly items: ReadonlyArray<Item> }, unknown>;

/** A null scope asks for everything the reader can see, their own account included. */
export const openFaultQueries = {
  ...placeQueries,
  alerts: { query: ListAlerts, args: () => ({ scope: null, state: "open" }) as const },
  stuck: {
    query: ListOperations,
    args: () => ({ scope: null, state: "needs_attention" }) as const,
  },
} as const;

export const faultsIn = (
  reads: {
    readonly alerts: Read<Parameters<typeof alertFault>[0]>;
    readonly stuck: Read<Parameters<typeof operationFault>[0]>;
  },
  places: Places,
) => [
  ...(retainedQueryValue(reads.alerts)?.items ?? []).map((alert) => alertFault(alert, places)),
  ...(retainedQueryValue(reads.stuck)?.items ?? []).map((operation) =>
    operationFault(operation, places),
  ),
];
