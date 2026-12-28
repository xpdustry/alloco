import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { Link } from "./Link.ts";
import { TooltipBox } from "./Tooltip.ts";

/** A link that says more about itself on hover and focus. */
export const HintLink = <M, const C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly key?: string;
    readonly to: string;
    readonly text: string;
    readonly label: string;
    readonly look: string;
    readonly attrs?: Record<string, string>;
    readonly children: C;
  },
) =>
  TooltipBox(h, {
    ...(options.key === undefined ? {} : { key: options.key }),
    text: options.text,
    trigger: (tooltip) => [
      tooltip
        .trigger(Link(h, options.to).class(options.look))
        .attrs({ ...options.attrs, "aria-label": options.label })
        .children(options.children),
    ],
  });
