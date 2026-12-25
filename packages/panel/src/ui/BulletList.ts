import type { Html } from "effect/ui/html";

export const BulletList = <M>(h: Html.H<M>, lines: ReadonlyArray<string>, label?: string) =>
  h.ul
    .class("flex list-disc flex-col gap-1.5 pl-4 text-left text-sm text-foreground")
    .attr("aria-label", label)
    .children(lines.map((line) => h.li.key(line).class("wrap-anywhere").children(line)));
