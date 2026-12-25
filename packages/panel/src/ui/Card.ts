import type { Html } from "effect/ui/html";

import { cn } from "./cn.ts";

export const Card = <M>(h: Html.H<M>, className?: string) =>
  h.div
    .class(
      cn(
        "group/card flex flex-col gap-0 overflow-clip rounded-xl bg-card py-0 text-sm text-card-foreground ring-1 inset-shadow-[0_1px_0_var(--card-highlight)] ring-foreground/10",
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
