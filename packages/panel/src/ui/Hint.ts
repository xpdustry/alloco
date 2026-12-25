import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Tooltip } from "effect/ui/kit";

import { TOOLTIP } from "./tooltipLook.ts";

const HintMessage = UiSchema.TaggedEnum({
  Pressed: {},
  RequestedOpen: { open: Schema.Boolean },
});

const HintEvents = UiSchema.TaggedEnum({ Pressed: {} });

/** A button that says more about itself on hover and focus. */
export const Hint = Html.component({
  name: "Hint",
  props: Schema.Struct({
    text: Schema.NullOr(Schema.String),
    /** Set when the content does not name the button. */
    label: Schema.optionalKey(Schema.String),
    look: Schema.String,
    attrs: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    side: Schema.optionalKey(Schema.Literals(["top", "right", "bottom", "left"])),
  }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: HintMessage,
  events: HintEvents,
  slots: ["content"],
}).make({
  init: () => ({ open: false }),
  update: {
    Pressed: ($) => $.set({ open: false }).emit(HintEvents.Pressed()),
    RequestedOpen: ($, { open }) => $.set({ open }),
  },
  view: (h, { open }) => {
    const { text, label, look, attrs, side = "top" } = h.props;
    return Tooltip(h, {
      props: { open: open && text !== null, side, sideOffset: 4 },
      onEmit: {
        RequestedOpen: () => HintMessage.RequestedOpen({ open: true }),
        RequestedClose: () => HintMessage.RequestedOpen({ open: false }),
      },
      view: (tooltip) =>
        h.span.class("contents").children(
          tooltip
            .trigger(h.button.class(look))
            .attrs({ ...attrs, type: "button", "aria-label": label })
            .on("click", HintMessage.Pressed())
            .children(h.slots.content),
          tooltip
            .positioner(h.div.class(TOOLTIP.positioner))
            .children(tooltip.popup(h.div.class(TOOLTIP.popup)).children(text)),
        ),
    });
  },
});
