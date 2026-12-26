import { type Access, Bytes, Ids } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";

import { gateOf } from "../account/shared/accessGates.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { CheckAccess, GetOperation } from "../api/sharedQueries.ts";
import { GatedButton } from "../ui/GatedButton.ts";
import { failureNotice } from "../ui/notices.ts";
import { Problem, problemOf } from "../ui/problem.ts";
import { ClearBuildCache } from "./nodeCommands.ts";

const Message = UiSchema.TaggedEnum({
  ClickedClear: {},
  StartedClear: { operationId: Ids.OperationId },
  FailedClear: { problem: Problem },
});

const CLEAR: Access.Check = { action: "system.builds.update", targets: {} };

export const ClearBuildCacheButton = Html.component({
  name: "ClearBuildCacheButton",
  props: Schema.Struct({ bytes: Schema.Finite }),
  model: Schema.Struct({ sending: Schema.Boolean, operationId: Schema.NullOr(Ids.OperationId) }),
  message: Message,
  queries: {
    gates: { query: CheckAccess, args: () => ({ checks: [CLEAR] }) },
    operation: {
      query: GetOperation,
      args: ({ model: { operationId } }) =>
        operationId === null ? undefined : { params: { operationId } },
    },
  },
}).make({
  init: () => ({ sending: false, operationId: null }),
  update: {
    ClickedClear: ($) =>
      $.model.sending
        ? $.model
        : $.evolve({ sending: true }).run(
            ClearBuildCache.make({}).pipe(
              Command.match({
                onSuccess: ({ operationId }) => Message.StartedClear({ operationId }),
                onFailure: (error) => Message.FailedClear({ problem: problemOf(error) }),
              }),
            ),
          ),
    StartedClear: ($, { operationId }) => $.set({ sending: false, operationId }),
    FailedClear: ($, { problem }) =>
      $.evolve({ sending: false }).send(
        ToastProvider,
        failureNotice("Could not clear the build cache", problem),
      ),
  },
  view: (h, { sending, operationId }) => {
    const gate = gateOf(h.queries.gates, CLEAR);
    const operation = retainedQueryValue(h.queries.operation)?.operation;
    const running =
      operationId !== null && (operation === undefined || operation.state === "running");
    if (!gate.allowed || h.props.bytes === 0) return h.div.class("hidden");
    return h.div
      .class("flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-foreground")
      .children(
        h.p
          .class("min-w-0 flex-1 basis-56 wrap-anywhere text-muted-foreground")
          .attr("role", "status")
          .children(
            running
              ? "Clearing the build cache. A running build ends first."
              : operation?.state === "failed"
                ? `Could not clear the build cache. ${operation.error ?? ""}`
                : `Clear the build cache to free ${Bytes.format(h.props.bytes)}. The next build of each project is slower.`,
          ),
        GatedButton(h, {
          key: "clear",
          props: { label: "Clear build cache", size: "sm", gate, loading: sending || running },
          onEmit: { Pressed: () => Message.ClickedClear() },
        }),
      );
  },
});
