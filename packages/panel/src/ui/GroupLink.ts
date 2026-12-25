import type { Html } from "effect/ui/html";

import { Icon } from "./Icons.ts";
import { Link } from "./Link.ts";

/** Leads from the head of a group to the screen that has the rest. */
export const GroupLink = <M>(
  h: Html.H<M>,
  options: {
    readonly to: string;
    readonly label: string;
    /** Completes the label for a screen reader that hears the link alone. */
    readonly about: string;
  },
) =>
  Link(h, options.to)
    .key("group-link")
    .class(
      "group/more touch-target -mr-1.5 inline-flex h-8 items-center gap-0.5 rounded-md pr-0.5 pl-2 text-xs font-medium text-muted-foreground focus-ring transition-colors hover:bg-muted hover:text-foreground",
    )
    .children(
      options.label,
      h.span.class("sr-only").children(` ${options.about}`),
      Icon(
        h,
        "chevronRight",
        "size-4 group-hover/more:translate-x-0.5 motion-safe:transition-transform",
      ),
    );
