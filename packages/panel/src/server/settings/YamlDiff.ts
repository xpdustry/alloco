import type { Html } from "effect/ui/html";

import { cn } from "../../ui/cn.ts";
import { type DiffLine, partsOf } from "../../ui/textLineDiff.ts";

const NUMBER = "w-10 shrink-0 pr-2 text-right text-muted-foreground tabular-nums select-none";
const MARKS = { same: " ", removed: "-", added: "+" } as const;
const LOOKS = {
  same: "",
  removed: "bg-destructive/10 text-destructive",
  added: "bg-success/10 text-success",
} as const;

const Line = <M>(h: Html.H<M>, line: DiffLine) =>
  h.div
    .key(`${line.kind}-${line.kind === "added" ? line.after : line.before}`)
    .class(cn("flex min-w-max", LOOKS[line.kind]))
    .children(
      h.span.class(NUMBER).children(line.kind === "added" ? "" : `${line.before}`),
      h.span.class(NUMBER).children(line.kind === "removed" ? "" : `${line.after}`),
      h.span.class("w-4 shrink-0 select-none").children(MARKS[line.kind]),
      h.span.class("pr-4 whitespace-pre").children(line.text),
    );

export const UnitYamlDiff = <M>(h: Html.H<M>, lines: ReadonlyArray<DiffLine>) =>
  h.div
    .class("max-h-96 overflow-auto border-t py-1 font-mono text-xs leading-5")
    .attrs({ tabindex: "0", role: "region", "aria-label": "YAML changes" })
    .children(
      partsOf(lines).map((part) =>
        part.kind === "folded"
          ? h.div
              .key(`folded-${part.start}`)
              .class("bg-muted/40 px-3 py-0.5 text-muted-foreground")
              .children(`${part.count} unchanged ${part.count === 1 ? "line" : "lines"}`)
          : h.div
              .key(`lines-${part.start}`)
              .class("min-w-max")
              .children(part.lines.map((line) => Line(h, line))),
      ),
    );
