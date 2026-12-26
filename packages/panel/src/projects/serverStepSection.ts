import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

import { Glide } from "../ui/Glide.ts";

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
  Glide(h, {
    // An empty list adds no gap.
    className: "-mt-3",
    content: h.ul
      .class("not-empty:pt-3", options.className ?? "divide-y")
      .attr("aria-label", options.label),
    rows: true,
    children: options.children,
  });
