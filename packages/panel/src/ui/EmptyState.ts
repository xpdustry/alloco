import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { cn } from "./cn.ts";
import { Icon, type IconName } from "./Icons.ts";

export const EmptyState = <M, const A extends View.Children<M> = []>(
  h: Html.H<M>,
  options: {
    readonly icon: IconName;
    readonly title: string;
    readonly description?: string | View.Children<M, never>;
    readonly action?: A;
    readonly className?: string;
  },
) =>
  h.div
    .class(
      cn(
        "flex w-full min-w-0 flex-1 flex-col items-center justify-center gap-4 rounded-xl border-dashed p-6 text-center text-balance",
        options.className,
      ),
    )
    .attr("data-slot", "empty")
    .children(
      h.div
        .class("flex w-full max-w-sm min-w-0 flex-col items-center gap-2")
        .children(
          h.div
            .class(
              "mb-2 flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground",
            )
            .children(Icon(h, options.icon)),
          h.div
            .class("max-w-full text-sm font-medium tracking-tight wrap-anywhere")
            .children(options.title),
          options.description === undefined
            ? null
            : h.div
                .class("max-w-full text-sm/relaxed wrap-anywhere text-muted-foreground")
                .children(options.description),
        ),
      options.action === undefined
        ? null
        : h.div
            .class("flex w-full max-w-sm min-w-0 flex-col items-center gap-2.5 text-sm")
            .children(options.action),
    );
