import * as Schema from "effect/Schema";
import { type Component, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { Tooltip } from "effect/ui/kit";

import { cn } from "./cn.ts";
import { TOOLTIP } from "./popupLook.ts";

const TooltipBoxMessage = UiSchema.TaggedEnum({
  RequestedOpen: { open: Schema.Boolean },
});

const TooltipHolder = Html.component({
  name: "TooltipBox",
  props: Schema.Struct({
    disabled: Schema.optionalKey(Schema.Boolean),
    side: Schema.optionalKey(Schema.Literals(["top", "right", "bottom", "left"])),
  }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: TooltipBoxMessage,
}).make({
  init: () => ({ open: false }),
  update: {
    RequestedOpen: ($, { open }) => $.set({ open }),
  },
  parts: (p, { open }) =>
    p.child(Tooltip, {
      props: {
        open: open && p.props.disabled !== true,
        side: p.props.side ?? "top",
        sideOffset: 4,
      },
      onEmit: {
        RequestedOpen: () => TooltipBoxMessage.RequestedOpen({ open: true }),
        RequestedClose: () => TooltipBoxMessage.RequestedOpen({ open: false }),
      },
      parts: (tooltip) => tooltip,
    }),
});

export type TooltipParts = Component.Headless.Parts<typeof TooltipHolder>;

export const TooltipBox = <
  M,
  const T extends View.Children<M>,
  const P extends View.Children<M> = [],
  const A extends View.Children<M> = [],
>(
  h: Html.H<M>,
  options: {
    readonly key?: string;
    readonly text?: string | null;
    readonly tip?: P;
    readonly side?: "top" | "right" | "bottom" | "left";
    readonly popupClass?: string;
    readonly trigger: (tooltip: TooltipParts) => T;
    readonly after?: A;
  },
) => {
  const disabled =
    options.tip === undefined && (options.text === undefined || options.text === null);
  return TooltipHolder(h, {
    key: options.key,
    props: {
      disabled,
      ...(options.side === undefined ? {} : { side: options.side }),
    },
    view: (tooltip) =>
      h.span
        .class("contents")
        .children(
          options.trigger(tooltip),
          options.after ?? null,
          tooltip
            .positioner(h.div.class(TOOLTIP.positioner))
            .children(
              tooltip
                .popup(h.div.class(cn(TOOLTIP.popup, options.popupClass)))
                .children(options.tip ?? options.text ?? null),
            ),
        ),
  });
};
