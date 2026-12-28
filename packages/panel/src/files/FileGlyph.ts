import type { Files } from "@alloco/contract";
import type { Html } from "effect/ui/html";
import * as Lucide from "lucide";

import { cn } from "../ui/cn.ts";

const Svg = <M>(h: Html.H<M>, shapes: Lucide.IconNode, className: string) =>
  h.svg
    .class(cn("lucide size-4 shrink-0", className))
    .attrs({
      xmlns: "http://www.w3.org/2000/svg",
      width: "24",
      height: "24",
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "aria-hidden": "true",
    })
    .children(
      shapes.map(([tag, attributes]) =>
        (tag === "circle" ? h.circle : tag === "ellipse" ? h.ellipse : h.path).attrs(
          Object.fromEntries(Object.entries(attributes).map(([key, value]) => [key, `${value}`])),
        ),
      ),
    );

const LOOKS: Readonly<Partial<Record<Files.FileEntry["type"], Lucide.IconNode>>> = {
  directory: Lucide.Folder,
  symlink: Lucide.FileSymlink,
};

export const FileGlyph = <M>(
  h: Html.H<M>,
  { type }: Pick<Files.FileEntry, "type">,
  className?: string,
) =>
  Svg(
    h,
    LOOKS[type] ?? Lucide.File,
    cn(type === "directory" ? "fill-brand/15 text-chart-1" : "text-muted-foreground", className),
  );

const MARKS = {
  mixed: Lucide.Minus,
  refresh: Lucide.RefreshCw,
  sort: Lucide.ArrowUpDown,
  unsorted: Lucide.ChevronsUpDown,
  ascending: Lucide.ArrowUp,
  descending: Lucide.ArrowDown,
} as const;

export const FileMark = <M>(h: Html.H<M>, name: keyof typeof MARKS, className = "") =>
  Svg(h, MARKS[name], className);
