import type { Html } from "effect/ui/html";

import { cn } from "../ui/cn.ts";
import { Icon } from "../ui/Icons.ts";
import { type RecipeFacts, recipeResources } from "./recipeFacts.ts";

export const RecipeResources = <M>(h: Html.H<M>, facts: RecipeFacts, className?: string) => {
  const { cpu, memory, disk } = recipeResources(facts);
  const fact = (icon: "cpu" | "memory" | "storage", name: string | null, value: string) =>
    h.span
      .class("inline-flex items-center gap-1.5")
      .children(
        Icon(h, icon, "size-3.5"),
        name === null ? null : h.span.class("sr-only").children(`${name} `),
        value,
      );
  return h.span
    .class(
      cn(
        "flex flex-wrap items-center gap-x-3 gap-y-1 font-sans text-xs whitespace-nowrap text-muted-foreground tabular-nums",
        className,
      ),
    )
    .children(
      fact("cpu", null, cpu),
      fact("memory", "Memory", memory),
      fact("storage", "Disk", disk),
    );
};
