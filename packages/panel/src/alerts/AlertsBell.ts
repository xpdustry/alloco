import { Ids } from "@alloco/contract";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Popover } from "effect/ui/kit";

import { RetryReads } from "../api/refetch.ts";
import { Navigation } from "../navigation/Navigation.ts";
import { buttonLook, PlainButton, ROUND } from "../ui/Button.ts";
import { ProblemBanner } from "../ui/Callout.ts";
import { cn } from "../ui/cn.ts";
import { Dialog } from "../ui/Dialog.ts";
import { Icon, Spinner } from "../ui/Icons.ts";
import { INFO_POSITIONER } from "../ui/InfoPopover.ts";
import { Viewport } from "../ui/Viewport.ts";
import { FaultList } from "./FaultList.ts";
import { faultSummaryOf } from "./faultSummary.ts";
import { orgFaultQueries, orgFaultsOf } from "./orgFaults.ts";

const AlertsBellMessage = UiSchema.TaggedEnum({
  RequestedOpen: { open: Schema.Boolean },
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
  model: Schema.Struct({ open: Schema.Boolean, opened: Schema.Array(Schema.String) }),
  message: AlertsBellMessage,
  reads: { viewport: Viewport },
  queries: orgFaultQueries,
}).make({
  init: () => ({ open: false, opened: [] }),
  update: {
    RequestedOpen: ($, { open }) => $.evolve({ open }),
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
  view: (h, { open, opened }) => {
    const { faults, places, pending, failure } = orgFaultsOf(h.queries);
    const { unseen, urgentKey } = faultSummaryOf(faults);
    const label = unseen === 0 ? "Alerts" : `${unseen} active alert${unseen === 1 ? "" : "s"}`;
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
      failure === null
        ? null
        : h.div
            .key("failure")
            .class("m-3")
            .children(
              ProblemBanner(h, {
                raised: false,
                title: "Could not load all alerts",
                error: failure,
                retry: { onPress: AlertsBellMessage.ClickedRetry(), pending: false },
              }),
            ),
      faults.length > 0
        ? FaultList(h, {
            faults,
            places,
            opened,
            onToggle: (key, next) => AlertsBellMessage.ToggledFault({ key, open: next }),
          })
        : pending
          ? h.div.key("pending").class("grid place-items-center p-6").children(Spinner(h))
          : failure === null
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
                    h.p.class("text-xs text-muted-foreground").children("No active faults."),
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
          title: "Alerts",
          onClose: AlertsBellMessage.RequestedOpen({ open: false }),
          body: () => [h.div.class("-mx-4 border-t").children(list)],
        }),
      );
    return Popover(h, {
      props: { open, side: "bottom", align: "end", sideOffset: 4 },
      onEmit: {
        RequestedOpen: () => AlertsBellMessage.RequestedOpen({ open: true }),
        RequestedClose: () => AlertsBellMessage.RequestedOpen({ open: false }),
        Settled: () => undefined,
      },
      view: (popover) =>
        h.div.class("contents").children(
          popover.trigger({ element: shape }).children(face),
          popover.portal(h.div)?.children(
            popover.positioner(h.div.class(INFO_POSITIONER)).children(
              popover
                .popup(
                  h.div.class(
                    "z-50 flex max-h-(--available-height) w-100 max-w-(--available-width) origin-(--transform-origin) flex-col overflow-hidden rounded-lg bg-popover text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10 outline-hidden transition-none duration-(--duration-pop) motion-reduce:animate-none! data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 data-closed:fill-mode-forwards",
                  ),
                )
                .attr("data-slot", "popover-content")
                .children(
                  h.div
                    .class("flex shrink-0 items-center gap-2 border-b px-3 py-2.5")
                    .children(
                      popover.title(h.h2.class("text-sm font-semibold")).children("Alerts"),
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
