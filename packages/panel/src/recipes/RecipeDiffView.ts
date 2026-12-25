import type { Html } from "effect/ui/html";

import { cn } from "../ui/cn.ts";
import { plural } from "../ui/format.ts";
import { partsOf, lineKey, type DiffLine } from "../ui/textLineDiff.ts";

const NUMBER = "shrink-0 pr-2 text-right text-muted-foreground tabular-nums select-none";

const LOOKS = {
  same: ["", " "],
  added: ["bg-success/10 text-success", "+"],
  removed: ["bg-destructive/10 text-destructive", "-"],
} as const;

const Line = <M>(h: Html.H<M>, line: DiffLine, dual: boolean) => {
  const [look, mark] = LOOKS[line.kind];
  const before = line.kind === "added" ? null : line.before;
  const after = line.kind === "removed" ? null : line.after;
  return h.div
    .key(lineKey(line))
    .class("flex min-w-max", look)
    .children(
      h.span
        .class(NUMBER, dual ? "w-10" : "w-12")
        .children(`${(dual ? before : (before ?? after)) ?? ""}`),
      dual ? h.span.class(NUMBER, "w-10").children(`${after ?? ""}`) : null,
      h.span.class("w-4 shrink-0 select-none").attr("aria-hidden", "true").children(mark),
      h.span.class("pr-4 whitespace-pre").children(line.text),
    );
};

/** `dual` numbers the lines of both revisions, side by side. */
export const RecipeDiffLines = <M>(
  h: Html.H<M>,
  lines: ReadonlyArray<DiffLine>,
  options: { readonly dual?: boolean; readonly className?: string } = {},
) =>
  h.div
    .class(
      cn(
        "max-h-128 overflow-auto rounded-lg border py-1 font-mono text-xs leading-5 focus-ring",
        options.className,
      ),
    )
    .attrs({ tabindex: "0", role: "group", "aria-label": "Changed lines" })
    .children(
      partsOf(lines).map((part) =>
        part.kind === "folded"
          ? h.div
              .key(`folded:${part.start}`)
              .class("bg-muted/40 px-3 py-0.5 text-muted-foreground")
              .children(plural(part.count, "unchanged line"))
          : h.div
              .key(`lines:${part.start}`)
              .children(part.lines.map((line) => Line(h, line, options.dual === true))),
      ),
    );
