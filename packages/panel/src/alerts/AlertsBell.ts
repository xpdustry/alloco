import { Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Popover } from "effect/ui/kit";

import { GetFleet } from "../api/queries.ts";
import { RetryReads } from "../api/refetch.ts";
import { retainedQueryValue } from "../api/retainedQueryValue.ts";
import { Navigation } from "../navigation/Navigation.ts";
import { placeQueries, placesOf } from "../operations/placeChoices.ts";
import { buttonLook, PlainButton, ROUND } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { cn } from "../ui/cn.ts";
import { Dialog } from "../ui/Dialog.ts";
import { Icon, Spinner } from "../ui/Icons.ts";
import { INFO_POPUP, INFO_POSITIONER } from "../ui/InfoPopover.ts";
import { Viewport } from "../ui/Viewport.ts";
import { notificationsQuery } from "./alertsApi.ts";
import { FaultList } from "./FaultList.ts";
import { alertFault, operationFault, urgentKeyOf } from "./faultSummary.ts";

const AlertsBellMessage = UiSchema.TaggedEnum({
  RequestedOpen: { open: Schema.Boolean },
  Closed: {},
  ToggledFault: { key: Schema.String, open: Schema.Boolean },
  ClickedRetry: {},
});

const Count = <M>(h: Html.H<M>, count: number, className?: string) =>
  h.span
    .class(
      cn(
        "inline-grid h-4.5 min-w-4.5 place-items-center rounded-full bg-attention px-1.5 text-2xs leading-none font-semibold text-attention-foreground tabular-nums",
        className,
      ),
    )
    .children(`${count}`);

/** The faults of an organisation, behind a button that counts the ones nobody has acknowledged. */
export const AlertsBell = Html.component({
  name: "AlertsBell",
  props: Schema.Struct({ orgId: Ids.OrgId, round: Schema.Boolean }),
  model: Schema.Struct({
    open: Schema.Boolean,
    shown: Schema.Boolean,
    opened: Schema.Array(Schema.String),
  }),
  message: AlertsBellMessage,
  reads: { viewport: Viewport },
  queries: {
    ...placeQueries,
    fleets: {
      queryMany: GetFleet,
      args: ({ props, model }) => (model.shown ? [{ params: { orgId: props.orgId } }] : []),
    },
    notifications: notificationsQuery,
  },
}).make({
  init: () => ({ open: false, shown: false, opened: [] }),
  update: {
    RequestedOpen: ($, { open }) => $.evolve({ open, shown: open || $.model.shown }),
    Closed: ($) => $.evolve({ shown: $.model.open }),
    ToggledFault: ($, { key, open }) =>
      $.evolve({
        opened: (opened) => (open ? [...opened, key] : opened.filter((each) => each !== key)),
      }),
    ClickedRetry: ($) => $.run(RetryReads.make().pipe(Command.asNoop)),
  },
  subscriptions: ({ model }) =>
    model.open
      ? [
          Subscription.make(
            "places",
            Stream.unwrap(Effect.map(Navigation, ({ places }) => places)).pipe(
              Stream.map(() => AlertsBellMessage.RequestedOpen({ open: false })),
            ),
          ),
        ]
      : [],
  view: (h, { open, opened, shown }) => {
    const read = h.queries.notifications;
    const notifications = retainedQueryValue(read);
    const unseen = notifications?.unseen ?? 0;
    const urgentKey = notifications === null ? "" : urgentKeyOf(notifications);
    const places = placesOf(h.queries);
    const faults =
      shown && notifications !== null
        ? [
            ...notifications.alerts.map((alert) => alertFault(alert, places)),
            ...notifications.operations.map((operation) => operationFault(operation, places)),
          ]
        : [];
    const label =
      unseen === 0 ? "Notifications" : `${unseen} active notification${unseen === 1 ? "" : "s"}`;
    const phone = h.reads.viewport.shell === "phone";
    const shape = PlainButton(h)
      .class(
        buttonLook({
          variant: "ghost",
          size: "icon-sm",
          className: cn("relative aria-expanded:bg-accent", h.props.round && ROUND),
        }),
      )
      .attrs({
        "aria-label": label,
        "data-urgent": urgentKey === "" ? undefined : "true",
      });
    const face = [
      Icon(h, "bell", "size-4!"),
      unseen === 0
        ? null
        : h.span
            .key("count")
            .class("absolute -top-1 -right-1.5 grid")
            .attr("aria-hidden", "true")
            .children(
              urgentKey === ""
                ? null
                : h.span
                    .key(urgentKey)
                    .class(
                      "col-start-1 row-start-1 animate-alert-ping rounded-full bg-attention/70 motion-reduce:hidden",
                    ),
              Count(h, unseen, "col-start-1 row-start-1 ring-2 ring-background"),
            ),
    ];
    const list = [
      AsyncResult.isFailure(read)
        ? h.div
            .key("failure")
            .class("m-3")
            .children(
              ProblemBanner(h, {
                raised: false,
                title: "Could not load notifications",
                error: read.cause,
                retry: { onPress: AlertsBellMessage.ClickedRetry(), pending: false },
              }),
            )
        : null,
      faults.length > 0
        ? FaultList(h, {
            faults,
            places,
            opened,
            onToggle: (key, next) => AlertsBellMessage.ToggledFault({ key, open: next }),
          })
        : AsyncResult.isInitial(read)
          ? h.div.key("pending").class("grid place-items-center p-6").children(Spinner(h))
          : AsyncResult.isSuccess(read)
            ? h.div
                .key("clear")
                .class("flex items-center gap-2.5 px-3 py-3.5")
                .children(
                  h.span
                    .class(
                      "flex size-8 items-center justify-center rounded-md bg-success/15 text-success-foreground",
                    )
                    .children(Icon(h, "success")),
                  h.div(
                    h.p.class("text-sm").children("All clear"),
                    h.p.class("text-xs text-muted-foreground").children("No active notifications."),
                  ),
                )
            : null,
    ];
    if (phone)
      return h.div.class("contents").children(
        shape
          .attrs({ "aria-haspopup": "dialog", "aria-expanded": `${open}` })
          .on("click", AlertsBellMessage.RequestedOpen({ open: true }))
          .children(face),
        Dialog(h, {
          key: "sheet",
          open,
          title: "Notifications",
          onClose: AlertsBellMessage.RequestedOpen({ open: false }),
          onClosed: AlertsBellMessage.Closed(),
          body: () => [h.div.class("-mx-4 border-t").children(list)],
        }),
      );
    return Popover(h, {
      props: { open, side: "bottom", align: "end", sideOffset: 4 },
      onEmit: {
        RequestedOpen: () => AlertsBellMessage.RequestedOpen({ open: true }),
        RequestedClose: () => AlertsBellMessage.RequestedOpen({ open: false }),
        Settled: ({ open }) => (open ? undefined : AlertsBellMessage.Closed()),
      },
      view: (popover) =>
        h.div.class("contents").children(
          popover.trigger({ element: shape }).children(face),
          popover.portal(h.div)?.children(
            popover.positioner(h.div.class(INFO_POSITIONER)).children(
              popover
                .popup(h.div.class(INFO_POPUP.inbox))
                .attr("data-slot", "popover-content")
                .children(
                  h.div
                    .class("flex shrink-0 items-center gap-2 border-b px-3 py-2.5")
                    .children(
                      popover.title(h.h2.class("text-sm font-semibold")).children("Notifications"),
                      unseen === 0 ? null : Count(h, unseen),
                    ),
                  h.div.class("min-h-0 overflow-y-auto").children(list),
                ),
            ),
          ),
        ),
    });
  },
});
