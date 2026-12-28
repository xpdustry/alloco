import type { Ids } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";

import { GetFleet } from "../api/queries.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { ListOperations } from "../operations/operationsApi.ts";
import { type Places, placeQueries, placesOf } from "../operations/placeChoices.ts";
import { ListAlerts } from "./alertsApi.ts";
import { alertFault, operationFault } from "./faultSummary.ts";

interface Within {
  readonly props: { readonly orgId: Ids.OrgId };
}

/** An organisation's open alerts and stuck operations, and the alerts on the reader's own account. */
export const orgFaultQueries = {
  me: placeQueries.me,
  orgs: placeQueries.orgs,
  fleets: {
    queryMany: GetFleet,
    args: ({ props, model }: Within & { readonly model: { readonly shown: boolean } }) =>
      model.shown ? [{ params: { orgId: props.orgId } }] : [],
  },
  alerts: {
    query: ListAlerts,
    args: ({ props }: Within) => ({ scope: `org:${props.orgId}`, state: "open" }) as const,
  },
  own: { query: ListAlerts, args: () => ({ scope: null, state: "open" }) as const },
  stuck: {
    query: ListOperations,
    args: ({ props }: Within) =>
      ({ scope: `org:${props.orgId}`, state: "needs_attention" }) as const,
  },
} as const;

type Read<Item> = AsyncResult.AsyncResult<{ readonly items: ReadonlyArray<Item> }, unknown>;
type AlertsRead = Read<Parameters<typeof alertFault>[0]>;

type Reads = Parameters<typeof placesOf>[0] & {
  readonly alerts: AlertsRead;
  readonly own: AlertsRead;
  readonly stuck: Read<Parameters<typeof operationFault>[0]>;
};

export const orgFaultsOf = (reads: Reads) => {
  const places: Places = placesOf(reads);
  const { alerts, own, stuck } = reads;
  const failed = AsyncResult.isFailure(alerts)
    ? alerts
    : AsyncResult.isFailure(own)
      ? own
      : AsyncResult.isFailure(stuck)
        ? stuck
        : undefined;
  return {
    places,
    faults: [
      ...(retainedQueryValue(alerts)?.items ?? []),
      ...(retainedQueryValue(own)?.items.filter(({ scope }) => scope.startsWith("person:")) ?? []),
    ]
      .map((alert) => alertFault(alert, places))
      .concat(
        (retainedQueryValue(stuck)?.items ?? []).map((operation) =>
          operationFault(operation, places),
        ),
      ),
    pending: [alerts, own, stuck].some((read) => AsyncResult.isInitial<unknown, unknown>(read)),
    failure: failed === undefined ? null : failed.cause,
  };
};
