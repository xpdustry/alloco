import type { Alerts, Ids } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";

import { GetFleet } from "../api/queries.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { ListOperations } from "../operations/operationsApi.ts";
import { type Places, placeQueries, placesOf } from "../operations/placeChoices.ts";
import { GetNotifications, ListAlerts } from "./alertsApi.ts";
import { alertFault, operationFault } from "./faultSummary.ts";

interface Within {
  readonly props: { readonly orgId: Ids.OrgId };
}

/** An organisation's open alerts and stuck operations, and the alerts on the node and the reader's account. */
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
  notifications: { query: GetNotifications, args: () => ({}) },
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
  readonly notifications: AsyncResult.AsyncResult<Alerts.Notifications, unknown>;
  readonly stuck: Read<Parameters<typeof operationFault>[0]>;
};

export const orgFaultsOf = (reads: Reads) => {
  const places: Places = placesOf(reads);
  const { alerts, notifications, stuck } = reads;
  const failed = AsyncResult.isFailure(alerts)
    ? alerts
    : AsyncResult.isFailure(notifications)
      ? notifications
      : AsyncResult.isFailure(stuck)
        ? stuck
        : undefined;
  return {
    places,
    faults: [
      ...(retainedQueryValue(alerts)?.items ?? []),
      ...(retainedQueryValue(notifications)?.alerts ?? []),
    ]
      .map((alert) => alertFault(alert, places))
      .concat(
        (retainedQueryValue(stuck)?.items ?? []).map((operation) =>
          operationFault(operation, places),
        ),
      ),
    pending: [alerts, notifications, stuck].some((read) =>
      AsyncResult.isInitial<unknown, unknown>(read),
    ),
    failure: failed === undefined ? null : failed.cause,
  };
};
