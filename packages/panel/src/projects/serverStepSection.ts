import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { cn } from "../ui/cn.ts";

export const StepHeading = <M, const C extends View.Children<M>>(
  h: Html.H<M>,
  title: string,
  aside: C,
) =>
  h.div
    .class("flex flex-wrap items-center justify-between gap-2")
    .children(h.h3.class("text-sm font-medium").children(title), aside);

export const StepList = <M, const C extends View.Children<M>>(
  h: Html.H<M>,
  options: { readonly label: string; readonly className?: string; readonly children: C },
) =>
  h.ul
    .class(cn("divide-y", options.className))
    .attr("aria-label", options.label)
    .children(options.children);
