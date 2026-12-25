import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { cn } from "./cn.ts";
import { Fold } from "./Fold.ts";
import { Icon } from "./Icons.ts";

/** Settings most people leave alone, folded under a line that says what they are. */
export const Advanced = <M, const C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly summary: string;
    readonly open: boolean;
    /** Keeps a field with an error in view. */
    readonly invalid?: boolean;
    readonly onToggle: (open: boolean) => M;
    readonly className?: string;
    readonly children: C;
  },
) =>
  Fold(h, {
    key: options.key,
    open: options.open || options.invalid === true,
    onToggle: options.onToggle,
    root: h.div.class(cn("flex min-w-0 flex-col", options.className)),
    head: (trigger) => [
      trigger(
        h.button.class(
          "group touch-target flex min-h-8 w-full items-center gap-2 rounded-md text-left text-xs text-muted-foreground focus-ring hover:text-foreground pointer-coarse:min-h-11",
        ),
      ).children(
        Icon(
          h,
          "chevronRight",
          "size-3.5 shrink-0 duration-200 ease-panel group-data-[panel-open]:rotate-90 motion-safe:transition-transform",
        ),
        h.span.class("font-medium").children("Advanced"),
        h.span.class("min-w-0 truncate font-mono text-muted-foreground").children(options.summary),
      ),
    ],
    children: [h.div.class("grid gap-4 pt-3 pb-1 sm:grid-cols-3").children(options.children)],
  });
