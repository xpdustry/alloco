import { Bytes } from "@alloco/contract";
import type { Html } from "effect/ui/html";

import { TooltipBox } from "./Tooltip.ts";

/** A rounded size that shows its exact bytes on hover. */
export const DataSize = <M>(
  h: Html.H<M>,
  options: { readonly key?: string; readonly bytes: number },
) => {
  const { bytes } = options;
  const words = Bytes.format(bytes);
  if (bytes < Bytes.KiB) return h.span.class("whitespace-nowrap tabular-nums").children(words);
  return TooltipBox(h, {
    ...(options.key === undefined ? {} : { key: options.key }),
    text: `${bytes.toLocaleString("en")} bytes`,
    trigger: (tooltip) => [
      tooltip
        .trigger(
          h.button.class(
            "cursor-help rounded-sm whitespace-nowrap underline decoration-muted-foreground/50 decoration-dotted underline-offset-4 tabular-nums focus-ring pointer-coarse:pointer-events-none",
          ),
        )
        .attr("type", "button")
        .children(words),
    ],
  });
};
