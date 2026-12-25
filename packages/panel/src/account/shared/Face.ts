import type { Html } from "effect/ui/html";

export const Face = <M>(h: Html.H<M>, name: string) =>
  h.span
    .class(
      "relative flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-2xs text-muted-foreground select-none after:absolute after:inset-0 after:rounded-full after:border after:border-border after:mix-blend-darken dark:after:mix-blend-lighten",
    )
    .attr("aria-hidden", "true")
    .children(name.slice(0, 2).toUpperCase());
