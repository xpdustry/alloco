import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Tooltip } from "effect/ui/kit";

import { Link } from "./Link.ts";
import { TOOLTIP } from "./tooltipLook.ts";

const HintLinkMessage = UiSchema.TaggedEnum({ RequestedOpen: { open: Schema.Boolean } });

/** A link that says more about itself on hover and focus. */
export const HintLink = Html.component({
  name: "HintLink",
  props: Schema.Struct({
    to: Schema.String,
    text: Schema.String,
    label: Schema.String,
    look: Schema.String,
    attrs: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: HintLinkMessage,
  slots: ["content"],
}).make({
  init: () => ({ open: false }),
  update: { RequestedOpen: ($, { open }) => $.set({ open }) },
  view: (h, { open }) => {
    const { to, text, label, look, attrs } = h.props;
    return Tooltip(h, {
      props: { open, side: "top", sideOffset: 4 },
      onEmit: {
        RequestedOpen: () => HintLinkMessage.RequestedOpen({ open: true }),
        RequestedClose: () => HintLinkMessage.RequestedOpen({ open: false }),
      },
      view: (tooltip) =>
        h.span.class("contents").children(
          tooltip
            .trigger(Link(h, to).class(look))
            .attrs({ ...attrs, "aria-label": label })
            .children(h.slots.content),
          tooltip
            .positioner(h.div.class(TOOLTIP.positioner))
            .children(tooltip.popup(h.div.class(TOOLTIP.popup)).children(text)),
        ),
    });
  },
});
