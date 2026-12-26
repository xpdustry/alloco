import type { Html } from "effect/ui/html";

import { cn } from "./cn.ts";

export const Card = <M>(h: Html.H<M>, className?: string) =>
  h.div
    .class(
      cn(
        "group/card -m-px flex flex-col gap-0 overflow-clip rounded-xl border border-foreground/10 bg-card bg-clip-padding py-0 text-sm text-card-foreground inset-shadow-[0_1px_0_var(--card-highlight)]",
        className,
      ),
    )
    .attr("data-slot", "card");

export const Pane = <M>(h: Html.H<M>, className?: string) =>
  Card(h, cn("phone:in-[[data-panel-page]]:pane-bleed", className));

export const PaneBar = <M>(h: Html.H<M>, className?: string) =>
  h.div
    .class(cn("header-bar flex shrink-0 items-center gap-x-2 border-b", className))
    .attr("data-slot", "pane-bar");
