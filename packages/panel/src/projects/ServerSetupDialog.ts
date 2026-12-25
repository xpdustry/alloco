import { Ids } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { GetUnit } from "../api/queries.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { GetOperation } from "../api/sharedQueries.ts";
import { OperationDetail } from "../operations/OperationDetail.ts";
import { Button } from "../ui/Button.ts";
import { Dialog } from "../ui/Dialog.ts";
import { problemOf } from "../ui/problem.ts";

const ServerSetupMessage = UiSchema.TaggedEnum({ ClickedOpen: {}, ClickedBack: {} });
const ServerSetupEvents = UiSchema.TaggedEnum({ Opened: {}, WentBack: {} });

export const ServerSetupDialog = Html.component({
  name: "ServerSetupDialog",
  props: Schema.Struct({
    unitId: Ids.UnitId,
    operationId: Ids.OperationId,
    name: Schema.String,
  }),
  model: Schema.Struct({}),
  message: ServerSetupMessage,
  events: ServerSetupEvents,
  queries: {
    operation: {
      query: GetOperation,
      args: ({ props }) => ({ params: { operationId: props.operationId } }),
    },
    unit: {
      query: GetUnit,
      args: ({ props, queries }) => {
        const state = retainedQueryValue(queries.operation)?.operation.state;
        return state === "failed" || state === "cancelled"
          ? { params: { unitId: props.unitId } }
          : undefined;
      },
    },
  },
}).make({
  init: () => ({}),
  update: {
    ClickedOpen: ($) => $.emit(ServerSetupEvents.Opened()),
    ClickedBack: ($) => $.emit(ServerSetupEvents.WentBack()),
  },
  view: (h) => {
    const { unit } = h.queries;
    const removed = AsyncResult.isFailure(unit) && problemOf(unit.cause).status === 404;
    const leave = removed ? ServerSetupMessage.ClickedBack() : ServerSetupMessage.ClickedOpen();
    return Dialog(h, {
      key: "setup",
      open: true,
      side: "right",
      title: `Setup for ${h.props.name}`,
      description: removed
        ? "Setup failed. The server was removed."
        : "Setup continues if you close this dialog.",
      onClose: leave,
      body: () => [
        OperationDetail(h, { key: "steps", props: { operationId: h.props.operationId } }),
      ],
      footer: () => [
        Button(h, { onPress: leave, children: [removed ? "Back to form" : "Open server"] }),
      ],
    });
  },
});
