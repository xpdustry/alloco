import type { Gateway, Ids } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Str from "effect/String";
import type { Component, Query } from "effect/ui";

import { checkHostname, isInZone } from "../account/shared/hostnames.ts";
import type { ListOrganisations } from "../api/queries.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { type ListIntegrations } from "../api/sharedQueries.ts";
import type { SelectOption } from "../ui/SelectField.ts";

export interface PanelZones {
  readonly choices: ReadonlyArray<SelectOption & { readonly value: Ids.IntegrationId }>;
  readonly loading: boolean;
  readonly failed: ReadonlyArray<string>;
}

const covers = ({ kind, hasCredential, address }: Gateway.Integration, hostname: string) =>
  kind === "cloudflare" && hasCredential && isInZone(hostname, address);

export const panelZonesOf = (
  hostname: string,
  organisations: Query.Result<typeof ListOrganisations>,
  lists: Component.KeyedResults<typeof ListIntegrations>,
): PanelZones => {
  const listed = retainedQueryValue(organisations)?.organisations ?? null;
  if (listed === null) {
    const failed = AsyncResult.isFailure(organisations);
    return { choices: [], loading: !failed, failed: failed ? ["the organisations"] : [] };
  }
  const read = listed.map(({ id, name }) => {
    const result = lists.find(({ args }) => args.params.orgId === id)?.result;
    return {
      name,
      integrations:
        result === undefined ? null : (retainedQueryValue(result)?.integrations ?? null),
      failed: result !== undefined && AsyncResult.isFailure(result),
    };
  });
  return {
    choices: read.flatMap(({ name, integrations }) =>
      (integrations ?? [])
        .filter((integration) => covers(integration, hostname))
        .map((integration) => ({
          value: integration.id,
          label: `${integration.name} (${integration.address}, ${name})`,
        })),
    ),
    loading: read.some(({ integrations, failed }) => integrations === null && !failed),
    failed: read
      .filter(({ integrations, failed }) => integrations === null && failed)
      .map(({ name }) => name),
  };
};

export const usableIntegration = (
  { choices, loading, failed }: PanelZones,
  integration: Ids.IntegrationId | null,
) => {
  const complete = !loading && failed.length === 0;
  return complete && !choices.some(({ value }) => value === integration) ? null : integration;
};

export const hostnameProblem = (hostname: string) =>
  Str.isEmpty(hostname)
    ? null
    : checkHostname(hostname, "exact", "Use a full hostname, such as panel.example.org.");
