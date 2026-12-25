import { Bytes, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { gateOf } from "../account/shared/accessGates.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess, GetOrganisationUsage } from "../api/sharedQueries.ts";
import { BudgetPreview } from "../org/BudgetPreview.ts";

const usageCheck = (orgId: Ids.OrgId) =>
  ({ action: "config.read", targets: { scope: `org:${orgId}` } }) as const;

/** What deleting a server gives back to its organisation's budget. */
export const FreedBudget = Html.component({
  name: "FreedBudget",
  props: Schema.Struct({ orgId: Ids.OrgId, unitId: Ids.UnitId }),
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({ Idle: {} }),
  queries: {
    access: {
      query: CheckAccess,
      args: ({ props }) => ({ checks: [usageCheck(props.orgId)] }),
    },
    usage: {
      query: GetOrganisationUsage,
      args: ({ props, queries }) =>
        gateOf(queries.access, usageCheck(props.orgId)).allowed
          ? { params: { orgId: props.orgId } }
          : undefined,
    },
  },
})
  .make({
    init: () => ({}),
    update: { Idle: ($) => $.model },
    view: (h) => {
      const usage = retainedQueryValue(h.queries.usage)?.usage ?? null;
      const hold = usage?.holds.find(({ unitId }) => unitId === h.props.unitId);
      return h.div.class("empty:hidden").children(
        hold === undefined
          ? null
          : BudgetPreview(h, {
              usage,
              delta: {
                cpuMillis: -hold.cpuMillis,
                memoryBytes: -hold.memoryMiB * Bytes.MiB,
                diskBytes: 0,
              },
            }),
      );
    },
  })
  .pipe(Component.provide(GetOrganisationUsage.layerLive));
