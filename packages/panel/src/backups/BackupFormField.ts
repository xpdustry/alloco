import type { Html } from "effect/ui/html";

import { Icon } from "../ui/Icons.ts";

export const WarningNote = <M>(h: Html.H<M>, text: string) =>
  h.p
    .class(
      "flex items-start gap-2 rounded-lg border border-warning-border bg-warning-surface px-3 py-2 text-sm wrap-anywhere text-warning-foreground",
    )
    .attr("role", "status")
    .children(Icon(h, "alert", "mt-0.5"), h.span.class("min-w-0").children(text));
