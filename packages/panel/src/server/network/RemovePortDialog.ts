import { Catalog, type Ids } from "@alloco/contract";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { Button } from "../../ui/Button.ts";
import { ProblemBanner } from "../../ui/Callout.ts";
import { AffectedLists } from "../../ui/ConfirmDialog.ts";
import { Dialog, DialogCancel } from "../../ui/Dialog.ts";
import { Icon, Spinner } from "../../ui/Icons.ts";
import { Problem } from "../../ui/problem.ts";
import { removalFacts } from "./unitDomainViews.ts";
import { ListDomains, RereadDomains } from "./unitNetworkApi.ts";
import { portLabel } from "./unitPortDraft.ts";

const RemovePortMessage = UiSchema.TaggedEnum({
  Opened: {},
  ClickedRecheck: {},
  StartedCheck: {},
  ClickedConfirm: {},
  ClickedCancel: {},
});

const RemovePortEvents = UiSchema.TaggedEnum({ Confirmed: {}, Closed: {} });

/** Removing a port releases its domains, so an earlier list cannot stand in for a failed read. */
const reread = (unitId: Ids.UnitId) =>
  RereadDomains.make({ unitId }).pipe(Command.map(() => RemovePortMessage.StartedCheck()));

export const RemovePortDialog = Html.component({
  name: "RemovePortDialog",
  props: Schema.Struct({
    open: Schema.Boolean,
    server: Schema.String,
    port: Catalog.UnitPort,
    ports: Schema.Array(Catalog.UnitPort),
    denied: Schema.NullOr(Schema.String),
    pending: Schema.Boolean,
    problem: Schema.NullOr(Problem),
  }),
  model: Schema.Struct({ asking: Schema.Boolean }),
  message: RemovePortMessage,
  events: RemovePortEvents,
  queries: {
    domains: {
      query: ListDomains,
      args: ({ props }) => ({ params: { unitId: props.port.unitId } }),
    },
  },
}).make({
  init: () => ({ asking: false }),
  onPropsChange: (props, previous) =>
    props.open && !previous.open ? RemovePortMessage.Opened() : undefined,
  update: {
    Opened: ($) => $.evolve({ asking: true }).run(reread($.props.port.unitId)),
    ClickedRecheck: ($) => $.evolve({ asking: true }).run(reread($.props.port.unitId)),
    StartedCheck: ($) => $.evolve({ asking: false }),
    ClickedConfirm: ($) => $.emit(RemovePortEvents.Confirmed()),
    ClickedCancel: ($) => $.emit(RemovePortEvents.Closed()),
  },
  view: (h, { asking }) => {
    const read = h.queries.domains;
    const checking = asking || read.waiting;
    const unread = AsyncResult.isFailure(read) ? read.cause : null;
    const domains = AsyncResult.isSuccess(read) && !checking ? read.value : null;
    const { open, server, port, ports, denied, pending, problem } = h.props;
    return Dialog(h, {
      alert: true,
      open,
      title: `Remove port ${portLabel(port)} from ${server}?`,
      dismissible: !pending,
      onClose: RemovePortMessage.ClickedCancel(),
      body: () => [
        h.div
          .key("consequences")
          .class("flex flex-col gap-2 text-sm text-muted-foreground not-last:mb-4")
          .children(
            denied === null ? null : h.p.key("denied").children(denied),
            h.p
              .key("access")
              .children(
                port.hostPort === null
                  ? "Other servers in this project will lose access through this port."
                  : `This also frees public port ${port.hostPort}/${port.protocol}.`,
              ),
            unread !== null
              ? ProblemBanner(h, {
                  title: "Could not check the port and its domains",
                  error: unread,
                  retry: { onPress: RemovePortMessage.ClickedRecheck(), pending: checking },
                })
              : domains === null
                ? Spinner(h)
                : AffectedLists(h, removalFacts(port, ports, domains)),
          ),
        problem === null ? null : ProblemBanner(h, { error: problem }),
      ],
      footer: (dialog) => [
        DialogCancel(h, dialog, { disabled: pending }),
        Button(h, {
          variant: "destructive",
          loading: pending,
          disabled: denied !== null || domains === null,
          onPress: RemovePortMessage.ClickedConfirm(),
          children: [Icon(h, "trash"), "Remove port"],
        }),
      ],
    });
  },
});
