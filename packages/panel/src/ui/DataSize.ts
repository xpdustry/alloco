import { Bytes } from "@alloco/contract";
import * as Schema from "effect/Schema";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Tooltip } from "effect/ui/kit";

import { TOOLTIP } from "./tooltipLook.ts";

const DataSizeMessage = UiSchema.TaggedEnum({ RequestedOpen: { open: Schema.Boolean } });

/** A rounded size that shows its exact bytes on hover. */
export const DataSize = Html.component({
  name: "DataSize",
  props: Schema.Struct({ bytes: Schema.Finite }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: DataSizeMessage,
}).make({
  init: () => ({ open: false }),
  update: { RequestedOpen: ($, { open }) => $.evolve({ open }) },
  view: (h, { open }) => {
    const { bytes } = h.props;
    const words = Bytes.format(bytes);
    if (bytes < Bytes.KiB) return h.span.class("whitespace-nowrap tabular-nums").children(words);
    return Tooltip(h, {
      props: { open, side: "top", sideOffset: 4 },
      onEmit: {
        RequestedOpen: () => DataSizeMessage.RequestedOpen({ open: true }),
        RequestedClose: () => DataSizeMessage.RequestedOpen({ open: false }),
      },
      view: (tooltip) =>
        h.span
          .class("contents")
          .children(
            tooltip
              .trigger(
                h.button.class(
                  "cursor-help rounded-sm whitespace-nowrap underline decoration-muted-foreground/50 decoration-dotted underline-offset-4 tabular-nums focus-ring pointer-coarse:pointer-events-none",
                ),
              )
              .attr("type", "button")
              .children(words),
            tooltip
              .positioner(h.div.class(TOOLTIP.positioner))
              .children(
                tooltip
                  .popup(h.div.class(TOOLTIP.popup))
                  .children(`${bytes.toLocaleString("en")} bytes`),
              ),
          ),
    });
  },
});
