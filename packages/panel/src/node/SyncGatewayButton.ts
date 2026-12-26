import { type Access, Gateway } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { gateOf } from "../account/shared/accessGates.ts";
import { CheckAccess } from "../api/sharedQueries.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { failureNotice, notice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { ReconcileGateway } from "./nodeCommands.ts";
import { NOT_SYNCED } from "./nodeHealthReport.ts";

const SyncGatewayMessage = UiSchema.TaggedEnum({
  ClickedSync: {},
  SucceededSync: { status: Gateway.GatewayStatus },
  FailedSync: { problem: Problem },
});
const Message = SyncGatewayMessage;

const SYNC: Access.Check = { action: "gateway.reconcile", targets: {} };

export const SyncGatewayButton = Html.component({
  name: "SyncGatewayButton",
  props: Schema.Struct({ size: Schema.Literals(["default", "sm"]) }),
  model: Schema.Struct({ syncing: Schema.Boolean }),
  message: Message,
  queries: { gates: { query: CheckAccess, args: () => ({ checks: [SYNC] }) } },
}).make({
  init: () => ({ syncing: false }),
  update: {
    ClickedSync: ($) =>
      $.model.syncing
        ? $.model
        : $.evolve({ syncing: true }).run(
            ReconcileGateway.make({}).pipe(
              Command.match({
                onSuccess: (status) => Message.SucceededSync({ status }),
                onFailure: (error) => Message.FailedSync({ problem: problemOf(error) }),
              }),
            ),
          ),
    SucceededSync: ($, { status: { state, lastError } }) =>
      $.evolve({ syncing: false }).send(
        ToastProvider,
        state === "synced"
          ? notice("success", "Gateway configuration updated")
          : notice("danger", NOT_SYNCED[state], lastError?.detail),
      ),
    FailedSync: ($, { problem }) =>
      $.evolve({ syncing: false }).send(
        ToastProvider,
        failureNotice("Could not sync the gateway", problem),
      ),
  },
  view: (h, { syncing }) =>
    GatedButton(h, {
      key: "sync",
      props: {
        label: "Sync gateway",
        icon: "refresh",
        size: h.props.size,
        gate: gateOf(h.queries.gates, SYNC),
        loading: syncing,
      },
      onEmit: { Pressed: () => Message.ClickedSync() },
    }),
});
